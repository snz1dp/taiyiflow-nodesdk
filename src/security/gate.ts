import {
  PermissionDecision,
  isMutatingTool,
  isReadOnlyTool,
  type PermissionHook,
  type PermissionPolicy,
  type PermissionResult,
} from "../hooks.js";
import type { ToolCall } from "../models/tool.js";
import { guard, guardLoaderEnv, guardSensitivePaths } from "./command_guard.js";
import {
  BrowserPermissionMode,
  PermissionRuleAction,
  PermissionSettings,
  ToolCategory,
  WriteConfirmation,
  toolCategoryOf,
  type PermissionRule,
} from "./permission.js";
import {
  analyze,
  executableBase,
  matchesCommandPrefix,
  type AnalyzeInput,
  type AnalysisResult,
} from "./shell_analysis.js";

const BROWSER_PREFIX = "taiyiflow-in-chrome__";
const COMPUTER_PREFIX = "taiyiflow-computer__";

/**
 * Fine-grained permission decision engine. READONLY is fail-closed: tools outside the
 * read-only whitelist are denied unless an explicit allow rule matches. The dangerous-command
 * guard always applies under AUTO.
 */
export class PermissionGate implements PermissionHook {
  constructor(readonly settings: PermissionSettings = new PermissionSettings()) {}

  onPermission(_sessionId: string, toolCall: ToolCall): PermissionResult {
    return this.decide(toolCall);
  }

  evaluate(_sessionId: string, toolCall: ToolCall): PermissionResult {
    return this.decide(toolCall);
  }

  decide(toolCall: ToolCall): PermissionResult {
    const name = toolCall.name ?? "";
    const lowerName = name.toLowerCase();
    const mutating = isMutatingTool(name);
    const command = extractCommand(toolCall.arguments);
    const analysisInput = analysisInputOf(toolCall.arguments);
    const analysis = analysisInput === undefined ? undefined : analyze(analysisInput);
    const matched = this.matchRules(lowerName, analysis);

    if (name.startsWith(BROWSER_PREFIX) || name.startsWith(COMPUTER_PREFIX)) {
      return this.decideBrowser(name, mutating, matched);
    }

    const effective = this.effectivePolicy(name);
    const readonlyBlocked = effective === "readonly" && !isReadOnlyTool(name);
    if (readonlyBlocked && mutating) {
      return { decision: PermissionDecision.DENY, reason: `只读模式禁止执行该工具 (${name})` };
    }

    if (lowerName === "file_edit" || lowerName === "write_file") {
      if (matched === PermissionRuleAction.DENY) {
        return { decision: PermissionDecision.DENY, reason: `工具 ${name} 命中权限规则 (deny)` };
      }
      if (this.settings.writeConfirmation === WriteConfirmation.DIRECT) {
        return { decision: PermissionDecision.ALLOW };
      }
      return { decision: PermissionDecision.ASK, reason: `写入操作需要用户确认 (${name})` };
    }

    if (matched === PermissionRuleAction.DENY) {
      return { decision: PermissionDecision.DENY, reason: ruleDenyReason(name, command, analysis) };
    }
    if (matched === PermissionRuleAction.ASK) {
      return { decision: PermissionDecision.ASK, reason: "命中权限规则 (ask)" };
    }

    if (analysis?.opaque) {
      if (effective === "auto") {
        const message =
          guard(command, analysis, analysisInput) ??
          guardLoaderEnv(explicitEnv(toolCall.arguments));
        return message
          ? { decision: PermissionDecision.DENY, reason: message }
          : { decision: PermissionDecision.ALLOW };
      }
      // 凭据类敏感路径在确认前硬拒绝：用户确认也不能放行（对齐 Electron security.js）
      const sensitive = guardSensitivePaths(command, analysis, analysisInput);
      if (sensitive !== undefined) {
        return { decision: PermissionDecision.DENY, reason: sensitive };
      }
      return {
        decision: PermissionDecision.ASK,
        reason: `命令无法完全解析 (${analysis.reasons.join(", ")})，需确认未覆盖的命令规则`,
      };
    }

    if (matched === PermissionRuleAction.ALLOW) {
      return { decision: PermissionDecision.ALLOW };
    }

    if (readonlyBlocked) {
      // An explicit allow rule remains the escape hatch for unclassified tools.
      return {
        decision: PermissionDecision.DENY,
        reason: `只读模式仅允许白名单内的只读工具 (${name})，可通过显式 allow 规则豁免`,
      };
    }

    if (effective === "auto") {
      const message =
        (analysis ? guard(command, analysis, analysisInput) : undefined) ??
        guardLoaderEnv(explicitEnv(toolCall.arguments));
      return message
        ? { decision: PermissionDecision.DENY, reason: message }
        : { decision: PermissionDecision.ALLOW };
    }
    // CONFIRM 档：凭据类敏感路径在确认前硬拒绝（显式 allow 规则已在上方豁免）
    const sensitive = guardSensitivePaths(command, analysis, analysisInput);
    if (sensitive !== undefined) {
      return { decision: PermissionDecision.DENY, reason: sensitive };
    }
    return mutating ? { decision: PermissionDecision.ASK } : { decision: PermissionDecision.ALLOW };
  }

  private decideBrowser(
    name: string,
    mutating: boolean,
    matched: PermissionRuleAction | undefined,
  ): PermissionResult {
    if (matched === PermissionRuleAction.DENY) {
      return { decision: PermissionDecision.DENY, reason: `工具 ${name} 命中权限规则 (deny)` };
    }
    if (matched === PermissionRuleAction.ASK) {
      return { decision: PermissionDecision.ASK, reason: "命中权限规则 (ask)" };
    }
    if (!mutating) {
      return { decision: PermissionDecision.ALLOW };
    }
    const effective = this.settings.categoryPolicy(ToolCategory.BROWSER) ?? this.settings.policy;
    if (effective === "readonly") {
      return { decision: PermissionDecision.DENY, reason: `只读模式禁止执行该工具 (${name})` };
    }
    if (matched === PermissionRuleAction.ALLOW) {
      return { decision: PermissionDecision.ALLOW };
    }
    const mode = this.settings.browserPermissionMode;
    if (mode === BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS) {
      return { decision: PermissionDecision.ALLOW };
    }
    if (mode === BrowserPermissionMode.FOLLOW_A_PLAN) {
      return effective === "confirm"
        ? { decision: PermissionDecision.ASK }
        : { decision: PermissionDecision.ALLOW };
    }
    return { decision: PermissionDecision.ASK };
  }

  private effectivePolicy(toolName: string): PermissionPolicy {
    const category = toolCategoryOf(toolName);
    if (category === undefined) {
      return this.settings.policy;
    }
    return this.settings.categoryPolicy(category) ?? this.settings.policy;
  }

  private matchRules(
    lowerName: string,
    analysis: AnalysisResult | undefined,
  ): PermissionRuleAction | undefined {
    let best: PermissionRuleAction | undefined;
    for (const rule of this.settings.rules) {
      if (!ruleMatches(rule, lowerName, analysis)) {
        continue;
      }
      if (rule.action === PermissionRuleAction.DENY) {
        return PermissionRuleAction.DENY;
      }
      if (rule.action === PermissionRuleAction.ASK || best === undefined) {
        best = rule.action;
      }
    }
    return best;
  }
}

function ruleMatches(
  rule: PermissionRule,
  lowerName: string,
  analysis: AnalysisResult | undefined,
): boolean {
  if (rule.toolName && rule.toolName !== lowerName) {
    return false;
  }
  if (rule.commandPrefix) {
    if (
      !analysis ||
      !analysis.candidates.some((item) => matchesCommandPrefix(item, rule.commandPrefix))
    ) {
      return false;
    }
  }
  return true;
}

function ruleDenyReason(
  name: string,
  command: string,
  analysis: AnalysisResult | undefined,
): string {
  if (analysis && command.trim()) {
    const display = command.length > 60 ? `${command.slice(0, 60)}…` : command;
    return `命令 "${display}" 命中权限规则 (deny)`;
  }
  return `工具 ${name} 命中权限规则 (deny)`;
}

/** Extracts the shell command text (`command`, then `raw_command`); arrays are joined with spaces. */
export function extractCommand(arguments_: unknown): string {
  if (typeof arguments_ !== "object" || arguments_ === null) {
    return "";
  }
  const source = arguments_ as Record<string, unknown>;
  const command = source["command"] ?? source["raw_command"];
  if (typeof command === "string") {
    return command;
  }
  if (Array.isArray(command)) {
    return command.map(asText).join(" ");
  }
  return "";
}

/** The analyzer input for a tool call: prefers the structured `command + args` form so argv literals are never re-tokenized as shell text. */
export function analysisInputOf(arguments_: unknown): AnalyzeInput | undefined {
  if (typeof arguments_ === "object" && arguments_ !== null) {
    const source = arguments_ as Record<string, unknown>;
    const command = source["command"];
    const rawArgs = source["args"];
    if (
      typeof command === "string" &&
      command.trim() &&
      Array.isArray(rawArgs) &&
      rawArgs.length > 0 &&
      rawArgs.every((item) => typeof item === "string")
    ) {
      return { structuredCommand: command, structuredArgs: rawArgs as readonly string[] };
    }
  }
  const command = extractCommand(arguments_);
  return command.trim() ? { rawCommand: command } : undefined;
}

export function analyzeCommandArguments(arguments_: unknown): AnalysisResult | undefined {
  const input = analysisInputOf(arguments_);
  return input === undefined ? undefined : analyze(input);
}

function explicitEnv(arguments_: unknown): unknown {
  return typeof arguments_ === "object" && arguments_ !== null
    ? (arguments_ as Record<string, unknown>)["env"]
    : undefined;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export { executableBase };
