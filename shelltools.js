"use strict";
// run_command: the model runs a shell command on the user's computer. The app asks the user
// first: it calls checkCommand() to show the command, the folder and the time limit on the
// approval card, and runCommand() only after a yes. Nothing in this file asks; it only runs.
//
// This runs in the Electron main process, so nothing here may block. The only synchronous
// file-system work is a one-time, cached lookup of the shell (a few lookups), and on macOS a look
// at a few usual local tool folders until the login shell has answered (shellenv.js: the folders of a
// PATH themselves are never looked at). The
// start folder is looked at without blocking: a folder that looks local can still be slow (a
// mapped network drive, a junction to a share, a USB disk waking up), and a blocking look
// froze the whole app. checkCommand() waits for the answer at most opts.folderWaitMs (2 s)
// and takes a folder that has not answered by then as it is; the run looks at it again,
// within its time limit. A network folder (\\server\share, also as \\?\UNC\ or a file: URL)
// is not touched before the user says yes: looking at one sends the user's Windows
// credentials to that server (SMB) or makes a web request (WebDAV). The run looks at it once
// approved.
//
// The shell:
//  - Windows: PowerShell 7 (pwsh.exe on PATH or in Program Files) when it is installed, else
//    Windows PowerShell 5.1. PowerShell gets a fixed script with -Command (PS_BOOTSTRAP) and
//    the command itself in an environment variable. The script sets up UTF-8 output without
//    progress bars or colours, parses the command (so a syntax error is reported against the
//    command's own lines), runs it, and turns the result into the exit code. Why not the
//    command inline with -EncodedCommand: with that switch and a redirected stderr, both
//    PowerShell versions write errors as CLIXML and hold them back until the shell exits, so a
//    command stopped at its time limit lost its errors; and PowerShell 7 reports an unclosed
//    quote or bracket in an inline script with no message at all.
//  - Linux: /bin/bash -c (or /bin/sh), in a new process group and session.
//  - macOS: the same, with Apple's /bin/bash (3.2, always there), else /bin/zsh, else /bin/sh. It
//    is not a login shell: the PATH comes from shellenv.js (see the environment below).
//
// Safety rules:
//  - stdin is the null device, so anything that asks a question gets no answer and fails at
//    once instead of waiting until the time limit. That is no guard against sudo: where it needs
//    no password (NOPASSWD, or Touch ID set up for it) it runs as administrator, and Stop cannot
//    end what it started as root. The approval card is the only control; on macOS it also says
//    what the command mentions (shellrisk.js).
//  - The environment is the app's own without ELECTRON_RUN_AS_NODE and NODE_OPTIONS: they are
//    meant for this app and would change any Electron app or Node program the command starts.
//    On macOS, where the caller gave none, it has the PATH and a few tool variables of the user's
//    login shell as well (an app started from Finder has launchd's bare PATH), and LANG and TERM
//    when there were none.
//  - Every run has a time limit. At the limit, or when the user presses Stop, the whole
//    process tree is ended: taskkill /T on Windows; on macOS SIGTERM to the process group, and
//    SIGKILL once a grace period has passed (git, brew and pip remove their lock files on SIGTERM);
//    SIGKILL to the process group on Linux. On Windows a process whose parent had already exited
//    is no longer in the tree and survives.
//  - Memory is bounded: while a command runs, only the first and the last 40,000 characters
//    of its output are kept, and the model gets at most 20,000 of them.
//  - The promise always settles and never rejects. Once the shell has exited, its output
//    pipes get 500 ms to drain (a background process can hold them open for hours), and a
//    process that does not die after a kill is given up on after a few seconds.

const { spawn, execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { fileURLToPath } = require("url");

const IS_WIN = process.platform === "win32";

const SHELL_LIMITS = Object.freeze({
  // The longest command. Windows passes it in an environment variable, which holds at most
  // 32,767 characters (UTF-16 units, the same units as a JavaScript string's length); Linux
  // passes it as one argument, at most 128 KB, and 30,000 characters are at most 90,000 bytes.
  commandChars: 30000,
  resultChars: 20000,     // output the model gets at most: the first headChars and the last tailChars
  headChars: 8000,
  tailChars: 12000,
  keepChars: 40000,       // output kept while a command runs: the first and the last this many characters
  drainMs: 500,           // after the shell exits, how long its output pipes may stay open
  killWaitMs: 5000,       // after a kill, how long to wait for the process to end before giving up on it
  termGraceMs: 2500,      // macOS: after SIGTERM, how long the process group may take before SIGKILL
  folderWaitMs: 2000,     // how long checkCommand waits for the start folder to answer
  defaultTimeoutSec: 60,
  maxTimeoutSec: 600,
});

// The message of a ShellError is meant for the model (it goes back as the tool result); the
// summary is the short line shown in the chat.
class ShellError extends Error {
  constructor(message, summary) {
    super(message);
    this.summary = summary;
  }
}

const fmtNum = (n) => n.toLocaleString("en-US");
const plural = (n, one) => fmtNum(n) + " " + one + (n === 1 ? "" : "s");
const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

// ---------- the shell ----------

const systemRoot = () => process.env.SystemRoot || process.env.windir || "C:\\Windows";

// pwsh.exe as the user would get it by typing pwsh: the first PATH folder that has it. Only
// absolute folders count (a relative entry would mean the current folder), and network
// folders are skipped so that an unreachable share cannot stall this lookup. The pwsh.exe of a
// Microsoft Store install is an app-execution alias (a link that fs.existsSync, which follows
// it, says false for, though it runs), so the test is the launchers' (launchers.js isThere),
// which does not follow it: a launcher script and a command then run under the same PowerShell.
function findPwsh() {
  const { isThere } = require("./launchers");
  for (const raw of String(process.env.PATH || "").split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !path.win32.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue;
    const exe = path.win32.join(dir, "pwsh.exe");
    if (isThere(exe)) return exe;
  }
  const std = path.win32.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  return isThere(std) ? std : null;
}

// The shell found for each platform asked about, so that the look (a few file checks) is made once.
const shellCache = new Map();

// The shell commands run in: { kind: "pwsh" | "powershell" | "bash" | "zsh" | "sh", exe }.
// opts is for the tests: platform (default: this computer's, read now) and exists(path) (default
// fs.existsSync); with an exists given, nothing is cached.
function shellInfo(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const platform = o.platform || process.platform;
  // Another platform's answer, found by looking at this computer's files, would be wrong and is not kept.
  const own = typeof o.exists !== "function" && platform === process.platform;
  if (own && shellCache.has(platform)) return shellCache.get(platform);
  const exists = typeof o.exists === "function" ? o.exists : (p) => fs.existsSync(p);
  let info;
  if (platform === "win32") {
    const pwsh = findPwsh();
    info = pwsh
      ? { kind: "pwsh", exe: pwsh }
      : { kind: "powershell", exe: path.win32.join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe") };
  } else if (platform === "darwin") {
    // Apple's bash 3.2 is on every Mac and is what models write for (zsh reads a command otherwise:
    // unquoted variables are not split, arrays start at 1). zsh and sh are only for a Mac without it.
    info = exists("/bin/bash") ? { kind: "bash", exe: "/bin/bash" }
      : exists("/bin/zsh") ? { kind: "zsh", exe: "/bin/zsh" } : { kind: "sh", exe: "/bin/sh" };
  } else {
    info = exists("/bin/bash") ? { kind: "bash", exe: "/bin/bash" } : { kind: "sh", exe: "/bin/sh" };
  }
  info = Object.freeze(info);
  if (own) shellCache.set(platform, info);
  return info;
}

const isPowerShell = (shell) => shell.kind === "pwsh" || shell.kind === "powershell";

// The environment variable that carries the command to PowerShell.
const COMMAND_VAR = "LOCAL_LLM_CHAT_COMMAND";

// The script PowerShell runs. It has no double quotes or backslashes, so it reaches
// PowerShell exactly as written whatever the quoting rules. Its variables start with
// __llmchat_ so that they cannot meet the command's own.
const PS_BOOTSTRAP = [
  // UTF-8 out (programs the command starts inherit the console code page), no progress bars
  // (they would come out as text), no colours. Text piped to a program is UTF-8 too, but
  // without the byte order mark that [Text.Encoding]::UTF8 sends first (in 7.x and 5.1 alike),
  // which broke JSON parsers, git apply and answers piped to prompts.
  "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
    "$OutputEncoding=[System.Text.UTF8Encoding]::new($false); if ($PSStyle) { $PSStyle.OutputRendering='PlainText' }",
  // Windows PowerShell 5.1 only (PowerShell 7 already does all of this): its file cmdlets read
  // and write the ANSI code page (Set-Content, Add-Content, Export-Csv), UTF-16 (Out-File and
  // > and >>) or, reading, the ANSI code page too, so a UTF-8 file came out as mojibake and
  // text with Hebrew or an em dash was written as ? or as UTF-16. UTF8 here is the BOM kind
  // (5.1 has no other), which every reader of text takes. Invoke-WebRequest (curl, wget) needs
  // -UseBasicParsing there, or it fails at once with a prompt that -NonInteractive refuses.
  "if ($PSVersionTable.PSVersion.Major -lt 6) {",
  "  foreach ($__llmchat_c in 'Get-Content', 'Set-Content', 'Add-Content', 'Out-File', 'Export-Csv') { $PSDefaultParameterValues[$__llmchat_c + ':Encoding'] = 'UTF8' }",
  "  $PSDefaultParameterValues['Invoke-WebRequest:UseBasicParsing'] = $true",
  "}",
  // The command, then out of the environment so that programs it starts do not inherit it.
  "$__llmchat_text = [Environment]::GetEnvironmentVariable('" + COMMAND_VAR + "'); " +
    "[Environment]::SetEnvironmentVariable('" + COMMAND_VAR + "', $null)",
  "if ($null -eq $__llmchat_text) { [Console]::Error.WriteLine('No command reached PowerShell.'); exit 1 }",
  // Syntax errors are reported here, with the command's own line numbers.
  "$__llmchat_errors = $null; " +
    "$null = [System.Management.Automation.Language.Parser]::ParseInput($__llmchat_text, [ref]$null, [ref]$__llmchat_errors)",
  "if ($__llmchat_errors) {",
  "  [Console]::Error.WriteLine('PowerShell could not parse the command:')",
  "  $__llmchat_lines = $__llmchat_text.Split([char]10)",
  "  foreach ($__llmchat_e in ($__llmchat_errors | Select-Object -First 5)) {",
  "    $__llmchat_n = $__llmchat_e.Extent.StartLineNumber",
  "    [Console]::Error.WriteLine('At line ' + $__llmchat_n + ' char ' + $__llmchat_e.Extent.StartColumnNumber + ': ' + $__llmchat_e.Message)",
  "    [Console]::Error.WriteLine('+ ' + ([string]$__llmchat_lines[$__llmchat_n - 1]).TrimEnd([char]13))",
  "  }",
  "  exit 1",
  "}",
  // $? of the command's last statement is read by a line added to the end of the command:
  // outside it, $? only tells whether the command stopped with a terminating error.
  "$__llmchat_command = try { [scriptblock]::Create($__llmchat_text + [Environment]::NewLine + [Environment]::NewLine + " +
    "'$global:__llmchat_ok = $?') } catch { [scriptblock]::Create($__llmchat_text) }",
  // $LASTEXITCODE starts at 0, so a non-zero value afterwards means a program (or a script
  // ending in exit N) set it, and reading it cannot fail under Set-StrictMode.
  "$global:__llmchat_ok = $true; $global:LASTEXITCODE = 0",
  // The command's own "exit N" ends PowerShell here, so that code wins. The loop of one pass
  // catches a break or continue outside any loop of the command's own (a common slip inside
  // ForEach-Object): it ends the command, as it would a script, instead of this one, which
  // skipped the exit-code rules below and lost the table output. There is deliberately no
  // try, catch, finally or trap around the command: any of them, at any depth, makes PowerShell
  // end the whole command at an error that should end only its statement (a command or
  // parameter that does not exist, a .NET method's exception, a division by zero), where
  // PowerShell reports it and goes on. So an error that ends a script (throw, or a failure under
  // $ErrorActionPreference Stop or -ErrorAction Stop) ends this one too, with exit code 1 and
  // the error on stderr, and a table the formatter still holds at that moment (one object's
  // table is held to the end) is lost, both exactly as when PowerShell runs a script itself.
  // This line runs from a script of its own,
  // where it is line 1: PowerShell 7 then reports a Write-Error at the top of the command as
  // plain "Write-Error: message", not as a quote of this line.
  // Windows PowerShell 5.1 differs in two ways, both made right here. It names the script text
  // itself as the source of a Write-Error (the whole command, again, in front of each error), so
  // the command runs as a function, which it names instead. And with 2>&1 it turns each line a
  // program writes to stderr into an error record that it prints as six lines (the program, the
  // command line, a caret line, CategoryInfo, FullyQualifiedErrorId), so these records are
  // turned back into their text before they are printed.
  "$__llmchat_run = '. $__llmchat_command'; $__llmchat_show = 'Out-Default'",
  "if ($PSVersionTable.PSVersion.Major -lt 6) {",
  "  Set-Item -Path function:global:__llmchat_main -Value $__llmchat_command",
  "  $__llmchat_run = '. __llmchat_main'",
  "  $__llmchat_show = 'ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -like ''NativeCommandError*'') { $_.Exception.Message } else { $_ } } | Out-Default'",
  "}",
  ". ([scriptblock]::Create('& { do { ' + $__llmchat_run + ' } while ($false) } | ' + $__llmchat_show))",
  "$__llmchat_code = $global:LASTEXITCODE",
  // A program's non-zero exit code, else 1 when the last statement failed, else 0. Set with
  // SetShouldExit rather than exit, which would also cut off output still being formatted.
  // Windows PowerShell 5.1 sets $? to false after a program whose stderr was merged by 2>&1
  // wrote anything there, though the program succeeded (exit code 0): when the latest error is
  // such a record, the statement did not fail. The record is named NativeCommandError for a
  // program's first line on stderr and NativeCommandErrorMessage once there are two or more
  // (git push, pip, npm and docker write several), hence the wildcard.
  "if ($__llmchat_code -is [int] -and $__llmchat_code -ne 0) { $host.SetShouldExit($__llmchat_code) }",
  "elseif (-not $global:__llmchat_ok) {",
  "  if ($PSVersionTable.PSVersion.Major -lt 6 -and $Error.Count -gt 0 -and $Error[0].FullyQualifiedErrorId -like 'NativeCommandError*') { $host.SetShouldExit(0) }",
  "  else { $host.SetShouldExit(1) }",
  "}",
  "else { $host.SetShouldExit(0) }",
].join("\n");

function argsFor(shell, command) {
  if (typeof shell.args === "function") return shell.args(command).map(String);
  if (shell.kind === "powershell") {
    // Windows PowerShell 5.1 on a Windows client allows no script file by default (Restricted),
    // which stops npm, npx and yarn (their .ps1 files come before the .cmd ones), a venv's
    // Activate.ps1 and every script the model writes. RemoteSigned is what PowerShell 7 runs
    // with; it is set for this process only, and a policy set by Group Policy still wins.
    return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command", PS_BOOTSTRAP];
  }
  if (isPowerShell(shell)) return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_BOOTSTRAP];
  // "--" ends bash's, zsh's and sh's options: without it a command that starts with - or + was read
  // as more options, and nothing ran. Only for them: other programs would take "--" for the command.
  if (shell.kind === "bash" || shell.kind === "zsh" || shell.kind === "sh") return ["-c", "--", command];
  return ["-c", command];
}

// ---------- tool definition (OpenAI function format; Ollama takes the same) ----------

const str = (description) => ({ type: "string", description });
const fn = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

// What the bootstrap does to Windows PowerShell 5.1's file commands (see PS_BOOTSTRAP), which the
// model is not otherwise told: its text files now start with a byte order mark.
const PS51_FILES = " Its file commands read and write UTF-8 with a byte order mark (-Encoding Default reads an ANSI file); " +
  "for a script or JSON file that another program reads, use -Encoding ASCII or [IO.File]::WriteAllText with a full path.";

// What the model is told about a Mac's userland: Apple ships bash 3.2 and BSD tools, which are not
// what models know best (bash 5 and GNU). The Homebrew sentence is true because of shellenv.js.
// (readlink -f is not in the list: macOS 12.3 added it, and the oldest macOS here is 13.)
const MAC_BSD = "BSD tools: no GNU sed -i without an extension, no grep -P";
const MAC_BREW = "Homebrew tools are on PATH when installed.";

function shellSentence(kind, platform = process.platform) {
  switch (kind || shellInfo({ platform }).kind) {
    case "pwsh": return "It runs in PowerShell 7 on Windows, so use PowerShell syntax.";
    case "powershell": return "It runs in Windows PowerShell 5.1, so use PowerShell syntax; && and || do not work there, use ; instead." + PS51_FILES;
    case "bash":
      return platform === "darwin"
        ? "It runs in bash 3.2 on macOS (" + MAC_BSD + ", no declare -A, no mapfile). " + MAC_BREW
        : "It runs in bash on Linux.";
    case "zsh": return "It runs in zsh on macOS (" + MAC_BSD + "). " + MAC_BREW;
    default: return "It runs in sh (a POSIX shell).";
  }
}

const noInputFlags = (platform) => (platform === "win32" ? "-Force, -Confirm:$false or a program's -y" : "-y or --yes");
// Programs that write in the system's code page, whatever the console is set to (see ShellOutput).
const oemNote = (platform) => (platform === "win32"
  ? " Old console tools (tree, attrib, robocopy, findstr) garble non-ASCII names: use Get-ChildItem." : "");

// The shell a platform's commands usually run in, for asking about a platform other than this
// computer's, whose files cannot be looked at (only the tests do that).
const USUAL_KIND = { win32: "pwsh", darwin: "bash" };

// The text the model gets for run_command, for a platform (default: this computer's, read now).
function toolDescription(platform = process.platform) {
  const kind = platform === process.platform ? shellInfo().kind : USUAL_KIND[platform] || "bash";
  return "Run a command on the user's computer and get its output (stdout and stderr together) and exit code. " +
    shellSentence(kind, platform) + " The user must approve each command before it runs. Nothing can be typed into a " +
    "running command, so it must not wait for input: use flags such as " + noInputFlags(platform) + ". " +
    "Long output is cut in the middle." + oemNote(platform);
}

// The shell as the approval card, Settings and the note to the model name it. shell: what
// shellInfo() returns (default: this computer's).
function shellName(shell, platform = process.platform) {
  const kind = (shell || shellInfo()).kind;
  if (platform === "darwin") {
    const mac = { bash: "bash 3.2 on macOS", zsh: "zsh on macOS", sh: "sh on macOS" }[kind];
    if (mac) return mac;
  }
  return { pwsh: "PowerShell 7", powershell: "Windows PowerShell", bash: "bash", sh: "sh" }[kind] || kind;
}

const SHELL_TOOL_DEFS = [
  fn("run_command",
    toolDescription(),
    {
      command: str("The command to run. Several lines are allowed."),
      cwd: str("Folder to run it in: a full path, or a path relative to the default folder."),
      timeout_seconds: {
        type: "integer",
        description: "Stop the command after this many seconds. Default " + SHELL_LIMITS.defaultTimeoutSec +
          ", at most " + SHELL_LIMITS.maxTimeoutSec + ".",
      },
    },
    ["command"]),
];
const SHELL_TOOL_NAMES = SHELL_TOOL_DEFS.map((t) => t.function.name);

// ---------- checking the arguments ----------

// Small models do not always use the parameter names they were given.
const ALIASES = {
  command: ["command", "cmd", "script", "code", "powershell"],
  cwd: ["cwd", "working_directory", "workdir", "directory", "dir", "folder", "path"],
  timeout: ["timeout_seconds", "timeout", "seconds"],
};

// The first alias that is present; with skipEmpty, "" counts as absent.
function pick(args, key, skipEmpty) {
  for (const k of ALIASES[key]) {
    const v = args[k];
    if (v === undefined || v === null || (skipEmpty && v === "")) continue;
    return v;
  }
  return undefined;
}

function commandArg(args) {
  const raw = pick(args, "command", false);
  if (raw === undefined) throw new ShellError("No command was given. Put the command to run in \"command\".", "No command given");
  let command;
  if (typeof raw === "string") command = raw;
  else if (typeof raw === "number" || typeof raw === "boolean") command = String(raw);
  else if (Array.isArray(raw) && raw.every((x) => typeof x === "string" || typeof x === "number")) command = raw.join(" ");
  else throw new ShellError("The command must be text.", "Command is not text");
  // The approval card must show exactly what runs, so lone surrogate halves (which Windows
  // and Linux would pass on differently) are replaced here, once.
  command = command.toWellFormed();
  if (!command.trim()) throw new ShellError("The command is empty.", "Empty command");
  if (command.includes("\0")) {
    throw new ShellError("The command contains a NUL character, which cannot be passed to the shell.", "NUL in command");
  }
  if (command.length > SHELL_LIMITS.commandChars) {
    throw new ShellError("The command is too long (" + fmtNum(command.length) + " characters, limit " +
      fmtNum(SHELL_LIMITS.commandChars) + "). Put it in a script file and run that.", "Command too long");
  }
  return command;
}

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2));
  if (IS_WIN && /^%userprofile%/i.test(p)) return os.homedir() + p.slice("%userprofile%".length);
  return p;
}

// CreateProcess takes a working folder of at most 258 characters (MAX_PATH less the closing
// backslash and NUL), long paths enabled or not: past that, spawn fails with ENOENT, which
// read as a missing shell.
const MAX_WIN_CWD = 258;

// A macOS path holds at most 1023 bytes (PATH_MAX is 1024, with the closing NUL): past that no
// program can be started in the folder, and spawn does not say why.
const MAX_MAC_CWD = 1023;

// \\?\C:\x and \\.\C:\x are C:\x spelled for the Win32 API. cmd.exe takes them for network
// paths ("UNC paths are not supported") and runs in C:\Windows instead, so they become C:\x.
function localForm(p) {
  if (!IS_WIN || !/^[\\/]{2}[?.][\\/][a-z]:(?:[\\/]|$)/i.test(p)) return p;
  return path.win32.resolve(p.slice(4, 6) + "\\" + p.slice(7));
}

// A folder reached through the network (\\server\share, \\?\UNC\server\share, a WebDAV
// \\host@port\path, \\wsl.localhost\...) or a device (\\.\pipe\x). Merely looking at one makes
// Windows contact the host: DNS, then SMB with the user's NTLM credentials or WebDAV over HTTP,
// and a host that does not answer keeps the look waiting for half a minute. checkCommand(),
// which runs before the user is asked, therefore never looks at one: the run looks at it once
// approved (see startRun). Elsewhere // is an ordinary local path.
const isNetworkPath = (p) => IS_WIN && /^[\\/]{2}/.test(p);

function folderStatError(p, e) {
  if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return new ShellError("The folder " + p + " does not exist.", "Folder not found");
  return new ShellError("The folder " + p + " cannot be opened (" + ((e && e.code) || "error") + ").", "Folder cannot be opened");
}

const notAFolder = (p) => new ShellError("The folder " + p + " does not exist: that is a file.", "Folder not found");

// Every look at a folder still under way, by path. A folder that does not answer can keep a
// look waiting for half a minute, and each look holds one of the few threads Node does file
// work on, so a folder asked about again joins the look under way instead of starting another.
const looking = new Map();

// Looks at a folder without blocking. Resolves with p when it is a folder; rejects with a
// ShellError when it is missing, is a file or cannot be opened.
function lookAtFolder(p) {
  let pending = looking.get(p);
  if (!pending) {
    pending = new Promise((resolve) => resolve(fs.promises.stat(p)));
    looking.set(p, pending);
    const forget = () => { if (looking.get(p) === pending) looking.delete(p); };
    pending.then(forget, forget);
  }
  return pending.then((st) => {
    if (!st.isDirectory()) throw notAFolder(p);
    return p;
  }, (e) => {
    throw folderStatError(p, e);
  });
}

// The same, but a folder that has not answered within waitMs is taken as it is: the run
// looks at it again.
function lookAtFolderSoon(p, waitMs) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, p); });
  return Promise.race([lookAtFolder(p), late]).finally(() => clearTimeout(timer));
}

// The folder a command would start in, from the arguments alone: nothing on the disk is
// looked at here.
function cwdArg(args, defaultCwd, platform = process.platform) {
  const raw = pick(args, "cwd", true);
  let p = "";
  if (raw !== undefined) {
    if (typeof raw !== "string") throw new ShellError("The folder (cwd) must be a path.", "Folder is not a path");
    p = raw.trim();
    if (p.length >= 2 && /^(["']).*\1$/.test(p)) p = p.slice(1, -1).trim();
    if (p.includes("\0")) throw new ShellError("The folder path contains a NUL character.", "NUL in folder");
    if (/^file:/i.test(p)) {
      try { p = fileURLToPath(p); } catch (e) { throw new ShellError("That file: URL is not a local folder.", "Folder not found"); }
    }
  }
  const full = localForm(path.resolve(defaultCwd, expandHome(p)));
  if (platform === "darwin" && Buffer.byteLength(full) > MAX_MAC_CWD) {
    throw new ShellError("The folder " + full + " is too long for macOS to run a command in (" + fmtNum(Buffer.byteLength(full)) +
      " bytes, limit " + MAX_MAC_CWD + "). Use a shorter path, or change to this folder inside the command.", "Folder path too long");
  }
  if (IS_WIN && full.length > MAX_WIN_CWD) {
    throw new ShellError("The folder " + full + " is too long for Windows to run a command in (" + fmtNum(full.length) +
      " characters, limit " + MAX_WIN_CWD + "). Use a shorter path, or change to this folder inside the command.", "Folder path too long");
  }
  return full;
}

function positive(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? v : fallback;
}

// The longest timer setTimeout keeps (2^31-1 ms, about 24.8 days): past it, it fires at once.
const MAX_TIMER_MS = 0x7fffffff;
const MAX_TIMER_SEC = Math.floor(MAX_TIMER_MS / 1000);

// "90", "90s", "2 min", "1.5h", "500ms": small models do not always give plain seconds, and
// parseFloat alone read "1m" as one second. A word it does not know counts as seconds.
const UNIT_SECONDS = {
  ms: 0.001, msec: 0.001, millisecond: 0.001, milliseconds: 0.001,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
};

function toSeconds(raw) {
  if (typeof raw === "number") return raw;
  const s = String(raw);
  const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([a-z]*)\.?\s*$/i.exec(s);
  if (!m) return parseFloat(s);
  return Number(m[1]) * (UNIT_SECONDS[m[2].toLowerCase()] || 1);
}

function timeoutArg(args, o) {
  const max = Math.min(MAX_TIMER_SEC, Math.round(positive(o.maxTimeoutSec, SHELL_LIMITS.maxTimeoutSec)));
  const def = Math.min(max, Math.round(positive(o.defaultTimeoutSec, SHELL_LIMITS.defaultTimeoutSec)));
  const raw = pick(args, "timeout", true);
  if (raw === undefined) return def;
  // An unreadable time limit is not worth refusing the command for: the default applies,
  // and the approval card shows the limit that will be used.
  const n = toSeconds(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(1, Math.round(n)));
}

function shellFrom(o) {
  if (o.shell === undefined || o.shell === null) return shellInfo();
  const s = o.shell;
  if (typeof s !== "object" || typeof s.exe !== "string" || !s.exe) throw new Error("opts.shell needs an exe.");
  const shell = { kind: typeof s.kind === "string" && s.kind ? s.kind : "custom", exe: s.exe };
  if (typeof s.args === "function") shell.args = s.args;
  return shell;
}

// The command, folder, time limit and shell a run would use, from the arguments alone, or a
// ShellError (its message is for the model). Nothing on the disk is looked at here.
function jobFor(args, o) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  if (typeof o.defaultCwd !== "string" || !o.defaultCwd) throw new ShellError("No default folder is set for commands.", "No default folder");
  const shell = shellFrom(o);
  const command = commandArg(a);
  return { command, cwd: cwdArg(a, o.defaultCwd, o.platform || process.platform), timeoutSec: timeoutArg(a, o), shell };
}

// How long checkCommand waits for the start folder: opts.folderWaitMs when it is a number of
// 0 or more (0: it does not wait), else SHELL_LIMITS.folderWaitMs.
function folderWait(o) {
  const ms = o.folderWaitMs;
  return typeof ms === "number" && ms >= 0 ? Math.min(ms, MAX_TIMER_MS) : SHELL_LIMITS.folderWaitMs;
}

// The same, with the start folder looked at, for the approval card: a promise of { command,
// cwd, timeoutSec, shell } that rejects with a ShellError when an argument is wrong or the
// folder is missing, is a file or cannot be opened. A folder that has not answered within
// opts.folderWaitMs is taken as it is, and a network folder is not looked at (see
// isNetworkPath). runCommand() looks at the folder again.
async function checkCommand(args, opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const job = jobFor(args, o);
  if (!isNetworkPath(job.cwd)) await lookAtFolderSoon(job.cwd, folderWait(o));
  return job;
}

// ---------- output ----------

// Terminal escape sequences: CSI (colours, cursor moves), OSC and the other string sequences
// (window titles, links), the two-character ESC sequences, and the one-byte C1 form of CSI.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])|\x9b[0-?]*[ -/]*[@-~]/g;
// The start of a sequence cut off at the end of a chunk (the rest comes with the next one).
const OPEN_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g; // run after \r is gone: every control but \t and \n
const MAX_PENDING = 4096;

// \r\n is a line end, and so is a lone \r (a progress bar redrawing its line): one line per
// redraw is more use to the model than the last state only.
function cleanText(s) {
  return s.replace(ESCAPES, "").replace(/\r+\n?/g, "\n").replace(CONTROLS, "");
}

// How many characters at the end of s to hold back for the next chunk: a \r that may be the
// first half of \r\n, or an escape sequence that is not complete yet. Never more than
// MAX_PENDING: output of nothing but \r would otherwise be held back whole, growing without
// bound and copied again with every chunk (64 MB of it stalled the process for 46 s).
function pendingLength(s) {
  let from = s.length;
  const floor = Math.max(0, s.length - MAX_PENDING);
  while (from > floor && s.charCodeAt(from - 1) === 13) from--;
  const end = s.length > MAX_PENDING ? s.slice(-MAX_PENDING) : s;
  const m = OPEN_ESCAPE.exec(end);
  if (m) from = Math.min(from, s.length - end.length + m.index);
  return s.length - from;
}

// A cut that keeps line ends when one is near, and never splits a surrogate pair.
const NEAR = 0.1;

function headPart(s, n) {
  if (s.length <= n) return s;
  const nl = s.lastIndexOf("\n", n);
  if (nl >= n * (1 - NEAR)) return s.slice(0, nl);
  return s.slice(0, isHigh(s.charCodeAt(n - 1)) ? n - 1 : n);
}

function tailPart(s, n) {
  if (s.length <= n) return s;
  const start = s.length - n;
  const nl = s.indexOf("\n", start - 1);
  if (nl !== -1 && nl + 1 <= start + n * NEAR) return s.slice(nl + 1);
  return s.slice(isLow(s.charCodeAt(start)) ? start + 1 : start);
}

// The character a UTF-8 decoder puts for a byte it cannot read.
const REPLACEMENT = String.fromCharCode(0xfffd);

// Said after output that holds it. Programs that write in the system's code page whatever the
// console is set to (tree, attrib, xcopy, robocopy, findstr, Python before 3.15 without its
// UTF-8 mode) send bytes that are not UTF-8, which the decoder cannot keep.
// A text file read in the system's code page (no byte order mark) comes out the same way.
const REPLACED_NOTE = "[Some output was not valid UTF-8 and shows as U+FFFD: the program writes in the system's code page, not UTF-8" +
  (IS_WIN
    ? ", or a text file you read is in it (Get-Content -Encoding Default in Windows PowerShell 5.1, -Encoding ansi in PowerShell 7). " +
      "For exact file names use Get-ChildItem."
    : ".") + "]";

// The output of one run: stdout and stderr in arrival order, each through its own UTF-8
// decoder, then cleaned. Only the first and the last keepChars characters are kept.
class ShellOutput {
  constructor(keepChars) {
    this.keep = keepChars > 0 ? keepChars : SHELL_LIMITS.keepChars;
    this.replaced = false; // some of it was bytes the decoder could not read
    this.head = "";
    this.headDone = false;
    this.tail = "";
    this.dropped = 0; // characters between head and tail that were not kept
  }

  // A writer for one stream: write(buffer) for each chunk, end() when the stream is done.
  stream() {
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let ended = false;
    const push = (s, final) => {
      let text = carry + s;
      carry = "";
      if (!final) {
        const hold = pendingLength(text);
        if (hold) {
          carry = text.slice(text.length - hold);
          text = text.slice(0, text.length - hold);
        }
      }
      if (text) this.add(cleanText(text));
    };
    return {
      write: (buf) => { if (!ended) push(decoder.write(buf), false); },
      end: () => {
        if (ended) return;
        ended = true;
        push(decoder.end(), true);
      },
    };
  }

  add(s) {
    if (!s) return;
    if (!this.replaced && s.includes(REPLACEMENT)) this.replaced = true;
    if (!this.headDone) {
      const room = this.keep - this.head.length;
      if (s.length <= room) { this.head += s; return; }
      const take = room > 0 && isHigh(s.charCodeAt(room - 1)) ? room - 1 : room;
      this.head += s.slice(0, take);
      s = s.slice(take);
      this.headDone = true;
    }
    this.tail += s;
    // Trimmed in batches: slicing the string on every chunk would cost more than the memory.
    if (this.tail.length > 2 * this.keep) this.trimTail();
  }

  trimTail() {
    let cut = this.tail.length - this.keep;
    if (cut <= 0) return;
    if (isLow(this.tail.charCodeAt(cut))) cut++;
    this.dropped += cut;
    this.tail = this.tail.slice(cut);
  }

  // The output as the model gets it: no blank lines at the start or white space at the end,
  // and over resultChars, the head and the tail with a line saying how much was cut.
  render() {
    const text = this.renderText();
    return this.replaced ? text + "\n" + REPLACED_NOTE : text;
  }

  renderText() {
    this.trimTail();
    if (!this.dropped) {
      const all = (this.head + this.tail).replace(/^\n+/, "").trimEnd();
      if (!all) return "(no output)";
      if (all.length <= SHELL_LIMITS.resultChars) return all;
      return this.cut(all, all, all.length);
    }
    const head = this.head.replace(/^\n+/, "");
    const tail = this.tail.trimEnd();
    return this.cut(head, tail, head.length + this.dropped + tail.length);
  }

  cut(headSrc, tailSrc, total) {
    const h = headPart(headSrc, SHELL_LIMITS.headChars);
    const t = tailPart(tailSrc, SHELL_LIMITS.tailChars);
    return h + "\n[... " + fmtNum(total - h.length - t.length) + " characters cut ...]\n" + t;
  }
}

// ---------- running ----------

// The environment for the command: the app's own, without the variables meant for it (and
// without a stray copy of the one that carries the command). platform is for the tests (default:
// this computer's, read now).
function cleanEnv(src, platform = process.platform) {
  const win = platform === "win32";
  const env = {};
  for (const [k, v] of Object.entries(src || {})) {
    if (v === undefined || v === null) continue;
    const name = win ? k.toUpperCase() : k;
    if (name === "ELECTRON_RUN_AS_NODE" || name === "NODE_OPTIONS" || name === COMMAND_VAR) continue;
    env[k] = String(v);
  }
  // Python before 3.15 writes to a pipe in the ANSI code page (cp1252: an accented letter
  // arrives as a replacement character, and Hebrew is a UnicodeEncodeError), not in the
  // console's UTF-8, which is all this app reads.
  // Its UTF-8 mode fixes that; a user who set PYTHONUTF8 (to 0, say) keeps their own.
  if (!Object.keys(env).some((k) => (win ? k.toUpperCase() : k) === "PYTHONUTF8")) env.PYTHONUTF8 = "1";
  // An app started from Finder has no LANG (the C locale: tools read bytes, not UTF-8 text, and
  // garble Hebrew names) and no TERM (clear, less and tput complain). Terminal sets both; a value
  // that is there stays.
  if (platform === "darwin") {
    if (!env.LANG && !env.LC_ALL) env.LANG = "en_US.UTF-8";
    if (!env.TERM) env.TERM = "dumb";
  }
  return env;
}

// macOS: SIGTERM to the process group first, so that what the command started (git, brew, pip,
// hdiutil) can remove its lock files and half-written downloads, then SIGKILL to the group when
// SHELL_LIMITS.termGraceMs have passed and some of it is still there. done is called as soon as
// the group is gone, or after the SIGKILL. kill and setTimeout are for the tests.
const TERM_POLL_MS = 100;

function endGroup(child, done, o) {
  const kill = o.kill || ((pid, signal) => process.kill(pid, signal));
  const wait = o.setTimeout || setTimeout;
  // Signal 0 only asks: ESRCH means nobody is left in the group, EPERM that somebody is but is not ours to signal.
  const alive = () => {
    try { kill(-child.pid, 0); return true; } catch (e) { return !!e && e.code === "EPERM"; }
  };
  try { kill(-child.pid, "SIGTERM"); } catch (e) { /* the group is gone */ }
  let waited = 0;
  const poll = () => {
    if (!alive()) { done(); return; }
    if (waited >= SHELL_LIMITS.termGraceMs) {
      try { kill(-child.pid, "SIGKILL"); } catch (e) { /* gone, or not ours to signal */ }
      try { child.kill("SIGKILL"); } catch (e) { /* already gone */ }
      done();
      return;
    }
    waited += TERM_POLL_MS;
    wait(poll, TERM_POLL_MS);
  };
  poll();
}

// Ends the process and everything it started, then calls done. On Windows, taskkill runs
// first and child.kill() only after it: killing the shell first would leave its children
// with no parent, and taskkill /T finds a tree only through a live parent.
// opts is for the tests: platform (default: this computer's, read now), execFile, kill, setTimeout.
function killTree(child, done, opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const platform = o.platform || process.platform;
  if (platform === "win32") {
    let called = false;
    const after = () => {
      if (called) return;
      called = true;
      try { child.kill(); } catch (e) { /* already gone */ }
      done();
    };
    try {
      const taskkill = path.win32.join(systemRoot(), "System32", "taskkill.exe");
      (o.execFile || execFile)(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }, after);
    } catch (e) {
      after();
    }
    return;
  }
  if (platform === "darwin") {
    endGroup(child, done, o);
    return;
  }
  // The shell was started in its own process group (detached), so this reaches everything
  // in it, background jobs included, unless something moved itself to a new group.
  const kill = o.kill || ((pid, signal) => process.kill(pid, signal));
  try { kill(-child.pid, "SIGKILL"); } catch (e) { /* the group is gone */ }
  try { child.kill("SIGKILL"); } catch (e) { /* already gone */ }
  done();
}

function finalResult(r) {
  const out = { ok: r.ok === true, text: String(r.text).toWellFormed(), summary: String(r.summary).toWellFormed() };
  for (const k of ["stopped", "timedOut", "exitCode"]) if (r[k] !== undefined) out[k] = r[k];
  return out;
}

// Windows exit codes are 32 bits. Node reports them unsigned, while cmd's %ERRORLEVEL% and
// PowerShell's $LASTEXITCODE show them signed: "exit -1" is -1 (not 4294967295), and a crash
// is -1073741819 (0xC0000005), the number the model will find explained.
const exitCodeOf = (code) => (IS_WIN && typeof code === "number" && code > 0x7fffffff ? code - 0x100000000 : code);

// ---------- macOS: how a run's failures are explained ----------

// What the model is told, after the output, when macOS is the likely reason for what it saw.
const MAC_PRIVACY_HINT = "macOS may be waiting for a permission prompt on the Mac itself, or access was refused " +
  "(Privacy & Security > Files and Folders, or Full Disk Access). Ask the user to look for the prompt, or to allow " +
  "Local LLM Chat there, then run the command again; do not look for another way around it.";
// "Operation not permitted" with no guarded folder in sight: it can as well be a system protection (SIP)
// or a file owned by root, which no setting changes, so this says so and does not forbid anything.
const MAC_REFUSED_HINT = "macOS may be waiting for a permission prompt on the Mac itself, or refused access: a privacy " +
  "setting (Privacy & Security > Files and Folders, or Full Disk Access) can be allowed there for Local LLM Chat, but a " +
  "system protection or a file owned by another user cannot be changed by any setting.";
const MAC_XCODE_HINT = "The Xcode command line tools are not installed: ask the user to run xcode-select --install " +
  "in Terminal (macOS may have opened an install window), and do not retry git, python3, make or clang until that is done.";
const MAC_NOT_FOUND_HINT = "command not found: it may not be on the PATH that an app started from Finder gives its " +
  "commands. Look in /opt/homebrew/bin and /usr/local/bin before taking it as not installed.";

const XCODE_MISSING = /xcode-select: (?:note|error): [^\n]*developer tools|xcrun: error: invalid active developer path/i;
// A path in the command that macOS guards with a permission prompt: Desktop, Documents, Downloads
// (also as ~ or $HOME), iCloud Drive, a drive.
const PRIVACY_MENTION = /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s]+)\/(?:Desktop|Documents|Downloads|Library\/Mobile Documents)(?![\w.-])|\/Volumes\//i;

// Whether p is in a folder macOS guards with a permission prompt (a name macOS compares without
// regard to case).
function inPrivacyFolder(p, home) {
  const lower = String(p).toLowerCase();
  if (lower === "/volumes" || lower.startsWith("/volumes/")) return true;
  return !!home && ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"].some((name) => {
    const dir = (home + "/" + name).toLowerCase();
    return lower === dir || lower.startsWith(dir + "/");
  });
}

// The notes to add to the result r of a command on macOS, as a list of texts (none elsewhere).
// job: { cwd, command }, for where it ran and what it mentioned.
function macosHints(r, platform, job) {
  if (platform !== "darwin") return [];
  const hints = [];
  let home = "";
  try { home = os.homedir(); } catch (e) { /* no home folder to compare with */ }
  const where = job && (inPrivacyFolder(job.cwd, home) || PRIVACY_MENTION.test(job.command));
  if (/Operation not permitted/.test(r.text)) hints.push(where || PRIVACY_MENTION.test(r.text) ? MAC_PRIVACY_HINT : MAC_REFUSED_HINT);
  else if (r.timedOut && where) hints.push(MAC_PRIVACY_HINT);
  if (XCODE_MISSING.test(r.text)) hints.push(MAC_XCODE_HINT);
  if (r.exitCode === 127) hints.push(MAC_NOT_FOUND_HINT);
  return hints;
}

// A start that failed on macOS, in words for the model, when the error code says more than
// "the shell could not be started": { text, summary }, or null for the other errors.
function macSpawnFailure(e, job) {
  switch (e && e.code) {
    case "ENAMETOOLONG":
      return { text: "Error: the folder " + job.cwd + " is too long for macOS to run a command in. Use a shorter path, or change to this folder inside the command.", summary: "Folder path too long" };
    case "EACCES":
    case "EPERM":
      return {
        text: "Error: macOS did not let the app start the shell " + job.shell.exe + " in " + job.cwd +
          " (permissions or privacy protection: see Privacy & Security > Files and Folders, or Full Disk Access).",
        summary: "macOS refused to start it",
      };
    case "E2BIG":
      return { text: "Error: the command and its environment are too large for the system to start.", summary: "Command too large" };
    case "EMFILE":
      return { text: "Error: the app has too many files open to start a command. Try again in a moment.", summary: "Too many open files" };
    case "ENOENT":
      // Node says the program is missing when it is the folder that went since it was looked at.
      return fs.existsSync(job.shell.exe)
        ? { text: "Error: the folder " + job.cwd + " is gone, so no command was started in it.", summary: "Folder not found" }
        : null;
    default:
      return null;
  }
}

const shellenvOf = (o) => o.shellenv || require("./shellenv");

// The environment of a run on macOS when the caller gave none: the app's own with the PATH (and
// a few variables) of the user's login shell. The first run waits for that, at most as long as the
// look takes (a few seconds), and it is the app's own environment when it cannot be had.
async function loginEnv(o) {
  try {
    const shellenv = shellenvOf(o);
    await shellenv.userPath();
    return shellenv.envFor(process.env);
  } catch (e) {
    return process.env;
  }
}

// Starts the run and returns the function that stops it. o.platform, o.shellenv: for the tests.
function startRun(job, o, resolve) {
  const platform = o.platform || process.platform;
  // On macOS a run with no environment of the caller's gets the login shell's PATH (loginEnv).
  const hydrate = platform === "darwin" && !o.env;
  const out = new ShellOutput(SHELL_LIMITS.keepChars);
  const writers = [];
  const timers = new Set();
  const t0 = Date.now();
  let child = null;
  let settled = false;
  let exit = null;          // { code, signal, at } once the shell has exited
  let spawnError = null;
  let folderError = null;   // the folder is missing, is a file or cannot be opened
  let looked = false;       // the folder answered that it is there, and the shell was started
  let stopReason = null;    // "timeout" or "user"
  let killing = false;      // taskkill still running
  let finishWhenKilled = false;

  const later = (ms, f) => {
    const t = setTimeout(() => { timers.delete(t); f(); }, ms);
    timers.add(t);
  };

  const result = () => {
    const body = out.render();
    if (folderError) return { ok: false, text: "Error: " + folderError.message, summary: folderError.summary };
    if (spawnError) {
      const mac = platform === "darwin" ? macSpawnFailure(spawnError, job) : null;
      if (mac) return { ok: false, text: mac.text, summary: mac.summary };
      return {
        ok: false,
        text: "Error: the shell " + job.shell.exe + " could not be started (" + (spawnError.message || spawnError.code || "error") + ").",
        summary: "The shell did not start",
      };
    }
    if (stopReason === "timeout" && !looked) {
      return {
        ok: false, timedOut: true,
        text: "Error: The folder " + job.cwd + " did not answer within " + plural(job.timeoutSec, "second") +
          " (the time limit), so nothing was run.",
        summary: "Folder did not answer",
      };
    }
    if (stopReason === "timeout") {
      return {
        ok: false, timedOut: true,
        text: "Stopped after " + plural(job.timeoutSec, "second") + " (the time limit). Output so far:\n" + body,
        summary: "Timed out after " + job.timeoutSec + " s",
      };
    }
    if (stopReason === "user") {
      return { ok: false, stopped: true, text: "Stopped by the user. Output so far:\n" + body, summary: "Stopped" };
    }
    const secs = (((exit ? exit.at : Date.now()) - t0) / 1000).toFixed(1);
    if (exit && typeof exit.code === "number") {
      return {
        ok: exit.code === 0, exitCode: exit.code,
        text: "Exit code " + exit.code + " after " + secs + " s\n\n" + body,
        summary: "Exit code " + exit.code + " (" + secs + " s)",
      };
    }
    const signal = (exit && exit.signal) || "unknown";
    return { ok: false, text: "Ended by signal " + signal + " after " + secs + " s\n\n" + body, summary: "Ended by " + signal + " (" + secs + " s)" };
  };

  // On macOS the notes of macosHints come after the output, outside the cut that keeps it short.
  const withHints = (r) => {
    const hints = macosHints(r, platform, job);
    return hints.length ? Object.assign({}, r, { text: r.text + hints.map((h) => "\n[" + h + "]").join("") }) : r;
  };

  const settle = () => {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const w of writers) w.end();
    // Destroying the pipes is what lets a run end while a background process still holds
    // them; it also stops reading, so nothing more is buffered for this run.
    if (child) {
      for (const p of [child.stdout, child.stderr]) if (p && !p.destroyed) p.destroy();
    }
    resolve(finalResult(withHints(result())));
  };

  // The run is over, unless taskkill is still at work: then it ends when taskkill does.
  const finish = () => {
    if (settled) return;
    if (killing) { finishWhenKilled = true; return; }
    settle();
  };

  const stop = (reason) => {
    if (settled || stopReason) return;
    if (exit) {
      // The shell has exited and its pipes are draining: the command did finish, so the run
      // ends now with its real result. Processes it left running in the background stay.
      if (reason === "user") finish();
      return;
    }
    stopReason = reason;
    if (!child || !child.pid) { settle(); return; }
    later(SHELL_LIMITS.killWaitMs, settle);
    // On macOS too the run waits for the kill: SIGTERM gives the group a grace period, and the
    // result must not come before what it started is really gone.
    killing = platform === "win32" || platform === "darwin";
    killTree(child, () => {
      killing = false;
      if (finishWhenKilled) settle();
    }, { platform });
  };

  // base: the environment to start from, when the caller gave none and macOS has made one.
  const launch = (base) => {
    try {
      // Inside the try, as launch can run in a promise callback, where a throw would be lost.
      const env = cleanEnv(base || o.env || process.env, platform);
      if (isPowerShell(job.shell) && typeof job.shell.args !== "function") env[COMMAND_VAR] = job.command;
      child = spawn(job.shell.exe, argsFor(job.shell, job.command), {
        cwd: job.cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !IS_WIN,
      });
    } catch (e) {
      // Some failures (an argument list too long, an invalid argument) are thrown at once.
      spawnError = e;
      settle();
      return;
    }

    child.on("error", (e) => {
      // Without a pid the shell never started. Other errors (a kill that failed) are left to
      // the time limit and the kill backstop.
      if (!child.pid && !exit) {
        spawnError = e;
        finish();
      }
    });
    for (const p of [child.stdout, child.stderr]) {
      const w = out.stream();
      writers.push(w);
      p.on("data", (buf) => { if (!settled) w.write(buf); });
      p.on("end", () => { if (!settled) w.end(); });
      p.on("error", () => { /* a broken pipe: what was read is kept */ });
    }
    child.on("exit", (code, signal) => {
      if (exit) return;
      exit = { code: exitCodeOf(code), signal, at: Date.now() };
      // Not found: the tool may have been installed since the login shell was asked for the PATH.
      if (hydrate && exit.code === 127) {
        try { shellenvOf(o).note127(); } catch (e) { /* the PATH stays as it is */ }
      }
      // 'close' follows once both pipes are closed, which a background process holding them
      // can put off indefinitely, so the run ends after a short drain at the latest.
      if (!settled) later(SHELL_LIMITS.drainMs, finish);
    });
    child.on("close", finish);
  };

  // The time limit counts from here, so it also bounds the look at the folder.
  later(job.timeoutSec * 1000, () => stop("timeout"));
  // The folder is looked at again, now that the run is approved: it may have gone since the
  // card was shown, checkCommand() takes one that was slow to answer as it is, and it never
  // looks at a network folder. Stop and the time limit end the wait.
  lookAtFolder(job.cwd).then(() => {
    if (settled) return;
    looked = true;
    if (!hydrate) { launch(); return; }
    // The time limit and Stop run meanwhile, and a run that has ended by then starts nothing.
    return loginEnv(o).then((env) => { if (!settled) launch(env); });
  }, (e) => {
    if (settled) return;
    folderError = e;
    settle();
  });

  return () => stop("user");
}

// Runs a command (see the top of this file). Returns { promise, cancel } at once: the promise
// resolves to { ok, text, summary } plus exitCode, stopped or timedOut, and never rejects;
// cancel() stops the run and may be called at any time, any number of times. The arguments
// are checked as checkCommand() does, and the folder is looked at once, within the time limit.
function runCommand(args, opts) {
  let stopRun = () => {};
  const promise = new Promise((resolve) => {
    const o = opts && typeof opts === "object" ? opts : {};
    let job;
    try {
      job = jobFor(args, o);
    } catch (e) {
      const message = String((e && e.message) || e);
      resolve(finalResult({ ok: false, text: "Error: " + message, summary: e instanceof ShellError ? e.summary : "Failed" }));
      return;
    }
    try {
      stopRun = startRun(job, o, resolve);
    } catch (e) {
      resolve(finalResult({ ok: false, text: "Error: " + String((e && e.message) || e), summary: "Failed" }));
    }
  });
  return { promise, cancel: () => stopRun() };
}

module.exports = {
  SHELL_TOOL_DEFS, SHELL_TOOL_NAMES, SHELL_LIMITS,
  runCommand, shellInfo, checkCommand,
  toolDescription, // the text the model gets for run_command, for a platform
  shellName, // the shell as the approval card and Settings name it
  shellSentence, // for the tests: the sentence about the shell, for any kind of shell
  ShellOutput, // for the tests: the output buffer on its own
  argsFor, cleanEnv, killTree, macosHints, macSpawnFailure, // for the tests: the parts a platform decides
};
