import { ProtocolError } from "../errors.js";
import { isRecord } from "./wire.js";

/** Feature view of one flow; the remaining metadata fields arrive with Phase 6. */
export class FlowMetadata {
  private constructor(readonly raw: Readonly<Record<string, unknown>>) {}

  static fromWire(value: unknown): FlowMetadata {
    if (!isRecord(value)) {
      throw new ProtocolError("Flow metadata must be a JSON object");
    }
    return new FlowMetadata(structuredClone(value));
  }

  get features(): readonly string[] {
    const value = this.raw["features"];
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  }

  supports(feature: string): boolean {
    return feature !== "" && this.features.includes(feature);
  }
}
