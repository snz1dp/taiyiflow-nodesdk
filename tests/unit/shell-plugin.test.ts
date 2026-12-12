import { type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionDecision, PermissionPolicy } from "../../src/hooks.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { PluginManager, type ToolExecutionContext } from "../../src/plugins/manager.js";
import { BackgroundProcessRegistry, ManagedProcess } from "../../src/plugins/processes.js";
import { ShellPlugin, shouldScan, withDefaultGrepExcludes } from "../../src/plugins/shell.js";
import { FILE_SEARCH_SKIP_DIRS } from "../../src/plugins/search.js";
import { WorkspaceAudit, type AuditLimits } from "../../src/plugins/workspace.js";
import { PermissionGate, analyzeCommandArguments } from "../../src/security/gate.js";
import { PermissionSettings } from "../../src/security/permission.js";
import { ToolDispatcher } from "../../src/tools/dispatch.js";
import type { UserInteractionRequest } from "../../src/plugins/interaction.js";

const spawnCalls = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: ((...args: unknown[]) => {
      spawnCalls.options.push((args[2] ?? {}) as Record<string, unknown>);
      return (actual.spawn as (...inner: unknown[]) => ChildProcess)(...args);
    }) as typeof actual.spawn,
  };
});

const NODE = process.execPath;
const SLEEP = "setTimeout(() => {}, 60_000)";
const CREATE = "require('node:fs').writeFileSync('artifact.txt', '')";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let root: string;
let outside: string;
const plugins: ShellPlugin[] = [];
const managers: PluginManager[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "taiyiflow-shell-")));
  outside = mkdtempSync(path.join(tmpdir(), "taiyiflow-outside-"));
  spawnCalls.options.length = 0;
});

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.close();
  }
  for (const plugin of plugins.splice(0)) {
    await plugin.close();
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const COMMAND_TOOLS = new Set(["shell", "bash", "execute_command", "shell_exec"]);
const pluginManagers = new WeakMap<ShellPlugin, PluginManager>();

function shell(
  allowed: readonly string[] = [NODE],
  init: Parameters<typeof ShellPlugin.register>[3] = {},
): ShellPlugin {
  const { manager, plugin } = register(allowed, init);
  pluginManagers.set(plugin, manager);
  return plugin;
}

function register(
  allowed: readonly string[] = [NODE],
  init: Parameters<typeof ShellPlugin.register>[3] = {},
): { manager: PluginManager; plugin: ShellPlugin } {
  const manager = new PluginManager();
  managers.push(manager);
  const plugin = ShellPlugin.register(manager, root, allowed, init);
  plugins.push(plugin);
  return { manager, plugin };
}

function context(
  sessionId = "session",
  extra: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return { sessionId, ...extra };
}

function call(id: string, args: Record<string, unknown>, name = "shell_exec"): ToolCall {
  return ToolCall.fromWire({ id, name, arguments: args });
}

function code(source: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { command: NODE, args: ["-e", source], ...extra };
}

function scanCall(
  source = "",
  declared?: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const args: Record<string, unknown> = { scan_workspace: true, ...extra };
  if (declared) {
    args["fileOperations"] = [declared];
  }
  return call("call-1", code(source, args));
}

function body(result: ToolResult): Record<string, unknown> {
  return result.result as Record<string, unknown>;
}

function nested(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function operations(result: ToolResult): Record<string, unknown>[] {
  return body(result)["file_operations"] as Record<string, unknown>[];
}

function limits(maxDepth = 12, maxEntries = 20_000): AuditLimits {
  return { maxDepth, maxEntries, maxScanMs: 5_000, maxHashes: 32, maxHashBytes: 1024 * 1024 };
}

async function run(plugin: ShellPlugin, toolCall: ToolCall, ctx = context()): Promise<ToolResult> {
  const manager = pluginManagers.get(plugin);
  if (COMMAND_TOOLS.has(toolCall.name) || manager === undefined) {
    return await plugin.execute(ctx, toolCall);
  }
  return await manager.execute(ctx, toolCall);
}

async function awaitExit(
  plugin: ShellPlugin,
  ctx: ToolExecutionContext,
  handle: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = body(
      await plugin.processOutput(ctx, call("read", { process_handle: handle }, "process_output")),
    );
    if (result["exit_code"] !== null) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new Error("background process did not exit");
    }
    await sleep(20);
  }
}

async function waitExited(entry: ManagedProcess, ms = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("process did not exit")), ms);
  });
  await Promise.race([entry.exited, timeout]).finally(() => clearTimeout(timer));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectDead(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (alive(pid)) {
    if (Date.now() > deadline) {
      throw new Error(`process ${pid} is still alive`);
    }
    await sleep(25);
  }
}

async function startBackground(
  plugin: ShellPlugin,
  ctx: ToolExecutionContext,
  id: string,
  source = SLEEP,
) {
  const started = await run(
    plugin,
    call(id, code(source, { background: true, scan_workspace: false })),
    ctx,
  );
  expect(started.success).toBe(true);
  const handle = body(started)["process_handle"] as string;
  const entry = plugin.processes.find(handle, ctx.sessionId);
  if (!entry) {
    throw new Error("background process was not registered");
  }
  return { handle, entry };
}

describe("ShellPlugin contract", () => {
  it("(test_shell_contract: test_structured_args_are_literals_not_shell_text) passes args verbatim", async () => {
    const plugin = shell();
    const literal = "a b; echo injected && rm -rf /";
    const result = await run(
      plugin,
      call(
        "1",
        code("console.log(process.argv[1])", {
          args: ["-e", "console.log(process.argv[1])", literal],
        }),
      ),
    );
    expect(result.success).toBe(true);
    expect((body(result)["output"] as string).trim()).toBe(literal);
    expect(body(result)["exitCode"]).toBe(0);
  });

  it("(test_shell_contract: test_structured_args_take_priority_over_command_string) fails for a non-executable argv[0]", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      call("1", { command: `${NODE} --ignored`, args: ["-e", "console.log('structured')"] }),
    );
    expect(result.success).toBe(false);
  });

  it("(test_shell_contract: test_invalid_args_shape_rejected) rejects non-string args", async () => {
    const plugin = shell();
    const result = await run(plugin, call("1", { command: NODE, args: ["-e", 42] }));
    expect(result.success).toBe(false);
    expect(result.error).toContain("args");
  });

  it("(test_shell_contract: test_env_merge_and_invalid_env) merges env and rejects invalid names", async () => {
    const plugin = shell();
    const script =
      "console.log(process.env.TAIYI_TEST_VAR); console.log(process.env.PATH !== undefined)";
    const result = await run(
      plugin,
      call("1", code(script, { env: { TAIYI_TEST_VAR: "custom-value" } })),
    );
    expect(result.success).toBe(true);
    expect((body(result)["output"] as string).trimEnd().split(/\r?\n/)).toEqual([
      "custom-value",
      "true",
    ]);
    const invalid = await run(plugin, call("2", code("", { env: { "A=B": "x" } })));
    expect(invalid.success).toBe(false);
  });

  it("(test_shell_contract: test_stdin_is_delivered_to_foreground_process) delivers stdin", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      call(
        "1",
        code(
          "let data='';process.stdin.on('data',c=>data+=c).on('end',()=>console.log(data.trim().toUpperCase()))",
          { stdin: "hello stdin" },
        ),
      ),
    );
    expect(result.success).toBe(true);
    expect((body(result)["output"] as string).trim()).toBe("HELLO STDIN");
  });

  it("(test_shell_contract: test_stdin_and_stdin_prompt_are_mutually_exclusive) rejects both", async () => {
    const plugin = shell();
    const result = await run(plugin, call("1", code("", { stdin: "x", stdinPrompt: "y" })));
    expect(result.success).toBe(false);
  });

  it("(test_shell_contract: test_stdin_prompt_without_handler_fails_closed) fails closed without a handler", async () => {
    const plugin = shell();
    const result = await run(plugin, call("1", code("", { stdinPrompt: "需要输入" })));
    expect(result.success).toBe(false);
    expect(result.error).toContain("interaction handler");
  });

  const STDIN_ECHO =
    "let data='';process.stdin.on('data',c=>data+=c).on('end',()=>console.log(data.trim().toUpperCase()))";

  it("asks the user interaction handler for stdinPrompt and feeds the answer", async () => {
    const asked: UserInteractionRequest[] = [];
    const plugin = shell([NODE], {
      userInteractionHandler: {
        ask: async (request, signal) => {
          asked.push(request);
          expect(signal.aborted).toBe(false);
          return { answers: { stdin: ["typed answer"] } };
        },
      },
    });
    const result = await run(plugin, call("1", code(STDIN_ECHO, { stdinPrompt: "  需要输入  " })), {
      sessionId: "session",
      workspace: root,
    });
    expect(result.success).toBe(true);
    expect((body(result)["output"] as string).trim()).toBe("TYPED ANSWER");
    expect(asked).toEqual([
      {
        flowId: undefined,
        sessionId: "session",
        runId: undefined,
        taskId: undefined,
        questions: [{ id: "stdin", prompt: "需要输入" }],
        images: [],
        timeoutSeconds: 300,
      },
    ]);
  });

  it("fails stdinPrompt when the user cancels the question", async () => {
    const plugin = shell([NODE], {
      userInteractionHandler: {
        ask: async () => ({ answers: { stdin: ["ignored"] }, cancelled: true }),
      },
    });
    const result = await run(plugin, call("1", code(STDIN_ECHO, { stdinPrompt: "需要输入" })));
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
  });

  it("fails stdinPrompt when the handler throws or returns an oversized answer", async () => {
    let answers: string[] = [];
    const plugin = shell([NODE], {
      userInteractionHandler: {
        ask: async () => {
          if (answers.length === 0) {
            throw new Error("handler unavailable");
          }
          return { answers: { stdin: answers } };
        },
      },
    });
    const failed = await run(plugin, call("1", code(STDIN_ECHO, { stdinPrompt: "需要输入" })));
    expect(failed.success).toBe(false);
    expect(failed.error).toContain("handler unavailable");
    answers = ["x".repeat(1_000_001)];
    const oversized = await run(plugin, call("2", code(STDIN_ECHO, { stdinPrompt: "需要输入" })));
    expect(oversized.success).toBe(false);
    expect(oversized.error).toContain("size limit");
  });

  it("(test_shell_contract: test_per_call_timeout_overrides_default) honours per-call timeout", async () => {
    const plugin = shell([NODE], { timeoutMs: 30_000 });
    const result = await run(plugin, call("1", code(SLEEP, { timeout: 0.05 })));
    expect(result.success).toBe(false);
    expect(body(result)["timedOut"]).toBe(true);
    expect(result.error).toContain("0.05");
    expect((await run(plugin, call("2", code("", { timeout: 0 })))).success).toBe(false);
    expect((await run(plugin, call("3", code("", { timeout: 99_999 })))).success).toBe(false);
  });

  it("(test_shell_contract: test_working_directory_alias_and_precedence) resolves cwd aliases", async () => {
    mkdirSync(path.join(root, "sub"));
    const plugin = shell();
    const script = "console.log(require('node:path').basename(process.cwd()))";
    const alias = await run(plugin, call("1", code(script, { workingDirectory: "sub" })));
    expect(alias.success).toBe(true);
    expect((body(alias)["output"] as string).trim()).toBe("sub");
    const snake = await run(plugin, call("2", code(script, { working_directory: "sub" })));
    expect((body(snake)["output"] as string).trim()).toBe("sub");
    const both = await run(plugin, call("3", code(script, { workingDirectory: "sub", cwd: "." })));
    expect((body(both)["output"] as string).trim()).toBe("sub");
    const escaped = await run(plugin, call("4", code(script, { workingDirectory: ".." })));
    expect(escaped.success).toBe(false);
  });

  it("(test_shell_contract: test_expect_json_parses_output) parses JSON output on request", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      call("1", code("console.log('{\"ok\": true}')", { expectJson: true })),
    );
    expect(result.success).toBe(true);
    expect(body(result)["json"]).toEqual({ ok: true });
    const plain = await run(
      plugin,
      call("2", code("console.log('not json')", { expectJson: true })),
    );
    expect(plain.success).toBe(true);
    expect(body(plain)["json"]).toBeNull();
  });

  it("(test_shell_contract: test_background_task_name_and_stdin) names a background task and feeds stdin", async () => {
    const plugin = shell();
    const started = await run(
      plugin,
      call(
        "1",
        code("let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(d.trim()))", {
          background: true,
          stdin: "bg input",
          taskName: "演示任务",
        }),
      ),
    );
    expect(started.success).toBe(true);
    expect(body(started)["task_name"]).toBe("演示任务");
    const handle = body(started)["process_handle"] as string;
    const entry = plugin.processes.find(handle, "session");
    expect(entry).toBeDefined();
    await waitExited(entry as ManagedProcess);
    const output = await run(plugin, call("2", { process_handle: handle }, "task_output"));
    expect(nested(body(output)["stdout"])["data"] as string).toContain("bg input");
  });

  it("(test_shell_contract: test_task_delete_requires_handle_and_rejects_running) separates delete from cleanup", async () => {
    const plugin = shell();
    const missing = await run(plugin, call("1", {}, "task_delete"));
    expect(missing.success).toBe(false);
    expect(missing.error).toContain("process_handle");

    const { handle } = await startBackground(plugin, context(), "2");
    const running = await run(plugin, call("3", { process_handle: handle }, "task_delete"));
    expect(running.success).toBe(false);
    expect(running.error).toContain("still running");
    const swept = await run(plugin, call("4", {}, "task_cleanup"));
    expect(swept.success).toBe(true);
    expect(plugin.processes.find(handle, "session")).toBeDefined();

    await run(plugin, call("5", { process_handle: handle }, "task_stop"));
    const entry = plugin.processes.find(handle, "session") as ManagedProcess;
    await waitExited(entry);
    const deleted = await run(plugin, call("6", { process_handle: handle }, "task_delete"));
    expect(deleted.success).toBe(true);
    expect(body(deleted)["removed"]).toBe(true);
    expect(plugin.processes.find(handle, "session")).toBeUndefined();
  });

  it("(test_shell_contract: test_registered_task_tools_have_distinct_handlers) registers distinct task tools", async () => {
    const { manager } = register();
    for (const name of [
      "task_delete",
      "task_cleanup",
      "process_cleanup",
      "process_list",
      "process_list",
    ]) {
      expect(manager.hasHandler(name)).toBe(true);
    }
    expect(manager.getDefinition("task_delete")?.description).toContain("Delete one finished");
    expect(manager.getDefinition("task_cleanup")?.description).toContain("batch");
    const missing = await manager.execute(context(), call("1", {}, "task_delete"));
    expect(missing.success).toBe(false);
    const batch = await manager.execute(context(), call("2", {}, "task_cleanup"));
    expect(batch.success).toBe(true);
    expect(body(batch)).toEqual({ removed: 0 });
  });

  it("(test_shell_contract: test_structured_args_reach_permission_guard) lets the guard analyze structured args", () => {
    const arguments_ = { command: "find", args: [".", "-delete"] };
    const analysis = analyzeCommandArguments(arguments_);
    expect(analysis).toBeDefined();
    expect(analysis?.candidates[0]?.executableBase).toBe("find");
    const gate = new PermissionGate(new PermissionSettings());
    const decision = gate.decide(
      ToolCall.fromWire({ id: "1", name: "shell_exec", arguments: arguments_ }),
    );
    expect(decision.decision).toBe(PermissionDecision.DENY);

    const literal = analyzeCommandArguments({ command: "echo", args: ["a; rm -rf /"] });
    expect(literal).toBeDefined();
    expect(literal?.candidates.map((item) => item.executableBase)).toEqual(["echo"]);
  });

  it("(test_shell_contract: test_recursive_grep_gets_default_exclude_dirs) appends default excludes", () => {
    const rewritten = withDefaultGrepExcludes(["grep", "-rl", "needle", "."]);
    const size = FILE_SEARCH_SKIP_DIRS.size;
    expect(rewritten).toHaveLength(1 + size + 3);
    expect(rewritten[0]).toBe("grep");
    const excludes = rewritten.slice(1, 1 + size).map((arg) => arg.replace("--exclude-dir=", ""));
    expect(new Set(excludes)).toEqual(new Set(FILE_SEARCH_SKIP_DIRS));
    expect(
      rewritten.slice(1, 1 + size).filter((arg) => arg === "--exclude-dir=*.egg-info"),
    ).toHaveLength(1);
    expect(rewritten.slice(1 + size)).toEqual(["-rl", "needle", "."]);
  });

  it.each([
    ["grep", "-R", "-i", "needle"],
    ["grep", "--dereference-recursive", "needle"],
    ["/usr/bin/GREP.exe", "-r", "needle"],
    ["C:\\bin\\grep.EXE", "-R", "needle"],
  ])("(test_shell_contract: test_grep_excludes_follow_the_recursive_flag) %j", (...arguments_) => {
    expect(withDefaultGrepExcludes(arguments_)[1]?.startsWith("--exclude-dir=")).toBe(true);
  });

  it.each([
    ["grep", "needle", "a.txt"],
    ["grep", "-r", "--exclude-dir=dist", "needle"],
    ["grep", "-r", "--no-exclude-dir=dist", "needle"],
    ["grep", "--", "-r"],
    ["find", "-r", "."],
    ["egrep", "-r", "needle"],
    ["rg", "needle"],
    [],
  ])(
    "(test_shell_contract: test_grep_without_recursion_or_with_own_excludes_is_untouched) %j",
    (...arguments_) => {
      expect(withDefaultGrepExcludes(arguments_)).toEqual(arguments_);
    },
  );

  it("(test_shell_contract: test_recursive_grep_skips_excluded_dirs_unless_caller_excludes_others) runs grep", async () => {
    mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "dep", "dep.txt"), "needle\n");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "main.txt"), "needle\n");
    const plugin = shell(["grep"]);

    const defaulted = await run(plugin, call("1", { command: "grep -rl needle ." }));
    expect(defaulted.success, defaulted.error).toBe(true);
    expect(body(defaulted)["exitCode"]).toBe(0);
    expect(body(defaulted)["output"]).toContain("main.txt");
    expect(body(defaulted)["output"]).not.toContain("dep.txt");

    const own = await run(
      plugin,
      call("2", { command: "grep", args: ["-rl", "--exclude-dir=src", "needle", "."] }),
    );
    expect(own.success, own.error).toBe(true);
    expect(body(own)["exitCode"]).toBe(0);
    expect(body(own)["output"]).toContain("dep.txt");
    expect(body(own)["output"]).not.toContain("main.txt");
  });
});

describe("ShellPlugin security (AGENTS.md)", () => {
  it("(AGENTS.md: Shell spawn) never spawns through a system shell and detaches on POSIX", async () => {
    const plugin = shell(["printf", NODE]);
    const result = await run(
      plugin,
      call("1", { command: 'printf "%s" "a; echo injected | cat > x"' }),
    );
    expect(result.success, result.error).toBe(true);
    expect(body(result)["output"]).toBe("a; echo injected | cat > x");
    expect(spawnCalls.options.length).toBeGreaterThan(0);
    for (const options of spawnCalls.options) {
      expect(options["shell"]).toBeUndefined();
      expect(options["cwd"]).toBe(root);
      if (process.platform !== "win32") {
        expect(options["detached"]).toBe(true);
      }
    }
  });

  it("(AGENTS.md: Shell allow-list) is closed by default", async () => {
    const { manager } = register();
    for (const command of ["printf hi", "ls", "node -e 1"]) {
      const result = await manager.execute(context(), call("1", { command }));
      expect(result.success).toBe(false);
      expect(result.error).toBe(`Command not in whitelist: ${command}`);
    }
    expect(spawnCalls.options).toHaveLength(0);
  });

  it("(AGENTS.md: Shell allow-list) rejects unbalanced quoting and a missing executable", async () => {
    const plugin = shell(["printf", "definitely-missing-binary"]);
    const unbalanced = await run(plugin, call("1", { command: 'printf "unterminated' }));
    expect(unbalanced.success).toBe(false);
    const missing = await run(plugin, call("2", { command: "definitely-missing-binary" }));
    expect(missing.success).toBe(false);
    expect(spawnCalls.options).toHaveLength(1);
  });

  it("(AGENTS.md: Shell guard) a dangerous allow-listed command is denied by the permission gate", async () => {
    const { manager } = register(["find", "rm", "printf"]);
    const dispatcher = new ToolDispatcher(manager, {
      permissionHook: new PermissionGate(new PermissionSettings({ policy: PermissionPolicy.AUTO })),
    });
    const deleted = await dispatcher.dispatch(
      context(),
      call("1", { command: "find", args: [".", "-delete"] }),
    );
    expect(deleted.success).toBe(false);
    expect(deleted.error).toContain("find");
    const removed = await dispatcher.dispatch(
      context(),
      call("2", { command: "rm", args: ["-rf", "~"] }),
    );
    expect(removed.success).toBe(false);
    expect(spawnCalls.options).toHaveLength(0);

    const allowed = await dispatcher.dispatch(
      context(),
      call("3", { command: "printf", args: ["ok"] }),
    );
    expect(allowed.success).toBe(true);
    expect(body(allowed)["output"]).toBe("ok");
  });

  it("(AGENTS.md: Shell output limit) truncates foreground output at the limit", async () => {
    const plugin = shell([NODE], { maxOutputChars: 64 });
    const result = await run(plugin, call("1", code("console.log('x'.repeat(1000))")));
    expect(result.success).toBe(true);
    expect((body(result)["output"] as string).length).toBe(64);
    expect(body(result)["outputTruncated"]).toBe(true);
  });

  it("(AGENTS.md: Shell output limit) bounds background output per stream", async () => {
    const plugin = shell([NODE], {
      processRegistry: new BackgroundProcessRegistry({ outputCapacity: 256 }),
    });
    const { handle } = await startBackground(
      plugin,
      context(),
      "1",
      "console.log('y'.repeat(1000))",
    );
    const finished = await awaitExit(plugin, context(), handle);
    const stdout = nested(finished["stdout"]);
    expect((stdout["data"] as string).length).toBe(256);
    expect(stdout["dropped_chars"]).toBeGreaterThan(0);
    expect(stdout["offset_reset"]).toBe(true);
  });

  it("(AGENTS.md: Shell timeout) kills the foreground child on timeout", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      call("1", code(`console.log(process.pid); ${SLEEP}`, { timeout: 0.3 })),
    );
    expect(result.success).toBe(false);
    expect(body(result)["timedOut"]).toBe(true);
    const pid = Number.parseInt((body(result)["output"] as string).trim(), 10);
    expect(Number.isInteger(pid)).toBe(true);
    await expectDead(pid);
  });

  it("(AGENTS.md: Shell cancellation) kills the foreground child when the run is cancelled", async () => {
    const plugin = shell();
    let cancelled = false;
    const started = path.join(root, "started");
    const running = run(
      plugin,
      call("1", code(`require('node:fs').writeFileSync('started', String(process.pid)); ${SLEEP}`)),
      context("session", { cancellationRequested: () => cancelled }),
    );
    const deadline = Date.now() + 5_000;
    while (!exists(started) && Date.now() < deadline) {
      await sleep(10);
    }
    const pid = Number.parseInt(readFileSync(started, "utf8"), 10);
    cancelled = true;
    await expect(running).rejects.toThrow(/cancelled/i);
    await expectDead(pid);
  });

  it("(AGENTS.md: Shell background handle) uses private session-scoped handles", async () => {
    const plugin = shell();
    const { handle, entry } = await startBackground(plugin, context("owner"), "1");
    expect(handle).toMatch(uuidPattern);
    expect(handle).not.toBe(String(entry.child.pid));
    expect(entry.child.pid).toBeDefined();
    expect(entry.describe()).not.toHaveProperty("pid");

    const foreign = await run(
      plugin,
      call("2", { process_handle: handle }, "process_stop"),
      context("other"),
    );
    expect(foreign.success).toBe(false);
    expect(foreign.error).toContain("Unknown or lost process handle");
    expect(nested(foreign.result)).toEqual({
      status: "lost",
      error: "unknown_or_lost",
      process_handle: handle,
    });
    expect(entry.status).toBe("running");

    const listed = body(await run(plugin, call("3", {}, "process_list"), context("other")));
    expect(listed).toEqual({ processes: [] });

    await run(plugin, call("4", { handle }, "task_stop"), context("owner"));
    await waitExited(entry);
    expect(entry.status).toBe("stopped");
    expect(entry.returnCode).toBe(-9);
    expect(
      (await run(plugin, call("5", { handle }, "task_cleanup"), context("owner"))).success,
    ).toBe(true);
    const lost = await run(plugin, call("6", { handle }, "task_output"), context("owner"));
    expect(lost.success).toBe(false);
    expect(lost.error).toContain("Unknown or lost process handle");
    expect(
      (await run(plugin, call("7", { handle: "   " }, "task_stop"), context("owner"))).error,
    ).toContain("<missing>");
  });

  it("(AGENTS.md: Shell process tree) stopping a handle takes down its whole process tree", async () => {
    const plugin = shell();
    const tree = `const { spawn } = require('node:child_process');
const grand = spawn(process.execPath, ['-e', ${JSON.stringify(SLEEP)}], { stdio: 'inherit' });
console.log(grand.pid);
${SLEEP}`;
    const started = await run(
      plugin,
      call("1", code(tree, { background: true, scan_workspace: false })),
    );
    const handle = body(started)["process_handle"] as string;
    const entry = plugin.processes.find(handle, "session") as ManagedProcess;
    const deadline = Date.now() + 5_000;
    let grandchild: number | undefined;
    while (grandchild === undefined && Date.now() < deadline) {
      const data = entry.stdout.output(0)["data"];
      if (data.trim()) {
        grandchild = Number.parseInt(data.trim(), 10);
      } else {
        await sleep(10);
      }
    }
    expect(grandchild).toBeDefined();
    expect(alive(grandchild as number)).toBe(true);

    await run(plugin, call("2", { process_handle: handle }, "process_stop"));
    await waitExited(entry);
    expect(entry.status).toBe("stopped");
    await expectDead(grandchild as number);
  });

  it("(AGENTS.md: Shell registry limit) rejects a process beyond the registry limit and kills it", async () => {
    const plugin = shell([NODE], {
      processRegistry: new BackgroundProcessRegistry({ maxProcesses: 1 }),
    });
    await startBackground(plugin, context(), "1");
    const second = await run(plugin, call("2", code(SLEEP, { background: true })));
    expect(second.success).toBe(false);
    expect(second.error).toContain("Background process limit reached");
    expect(plugin.processes.list("session")).toHaveLength(1);
  });

  it("(AGENTS.md: Shell close) the agent-level close leaves no orphan", async () => {
    const { manager, plugin } = register();
    const { entry } = await startBackground(plugin, context("session-1"), "1");
    const pid = entry.child.pid as number;
    expect(alive(pid)).toBe(true);

    await manager.close();

    await expectDead(pid);
    expect(plugin.processes.list("session-1")).toHaveLength(0);
  });

  it("(AGENTS.md: Shell sandbox) the cwd is the workspace and nothing runs outside it", async () => {
    const plugin = shell([NODE]);
    const result = await run(plugin, call("1", code("console.log(process.cwd())")));
    expect((body(result)["output"] as string).trim()).toBe(root);
    const outsideDir = await run(plugin, call("2", code("console.log('ran')", { cwd: outside })));
    expect(outsideDir.success).toBe(false);
    expect(outsideDir.error).toContain("escapes the shell sandbox");
    const declared = await run(
      plugin,
      call("3", code("", { fileOperations: [{ type: "create", path: outside }] })),
    );
    expect(body(declared)["file_operations"]).toBeUndefined();
    expect(nested(body(declared)["workspace_audit"])["declared_operations"]).toBe(0);
  });
});

function exists(target: string): boolean {
  try {
    readFileSync(target);
    return true;
  } catch {
    return false;
  }
}

describe("ShellPlugin workspace audit", () => {
  const ctx = () => context("session-1", { runId: "run-1" });

  it("(test_shell_workspace_audit: test_workspace_scan_reports_undeclared_artifact_metadata) reports scanned artifacts", async () => {
    const plugin = shell();
    const result = await run(plugin, scanCall(CREATE), ctx());
    expect(result.success).toBe(true);
    const audit = nested(body(result)["workspace_audit"]);
    expect(audit["enabled"]).toBe(true);
    expect(audit["complete"]).toBe(true);
    expect(audit["degradation_reasons"]).toEqual([]);
    expect(String(audit["note"])).toContain("not a complete transaction record");
    expect(audit["scan_changes"]).toBe(1);
    expect(audit["declared_operations"]).toBe(0);
    const [artifact] = operations(result);
    expect(artifact).toBeDefined();
    if (!artifact) {
      throw new Error("artifact was not reported");
    }
    expect(artifact).toMatchObject({
      type: "create",
      path: path.join(root, "artifact.txt"),
      size: 0,
      source: "workspace_scan",
    });
    expect(artifact).toHaveProperty("mtime");
    expect(String(artifact["sha256"])).toHaveLength(64);
  });

  it("(test_shell_workspace_audit: test_declared_and_scanned_artifacts_are_deduplicated) deduplicates declarations", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      scanCall(CREATE, { type: "create", path: "artifact.txt" }),
      ctx(),
    );
    expect(result.success).toBe(true);
    const [declared] = operations(result);
    expect(declared).toEqual({
      type: "create",
      path: path.join(root, "artifact.txt"),
      size: 0,
      mtime: declared?.["mtime"],
    });
    const audit = nested(body(result)["workspace_audit"]);
    expect(audit["declared_operations"]).toBe(1);
    expect(audit["scan_changes"]).toBe(0);
  });

  it("(test_shell_workspace_audit: test_non_artifact_declaration_is_also_excluded_from_scan) hides non-artifacts", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      scanCall("require('node:fs').writeFileSync('temporary.txt', '')", {
        type: "create",
        path: "temporary.txt",
        is_artifact: false,
      }),
      ctx(),
    );
    expect(result.success).toBe(true);
    expect(body(result)).not.toHaveProperty("file_operations");
    expect(nested(body(result)["workspace_audit"])).toMatchObject({
      complete: true,
      scan_changes: 0,
    });
  });

  it("(test_shell_workspace_audit: test_refreshed_baseline_does_not_report_the_same_artifact_twice) reports once", async () => {
    const plugin = shell();
    expect(operations(await run(plugin, scanCall(CREATE), ctx()))).toHaveLength(1);
    const second = await run(plugin, scanCall(), ctx());
    expect(second.success).toBe(true);
    expect(nested(body(second)["workspace_audit"])["complete"]).toBe(true);
    expect(body(second)).not.toHaveProperty("file_operations");
  });

  it("(test_shell_workspace_audit: test_foreground_scan_reports_edits_without_session_attribution) reports foreign edits", async () => {
    const plugin = shell();
    const external = path.join(root, "external.txt");
    writeFileSync(external, "v1");
    expect((await run(plugin, scanCall(), ctx())).success).toBe(true);

    writeFileSync(external, "v2-external-change");
    const unattributed = await run(plugin, scanCall(), ctx());
    expect(nested(body(unattributed)["workspace_audit"])["scan_changes"]).toBe(1);
    const [change] = operations(unattributed);
    expect(change).toMatchObject({ type: "edit", path: external, source: "workspace_scan" });

    rmSync(external);
    const [deleted] = operations(await run(plugin, scanCall(), ctx()));
    expect(deleted).toMatchObject({ type: "delete", mtime: null, size: null });
    expect(deleted).not.toHaveProperty("sha256");
  });

  it("(test_shell_workspace_audit: test_scan_budget_degradation_is_explicit_and_does_not_fake_no_changes) degrades explicitly", async () => {
    writeFileSync(path.join(root, "one"), "1");
    writeFileSync(path.join(root, "two"), "2");
    const plugin = shell([NODE], { workspaceAudit: new WorkspaceAudit(root, limits(4, 1)) });
    const result = await run(plugin, scanCall(), ctx());
    expect(result.success).toBe(true);
    expect(nested(body(result)["workspace_audit"])).toMatchObject({
      complete: false,
      degradation_reasons: ["MAX_ENTRIES_EXCEEDED"],
    });
    expect(body(result)).not.toHaveProperty("file_operations");
  });

  it("(test_shell_workspace_audit: test_explicit_opt_out_and_opt_in_override_the_automatic_rule) honours opt-out and legacy key", async () => {
    const plugin = shell();
    const optedOut = await run(plugin, call("1", code(CREATE, { scan_workspace: false })), ctx());
    expect(optedOut.success).toBe(true);
    expect(body(optedOut)).not.toHaveProperty("workspace_audit");
    expect(body(optedOut)).not.toHaveProperty("file_operations");
    expect(exists(path.join(root, "artifact.txt"))).toBe(true);

    const legacyKey = await run(
      plugin,
      call("2", code("", { scanWorkspace: true, file_operations: [] })),
      ctx(),
    );
    expect(nested(body(legacyKey)["workspace_audit"])["enabled"]).toBe(true);
  });

  it.each([
    ["python3", [], true],
    ["/usr/bin/node", ["script.js"], true],
    ["npm", ["run", "build"], true],
    ["npm", ["install"], true],
    ["npm", ["--version"], false],
    ["make", [], false],
    ["echo", ["hi"], false],
    ["Python3", [], true],
  ] as const)(
    "(test_shell_workspace_audit: test_automatic_scan_rule) %s %j -> %s",
    (executable, args, expected) => {
      expect(shouldScan({}, [executable, ...args])).toBe(expected);
      expect(shouldScan({ scan_workspace: false }, ["python3"])).toBe(false);
      expect(shouldScan({ scan_workspace: true }, ["echo"])).toBe(true);
      expect(shouldScan({ scan_workspace: false, scanWorkspace: true }, ["echo"])).toBe(false);
    },
  );

  it("(test_shell_workspace_audit: test_timeout_still_reports_artifacts_written_before_the_deadline) audits after timeout", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      call("call-1", code(`${CREATE}\n${SLEEP}`, { scan_workspace: true, timeout: 0.3 })),
      ctx(),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    expect(body(result)["timedOut"]).toBe(true);
    expect(nested(body(result)["workspace_audit"])["complete"]).toBe(true);
    expect(operations(result)[0]?.["type"]).toBe("create");
  });

  it("(test_shell_workspace_audit: test_background_exit_refreshes_the_workspace_artifact_audit) audits at exit", async () => {
    const plugin = shell();
    const started = await run(plugin, scanCall(CREATE, undefined, { background: true }), ctx());
    expect(started.success, started.error).toBe(true);
    expect(body(started)).not.toHaveProperty("workspace_audit");
    expect(body(started)).not.toHaveProperty("file_operations");

    const finished = await awaitExit(plugin, ctx(), body(started)["process_handle"] as string);
    expect(nested(finished["workspace_audit"])["complete"]).toBe(true);
    const [change] = finished["file_operations"] as Record<string, unknown>[];
    expect(change).toMatchObject({
      type: "create",
      path: path.join(root, "artifact.txt"),
      source: "workspace_scan",
    });
  });

  it("(test_shell_workspace_audit: test_background_scan_keeps_the_attribution_filter_for_unattributed_edits) filters foreign edits", async () => {
    const plugin = shell();
    const external = path.join(root, "bg-external.txt");
    writeFileSync(external, "v1");
    const background = { background: true, scan_workspace: true };
    const warm = await run(plugin, call("1", code("", background)), ctx());
    await awaitExit(plugin, ctx(), body(warm)["process_handle"] as string);

    writeFileSync(external, "v2-external");
    const started = await run(plugin, call("2", code("", background)), ctx());
    const finished = await awaitExit(plugin, ctx(), body(started)["process_handle"] as string);
    expect(nested(finished["workspace_audit"])["complete"]).toBe(true);
    expect(finished).not.toHaveProperty("file_operations");
  });

  it("(test_shell_workspace_audit: test_background_task_consumes_file_operations_declarations) consumes declarations", async () => {
    const plugin = shell();
    const started = await run(
      plugin,
      call(
        "1",
        code("require('node:fs').writeFileSync('declared-bg.txt', '')", {
          background: true,
          scan_workspace: true,
          fileOperations: [{ type: "create", path: "declared-bg.txt" }],
        }),
      ),
      ctx(),
    );
    expect(started.success, started.error).toBe(true);
    const finished = await awaitExit(plugin, ctx(), body(started)["process_handle"] as string);
    const [operation] = finished["file_operations"] as Record<string, unknown>[];
    expect(operation).toMatchObject({ type: "create", path: path.join(root, "declared-bg.txt") });
    expect(operation).not.toHaveProperty("source");
    expect(nested(finished["workspace_audit"])).toMatchObject({
      declared_operations: 1,
      scan_changes: 0,
    });
  });

  it("(test_shell_workspace_audit: test_background_declarations_without_a_scan_are_still_consumed) consumes without scan", async () => {
    const plugin = shell();
    const started = await run(
      plugin,
      call(
        "1",
        code("require('node:fs').writeFileSync('out.txt', '')", {
          background: true,
          scan_workspace: false,
          fileOperations: [{ type: "create", path: "out.txt" }],
        }),
      ),
      ctx(),
    );
    const finished = await awaitExit(plugin, ctx(), body(started)["process_handle"] as string);
    const audit = nested(finished["workspace_audit"]);
    expect(audit).toEqual({
      enabled: false,
      complete: true,
      degradation_reasons: [],
      scanned_entries: 0,
      scan_changes: 0,
      declared_operations: 1,
      note: audit["note"],
    });
    expect(
      (finished["file_operations"] as Record<string, unknown>[]).map((item) => item["type"]),
    ).toEqual(["create"]);
  });

  it("(test_shell_workspace_audit: test_background_directory_expansion_is_reported_once_and_stays_stable) expands once", async () => {
    const plugin = shell();
    const source =
      "require('node:fs').mkdirSync('build');for(const n of ['x','y'])require('node:fs').writeFileSync(`build/${n}.js`, '')";
    const started = await run(
      plugin,
      call(
        "1",
        code(source, {
          background: true,
          scan_workspace: true,
          fileOperations: [{ type: "create", path: "build/" }],
        }),
      ),
      ctx(),
    );
    const handle = body(started)["process_handle"] as string;
    const first = await awaitExit(plugin, ctx(), handle);
    const second = body(await run(plugin, call("r", { handle }, "task_output"), ctx()));
    for (const result of [first, second]) {
      expect(nested(result["workspace_audit"])).toMatchObject({
        declared_operations: 2,
        scan_changes: 0,
      });
      expect(
        (result["file_operations"] as Record<string, unknown>[]).map((item) => item["type"]),
      ).toEqual(["create", "create"]);
    }
  });

  it("(test_shell_workspace_audit: test_session_finish_and_close_hooks_release_audit_state) releases audit state", async () => {
    const { manager, plugin } = register();
    const audit = plugin.workspaceAudit;
    const file = path.join(root, "owned.txt");
    audit.markSnapshot("session-1", file);
    const first = audit.captureBaseline("session-1", "run-1");
    expect(audit.captureBaseline("session-1", "run-1")).toBe(first);

    await manager.finishSession("session-1");
    expect(audit.hasSnapshot("session-1", file)).toBe(false);
    expect(audit.captureBaseline("session-1", "run-1")).not.toBe(first);

    audit.markSnapshot("session-2", file);
    await manager.closeSession("session-2");
    expect(audit.hasSnapshot("session-2", file)).toBe(false);
    await manager.close();
    expect(audit.hasSnapshot("session-2", file)).toBe(false);
  });

  it("(test_shell_workspace_audit: test_directory_declaration_expands_files_created_by_the_command) expands created files", async () => {
    const plugin = shell();
    const source =
      "require('node:fs').mkdirSync('dist');for(const n of ['a','b','c'])require('node:fs').writeFileSync(`dist/${n}.txt`, '')";
    const result = await run(plugin, scanCall(source, { type: "create", path: "dist/" }), ctx());
    expect(result.success, result.error).toBe(true);
    const expanded = operations(result);
    expect(expanded.map((operation) => path.basename(String(operation["path"])))).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
    expect(new Set(expanded.map((operation) => operation["type"]))).toEqual(new Set(["create"]));
    expect(expanded.every((operation) => !("source" in operation))).toBe(true);
    expect(nested(body(result)["workspace_audit"])).toMatchObject({
      declared_operations: 3,
      scan_changes: 0,
    });
  });

  it("(test_shell_workspace_audit: test_directory_expansion_types_follow_session_snapshots) types follow snapshots", async () => {
    mkdirSync(path.join(root, "out"));
    writeFileSync(path.join(root, "out", "known.txt"), "k1");
    writeFileSync(path.join(root, "out", "fresh.txt"), "f1");
    const plugin = shell();
    const warm = await run(plugin, scanCall("", { type: "edit", path: "out/known.txt" }), ctx());
    expect(warm.success, warm.error).toBe(true);

    const result = await run(
      plugin,
      scanCall(
        "require('node:fs').writeFileSync('out/known.txt','k2');require('node:fs').writeFileSync('out/fresh.txt','f2')",
        { type: "edit", path: "out" },
      ),
      ctx(),
    );
    expect(result.success, result.error).toBe(true);
    const kinds = Object.fromEntries(
      operations(result).map((operation) => [
        path.basename(String(operation["path"])),
        operation["type"],
      ]),
    );
    expect(kinds).toEqual({ "known.txt": "edit", "fresh.txt": "create" });
  });

  it("(test_shell_workspace_audit: test_directory_expansion_truncates_at_the_cap_with_explicit_degradation) truncates at the cap", async () => {
    const plugin = shell();
    const source =
      "require('node:fs').mkdirSync('bulk');for(let i=0;i<1005;i++)require('node:fs').writeFileSync(`bulk/f${String(i).padStart(4,'0')}.txt`, '')";
    const result = await run(plugin, scanCall(source, { type: "create", path: "bulk/" }), ctx());
    expect(result.success, result.error).toBe(true);
    expect(operations(result)).toHaveLength(1000);
    const audit = nested(body(result)["workspace_audit"]);
    expect(audit["complete"]).toBe(false);
    expect(audit["degradation_reasons"]).toContain("DIRECTORY_OPS_TRUNCATED");
    expect(audit["scan_changes"]).toBe(0);
  });

  it("(test_shell_workspace_audit: test_non_artifact_directory_declaration_stays_out_of_the_change_list) hides non-artifact directories", async () => {
    const plugin = shell();
    const result = await run(
      plugin,
      scanCall(
        "require('node:fs').mkdirSync('tmpwork');require('node:fs').writeFileSync('tmpwork/a.txt', '')",
        { type: "create", path: "tmpwork/", is_artifact: false },
      ),
      ctx(),
    );
    expect(result.success, result.error).toBe(true);
    expect(body(result)).not.toHaveProperty("file_operations");
    expect(nested(body(result)["workspace_audit"])["complete"]).toBe(true);
  });

  it("(test_shell_workspace_audit: test_rename_and_delete_directory_declarations_are_not_expanded) keeps rename and delete", async () => {
    mkdirSync(path.join(root, "data"));
    writeFileSync(path.join(root, "data", "a.txt"), "a");
    writeFileSync(path.join(root, "old.txt"), "r");
    const plugin = shell();

    const deleted = await run(plugin, scanCall("", { type: "delete", path: "data" }), ctx());
    expect(operations(deleted)).toMatchObject([{ type: "delete", path: path.join(root, "data") }]);
    expect(operations(deleted)[0]).not.toHaveProperty("size");

    const renamed = await run(
      plugin,
      call(
        "call-1",
        code("require('node:fs').renameSync('old.txt','new.txt')", {
          file_operations: [{ type: "rename", path: "old.txt", new_path: "new.txt" }],
        }),
      ),
      ctx(),
    );
    const [operation] = operations(renamed);
    expect(operation).toMatchObject({ newPath: path.join(root, "new.txt"), size: 1 });
    expect(operation).not.toHaveProperty("source");
  });

  it.each([
    ["absolute directory", (outsideDir: string) => `${outsideDir}${path.sep}`],
    ["file symlink", () => "link.txt"],
    ["directory symlink", () => `escape${path.sep}secret.txt`],
    ["parent escape", () => `..${path.sep}escape.txt`],
  ])(
    "(test_shell_workspace_audit: test_declaration_outside_the_sandbox_or_through_a_symlink_is_rejected) %s",
    async (_name, pathOf) => {
      writeFileSync(path.join(outside, "secret.txt"), "s");
      symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
      symlinkSync(outside, path.join(root, "escape"), "dir");
      const plugin = shell();
      const result = await run(
        plugin,
        scanCall("", { type: "create", path: pathOf(outside) }),
        ctx(),
      );
      expect(result.success, result.error).toBe(true);
      expect(body(result)).not.toHaveProperty("file_operations");
      expect(nested(body(result)["workspace_audit"])["declared_operations"]).toBe(0);
    },
  );

  it("(test_shell_workspace_audit: test_malformed_declarations_are_dropped_silently) drops malformed declarations", async () => {
    const plugin = shell();
    const declarations = [
      { type: "create" },
      { path: "a.txt" },
      { type: "", path: "a.txt" },
      { type: "create", path: "" },
      "not an object",
    ];
    const result = await run(
      plugin,
      call("call-1", code("", { fileOperations: declarations })),
      ctx(),
    );
    const notAnArray = await run(
      plugin,
      call("call-2", code("", { fileOperations: { type: "create" } })),
      ctx(),
    );
    expect(result.success && notAnArray.success).toBe(true);
    expect(body(result)).not.toHaveProperty("file_operations");
    expect(nested(body(result)["workspace_audit"])["declared_operations"]).toBe(0);
    expect(body(notAnArray)).not.toHaveProperty("file_operations");
  });

  it("(test_shell_workspace_audit: test_third_party_directory_is_ignored_by_the_workspace_scan) ignores third_party", async () => {
    const vendored = path.join(root, "third_party");
    mkdirSync(vendored);
    writeFileSync(path.join(vendored, "vendored.txt"), "v1");
    const plugin = shell([NODE], { workspaceAudit: new WorkspaceAudit(root, limits(12, 2)) });
    const warm = await run(plugin, scanCall(), ctx());
    expect(nested(body(warm)["workspace_audit"])["complete"]).toBe(true);

    writeFileSync(path.join(vendored, "vendored.txt"), "v2");
    writeFileSync(path.join(root, "real.txt"), "r1");
    const result = await run(plugin, scanCall(), ctx());
    expect(operations(result)).toMatchObject([{ path: path.join(root, "real.txt") }]);
  });

  it("(test_shell_workspace_audit: test_shell_schema_exposes_scan_and_file_operation_parameters) exposes the schema", async () => {
    const manager = new PluginManager();
    managers.push(manager);
    expect(manager.getDefinition("shell")).toBeUndefined();
    ShellPlugin.register(manager, root, [NODE]);
    for (const name of ["shell", "bash", "execute_command", "shell_exec"]) {
      const exposed = manager.getDefinition(name);
      expect(exposed).toBeDefined();
      const properties = nested(exposed?.inputSchema["properties"]);
      for (const key of ["command", "cwd", "background", "scan_workspace", "fileOperations"]) {
        expect(properties).toHaveProperty(key);
      }
      expect(String(nested(properties["scan_workspace"])["description"])).toContain("third_party");
      expect(String(nested(properties["fileOperations"])["description"])).toContain("目录");
      expect(exposed?.description).toContain("fileOperations");
      expect(exposed?.description).toContain("dist/");
    }
  });
});
