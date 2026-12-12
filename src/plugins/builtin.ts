import type { FlowMetadata } from "../models/flow-metadata.js";
import type { Logger } from "../logger.js";
import type { PluginManager } from "./manager.js";
import { FilePlugin } from "./files.js";
import { SearchPlugin } from "./search.js";
import { ShellPlugin } from "./shell.js";
import { WorkspaceAudit } from "./workspace.js";
import { MediaUnderstandingPlugin } from "./media.js";
import { AskUserPlugin, SessionContextPlugin, type UserInteractionHandler } from "./interaction.js";
import type { RestClient } from "../transport/rest.js";

export interface BuiltinPluginsInit {
  readonly shellCommandTimeoutMs?: number;
  readonly logger?: Logger;
  /** Enables the media understanding tools when `rest` is given. */
  readonly enableMedia?: boolean;
  /** Enables `ask_user` and `stdinPrompt`; both stay unavailable without it. */
  readonly userInteractionHandler?: UserInteractionHandler;
  /** Enables `session_context`, which returns the provider's Flow metadata. */
  readonly metadataProvider?: () => Promise<FlowMetadata>;
}

/**
 * Registers the Shell, File and Search plugins; every tool stays inside `sandboxRoot`.
 * The media understanding tools are added when a REST client is supplied.
 */
export function registerBuiltinPlugins(
  manager: PluginManager,
  sandboxRoot: string,
  allowedShellCommands: readonly string[] = [],
  init: BuiltinPluginsInit = {},
  rest?: RestClient,
): void {
  const workspaceAudit = new WorkspaceAudit(sandboxRoot);
  ShellPlugin.register(manager, sandboxRoot, allowedShellCommands, {
    timeoutMs: init.shellCommandTimeoutMs,
    workspaceAudit,
    logger: init.logger,
    userInteractionHandler: init.userInteractionHandler,
  });
  FilePlugin.register(manager, sandboxRoot, { workspaceAudit });
  SearchPlugin.register(manager, sandboxRoot);
  if (rest && init.enableMedia !== false) {
    MediaUnderstandingPlugin.register(manager, rest, { logger: init.logger });
  }
  if (init.metadataProvider) {
    SessionContextPlugin.register(manager, init.metadataProvider);
  }
  AskUserPlugin.register(manager, init.userInteractionHandler);
}
