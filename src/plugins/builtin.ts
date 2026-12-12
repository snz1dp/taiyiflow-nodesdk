import type { Logger } from "../logger.js";
import type { PluginManager } from "./manager.js";
import { FilePlugin } from "./files.js";
import { SearchPlugin } from "./search.js";
import { ShellPlugin } from "./shell.js";
import { WorkspaceAudit } from "./workspace.js";

export interface BuiltinPluginsInit {
  readonly shellCommandTimeoutMs?: number;
  readonly logger?: Logger;
}

/** Registers the Shell, File and Search plugins; every tool stays inside `sandboxRoot`. */
export function registerBuiltinPlugins(
  manager: PluginManager,
  sandboxRoot: string,
  allowedShellCommands: readonly string[] = [],
  init: BuiltinPluginsInit = {},
): void {
  const workspaceAudit = new WorkspaceAudit(sandboxRoot);
  ShellPlugin.register(manager, sandboxRoot, allowedShellCommands, {
    timeoutMs: init.shellCommandTimeoutMs,
    workspaceAudit,
    logger: init.logger,
  });
  FilePlugin.register(manager, sandboxRoot, { workspaceAudit });
  SearchPlugin.register(manager, sandboxRoot);
}
