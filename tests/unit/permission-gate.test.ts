import { describe, expect, it } from "vitest";
import { PermissionDecision, PermissionPolicy, permissionPolicyFromKey } from "../../src/hooks.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { PluginManager } from "../../src/plugins/manager.js";
import {
  BrowserPermissionMode,
  PermissionRule,
  PermissionRuleAction,
  PermissionSettings,
  ToolCategory,
  WriteConfirmation,
  browserPermissionModeOf,
  toolCategoryOf,
  writeConfirmationOf,
} from "../../src/security/permission.js";
import { PermissionGate, extractCommand } from "../../src/security/gate.js";
import { ToolDispatcher } from "../../src/tools/dispatch.js";

function call(name: string, command?: unknown): ToolCall {
  return ToolCall.fromWire({
    id: "tc-1",
    name,
    ...(command === undefined ? {} : { arguments: { command } }),
  });
}

function rule(
  action: string,
  toolName?: string,
  commandPrefix?: string,
): PermissionRule | undefined {
  return PermissionRule.of(action, toolName, commandPrefix);
}

function gate(
  policy: PermissionPolicy,
  rules: readonly (PermissionRule | undefined)[],
  init: {
    writeConfirmation?: WriteConfirmation;
    browserPermissionMode?: BrowserPermissionMode;
    categoryPolicies?: Readonly<Record<string, PermissionPolicy>>;
  } = {},
): PermissionGate {
  return new PermissionGate(
    new PermissionSettings({
      policy,
      rules,
      writeConfirmation: init.writeConfirmation,
      browserPermissionMode: init.browserPermissionMode,
      categoryPolicies: init.categoryPolicies,
    }),
  );
}

const decisionOf = (
  gateInstance: PermissionGate,
  toolCall: ToolCall,
): PermissionDecision | undefined => gateInstance.decide(toolCall).decision;

describe("PermissionGate policies", () => {
  it("(test_permission_gate: test_readonly_denies_mutating_allows_reads) READONLY", () => {
    const underTest = gate(PermissionPolicy.READONLY, []);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.DENY);
    expect(decisionOf(underTest, call("read_file"))).toBe(PermissionDecision.ALLOW);
    expect(decisionOf(underTest, call("write_file"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_confirm_asks_for_mutating_allows_reads) CONFIRM", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ASK);
    expect(decisionOf(underTest, call("read_file"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_auto_allows_benign_but_guards_dangerous) AUTO still guards", () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    expect(decisionOf(underTest, call("shell", "ls -la"))).toBe(PermissionDecision.ALLOW);
    const sudo = underTest.decide(call("shell", "sudo ls"));
    expect(sudo.decision).toBe(PermissionDecision.DENY);
    expect(sudo.reason?.trim()).toBeTruthy();
  });
});

describe("PermissionGate rule priority", () => {
  it("(test_permission_gate: test_deny_rule_beats_ask_and_allow_rules) deny wins", () => {
    const underTest = gate(PermissionPolicy.AUTO, [
      rule("allow", "shell"),
      rule("ask", "shell"),
      rule("deny", "shell"),
    ]);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_ask_rule_beats_allow_rule) ask beats allow", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("allow", "shell"), rule("ask", "shell")]);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_explicit_deny_applies_before_auto_allow) deny under AUTO", () => {
    const result = gate(PermissionPolicy.AUTO, [rule("deny", "shell")]).decide(call("shell", "ls"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("命中权限规则");
  });

  it("(test_permission_gate: test_explicit_ask_applies_under_auto) ask under AUTO", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("ask", "shell")]);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_explicit_allow_bypasses_confirm_for_mutating_shell) allow under CONFIRM", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, [rule("allow", "shell")]);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_command_prefix_rule_matches_only_matching_commands) command prefix", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", undefined, "rm")]);
    expect(decisionOf(underTest, call("shell", "rm -rf build"))).toBe(PermissionDecision.DENY);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_command_prefix_rule_requires_tool_name_when_both_set) tool and prefix", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "shell", "git push")]);
    expect(decisionOf(underTest, call("shell", "git push origin main"))).toBe(
      PermissionDecision.DENY,
    );
    expect(decisionOf(underTest, call("shell", "git status"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_rule_normalization_drops_empty_and_defaults_unknown_action_to_ask) normalizes", () => {
    expect(PermissionRule.of("allow", " ")).toBeUndefined();
    const normalized = PermissionRule.of("bogus", " Shell ", " RM ");
    expect(normalized?.action).toBe(PermissionRuleAction.ASK);
    expect(normalized?.toolName).toBe("shell");
    expect(normalized?.commandPrefix).toBe("rm");
  });

  it("(test_permission_gate: test_prefix_rule_without_analysis_does_not_match) prefix rule needs a command", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", undefined, "rm")]);
    expect(decisionOf(underTest, call("write_file"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_rule_deny_reason_truncates_long_commands) truncates the reason", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "shell")]);
    const command = `echo ${"x".repeat(100)}`;
    expect(underTest.decide(call("shell", command)).reason).toBe(
      `命令 "${command.slice(0, 60)}…" 命中权限规则 (deny)`,
    );
    expect(underTest.decide(call("shell", "ls")).reason).toBe('命令 "ls" 命中权限规则 (deny)');
    expect(underTest.decide(call("shell")).reason).toBe("工具 shell 命中权限规则 (deny)");
  });

  it("(test_permission_gate: test_model_arguments_cannot_alter_rules) arguments cannot alter rules", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "shell")]);
    const toolCall = ToolCall.fromWire({
      id: "tc-1",
      name: "shell",
      arguments: {
        command: "ls",
        permission_policy: "auto",
        permission_rules: [{ action: "allow", tool_name: "shell" }],
        write_confirmation: "direct",
      },
    });
    expect(decisionOf(underTest, toolCall)).toBe(PermissionDecision.DENY);
  });
});

describe("PermissionGate opaque commands", () => {
  it("(test_permission_gate: test_opaque_command_under_auto_is_guarded_then_allowed) guarded then allowed", () => {
    expect(decisionOf(gate(PermissionPolicy.AUTO, []), call("shell", "echo $(date)"))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_opaque_command_with_dangerous_candidate_is_denied_under_auto) dangerous candidate", () => {
    const result = gate(PermissionPolicy.AUTO, []).decide(call("shell", "sudo ls $(date)"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toBeTruthy();
  });

  it("(test_permission_gate: test_opaque_command_under_confirm_asks_with_reasons) CONFIRM asks with reasons", () => {
    const result = gate(PermissionPolicy.CONFIRM, []).decide(call("shell", "echo $(date)"));
    expect(result.decision).toBe(PermissionDecision.ASK);
    expect(result.reason).toContain("命令无法完全解析");
    expect(result.reason).toContain("command-substitution");
  });

  it("(test_permission_gate: test_opaque_beats_explicit_allow_under_confirm) opaque beats allow", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, [rule("allow", "shell")]);
    expect(decisionOf(underTest, call("shell", "echo $(date)"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_explicit_deny_beats_opaque_handling) deny beats opaque", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "shell")]);
    expect(decisionOf(underTest, call("shell", "echo $(date)"))).toBe(PermissionDecision.DENY);
  });
});

describe("PermissionGate write confirmation", () => {
  it("(test_permission_gate: test_write_confirmation_confirm_asks) confirm asks", () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    expect(decisionOf(underTest, call("file_edit"))).toBe(PermissionDecision.ASK);
    const write = underTest.decide(call("write_file"));
    expect(write.decision).toBe(PermissionDecision.ASK);
    expect(write.reason).toBe("写入操作需要用户确认 (write_file)");
  });

  it("(test_permission_gate: test_write_confirmation_direct_allows) direct allows", () => {
    const underTest = gate(PermissionPolicy.AUTO, [], {
      writeConfirmation: WriteConfirmation.DIRECT,
    });
    expect(decisionOf(underTest, call("file_edit"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_write_confirmation_deny_rule_wins_over_direct) deny beats direct", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "write_file")], {
      writeConfirmation: WriteConfirmation.DIRECT,
    });
    expect(decisionOf(underTest, call("write_file"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_readonly_denies_write_before_write_confirmation) READONLY first", () => {
    const result = gate(PermissionPolicy.READONLY, [], {
      writeConfirmation: WriteConfirmation.DIRECT,
    }).decide(call("write_file"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("只读模式");
  });
});

describe("PermissionGate browser branch", () => {
  it("(test_permission_gate: test_browser_readonly_suffix_allowed_even_under_readonly) read-only browser tools", () => {
    const underTest = gate(PermissionPolicy.READONLY, []);
    expect(decisionOf(underTest, call("taiyiflow-in-chrome__read_text"))).toBe(
      PermissionDecision.ALLOW,
    );
    expect(decisionOf(underTest, call("taiyiflow-computer__screenshot"))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_readonly_denies_mutating_browser_tools) READONLY denies", () => {
    const result = gate(PermissionPolicy.READONLY, []).decide(call("taiyiflow-in-chrome__click"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("只读模式");
  });

  it("(test_permission_gate: test_browser_default_mode_asks) default mode asks", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_browser_skip_all_allows) skip-all allows", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, [], {
      browserPermissionMode: BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS,
    });
    expect(decisionOf(underTest, call("taiyiflow-in-chrome__click"))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_browser_follow_a_plan_depends_on_effective_policy) follow-a-plan", () => {
    const confirm = gate(PermissionPolicy.CONFIRM, [], {
      browserPermissionMode: BrowserPermissionMode.FOLLOW_A_PLAN,
    });
    expect(decisionOf(confirm, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ASK);
    const auto = gate(PermissionPolicy.AUTO, [], {
      browserPermissionMode: BrowserPermissionMode.FOLLOW_A_PLAN,
    });
    expect(decisionOf(auto, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_browser_category_override_feeds_follow_a_plan) category override", () => {
    const underTest = gate(PermissionPolicy.AUTO, [], {
      browserPermissionMode: BrowserPermissionMode.FOLLOW_A_PLAN,
      categoryPolicies: { browser: PermissionPolicy.CONFIRM },
    });
    expect(decisionOf(underTest, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_browser_deny_rule_wins_over_skip_all) deny beats skip-all", () => {
    const underTest = gate(PermissionPolicy.AUTO, [rule("deny", "taiyiflow-in-chrome__click")], {
      browserPermissionMode: BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS,
    });
    expect(decisionOf(underTest, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_browser_ask_rule_and_allow_rule) ask and allow rules", () => {
    const asking = gate(PermissionPolicy.AUTO, [rule("ask", "taiyiflow-in-chrome__click")]);
    expect(decisionOf(asking, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ASK);
    const allowing = gate(PermissionPolicy.CONFIRM, [rule("allow", "taiyiflow-in-chrome__click")]);
    expect(decisionOf(allowing, call("taiyiflow-in-chrome__click"))).toBe(PermissionDecision.ALLOW);
  });
});

describe("PermissionGate category policies", () => {
  it("(test_permission_gate: test_shell_category_override_relaxes_readonly) shell override", () => {
    const underTest = gate(PermissionPolicy.READONLY, [], {
      categoryPolicies: { shell: PermissionPolicy.AUTO },
    });
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ALLOW);
    expect(decisionOf(underTest, call("write_file"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_file_category_override_tightens_auto) file override", () => {
    const underTest = gate(PermissionPolicy.AUTO, [], {
      categoryPolicies: { file: PermissionPolicy.READONLY },
    });
    expect(decisionOf(underTest, call("write_file"))).toBe(PermissionDecision.DENY);
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ALLOW);
  });

  it("(test_permission_gate: test_category_mapping_covers_known_tools) category mapping", () => {
    expect(toolCategoryOf("shell")).toBe(ToolCategory.SHELL);
    expect(toolCategoryOf("process_stop")).toBe(ToolCategory.SHELL);
    expect(toolCategoryOf("file_edit")).toBe(ToolCategory.FILE);
    expect(toolCategoryOf("taiyiflow-in-chrome__click")).toBe(ToolCategory.BROWSER);
    expect(toolCategoryOf("skill_fetch")).toBe(ToolCategory.SKILL);
    expect(toolCategoryOf("schedule_create")).toBe(ToolCategory.SCHEDULE);
    expect(toolCategoryOf("unknown_tool")).toBeUndefined();
    expect(toolCategoryOf(undefined)).toBeUndefined();
  });

  it("(test_permission_gate: test_category_and_policy_from_key_parse) key parsing", () => {
    expect(permissionPolicyFromKey(" Auto ")).toBe(PermissionPolicy.AUTO);
    expect(permissionPolicyFromKey("bogus")).toBeUndefined();
    expect(permissionPolicyFromKey(undefined)).toBeUndefined();
    expect(writeConfirmationOf(" DIRECT ")).toBe(WriteConfirmation.DIRECT);
    expect(writeConfirmationOf("bogus")).toBe(WriteConfirmation.CONFIRM);
    expect(writeConfirmationOf(undefined)).toBe(WriteConfirmation.CONFIRM);
    expect(browserPermissionModeOf("Follow_A_Plan")).toBe(BrowserPermissionMode.FOLLOW_A_PLAN);
    expect(browserPermissionModeOf("skip_all_permission_checks")).toBe(
      BrowserPermissionMode.SKIP_ALL_PERMISSION_CHECKS,
    );
    expect(browserPermissionModeOf("bogus")).toBe(BrowserPermissionMode.ASK);
    const settings = new PermissionSettings({
      categoryPolicies: {
        " SHELL ": PermissionPolicy.AUTO,
        bogus: PermissionPolicy.AUTO,
        file: "nope" as PermissionPolicy,
      },
    });
    expect(settings.categoryPolicies).toEqual({ shell: PermissionPolicy.AUTO });
  });

  it("(test_permission_gate: test_readonly_category_override_still_relaxes_whitelisted_denials) override keeps others denied", () => {
    const underTest = gate(PermissionPolicy.READONLY, [], {
      categoryPolicies: { shell: PermissionPolicy.AUTO },
    });
    expect(decisionOf(underTest, call("shell", "ls"))).toBe(PermissionDecision.ALLOW);
    expect(decisionOf(underTest, call("custom_write_tool"))).toBe(PermissionDecision.DENY);
  });
});

describe("PermissionGate command extraction", () => {
  it("(test_permission_gate: test_array_command_is_joined_for_analysis) array commands", () => {
    expect(decisionOf(gate(PermissionPolicy.AUTO, []), call("shell", ["sudo", "ls"]))).toBe(
      PermissionDecision.DENY,
    );
  });

  it("(test_permission_gate: test_raw_command_fallback_is_analyzed) raw_command fallback", () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    const toolCall = ToolCall.fromWire({
      id: "tc-1",
      name: "shell",
      arguments: { raw_command: "sudo ls" },
    });
    expect(decisionOf(underTest, toolCall)).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_extract_command_semantics) extractCommand", () => {
    expect(extractCommand(undefined)).toBe("");
    expect(extractCommand("command text")).toBe("");
    expect(extractCommand({})).toBe("");
    expect(extractCommand({ command: undefined, raw_command: "ls" })).toBe("ls");
    expect(extractCommand({ command: undefined, raw_command: undefined })).toBe("");
    expect(extractCommand({ command: 42 })).toBe("");
    expect(extractCommand({ command: true })).toBe("");
    expect(extractCommand({ command: ["echo", 1, true, undefined, {}] })).toBe("echo 1 true null ");
    expect(extractCommand({ command: "ls -la" })).toBe("ls -la");
  });
});

describe("PermissionSettings", () => {
  it("(test_permission_gate: test_settings_are_immutable_and_defensively_copied) copies its inputs", () => {
    const source: (PermissionRule | undefined)[] = [rule("deny", "shell")];
    const categories: Record<string, PermissionPolicy> = { shell: PermissionPolicy.AUTO };
    const settings = new PermissionSettings({
      policy: PermissionPolicy.AUTO,
      rules: source,
      categoryPolicies: categories,
    });
    source.length = 0;
    for (const key of Object.keys(categories)) {
      delete categories[key];
    }

    expect(settings.rules).toHaveLength(1);
    expect(settings.categoryPolicies[ToolCategory.SHELL]).toBe(PermissionPolicy.AUTO);
    expect(Object.isFrozen(settings.rules)).toBe(true);
    expect(Object.isFrozen(settings.categoryPolicies)).toBe(true);
  });

  it("(test_permission_gate: test_settings_drop_none_rules) drops empty rules", () => {
    expect(
      new PermissionSettings({ rules: [rule("deny", "shell"), undefined] }).rules,
    ).toHaveLength(1);
  });

  it("(test_permission_gate: test_defaults_are_readonly_confirm_ask) defaults", () => {
    const defaults = new PermissionSettings();
    expect(defaults.policy).toBe(PermissionPolicy.READONLY);
    expect(defaults.writeConfirmation).toBe(WriteConfirmation.CONFIRM);
    expect(defaults.browserPermissionMode).toBe(BrowserPermissionMode.ASK);
    expect(defaults.rules).toEqual([]);
    expect(defaults.categoryPolicies).toEqual({});
    expect(new PermissionGate().settings.policy).toBe(PermissionPolicy.READONLY);
  });
});

describe("READONLY whitelist", () => {
  it.each(["c_myserver_any_tool", "custom_write_tool", "run_subtask", "totally_unknown"])(
    "(test_permission_gate: test_readonly_denies_unclassified_tools) denies %s",
    (name) => {
      const result = gate(PermissionPolicy.READONLY, []).decide(call(name));
      expect(result.decision).toBe(PermissionDecision.DENY);
      expect(result.reason).toContain("只读");
    },
  );

  it.each([
    "read_file",
    "glob_files",
    "search_files",
    "list_files",
    "search",
    "grep",
    "task_list",
    "task_output",
    "process_list",
    "process_output",
    "ask_user",
    "skill_list",
    "skill_fetch",
    "image_understanding",
    "audio_understanding",
    "video_understanding",
    "schedule_list",
    "schedule_runs",
    "session_context",
  ])("(test_permission_gate: test_readonly_allows_every_whitelisted_tool) allows %s", (name) => {
    expect(decisionOf(gate(PermissionPolicy.READONLY, []), call(name))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_readonly_allow_rule_exempts_unclassified_tool) allow exempts", () => {
    const underTest = gate(PermissionPolicy.READONLY, [rule("allow", "c_myserver_any_tool")]);
    expect(decisionOf(underTest, call("c_myserver_any_tool"))).toBe(PermissionDecision.ALLOW);
    expect(decisionOf(underTest, call("custom_write_tool"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_readonly_deny_and_ask_rules_still_win_for_whitelisted_tools) rules win", () => {
    expect(
      decisionOf(gate(PermissionPolicy.READONLY, [rule("deny", "read_file")]), call("read_file")),
    ).toBe(PermissionDecision.DENY);
    expect(
      decisionOf(gate(PermissionPolicy.READONLY, [rule("ask", "read_file")]), call("read_file")),
    ).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_confirm_and_auto_keep_blacklist_semantics_for_unclassified_tools) blacklist semantics", () => {
    expect(decisionOf(gate(PermissionPolicy.CONFIRM, []), call("custom_write_tool"))).toBe(
      PermissionDecision.ALLOW,
    );
    expect(decisionOf(gate(PermissionPolicy.AUTO, []), call("custom_write_tool"))).toBe(
      PermissionDecision.ALLOW,
    );
    expect(decisionOf(gate(PermissionPolicy.CONFIRM, []), call("run_subtask"))).toBe(
      PermissionDecision.ASK,
    );
  });
});

describe("PermissionGate through the dispatcher", () => {
  const context = { sessionId: "s-1" };
  const plugins = (): PluginManager => {
    const manager = new PluginManager();
    manager.register("shell", (_toolContext, toolCall) => ToolResult.ok(toolCall.id, {}));
    manager.register("write_file", (_toolContext, toolCall) => ToolResult.ok(toolCall.id));
    return manager;
  };

  it("(test_permission_gate: test_dispatcher_surfaces_guard_deny_reason) surfaces guard reasons", async () => {
    const dispatcher = new ToolDispatcher(plugins(), {
      permissionHook: gate(PermissionPolicy.AUTO, []),
    });
    const result = await dispatcher.dispatch(context, call("shell", "sudo ls"));
    expect(result.success).toBe(false);
    expect(result.error).not.toBe("Permission denied by hook");
    expect(result.error?.trim()).toBeTruthy();
  });

  it("(test_permission_gate: test_dispatcher_keeps_legacy_deny_message_for_plain_hooks) keeps the hook message", async () => {
    const dispatcher = new ToolDispatcher(plugins(), {
      permissionHook: { onPermission: () => PermissionDecision.DENY },
    });
    const result = await dispatcher.dispatch(context, call("shell", "ls"));
    expect(result.success).toBe(false);
    expect(result.error).toBe("Permission denied by hook");
  });

  it("(test_permission_gate: test_dispatcher_surfaces_rule_and_write_reasons) surfaces rule reasons", async () => {
    const dispatcher = new ToolDispatcher(plugins(), {
      permissionHook: gate(PermissionPolicy.AUTO, [rule("deny", "write_file")]),
    });
    const result = await dispatcher.dispatch(context, call("write_file"));
    expect(result.error).toBe("工具 write_file 命中权限规则 (deny)");
  });

  it("(test_permission_gate: test_gate_evaluate_and_on_permission_agree) evaluate and onPermission agree", async () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    const denied = call("shell", "sudo ls");
    expect(underTest.evaluate("s-1", denied).decision).toBe(PermissionDecision.DENY);
    expect((await underTest.onPermission("s-1", denied)).decision).toBe(PermissionDecision.DENY);
    expect(await underTest.evaluate("s-1", call("read_file"))).toEqual({
      decision: PermissionDecision.ALLOW,
    });
  });

  it("(test_permission_gate: test_auto_guard_denies_indirect_execution_end_to_end) denies indirect execution", () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    for (const command of [
      "find . -name '*.py' -exec rm -rf / {} +",
      "find / -delete",
      "git -c alias.x='!rm -rf /' x",
    ]) {
      const result = underTest.decide(call("shell", command));
      expect(result.decision, command).toBe(PermissionDecision.DENY);
      expect(result.reason, command).toBeTruthy();
    }
    expect(decisionOf(underTest, call("shell", "find . -name '*.py'"))).toBe(
      PermissionDecision.ALLOW,
    );
    expect(decisionOf(underTest, call("shell", "git -c color.ui=always status"))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_auto_denies_wrapped_and_inline_assignment_payloads_end_to_end) wrapped and inline payloads", () => {
    const underTest = gate(PermissionPolicy.AUTO, []);
    for (const command of [
      "FOO=bar rm -rf /",
      "find . | xargs rm -rf ~",
      "timeout 5 rm -rf /",
      "busybox find . -exec rm {} +",
      "git difftool --extcmd='rm -rf /' HEAD~1",
      "git --exec-path=/tmp/evil status",
      "git config alias.x '!rm -rf /'",
      "GIT_CONFIG_COUNT=1 git x",
      "EDITOR=vim git commit -m msg",
    ]) {
      const result = underTest.decide(call("shell", command));
      expect(result.decision, command).toBe(PermissionDecision.DENY);
      expect(result.reason, command).toBeTruthy();
    }
    for (const command of [
      "git ls-files --deleted | xargs rm",
      "FOO=bar ls",
      "LANG=C.UTF-8 NODE_ENV=production node server.js",
      "git config --get core.pager",
      "busybox --list",
    ]) {
      expect(decisionOf(underTest, call("shell", command)), command).toBe(PermissionDecision.ALLOW);
    }
  });

  it("(test_permission_gate: test_auto_checks_commands_beyond_the_analysis_budget_end_to_end) beyond the budget", () => {
    const padding = Array.from({ length: 70 }, (_, index) => `echo ${index}`).join("; ");
    const underTest = gate(PermissionPolicy.AUTO, []);
    const denied = underTest.decide(call("shell", `${padding}; rm -rf /`));
    expect(denied.decision).toBe(PermissionDecision.DENY);
    expect(denied.reason).toContain("rm");
    // The padding itself is harmless: AUTO still allows it, CONFIRM still asks because it is opaque.
    expect(decisionOf(underTest, call("shell", `${padding}; ls`))).toBe(PermissionDecision.ALLOW);
    expect(decisionOf(gate(PermissionPolicy.CONFIRM, []), call("shell", `${padding}; ls`))).toBe(
      PermissionDecision.ASK,
    );
  });

  it("(test_permission_gate: test_inline_assignment_prefix_rules_match_the_command_after_the_assignment) prefix rules", () => {
    const denied = gate(PermissionPolicy.CONFIRM, [rule("deny", undefined, "git push")]);
    expect(decisionOf(denied, call("shell", "GIT_DIR=/tmp/x git push origin main"))).toBe(
      PermissionDecision.DENY,
    );
    // A rule that was written with the assignment in it keeps matching the same commands.
    const prefixed = gate(PermissionPolicy.CONFIRM, [rule("deny", undefined, "FOO=bar rm")]);
    expect(decisionOf(prefixed, call("shell", "FOO=bar rm -rf build"))).toBe(
      PermissionDecision.DENY,
    );
    expect(decisionOf(prefixed, call("shell", "rm -rf build"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_wrapper_prefix_rules_match_the_wrapped_command) wrapper prefix rules", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, [rule("deny", undefined, "sudo")]);
    expect(decisionOf(underTest, call("shell", "xargs -n 1 sudo reboot"))).toBe(
      PermissionDecision.DENY,
    );
  });
});

// --- credential-path hard deny before confirmation (CONFIRM mode, aligned with Electron) ---

describe("PermissionGate credential-path hard deny under CONFIRM", () => {
  it("(test_permission_gate: test_confirm_denies_sensitive_read_before_confirmation) sensitive read", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    const result = underTest.decide(call("shell", "cat ~/.ssh/id_rsa"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("用户确认也无法放行");
  });

  it("(test_permission_gate: test_confirm_denies_sensitive_write_before_confirmation) sensitive write", () => {
    // 可执行名清单（tee/cp）与重定向写入两条通路都硬拒绝，与 AUTO 档口径一致
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("shell", "tee ~/.zshrc < payload"))).toBe(
      PermissionDecision.DENY,
    );
  });

  it("(test_permission_gate: test_confirm_denies_redirect_write_to_sensitive_path_before_confirmation) redirect write", () => {
    // echo 重定向写凭据路径：CONFIRM 下用户确认也不能放行
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    const result = underTest.decide(call("shell", "echo evil >> ~/.zshrc"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("用户确认也无法放行");
  });

  it("(test_permission_gate: test_confirm_denies_sensitive_read_even_for_non_mutating_command) non-mutating ls", () => {
    // ls 非变更命令在 CONFIRM 下原本直接 ALLOW，凭据路径同样必须硬拒绝
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("shell", "ls ~/.ssh/"))).toBe(PermissionDecision.DENY);
  });

  it("(test_permission_gate: test_confirm_denies_sensitive_path_in_wrapped_command) wrapped bash -c", () => {
    // 包装命令（bash -c）展开后仍命中敏感路径，CONFIRM 下同样硬拒绝
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("shell", "bash -c 'cat ~/.ssh/id_rsa'"))).toBe(
      PermissionDecision.DENY,
    );
  });

  it("(test_permission_gate: test_confirm_allow_rule_remains_admin_escape_hatch_for_sensitive_paths) allow rule escape hatch", () => {
    // 显式 allow 规则是管理员豁免通道，保持可绕过（与既有 allow 语义一致）
    const underTest = gate(PermissionPolicy.CONFIRM, [rule("allow", "shell")]);
    expect(decisionOf(underTest, call("shell", "cat ~/.ssh/id_rsa"))).toBe(
      PermissionDecision.ALLOW,
    );
  });

  it("(test_permission_gate: test_confirm_benign_commands_keep_asking) benign commands unchanged", () => {
    const underTest = gate(PermissionPolicy.CONFIRM, []);
    expect(decisionOf(underTest, call("shell", "cat README.md"))).toBe(PermissionDecision.ASK);
    expect(decisionOf(underTest, call("shell", "ls -la"))).toBe(PermissionDecision.ASK);
  });

  it("(test_permission_gate: test_auto_sensitive_deny_message_unchanged) AUTO message unchanged", () => {
    // AUTO 档守卫文案与行为保持不变
    const result = gate(PermissionPolicy.AUTO, []).decide(call("shell", "cat ~/.ssh/id_rsa"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("当前为自动模式");
  });
});
