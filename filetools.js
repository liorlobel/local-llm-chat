"use strict";
// File tools the model can call: list folders, find files by name, search text and read
// text files, only inside the folders the user chose in Settings. Nothing here writes,
// deletes, runs or uploads anything.
//
// The tools run in a worker thread (filetools-worker.js, started by fileaccess-main.js),
// so a slow disk, a huge folder or a runaway regular expression can be stopped. This file
// is plain Node and is tested without Electron (test/filetools.test.js).
//
// Every path from the model goes through resolveInside() before the disk is touched:
//  1. Refused without any disk access: \\?\ and \\.\ device paths, alternate data streams
//     (a ':' after the drive), reserved names such as CON or NUL, names ending in a dot or
//     a space (Windows drops those, so the file opened would not be the name checked),
//     wildcards, and anything that is not textually inside one of the folders. A network
//     path is therefore never connected to unless a chosen folder is on that share.
//  2. The real path, with links, junctions and 8.3 short names resolved by the OS, must
//     still be inside one of the folders, and must not be a private file (keys, password
//     stores, .env files: see isPrivateName) or inside the app's own data folder. A chosen
//     folder that is or is inside a private folder (.ssh, .kube, ...) is not used at all.
// Walking folders (find_files, search_text) never follows links or junctions, and checks
// the real path of every folder it opens and every file it reads.

const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("url");

const IS_WIN = process.platform === "win32";

const LIMITS = {
  readChars: 16000,            // file text in one read_file reply
  readLines: 500,              // lines in one read_file reply
  lineChars: 2000,             // longer lines are cut
  wholeFileBytes: 8 << 20,     // read_file reads up to this size in one piece, larger files in chunks
  onlineReadBytes: 50 << 20,   // read_file does not download a larger online-only OneDrive file
  listEntries: 500,
  findResults: 200,
  searchMatches: 100,
  matchesPerFile: 20,
  searchFileBytes: 4 << 20,    // search_text skips larger files
  searchTotalBytes: 200 << 20, // and stops after reading this much in total
  walkEntries: 50000,          // directory entries one find or search looks at
  walkDepth: 30,
  softMs: 20000,               // find, search and long reads stop here and say so
  folderWaitMs: 2000,          // a chosen folder that has not answered by then is left out of the call
  lateRememberMs: 30000,       // ...and not waited for again for this long (the look at it is still under way)
  utf8ScanBytes: 256 << 20,    // read_file checks a larger file's encoding as a whole up to this size
  pathChars: 2048,
  argChars: 1000,              // patterns and search text
};

// The message of a ToolError is meant for the model (and is shown in the chat).
class ToolError extends Error {}

// ---------- tool definitions (OpenAI function format; Ollama takes the same) ----------

const str = (description) => ({ type: "string", description });
const fn = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const TOOL_DEFS = [
  fn("list_directory",
    "List the files and folders in a folder on the user's computer, with sizes and dates. " +
      "Without a path it lists the folders you are allowed to read.",
    { path: str("Folder to list: a full path, or a path relative to the first allowed folder.") },
    []),
  fn("find_files",
    "Find files and folders by name in a folder and all its subfolders. The pattern is a glob " +
      "such as \"*.csv\", \"report*.txt\" or \"src/**/*.py\"; a plain word finds every name that contains it.",
    {
      pattern: str("Glob pattern, or a word to look for in names."),
      path: str("Folder to search. Default: all allowed folders."),
    },
    ["pattern"]),
  fn("search_text",
    "Search inside text files for a word or phrase, in a folder and all its subfolders (like grep). " +
      "Returns the matching lines with file paths and line numbers. PDF, Word and other binary files are not searched; " +
      "use read_docx to look inside a .docx document.",
    {
      query: str("Text to look for."),
      path: str("Folder or file to search. Default: all allowed folders."),
      include: str("Only search files whose names match this glob, e.g. \"*.md\" or \"*.{py,txt}\"."),
      regex: { type: "boolean", description: "Treat query as a regular expression. Default: false." },
      case_sensitive: { type: "boolean", description: "Match upper and lower case exactly. Default: false." },
    },
    ["query"]),
  fn("read_file",
    "Read a text file. Returns numbered lines. A long file comes in parts: call again with start_line to continue.",
    {
      path: str("File to read: a full path, or a path relative to the first allowed folder."),
      start_line: { type: "integer", description: "First line to return. Default: 1." },
      end_line: { type: "integer", description: "Last line to return. Default: as many as fit." },
    },
    ["path"]),
  fn("read_docx",
    "Read the text of a .docx (Word) document: paragraphs, headings (as # lines) and tables (tab-separated rows), " +
      "plus footnotes and headers when there are any. Images and other objects are not included. " +
      "Returns numbered lines; a long document comes in parts: call again with start_line to continue.",
    {
      path: str("The .docx file to read: a full path, or a path relative to the first allowed folder."),
      start_line: { type: "integer", description: "First line to return. Default: 1." },
      end_line: { type: "integer", description: "Last line to return. Default: as many as fit." },
    },
    ["path"]),
];

// read_xlsx, read_pptx and read_pdf (officetools.js).
const officeTools = require("./officetools");
TOOL_DEFS.push(...officeTools.defs(fn, str));

const TOOL_NAMES = TOOL_DEFS.map((t) => t.function.name);

// Small models do not always use the parameter names they were given.
const ALIASES = {
  path: ["path", "file_path", "filepath", "file", "filename", "file_name", "directory", "dir",
    "folder", "folder_path", "dir_path", "directory_path"],
  pattern: ["pattern", "glob", "name", "file_pattern", "query"],
  query: ["query", "text", "search", "keyword", "pattern", "search_text", "q"],
  include: ["include", "glob", "file_pattern", "filter"],
  start_line: ["start_line", "start", "from_line", "startLine"],
  end_line: ["end_line", "end", "to_line", "endLine"],
};

function arg(args, key) {
  for (const k of ALIASES[key] || [key]) {
    const v = args[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function textArg(v, label) {
  if (v === undefined) throw new ToolError(label + " is required.");
  const s = String(v);
  if (!s.trim()) throw new ToolError(label + " is empty.");
  if (s.length > LIMITS.argChars) throw new ToolError(label + " is too long.");
  return s;
}

function intArg(v, label) {
  if (v === undefined) return undefined;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  if (!Number.isFinite(n)) throw new ToolError(label + " must be a whole number.");
  return Math.trunc(n);
}

const boolArg = (v) => v === true || v === "true" || v === 1 || v === "1";

// ---------- text that is safe to send ----------

// A string cut by UTF-16 units can end with half of an emoji (a lone surrogate), and
// llama-server's JSON parser rejects a request that contains one, so every later request
// of that chat would fail. These cut on code-point boundaries.
const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

// s cut to at most n units.
function cutAt(s, n) {
  if (s.length <= n) return s;
  return s.slice(0, n > 0 && isHighSurrogate(s.charCodeAt(n - 1)) ? n - 1 : n);
}

// An index moved back so that it does not fall between the two halves of a pair.
function safeStart(s, i) {
  return i > 0 && i < s.length && isLowSurrogate(s.charCodeAt(i)) && isHighSurrogate(s.charCodeAt(i - 1)) ? i - 1 : i;
}

// Any lone surrogate that is left (in a file name, say) replaced with U+FFFD.
const wellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);

// ---------- paths ----------

// How a platform's file system matches names, as text. Windows ignores case. macOS (APFS and
// HFS+ as they are set up by default) ignores case too, and reads a letter with its accent
// written as one character or as a base letter and a combining mark as the same name (Finder
// hands names over in the second form); Linux matches exactly. Lower-casing is a close fit to
// what the file system does, not a copy of it, and where it falls short the file ID check in
// insideRoot has the last word. This fold is for comparing a path with a chosen folder (isInside):
// matching more names than the file system does could let a path pass as inside a folder. The
// default APFS volume goes further than this (full case folding: the sharp s is ss, the long s is s,
// a ligature such as fl is fl), which is why the lists of private, code-bearing and skipped names
// are compared with denyFold below, which matches at least as much.
const ASCII_ONLY = /^[\x00-\x7f]*$/;
function foldCase(s, platform = process.platform) {
  const t = String(s);
  if (platform === "win32") return t.toLowerCase();
  if (platform === "darwin") return ASCII_ONLY.test(t) ? t.toLowerCase() : t.normalize("NFC").toLowerCase();
  return t;
}
// The platform is read when this is called, not when the file is loaded: a test can choose it,
// and a worker thread has its own.
const sameCase = (s) => foldCase(s, process.platform);

// The fold for a name that is compared with a deny list (a private name, a file that runs by
// itself, a folder that is skipped): lower case, and on macOS also NFC, upper then lower case,
// which turns the sharp s into ss, the long s into s and the ligatures into their letters, as the
// default APFS volume does. It matches at least what foldCase matches, so a list that uses it
// can only be stricter. Never for isInside or sameCase. Elsewhere it is plain lower case.
function denyFold(s, platform = process.platform) {
  const t = String(s);
  if (platform !== "darwin") return t.toLowerCase();
  return ASCII_ONLY.test(t) ? t.toLowerCase() : t.normalize("NFC").toUpperCase().toLowerCase();
}

// macOS shows the data volume of the system disk twice: /Users/me and /System/Volumes/Data/Users/me
// are one folder (a firmlink), so a path typed either way must meet the same rules. Applied on
// macOS only (dataVol), to the folders the tools compare and to the paths they are asked about.
const DATA_VOLUME = "/system/volumes/data";
function normalizeDataVolume(p) {
  const s = String(p);
  if (s.slice(0, DATA_VOLUME.length).toLowerCase() !== DATA_VOLUME) return s;
  const rest = s.slice(DATA_VOLUME.length);
  if (rest === "") return "/";
  return rest.charAt(0) === "/" ? rest : s;
}
const dataVol = (p) => (process.platform === "darwin" ? normalizeDataVolume(p) : p);
// The platform a call runs for: what prepareContext was told (tests), else the real one.
const platOf = (ctx) => (ctx && ctx.platform) || process.platform;

// True when child is parent or inside it, comparing the text the way Windows matches names
// (ignoring case). Both must be absolute and normalised. Right for a path the model typed,
// and for the folders the tools never open, where matching too much is the safe side.
function isInside(child, parent) {
  const c = sameCase(dataVol(child));
  const p = sameCase(dataVol(parent));
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

// The same for two real paths (from realpath, which gives each name as it is stored on the
// disk): the drive or share ignoring case, every name after it exactly. Ignoring case there
// would let a folder "Data" pass as inside a chosen "data" next to it (NTFS can hold both in
// a case-sensitive folder), or "worK" (ending in a Kelvin sign) as inside "work".
function isInsideReal(child, parent) {
  child = dataVol(child);
  parent = dataVol(parent);
  const cr = path.parse(child).root;
  const pr = path.parse(parent).root;
  if (sameCase(cr) !== sameCase(pr)) return false;
  const c = child.slice(cr.length);
  const p = parent.slice(pr.length);
  if (!p) return true;
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

// The names after the drive or share: "C:\a\b" -> ["a", "b"].
const namesOf = (p) => p.slice(path.parse(p).root.length).split(path.sep).filter(Boolean);

// Whether a real path is inside a chosen folder (an entry of ctx.roots). When only the case
// differs (a network share may give back the case that was typed), the file ID decides: the
// folder at the chosen folder's depth must be the chosen folder itself.
async function insideRoot(real, root) {
  if (isInsideReal(real, root.real)) return true;
  if (!isInside(real, root.real)) return false;
  try {
    if (!root.id) {
      const s = await fsp.stat(root.real, { bigint: true });
      root.id = { dev: s.dev, ino: s.ino };
    }
    const anc = path.parse(real).root + namesOf(real).slice(0, namesOf(root.real).length).join(path.sep);
    const a = await fsp.stat(anc, { bigint: true });
    return root.id.ino !== 0n && a.ino === root.id.ino && a.dev === root.id.dev;
  } catch (e) {
    return false;
  }
}

// The chosen folder a real path is in, or null.
async function rootOf(real, ctx) {
  for (const r of ctx.roots) if (isInsideReal(real, r.real)) return r;
  for (const r of ctx.roots) if (await insideRoot(real, r)) return r;
  return null;
}

const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i;

// Shape checks that need no disk access (see the top of this file).
function checkShape(abs, platform = process.platform) {
  if (platform === "darwin") return checkShapeMac(abs);
  if (platform !== "win32") return;
  if (/^\\\\[?.](\\|$)/.test(abs)) throw new ToolError("Device paths (\\\\?\\ and \\\\.\\) are not allowed.");
  if (abs.indexOf(":", 2) !== -1) {
    throw new ToolError("A ':' after the drive letter is not allowed (alternate data streams).");
  }
  const parts = abs.split("\\");
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (/[*?]/.test(part)) throw new ToolError("Wildcards are not allowed here; use find_files to match names.");
    if (/[<>"|\x00-\x1f]/.test(part)) throw new ToolError("The path has characters Windows does not allow in names.");
    if (/[. ]$/.test(part)) {
      throw new ToolError("Windows ignores dots and spaces at the end of a name, so '" + part + "' is not allowed.");
    }
    // Only a bare device name. Node opens paths in the \\?\ form, where con.txt or aux.py is an
    // ordinary file (and Windows 11 programs create such files), so those stay readable.
    if (DEVICE_NAME.test(part)) throw new ToolError("'" + part + "' is a reserved device name on Windows.");
  }
}

// macOS names are free of device and stream tricks, but a few paths have a meaning of their
// own: name/..namedfork/rsrc is the resource fork of a file, reached through an ordinary path
// (Finder and old programs keep data there), and a path over the system's limits fails with an
// error that says little. Text only (no host path functions), so any host can run it.
const MAC_PATH_MAX = 1024;
const MAC_NAME_MAX = 255;
function checkShapeMac(abs) {
  const s = String(abs);
  if (s.indexOf("\0") !== -1) throw new ToolError("The path contains a NUL character.");
  if (Buffer.byteLength(s) > MAC_PATH_MAX) {
    throw new ToolError("That path is too long: macOS allows " + MAC_PATH_MAX + " bytes in a whole path and " + MAC_NAME_MAX + " in one name.");
  }
  const parts = s.split("/");
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (part === "." || part === "..") throw new ToolError("A '.' or '..' inside a path is not allowed here.");
    if (part.toLowerCase() === "..namedfork") throw new ToolError("These pseudo paths (..namedfork) are not allowed.");
    if (Buffer.byteLength(part) > MAC_NAME_MAX) {
      throw new ToolError("That path is too long: macOS allows " + MAC_PATH_MAX + " bytes in a whole path and " + MAC_NAME_MAX + " in one name.");
    }
  }
}

// Private files and folders: never listed, searched or read, even inside a chosen folder.
// This is a safety net for the usual places; the folders the user picks are the real limit.
// The dot-named folders are private wherever they are. Windows and Linux also keep some of
// them without the dot, straight in AppData\Roaming, AppData\Local, AppData\LocalLow or .config
// (%APPDATA%\gcloud, \gnupg, \terraform.d, ~/.config/gcloud): those names are private only
// there (credentialParent), because elsewhere they are ordinary words: a project folder called
// gnupg, or a terraform.d in a Terraform project, is read like any other.
const PRIVATE_DIRS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".claude",
  ".password-store", ".terraform.d"]);
const PRIVATE_PLAIN_DIRS = new Set(["gcloud", "gnupg", "terraform.d"]);
const PRIVATE_FILES = new Set([".env", ".npmrc", ".pypirc", ".netrc", "_netrc", ".git-credentials",
  ".pgpass", ".vault-token", "credentials", "credentials.json", "secrets.json", "wallet.dat",
  "login data", "login data for account", "cookies", "web data", "key3.db", "key4.db", "logins.json",
  "credentials.tfrc.json", "terraform.rc", ".terraformrc"]);
const PRIVATE_PATTERNS = [
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/,       // SSH private keys (public .pub keys are fine)
  /\.(pem|key|pfx|p12|kdbx|kdb|keystore|jks|ppk)$/,  // keys, certificates with keys, password databases
  /^\.env\.(?!(example|sample|template|dist)$)/,     // .env.local, .env.production, ...
];
const PRIVATE_MSG = "That is a private file or folder (keys, passwords or credentials), which these tools do not open.";

// Whether the folder with these names (lower case, from the drive down) is one that keeps
// credentials in plain-named folders: .config, or AppData\Roaming, \Local or \LocalLow.
function credentialParent(names) {
  const last = names[names.length - 1];
  return last === ".config" || (names.length > 1 && names[names.length - 2] === "appdata" && /^(roaming|local|locallow)$/.test(last || ""));
}

// isDir: true for a folder, false for a file, undefined when it could be either. above: the
// path of the folder that holds the name, when it is known; the plain-named credential folders
// (gcloud, gnupg, terraform.d) are private only straight inside .config or AppData\Roaming, \Local,
// \LocalLow, so without it they are ordinary names.
// What is private on macOS (applied when the platform is "darwin", and only then, so that the
// answers on Windows and Linux stay what they were). Library holds other programs' data: the
// folders named below are private straight inside a folder called Library (or Application
// Support, and so on), like credentialParent does for the plain-named folders above; the files
// are private wherever they are. Names are compared the way macOS does (foldCase).
const MAC_PRIVATE_FILES = new Set(["cookies.binarycookies", ".zsh_history", ".bash_history", ".python_history",
  ".node_repl_history", ".lesshst", ".viminfo", ".psql_history", ".mysql_history", ".zhistory", ".sh_history",
  ".sqlite_history", ".irb_history", ".rediscli_history"]);
const MAC_KEYCHAIN = /\.keychain(-db)?(-shm|-wal)?$/;
const MAC_LIBRARY_PRIVATE = new Set(["keychains", "cookies", "mail", "messages", "safari", "group containers",
  "containers", "accounts", "calendars", "reminders"]);
const MAC_SUPPORT_PRIVATE = new Set(["mobilesync", "bravesoftware", "microsoft edge", "1password", "bitwarden", "signal",
  "slack", "discord", "lastpass", "dashlane", "keepassxc", "chromium", "vivaldi", "arc", "com.operasoftware.opera",
  "telegram", "telegram desktop", "addressbook", "com.apple.tcc"]);
const MAC_GOOGLE_PRIVATE = new Set(["chrome", "chrome beta", "chrome dev", "chrome canary"]);

// above: the path of the folder that holds the name, split on "/" (macOS paths).
function macPrivate(name, isDir, above, platform = process.platform) {
  if (platform !== "darwin") return false;
  const n = denyFold(name, "darwin");
  if (isDir !== true && (MAC_PRIVATE_FILES.has(n) || MAC_KEYCHAIN.test(n))) return true;
  if (isDir === false || !above) return false;
  const up = String(above).split("/").filter(Boolean).map((x) => denyFold(x, "darwin"));
  const last = up[up.length - 1];
  const prev = up[up.length - 2];
  if (last === "library") return MAC_LIBRARY_PRIVATE.has(n);
  if (last === "application support" && prev === "library") return MAC_SUPPORT_PRIVATE.has(n);
  if (last === "google" && prev === "application support") return MAC_GOOGLE_PRIVATE.has(n);
  if (last === "firefox" && prev === "application support") return n === "profiles";
  if (last === "group containers") return n.startsWith("group.com.apple.");
  return false;
}

// The private name that makes a chosen folder one these tools do not serve, on macOS: the same
// walk as privateRootName, with the names above.
function macPrivateRootName(real) {
  const all = String(real).split("/").filter(Boolean);
  for (let i = 0; i < all.length; i++) {
    if (macPrivate(all[i], true, "/" + all.slice(0, i).join("/"), "darwin")) return all[i];
  }
  return null;
}

function isPrivateName(name, isDir, above, platform = process.platform) {
  const n = denyFold(name, platform);
  if (isDir !== false && PRIVATE_DIRS.has(n)) return true;
  if (isDir !== false && above && PRIVATE_PLAIN_DIRS.has(n) && credentialParent(namesOf(String(above)).map((x) => denyFold(x, platform)))) return true;
  if (isDir !== true && (PRIVATE_FILES.has(n) || PRIVATE_PATTERNS.some((re) => re.test(n)))) return true;
  if (platform === "darwin" && macPrivate(name, isDir, above, platform)) return true;
  return false;
}

// Files that make something run later, which a write tool should treat apart from text:
// codeBearing(path) is null for an ordinary file, else { kind, reason }.
//  - "autorun": configuration that runs by itself and is not part of what a review sees: a
//    Git hook (also in the folders hooks are kept in: .husky, .githooks) or Git's own config
//    (core.fsmonitor, aliases and sshCommand run commands), a .git file that points git at
//    another folder, the user's .gitconfig, VS Code's tasks.json, settings.json and launch.json
//    and a dev container's devcontainer.json (workspace settings can name programs to run),
//    shell and PowerShell profiles, autorun.inf and anything in a Startup folder;
//  - "script": a file that runs when it is opened or called by name (.bat, .cmd, .ps1, .vbs,
//    .hta, .reg, .sh, ...). Source files of programming languages (.js, .py, package.json) are
//    deliberately not here: writing code is what a write grant is for.
// Policy is the caller's (writetools.js, fileaccess.js); this only says what a name is.
// SCRIPT_EXTS (exported) is the list of extensions; the page keeps a copy (fileaccess.js).
const SCRIPT_EXTS = ["bat", "cmd", "com", "ps1", "psm1", "psd1", "ps1xml", "vbs", "vbe", "jse", "wsf", "wsh", "hta",
  "reg", "scr", "pif", "lnk", "url", "msc", "cpl", "sh", "bash", "zsh", "fish", "csh", "command", "desktop"];
const SCRIPT_EXT_SET = new Set(SCRIPT_EXTS);
const SHELL_PROFILES = new Set([".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".bash_aliases", ".profile", ".zshrc", ".zprofile",
  ".zshenv", ".zlogin", ".cshrc", ".tcshrc", ".kshrc", "profile.ps1", "autorun.inf", ".gitconfig"]);
const gitHook = () => ({ kind: "autorun", reason: "a Git hook, which runs whenever git does" });
const gitConfig = () => ({ kind: "autorun", reason: "Git's own configuration, which can run commands whenever git does" });

function commonCodeBearing(p, platform = process.platform) {
  const parts = denyFold(String(p).replace(/\\/g, "/"), platform).split("/").filter(Boolean);
  const base = parts[parts.length - 1] || "";
  const dirs = parts.slice(0, -1);
  // A file called .git is a link that points git at another folder (a worktree, a submodule,
  // --separate-git-dir): the hooks and configuration there run whenever git does in this one.
  if (base === ".git") return { kind: "autorun", reason: "a Git link file, which points git at another folder whose hooks and configuration run whenever git does" };
  // The folders a repository's hooks are kept in outside .git (core.hooksPath, Husky).
  if (dirs.includes(".husky") || dirs.includes(".githooks")) return gitHook();
  // Git's own folder: .git, or a bare repository (name.git). Below the first one are the hooks
  // and the configuration of the repository itself and, in .git/modules/<name> (the name may
  // hold slashes) and .git/worktrees/<name>, those of its submodules and worktrees.
  const git = dirs.findIndex((d) => d.endsWith(".git"));
  if (git >= 0) {
    const below = dirs.slice(git + 1);
    if (below.includes("hooks")) return gitHook();
    // refs, objects and logs hold names the user chose (a branch called config)
    if ((base === "config" || base === "config.worktree") && !below.some((d) => d === "refs" || d === "objects" || d === "logs")) return gitConfig();
  }
  // The user's Git configuration and hooks in the XDG place (~/.config/git), besides ~/.gitconfig.
  const xdg = dirs.lastIndexOf("git");
  if (xdg > 0 && dirs[xdg - 1] === ".config") {
    if (xdg === dirs.length - 1 && base === "config") return { kind: "autorun", reason: "the Git configuration of the user, which can run commands whenever git does" };
    if (dirs.slice(xdg + 1).includes("hooks")) return gitHook();
  }
  if (base === ".gitconfig") return { kind: "autorun", reason: "the Git configuration of the user, which can run commands whenever git does" };
  const folder = dirs[dirs.length - 1];
  if (folder === ".vscode" && base === "tasks.json") return { kind: "autorun", reason: "a VS Code task file, which can run commands when the folder is opened" };
  // The workspace's settings and launch configurations name programs VS Code runs (a terminal
  // shell, a linter, a debugger), and a dev container's file has commands it runs on creation.
  if (folder === ".vscode" && (base === "settings.json" || base === "launch.json")) {
    return { kind: "autorun", reason: "a VS Code workspace file, whose settings can name programs that run when the folder is opened or debugged" };
  }
  // (.devcontainer/devcontainer.json, .devcontainer/<name>/devcontainer.json, .devcontainer.json)
  if ((base === "devcontainer.json" && (folder === ".devcontainer" || dirs[dirs.length - 2] === ".devcontainer")) || base === ".devcontainer.json") {
    return { kind: "autorun", reason: "a dev container file, which can run commands when the folder is opened in a container" };
  }
  if (SHELL_PROFILES.has(base) || /_profile\.ps1$/.test(base) || (dirs[dirs.length - 1] === "fish" && base === "config.fish")) {
    return { kind: "autorun", reason: "a shell or PowerShell profile, which runs every time a shell starts" };
  }
  const startup = dirs.lastIndexOf("startup");
  if (startup > 0 && dirs[startup - 1] === "programs") return { kind: "autorun", reason: "a file in a Startup folder, which runs when the user signs in" };
  // Windows drops the dots and spaces at the end of a name and reads run.bat:x or run.bat::$DATA as
  // run.bat, so the name is looked at as it is and without those (cut with a loop: a regular
  // expression over a long run of spaces is slow). The page does the same (fileaccess.js).
  const bare = base.split(":")[0];
  let end = bare.length;
  while (end > 0 && (bare[end - 1] === "." || bare[end - 1] === " ")) end--;
  for (const name of [base, bare.slice(0, end)]) {
    const dot = name.lastIndexOf(".");
    if (dot > 0 && SCRIPT_EXT_SET.has(name.slice(dot + 1))) return { kind: "script", reason: "a script, which runs when it is opened or called by name" };
  }
  return null;
}

// What runs by itself or by name on macOS (see codeBearing): launch agents and daemons, startup
// items, the Scripts and Services folders of Library, an app's own Scripts folder, the program
// inside an app, Automator workflows and AppleScript, Terminal settings files, the system's
// shell, cron and sudo files. The extensions are SCRIPT_EXTS_MAC; the page keeps a copy
// (fileaccess.js). Only asked when the platform is "darwin".
const SCRIPT_EXTS_MAC = ["scpt", "scptd", "applescript", "tool", "workflow", "webloc", "inetloc", "fileloc"];
const SCRIPT_EXT_MAC_SET = new Set(SCRIPT_EXTS_MAC);
const MAC_ETC_FILES = new Set(["zshrc", "zprofile", "zshenv", "zlogin", "zlogout", "bashrc", "profile", "sudoers", "crontab"]);
const MAC_ETC_DIRS = new Set(["paths.d", "sudoers.d", "periodic"]);
function macCodeBearing(p) {
  const parts = denyFold(String(p).replace(/\\/g, "/"), "darwin").split("/").filter(Boolean);
  const base = parts[parts.length - 1] || "";
  const dirs = parts.slice(0, -1);
  const auto = (reason) => ({ kind: "autorun", reason });
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext === "plist" && (dirs.includes("launchagents") || dirs.includes("launchdaemons"))) {
    return auto("a launch agent or daemon, which macOS starts by itself");
  }
  // Every Library or Application Support in the path counts, not only the last: a folder of that name
  // inside Scripts (Library/Scripts/Library/x) is inside Scripts all the same.
  const below = (folder, names, depth) => dirs.some((d, i) => d === folder && names.includes(dirs[i + depth]));
  if (below("library", ["startupitems"], 1)) return auto("a startup item, which runs when the Mac starts");
  if (below("library", ["scripts", "services"], 1)) {
    return auto("a script or service that macOS runs from a menu or by name");
  }
  if (below("application support", ["scripts"], 2)) return auto("a script that a program runs from its own Scripts folder");
  const app = dirs.findIndex((d, i) => d.endsWith(".app") && dirs[i + 1] === "contents" && dirs[i + 2] === "macos");
  if (app >= 0) return auto("a program inside an app, which runs when the app starts");
  // The settings of an app (LSEnvironment can name libraries to load) and the workflow of an
  // Automator application are read when it starts, like the program in Contents/MacOS.
  const last = dirs.length - 1;
  if (last >= 1 && dirs[last] === "contents" && dirs[last - 1].endsWith(".app") && (base === "info.plist" || base === "document.wflow")) {
    return auto("a file of an app that says what runs when the app starts (its settings or its Automator workflow)");
  }
  if (dirs.some((d) => d.endsWith(".workflow") || d.endsWith(".scptd"))) {
    return auto("part of an Automator workflow or compiled script, which runs when it is opened");
  }
  const etc = dirs[0] === "etc" ? 1 : dirs[0] === "private" && dirs[1] === "etc" ? 2 : -1;
  if (etc >= 0 && dirs.length === etc && MAC_ETC_FILES.has(base)) return auto("a system shell, cron or sudo file, which runs or grants rights by itself");
  if (etc >= 0 && dirs.length > etc && MAC_ETC_DIRS.has(dirs[etc])) return auto("a system file that changes the path, the sudo rights or the periodic jobs");
  const n = dirs.length;
  if (n >= 2 && ((dirs[n - 2] === "at" && dirs[n - 1] === "tabs") || (dirs[n - 2] === "cron" && dirs[n - 1] === "tabs"))) {
    return auto("a crontab, which runs commands on a schedule");
  }
  if (base === ".zlogout") return auto("a shell or PowerShell profile, which runs every time a shell starts");
  if (SCRIPT_EXT_MAC_SET.has(ext) || ext === "terminal") return { kind: "script", reason: "a script, which runs when it is opened or called by name" };
  return null;
}

// codeBearing(p, platform): what any platform knows from the name (above), and on macOS what runs
// there too; of two answers the one that runs by itself counts.
function codeBearing(p, platform = process.platform) {
  const found = commonCodeBearing(p, platform);
  if (platform !== "darwin" || (found && found.kind === "autorun")) return found;
  // a script in a folder that runs by itself counts as what the folder does (the worse of the two)
  return macCodeBearing(p) || found;
}

// What codeBearing cannot know from a name: a Git folder with another name. A "gitdir:" link
// file (a worktree, a submodule, --separate-git-dir) or a copied repository gives one, and its
// hooks and configuration run whenever git does in the folder that points at it. A folder is
// one when it holds HEAD and objects/. Asked only of a path that is below a hooks folder or is
// a file called config or config.worktree, for the few folders above it, one stat each. Each
// of paths is judged (the name as typed, and where it really is); the first inside such a
// folder gives the answer, else null.
const GIT_DIR_CLIMB = 12;
async function gitDirCode(...paths) {
  for (const p of paths) {
    const abs = path.resolve(String(p));
    const hook = namesOf(path.dirname(abs)).some((n) => n.toLowerCase() === "hooks");
    const conf = /^config(\.worktree)?$/i.test(path.basename(abs));
    if (!hook && !conf) continue;
    const below = []; // the names between the folder looked at and the file
    for (let dir = path.dirname(abs), up = 0; up < GIT_DIR_CLIMB; up++) {
      const isGit = await Promise.all([fsp.stat(path.join(dir, "HEAD")), fsp.stat(path.join(dir, "objects"))])
        .then(([head, objects]) => head.isFile() && objects.isDirectory(), () => false);
      if (isGit) {
        if (hook && below.includes("hooks")) return gitHook();
        if (conf && !below.some((d) => d === "refs" || d === "objects" || d === "logs")) return gitConfig();
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      below.unshift(path.basename(dir).toLowerCase());
      dir = parent;
    }
  }
  return null;
}

// The private name that makes a chosen folder one these tools do not serve, or null. The names
// below a chosen folder are refused one by one (resolveInside, walk), but a folder chosen
// from inside a private one has the private name above it, where nothing looks: .kube chosen
// as a folder would be read freely. So a chosen folder is not used when a dot-named private
// folder (.ssh, .aws, ...) is anywhere on its path, or when it is itself a plain-named one
// (gcloud, gnupg, terraform.d). Those plain names are also private as an ancestor where they
// are what Windows and Linux keep the credentials in, straight below AppData\Roaming,
// AppData\Local, AppData\LocalLow or .config (AppData\Roaming\gcloud\legacy_credentials);
// elsewhere they are ordinary words, such as a project called gnupg in C:\src\gnupg\doc. Below
// a chosen folder the plain names are private in the same places only (isPrivateName's above).
function privateRootName(real, platform = process.platform) {
  const all = namesOf(real);
  const names = all.map((n) => denyFold(n, platform));
  for (let i = 0; i < names.length; i++) {
    if (PRIVATE_DIRS.has(names[i])) return all[i];
    if (PRIVATE_PLAIN_DIRS.has(names[i]) && (i === names.length - 1 || credentialParent(names.slice(0, i)))) return all[i];
  }
  return platform === "darwin" ? macPrivateRootName(real) : null;
}

// Folders that find_files and search_text do not walk into (they can still be listed and read).
const SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", ".tox",
  ".mypy_cache", ".pytest_cache", ".ruff_cache", ".cache", ".gradle", ".idea", ".vs", ".next",
  "$recycle.bin", "system volume information", "appdata", ".npm", ".nuget", ".cargo", ".rustup"]);

// Folders find_files and search_text do not walk into on macOS, besides SKIP_DIRS: the trash, the
// indexes and logs the system keeps in every volume, and the leftovers of an unzip (__MACOSX), and
// Library's caches. Photo libraries are packages of thousands of files. Applied on macOS only.
const MAC_SKIP_DIRS = new Set([".trash", ".trashes", ".spotlight-v100", ".fseventsd", ".documentrevisions-v100",
  ".temporaryitems", ".pkinstallsandboxmanager", "__macosx"]);
// parentName: the name of the folder that holds this one (Caches is skipped only inside Library).
function isSkipDir(name, platform = process.platform, parentName) {
  if (SKIP_DIRS.has(denyFold(name, platform))) return true;
  if (platform !== "darwin") return false;
  const n = denyFold(name, "darwin");
  if (MAC_SKIP_DIRS.has(n) || n.endsWith(".photoslibrary")) return true;
  return n === "caches" && !!parentName && denyFold(parentName, "darwin") === "library";
}

// The files macOS scatters through every folder: AppleDouble sidecars (._name, made on FAT, exFAT
// and network shares and in zip files), Finder's .DS_Store and .localized, the Time Machine
// marker, and the custom-icon file "Icon" with a carriage return at the end of its name. They
// are left out of lists, finds and searches on macOS (read_file still reads one named outright).
const MAC_LITTER = new Set([".ds_store", ".localized", ".com.apple.timemachine.donotpresent", "icon\r"]);
function isLitter(name, platform = process.platform) {
  if (platform !== "darwin") return false;
  const n = denyFold(name, "darwin");
  return MAC_LITTER.has(n) || n.startsWith("._");
}
// A name as it is shown: macOS allows a carriage return or a tab in one, which would break the line.
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);
const printable = (name, platform = process.platform) => (platform === "darwin" ? String(name).replace(/[\x00-\x1f\x7f]/g, REPLACEMENT_CHAR) : name);

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2));
  if (IS_WIN && /^%userprofile%/i.test(p)) return os.homedir() + p.slice("%userprofile%".length);
  return p;
}

function cleanPath(input) {
  let p = input === undefined || input === null ? "" : String(input).trim();
  if (p.length >= 2 && /^(["']).*\1$/.test(p)) p = p.slice(1, -1).trim();
  if (p.length > LIMITS.pathChars) throw new ToolError("The path is too long.");
  if (p.indexOf("\0") !== -1) throw new ToolError("The path contains a NUL character.");
  if (/^file:/i.test(p)) {
    try { p = fileURLToPath(p); } catch (e) { throw new ToolError("That file: URL is not a local path."); }
  }
  return expandHome(p);
}

const absStrings = (list) => (Array.isArray(list) ? list : []).filter((p) => typeof p === "string" && path.isAbsolute(p));

// The outcome of a promise within ms: { value }, { error } or { late: true }.
function within(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ late: true }), ms);
    promise.then((value) => { clearTimeout(timer); resolve({ value }); }, (error) => { clearTimeout(timer); resolve({ error }); });
  });
}

// A look at a folder (realpath, stat) cannot be cancelled: one that stalls (an offline drive or
// share) keeps a thread of the process's pool (four by default, shared by the file system, DNS,
// zlib and crypto) until the system gives up. A new look at the same folder for each call would
// take another thread each time and, after a few calls, all of them. So the look at a path is
// made once and shared by every call that asks while it is under way, and a look that was late
// is not waited for again for lateRememberMs: the call passes the folder over at once and says
// so as before. Kept per thread, which is the whole process for a caller that stays (the tests,
// the main process); a tool's worker thread lives for one call, so the app's main process
// also tells it which chosen folders to pass over (opts.lateFolders, fileaccess-main.js).
const looks = new Map(); // "kind|path" -> { promise, lateAt }
const lookKey = (p) => sameCase(path.resolve(p));

function look(kind, p, make, wait, rememberMs) {
  const key = kind + "|" + lookKey(p);
  let entry = looks.get(key);
  if (!entry) {
    entry = { promise: make(), lateAt: 0 };
    looks.set(key, entry);
    const forget = () => { if (looks.get(key) === entry) looks.delete(key); };
    entry.promise.then(forget, forget);
  }
  const e = entry;
  if (e.lateAt && Date.now() - e.lateAt < rememberMs) return Promise.resolve({ late: true });
  return within(e.promise, wait).then((r) => {
    if (r.late) e.lateAt = Date.now();
    return r;
  });
}

// A name as the user types it and as macOS keeps it (see foldCase): the two forms of an accented
// letter are one letter. Other platforms keep the text as it is.
const nfcFor = (platform) => (platform === "darwin" ? (s) => s.normalize("NFC") : (s) => s);

async function realPaths(list, wait, rememberMs, platform) {
  const dirs = absStrings(list);
  const nv = platform === "darwin" ? normalizeDataVolume : (x) => x;
  const found = await Promise.all(dirs.map((d) => look("real", d, () => fsp.realpath(d), wait, rememberMs)));
  const out = [];
  dirs.forEach((d, i) => {
    out.push(nv(path.resolve(d)));
    if (found[i].value) out.push(nv(found[i].value));
  });
  return out;
}

// The folders as given, with their real paths. Folders that are gone are left out, and so
// is a folder that turns out to be inside the app's own data (a hand-edited settings file,
// or a folder later replaced by a junction): those are refused when they are added, but
// nothing else would stop list, find and search from opening the files directly in it.
// opts.allowDirs: folders inside the app's own data that the read tools may open anyway -
// the attachments folder, where files the user attached are copied (fileaccess-main.js).
// Only exact matches are allowed: a folder inside one of these is not, so nothing else in
// the app's data becomes reachable.
//
// The folders are looked at all at once, and one that has not answered within
// opts.folderWaitMs (an offline drive or network share can take half a minute) is left out of
// this call instead of holding up every call. Folders left out for a reason the model and the
// user can use (no answer in time, unreadable, a private folder) are listed in ctx.skipped as
// { path, why }, and the tools say so (skippedNote). A look at a folder cannot be cancelled, so
// a stalled one keeps a thread of the pool until the system gives up: see look, which shares
// one look among the calls and remembers (opts.lateRememberMs, 30 s) that it was late.
// opts.lateFolders: chosen folders the caller already knows do not answer; they are passed
// over without a look.
async function prepareContext(opts) {
  const o = opts || {};
  const wait = o.folderWaitMs > 0 ? o.folderWaitMs : LIMITS.folderWaitMs;
  const remember = o.lateRememberMs >= 0 ? o.lateRememberMs : LIMITS.lateRememberMs;
  const platform = typeof o.platform === "string" && o.platform ? o.platform : process.platform;
  const [denyDirs, allowDirs] = await Promise.all([realPaths(o.denyDirs, wait, remember, platform), realPaths(o.allowDirs, wait, remember, platform)]);
  const given = absStrings(o.roots);
  const known = new Set(absStrings(o.lateFolders).map(lookKey));
  const found = await Promise.all(given.map((p) => (known.has(lookKey(p)) ? Promise.resolve({ late: true }) : look("root", p, async () => {
    const real = await fsp.realpath(p);
    return (await fsp.stat(real)).isDirectory() ? real : null;
  }, wait, remember))));
  const roots = [];
  const skipped = [];
  given.forEach((p, i) => {
    const f = found[i];
    if (f.late) {
      skipped.push({
        path: p,
        why: "did not answer within " + wait / 1000 + " seconds; an offline drive or network share, perhaps" +
          (platform === "darwin" ? "; or macOS may be showing a permission prompt on the Mac itself" : ""),
      });
      return;
    }
    if (f.error) {
      // A folder that is gone is not news (the Settings list shows it); one that is there but cannot be opened is.
      if (f.error.code !== "ENOENT" && f.error.code !== "ENOTDIR") skipped.push({ path: p, why: "cannot be opened (" + codeOf(f.error) + ")" + denied(f.error, platform) });
      return;
    }
    const real = platform === "darwin" && f.value ? normalizeDataVolume(f.value) : f.value;
    if (!real || denyDirs.some((d) => isInside(real, d))) return;
    const priv = privateRootName(real, platform);
    if (priv) {
      skipped.push({ path: p, why: "is or is inside a private folder (" + priv + ": keys, passwords or credentials), so it is not used" });
      return;
    }
    if (!roots.some((r) => r.real === real)) roots.push({ path: path.resolve(p), real });
  });
  // A chosen folder inside another one, below a private folder of it, is only reached by the
  // outer folder through that private name, which the outer folder refuses: so it is not used
  // either, and the answer does not depend on which of the two comes first.
  const kept = roots.filter((r) => {
    const outer = roots.find((x) => x !== r && isInsideReal(r.real, x.real) &&
      path.relative(x.real, r.real).split(path.sep).some((n, i, all) => isPrivateName(n, true, path.join(x.real, ...all.slice(0, i)), platform)));
    if (outer) skipped.push({ path: r.path, why: "is inside a private folder of " + outer.path + ", so it is not used" });
    return !outer;
  });
  return { roots: kept, skipped, denyDirs, allowDirs, platform, deadline: Date.now() + (o.softMs > 0 ? o.softMs : LIMITS.softMs) };
}

// What was left out of a call, for the end of a reply ("" when nothing was).
function skippedNote(ctx) {
  if (!ctx || !ctx.skipped || !ctx.skipped.length) return "";
  return "Chosen folders not used in this call: " + ctx.skipped.map((s) => s.path + " (" + s.why + ")").join("; ") + ".";
}

const rootList = (ctx) => ctx.roots.map((r) => r.path).join("; ");

// The allowed folder (ctx.allowDirs) that holds p, or null. Exact only: p may be the folder
// itself or a file in it, never a folder inside one of them.
function allowedBase(p, ctx) {
  for (const d of ctx.allowDirs || []) {
    if (p === d || isInside(p, d)) return d;
  }
  return null;
}

const OUTSIDE_MSG = "That path leads outside the allowed folders (through a link or junction), so it is not opened.";
const APP_DATA_MSG = "That is the chat app's own data folder, which these tools do not open.";

// The chosen folder whose text (its real path, or the path as chosen) holds p, and that text.
function textBase(p, ctx) {
  for (const r of ctx.roots) {
    if (isInside(p, r.real)) return { root: r, text: r.real };
    if (isInside(p, r.path)) return { root: r, text: r.path };
  }
  return null;
}

const LINK_HOPS = 32;

// Follows abs one name at a time from the chosen folder it is in, without letting the OS
// follow a link or junction that has not been checked: lstat does not follow the last name,
// and readlink reads only the link itself. A link is followed only when its target is, by
// its text, inside one of the folders. So nothing outside the folders is opened on the way,
// and a path through a link that leads out gets the same answer whether or not its target
// exists (otherwise the model could test which names exist outside, one call per guess).
// Returns "ok", "missing" (a name on the way does not exist) or "outside". The real path is
// still checked afterwards; this only decides what may be opened to find it.
async function walkLinks(abs, ctx) {
  // On a Mac /System/Volumes/Data/Users/me is /Users/me: textBase reads it that way, so the names
  // after the chosen folder are counted in the same spelling (else the three leading names shift them).
  const nv = platOf(ctx) === "darwin" ? normalizeDataVolume : (x) => x;
  let todo = abs;
  for (let hops = 0; hops <= LINK_HOPS; hops++) {
    todo = nv(todo);
    const base = textBase(todo, ctx);
    if (!base) return "outside";
    const names = namesOf(todo).slice(namesOf(base.text).length);
    let cur = base.text;
    let link = null;
    for (let i = 0; i < names.length; i++) {
      const next = path.join(cur, names[i]);
      let st;
      try {
        st = await fsp.lstat(next);
      } catch (e) {
        if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return "missing";
        throw e;
      }
      if (st.isSymbolicLink()) { link = { at: next, rest: names.slice(i + 1) }; break; }
      cur = next;
    }
    if (!link) return "ok";
    let target;
    try { target = await fsp.readlink(link.at); } catch (e) { return "outside"; }
    // Windows may give the target in the \\?\ form; \\?\UNC\server is \\server.
    target = String(target).replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    target = path.resolve(path.dirname(link.at), target);
    todo = link.rest.length ? path.join(target, ...link.rest) : target;
  }
  return "outside";
}

const codeOf = (e) => (e && e.code) || "error";

// Turns a path from the model into { real, root, stat }, or throws a ToolError (see the top).
// A relative path is tried in each folder in turn and the first one where it exists wins.
async function resolveInside(input, ctx) {
  const p = cleanPath(input);
  if (!p) throw new ToolError("A path is needed.");
  const candidates = path.isAbsolute(p)
    ? [platOf(ctx) === "darwin" ? normalizeDataVolume(path.resolve(p)) : path.resolve(p)]
    : ctx.roots.map((r) => path.resolve(r.real, p));
  let target = null;
  let state = null;
  for (const abs of candidates) {
    checkShape(abs, platOf(ctx));
    // An allowed folder inside the app's data (the attachments folder) is walked as a root.
    if (allowedBase(abs, ctx)) { target = abs; state = "ok"; continue; }
    if (!textBase(abs, ctx)) continue;
    let s;
    try { s = await walkLinks(abs, ctx); } catch (e) { s = e; }
    if (s === "ok") { target = abs; state = s; break; }
    if (!target) { target = abs; state = s; }
  }
  if (!target) throw new ToolError("That path is outside the folders you may read: " + rootList(ctx) + ".");
  if (state === "outside") throw new ToolError(OUTSIDE_MSG);
  if (state === "missing") throw new ToolError("Not found: " + p);
  if (state !== "ok") throw new ToolError("Cannot open " + p + " (" + codeOf(state) + ")." + denied(state, platOf(ctx)));

  let real;
  try {
    real = await fsp.realpath(target);
    if (platOf(ctx) === "darwin") real = normalizeDataVolume(real);
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) throw new ToolError("Not found: " + p);
    throw new ToolError("Cannot open " + p + " (" + codeOf(e) + ")." + denied(e, platOf(ctx)));
  }
  // The allowed folder itself, or a file in it, is readable; a folder inside one of them
  // (and anything else in the app's data) is not, so the walk is redone below without it.
  const allowed = allowedBase(real, ctx);
  let root = allowed ? { real: allowed, path: allowed } : null;
  if (allowed) {
    const inner = path.relative(allowed, real);
    if (inner) {
      // The walk is only about what is between the allowed folder and the file, never about
      // the allowed folder itself: its own parents may lead through a link (on this machine
      // the temp folder's path does), which says nothing about the file. Each step is lstat'd
      // here, since walkLinks only walks from a chosen folder.
      const segs = namesOf(real).slice(namesOf(allowed).length);
      let cur = allowed;
      for (let i = 0; i < segs.length; i++) {
        cur = path.join(cur, segs[i]);
        let st;
        try { st = await fsp.lstat(cur); } catch (e) { throw new ToolError("Not found: " + p); }
        if (st.isSymbolicLink()) {
          // A link may only lead to a target inside the allowed folder.
          let target;
          try { target = await fsp.readlink(cur); } catch (e) { throw new ToolError(OUTSIDE_MSG); }
          target = String(target).replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
          target = path.resolve(path.dirname(cur), target);
          if (!isInside(target, allowed)) throw new ToolError(OUTSIDE_MSG);
          cur = target;
        }
      }
      let s;
      try { s = await fsp.stat(cur); } catch (e) { throw new ToolError("Cannot open " + p + " (" + codeOf(e) + ")." + denied(e, platOf(ctx))); }
      if (!s.isFile() && !s.isDirectory()) throw new ToolError("Cannot open " + p + ".");
    }
  } else {
    if (ctx.denyDirs.some((d) => isInside(real, d))) throw new ToolError(APP_DATA_MSG);
    root = await rootOf(real, ctx);
    if (!root) throw new ToolError(OUTSIDE_MSG);
  }
  let stat;
  try { stat = await fsp.stat(real); } catch (e) { throw new ToolError("Cannot open " + p + " (" + codeOf(e) + ")." + denied(e, platOf(ctx))); }
  // The names are judged below the outermost chosen folder that holds the path, not the first
  // one in the list: a private folder between two chosen folders is private whichever comes first.
  let top = root;
  if (!allowed) for (const r of ctx.roots) if (r.real.length < top.real.length && isInsideReal(real, r.real)) top = r;
  const from = allowed || top.real;
  const rel = path.relative(from, real);
  if (rel) {
    const parts = rel.split(path.sep);
    for (let i = 0; i < parts.length; i++) {
      // The last name is checked as what it is: a virtual environment called .env is a
      // folder, which list_directory shows and find and search walk into.
      if (isPrivateName(parts[i], i < parts.length - 1 ? true : stat.isDirectory(), path.join(from, ...parts.slice(0, i)), platOf(ctx))) throw new ToolError(PRIVATE_MSG);
    }
  }
  // shown: the name for the text of an answer (a name on a Mac may hold a line break).
  return { real, root, stat, shown: printable(real, platOf(ctx)) };
}

// ---------- file kinds and text ----------

const KIND_BY_EXT = {};
function addKind(kind, exts) { for (const e of exts.split(" ")) KIND_BY_EXT[e] = kind; }
addKind("pdf", "pdf");
addKind("office", "doc docx docm dot dotx dotm xls xlsx xlsm xlsb ppt pptx pptm odt ods odp pages numbers");
addKind("image", "png jpg jpeg gif bmp webp tif tiff ico heic heif avif psd cr2 nef dng");
addKind("media", "mp3 wav flac ogg opus m4a aac wma mid midi mp4 m4v mkv avi mov wmv webm flv");
addKind("archive", "zip 7z rar gz tgz bz2 xz zst lz4 tar cab iso img vhd vhdx vmdk dmg eds omv jar apk");
addKind("binary", "exe dll sys msi msix bin obj o so dylib lib a class pyc pyd wasm node ttf otf woff " +
  "woff2 eot sqlite sqlite3 db mdb accdb pst ost pkl pickle npy npz h5 hdf5 parquet feather rds rdata raw");

// What macOS adds (only when the platform is "darwin"): Pages, Numbers and Keynote files, which these
// tools cannot read; programs and packages; and the ._ sidecar files that macOS writes beside a file
// on a disk that cannot hold its extra data.
const MAC_KIND_BY_EXT = Object.assign(Object.create(null), {
  pages: "iwork", numbers: "iwork", key: "iwork", pkg: "binary", mpkg: "binary", app: "binary", webarchive: "binary",
  sparsebundle: "binary", sparseimage: "binary", icns: "image", aiff: "media", aif: "media", caf: "media",
});

function kindOf(name, platform = process.platform) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (platform === "darwin") {
    if (path.basename(String(name)).startsWith("._")) return "appledouble";
    if (MAC_KIND_BY_EXT[ext]) return MAC_KIND_BY_EXT[ext];
  }
  return KIND_BY_EXT[ext] || null;
}

function kindMessage(kind, name) {
  switch (kind) {
    case "pdf":
      return name + " is a PDF, which read_file cannot open. Use read_pdf to read its text. If it is a paper in Zotero, " +
        "its extracted text is also in the .zotero-ft-cache file in the same storage folder.";
    case "office": {
      const tool = { xlsx: "read_xlsx", xlsm: "read_xlsx", pptx: "read_pptx", pptm: "read_pptx",
        docx: "read_docx", docm: "read_docx", dotx: "read_docx", dotm: "read_docx" }[path.extname(name).slice(1).toLowerCase()];
      if (tool) return name + " is an Office document, which read_file cannot open. Use " + tool + " to read it.";
      return name + " is an Office document, which these tools cannot open. Saved as .txt, .md or .csv, it could be read.";
    }
    case "image":
      return name + " is an image. To show it to a vision model, attach it to a message with the Attach button.";
    case "iwork":
      return name + " is an Apple iWork file (Pages, Numbers or Keynote), which these tools cannot open. The user can export it " +
        "as .docx, .xlsx, .pptx or PDF first (File > Export To).";
    case "appledouble":
      return name + " is a macOS metadata file (a ._ sidecar), not the document itself. Open the file with the same name without the ._ instead.";
    default:
      return name + " is a binary file (" + (path.extname(name) || "no extension") + "), not text.";
  }
}

// An online-only OneDrive file has no data on this disk until something opens it, and
// opening it downloads it. Node's stat does not download it and reports blocks = 0 for it.
// Small local files kept inside the file table (under about 1 KB) also report blocks = 0,
// so only a file over 4 KB counts as online-only.
// What a user can do about an online-only file (a file whose data is in the cloud and not on
// this disk) and what to call it, by platform: OneDrive on Windows, iCloud Drive (or another cloud
// folder, which macOS keeps in ~/Library/CloudStorage) on a Mac. The Windows words are the ones
// the tools always had.
function offlineHint(platform = process.platform) {
  if (platform === "darwin") {
    return {
      where: "in iCloud Drive (or another cloud folder) and not downloaded to this Mac",
      fix: "The user can download it first (in Finder, right-click > Download Now).",
      files: "online-only cloud file",
    };
  }
  return {
    where: "online-only in OneDrive",
    fix: "The user can make it available offline first (right-click > Always keep on this device).",
    files: "online-only OneDrive file",
  };
}

// macOS keeps some folders (Desktop, Documents, Downloads, iCloud Drive, removable and network
// volumes, and with Full Disk Access everything) behind a permission the user gives the app; a
// call without it fails with EPERM or EACCES. The sentence says where to give it. Other platforms: "".
function errorHint(err, platform = process.platform) {
  if (platform !== "darwin") return "";
  const code = err && err.code;
  return code === "EPERM" || code === "EACCES"
    ? "macOS blocked access (Privacy & Security > Files and Folders, or Full Disk Access). Allow Local LLM Chat there, then try again."
    : "";
}
const denied = (err, platform) => { const h = errorHint(err, platform); return h ? " " + h : ""; };

// Why a folder deserves a second question before it is chosen on macOS, or null: the whole disk,
// the home folder (or a folder above it), a folder of the system. Text only.
const MAC_BROAD = new Set(["/users", "/system", "/library", "/volumes", "/private", "/applications"]);
function broadReason(real, platform = process.platform, home = os.homedir()) {
  if (platform !== "darwin") return null;
  const cut = (p) => foldCase(normalizeDataVolume(String(p)).replace(/\/+$/, "") || "/", "darwin");
  const r = cut(real);
  const h = cut(home);
  if (r === "/") return "This is a whole drive";
  if (r.startsWith("/volumes/") && r.split("/").length === 3) return "This is a whole drive";
  if (h !== "/" && (r === h || h.startsWith(r + "/"))) return "This folder holds your whole user profile";
  if (MAC_BROAD.has(r)) return "This is a system folder, which holds files of every user and program";
  return null;
}

// The folders macOS asks permission for (the first time, on the Mac itself): the text of a
// note for the approval card, or null. The user may have to answer a dialog on the Mac.
function tccWarning(p, platform = process.platform, home = os.homedir()) {
  if (platform !== "darwin") return null;
  const s = foldCase(normalizeDataVolume(String(p)), "darwin");
  const h = foldCase(normalizeDataVolume(String(home)).replace(/\/+$/, ""), "darwin");
  const under = (dir) => s === dir || s.startsWith(dir + "/");
  if (under("/volumes")) return "macOS may ask for permission on the Mac itself";
  if (!h) return null;
  for (const d of ["desktop", "documents", "downloads", "library/mobile documents"]) {
    if (under(h + "/" + d)) return "macOS may ask for permission on the Mac itself";
  }
  return null;
}

// What the model is told about the computer in Settings > the tools note: on macOS where it is
// (a Mac, which processor family), that the file system is not case-sensitive, where the home
// folder is, and how paths are written; nothing on any other system. Text only.
function systemNote(platform = process.platform, home = os.homedir(), arch = os.arch()) {
  if (platform !== "darwin") return "";
  const kind = arch === "arm64" ? "macOS (Apple silicon)" : arch === "x64" ? "macOS (Intel)" : "macOS";
  const h = String(home || "").replace(/[\u0000-\u001f\u007f]/g, "?");
  return "You are on " + kind + " with a case-insensitive file system; the home folder is " + (h || "unknown") +
    "; paths use / and file names from Finder may be decomposed Unicode.";
}

// On macOS the same: a file in iCloud Drive or another File Provider folder that is not
// downloaded has its size but no blocks on this disk, and older iCloud versions left a small
// placeholder named .Name.icloud in its place. (A sparse file reports no blocks either, so a big
// one that is mostly holes is taken for online-only too; the message says what to do, and nothing
// is read or searched in it.)
const ICLOUD_STUB = /^\..+\.icloud$/i;
function isOnlineOnly(st, platform = process.platform, name) {
  if (platform === "win32") return st.isFile() && st.blocks === 0 && st.size > 4096;
  if (platform !== "darwin") return false;
  return (typeof name === "string" && ICLOUD_STUB.test(name)) || (st.isFile() && st.blocks === 0 && st.size > 4096);
}

function bomOf(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { enc: "utf-8", skip: 3, label: "UTF-8" };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { enc: "utf-16le", skip: 2, label: "UTF-16" };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { enc: "utf-16be", skip: 2, label: "UTF-16 BE" };
  return null;
}

function looksBinary(buf, platform = process.platform) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  // A binary property list (macOS settings files, .plist) starts with "bplist"; it is not text even
  // where it has no zero byte in its first 8 KB.
  return platform === "darwin" && n >= 8 && buf[0] === 0x62 && buf[1] === 0x70 && buf[2] === 0x6c && buf[3] === 0x69 && buf[4] === 0x73 && buf[5] === 0x74;
}

function makeDecoder(enc) {
  try { return new TextDecoder(enc); } catch (e) { return null; }
}

// A whole file's bytes as text, or null when it looks binary.
function decodeWhole(buf) {
  const bom = bomOf(buf);
  if (bom) {
    const d = makeDecoder(bom.enc);
    if (d) return { text: d.decode(buf.subarray(bom.skip)), label: bom.label };
  }
  if (looksBinary(buf)) return null;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), label: "UTF-8" };
  } catch (e) {
    const d = makeDecoder("windows-1252");
    return { text: d ? d.decode(buf) : buf.toString("latin1"), label: "Windows-1252" };
  }
}

function splitLines(text) {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].endsWith("\r")) lines[i] = lines[i].slice(0, -1);
  }
  return lines;
}

function cutLine(s) {
  return s.length > LIMITS.lineChars ? cutAt(s, LIMITS.lineChars) + " ... [line cut]" : s;
}

// ---------- formatting ----------

function fmtSize(n) {
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i];
}

function fmtDate(ms) {
  const d = new Date(ms);
  const z = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + ":" + z(d.getMinutes());
}

const fmtNum = (n) => n.toLocaleString("en-US");
const plural = (n, one, many) => fmtNum(n) + " " + (n === 1 ? one : many || one + "s");
// One collator for every comparison: localeCompare builds its own each time, which made
// sorting a folder of 100,000 names take seconds.
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const byName = (a, b) => collator.compare(a.name, b.name);

// The n first of items by cmp, in order (the sort is stable, names that compare equal keep
// their order), without sorting all of them when there are many more than n: a folder of
// hundreds of thousands of names is shown 500 of, or looked at 50,000 of.
function firstSorted(items, n, cmp) {
  if (n <= 0) return [];
  if (items.length <= 2 * n) return items.slice().sort(cmp).slice(0, n);
  const less = (a, b) => cmp(a.e, b.e) < 0 || (cmp(a.e, b.e) === 0 && a.i < b.i); // a before b
  const heap = []; // the n first so far, the last of them (the one to drop next) on top
  const up = (k) => {
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (!less(heap[p], heap[k])) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const down = (k) => {
    for (;;) {
      let m = k;
      for (const c of [2 * k + 1, 2 * k + 2]) if (c < heap.length && less(heap[m], heap[c])) m = c;
      if (m === k) break;
      [heap[m], heap[k]] = [heap[k], heap[m]];
      k = m;
    }
  };
  for (let i = 0; i < items.length; i++) {
    const x = { e: items[i], i };
    if (heap.length < n) { heap.push(x); up(heap.length - 1); } else if (less(x, heap[0])) { heap[0] = x; down(0); }
  }
  return heap.sort((a, b) => cmp(a.e, b.e) || a.i - b.i).map((x) => x.e);
}

function stopNote(kind) {
  switch (kind) {
    case "results": return "[Stopped at the result limit. Give a narrower path or pattern to see the rest.]";
    case "entries": return "[Stopped after looking at " + fmtNum(LIMITS.walkEntries) + " entries. Give a narrower path.]";
    case "bytes": return "[Stopped after reading " + fmtSize(LIMITS.searchTotalBytes) + ". Give a narrower path or an include pattern.]";
    default: return "[Stopped after " + LIMITS.softMs / 1000 + " seconds, so the results may be incomplete. Give a narrower path.]";
  }
}

// ---------- globs and walking ----------

// A glob as a regular expression: * and ? stay within one folder name, ** crosses folders
// ("**/" also matches no folder at all), [abc] and [!abc] are character sets, {a,b} is either.
function globToRegExp(glob, flags) {
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close === -1) { re += "\\["; continue; }
      let body = glob.slice(i + 1, close);
      let negate = false;
      if (body[0] === "!" || body[0] === "^") { negate = true; body = body.slice(1); }
      re += "[" + (negate ? "^" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]";
      i = close;
    } else if (c === "{") {
      depth++;
      re += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      re += ")";
    } else if (c === "," && depth > 0) {
      re += "|";
    } else {
      re += c.replace(/[.+^$()|\\/\]{}]/g, "\\$&");
    }
  }
  while (depth-- > 0) re += ")";
  try {
    return new RegExp("^" + re + "$", flags);
  } catch (e) {
    throw new ToolError("Invalid pattern: " + glob);
  }
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// search_text's include as a glob. Models also write "md", ".md", "Makefile" or "*.py,*.txt":
// ".ext" becomes "*.ext", a bare word matches that name or that extension, and a list
// separated by commas (outside braces) becomes {a,b}.
function includeGlob(raw) {
  const g = String(raw).trim().replace(/\\/g, "/");
  if (g.length > LIMITS.argChars) throw new ToolError("include is too long.");
  const pieces = [];
  let depth = 0;
  let cur = "";
  for (const c of g) {
    if (c === "{") depth++;
    else if (c === "}" && depth > 0) depth--;
    if (c === "," && depth === 0) { pieces.push(cur); cur = ""; } else cur += c;
  }
  pieces.push(cur);
  const alts = [];
  for (const piece of pieces) {
    const t = piece.trim();
    if (!t) continue;
    if (/[*?[{]/.test(t)) alts.push(t);
    else if (t.startsWith(".")) alts.push("*" + t);                  // ".md" -> "*.md"
    else if (/^[a-z0-9]{1,8}$/i.test(t)) alts.push(t, "*." + t);     // "md"  -> "md" or "*.md"
    else alts.push(t);
  }
  if (!alts.length) return "*";
  return alts.length > 1 ? "{" + alts.join(",") + "}" : alts[0];
}

// Breadth-first walk below base.real. visit(full, rel, name, isDir) returns true to stop.
// Links and junctions are not followed; private and skipped folders are not entered. The
// result is { stop, folders, unopened: { count, names } }: the folders that could not be
// opened are counted (and the first few named), so that a search that could not look into
// one does not report that nothing is there.
async function walk(base, ctx, visit) {
  const queue = [{ dir: base.real, depth: 0 }];
  let qi = 0;
  let seen = 0;
  let folders = 0;
  const platform = platOf(ctx);
  const unopened = { count: 0, names: [] };
  const lost = (dir) => {
    unopened.count++;
    if (unopened.names.length < 5) unopened.names.push(dir);
  };
  while (qi < queue.length) {
    const { dir, depth } = queue[qi++];
    if (depth > 0) {
      // Not needed while readdir reports every link as one; kept so that one it does not
      // report still cannot lead outside the folder.
      let real;
      try { real = await fsp.realpath(dir); } catch (e) { lost(dir); continue; }
      if (!(await insideRoot(real, base.root))) continue;
    }
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { lost(dir); continue; }
    folders++;
    // Only as many names as may still be looked at need putting in order.
    ents = firstSorted(ents, LIMITS.walkEntries - seen + 1, byName);
    for (const e of ents) {
      if (++seen > LIMITS.walkEntries) return { stop: "entries", folders, unopened };
      if ((seen & 255) === 0 && Date.now() > ctx.deadline) return { stop: "time", folders, unopened };
      if (e.isSymbolicLink()) continue;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      if (isPrivateName(e.name, isDir, dir, platform)) continue;
      if (isLitter(e.name, platform)) continue;
      const full = path.join(dir, e.name);
      if (isDir && ctx.denyDirs.some((d) => isInside(full, d))) continue;
      const rel = path.relative(base.real, full).split(path.sep).join("/");
      if (await visit(full, rel, e.name, isDir)) return { stop: "results", folders, unopened };
      if (isDir && depth + 1 < LIMITS.walkDepth && !isSkipDir(e.name, platform, path.basename(dir))) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return { stop: null, folders, unopened };
}

// The line that says a find or search could not look into some folders ("" when none).
function unopenedNote(count, names, platform) {
  if (!count) return "";
  return plural(count, "folder") + " could not be opened and " + (count === 1 ? "was" : "were") + " not searched (" +
    names.map((n) => printable(n, platform)).join(", ") + (count > names.length ? ", ..." : "") + "), so " + (count === 1 ? "it" : "they") + " may hold more." +
    (platform === "darwin" ? " macOS may have blocked them (Privacy & Security > Files and Folders, or Full Disk Access)." : "");
}

// The folders a find or search covers: the one given, or all of them.
async function basesFor(given, ctx, allowFile) {
  if (given === undefined || !String(given).trim()) {
    return ctx.roots.map((r) => ({ real: r.real, shown: printable(r.real, platOf(ctx)), root: r, isFile: false }));
  }
  const t = await resolveInside(given, ctx);
  const st = await fsp.stat(t.real);
  if (!st.isDirectory() && !(allowFile && st.isFile())) throw new ToolError(t.shown + " is not a folder.");
  return [{ real: t.real, shown: t.shown, root: t.root, isFile: !st.isDirectory() }];
}

// ---------- the tools ----------

const ok = (text, summary) => ({ ok: true, text, summary });
const fail = (text, summary) => ({ ok: false, text, summary });

async function listDirectory(args, ctx) {
  const platform = platOf(ctx);
  const given = arg(args, "path");
  let target;
  if (given === undefined || !String(given).trim()) {
    if (ctx.roots.length > 1) {
      const lines = ["Folders you may read (" + ctx.roots.length + "):"].concat(ctx.roots.map((r) => printable(r.real, platform)));
      return ok(lines.join("\n"), "Listed the allowed folders");
    }
    target = { real: ctx.roots[0].real, shown: printable(ctx.roots[0].real, platform), root: ctx.roots[0] };
  } else {
    target = await resolveInside(given, ctx);
  }
  const st = await fsp.stat(target.real);
  if (!st.isDirectory()) throw new ToolError(target.shown + " is a file, not a folder. Use read_file to read it.");
  let ents;
  try {
    ents = await fsp.readdir(target.real, { withFileTypes: true });
  } catch (e) {
    throw new ToolError("Cannot list " + target.shown + " (" + ((e && e.code) || "error") + ")." + denied(e, platform));
  }
  let hidden = 0;
  let litter = 0;
  const dirs = [];
  const files = [];
  const links = [];
  for (const e of ents) {
    const isLink = e.isSymbolicLink();
    const isDir = !isLink && e.isDirectory();
    const full = path.join(target.real, e.name);
    if (isPrivateName(e.name, isLink ? undefined : isDir, target.real, platform) ||
        (isDir && ctx.denyDirs.some((d) => isInside(full, d)))) {
      hidden++;
      continue;
    }
    if (isLitter(e.name, platform)) { litter++; continue; }
    (isLink ? links : isDir ? dirs : files).push(e);
  }
  // Only the first listEntries of each kind can be shown, so no more than that is put in order.
  const cap = LIMITS.listEntries;
  const total = dirs.length + files.length + links.length;
  const shown = firstSorted(dirs, cap, byName).concat(firstSorted(files, cap, byName), firstSorted(links, cap, byName)).slice(0, cap);
  const lines = [];
  for (const e of shown) {
    if (e.isSymbolicLink()) { lines.push(printable(e.name, platform) + "  (link or junction, not followed)"); continue; }
    if (e.isDirectory()) { lines.push(printable(e.name, platform) + "/"); continue; }
    let info = "";
    try {
      const s = await fsp.lstat(path.join(target.real, e.name));
      info = "  (" + fmtSize(s.size) + ", " + fmtDate(s.mtimeMs) + (isOnlineOnly(s, platform, e.name) ? ", online-only" : "") + ")";
    } catch (err) { /* listed without details */ }
    lines.push(printable(e.name, platform) + info);
  }
  let head = "Folder " + target.shown + ": " + plural(dirs.length, "folder") + ", " + plural(files.length, "file");
  if (links.length) head += ", " + plural(links.length, "link");
  if (hidden) head += " (" + plural(hidden, "private item") + " not shown)";
  if (litter) head += " (" + plural(litter, "macOS system file") + " not shown)";
  if (total > shown.length) head += ". Showing the first " + fmtNum(shown.length) + ".";
  return ok([head].concat(lines).join("\n"), "Listed " + (path.basename(target.shown) || target.shown) + ": " + plural(total, "item"));
}

async function findFiles(args, ctx) {
  let pattern = textArg(arg(args, "pattern"), "pattern").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let given = arg(args, "path");
  // A pattern that starts with a full path ("C:/Users/me/*.txt") is a folder plus a pattern.
  if ((given === undefined || !String(given).trim()) && (/^[a-z]:\//i.test(pattern) || pattern.startsWith("/"))) {
    const meta = pattern.search(/[*?[{]/);
    const head = meta === -1 ? pattern : pattern.slice(0, meta);
    const cut = head.lastIndexOf("/");
    if (cut >= 0) {
      given = pattern.slice(0, cut + 1);
      pattern = pattern.slice(cut + 1);
    }
  }
  if (!pattern) pattern = "*";
  const platform = platOf(ctx);
  const nz = nfcFor(platform);
  pattern = nz(pattern);
  const hasSlash = pattern.includes("/");
  let test;
  if (/[*?[{]/.test(pattern)) {
    const re = globToRegExp(pattern, "i");
    // A pattern with a folder in it is matched against the path below the folder searched.
    test = (rel, name) => re.test(nz(name)) || (hasSlash && re.test(nz(rel)));
  } else {
    const needle = pattern.toLowerCase();
    test = (rel, name) => nz(hasSlash ? rel : name).toLowerCase().includes(needle);
  }
  const bases = await basesFor(given, ctx, false);
  const results = [];
  let stop = null;
  let folders = 0;
  const unopened = { count: 0, names: [] };
  for (const b of bases) {
    const r = await walk(b, ctx, async (full, rel, name, isDir) => {
      if (!test(rel, name)) return false;
      let info = "";
      if (!isDir) {
        try {
          const s = await fsp.lstat(full);
          info = "  (" + fmtSize(s.size) + ", " + fmtDate(s.mtimeMs) + (isOnlineOnly(s, platform, name) ? ", online-only" : "") + ")";
        } catch (e) { /* listed without details */ }
      }
      results.push(printable(full, platform) + (isDir ? path.sep : "") + info);
      return results.length >= LIMITS.findResults;
    });
    folders += r.folders;
    unopened.count += r.unopened.count;
    unopened.names.push(...r.unopened.names.slice(0, 5 - unopened.names.length));
    if (r.stop) { stop = r.stop; break; }
  }
  const where = bases.map((b) => b.shown).join("; ");
  const lines = results.length
    ? ["Found " + plural(results.length, "match", "matches") + " for \"" + pattern + "\" in " + where + ":"].concat(results)
    : ["Nothing matches \"" + pattern + "\" in " + where + " (" + plural(folders, "folder") + " searched)."];
  if (unopened.count) lines.push(unopenedNote(unopened.count, unopened.names, platform));
  if (stop) lines.push(stopNote(stop));
  const summary = (results.length ? "Found " + plural(results.length, "match", "matches") : "Found nothing") +
    " for \"" + pattern + "\"" + (stop && stop !== "results" ? " (stopped early)" : "") + (unopened.count ? " (some folders not opened)" : "");
  return ok(lines.join("\n"), summary);
}

// The part of a matching line to show: all of a short one, else 300 characters around the
// match. Only that part is touched, as the line may be a whole minified file.
function excerpt(line, re) {
  if (line.length <= 300) return line.replace(/\t/g, " ").trim();
  const at = Math.max(0, line.search(re));
  const start = safeStart(line, Math.max(0, at - 100));
  const piece = cutAt(line.slice(start, start + 301), 300);
  return (start > 0 ? "..." : "") + piece.replace(/\t/g, " ") + (start + piece.length < line.length ? "..." : "");
}

async function searchText(args, ctx) {
  const query = textArg(arg(args, "query"), "query");
  let re;
  try {
    re = new RegExp(boolArg(args.regex) ? query : escapeRegExp(query), boolArg(args.case_sensitive) ? "" : "i");
  } catch (e) {
    throw new ToolError("Invalid regular expression: " + e.message);
  }
  let include = null;
  let includeHasSlash = false;
  const inc = arg(args, "include");
  if (inc !== undefined && String(inc).trim()) {
    const g = includeGlob(platOf(ctx) === "darwin" ? String(inc).normalize("NFC") : inc);
    includeHasSlash = g.includes("/");
    include = globToRegExp(g, "i");
  }

  const platform = platOf(ctx);
  const nz = nfcFor(platform);
  const bases = await basesFor(arg(args, "path"), ctx, true);
  const stats = { files: 0, big: 0, online: 0, binary: 0, unreadable: 0, bytes: 0 };
  const unopened = { count: 0, names: [] };
  const groups = [];
  let matches = 0;
  let stop = null;

  // Searches one file; returns a stop reason, or null to go on.
  const searchFile = async (full, base) => {
    if (Date.now() > ctx.deadline) return "time";
    if (kindOf(full, platform)) { stats.binary++; return null; }
    let st;
    try { st = await fsp.stat(full); } catch (e) { stats.unreadable++; return null; }
    if (!st.isFile()) return null;
    if (isOnlineOnly(st, platform, path.basename(full))) { stats.online++; return null; }
    if (st.size > LIMITS.searchFileBytes) { stats.big++; return null; }
    if (stats.bytes + st.size > LIMITS.searchTotalBytes) return "bytes";
    let real;
    try { real = await fsp.realpath(full); } catch (e) { stats.unreadable++; return null; }
    if (!(await insideRoot(real, base.root))) return null;
    let buf;
    try { buf = await fsp.readFile(real); } catch (e) { stats.unreadable++; return null; }
    stats.bytes += buf.length;
    const dec = decodeWhole(buf);
    if (!dec) { stats.binary++; return null; }
    stats.files++;
    const lines = splitLines(dec.text);
    const hits = [];
    let more = 0;
    for (let i = 0; i < lines.length; i++) {
      // The whole line: a minified file is one line, and a match far along it is a match.
      // (A pattern that never ends is stopped by the worker's time limit, not by cutting lines.)
      const line = lines[i];
      if (!re.test(line)) continue;
      if (hits.length >= LIMITS.matchesPerFile || matches >= LIMITS.searchMatches) { more++; continue; }
      hits.push("  " + (i + 1) + ": " + excerpt(line, re));
      matches++;
    }
    if (hits.length) {
      groups.push(printable(real, platform) + "\n" + hits.join("\n") + (more ? "\n  (" + plural(more, "more matching line") + " in this file)" : ""));
    }
    return matches >= LIMITS.searchMatches ? "results" : null;
  };

  for (const b of bases) {
    if (b.isFile) {
      stop = await searchFile(b.real, b);
    } else {
      const w = await walk(b, ctx, async (full, rel, name, isDir) => {
        if (isDir) return false;
        if (include && !include.test(nz(name)) && !(includeHasSlash && include.test(nz(rel)))) return false;
        const r = await searchFile(full, b);
        if (r) { stop = r; return true; }
        return false;
      });
      if (w.stop && !stop) stop = w.stop;
      unopened.count += w.unopened.count;
      unopened.names.push(...w.unopened.names.slice(0, 5 - unopened.names.length));
    }
    if (stop) break;
  }

  const where = bases.map((b) => b.shown).join("; ");
  const q = JSON.stringify(query);
  const lines = matches
    ? ["Found " + plural(matches, "match", "matches") + " for " + q + " in " + where + " (" + plural(stats.files, "file") + " searched):"].concat(groups)
    : ["No matches for " + q + " in " + where + " (" + plural(stats.files, "file") + " searched)."];
  const skipped = [];
  if (stats.big) skipped.push(plural(stats.big, "file") + " over " + fmtSize(LIMITS.searchFileBytes));
  if (stats.online) skipped.push(plural(stats.online, offlineHint(platform).files));
  if (stats.binary) skipped.push(plural(stats.binary, "PDF, Office or other binary file"));
  if (stats.unreadable) skipped.push(plural(stats.unreadable, "unreadable file"));
  if (skipped.length) lines.push("Not searched: " + skipped.join(", ") + ".");
  if (unopened.count) lines.push(unopenedNote(unopened.count, unopened.names, platform));
  if (stop) lines.push(stopNote(stop));
  const summary = "Searched for " + q + ": " +
    (matches ? plural(matches, "match", "matches") + " in " + plural(groups.length, "file") : "no matches") +
    (stop && stop !== "results" ? " (stopped early)" : "") + (unopened.count ? " (some folders not opened)" : "");
  return ok(lines.join("\n"), summary);
}

// Up to the reply limits from line `start`, reading the whole file at once.
async function readWhole(real, start, end) {
  const dec = decodeWhole(await fsp.readFile(real));
  if (!dec) return { binary: true };
  if (dec.text === "") return { empty: true };
  const all = splitLines(dec.text);
  const last = end ? Math.min(end, all.length) : all.length;
  const out = [];
  let chars = 0;
  let i = start - 1;
  for (; i < last; i++) {
    const text = cutLine(all[i]);
    if (out.length && (out.length >= LIMITS.readLines || chars + text.length > LIMITS.readChars)) break;
    out.push([i + 1, text]);
    chars += text.length + 8;
  }
  return { out, total: all.length, label: dec.label, next: i < last ? i + 1 : null, timedOut: false };
}

// Whether the whole file is valid UTF-8, read through once before anything is shown, so that
// the encoding is the file's and does not depend on which lines are asked for (a stray
// Latin-1 byte far down must not turn only the pages after it into mojibake). null when that
// is not known: the file is larger than LIMITS.utf8ScanBytes, or the time ran out.
async function isUtf8File(fh, size, ctx) {
  if (size > LIMITS.utf8ScanBytes) return null;
  const dec = new TextDecoder("utf-8", { fatal: true });
  const chunk = Buffer.alloc(1 << 20);
  let pos = 0;
  try {
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      dec.decode(chunk.subarray(0, bytesRead), { stream: true });
      if (Date.now() > ctx.deadline) return null;
    }
    dec.decode(); // a sequence cut off at the end is an error too
  } catch (e) {
    if (e instanceof TypeError) return false;
    throw e;
  }
  return true;
}

// The same for a large file, reading 1 MB at a time and stopping once the reply is full.
// Like decodeWhole, text that is not valid UTF-8 is read as Windows-1252, and that is decided
// for the file as a whole (isUtf8File). When it could not be checked, the strict UTF-8 decoder
// throws at the first bad byte it reaches and the file is read again from the start.
async function readStreamed(real, size, start, end, ctx) {
  const fh = await fsp.open(real, "r");
  try {
    const head = Buffer.alloc(Math.min(8192, size));
    await fh.read(head, 0, head.length, 0);
    const bom = bomOf(head);
    if (bom) {
      const dec = makeDecoder(bom.enc) || new TextDecoder("utf-8");
      return await scanStreamed(fh, bom.skip, dec, bom.label, start, end, ctx);
    }
    if (looksBinary(head)) return { binary: true };
    if ((await isUtf8File(fh, size, ctx)) !== false) {
      try {
        return await scanStreamed(fh, 0, new TextDecoder("utf-8", { fatal: true }), "UTF-8", start, end, ctx);
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
      }
    }
    const cp1252 = makeDecoder("windows-1252") ||
      { decode: (b) => (b ? Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1") : "") };
    return await scanStreamed(fh, 0, cp1252, "Windows-1252", start, end, ctx);
  } finally {
    await fh.close();
  }
}

async function scanStreamed(fh, pos0, dec, label, start, end, ctx) {
  const chunk = Buffer.alloc(1 << 20);
  const out = [];
  let pos = pos0;
  let carry = "";
  let lineNo = 0;
  let chars = 0;
  let next = null;
  let done = false;
  let eof = false;
  let timedOut = false;
  const take = (raw) => {
    lineNo++;
    if (lineNo < start) return false;
    if (end && lineNo > end) return true;
    const text = cutLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (out.length && (out.length >= LIMITS.readLines || chars + text.length > LIMITS.readChars)) { next = lineNo; return true; }
    out.push([lineNo, text]);
    chars += text.length + 8;
    return false;
  };
  while (!done) {
    const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
    if (!bytesRead) { eof = true; break; }
    pos += bytesRead;
    carry += dec.decode(chunk.subarray(0, bytesRead), { stream: true });
    const parts = carry.split("\n");
    carry = parts.pop();
    // A line with no end in sight: keep only what will be shown.
    if (carry.length > (1 << 20)) carry = carry.slice(0, LIMITS.lineChars + 2);
    for (const line of parts) {
      if (take(line)) { done = true; break; }
    }
    if (!done && Date.now() > ctx.deadline) { timedOut = true; break; }
  }
  if (eof && !done) {
    const rest = carry + dec.decode();
    if (rest.length) take(rest);
  }
  return { out, total: eof && !done ? lineNo : null, label, next, timedOut };
}

// What is certain to stop read_file from reading a file (a folder, a PDF, an image, an
// online-only file too large to download), as a ToolError, or null. checkTool asks the same
// question before the user is asked about the call.
function readFileProblem(real, st) {
  const name = path.basename(real);
  if (st.isDirectory()) return new ToolError(real + " is a folder. Use list_directory to see what is in it.");
  if (!st.isFile()) return new ToolError(real + " is not a regular file.");
  const kind = kindOf(name);
  if (kind) return new ToolError(kindMessage(kind, name));
  if (isOnlineOnly(st, undefined, name) && st.size > LIMITS.onlineReadBytes) {
    const off = offlineHint();
    return new ToolError(name + " is " + off.where + " (" + fmtSize(st.size) + "), and reading it would download all of it. " + off.fix);
  }
  return null;
}

// start_line and end_line as { start, end } (end 0: as many as fit), or a ToolError.
function lineRange(args) {
  const start = Math.max(1, intArg(arg(args, "start_line"), "start_line") || 1);
  const endArg = intArg(arg(args, "end_line"), "end_line");
  const end = endArg && endArg > 0 ? endArg : 0;
  if (end && end < start) throw new ToolError("end_line (" + end + ") is before start_line (" + start + ").");
  return { start, end };
}

async function readFile(args, ctx) {
  const target = await resolveInside(arg(args, "path"), ctx);
  const st = await fsp.stat(target.real);
  const name = path.basename(target.shown);
  const bad = readFileProblem(target.shown, st);
  if (bad) throw bad;
  const { start, end } = lineRange(args);
  const online = isOnlineOnly(st, undefined, name);

  const r = st.size <= LIMITS.wholeFileBytes
    ? await readWhole(target.real, start, end)
    : await readStreamed(target.real, st.size, start, end, ctx);
  if (r.binary) throw new ToolError(name + " looks like a binary file, not text.");
  if (r.empty) return ok("The file " + target.shown + " is empty.", "Read " + name + ": empty file");
  if (!r.out.length) {
    if (r.total !== null && start > r.total) {
      throw new ToolError("start_line " + start + " is past the end: the file has " + plural(r.total, "line") + ".");
    }
    if (r.timedOut) throw new ToolError("Reading stopped after " + LIMITS.softMs / 1000 + " seconds, before line " + start + ".");
    throw new ToolError("No lines in that range.");
  }

  const first = r.out[0][0];
  const last = r.out[r.out.length - 1][0];
  const of = r.total !== null ? " of " + fmtNum(r.total) : "";
  const whole = r.total !== null && first === 1 && last === r.total;
  let tail;
  if (whole) tail = "[The whole file, " + plural(r.total, "line") + ".]";
  else if (r.next) tail = "[Lines " + first + "-" + last + of + ". More follows: call read_file with start_line=" + r.next + ".]";
  else if (r.timedOut) tail = "[Lines " + first + "-" + last + ". Reading stopped after " + LIMITS.softMs / 1000 + " seconds.]";
  else tail = "[Lines " + first + "-" + last + of + ".]";
  const head = "File " + target.shown + " (" + fmtSize(st.size) + (r.total !== null ? ", " + plural(r.total, "line") : "") +
    ", " + r.label + (online ? ", " + offlineHint().where + ", so reading it downloaded it" : "") + ")";
  const body = r.out.map(([n, t]) => n + ": " + t).join("\n");
  const summary = "Read " + name + (whole ? " (whole file)" : ", lines " + first + "-" + last + of);
  return ok(head + "\n" + body + "\n" + tail, summary);
}

// ---------- read_docx ----------

const DOCX_LIMITS = {
  readBytes: 200 << 20, // a .docx larger than this is not read
};

// A Word package: the document, its macro-enabled form and the two templates.
const DOCX_RE = /\.(docx|docm|dotx|dotm)$/i;

// What is certain to stop read_docx from reading a file, as a ToolError, or null (checkTool
// asks the same question before the user is asked about the call).
function docxProblem(real, st) {
  const name = path.basename(real);
  if (st.isDirectory()) return new ToolError(real + " is a folder. Use list_directory to see what is in it.");
  if (!st.isFile()) return new ToolError(real + " is not a regular file.");
  // A ._ sidecar (macOS) has a .docx name and is no document; kindOf says so on macOS only.
  if (kindOf(name) === "appledouble") return new ToolError(kindMessage("appledouble", name));
  if (!DOCX_RE.test(name)) {
    if (kindOf(name) === "iwork") return new ToolError(kindMessage("iwork", name));
    if (kindOf(name) === "office") {
      return new ToolError(name + " is not a .docx file. read_docx reads .docx, .docm, .dotx and .dotm (Word 2007 and newer); " +
        "a .doc or other Office format has to be saved as .docx first, or read with read_file when it is text.");
    }
    return new ToolError(name + " is not a .docx file; read_docx reads .docx documents (and .docm, .dotx and .dotm) only.");
  }
  if (st.size > DOCX_LIMITS.readBytes) {
    return new ToolError(name + " is " + fmtSize(st.size) + ", too large for read_docx (the limit is " + fmtSize(DOCX_LIMITS.readBytes) + ").");
  }
  if (isOnlineOnly(st, undefined, name)) {
    const off = offlineHint();
    return new ToolError(name + " is " + off.where + ", and reading it would download all of it. " + off.fix);
  }
  return null;
}

// A paragraph longer than n characters as pieces of at most n, broken at a space when there
// is one near the end of the piece. (read_docx numbers paragraphs as lines, and a line is cut
// at LIMITS.lineChars, which would lose the rest of a long paragraph without a word.)
function wrapLong(s, n) {
  const parts = [];
  while (s.length > n) {
    const sp = s.lastIndexOf(" ", n);
    if (sp > n * 0.6) {
      parts.push(s.slice(0, sp));
      s = s.slice(sp + 1);
    } else {
      const cut = isHighSurrogate(s.charCodeAt(n - 1)) ? n - 1 : n;
      parts.push(s.slice(0, cut));
      s = s.slice(cut);
    }
  }
  parts.push(s);
  return parts;
}

async function readDocxTool(args, ctx) {
  const docx = require("./docx");
  const target = await resolveInside(arg(args, "path"), ctx);
  const st = await fsp.stat(target.real);
  const name = path.basename(target.shown);
  const bad = docxProblem(target.shown, st);
  if (bad) throw bad;
  let buf;
  try { buf = await fsp.readFile(target.real); } catch (e) { throw new ToolError("Cannot read " + target.shown + " (" + codeOf(e) + ")." + denied(e, platOf(ctx))); }
  if (!docx.isDocx(buf)) {
    throw new ToolError(name + " does not look like a .docx file (its bytes do not start with a ZIP header). " +
      "It may be an older .doc saved under a .docx name; the user can open it in Word and save it as .docx.");
  }
  let r;
  try { r = docx.readDocx(buf); } catch (e) {
    if (e instanceof docx.DocxError) throw new ToolError(e.message);
    throw new ToolError("Reading " + name + " failed: " + String((e && e.message) || e));
  }
  const paragraphs = r.text.trim() ? splitLines(r.text) : [];
  if (!paragraphs.length) {
    return ok("The document " + target.shown + " has no text (only images or other objects, perhaps).", "Read " + name + ": no text");
  }
  // One line per paragraph, except that a long one is shown as several: nothing is cut.
  const lines = [];
  let wrapped = 0;
  for (const p of paragraphs) {
    if (p.length <= LIMITS.lineChars) { lines.push(p); continue; }
    wrapped++;
    lines.push(...wrapLong(p, LIMITS.lineChars));
  }
  const { start, end } = lineRange(args);
  if (start > lines.length) {
    throw new ToolError("start_line " + start + " is past the end: the document has " + plural(lines.length, "line") + ".");
  }
  const from = start - 1;
  const to = end ? Math.min(lines.length, end) : lines.length;
  const out = [];
  let chars = 0;
  for (let i = from; i < to; i++) {
    const text = lines[i]; // none is longer than LIMITS.lineChars: see above
    if (out.length && (out.length >= LIMITS.readLines || chars + text.length > LIMITS.readChars)) break;
    out.push([i + 1, text]);
    chars += text.length + 8;
  }
  const first = out[0][0];
  const last = out[out.length - 1][0];
  const what = plural(r.paragraphs, "paragraph") + (r.tables ? " and " + plural(r.tables, "table") : "") +
    (wrapped ? "; " + plural(wrapped, "paragraph") + " longer than " + fmtNum(LIMITS.lineChars) + " characters " + (wrapped === 1 ? "is" : "are") + " shown as several lines" : "");
  const head = "Document " + target.shown + " (" + fmtSize(st.size) + ", " + what + ")";
  // Said from what was shown, not from what was asked: a read that starts late or stops at end_line is not the whole.
  const of = " of " + fmtNum(lines.length);
  // r.cut: the reader dropped the end of a very long document (its last line is a note that says
  // so), so the end of the text it returned is not the end of the document.
  const whole = first === 1 && last === lines.length;
  const past = " The document goes on past what this tool reads, and the rest cannot be read with it.";
  let tail;
  if (whole && r.cut) tail = "[All " + fmtNum(lines.length) + " lines this tool reads." + past + "]";
  else if (whole) tail = "[The whole document, " + fmtNum(lines.length) + " lines.]";
  else if (last < lines.length) tail = "[Lines " + first + "-" + last + of + ". More follows: call read_docx with start_line=" + (last + 1) + ".]";
  else if (r.cut) tail = "[Lines " + first + "-" + last + of + ", the last this tool reads." + past + "]";
  else tail = "[Lines " + first + "-" + last + of + ".]";
  const summary = "Read " + name + (whole ? (r.cut ? "" : " (whole document)") : ", lines " + first + "-" + last + of);
  return ok(head + "\n" + out.map(([n, t]) => n + ": " + t).join("\n") + "\n" + tail, summary);
}

// Runs one tool. Never throws: a failure is a result with ok:false and a message for the
// model. opts: { roots: [folder paths], denyDirs: [folders never opened], softMs }.
async function runTool(name, args, opts) {
  const r = await runToolRaw(name, args, opts);
  return { ok: r.ok, text: wellFormed(String(r.text)), summary: wellFormed(String(r.summary || "")) };
}

// A result with the note about the chosen folders that were left out of this call (a folder
// that did not answer, one that is private) at its end, whatever the outcome: "Not found" may
// be because the folder it is in was not looked at.
function withSkipped(r, ctx) {
  const note = skippedNote(ctx);
  return note ? Object.assign({}, r, { text: String(r.text) + "\n[" + note + "]" }) : r;
}

async function runToolRaw(name, args, opts) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let ctx;
  try { ctx = await prepareContext(opts); } catch (e) { return failure(e); }
  let r;
  try {
    if (!ctx.roots.length) {
      r = fail("Error: none of the allowed folders can be opened. The user can check them in Settings.", "No folders available");
    } else if (officeTools.OFFICE_READ_NAMES.includes(name)) {
      r = await officeTools.runReadTool(name, a, ctx);
    } else {
      switch (name) {
        case "list_directory": r = await listDirectory(a, ctx); break;
        case "find_files": r = await findFiles(a, ctx); break;
        case "search_text": r = await searchText(a, ctx); break;
        case "read_file": r = await readFile(a, ctx); break;
        case "read_docx": r = await readDocxTool(a, ctx); break;
        default: r = fail("Error: there is no tool named " + JSON.stringify(String(name)) + ".", "Unknown tool");
      }
    }
  } catch (e) {
    r = failure(e);
  }
  return withSkipped(r, ctx);
}

// What a call will look at, for the approval card: the path resolved the way the tool will
// resolve it (".." collapsed, links checked), and the cheap argument checks. A call that
// would fail is answered with that error without asking the user. Never throws.
async function checkTool(name, args, opts) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let r;
  let ctx = null;
  try {
    ctx = await prepareContext(opts);
    if (!ctx.roots.length) throw new ToolError("none of the allowed folders can be opened. The user can check them in Settings.");
    if (!TOOL_NAMES.includes(name)) throw new ToolError("there is no tool named " + JSON.stringify(String(name)) + ".");
    const card = { tool: name, path: null, folders: null };
    const given = arg(a, "path");
    if (given !== undefined && String(given).trim()) {
      const t = await resolveInside(given, ctx);
      card.path = t.real;
      if (officeTools.OFFICE_READ_NAMES.includes(name)) Object.assign(card, officeTools.checkCard(name, a, t, module.exports));
      // The refusals the run would make for this file, so that the user is not asked about a call that cannot work.
      const bad = name === "read_file" ? readFileProblem(t.shown, t.stat) : name === "read_docx" ? docxProblem(t.shown, t.stat) : null;
      if (bad) throw bad;
      if (name === "list_directory" && !t.stat.isDirectory()) throw new ToolError(t.shown + " is a file, not a folder. Use read_file to read it.");
      if (name === "find_files" && !t.stat.isDirectory()) throw new ToolError(t.shown + " is not a folder.");
    } else if (name === "read_file" || name === "read_docx" || officeTools.OFFICE_READ_NAMES.includes(name)) {
      throw new ToolError("A path is needed.");
    } else {
      card.folders = ctx.roots.map((x) => x.path);
    }
    if (name === "find_files") card.pattern = textArg(arg(a, "pattern"), "pattern");
    if (name === "search_text") {
      card.query = textArg(arg(a, "query"), "query");
      card.regex = boolArg(a.regex);
      if (card.regex) {
        try { new RegExp(card.query); } catch (e) { throw new ToolError("Invalid regular expression: " + e.message); }
      }
      const inc = arg(a, "include");
      if (inc !== undefined && String(inc).trim()) card.include = includeGlob(inc);
    }
    if (name === "read_file" || name === "read_docx") {
      lineRange(a); // an end before the start fails the run, so it is refused here
      card.start = intArg(arg(a, "start_line"), "start_line") || null;
      card.end = intArg(arg(a, "end_line"), "end_line") || null;
    }
    r = { ok: true, text: "", summary: "", card };
  } catch (e) {
    r = failure(e);
  }
  if (!r.ok && ctx) r = withSkipped(r, ctx);
  const res = { ok: r.ok, text: wellFormed(String(r.text)), summary: wellFormed(String(r.summary || "")) };
  if (r.card) res.card = JSON.parse(JSON.stringify(r.card, (k, v) => (typeof v === "string" ? wellFormed(v) : v)));
  return res;
}

// A thrown error as a result: a ToolError's message is meant for the model.
function failure(e) {
  if (e instanceof ToolError) return fail("Error: " + e.message, e.message);
  return fail("Error: " + String((e && e.message) || e), "Failed" + (e && e.code ? " (" + e.code + ")" : ""));
}

module.exports = {
  TOOL_DEFS, TOOL_NAMES, LIMITS, ToolError,
  runTool, checkTool, prepareContext, skippedNote, resolveInside, isInside, isInsideReal, insideRoot, rootOf, isPrivateName,
  privateRootName, codeBearing, gitDirCode, SCRIPT_EXTS, isOnlineOnly, firstSorted,
  // macOS (each answers for "darwin" only, or takes the platform as an argument)
  foldCase, denyFold, sameCase, normalizeDataVolume, macPrivate, macCodeBearing, SCRIPT_EXTS_MAC, isSkipDir, isLitter, printable,
  offlineHint, errorHint, broadReason, tccWarning, systemNote,
  globToRegExp, includeGlob, decodeWhole, splitLines, kindOf, kindMessage, bomOf, looksBinary, makeDecoder,
  // shared with writetools.js
  fn, str, arg, textArg, intArg, boolArg, cleanPath, checkShape, textBase, walkLinks, namesOf, rootList, codeOf,
  cutAt, safeStart, wellFormed, fmtSize, fmtNum, plural, ok, fail, failure,
  OUTSIDE_MSG, APP_DATA_MSG, PRIVATE_MSG,
};
