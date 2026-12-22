import {
  OVERFLOW_ANALYSIS_OPTIONS,
  analyze,
  budgetExhausted,
  type AnalyzeInput,
  type AnalysisResult,
  type Candidate,
} from "./shell_analysis.js";

const HIGH_RISK_EXECUTABLES: ReadonlySet<string> = new Set([
  "shutdown",
  "reboot",
  "killall",
  "diskpart",
  "sudo",
  "halt",
  "poweroff",
]);
const SHELL_EXECUTABLES: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "ksh"]);
const SCRIPT_EXECUTABLES: ReadonlySet<string> = new Set([
  "python",
  "python2",
  "python3",
  "perl",
  "ruby",
  "php",
  "node",
  "nodejs",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const SENSITIVE_READ_EXECUTABLES: ReadonlySet<string> = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "vi",
  "vim",
  "nano",
  "xxd",
  "hexdump",
  "od",
  "strings",
  "cp",
  "mv",
  "scp",
  "rsync",
  "base64",
  "tee",
  "dd",
  "grep",
  "awk",
  "sed",
  "ls",
  "type",
  "get-content",
  "get-item",
  "copy-item",
  "import-csv",
]);

const SENSITIVE_PATH_FRAGMENTS: readonly string[] = [
  "/etc/passwd",
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/master.passwd",
  ".ssh/",
  ".ssh\\",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  ".gnupg/",
  ".gnupg\\",
  ".aws/",
  ".aws\\",
  ".kube/",
  ".kube\\",
  ".docker/",
  ".docker\\",
  ".config/gcloud/",
  ".config\\gcloud\\",
  ".azure/",
  ".azure\\",
  ".config/azure/",
  ".config\\azure\\",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "library/keychains",
  "system32\\config\\sam",
  "system32\\config\\system",
  "system32\\config\\security",
  "system32\\drivers\\etc\\hosts",
  "microsoft\\credentials",
  ".zshrc",
  ".bashrc",
  ".bash_profile",
  ".zprofile",
  ".profile",
  ".gitconfig",
  "psreadline",
  "consolehost_history.txt",
  "/.gem/",
  "/.terraform.d",
  "/.ansible",
  ".vault-token",
  "/.pki/",
  ".local/share/keyring",
  ".local\\share\\keyring",
  ".config/oci/",
  ".config\\oci\\",
  "/.mozilla",
  "/.thunderbird",
  ".config/google-chrome/",
  ".config/chromium/",
  "library/application support/google/chrome",
  "library/application support/chromium",
  "library/application support/firefox",
  "/etc/hosts",
  "/etc/fstab",
  "/etc/ssh",
  "/etc/ssl/private",
  "/etc/letsencrypt",
  "/etc/passwd-",
  "/etc/shadow-",
  "/etc/gshadow-",
  "system32\\config\\software",
  "system32\\config\\default",
  "system32\\winevt",
  "microsoft\\crypto",
  "microsoft\\protect",
];

const SYSTEM_CRITICAL_PATHS: readonly string[] = [
  "/etc/hosts",
  "/etc/passwd",
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/fstab",
  "/etc/hostname",
  "/etc/resolv.conf",
  "/etc/sysctl.conf",
  "/etc/crontab",
  "/etc/anacrontab",
  "/etc/master.passwd",
  "/etc/hosts.allow",
  "/etc/hosts.deny",
  "/etc/nsswitch.conf",
  "/etc/ssh/sshd_config",
];

const SYSTEM_DIRECTORIES: readonly string[] = [
  "/etc/",
  "/usr/",
  "/bin/",
  "/sbin/",
  "/boot/",
  "/dev/",
  "/sys/",
  "/proc/",
  "/lib/",
  "/lib64/",
  "/var/",
];

const HOME_DIRECTORY_FRAGMENTS: readonly string[] = [
  "~/documents",
  "~/desktop",
  "~/downloads",
  "~/pictures",
  "~/music",
  "~/videos",
  "~/movies",
  "/home/",
];

const HISTORY_PATHS: readonly string[] = [
  ".bash_history",
  ".zsh_history",
  ".python_history",
  ".lesshst",
  ".viminfo",
  "authorized_keys",
  "psreadline",
  "consolehost_history.txt",
];

const SCRIPT_FILE_ACCESS_PATTERNS: readonly string[] = [
  "open(",
  "open (",
  "io.read",
  "fileinput",
  "shutil.copy",
  "shutil.move",
  "os.path.join",
  "subprocess",
  "open(my $fh",
  "open(file",
  "file.open",
  "file.read",
  "require('fs')",
  'require("fs")',
  "readfilesync",
  "createreadstream",
  "file_get_contents",
  "fopen(",
  "get-content",
  "get-item",
  "copy-item",
  "import-csv",
];

const SCRIPT_DESTRUCTIVE_APIS: readonly string[] = [
  "os.remove",
  "os.unlink",
  "shutil.rmtree",
  "os.chmod",
  "os.chown",
  "os.system",
  "subprocess.run",
  "subprocess.call",
  "subprocess.popen",
  "path.unlink",
  "path.rmdir",
  "unlinksync",
  "rmsync",
  "rmdirsync",
  "chmodsync",
  "chownsync",
  "fileutils.rm_rf",
  "fileutils.rm",
  "unlink(",
  "remove-item",
  "clear-content",
  "set-content",
  "stop-process",
  "format-volume",
  "clear-disk",
  "remove-partition",
  "stop-computer",
  "restart-computer",
  "remove-itemproperty",
  "clear-item",
];
// 解释器自身就在 bin/ 等系统目录里，整条命令匹配会把任意 unlink 误判成删除系统路径；只认破坏性调用同一行的实参窗口内的路径
// 实参窗口以 "(" 或空白起头：PowerShell cmdlet 形如 Remove-Item ~/Documents/x，不带括号
const SCRIPT_DESTRUCTIVE_CALL = new RegExp(
  `(?:${SCRIPT_DESTRUCTIVE_APIS.map((api) => api.replace(/\($/, "").replaceAll(".", "\\.")).join("|")})(?:\\s*\\(\\s*|\\s+)[^)\\n]{0,200}`,
  "g",
);
// 系统目录片段带尾斜杠：既匹配不到 rm_rf("/etc") 这种无尾斜杠写法，又会误中 /tmp/lib/x 这类子串；
// 实参窗口里按完整路径段匹配，目录名后须接斜杠、引号、空白或结尾
const SCRIPT_SYSTEM_DIR = new RegExp(
  `(?:^|["'\`\\s(])(${[...SYSTEM_DIRECTORIES, ...HOME_DIRECTORY_FRAGMENTS].filter((dir) => dir.startsWith("/")).map((dir) => dir.replace(/\/$/, "")).join("|")})(?=[/"'\`\\s)]|$)`,
);
const SCRIPT_HOME_FRAGMENTS = HOME_DIRECTORY_FRAGMENTS.filter((fragment) => !fragment.startsWith("/"));

// Python matches these with re.ASCII, so \s is spelled out as its ASCII set.
const ASCII_SPACE = "[ \\t\\n\\r\\f\\v]";
const SPACE_IN_CLASS = " \\t\\n\\r\\f\\v";
const VARIABLE_EXPANSION = /\$(?:[A-Za-z_0-9?@*#!]|\{|\()/;
const ENV_FILE = new RegExp(
  `(?:^|[\\\\/${SPACE_IN_CLASS}])\\.env(?:\\.(?!example\\b|sample\\b)[a-z0-9_-]+)?(?=$|[\\\\/${SPACE_IN_CLASS}])`,
  "i",
);
const MAC_HOME_ROOT = new RegExp(`(?:^|${ASCII_SPACE})/users/[^/\\s]+/?(?=$|${ASCII_SPACE})`);
const DEV_TCP_UDP = /\/dev\/(?:tcp|udp)\//;
const SH_INTERACTIVE_REDIRECT = new RegExp(`\\b(?:ba|z)?sh${ASCII_SPACE}+-i${ASCII_SPACE}*>&`);
const WINDOWS_SYSTEM_PATH = new RegExp(
  `system32|\\\\windows\\\\|[a-z]:\\\\windows(?:\\\\|["']|${ASCII_SPACE}|$)|%systemroot%` +
    `|\\\\program files(?:\\\\|["']|${ASCII_SPACE}|$)|\\\\programdata(?:\\\\|["']|${ASCII_SPACE}|$)`,
);
const WINDOWS_USER_PATH = new RegExp(
  `\\\\users(?:\\\\|["']|${ASCII_SPACE}|$)|%userprofile%` +
    `|\\\\(?:desktop|documents|downloads|pictures|music|videos)(?:\\\\|["']|${ASCII_SPACE}|$)`,
);
const RM_WORD = new RegExp(`\\brm${ASCII_SPACE}`);
const LEADING_REDIRECT = new RegExp(`^${ASCII_SPACE}*>`);
const CURL_SHORT_OUTPUT = /^-[a-z]*o(.*)/i;
const REDIRECT_TOKEN = /^(?:\d+|&)?>>?(?:&|\|)?$/;
const RECURSIVE_FLAG = /^-[a-z]*r.*/;
const FORCE_FLAG = /^-[a-z]*f.*/;
const SYMLINK_FLAG = /^-[a-z]*s.*/;
const RSYNC_FETCH_FLAG = /^-[a-z]*[ra].*/;
const PKILL_FORCE_FLAG = /^-[a-z]*9.*/;
const FORMAT_DRIVE = /^[a-z]:$/;
const SHELL_FLAG = /^-[a-zA-Z]+/;
const DYNAMIC_SCRIPT_SOURCES: ReadonlySet<string> = new Set([
  "base64",
  "xxd",
  "echo",
  "curl",
  "wget",
]);
export const MAX_DYNAMIC_NESTING = 4;
const DOWNLOAD_EXECUTABLES: ReadonlySet<string> = new Set([
  "wget",
  "scp",
  "ftp",
  "sftp",
  "fetch",
  "aria2c",
  "axel",
]);
const GLOBAL_WRITE_MODES: ReadonlySet<string> = new Set(["777", "a+rwx", "a+rw", "a=rwx"]);
const POWER_SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const POWER_SHELL_HIGH_RISK: ReadonlySet<string> = new Set([
  "format-volume",
  "clear-disk",
  "remove-partition",
  "stop-computer",
  "restart-computer",
  "remove-itemproperty",
  "clear-item",
]);

/** Makes the process load and run code outside argv; shared by the env parameter and inline `VAR=value` assignments. */
const LOADER_ENV_KEYS: ReadonlySet<string> = new Set([
  "bash_env",
  "env",
  "node_options",
  "node_path",
  "perl5opt",
  "rubyopt",
  "git_config_parameters",
  "git_pager",
  "pager",
  "git_editor",
  "git_sequence_editor",
  "git_external_diff",
  "editor",
  "visual",
]);
const LOADER_ENV_PREFIXES: readonly string[] = [
  "git_config_",
  "git_ssh",
  "ld_",
  "dyld_",
  "python",
  "perl5",
];

const FIND_EXECUTABLES: ReadonlySet<string> = new Set(["find", "gfind"]);
const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
// Whole sections are denied outright: sub-key names may embed arbitrary substrings.
const GIT_INJECTION_KEYS: ReadonlySet<string> = new Set([
  "core.editor",
  "core.pager",
  "core.sshcommand",
  "core.fsmonitor",
  "core.askpass",
  "core.gitproxy",
  "core.hookspath",
  "core.alternaterefscommand",
  "diff.external",
  "sequence.editor",
  "interactive.difffilter",
  "gpg.program",
  "gpg.ssh.program",
  "sendemail.sendmailcmd",
  "uploadpack.packobjectshook",
  "instaweb.httpd",
  "man.cmd",
]);
const GIT_INJECTION_SECTIONS: readonly string[] = ["alias.", "credential.", "pager."];
// Keys shaped <section>.<name>.<executable-subkey>; key is already cut at the first '='.
const GIT_INJECTION_SUBKEYS =
  /^(?:filter\..+\.(?:clean|smudge|process)|diff\..+\.(?:textconv|command)|difftool\..+\.cmd|mergetool\..+\.(?:cmd|path)|browser\..+\.(?:cmd|path)|man\..+\.(?:cmd|path)|merge\..+\.driver|tar\..+\.command|submodule\..+\.update)$/;
/** Leading git options that take a separate value, so the sub-command is not mistaken for an option value. */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-c",
  "--config-env",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

export function guardLoaderEnv(env: unknown): string | undefined {
  if (typeof env !== "object" || env === null || Array.isArray(env)) return undefined;
  const matched = Object.keys(env).filter((key) => {
    const lower = key.toLowerCase();
    return (
      LOADER_ENV_KEYS.has(lower) || LOADER_ENV_PREFIXES.some((prefix) => lower.startsWith(prefix))
    );
  });
  if (matched.length === 0) return undefined;
  return (
    `检测到注入加载器类环境变量（${matched.join(", ")}），` +
    "可在命令之外加载任意代码，当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
  );
}

/**
 * Deny message when the command touches credential-class sensitive paths. Unlike
 * {@link guard} (AUTO-only), this check also runs before the CONFIRM-mode confirmation
 * prompt: credential paths must be rejected even if the user would confirm, mirroring
 * taiyiflow-electron security.js. Explicit allow rules remain an administrator escape
 * hatch and are evaluated before this check by the gate.
 */
export function guardSensitivePaths(
  command: string | null | undefined,
  analysis?: AnalysisResult | null,
  input?: AnalyzeInput,
): string | undefined {
  const result = analysis ?? analyze(input ?? { rawCommand: command ?? undefined });
  const preview = (command ?? "").trim().toLowerCase();
  const message = sensitiveFileMessage(result, preview);
  if (message === undefined) return undefined;
  return message.replace(
    "当前为自动模式，拒绝执行。",
    "凭据类敏感路径受保护，用户确认也无法放行，拒绝执行。",
  );
}

export function guard(
  command: string | null | undefined,
  analysis?: AnalysisResult | null,
  input?: AnalyzeInput,
): string | undefined {
  const inputOrCommand: AnalyzeInput = input ?? { rawCommand: command ?? undefined };
  let result = analysis ?? analyze(inputOrCommand);
  // Commands past an exhausted budget never become candidates and the guards would not see them;
  // re-analyse with a raised budget and deny if it is still exhausted.
  if (budgetExhausted(result)) {
    const overflow = analyze(inputOrCommand, OVERFLOW_ANALYSIS_OPTIONS);
    if (budgetExhausted(overflow)) {
      return (
        "命令包含过多子命令或过长，无法完整进行安全检查，当前为自动模式，拒绝执行。" +
        "请拆分命令或切换到确认模式后再执行。"
      );
    }
    result = overflow;
  }
  const preview = (command ?? "").trim().toLowerCase();
  for (const candidate of result.candidates) {
    const message = dangerousCommandMessage(candidate);
    if (message !== undefined) return message;
  }
  return (
    forkBombMessage(result, preview) ??
    reverseShellMessage(result, preview) ??
    sensitiveFileMessage(result, preview) ??
    networkDownloadMessage(result) ??
    destructiveActionMessage(result, preview) ??
    indirectExecutionMessage(result) ??
    scriptDestructiveMessage(result, preview) ??
    windowsDestructiveMessage(result, preview) ??
    dynamicExecutionMessage(result) ??
    deepNestedScriptMessage(result) ??
    guardLoaderEnv(result.envAssignments)
  );
}

function dangerousCommandMessage(candidate: Candidate): string | undefined {
  const base = candidate.executableBase;
  const args = lowerArgs(candidate);
  if (HIGH_RISK_EXECUTABLES.has(base) || base.startsWith("mkfs")) {
    return `检测到高风险命令 "${base}"，当前为自动模式，拒绝执行。请切换到确认模式后再执行。`;
  }
  if (base === "dd" && args.some((arg) => arg.startsWith("of=/dev/"))) {
    return '检测到高风险磁盘覆写命令 "dd of=/dev/"，当前为自动模式，拒绝执行。请切换到确认模式后再执行。';
  }
  if ((base === "del" || base === "rd") && args.includes("/s")) {
    return `检测到高风险命令 "${base} /s"，当前为自动模式，拒绝执行。请切换到确认模式后再执行。`;
  }
  if (base === "format" && args.some((arg) => fullMatch(FORMAT_DRIVE, arg))) {
    return "检测到格式化磁盘操作（format），该操作不可逆，当前为自动模式，拒绝执行。请切换到确认模式后再执行。";
  }
  if (
    base === "rm" &&
    args.some((arg) => arg === "/" || arg === "/*" || arg === "~" || arg.startsWith("~/"))
  ) {
    return "检测到递归删除危险目标（rm），该操作不可逆，当前为自动模式，拒绝执行。请切换到确认模式后再执行。";
  }
  if (base === "rm" && args.some(hasVariableExpansion)) {
    return (
      "检测到删除目标含未展开变量（rm），无法核实实际路径，该操作不可逆，" +
      "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
    );
  }
  return undefined;
}

function forkBombMessage(analysis: AnalysisResult, preview: string): string | undefined {
  const bases = candidateBases(analysis);
  if (
    (bases.has(":(){") || bases.has(":")) &&
    (preview.includes(":(){") || preview.includes(": () {"))
  ) {
    return "检测到 Fork Bomb，当前为自动模式，拒绝执行。";
  }
  if (bases.has("perl") && preview.includes("fork while fork")) {
    return "检测到 Fork Bomb，当前为自动模式，拒绝执行。";
  }
  if ([...bases].some((base) => base.startsWith("python")) && preview.includes("os.fork()")) {
    return "检测到 Fork Bomb，当前为自动模式，拒绝执行。";
  }
  return undefined;
}

function reverseShellMessage(analysis: AnalysisResult, preview: string): string | undefined {
  const bases = candidateBases(analysis);
  const hasShell = intersects(bases, SHELL_EXECUTABLES);
  if (hasShell && (DEV_TCP_UDP.test(preview) || SH_INTERACTIVE_REDIRECT.test(preview))) {
    return "检测到反向 Shell 网络重定向，当前为自动模式，拒绝执行。";
  }
  for (const candidate of analysis.candidates) {
    const args = lowerArgs(candidate);
    const base = candidate.executableBase;
    if ((base === "nc" || base === "ncat") && (args.includes("-e") || args.includes("-c"))) {
      return "检测到 nc/ncat 反向 Shell，当前为自动模式，拒绝执行。";
    }
    if (
      base === "socat" &&
      args.some((arg) => arg.startsWith("tcp")) &&
      args.some((arg) => arg.startsWith("exec:"))
    ) {
      return "检测到 socat 反向 Shell，当前为自动模式，拒绝执行。";
    }
  }
  if (intersects(bases, SCRIPT_EXECUTABLES)) {
    const pythonSocket =
      [...bases].some((base) => base.startsWith("python")) &&
      (preview.includes("os.dup2(") ||
        preview.includes("socket.socket(") ||
        preview.includes("import socket,subprocess,os"));
    if (
      pythonSocket ||
      (preview.includes("use socket;") && preview.includes("socket(")) ||
      preview.includes("tcpsocket.open") ||
      preview.includes("tcpsocket.new") ||
      preview.includes("fsockopen(") ||
      preview.includes("socket_create(") ||
      preview.includes("system.net.sockets.tcpclient") ||
      preview.includes("invoke-tcpclient")
    ) {
      return "检测到脚本语言反向 Shell，当前为自动模式，拒绝执行。";
    }
  }
  if (bases.has("mkfifo") && (bases.has("nc") || bases.has("ncat")) && hasShell) {
    return "检测到命名管道反向 Shell，当前为自动模式，拒绝执行。";
  }
  if (bases.has("telnet")) {
    return "检测到 Telnet 反向 Shell 风险，当前为自动模式，拒绝执行。";
  }
  return undefined;
}

function sensitiveFileMessage(analysis: AnalysisResult, preview: string): string | undefined {
  const fragment = matchingSensitivePathFragment(preview);
  if (fragment === undefined) return undefined;
  const bases = candidateBases(analysis);
  if (intersects(bases, SENSITIVE_READ_EXECUTABLES)) {
    return `检测到敏感文件访问（${fragment}），当前为自动模式，拒绝执行。`;
  }
  for (const candidate of analysis.candidates) {
    if (
      candidate.executableBase === "ln" &&
      candidate.args.some((arg) => fullMatch(SYMLINK_FLAG, arg.toLowerCase()))
    ) {
      return `检测到符号链接指向敏感路径（${fragment}），当前为自动模式，拒绝执行。`;
    }
  }
  if (intersects(bases, SCRIPT_EXECUTABLES) && containsAny(preview, SCRIPT_FILE_ACCESS_PATTERNS)) {
    return `检测到脚本语言访问敏感文件（${fragment}），当前为自动模式，拒绝执行。`;
  }
  if (intersects(bases, new Set(["base64", "xxd", "hexdump", "od"])) && preview.includes("|")) {
    return `检测到通过编码绕过访问敏感文件（${fragment}），当前为自动模式，拒绝执行。`;
  }
  // 重定向写入与可执行名无关（echo/printf 等任意命令均可写文件），按操作符 token 检测
  for (const candidate of analysis.candidates) {
    const args = lowerArgs(candidate);
    for (const [index, arg] of args.entries()) {
      if (!fullMatch(REDIRECT_TOKEN, arg)) {
        continue;
      }
      const target = index + 1 < args.length ? (args[index + 1] ?? "") : "";
      // >&N / 2>&1 / >&- 是 fd 复制或关闭而非文件写入；>& file 在 bash 中仍写文件
      if (isDiscardTarget(target) || /^\d+$/.test(target)) {
        continue;
      }
      const redirectFragment = matchingSensitivePathFragment(target);
      if (redirectFragment !== undefined) {
        return `检测到重定向写入敏感文件（${redirectFragment}），当前为自动模式，拒绝执行。`;
      }
    }
  }
  return undefined;
}

function networkDownloadMessage(analysis: AnalysisResult): string | undefined {
  for (const candidate of analysis.candidates) {
    const base = candidate.executableBase;
    const args = lowerArgs(candidate);
    if (base === "curl") {
      // -o /dev/null, -o - and redirects to /dev/null discard output instead of downloading.
      let writesFile = false;
      for (const [index, arg] of args.entries()) {
        const following = index + 1 < args.length ? (args[index + 1] ?? "") : "";
        if (arg === "--remote-name" || arg.startsWith("--remote-name=")) {
          writesFile = true;
          break;
        }
        if (arg === "--output") {
          if (!isDiscardTarget(following)) {
            writesFile = true;
            break;
          }
          continue;
        }
        if (arg.startsWith("--output=")) {
          if (!isDiscardTarget(arg.slice("--output=".length))) {
            writesFile = true;
            break;
          }
          continue;
        }
        if (fullMatch(REDIRECT_TOKEN, arg)) {
          if (!isDiscardTarget(following)) {
            writesFile = true;
            break;
          }
          continue;
        }
        if (arg.startsWith("--")) continue;
        const shortOutput = fullMatch(CURL_SHORT_OUTPUT, arg);
        if (shortOutput === undefined) continue;
        const target = shortOutput[1] || following;
        if (!isDiscardTarget(target)) {
          writesFile = true;
          break;
        }
      }
      if (writesFile) return "沙盒模式下不允许通过 curl 下载外部文件，请关闭沙盒或切换到确认模式。";
    }
    if (DOWNLOAD_EXECUTABLES.has(base)) {
      return `沙盒模式下不允许通过 ${base} 下载外部文件，请关闭沙盒或切换到确认模式。`;
    }
    if (base === "rsync" && args.some((arg) => fullMatch(RSYNC_FETCH_FLAG, arg))) {
      return "沙盒模式下不允许通过 rsync 下载外部文件，请关闭沙盒或切换到确认模式。";
    }
  }
  return undefined;
}

function isDiscardTarget(target: string): boolean {
  return target === "/dev/null" || target === "-";
}

function isBareSystemDirectory(args: readonly string[]): boolean {
  // rm -rf /usr (no trailing slash) deletes the same tree as /usr/.
  return args.some((arg) => SYSTEM_DIRECTORIES.some((directory) => arg === directory.slice(0, -1)));
}

function isBareHomeRoot(args: readonly string[]): boolean {
  return args.some(
    (arg) => arg === "/home" || arg === "/home/" || arg === "/users" || arg === "/users/",
  );
}

function destructiveActionMessage(analysis: AnalysisResult, preview: string): string | undefined {
  const sensitiveFragment = matchingSensitivePathFragment(preview);
  const criticalPath = matchingFragment(preview, SYSTEM_CRITICAL_PATHS);
  const historyPath = matchingFragment(preview, HISTORY_PATHS);
  for (const candidate of analysis.candidates) {
    const base = candidate.executableBase;
    const args = lowerArgs(candidate);
    const targets = args.join(" ");
    const recursive = args.some((arg) => fullMatch(RECURSIVE_FLAG, arg));
    const force = args.some((arg) => fullMatch(FORCE_FLAG, arg));
    if (base === "rm") {
      if (sensitiveFragment !== undefined) {
        return `检测到删除敏感文件（${sensitiveFragment}），该操作不可逆，已拦截。`;
      }
      if (criticalPath !== undefined) {
        return `检测到删除系统关键文件（${criticalPath}），该操作不可逆，已拦截。`;
      }
      if (
        recursive &&
        force &&
        (containsAny(targets, HOME_DIRECTORY_FRAGMENTS) ||
          MAC_HOME_ROOT.test(targets) ||
          isBareHomeRoot(args))
      ) {
        return "检测到递归删除用户目录，该操作不可逆，已拦截。";
      }
      if (
        (recursive || force) &&
        (containsAny(targets, SYSTEM_DIRECTORIES) || isBareSystemDirectory(args))
      ) {
        return "检测到删除系统目录文件，该操作不可逆，已拦截。";
      }
    }
    if (
      base === "chmod" &&
      args.some((arg) => GLOBAL_WRITE_MODES.has(arg)) &&
      (sensitiveFragment !== undefined || criticalPath !== undefined)
    ) {
      return "检测到修改敏感或系统文件权限为全局可读写，已拦截。";
    }
    if (
      base === "chmod" &&
      args.some((arg) => GLOBAL_WRITE_MODES.has(arg)) &&
      args.some(hasVariableExpansion)
    ) {
      return "检测到全局可读写权限修改的目标含未展开变量，无法核实实际路径，已拦截。";
    }
    if (base === "chown" && (sensitiveFragment !== undefined || criticalPath !== undefined)) {
      return "检测到修改敏感或系统文件所有者，已拦截。";
    }
    if (base === "chown" && args.some(hasVariableExpansion)) {
      return "检测到修改文件所有者的目标含未展开变量，无法核实实际路径，已拦截。";
    }
    if (base === "dd" && args.some((arg) => arg.startsWith("of=/dev/"))) {
      return "检测到磁盘覆写操作，该操作不可逆，已拦截。";
    }
    if (base === "dd" && args.some((arg) => arg.startsWith("of=") && hasVariableExpansion(arg))) {
      return "检测到磁盘覆写目标含未展开变量，无法核实实际设备，已拦截。";
    }
    if (
      base === "kill" &&
      (args.includes("-9") || args.includes("-kill")) &&
      (args.includes("1") || args.includes("-1"))
    ) {
      return "检测到终止关键系统进程，已拦截。";
    }
    if (base === "pkill" && args.some((arg) => fullMatch(PKILL_FORCE_FLAG, arg))) {
      return "检测到批量强制终止进程，已拦截。";
    }
    if (base === "shred") {
      return "检测到安全擦除文件操作，该操作不可逆，已拦截。";
    }
    if (
      base === "umount" &&
      args.some((arg) => arg === "/" || arg === "~" || arg.startsWith("~/"))
    ) {
      return "检测到卸载文件系统操作，已拦截。";
    }
    if (base === "diskutil" && args.includes("unmount")) {
      return "检测到卸载文件系统操作，已拦截。";
    }
    if (base === "init" && (args.includes("0") || args.includes("6"))) {
      return "检测到关机/重启操作，已拦截。";
    }
    if (base === "truncate" && historyPath !== undefined) {
      return `检测到截断历史文件（${historyPath}），已拦截。`;
    }
    if (args.some((arg) => fullMatch(REDIRECT_TOKEN, arg))) {
      if (criticalPath !== undefined) {
        return `检测到覆盖系统关键文件（${criticalPath}），已拦截。`;
      }
      if (historyPath !== undefined) {
        return `检测到清空历史或敏感文件（${historyPath}），已拦截。`;
      }
      if (sensitiveFragment !== undefined && (base === ":" || targets.includes("/dev/null"))) {
        return `检测到清空敏感文件内容（${sensitiveFragment}），已拦截。`;
      }
    }
  }
  if (LEADING_REDIRECT.test(preview) && historyPath !== undefined) {
    return `检测到清空历史文件（${historyPath}），已拦截。`;
  }
  return undefined;
}

function isGitInjectionKey(keyLower: string): boolean {
  return (
    GIT_INJECTION_KEYS.has(keyLower) ||
    GIT_INJECTION_SECTIONS.some((section) => keyLower.startsWith(section)) ||
    fullMatch(GIT_INJECTION_SUBKEYS, keyLower) !== undefined
  );
}

function indirectExecutionMessage(analysis: AnalysisResult, depth: number = 0): string | undefined {
  for (const candidate of analysis.candidates) {
    const base = candidate.executableBase;
    const args = lowerArgs(candidate);
    if (FIND_EXECUTABLES.has(base)) {
      if (args.some((arg) => FIND_EXEC_FLAGS.has(arg))) {
        return (
          "检测到 find 间接执行子命令（-exec/-execdir/-ok/-okdir），" +
          "无法核实实际执行内容，当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
        );
      }
      if (args.includes("-delete")) {
        return (
          "检测到 find -delete 批量删除，删除范围由谓词决定、无法静态核实，" +
          "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
        );
      }
    }
    if (base === "git") {
      const message =
        gitConfigInjectionMessage(candidate.args, depth) ??
        gitIndirectExecutionMessage(candidate.args) ??
        gitConfigWriteMessage(candidate.args);
      if (message !== undefined) return message;
    }
  }
  return undefined;
}

/** difftool --extcmd, the ext:: transport and --exec-path make git run a command outside the argv command position. */
function gitIndirectExecutionMessage(args: readonly string[]): string | undefined {
  if (args.some((arg) => /^ext::/i.test(arg))) {
    return (
      "检测到 git ext:: 远程传输可执行任意命令，无法静态核实实际执行内容，" +
      "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
    );
  }
  // A bare --exec-path only prints the current path.
  const redirectsExecPath = args.some(
    (arg, index) =>
      /^--exec-path(?:=.*)?$/i.test(arg) && (arg.includes("=") || index + 1 < args.length),
  );
  if (redirectsExecPath) {
    return (
      "检测到 git --exec-path 指定外部子命令的查找目录，无法静态核实实际执行内容，" +
      "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
    );
  }
  const difftoolIndex = args.findIndex((arg) => arg.toLowerCase() === "difftool");
  if (
    difftoolIndex !== -1 &&
    args.slice(difftoolIndex + 1).some((arg) => /^(?:-x|--extcmd)(?:=|$)/i.test(arg))
  ) {
    return (
      "检测到 git difftool 外部命令执行（--extcmd），无法静态核实实际执行内容，" +
      "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
    );
  }
  return undefined;
}

/** `git config <executable key> <value>` persists the payload: every later git call runs it, outside argv. */
function gitConfigWriteMessage(args: readonly string[]): string | undefined {
  let index = 0;
  while (index < args.length && (args[index] ?? "").startsWith("-")) {
    index += GIT_VALUE_OPTIONS.has(args[index] ?? "") ? 2 : 1;
  }
  if ((args[index] ?? "").toLowerCase() !== "config") return undefined;
  const operands: string[] = [];
  for (let position = index + 1; position < args.length; position += 1) {
    const arg = args[position] ?? "";
    if (arg === "--default") position += 1;
    else if (!arg.startsWith("-")) operands.push(arg);
  }
  if (operands.length < 2) return undefined;
  const key = (operands[operands.length - 2] ?? "").trim().toLowerCase();
  if (!isGitInjectionKey(key)) return undefined;
  return (
    `检测到 git config 写入可执行配置键（${key}），写入后后续 git 调用即执行、无法静态核实，` +
    "当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
  );
}

function gitConfigInjectionMessage(args: readonly string[], depth: number): string | undefined {
  for (const [index, arg] of args.entries()) {
    let value: string | undefined;
    let fromEnv = false;
    if (arg === "-c" || arg === "--config-env") {
      const next = index + 1 < args.length ? args[index + 1] : undefined;
      if (next === undefined) continue;
      value = next;
      fromEnv = arg === "--config-env";
    } else if (arg.startsWith("-c") && arg.length > 2 && !arg.startsWith("--")) {
      value = arg.slice(2);
    } else if (arg.startsWith("--config-env=")) {
      value = arg.slice("--config-env=".length);
      fromEnv = true;
    }
    if (value === undefined) continue;
    const separator = value.indexOf("=");
    const key = separator === -1 ? value : value.slice(0, separator);
    const body = separator === -1 ? "" : value.slice(separator + 1);
    const keyLower = key.trim().toLowerCase();
    if (!isGitInjectionKey(keyLower)) continue;
    // --config-env carries an environment-variable name, so the payload is invisible in argv.
    if (fromEnv) {
      return (
        `检测到 git 配置注入可执行键（${key.trim()}，值由 --config-env 从环境变量读取、` +
        "无法静态核实），当前为自动模式，拒绝执行。请切换到确认模式后再执行。"
      );
    }
    if (separator !== -1 && body.trimStart().startsWith("!") && depth < MAX_DYNAMIC_NESTING) {
      const script = body.trimStart().slice(1);
      const nested = analyze({ rawCommand: script });
      const nestedPreview = script.toLowerCase();
      const inner =
        dangerousMessageForNested(nested, nestedPreview) ??
        indirectExecutionMessage(nested, depth + 1);
      if (inner !== undefined) return `检测到 git 配置注入高危命令：${inner}`;
      if (depth + 1 < MAX_DYNAMIC_NESTING) {
        const deeper = dynamicExecutionMessage(nested, depth + 1);
        if (deeper !== undefined) return `检测到 git 配置注入高危命令：${deeper}`;
      }
    }
    return (
      `检测到 git 配置注入可执行键（${key.trim()}），当前为自动模式，拒绝执行。` +
      "请切换到确认模式后再执行。"
    );
  }
  return undefined;
}

function dangerousMessageForNested(analysis: AnalysisResult, preview: string): string | undefined {
  for (const candidate of analysis.candidates) {
    const message = dangerousCommandMessage(candidate);
    if (message !== undefined) return message;
  }
  return (
    destructiveActionMessage(analysis, preview) ??
    reverseShellMessage(analysis, preview) ??
    networkDownloadMessage(analysis)
  );
}

function scriptDestructiveMessage(analysis: AnalysisResult, preview: string): string | undefined {
  if (!intersects(candidateBases(analysis), SCRIPT_EXECUTABLES)) return undefined;
  for (const match of preview.matchAll(SCRIPT_DESTRUCTIVE_CALL)) {
    const fragment =
      matchingFragment(match[0], SENSITIVE_PATH_FRAGMENTS) ??
      match[0].match(SCRIPT_SYSTEM_DIR)?.[1] ??
      matchingFragment(match[0], SCRIPT_HOME_FRAGMENTS) ??
      (MAC_HOME_ROOT.test(match[0]) ? "/users/" : undefined) ??
      (WINDOWS_SYSTEM_PATH.test(match[0]) ? "Windows 系统目录" : undefined);
    if (fragment !== undefined) {
      return `检测到脚本语言对敏感路径执行破坏性操作（${fragment}），已拦截。`;
    }
  }
  if (preview.includes("shutil.rmtree")) {
    return "检测到脚本语言递归删除目录，已拦截。";
  }
  if (preview.includes("os.system") && RM_WORD.test(preview)) {
    return "检测到脚本语言调用删除命令，已拦截。";
  }
  return undefined;
}

function windowsDestructiveMessage(analysis: AnalysisResult, preview: string): string | undefined {
  const sensitiveFragment = matchingSensitivePathFragment(preview);
  for (const candidate of analysis.candidates) {
    const base = candidate.executableBase;
    const args = lowerArgs(candidate);
    if ((base === "del" || base === "erase") && sensitiveFragment !== undefined) {
      return "检测到删除 Windows 敏感文件，已拦截。";
    }
    if (
      (base === "del" || base === "erase") &&
      containsAnyArg(args, "/f", "/q", "/s", "/a") &&
      WINDOWS_SYSTEM_PATH.test(preview)
    ) {
      return "检测到删除 Windows 系统目录文件，已拦截。";
    }
    if (
      (base === "rmdir" || base === "rd") &&
      containsAnyArg(args, "/s", "-s") &&
      (sensitiveFragment !== undefined ||
        WINDOWS_SYSTEM_PATH.test(preview) ||
        WINDOWS_USER_PATH.test(preview))
    ) {
      return "检测到递归删除 Windows 敏感目录，已拦截。";
    }
    if (
      base === "taskkill" &&
      containsAnyArg(args, "/f", "-f") &&
      (containsAnyArg(args, "/im", "-im") || pidIsOne(args))
    ) {
      return "检测到强制终止 Windows 进程，已拦截。";
    }
    if (base === "sc" && containsAnyArg(args, "delete", "config")) {
      return "检测到修改或删除 Windows 系统服务，已拦截。";
    }
    if (base === "reg" && args.includes("delete")) {
      return "检测到删除 Windows 注册表项，已拦截。";
    }
    if (base === "bcdedit") {
      return "检测到修改 Windows 启动配置，已拦截。";
    }
    if (base === "vssadmin" && args.includes("delete")) {
      return "检测到删除 Windows 卷影副本，已拦截。";
    }
    if (base === "cipher" && args.some((arg) => arg === "/w" || arg.startsWith("/w:"))) {
      return "检测到擦除 Windows 空闲空间，已拦截。";
    }
    if (base === "mountvol" && containsAnyArg(args, "/d", "/n")) {
      return "检测到卸载 Windows 卷，已拦截。";
    }
    if (base === "icacls" && containsAnyArg(args, "/grant", "/deny", "/remove", "/reset")) {
      if (
        WINDOWS_SYSTEM_PATH.test(preview) ||
        (preview.includes("everyone") && preview.includes(":f"))
      ) {
        return "检测到修改 Windows 系统或公共权限，已拦截。";
      }
    }
    if (
      base === "takeown" &&
      containsAnyArg(args, "/r", "/d") &&
      WINDOWS_SYSTEM_PATH.test(preview)
    ) {
      return "检测到夺取 Windows 系统目录所有权，已拦截。";
    }
    if (base === "fsutil" && containsAnyArg(args, "createnew", "truncate", "zero", "setzerodata")) {
      return "检测到 Windows 文件系统破坏性操作，已拦截。";
    }
    if (base === "sdelete") {
      return "检测到 Windows 安全擦除操作，已拦截。";
    }
    if (
      base === "wmic" &&
      containsAny(args.join(" "), ["call terminate", "service delete", "process delete"])
    ) {
      return "检测到通过 wmic 终止进程或删除服务，已拦截。";
    }
    if (
      base === "netsh" &&
      containsAny(preview, [
        "firewall set opmode disable",
        "advfirewall set allprofiles state off",
        "set opmode mode=disable",
      ])
    ) {
      return "检测到禁用 Windows 防火墙，已拦截。";
    }
    if (base === "net" && args.length > 0 && args[0] === "user" && args.includes("/add")) {
      return "检测到添加 Windows 用户，已拦截。";
    }
    if (
      base === "remove-item" &&
      containsAnyArg(args, "-recurse", "-force", "-r", "-f") &&
      (sensitiveFragment !== undefined ||
        WINDOWS_SYSTEM_PATH.test(preview) ||
        WINDOWS_USER_PATH.test(preview))
    ) {
      return "检测到 PowerShell 递归删除敏感路径，已拦截。";
    }
    if ((base === "clear-content" || base === "set-content") && sensitiveFragment !== undefined) {
      return "检测到 PowerShell 覆盖敏感文件，已拦截。";
    }
    if (base === "stop-process" && (args.includes("-force") || idIsOne(args))) {
      return "检测到 PowerShell 终止关键进程，已拦截。";
    }
    if (POWER_SHELL_HIGH_RISK.has(base)) {
      return `检测到 PowerShell 高风险操作（${base}），已拦截。`;
    }
    if (base === "set-executionpolicy" && containsAnyArg(args, "bypass", "unrestricted")) {
      return "检测到降低 PowerShell 执行策略，已拦截。";
    }
    if (
      intersects(new Set([base]), POWER_SHELL_EXECUTABLES) &&
      containsAnyArg(args, "-enc", "-encodedcommand")
    ) {
      return "检测到 PowerShell Base64 编码命令，已拦截。";
    }
  }
  return undefined;
}

function pidIsOne(args: readonly string[]): boolean {
  return args.some((arg, index) => (arg === "/pid" || arg === "-pid") && args[index + 1] === "1");
}

function idIsOne(args: readonly string[]): boolean {
  return args.some((arg, index) => arg === "-id" && args[index + 1] === "1");
}

function dynamicExecutionMessage(analysis: AnalysisResult, depth: number = 0): string | undefined {
  const pipe = pipeToShellMessage(analysis);
  if (pipe !== undefined) return pipe;
  for (const candidate of analysis.candidates) {
    let script: string | undefined;
    let label = "";
    if (candidate.executableBase === "eval") {
      script = candidate.args.join(" ");
      label = "eval 动态执行";
    } else if (candidate.executableBase === "env") {
      const args = candidate.args;
      for (const [index, arg] of args.entries()) {
        if ((arg === "-S" || arg === "--split-string") && index + 1 < args.length) {
          script = args.slice(index + 1).join(" ");
          label = "env -S 动态执行";
          break;
        }
      }
    }
    if (script === undefined) continue;
    const nested = analyze({ rawCommand: script });
    const nestedPreview = script.toLowerCase();
    for (const nestedCandidate of nested.candidates) {
      const message = dangerousCommandMessage(nestedCandidate);
      if (message !== undefined) return `检测到 ${label}高危命令：${message}`;
    }
    const checks: readonly (string | undefined)[] = [
      destructiveActionMessage(nested, nestedPreview),
      indirectExecutionMessage(nested, depth),
      reverseShellMessage(nested, nestedPreview),
      networkDownloadMessage(nested),
    ];
    for (const check of checks) {
      if (check !== undefined) return `检测到 ${label}高危命令：${check}`;
    }
    if (depth < MAX_DYNAMIC_NESTING) {
      const deeper = dynamicExecutionMessage(nested, depth + 1);
      if (deeper !== undefined) return `检测到 ${label}高危命令：${deeper}`;
    } else {
      for (const deeperCandidate of nested.candidates) {
        const base = deeperCandidate.executableBase;
        if (base === "eval" || (base === "env" && deeperCandidate.args.includes("-S"))) {
          return (
            `检测到 ${label}高危命令：动态执行嵌套过深，无法完整解析，` +
            "当前为自动模式，拒绝执行。"
          );
        }
      }
    }
  }
  return undefined;
}

function pipeToShellMessage(analysis: AnalysisResult): string | undefined {
  const { candidates } = analysis;
  const last = candidates[candidates.length - 1];
  if (last === undefined || !SHELL_EXECUTABLES.has(last.executableBase)) return undefined;
  const dynamicUpstream = candidates
    .slice(0, -1)
    .some((candidate) => DYNAMIC_SCRIPT_SOURCES.has(candidate.executableBase));
  return dynamicUpstream
    ? "检测到通过管道向 Shell 提供动态脚本，当前为自动模式，拒绝执行。"
    : undefined;
}

function shellScriptPayload(args: readonly string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === "-c" || (fullMatch(SHELL_FLAG, arg) && arg.toLowerCase().includes("c"))) {
      return index + 1 < args.length ? args[index + 1] : undefined;
    }
  }
  return undefined;
}

function deepNestedScriptMessage(analysis: AnalysisResult): string | undefined {
  if (!analysis.reasons.includes("max-depth")) return undefined;
  let script: string | undefined;
  for (const candidate of analysis.candidates) {
    if (!SHELL_EXECUTABLES.has(candidate.executableBase)) continue;
    const payload = shellScriptPayload(candidate.args);
    if (payload !== undefined) script = payload;
  }
  let depth = 0;
  while (script !== undefined && depth < 32) {
    const nested = analyze({ rawCommand: script });
    const nestedPreview = script.toLowerCase();
    for (const candidate of nested.candidates) {
      const message = dangerousCommandMessage(candidate);
      if (message !== undefined) return `检测到深层嵌套高危命令：${message}`;
    }
    const checks: readonly (string | undefined)[] = [
      destructiveActionMessage(nested, nestedPreview),
      reverseShellMessage(nested, nestedPreview),
      networkDownloadMessage(nested),
    ];
    for (const check of checks) {
      if (check !== undefined) return `检测到深层嵌套高危命令：${check}`;
    }
    let nextScript: string | undefined;
    for (const candidate of nested.candidates) {
      if (!SHELL_EXECUTABLES.has(candidate.executableBase)) continue;
      const payload = shellScriptPayload(candidate.args);
      if (payload !== undefined) nextScript = payload;
    }
    if (nextScript === undefined || nextScript === script) break;
    script = nextScript;
    depth += 1;
  }
  return undefined;
}

function lowerArgs(candidate: Candidate): string[] {
  return candidate.args.map((arg) => arg.toLowerCase());
}

function candidateBases(analysis: AnalysisResult): Set<string> {
  return new Set(analysis.candidates.map((candidate) => candidate.executableBase));
}

function hasVariableExpansion(text: string): boolean {
  return VARIABLE_EXPANSION.test(text);
}

function intersects(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const item of left) if (right.has(item)) return true;
  return false;
}

function containsAny(text: string, fragments: readonly string[]): boolean {
  return fragments.some((fragment) => text.includes(fragment));
}

function containsAnyArg(args: readonly string[], ...values: string[]): boolean {
  return values.some((value) => args.includes(value));
}

function matchingFragment(text: string, fragments: readonly string[]): string | undefined {
  return fragments.find((fragment) => text.includes(fragment));
}

function matchingSensitivePathFragment(text: string): string | undefined {
  return (
    matchingFragment(text, SENSITIVE_PATH_FRAGMENTS) ?? (ENV_FILE.test(text) ? ".env" : undefined)
  );
}

function fullMatch(pattern: RegExp, text: string): RegExpExecArray | undefined {
  const match = pattern.exec(text);
  return match !== null && match[0].length === text.length ? match : undefined;
}
