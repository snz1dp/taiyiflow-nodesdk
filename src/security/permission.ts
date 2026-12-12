import { permissionPolicyFromKey, type PermissionPolicy } from "../hooks.js";

export const PermissionRuleAction = { ALLOW: "allow", DENY: "deny", ASK: "ask" } as const;
export type PermissionRuleAction = (typeof PermissionRuleAction)[keyof typeof PermissionRuleAction];

/** One rule applied to a tool name and/or a shell command prefix. */
export class PermissionRule {
  private constructor(
    readonly action: PermissionRuleAction,
    readonly toolName: string,
    readonly commandPrefix: string,
  ) {}

  /** Unknown actions fall back to ASK; selectors are lowercased; entries without a selector are dropped. */
  static of(
    action: string | undefined,
    toolName?: string,
    commandPrefix?: string,
  ): PermissionRule | undefined {
    const normalized = (action ?? "").trim().toLowerCase();
    const parsed =
      normalized === "allow"
        ? PermissionRuleAction.ALLOW
        : normalized === "deny"
          ? PermissionRuleAction.DENY
          : PermissionRuleAction.ASK;
    const name = (toolName ?? "").trim().toLowerCase();
    const prefix = (commandPrefix ?? "").trim().toLowerCase();
    if (!name && !prefix) {
      return undefined;
    }
    return new PermissionRule(parsed, name, prefix);
  }
}

const BROWSER_PREFIX = "taiyiflow-in-chrome__";

export const ToolCategory = {
  SHELL: "shell",
  FILE: "file",
  BROWSER: "browser",
  SKILL: "skill",
  SCHEDULE: "schedule",
} as const;
export type ToolCategory = (typeof ToolCategory)[keyof typeof ToolCategory];

const CATEGORY_VALUES: ReadonlySet<string> = new Set<string>(Object.values(ToolCategory));

function toolCategoryFromKey(key: string | undefined): ToolCategory | undefined {
  if (key === undefined) {
    return undefined;
  }
  const normalized = key.trim().toLowerCase();
  return CATEGORY_VALUES.has(normalized) ? (normalized as ToolCategory) : undefined;
}

export function toolCategoryOf(toolName: string | undefined): ToolCategory | undefined {
  if (!toolName) {
    return undefined;
  }
  if (toolName.startsWith(BROWSER_PREFIX)) {
    return ToolCategory.BROWSER;
  }
  if (toolName.startsWith("skill_")) {
    return ToolCategory.SKILL;
  }
  if (toolName.startsWith("schedule_")) {
    return ToolCategory.SCHEDULE;
  }
  if (
    toolName.startsWith("process_") ||
    [
      "shell",
      "bash",
      "execute_command",
      "shell_exec",
      "task_stop",
      "task_delete",
      "task_cleanup",
    ].includes(toolName)
  ) {
    return ToolCategory.SHELL;
  }
  if (
    [
      "file_edit",
      "write_file",
      "document_unstructured",
      "read_file",
      "glob_files",
      "search_files",
    ].includes(toolName)
  ) {
    return ToolCategory.FILE;
  }
  return undefined;
}

export const WriteConfirmation = { CONFIRM: "confirm", DIRECT: "direct" } as const;
export type WriteConfirmation = (typeof WriteConfirmation)[keyof typeof WriteConfirmation];

export function writeConfirmationOf(value: string | undefined): WriteConfirmation {
  return (value ?? "").trim().toLowerCase() === "direct"
    ? WriteConfirmation.DIRECT
    : WriteConfirmation.CONFIRM;
}

export const BrowserPermissionMode = {
  ASK: "ask",
  FOLLOW_A_PLAN: "follow_a_plan",
  SKIP_ALL_PERMISSION_CHECKS: "skip_all_permission_checks",
} as const;
export type BrowserPermissionMode =
  (typeof BrowserPermissionMode)[keyof typeof BrowserPermissionMode];

export function browserPermissionModeOf(value: string | undefined): BrowserPermissionMode {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === BrowserPermissionMode.FOLLOW_A_PLAN) {
    return BrowserPermissionMode.FOLLOW_A_PLAN;
  }
  if (normalized === BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS) {
    return BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS;
  }
  return BrowserPermissionMode.ASK;
}

export interface PermissionSettingsInit {
  readonly policy?: PermissionPolicy;
  readonly rules?: readonly (PermissionRule | undefined)[];
  readonly writeConfirmation?: WriteConfirmation;
  readonly browserPermissionMode?: BrowserPermissionMode;
  readonly categoryPolicies?: Readonly<Record<string, PermissionPolicy | undefined>>;
}

export interface PermissionRuleInput {
  readonly action: string | undefined;
  readonly tool_name?: string;
  readonly command_prefix?: string;
}

/** Builds rules from raw configuration such as worker YAML; invalid entries become ASK or are dropped. */
export function permissionRulesOf(
  raw: readonly PermissionRuleInput[] | undefined,
): PermissionRule[] {
  return (raw ?? [])
    .map((item) => PermissionRule.of(item.action, item.tool_name, item.command_prefix))
    .filter((rule): rule is PermissionRule => rule !== undefined);
}

/** Immutable gate settings; rule lists and category policies are copied on construction. */
export class PermissionSettings {
  readonly policy: PermissionPolicy;
  readonly rules: readonly PermissionRule[];
  readonly writeConfirmation: WriteConfirmation;
  readonly browserPermissionMode: BrowserPermissionMode;
  readonly categoryPolicies: Readonly<Record<ToolCategory, PermissionPolicy>>;

  constructor(init: PermissionSettingsInit = {}) {
    this.policy = init.policy ?? "readonly";
    this.rules = Object.freeze([...(init.rules ?? []).filter((rule) => rule !== undefined)]);
    this.writeConfirmation = init.writeConfirmation ?? WriteConfirmation.CONFIRM;
    this.browserPermissionMode = init.browserPermissionMode ?? BrowserPermissionMode.ASK;
    const policies: Partial<Record<ToolCategory, PermissionPolicy>> = {};
    for (const [key, value] of Object.entries(init.categoryPolicies ?? {})) {
      const category = toolCategoryFromKey(key);
      const policy = permissionPolicyFromKey(value);
      if (category && policy) {
        policies[category] = policy;
      }
    }
    this.categoryPolicies = Object.freeze(policies as Record<ToolCategory, PermissionPolicy>);
  }

  categoryPolicy(category: ToolCategory): PermissionPolicy | undefined {
    return this.categoryPolicies[category];
  }
}
