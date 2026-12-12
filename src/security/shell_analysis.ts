interface Heredoc {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
  readonly endIndex: number;
}

export interface Candidate {
  readonly executable: string;
  readonly executableBase: string;
  readonly args: readonly string[];
  readonly normalizedPrefix: string;
  readonly source: string;
  readonly depth: number;
}

export interface AnalysisResult {
  readonly candidates: readonly Candidate[];
  readonly opaque: boolean;
  readonly reasons: readonly string[];
}

export interface AnalyzeInput {
  readonly rawCommand?: string;
  readonly structuredCommand?: string;
  readonly structuredArgs?: readonly string[];
}

export const MAX_DEPTH = 4;
export const MAX_CANDIDATES = 64;
export const MAX_INPUT_LENGTH = 64 * 1024;

const UNIX_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh"]);
const POWER_SHELLS: ReadonlySet<string> = new Set(["powershell", "pwsh"]);
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  "command",
  "exec",
  "nohup",
  "time",
  "builtin",
]);
const SHELL_FLAG = /^-[a-zA-Z]+/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=.*/;

class State {
  opaque = false;
  readonly reasons: string[] = [];
  readonly candidates: Candidate[] = [];

  markOpaque(reason: string): void {
    this.opaque = true;
    if (!this.reasons.includes(reason)) this.reasons.push(reason);
  }

  addCandidate(
    executable: string,
    args: readonly string[],
    source: string,
    depth: number,
  ): boolean {
    if (!executable) return false;
    if (this.candidates.length >= MAX_CANDIDATES) {
      this.markOpaque("max-candidates");
      return false;
    }
    const base = executableBase(executable);
    const normalized = [...args];
    const prefix = `${base} ${normalized.join(" ")}`.toLowerCase();
    this.candidates.push({
      executable,
      executableBase: base,
      args: normalized,
      normalizedPrefix: prefix,
      source,
      depth,
    });
    return true;
  }

  toResult(): AnalysisResult {
    return { candidates: [...this.candidates], opaque: this.opaque, reasons: [...this.reasons] };
  }
}

export function executableBase(executable: string | undefined): string {
  const normalized = (executable ?? "").replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

export function analyze(init: AnalyzeInput): AnalysisResult {
  const state = new State();
  const raw = init.rawCommand ?? "";
  const command = (init.structuredCommand ?? "").trim();
  const args = init.structuredArgs !== undefined ? [...init.structuredArgs] : [];
  const argsLength = args.reduce((total, arg) => total + arg.length, 0);
  const inputLength = raw ? raw.length : command.length + argsLength;

  if (inputLength > MAX_INPUT_LENGTH) {
    state.markOpaque("max-input-length");
    if (command && !raw) state.addCandidate(command, args, "structured", 0);
    return state.toResult();
  }

  if (raw.trim()) visitRaw(state, raw, 0);
  else if (command) visit(state, command, args, "structured", 0);
  return state.toResult();
}

export function matchesCommandPrefix(
  candidate: Candidate | undefined,
  prefix: string | undefined,
): boolean {
  if (candidate === undefined) return false;
  const state = new State();
  const segments = tokenize(state, (prefix ?? "").trim());
  if (state.opaque || segments.length !== 1) return false;
  const [executable, ...rest] = segments[0] ?? [];
  if (executable === undefined) return false;
  const expected = executable.toLowerCase();
  const actual = candidate.executable.toLowerCase();
  const executableMatches =
    expected.includes("/") || expected.includes("\\")
      ? actual.replace(/\\/g, "/") === expected.replace(/\\/g, "/")
      : candidate.executableBase === executableBase(expected);
  if (!executableMatches || candidate.args.length < rest.length) return false;
  return rest.every(
    (token, index) => (candidate.args[index] ?? "").toLowerCase() === token.toLowerCase(),
  );
}

function visit(
  state: State,
  executable: string,
  args: readonly string[],
  source: string,
  depth: number,
): void {
  if (!state.addCandidate(executable, args, source, depth)) return;
  const base = executableBase(executable);
  const script = shellScriptArgument(state, base, args);
  if (script !== undefined) {
    if (depth >= MAX_DEPTH) {
      state.markOpaque("max-depth");
      return;
    }
    visitRaw(state, script, depth + 1);
    return;
  }
  let unwrapped: Unwrapped | undefined;
  if (base === "env") unwrapped = unwrapEnv(state, args);
  else if (COMMAND_WRAPPERS.has(base)) unwrapped = unwrapCommandWrapper(base, args);
  if (unwrapped !== undefined) {
    if (depth >= MAX_DEPTH) {
      state.markOpaque("max-depth");
      return;
    }
    visit(state, unwrapped.executable, args.slice(unwrapped.argsStart), "unwrapped", depth + 1);
  }
}

function visitRaw(state: State, raw: string, depth: number): void {
  const segments = tokenize(state, raw);
  for (const segment of segments) {
    if (state.candidates.length >= MAX_CANDIDATES) {
      state.markOpaque("max-candidates");
      break;
    }
    const source = depth > 0 ? "unwrapped" : segments.length > 1 ? "compound" : "raw";
    const [executable, ...rest] = segment;
    if (executable !== undefined) visit(state, executable, rest, source, depth);
  }
}

function shellScriptArgument(
  state: State,
  base: string,
  args: readonly string[],
): string | undefined {
  const flags: readonly string[] = UNIX_SHELLS.has(base)
    ? args
    : base === "cmd" || POWER_SHELLS.has(base)
      ? args.map((arg) => arg.toLowerCase())
      : [];
  for (const [index, arg] of flags.entries()) {
    const isScriptFlag =
      base === "cmd"
        ? arg === "/c"
        : POWER_SHELLS.has(base)
          ? arg === "-command" || arg === "-c"
          : arg === "-c" || (fullMatch(SHELL_FLAG, arg) && arg.toLowerCase().includes("c"));
    if (isScriptFlag) {
      const script = args[index + 1];
      if (script === undefined) {
        state.markOpaque("missing-shell-script");
        return undefined;
      }
      return script;
    }
  }
  return undefined;
}

interface Unwrapped {
  readonly executable: string;
  readonly argsStart: number;
}

function unwrapEnv(state: State, args: readonly string[]): Unwrapped | undefined {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (fullMatch(ENV_ASSIGNMENT, arg)) {
      index += 1;
      continue;
    }
    if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
      index += 2;
      continue;
    }
    if (arg === "-S" || arg === "--split-string") {
      state.markOpaque("dynamic-env");
      return undefined;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const executable = index < args.length ? args[index] : undefined;
  if (executable === undefined) return undefined;
  return { executable, argsStart: index + 1 };
}

function unwrapCommandWrapper(base: string, args: readonly string[]): Unwrapped | undefined {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    const takesValue =
      (base === "exec" && arg === "-a") ||
      (base === "time" && ["-o", "--output", "-f", "--format"].includes(arg));
    if (takesValue) {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const executable = index < args.length ? args[index] : undefined;
  if (executable === undefined) return undefined;
  return { executable, argsStart: index + 1 };
}

function parseHeredocOperator(raw: string, start: number, state: State): Heredoc | undefined {
  let index = start;
  let stripTabs = false;
  if (raw.charAt(index) === "-") {
    stripTabs = true;
    index += 1;
  }
  while (raw.charAt(index) === " " || raw.charAt(index) === "\t") index += 1;
  const delimiter: string[] = [];
  let quoted = false;
  let quote = "";
  while (index < raw.length) {
    const c = raw.charAt(index);
    if (quote) {
      if (c === quote) quote = "";
      else delimiter.push(c);
      index += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      quoted = true;
      index += 1;
      continue;
    }
    if (c === "\\") {
      quoted = true;
      index += 1;
      if (index < raw.length) {
        delimiter.push(raw.charAt(index));
        index += 1;
      }
      continue;
    }
    if (c.length === 1 && " \t\r\n;|&<>()".includes(c)) break;
    delimiter.push(c);
    index += 1;
  }
  if (quote) {
    state.markOpaque("unclosed-quote");
    return undefined;
  }
  const text = delimiter.join("");
  if (!text) {
    state.markOpaque("invalid-heredoc");
    return undefined;
  }
  return { delimiter: text, quoted, stripTabs, endIndex: index - 1 };
}

function skipHeredocBodies(
  raw: string,
  newlineIndex: number,
  heredocs: readonly Heredoc[],
  state: State,
): number {
  let index = newlineIndex + 1;
  for (const heredoc of heredocs) {
    let terminated = false;
    while (index < raw.length) {
      const newline = raw.indexOf("\n", index);
      const lineEnd = newline === -1 ? raw.length : newline;
      let line = raw.slice(index, lineEnd);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const terminator = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (terminator === heredoc.delimiter) {
        index = lineEnd + 1;
        terminated = true;
        break;
      }
      // Unquoted delimiters allow shell expansion inside the body; keep the safe downgrade.
      if (!heredoc.quoted) {
        if (line.includes("`") || line.includes("$(")) state.markOpaque("command-substitution");
        else if (line.includes("$")) state.markOpaque("dynamic-expansion");
      }
      index = lineEnd + 1;
    }
    if (!terminated) {
      state.markOpaque("unclosed-heredoc");
      return raw.length;
    }
  }
  return index - 1;
}

function tokenize(state: State, raw: string): string[][] {
  const segments: string[][] = [];
  let segment: string[] = [];
  let current: string[] = [];
  let tokenStarted = false;
  let quote = "";
  const pendingHeredocs: Heredoc[] = [];
  const length = raw.length;

  const pushToken = (): void => {
    if (!tokenStarted) return;
    segment.push(current.join(""));
    current = [];
    tokenStarted = false;
  };

  const pushSegment = (): void => {
    pushToken();
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
  };

  let index = 0;
  while (index < length) {
    const c = raw.charAt(index);
    const hasNext = index + 1 < length;
    const nextC = hasNext ? raw.charAt(index + 1) : "";

    if (quote === "'") {
      if (c === "'") quote = "";
      else current.push(c);
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = "";
        tokenStarted = true;
        index += 1;
        continue;
      }
      if (c === "\\" && hasNext) {
        if (nextC === "\n") {
          index += 2;
          continue;
        }
        current.push(nextC);
        index += 2;
        tokenStarted = true;
        continue;
      }
      if (c === "`" || (c === "$" && nextC === "(")) state.markOpaque("command-substitution");
      else if (c === "$" && segment.length === 0) {
        // Expansion in command position can spell any executable; argument position cannot.
        state.markOpaque("dynamic-expansion");
      }
      current.push(c);
      tokenStarted = true;
      index += 1;
      continue;
    }

    if (c === "'" || c === '"') {
      quote = c;
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (c === "#" && !tokenStarted) {
      const lineEnd = raw.indexOf("\n", index);
      index = lineEnd === -1 ? length : lineEnd;
      continue;
    }
    if (c === "\\") {
      if (nextC === "\n") {
        index += 2;
        continue;
      }
      tokenStarted = true;
      if (hasNext) {
        current.push(nextC);
        index += 2;
      } else {
        current.push(c);
        state.markOpaque("trailing-escape");
        index += 1;
      }
      continue;
    }
    if (c === "`" || (c === "$" && nextC === "(")) {
      state.markOpaque("command-substitution");
      current.push(c);
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (c === "$" && nextC === "'") {
      tokenStarted = true;
      index += 2;
      let closed = false;
      while (index < length) {
        const inner = raw.charAt(index);
        if (inner === "'") {
          closed = true;
          break;
        }
        if (inner === "\\" && index + 1 < length) {
          current.push(raw.charAt(index + 1));
          index += 2;
          continue;
        }
        current.push(inner);
        index += 1;
      }
      if (!closed) state.markOpaque("unclosed-quote");
      index += 1;
      continue;
    }
    if (c === "$" && segment.length === 0) state.markOpaque("dynamic-expansion");
    if (c === "(") state.markOpaque("subshell");
    if (c === "{") {
      const commandPosition = segment.length === 0;
      const reservedWordForm = !tokenStarted && (!hasNext || " \t\r\n;|&".includes(nextC));
      if (commandPosition || reservedWordForm) state.markOpaque("subshell");
    }
    if (c === " " || c === "\t" || c === "\r") {
      pushToken();
      index += 1;
      continue;
    }
    if (c === "\n" || c === ";") {
      if (c === ";" && nextC === ";") index += 1;
      pushSegment();
      if (c === "\n" && pendingHeredocs.length > 0) {
        index = skipHeredocBodies(raw, index, pendingHeredocs, state);
        pendingHeredocs.length = 0;
      }
      index += 1;
      continue;
    }
    if (c === "|") {
      if (nextC === "|") index += 1;
      pushSegment();
      index += 1;
      continue;
    }
    if (c === "&") {
      if (nextC === ">") {
        // bash &> / &>> redirect operator: emit as a standalone token.
        let operator = "&>";
        let consumed = 1;
        if (index + 2 < length && raw.charAt(index + 2) === ">") {
          operator = "&>>";
          consumed = 2;
        }
        pushToken();
        segment.push(operator);
        index += consumed + 1;
        continue;
      }
      if (nextC === "&") index += 1;
      pushSegment();
      index += 1;
      continue;
    }

    if (
      c === "<" &&
      nextC === "<" &&
      !(index + 2 < length && raw.charAt(index + 2) === "<") &&
      !(index > 0 && raw.charAt(index - 1) === "<")
    ) {
      const heredoc = parseHeredocOperator(raw, index + 2, state);
      if (heredoc !== undefined) {
        current.push(`<<${heredoc.stripTabs ? "-" : ""}${heredoc.delimiter}`);
        tokenStarted = true;
        pendingHeredocs.push(heredoc);
        index = heredoc.endIndex + 1;
        continue;
      }
    }

    if (c === ">" || c === "<") {
      // Attached redirect operators are separate shell tokens (echo x>file ≡ echo x > file).
      let operator: string;
      let consumed: number;
      if (c === "<" && nextC === "<" && index + 2 < length && raw.charAt(index + 2) === "<") {
        operator = "<<<";
        consumed = 2;
      } else {
        operator = c;
        consumed = 0;
        if (nextC === c) {
          operator += c;
          consumed = 1;
        }
        const after = index + consumed + 1;
        if (after < length && raw.charAt(after) === "&") {
          operator += "&";
          consumed += 1;
        }
      }
      const prefix = current.join("");
      const fdPrefix = tokenStarted && prefix.length > 0 && !/[^0-9]/.test(prefix);
      if (fdPrefix) {
        operator = prefix + operator;
        current = [];
        tokenStarted = false;
      } else {
        pushToken();
      }
      segment.push(operator);
      index += consumed + 1;
      continue;
    }

    current.push(c);
    tokenStarted = true;
    index += 1;
  }

  if (quote) state.markOpaque("unclosed-quote");
  pushToken();
  if (segment.length > 0) segments.push(segment);
  return segments;
}

function fullMatch(pattern: RegExp, text: string): boolean {
  const match = pattern.exec(text);
  return match !== null && match[0].length === text.length;
}
