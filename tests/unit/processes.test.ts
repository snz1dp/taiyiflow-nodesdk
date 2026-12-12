import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaiyiAgent } from "../../src/agent.js";
import { ToolCall } from "../../src/models/tool.js";
import { PluginManager, type ToolExecutionContext } from "../../src/plugins/manager.js";
import {
  BackgroundProcessRegistry,
  type ManagedProcess,
  OutputBuffer,
  readStream,
} from "../../src/plugins/processes.js";
import { ShellPlugin } from "../../src/plugins/shell.js";

const NODE = process.execPath;
const SLEEP = "setTimeout(() => {}, 60_000)";

let root: string;
const managers: PluginManager[] = [];
const agents: TaiyiAgent[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "taiyiflow-processes-")));
});

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    await agent.close();
  }
  for (const manager of managers.splice(0)) {
    await manager.close();
  }
  rmSync(root, { recursive: true, force: true });
});

function context(sessionId: string): ToolExecutionContext {
  return { sessionId };
}

function startCall(id = "1"): ToolCall {
  return ToolCall.fromWire({
    id,
    name: "shell_exec",
    arguments: { command: NODE, args: ["-e", SLEEP], background: true, scan_workspace: false },
  });
}

function register(): { manager: PluginManager; plugin: ShellPlugin } {
  const manager = new PluginManager();
  managers.push(manager);
  return { manager, plugin: ShellPlugin.register(manager, root, [NODE]) };
}

async function start(plugin: ShellPlugin, sessionId: string, id = "1"): Promise<string> {
  const started = await plugin.execute(context(sessionId), startCall(id));
  expect(started.success, started.error).toBe(true);
  return (started.result as Record<string, unknown>)["process_handle"] as string;
}

async function status(plugin: ShellPlugin, sessionId: string, handle: string): Promise<string> {
  const entry = plugin.processes.find(handle, sessionId);
  expect(entry).toBeDefined();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("process did not exit")), 5_000);
  });
  await Promise.race([entry!.exited, timeout]).finally(() => clearTimeout(timer));
  expect(entry!.status).not.toBe("running");
  return entry!.status;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleeper(registry: BackgroundProcessRegistry, sessionId: string): ManagedProcess {
  const child = spawn(NODE, ["-e", SLEEP], { detached: true, stdio: "pipe" });
  return registry.add(child, { sessionId, command: [NODE], cwd: root });
}

describe("session process cleanup", () => {
  it("(test_session_process_cleanup: test_closing_a_session_stops_its_background_processes) stops on session close", async () => {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.test",
      apiKey: "k",
      workspace: root,
      allowedShellCommands: [NODE],
    });
    agents.push(agent);
    const session = agent.createSession({ sessionId: "session-1" });
    const started = await agent.plugins.execute(context("session-1"), startCall());
    expect(started.success, started.error).toBe(true);

    await session.close();

    const deadline = Date.now() + 5_000;
    let stopped = false;
    while (!stopped) {
      const listed = await agent.plugins.execute(
        context("session-1"),
        ToolCall.fromWire({ id: "2", name: "process_list", arguments: {} }),
      );
      const processes = (listed.result as Record<string, unknown>)["processes"] as Record<
        string,
        unknown
      >[];
      stopped = (processes[0] ?? {})["status"] === "stopped";
      if (!stopped) {
        if (Date.now() > deadline) {
          throw new Error("background process was not stopped");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  });

  it("(test_session_process_cleanup: test_terminal_finish_keeps_processes_for_reads_across_runs) keeps processes after a run finishes", async () => {
    const { manager, plugin } = register();
    const handle = await start(plugin, "session-1");

    await manager.finishSession("session-1");

    expect(plugin.processes.find(handle, "session-1")?.status).toBe("running");
  });

  it("(test_session_process_cleanup: test_closing_one_session_leaves_other_sessions_processes_running) scopes the stop to one session", async () => {
    const { manager, plugin } = register();
    const closing = await start(plugin, "closing", "1");
    const other = await start(plugin, "other", "2");

    await manager.closeSession("closing");

    expect(await status(plugin, "closing", closing)).toBe("stopped");
    expect(plugin.processes.find(other, "other")?.status).toBe("running");
  });
});

describe("OutputBuffer", () => {
  it("keeps the newest characters by default", () => {
    const buffer = new OutputBuffer(5);
    buffer.append("abc");
    expect(buffer.output(0)).toEqual({
      data: "abc",
      next_offset: 3,
      dropped_chars: 0,
      offset_reset: false,
    });
    buffer.append("defg");
    expect(buffer.data).toBe("cdefg");
    expect(buffer.output(0)).toEqual({
      data: "cdefg",
      next_offset: 7,
      dropped_chars: 2,
      offset_reset: true,
    });
    expect(buffer.output(2)).toEqual({
      data: "cdefg",
      next_offset: 7,
      dropped_chars: 2,
      offset_reset: false,
    });
    expect(buffer.output(4)).toMatchObject({ data: "efg" });
    expect(buffer.output(5)).toMatchObject({ data: "fg" });
    expect(buffer.output(6)).toMatchObject({ data: "g" });
    expect(buffer.output(7)).toMatchObject({ data: "", next_offset: 7 });
    expect(buffer.output(99)).toMatchObject({ data: "", next_offset: 7 });
    expect(buffer.truncated).toBe(true);
  });

  it("keeps the oldest characters when dropOldest is false", () => {
    const buffer = new OutputBuffer(4, { dropOldest: false });
    buffer.append("abcd");
    buffer.append("ef");
    expect(buffer.data).toBe("abcd");
    expect(buffer.output(2)).toEqual({
      data: "abcd",
      next_offset: 6,
      dropped_chars: 2,
      offset_reset: false,
    });
  });

  it("decodes a multi-byte character split across chunks", async () => {
    const buffer = new OutputBuffer(64);
    const encoded = Buffer.from("中文");
    await readStream(Readable.from([encoded.subarray(0, 2), encoded.subarray(2)]), buffer);
    expect(buffer.data).toBe("中文");
  });
});

describe("BackgroundProcessRegistry", () => {
  it("scopes handles to their session and refuses a process beyond the limit", async () => {
    const registry = new BackgroundProcessRegistry({ maxProcesses: 1, outputCapacity: 8 });
    const entry = sleeper(registry, "first");
    expect(entry.describe()).toMatchObject({
      process_handle: entry.handle,
      status: "running",
      command: [NODE],
      cwd: root,
      session_id: "first",
      ended_at: null,
      exit_code: null,
    });
    expect(entry.stdout).toMatchObject({ capacity: 8 });
    expect(registry.find(entry.handle, "second")).toBeUndefined();
    expect(registry.list("second")).toEqual([]);
    expect(registry.remove(entry.handle, "first")).toBe(false);
    expect(registry.cleanupFinished("first")).toBe(0);

    const extra = spawn(NODE, ["-e", SLEEP], { detached: true, stdio: "pipe" });
    const pid = extra.pid as number;
    expect(() => registry.add(extra, { sessionId: "first", command: [NODE], cwd: root })).toThrow(
      "Background process limit reached",
    );
    await new Promise<void>((resolve) => {
      extra.once("close", () => resolve());
    });
    expect(alive(pid)).toBe(false);
    expect(registry.list("first")).toHaveLength(1);

    entry.stop();
    await entry.exited;
    expect(entry.status).toBe("stopped");
    expect(entry.returnCode).toBe(-9);
    expect(registry.remove(entry.handle, "first")).toBe(true);
    expect(registry.find(entry.handle, "first")).toBeUndefined();
  });

  it("close() stops every process and clears the registry", async () => {
    const registry = new BackgroundProcessRegistry();
    const entries = [sleeper(registry, "first"), sleeper(registry, "second")];

    await registry.close();

    for (const entry of entries) {
      expect(alive(entry.child.pid as number)).toBe(false);
    }
    expect(registry.list("first")).toEqual([]);
    expect(registry.list("second")).toEqual([]);
  });

  it("stopSession() only stops the given session and leaves the wait to the caller", async () => {
    const registry = new BackgroundProcessRegistry();
    const closing = sleeper(registry, "closing");
    const kept = sleeper(registry, "kept");

    expect(registry.stopSession("closing")).toBe(1);

    await closing.exited;
    expect(closing.status).toBe("stopped");
    expect(kept.status).toBe("running");
    await registry.close();
  });

  it("finishes a process that exits on its own and sweeps it", async () => {
    const registry = new BackgroundProcessRegistry();
    const entry = registry.add(spawn(NODE, ["-e", "console.log('done')"]), {
      sessionId: "s",
      command: [NODE, "-e", "console.log('done')"],
      cwd: root,
      runId: "run-1",
      taskId: "task-1",
    });

    await entry.exited;

    expect(entry.returnCode).toBe(0);
    expect(entry.status).toBe("finished");
    expect(entry.endedAt).toBeInstanceOf(Date);
    expect(entry.stdout.output(0)["data"]).toBe("done\n");
    expect(entry.describe()).toMatchObject({
      run_id: "run-1",
      task_id: "task-1",
      status: "finished",
    });
    expect(registry.cleanupFinished("s")).toBe(1);
    expect(registry.list("s")).toEqual([]);
  });
});
