/**
 * Append one more piece of text to a client_instructions value, which the server may
 * receive as plain text or as a package built from instruction files.
 */
export function mergeClientInstructions(
  existing: Readonly<Record<string, unknown>> | string | undefined,
  text: string,
): Record<string, unknown> | string {
  if (existing === undefined || (typeof existing === "string" && existing.trim() === "")) {
    return text;
  }
  if (typeof existing === "string") {
    return `${existing.trimEnd()}\n\n${text}`;
  }
  const merged = existing["merged"];
  const base = typeof merged === "string" && merged.trim() !== "" ? merged.trimEnd() : "";
  return { ...existing, merged: base === "" ? text : `${base}\n\n${text}` };
}
