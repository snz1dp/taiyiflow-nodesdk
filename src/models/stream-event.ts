import { z } from "zod";
import { EventType, TOOL_EVENT_TYPES } from "./constants.js";
import { isRecord, looseWireModel } from "./wire.js";

const streamEventModel = looseWireModel("StreamEvent", {
  event: z.string(),
  data: z.unknown().optional(),
});

export interface StreamEventInit {
  readonly event: string;
  readonly data?: unknown;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export type StreamEventWire = ReturnType<typeof streamEventModel.toWire>;

const NETWORK_FREEZE_MESSAGE = "agent_loop_network_freeze_requested";
const CHECKPOINT_CREATED_MESSAGE = "agent_loop_checkpoint_created";

export class StreamEvent {
  readonly event: string;
  readonly data: unknown;
  readonly extra: Readonly<Record<string, unknown>>;

  constructor(init: StreamEventInit) {
    this.event = init.event;
    this.data = init.data;
    this.extra = init.extra ?? {};
  }

  static fromWire(value: unknown): StreamEvent {
    const model = streamEventModel.fromWire(value);
    return new StreamEvent({ event: model.event, data: model.data, extra: model.extra });
  }

  toWire(): StreamEventWire {
    return streamEventModel.toWire({
      event: this.event,
      data: this.data,
      extra: this.extra,
    });
  }

  isType(eventType: EventType): boolean {
    return this.event === eventType;
  }

  get isMessage(): boolean {
    return this.isType(EventType.MESSAGE);
  }

  get isHeartbeat(): boolean {
    return this.isType(EventType.HEARTBEAT);
  }

  get isError(): boolean {
    return this.isType(EventType.ERROR);
  }

  get isClose(): boolean {
    return this.isType(EventType.CLOSE);
  }

  get isTool(): boolean {
    return TOOL_EVENT_TYPES.includes(this.event);
  }

  get messageText(): string | undefined {
    return this.text("chunk");
  }

  /** Backend segment-split signal: the previous AI message ends here and later chunks belong to a new one. */
  get isSplitAssistantMessage(): boolean {
    return this.isMessage && this.record?.["split_assistant_message"] === true;
  }

  get errorMessage(): string | undefined {
    const error = this.record?.["error"];
    if (error === undefined || error === null) {
      return undefined;
    }
    return typeof error === "string" ? error : JSON.stringify(error);
  }

  get errorType(): string | undefined {
    return this.text("type");
  }

  /** Named control message (`data.name`), e.g. checkpoint/waiting events. */
  get messageName(): string | undefined {
    return this.text("name");
  }

  get isCheckpointCreated(): boolean {
    return this.messageName === CHECKPOINT_CREATED_MESSAGE;
  }

  get checkpointPauseReason(): string | undefined {
    return this.isCheckpointCreated ? this.text("pause_reason") : undefined;
  }

  /** Checkpoint of a run that stays paused until the user explicitly resumes it. */
  get isUserPauseCheckpoint(): boolean {
    return (
      this.isCheckpointCreated &&
      (this.record?.["requires_user_resume"] === true || this.checkpointPauseReason === "user")
    );
  }

  /** Checkpoint frozen while tool calls wait for external final results. */
  get isToolSuspendCheckpoint(): boolean {
    return this.isCheckpointCreated && this.checkpointPauseReason === "tool_suspend";
  }

  get checkpointStatus(): string | undefined {
    return this.isCheckpointCreated ? this.text("checkpoint_status") : undefined;
  }

  /** Server-initiated network freeze (graceful shutdown); a user pause is never a freeze. */
  get isNetworkFreezeRequested(): boolean {
    if (this.isMessage && this.messageName === NETWORK_FREEZE_MESSAGE) {
      return true;
    }
    if (!this.isMessage || this.record?.["pause_reason"] === "user") {
      return false;
    }
    return ["run_status", "status", "type", "code"].some(
      (key) => this.record?.[key] === "network_freezing",
    );
  }

  /** Checkpoint of a network-frozen run that stays auto-resumable; a missing flag stays conservative. */
  get isNetworkResumableCheckpoint(): boolean {
    return (
      this.isCheckpointCreated &&
      this.checkpointPauseReason === "network" &&
      this.record?.["requires_user_resume"] === false
    );
  }

  /** `retry_after` seconds hint of a freeze/checkpoint event; only a lower bound for the client's own backoff. */
  get retryAfterSeconds(): number | undefined {
    const value = this.record?.["retry_after"];
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  }

  /** Resume reached a checkpoint whose tool results are not all in yet. */
  get isAgentLoopWaiting(): boolean {
    return this.messageName === "agent_loop_waiting";
  }

  /** `tool_call_status` message payload (`data.tool_call`). */
  get toolCallStatus(): Readonly<Record<string, unknown>> | undefined {
    if (this.messageName !== "tool_call_status") {
      return undefined;
    }
    return isRecord(this.record?.["tool_call"]) ? this.record["tool_call"] : undefined;
  }

  /** The authoritative run state (run_status + latest checkpoint) delivered on attach. */
  get isRunSnapshot(): boolean {
    return this.messageName === "run_snapshot";
  }

  get runStatus(): string | undefined {
    return this.isRunSnapshot ? this.text("run_status") : undefined;
  }

  get snapshotCheckpoint(): Readonly<Record<string, unknown>> | undefined {
    if (!this.isRunSnapshot) {
      return undefined;
    }
    return isRecord(this.record?.["checkpoint"]) ? this.record["checkpoint"] : undefined;
  }

  private get record(): Readonly<Record<string, unknown>> | undefined {
    return isRecord(this.data) ? this.data : undefined;
  }

  private text(key: string): string | undefined {
    const value = this.record?.[key];
    return typeof value === "string" ? value : undefined;
  }
}
