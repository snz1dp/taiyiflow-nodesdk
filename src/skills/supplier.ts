import { SkillError } from "../errors.js";
import { SkillSource } from "./constants.js";
import {
  type ClientSkillPackage,
  SkillDefinition,
  type ClientSkillDefinition,
  type SkillQuery,
  type SkillSelection,
  type SkillSource as SkillSourceValue,
  SkillSupplyPolicy,
  SkillSupplySnapshot,
  skillKey,
  validateSkillPackages,
} from "./models.js";
import type { SkillProvider, DiscoveredSkills } from "./providers.js";

const SOURCE_ORDER: Readonly<Record<SkillSourceValue, number>> = {
  [SkillSource.WORKSPACE]: 0,
  [SkillSource.USER]: 1,
  [SkillSource.COMPAT]: 2,
  [SkillSource.BUNDLED]: 3,
  [SkillSource.PLATFORM]: 4,
};

export interface SkillDiscovery {
  readonly skills: readonly SkillDefinition[];
  /** Owning provider of each discovered skill, keyed by `SkillDefinition.key`. */
  readonly providers: ReadonlyMap<string, SkillProvider>;
  readonly diagnostics: readonly string[];
}

/** Merges the catalogs of all providers; an earlier source wins for the same skill key. */
export class SkillRegistry {
  private readonly providers: readonly SkillProvider[];

  constructor(providers: readonly SkillProvider[]) {
    this.providers = [...providers].sort(
      (left, right) => (SOURCE_ORDER[left.source] ?? 0) - (SOURCE_ORDER[right.source] ?? 0),
    );
  }

  async discover(
    query: SkillQuery,
    init: { readonly includePlatform: boolean; readonly toleratePlatformFailure: boolean },
  ): Promise<SkillDiscovery> {
    const skills = new Map<string, SkillDefinition>();
    const owners = new Map<string, SkillProvider>();
    const diagnostics: string[] = [];
    for (const provider of this.providers) {
      if (provider.source === SkillSource.PLATFORM && !init.includePlatform) {
        continue;
      }
      let discovered: DiscoveredSkills;
      try {
        discovered = await provider.discover(query);
      } catch (error) {
        if (provider.source === SkillSource.PLATFORM && !init.toleratePlatformFailure) {
          throw new SkillError("Unable to discover platform skills", { cause: error });
        }
        diagnostics.push(`${provider.source}: discovery unavailable`);
        continue;
      }
      for (const skill of discovered.skills) {
        if (!skills.has(skill.key)) {
          skills.set(skill.key, skill);
          owners.set(skill.key, provider);
        }
      }
      diagnostics.push(...discovered.diagnostics);
    }
    return { skills: [...skills.values()], providers: owners, diagnostics };
  }

  async load(
    skill: SkillDefinition,
    query: SkillQuery,
    discovery: SkillDiscovery,
  ): Promise<SkillDefinition> {
    const provider = discovery.providers.get(skill.key);
    return provider === undefined ? skill : provider.load(skill, query);
  }
}

/** Turns the visible skills of one request into the client skill packages sent to the platform. */
export class SkillSupplier {
  readonly registry: SkillRegistry;
  readonly policy: SkillSupplyPolicy;

  constructor(registry: SkillRegistry, policy: SkillSupplyPolicy = new SkillSupplyPolicy()) {
    this.registry = registry;
    this.policy = policy;
  }

  async supply(query: SkillQuery, selection: SkillSelection): Promise<SkillSupplySnapshot> {
    const explicit = selection.requestedNames;
    if (!this.policy.localEnabled || !selection.localSupplyEnabled) {
      return new SkillSupplySnapshot([], stable(explicit));
    }
    const discovery = await this.registry.discover(query, {
      includePlatform: this.policy.platformEnabled,
      toleratePlatformFailure: this.policy.toleratePlatformFailure,
    });
    const diagnostics = [...discovery.diagnostics];
    const fullNames = new Set(
      [...selection.defaultNames, ...explicit].map((name) => skillKey(name)),
    );
    const grouped = new Map<SkillSourceValue, ClientSkillDefinition[]>();
    const names: string[] = [];
    for (const original of discovery.skills) {
      if (!isVisible(original, query, selection)) {
        continue;
      }
      let skill = original;
      const full =
        original.source === SkillSource.BUNDLED ||
        fullNames.has(original.key) ||
        fullNames.has(skillKey(original.name));
      if (full && !original.body.trim()) {
        try {
          skill = await this.registry.load(original, query, discovery);
        } catch {
          diagnostics.push(`${original.source}: full content unavailable for ${original.key}`);
        }
      }
      const hasFullBody = full && Boolean(skill.body.trim());
      let content = hasFullBody ? skill.body : skill.summary;
      if (!content?.trim()) {
        content = skill.description;
      }
      if (!content?.trim()) {
        continue;
      }
      const client: ClientSkillDefinition = {
        ...skill.asClient({ summaryOnly: !hasFullBody }),
        name: original.source === SkillSource.BUNDLED ? skill.name : skill.slug || skill.name,
        content,
      };
      const group = grouped.get(skill.source) ?? [];
      group.push(client);
      grouped.set(skill.source, group);
      names.push(client.name);
    }
    names.push(...selection.defaultNames, ...explicit);
    const packages: ClientSkillPackage[] = [...grouped].map(([source, skills]) => ({
      packageName: `taiyiflow-${source}`,
      skills,
      bundled: source === SkillSource.BUNDLED,
    }));
    validateSkillPackages(packages);
    return new SkillSupplySnapshot(packages, stable(names), diagnostics);
  }

  async visibleSkills(query: SkillQuery, selection: SkillSelection): Promise<SkillDefinition[]> {
    if (!this.policy.localEnabled || !selection.localSupplyEnabled) {
      return [];
    }
    const discovery = await this.discover(query);
    return discovery.skills.filter((skill) => isVisible(skill, query, selection));
  }

  async find(
    query: SkillQuery,
    selection: SkillSelection,
    reference: string,
  ): Promise<SkillDefinition | undefined> {
    if (!this.policy.localEnabled || !selection.localSupplyEnabled) {
      return undefined;
    }
    const discovery = await this.discover(query);
    return discovery.skills.find(
      (skill) => isVisible(skill, query, selection) && skill.matches(reference),
    );
  }

  async fetch(
    query: SkillQuery,
    selection: SkillSelection,
    reference: string,
  ): Promise<SkillDefinition | undefined> {
    if (!this.policy.localEnabled || !selection.localSupplyEnabled) {
      return undefined;
    }
    const discovery = await this.discover(query);
    const match = discovery.skills.find(
      (skill) => isVisible(skill, query, selection) && skill.matches(reference),
    );
    if (match === undefined) {
      return undefined;
    }
    let loaded: SkillDefinition;
    try {
      loaded = await this.registry.load(match, query, discovery);
    } catch (error) {
      throw new SkillError("Unable to load skill content", { cause: error });
    }
    if (!loaded.body.trim()) {
      throw new SkillError("Skill content is unavailable");
    }
    return loaded;
  }

  private discover(query: SkillQuery): Promise<SkillDiscovery> {
    return this.registry.discover(query, {
      includePlatform: this.policy.platformEnabled,
      toleratePlatformFailure: this.policy.toleratePlatformFailure,
    });
  }
}

function isVisible(skill: SkillDefinition, query: SkillQuery, selection: SkillSelection): boolean {
  if (!skill.enabled || skill.elevatedRisk) {
    return false;
  }
  if (
    selection.allowedSkills !== undefined &&
    !selection.allowedSkills.has(skill.key) &&
    !selection.allowedSkills.has(skillKey(skill.name))
  ) {
    return false;
  }
  const metadata = isRecord(skill.metadata) ? skill.metadata : undefined;
  if (metadata) {
    const types =
      "request_types" in metadata ? metadata["request_types"] : metadata["request_type"];
    if (types !== undefined && types !== null) {
      const match =
        typeof types === "string"
          ? types.toLowerCase() === query.requestMode
          : Array.isArray(types)
            ? types.some(
                (item) => typeof item === "string" && item.toLowerCase() === query.requestMode,
              )
            : false;
      if (!match) {
        return false;
      }
    }
  }
  let category = skill.category;
  if (metadata && typeof metadata["tool_category"] === "string") {
    category = metadata["tool_category"];
  }
  if (query.availableTools !== undefined && category !== undefined) {
    const lowered = category.toLowerCase();
    if (
      (lowered === "browser" || lowered === "chrome") &&
      ![...query.availableTools].some((name) => name.startsWith("taiyiflow-in-chrome__"))
    ) {
      return false;
    }
    if (
      lowered === "whiteboard" &&
      ![...query.availableTools].some(
        (name) => name.startsWith("whiteboard_") && name !== "whiteboard_open",
      )
    ) {
      return false;
    }
  }
  return true;
}

function stable(values: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const value of values) {
    const key = skillKey(value);
    if (!unique.has(key)) {
      unique.set(key, value);
    }
  }
  return [...unique.values()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
