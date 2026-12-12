"use strict";
// The write tools: write_file (create or replace a text file) and edit_file (replace text in
// one). They work only inside folders the user marked as writable in Settings, and they run
// in the same worker thread as the read tools (filetools-worker.js).
//
// The path rules are the read tools' (filetools.js): the Windows name checks, the folder
// check by text, links followed only when they stay inside the folders, private files
// (keys, .env, password stores) never touched, and the app's own data folder never touched.
// Every check on the path, by its text and by its real path, is done before anything about
// the file (its size, its text) is looked at, so a refused full path gets the same answer
// whether or not the file is there. (A relative path first finds its folder the way read_file
// does, by where the file exists, so like read_file it can land in another folder.) On top of
// that:
//  - the chosen folder that holds the file decides: the innermost one around it (by real
//    path; folders may be nested) must be writable (opts.writable). A read-only chosen folder
//    that is missing now (deleted or renamed) is not made again by a write. A relative path is
//    looked up the way the read tools do it: the first chosen folder where it exists, otherwise
//    the first writable folder;
//  - a link or junction at the end of the path is refused, whether or not what it leads to
//    exists (Windows follows one even when it creates a new file), so nothing is written
//    through one; an existing file is checked and written by its real name, so another name
//    for it (an 8.3 short name such as CREDEN~1.JSO, or the name typed in another case) is
//    checked as the file it opens, and the file keeps its name;
//  - only text: a name such as .pdf, .docx or .exe is refused, and so is a file whose bytes
//    look binary (a NUL byte anywhere in a file without a BOM, not only in its first 8 KB);
//  - not what runs by itself: a Git hook (also in .husky and .githooks), Git's configuration
//    (also in a Git folder with another name, and a .git link file), a shell or PowerShell
//    profile, a VS Code task, settings or launch file, a dev container file and a file in a
//    Startup folder are refused (codeBearingOf, filetools.js gitDirCode), whatever the
//    approval says; a script (.bat, .ps1, .sh, ...) is written, and its card says it can run code;
//  - before a file is replaced or edited, the original is copied to the app's backup folder
//    (opts.backupDir), and the result says where;
//  - an existing file is replaced in one step (written next to it, then renamed over it), so
//    a stopped or failed write leaves the old file whole. On Windows the new copy starts as a
//    copy of the old file, so it keeps its attributes (Hidden, System) and its alternate data
//    streams (such as the mark of a file that came from the internet); elsewhere (on macOS too) it
//    is a new file that keeps the old file's permission bits, and nothing else of the old one: on a
//    Mac the extended attributes (Finder tags, the quarantine mark, where the file was downloaded
//    from) and the ACL are not carried over, because Node's copyFile does not copy them there
//    (libuv has no copyfile(3) or clonefile call, and COPYFILE_FICLONE does nothing on macOS).
//    A new file is created exclusively. A write that fails removes
//    its temporary file, a new file it wrote only partly (only while the name is still that
//    file: never a link, a folder or someone else's file), and the folders it made;
//  - a file keeps its encoding (UTF-8 with or without BOM, UTF-16, Windows-1252) and its line
//    ends; an edit refuses a file whose bytes would not come back the same, since saving it
//    would change bytes outside the edit;
//  - "check" mode does all of the above except writing, and returns what the approval card
//    shows (card) plus the file's path and state (expect); "run" mode with that expect refuses
//    to write when the target or the file changed after the user saw the card;
//  - in "run" mode opts.onCommit() is called once, just before the first change to the disk
//    (a folder, the backup, the temporary or new file), so the caller knows that from then on
//    stopping the run could leave something half done.

const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const ft = require("./filetools");
const officeWrite = require("./officewrite");

const { ToolError, fn, str, arg, boolArg, fmtSize, fmtNum, plural, ok, fail, failure, wellFormed } = ft;

const WRITE_LIMITS = {
  contentChars: 1000000,   // the text of one write_file call
  editTextChars: 200000,   // old_text and new_text of one edit_file call
  editFileBytes: 8 << 20,  // edit_file reads the whole file; write_file reads a file this size whole to tell its encoding
  replaceFileBytes: 200 << 20, // write_file does not replace (and back up) a larger file
  previewChars: 4000,      // the start of the new text shown on the approval card
  diffLines: 120,          // lines of an edit shown on the card
  diffFileBytes: 1 << 20,  // write_file shows what changes (a diff) in a file up to this size...
  diffCells: 4000000,      // ...when the changed middle is at most this many lines by this many
  shownLines: 30,          // lines of an edit shown to the model afterwards
};
const HEAD_BYTES = 64 * 1024; // the start of a larger file, for its BOM and line ends

const WRITE_TOOL_DEFS = [
  fn("write_file",
    "Create a text file, or replace a whole file, in a folder the user lets you write to. Missing folders on the " +
      "way are created. To change part of an existing file, use edit_file instead.",
    {
      path: str("File to write: a full path, or a path relative to the chosen folders (the first folder where it " +
        "already exists, otherwise the first writable folder)."),
      content: str("The complete text of the file."),
      overwrite: { type: "boolean", description: "Replace the file if it already exists. Default: false." },
    },
    ["path", "content"]),
  fn("edit_file",
    "Replace text in an existing text file in a folder the user lets you write to. old_text must match the file " +
      "exactly, including spaces and line breaks, and must occur once unless replace_all is true. Read the file first.",
    {
      path: str("File to change: a full path, or a path relative to the chosen folders (the first folder where it " +
        "exists, as read_file finds it)."),
      old_text: str("The exact text to replace, as it is in the file."),
      new_text: str("The text to put in its place. Empty to delete old_text."),
      replace_all: { type: "boolean", description: "Replace every occurrence of old_text. Default: false." },
    },
    ["path", "old_text", "new_text"]),
  fn("write_docx",
    "Create a .docx (Word) document from text, or replace one, in a folder the user lets you write to. Missing " +
      "folders on the way are created. Lines become paragraphs; blank lines end a paragraph; lines starting with " +
      "#, ## or ### become Heading 1-3; \"- \" makes a bullet and \"1. \" a numbered item. Formatting, images and " +
      "tables cannot be written; to read an existing document, use read_docx.",
    {
      path: str("The .docx file to write: a full path, or a path relative to the chosen folders (the first folder " +
        "where it already exists, otherwise the first writable folder)."),
      content: str("The text of the document."),
      overwrite: { type: "boolean", description: "Replace the file if it already exists. Default: false." },
    },
    ["path", "content"]),
];
// write_xlsx and write_pptx (officewrite.js, which uses this file's checks and writing).
WRITE_TOOL_DEFS.push(...officeWrite.defs(fn, str));
const WRITE_TOOL_NAMES = WRITE_TOOL_DEFS.map((t) => t.function.name);

// Other names small models use for these arguments.
const KEYS = {
  content: ["content", "contents", "text", "data", "body", "file_content", "new_content"],
  overwrite: ["overwrite", "force", "replace_existing"],
  old_text: ["old_text", "old_string", "old", "search", "find", "original", "old_str"],
  new_text: ["new_text", "new_string", "new", "replacement", "replace_with", "new_str"],
  replace_all: ["replace_all", "all", "global", "replaceAll"],
};

function pick(args, keys) {
  for (const k of keys) if (args[k] !== undefined && args[k] !== null) return args[k];
  return undefined;
}

function textValue(v, label, max, allowEmpty) {
  if (v === undefined) throw new ToolError(label + " is required.");
  if (typeof v !== "string") {
    if (typeof v === "number" || typeof v === "boolean") v = String(v);
    else throw new ToolError(label + " must be text.");
  }
  if (!allowEmpty && v === "") throw new ToolError(label + " is empty.");
  if (v.length > max) throw new ToolError(label + " is too long (" + fmtNum(v.length) + " characters; the limit is " + fmtNum(max) + ").");
  if (v.indexOf("\0") !== -1) throw new ToolError(label + " contains a NUL character; these tools write text only.");
  return v;
}

const lineCount = (s) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));

// ---------- encodings ----------

const UTF8 = { name: "utf-8", bom: false, label: "UTF-8" };
const CP1252 = { name: "windows-1252", bom: false, label: "Windows-1252" };

// Windows-1252 as the read tools decode it, reversed, so that a file read as 1252 is written
// back byte for byte.
let cp1252 = null;
function cp1252Table() {
  if (cp1252) return cp1252;
  const map = new Map();
  let dec = null;
  try { dec = new TextDecoder("windows-1252"); } catch (e) { /* small ICU: Latin-1 below */ }
  for (let b = 0; b < 256; b++) {
    const ch = dec ? dec.decode(Uint8Array.of(b)) : String.fromCharCode(b);
    if (!map.has(ch)) map.set(ch, b);
  }
  cp1252 = map;
  return map;
}

// Text as the bytes of an encoding; null when Windows-1252 cannot hold a character.
function encode(text, enc) {
  switch (enc.name) {
    case "utf-16le": return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    case "utf-16be": {
      const le = Buffer.from(text, "utf16le");
      for (let i = 0; i + 1 < le.length; i += 2) { const x = le[i]; le[i] = le[i + 1]; le[i + 1] = x; }
      return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
    }
    case "windows-1252": {
      const map = cp1252Table();
      const out = Buffer.alloc(text.length);
      for (let i = 0; i < text.length; i++) {
        const b = map.get(text[i]);
        if (b === undefined) return null;
        out[i] = b;
      }
      return out;
    }
    default: {
      const body = Buffer.from(text, "utf8");
      return enc.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
    }
  }
}

// The encoding of a file's bytes (all of them), the way the read tools decode them.
function encodingOf(buf) {
  const bom = ft.bomOf(buf);
  if (bom) {
    if (bom.enc === "utf-8") return { name: "utf-8", bom: true, label: "UTF-8 with BOM" };
    return { name: bom.enc, bom: true, label: bom.label };
  }
  const dec = ft.decodeWhole(buf);
  if (dec && dec.label === "Windows-1252") return CP1252;
  return UTF8;
}

// A NUL byte anywhere in a file without a BOM means it is not text (UTF-16 files, which are
// full of them, have a BOM here). The read tools look only at the first 8 KB, so that a log
// with a run of NULs further on (left by a crash) can still be read; but a file can be text
// at the start and binary after that (an FCS file from a flow cytometer, or a FITS image, has
// a long text header), and the write tools must not write over it or edit it as text.
const hasNul = (buf) => buf.indexOf(0) !== -1;

// A file's text and encoding for an edit, or null when it looks binary. exact is false when
// the text would not be saved as the same bytes (bytes that are not valid in the encoding,
// such as a Windows-1252 letter in a UTF-8 file with a BOM). A second BOM is kept as text.
function decodeExact(buf) {
  const bom = ft.bomOf(buf);
  let text = null;
  let enc = null;
  if (bom) {
    enc = encodingOf(buf);
    try { text = new TextDecoder(bom.enc, { ignoreBOM: true }).decode(buf.subarray(bom.skip)); } catch (e) { /* no such decoder here */ }
  }
  if (text === null) {
    if (!bom && hasNul(buf)) return null;
    const dec = ft.decodeWhole(buf);
    if (!dec) return null;
    text = dec.text;
    if (!enc) enc = dec.label === "Windows-1252" ? CP1252 : UTF8;
  }
  const back = encode(text, enc);
  return { text, enc, exact: !!back && back.equals(buf) };
}

// Reads a whole (open) file without a BOM, 1 MB at a time: { nul } when it has a NUL byte
// (it stops there), else { utf8 }: whether all of it is valid UTF-8.
async function scanBytes(fh) {
  const dec = new TextDecoder("utf-8", { fatal: true });
  const chunk = Buffer.alloc(1 << 20);
  let utf8 = true;
  const decode = (part) => {
    try {
      dec.decode(part, part ? { stream: true } : undefined);
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      utf8 = false;
    }
  };
  let pos = 0;
  for (;;) {
    const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
    if (!bytesRead) break;
    pos += bytesRead;
    const part = chunk.subarray(0, bytesRead);
    if (hasNul(part)) return { nul: true };
    if (utf8) decode(part);
  }
  if (utf8) decode();
  return { nul: false, utf8 };
}

// "crlf" when most line ends are \r\n, else "lf".
function eolOf(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > lf ? "crlf" : "lf";
}

// The line ends new text gets in a file: the file's own; for a file with none, Windows line
// ends in a batch file (cmd needs them), else the text as it is (null).
function eolFor(text, name) {
  if (text.includes("\n")) return eolOf(text);
  return /\.(bat|cmd)$/i.test(name) ? "crlf" : null;
}

const toCrlf = (s) => s.replace(/\r?\n/g, "\r\n");
const withEol = (s, eol) => (eol === "crlf" ? toCrlf(s) : eol === "lf" ? s.replace(/\r\n/g, "\n") : s);

// ---------- paths ----------

const IS_WIN = process.platform === "win32";
// filetools.js foldCase says how a platform compares names. Only Windows folds here: macOS ignores
// case too, but these two comparisons (which folder was marked writable, which file the card
// showed) guard what the user was shown, and both sides come out of the same code, so an exact
// match is enough and cannot be too lenient on a volume that tells case apart.
const sameCase = (s) => ft.foldCase(s, process.platform === "win32" ? "win32" : "linux");
const samePath = (a, b) => sameCase(path.resolve(a)) === sameCase(path.resolve(b));

// The read tools refuse only the bare device names (NUL, COM1). Windows 10 and older also
// open the device for such a name with an extension ("PRN.txt" is the printer); Windows 11
// does not, but no file needs such a name, so the write tools refuse those too.
const DEVICE_BASE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)/i;

function noWriteFolders() {
  return new ToolError("There is no folder you may write to. The user can mark a folder as writable in Settings.");
}

function outsideError(ctx) {
  const list = ctx.roots.filter((r) => r.writable).map((r) => r.path).join("; ");
  return new ToolError("That path is outside the folders you may write to: " + list + ".");
}

function kindError(name, kind) {
  const what = { pdf: "a PDF", office: "an Office document", image: "an image", media: "a sound or video file", archive: "an archive",
    iwork: "an Apple iWork document", appledouble: "a macOS metadata file" }[kind] || "a binary file";
  const tool = { docx: "write_docx", xlsx: "write_xlsx", pptx: "write_pptx" }[path.extname(name).slice(1).toLowerCase()];
  return new ToolError(name + " is " + what + ", and write_file and edit_file write text files only." +
    (tool ? " Use " + tool + " to make it." : ""));
}

// A name that one of the Office write tools may write: kind says it is a binary kind, and exts
// (the extensions that tool writes, without the dot) says it is theirs.
const officeName = (name, exts) => !!exts && exts.includes(path.extname(name).slice(1).toLowerCase());

// The sentence that says where macOS lets the user allow what it blocked (EPERM, EACCES), with a space before it; "" elsewhere.
const hintFor = (e, ctx) => { const h = ft.errorHint(e, ctx && ctx.platform); return h ? " " + h : ""; };

const binaryError = (name) => new ToolError(name + " looks like a binary file, not text, and these tools write text files only.");

// Files that make something run later (filetools.js codeBearing says what a name is). "Allow
// writing for this chat" skips the approval card, so the kind that runs by itself is not written
// at all: a Git hook, Git's configuration, a shell or PowerShell profile, a VS Code task, settings
// or launch file, a dev container file, a file in a Startup folder. A change there runs outside this app, and no review of the project
// looks at it. A script (.bat, .ps1, .sh, ...) is written like any text, and its card says that
// it can run code. Of the paths given (the name as typed, and where it really is) the worst counts.
function codeBearingOf(ctx, ...paths) {
  let found = null;
  for (const p of paths) {
    const c = ft.codeBearing(p, ctx && ctx.platform);
    if (c && (!found || c.kind === "autorun")) found = c;
  }
  return found;
}

function refuseAutorun(code, file) {
  if (!code || code.kind !== "autorun") return;
  throw new ToolError(file + " is " + code.reason + ", so these tools do not write it: a change there runs later, outside this app, " +
    "and nobody reviews it. Nothing was written. The user can make the change themselves.");
}

// The card's first line for a script.
const codeWarning = (code) => (code && code.kind === "script" ? "This file can run code: " + code.reason + ". Read the text below before you allow it." : null);

// Marks each chosen folder writable or not (opts.writable). Without it (undefined) every
// folder is writable; anything else that is not a list (null, a single path) counts as an
// empty list, so a mistake in the options never makes more folders writable.
// prepareContext leaves out the chosen folders that are missing now; they are kept here as
// ctx.gone ({ path, where, writable }), so that a write does not make a read-only one again.
// A chosen folder that prepareContext left out with a note (ctx.skipped: it did not answer, it
// cannot be opened, it is a private folder) is not looked at again here: the look is a realpath
// that is not given up on, and on a share that does not answer it would hold up the write the
// way prepareContext no longer does.
async function markWritable(ctx, o) {
  const writable = o.writable;
  const left = new Set((ctx.skipped || []).map((s) => sameCase(path.resolve(String(s.path)))));
  const named = new Set();
  const reals = new Set();
  for (const w of Array.isArray(writable) ? writable : []) {
    if (typeof w !== "string" || !path.isAbsolute(w)) continue;
    named.add(sameCase(path.resolve(w)));
    if (left.has(sameCase(path.resolve(w)))) continue;
    try { reals.add(await fsp.realpath(w)); } catch (e) { /* gone */ }
  }
  const may = (p, real) => writable === undefined || named.has(sameCase(p)) || (!!real && reals.has(real));
  for (const r of ctx.roots) r.writable = may(r.path, r.real);
  ctx.gone = [];
  for (const p of Array.isArray(o.roots) ? o.roots : []) {
    if (typeof p !== "string" || !path.isAbsolute(p)) continue;
    const abs = path.resolve(p);
    if (ctx.roots.some((r) => r.path === abs) || left.has(sameCase(abs))) continue;
    // null: it is there, but left out for another reason (a file, the app's data, a second
    // name for a folder in the list).
    const where = await whereItWouldBe(abs);
    if (where) ctx.gone.push({ path: abs, where, writable: may(abs, null) });
  }
}

// Where a missing folder would be: the real path of the nearest folder above it that exists,
// then the names below that. null when the folder is there.
async function whereItWouldBe(p) {
  const names = [];
  let probe = p;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      return names.length ? path.join(real, ...names) : null;
    } catch (e) { /* not there */ }
    const up = path.dirname(probe);
    if (up === probe) return p;
    names.unshift(path.basename(probe));
    probe = up;
  }
}

// The innermost chosen folder that holds a real path, or null.
async function innermostRoot(real, ctx) {
  let best = null;
  for (const r of ctx.roots) {
    if ((!best || r.real.length > best.real.length) && (await ft.insideRoot(real, r))) best = r;
  }
  return best;
}

const readOnlyError = (folder, more) => new ToolError("The folder " + folder + " is read-only for the model: \"Can write\" is off " +
  "for it in Settings." + more + " Nothing was written.");

// Whether the file may be written: the innermost chosen folder around it decides, so a folder
// left read-only stays read-only inside a writable one. That holds for a read-only chosen
// folder that is missing now too, by where it would be, so a write does not make it again.
async function checkWritable(target, ctx) {
  const r = await innermostRoot(target, ctx);
  if (!r) throw new ToolError(ft.OUTSIDE_MSG);
  const gone = (ctx.gone || []).find((g) => !g.writable && ft.isInside(target, g.where) && !ft.isInside(r.real, g.where));
  if (gone) throw readOnlyError(gone.path, " It is missing now, and these tools do not make it again.");
  if (!r.writable) throw readOnlyError(r.path, "");
}

// A folder's real path must be inside a chosen folder, not in the app's own data, and not in
// a private folder.
async function checkRealFolder(real, ctx) {
  const root = await ft.rootOf(real, ctx);
  if (!root) throw new ToolError(ft.OUTSIDE_MSG);
  if (ctx.denyDirs.some((d) => ft.isInside(real, d))) throw new ToolError(ft.APP_DATA_MSG);
  const rel = path.relative(root.real, real);
  if (rel && rel.split(path.sep).some((n, i, all) => ft.isPrivateName(n, true, path.join(root.real, ...all.slice(0, i)), ctx.platform))) throw new ToolError(ft.PRIVATE_MSG);
}

// The nearest folder on the way to dir that exists, checked by its real path, and the names
// below it that are still to be made: { real, missing }. Nothing is created here, so nothing
// is ever created in a place that is refused.
async function nearestFolder(dir, ctx) {
  const missing = [];
  let probe = dir;
  let dangling = null;
  let real;
  for (;;) {
    try {
      real = await fsp.realpath(probe);
      break;
    } catch (e) {
      if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) {
        throw new ToolError("Cannot open the folder " + probe + " (" + ft.codeOf(e) + ")." + hintFor(e, ctx));
      }
      // A name that is there but leads nowhere is a link or junction whose folder is gone.
      if (!dangling) {
        try { await fsp.lstat(probe); dangling = probe; } catch (e2) { /* not there yet */ }
      }
      const up = path.dirname(probe);
      if (up === probe) throw new ToolError("Cannot open the folder " + dir + " (" + ft.codeOf(e) + ").");
      missing.unshift(path.basename(probe));
      probe = up;
    }
  }
  // The folder above is checked first, so that a refused place (outside, the app's data, a
  // private folder) gets the same refusal whatever is in it.
  await checkRealFolder(real, ctx);
  let st;
  try { st = await fsp.stat(real); } catch (e) { throw new ToolError("Cannot open the folder " + real + " (" + ft.codeOf(e) + ")." + hintFor(e, ctx)); }
  if (!st.isDirectory()) {
    if (ft.isPrivateName(path.basename(real), false, undefined, ctx.platform)) throw new ToolError(ft.PRIVATE_MSG);
    throw new ToolError(real + " is a file, not a folder, so nothing can be written inside it.");
  }
  // The write could not make a folder there, so say so now, not after the user said yes.
  if (dangling) throw new ToolError(dangling + " is a link or junction to a folder that does not exist, so nothing can be written in it.");
  return { real, missing };
}

// Makes the missing folders, one at a time; returns the ones made, so that a write that fails
// can remove them again.
async function makeFolders(folder) {
  const made = [];
  let cur = folder.real;
  try {
    for (const n of folder.missing) {
      cur = path.join(cur, n);
      try {
        await fsp.mkdir(cur);
        made.push(cur);
      } catch (e) {
        if (!e || e.code !== "EEXIST") throw e; // made meanwhile: it is checked by its real path afterwards
      }
    }
  } catch (e) {
    await removeFolders(made);
    throw new ToolError("Cannot create the folder " + cur + " (" + ft.codeOf(e) + "). Nothing was written.");
  }
  return made;
}

// The folders a write made, innermost first, as long as they are empty.
async function removeFolders(made) {
  for (let i = made.length - 1; i >= 0; i--) {
    try { await fsp.rmdir(made[i]); } catch (e) { return; }
  }
}

// A relative path is looked up the way the read tools do it: the first chosen folder, in the
// list's order, where it exists; otherwise the first writable folder.
async function pickPath(p, ctx) {
  if (path.isAbsolute(p)) return path.resolve(p);
  let fallback = null;
  for (const r of ctx.roots) {
    const abs = path.resolve(r.real, p);
    if (!ft.textBase(abs, ctx)) continue;
    if (!fallback && r.writable) fallback = abs;
    let state = null;
    try {
      ft.checkShape(abs, ctx.platform);
      state = await ft.walkLinks(abs, ctx);
    } catch (e) { /* refused below, with the reason */ }
    if (state === "ok") return abs;
  }
  return fallback || path.resolve(ctx.roots.find((r) => r.writable).real, p);
}

// On a Mac's case-insensitive volume a file is also opened by its name in another letter case, or with
// an accent written in the other Unicode form, and realpath may give the name as it was typed. The folder
// lists the name the file is kept under: that name is the file's own (a replace puts the new bytes under
// the old name, so nothing is renamed, which a Git folder would show as a change). Only when exactly one
// name of the folder is that name; otherwise the path is kept as it is. The folder above it is not looked
// at: the checks have been made on its real path.
async function storedName(real) {
  const dir = path.dirname(real);
  const base = path.basename(real);
  let names;
  try { names = await fsp.readdir(dir); } catch (e) { return real; }
  if (names.includes(base)) return real;
  const want = ft.foldCase(base, "darwin");
  const hits = names.filter((n) => ft.foldCase(n, "darwin") === want);
  return hits.length === 1 ? path.join(dir, hits[0]) : real;
}

// Turns a path from the model into the file to write, after every check on the path and
// without writing anything. Returns { target, name, st, folder, code }: the file's real path (for a
// new file, the real path of the nearest existing folder, then the names still to make), its
// name, the lstat of an existing file (or null), the nearest existing folder, and what
// filetools.js codeBearing says of the file (null, or { kind: "script", reason }: a file that
// runs by itself is refused here).
// exts is for the tools that write one kind of binary file (write_xlsx: ["xlsx"]): the name must
// end in one of them, and it then passes the check that refuses binary kinds.
async function resolveForWrite(input, ctx, exts) {
  const p = ft.cleanPath(input);
  if (!p) throw new ToolError("A path is needed.");
  // path.resolve would drop a separator (or a "." or "..") at the end, and "notes\" would
  // become a file called notes.
  if (/[\\/]$/.test(p) || /(^|[\\/])\.\.?$/.test(p)) {
    throw new ToolError(p + " ends with a folder separator or a dot name, so it names a folder. Give the file's name at the end.");
  }
  // On a Mac /System/Volumes/Data/Users/me is /Users/me: the rest reads the short spelling, as textBase does
  // (else the three leading names shift the names counted below the chosen folder).
  const picked = await pickPath(p, ctx);
  const abs = ctx.platform === "darwin" ? ft.normalizeDataVolume(picked) : picked;
  ft.checkShape(abs, ctx.platform);
  const base = ft.textBase(abs, ctx);
  if (!base) throw outsideError(ctx);
  // The app's own data by the text first, so that the answer is the same whatever is in it.
  if (ctx.denyDirs.some((d) => ft.isInside(abs, d))) throw new ToolError(ft.APP_DATA_MSG);
  const names = ft.namesOf(abs).slice(ft.namesOf(base.text).length);
  if (!names.length) throw new ToolError(abs + (base.root.writable ? " is a folder you may write in, not a file." : " is a folder, not a file."));
  for (let i = 0; i < names.length; i++) {
    if (ft.isPrivateName(names[i], i < names.length - 1, path.join(base.text, ...names.slice(0, i)), ctx.platform)) throw new ToolError(ft.PRIVATE_MSG);
    if (IS_WIN && DEVICE_BASE.test(names[i])) {
      throw new ToolError("'" + names[i] + "' starts with a name Windows reserves for a device (CON, PRN, AUX, NUL, COM1-9, " +
        "LPT1-9), so it is not used for a file. Choose another name.");
    }
  }
  const typed = names[names.length - 1];
  // By the name as typed first, before anything about the file is looked at.
  refuseAutorun(codeBearingOf(ctx, abs), abs);
  const kind = ft.kindOf(typed, ctx.platform);
  if (exts && !officeName(typed, exts)) {
    throw new ToolError(typed + " does not end in ." + exts[0] + ". Choose a name ending in ." + exts[0] + ".");
  }
  if (kind && !officeName(typed, exts)) throw kindError(typed, kind);
  let state;
  try { state = await ft.walkLinks(abs, ctx); } catch (e) { throw new ToolError("Cannot open " + p + " (" + ft.codeOf(e) + ")." + hintFor(e, ctx)); }
  if (state === "outside") throw new ToolError(ft.OUTSIDE_MSG);

  // The folder by its real path, before anything about the file is looked at.
  const folder = await nearestFolder(path.dirname(abs), ctx);
  // Then the last name as it is, not where it leads. A link or junction there is refused
  // whether or not its target exists: Windows follows one even when it creates a new file
  // (through a junction whose folder is gone, it makes that folder, wherever it is).
  let st = null;
  try {
    st = await fsp.lstat(abs);
  } catch (e) {
    if (state === "ok" || !e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) {
      throw new ToolError("Cannot open " + p + " (" + ft.codeOf(e) + ")." + hintFor(e, ctx));
    }
  }
  if (st && st.isSymbolicLink()) throw new ToolError(abs + " is a link or junction, and these tools do not write through links.");
  let target;
  if (st) {
    // The file by its real path and real name: another name for it (an 8.3 short name, or
    // the name in another case) opens the same file.
    let real;
    try { real = await fsp.realpath(abs); } catch (e) { throw new ToolError("Cannot open " + p + " (" + ft.codeOf(e) + ")." + hintFor(e, ctx)); }
    if (ctx.platform === "darwin") real = await storedName(real);
    await checkRealFolder(path.dirname(real), ctx);
    if (ctx.denyDirs.some((d) => ft.isInside(real, d))) throw new ToolError(ft.APP_DATA_MSG);
    if (ft.isPrivateName(path.basename(real), st.isDirectory(), path.dirname(real), ctx.platform)) throw new ToolError(ft.PRIVATE_MSG);
    if (st.isDirectory()) throw new ToolError(real + " is a folder, not a file.");
    if (!st.isFile()) throw new ToolError(real + " is not a regular file.");
    const realKind = ft.kindOf(path.basename(real), ctx.platform);
    if (realKind && !officeName(path.basename(real), exts)) throw kindError(path.basename(real), realKind);
    // An existing file that is not the kind this tool writes (a link's target, another name for it).
    if (exts && !officeName(path.basename(real), exts)) {
      throw new ToolError(path.basename(real) + " does not end in ." + exts[0] + ", so it is not replaced by this tool.");
    }
    if (ft.isOnlineOnly(st, ctx.platform, path.basename(real))) {
      const off = ft.offlineHint(ctx.platform);
      throw new ToolError(real + " is " + off.where + ". " + off.fix);
    }
    target = real;
  } else {
    target = path.join(folder.real, ...folder.missing, typed);
  }
  // And by where the file really is: a folder that is a link to a hooks folder, another name for a file.
  // A Git folder with another name (a .git link file points at one) is known by what it holds.
  const code = (await ft.gitDirCode(abs, target)) || codeBearingOf(ctx, abs, target);
  refuseAutorun(code, target);
  await checkWritable(target, ctx);
  return { target, name: path.basename(target), st, folder, code };
}

// What the approval card compares against: the file the card shows, whether it exists, and
// its size and time.
const stateOf = (st) => (st ? { exists: true, size: st.size, mtimeMs: st.mtimeMs } : { exists: false });
const expectOf = (st, target) => Object.assign(stateOf(st), { path: target });

// A run writes the file its card showed, or nothing. Checked first in a run, so that a path
// that leads elsewhere now gets this answer, not one about the other file.
function checkTarget(expect, target) {
  if (!expect || typeof expect !== "object" || typeof expect.path !== "string" || !expect.path) return;
  if (!samePath(expect.path, target)) {
    throw new ToolError("The target changed after the user was asked: the card showed " + expect.path + ", but the path now leads to " +
      target + " (the folders in Settings may have changed). Nothing was written. Call the tool again if it is still wanted.");
  }
}

function checkExpect(expect, st, target) {
  if (!expect || typeof expect !== "object") return;
  checkTarget(expect, target);
  const now = stateOf(st);
  const same = now.exists === !!expect.exists &&
    (!now.exists || (now.size === expect.size && now.mtimeMs === expect.mtimeMs));
  if (!same) {
    throw new ToolError("The file changed after the user was asked (" + (now.exists ? "it was modified" : "it was removed") +
      " by something else), so nothing was written. Read it again if needed and call the tool again.");
  }
}

// An existing file, just before it is written: still the plain file that was checked.
async function checkUnchanged(target, st) {
  let st2;
  try { st2 = await fsp.lstat(target); } catch (e) { st2 = null; }
  if (!st2 || !st2.isFile() || st2.isSymbolicLink() || st2.size !== st.size || st2.mtimeMs !== st.mtimeMs) {
    throw new ToolError(target + " changed while it was being written; nothing was written.");
  }
}

// opts.onCommit, called once, just before the first change to the disk.
function committer(opts, target) {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    if (typeof opts.onCommit === "function") opts.onCommit(target);
  };
}

// ---------- writing ----------

function stamp(d) {
  const z = (n, w) => String(n).padStart(w || 2, "0");
  return {
    day: d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()),
    time: z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()) + "-" + z(d.getMilliseconds(), 3),
  };
}

// ---------- the list of backups, and putting one back ----------

// Each copy is also written as a line to backups.index.jsonl: where the copy is, and which file
// it is a copy of. The copy's own name has only the file's name, so without the line a copy
// cannot be put back where it came from. Copies made before the list existed are not in it.
// The list sits next to the backup folder, not in it: the folder holds day folders only.
const indexFile = (backupDir) => path.join(path.dirname(backupDir), path.basename(backupDir) + ".index.jsonl");
const INDEX_TAIL_BYTES = 4 << 20; // only the end of a long list is read

async function recordBackup(backupDir, copy, original) {
  try {
    const st = await fsp.stat(copy);
    const line = JSON.stringify({ t: Date.now(), backup: copy, original, size: st.size }) + "\n";
    await fsp.appendFile(indexFile(backupDir), line, process.platform === "darwin" ? { encoding: "utf8", mode: 0o600 } : "utf8");
  } catch (e) { /* the copy is made; only the way back is lost */ }
}

// The copies that are still there, newest first: { backup, original, t, size }.
async function listBackups(backupDir, limit) {
  let text = "";
  try {
    const fh = await fsp.open(indexFile(backupDir), "r");
    try {
      const { size } = await fh.stat();
      const from = Math.max(0, size - INDEX_TAIL_BYTES);
      const buf = Buffer.alloc(size - from);
      await fh.read(buf, 0, buf.length, from);
      text = buf.toString("utf8");
      if (from > 0) text = text.slice(text.indexOf("\n") + 1); // the first line may be cut
    } finally { await fh.close(); }
  } catch (e) { return []; }
  const rows = [];
  const seen = new Set();
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && rows.length < (limit || 200); i--) {
    let r;
    try { r = JSON.parse(lines[i]); } catch (e) { continue; }
    if (!r || typeof r.backup !== "string" || typeof r.original !== "string" || seen.has(r.backup)) continue;
    // Only what is inside the backup folder counts, whatever the list says.
    const rel = path.relative(backupDir, r.backup);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    seen.add(r.backup);
    try { if (!(await fsp.stat(r.backup)).isFile()) continue; } catch (e) { continue; }
    rows.push({ backup: r.backup, original: r.original, t: Number(r.t) || 0, size: Number(r.size) || 0 });
  }
  return rows;
}

// Puts a copy back where it came from. The file that is there now is copied first, so that a
// restore can be undone the same way. The page's request names only a copy from the list.
async function restoreBackup(backupDir, copy) {
  const row = (await listBackups(backupDir, 100000)).find((r) => r.backup === copy);
  if (!row) throw new ToolError("That backup is not in the list any more.");
  const target = row.original;
  if (!path.isAbsolute(target)) throw new ToolError("The backup does not say where the file was.");
  let dirOk = false;
  try { dirOk = (await fsp.stat(path.dirname(target))).isDirectory(); } catch (e) { /* missing */ }
  if (!dirOk) throw new ToolError("The folder " + path.dirname(target) + " is not there any more, so the file cannot be put back.");
  let saved = null;
  let st = null;
  try {
    st = await fsp.lstat(target);
  } catch (e) {
    // Only a file that is not there is restored as a new file. Any other failure (a share that blinks)
    // says nothing about the file, and it must not be replaced without its backup.
    if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) {
      throw new ToolError("Cannot look at " + target + " (" + ft.codeOf(e) + "), so it was not replaced.");
    }
  }
  if (st) {
    if (!st.isFile() || st.isSymbolicLink()) throw new ToolError(target + " is not a plain file, so it was not replaced.");
    saved = await backup(target, backupDir, true);
  }
  const tmp = target + ".restore-" + process.pid + ".tmp";
  try {
    await fsp.copyFile(copy, tmp);
    await fsp.rename(tmp, target);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    // The file was not changed, so the copy of it is not a version that was replaced.
    if (saved) await fsp.unlink(saved).catch(() => {});
    throw new ToolError("The file could not be put back (" + (e.code || e.message) + ").");
  }
  if (saved) await recordBackup(backupDir, saved, target);
  return { restored: target, previous: saved };
}

// Copies the file about to be replaced into the backup folder; returns the copy's path. The
// copy is written to the list of backups (recordBackup) here, unless the caller does it: a
// caller whose replace may still fail records the copy only once the file is replaced, so that
// the list has no row for a version that was never replaced.
async function backup(file, backupDir, later) {
  if (!backupDir) return null;
  const s = stamp(new Date());
  const dir = path.join(backupDir, s.day);
  // On a Mac the folders of the copies are for their owner alone (a copy may be of a private file, and a
  // Time Machine disk or a sync folder would show it to others); elsewhere nothing is asked of the system.
  await fsp.mkdir(dir, process.platform === "darwin" ? { recursive: true, mode: 0o700 } : { recursive: true });
  const name = path.basename(file);
  for (let n = 0; n < 50; n++) {
    const dest = path.join(dir, s.time + (n ? "-" + n : "") + "-" + name);
    try {
      await fsp.copyFile(file, dest, fs.constants.COPYFILE_EXCL);
      if (!later) await recordBackup(backupDir, dest, file);
      return dest;
    } catch (e) {
      if (!e || e.code !== "EEXIST") {
        // A copy that stopped part way (a full disk) is not a backup: remove it.
        await fsp.unlink(dest).catch(() => {});
        throw e;
      }
    }
  }
  throw new Error("no free backup name");
}

// Why a write failed, and what state it left the file in: "replace" (the old file is as it
// was), "create" (no file was made) or "partial" (a new file that could not be removed again).
function writeError(e, file, state, left, platform = process.platform) {
  const code = ft.codeOf(e);
  if (code === "EEXIST" && state === "create") {
    return new ToolError(file + " appeared while it was being written, so it was left alone. Call the tool again.");
  }
  let msg;
  if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
    const who = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "The system";
    msg = who + " did not allow writing " + file + " (" + code + "). It may be " + (platform === "darwin" ? "locked in Finder, " : "") +
      "open in another program, read-only, or in a protected folder.";
    if (platform === "darwin" && ft.errorHint(e, platform)) msg += " " + ft.errorHint(e, platform);
  } else if (code === "ENOSPC") {
    msg = "The disk is full, so " + file + " could not be written.";
  } else {
    msg = "Writing " + file + " failed (" + code + ").";
  }
  if (state === "replace") msg += " The file was not changed.";
  else if (state === "create") msg += " No file was created.";
  else if (state === "partial") msg += " The new file may be incomplete: check it before using it.";
  for (const f of left || []) msg += " A temporary file was left at " + f + "; it can be deleted.";
  return new ToolError(msg);
}

// Removes a file; true when it is gone.
async function removeFile(f) {
  try {
    await fsp.unlink(f);
    return true;
  } catch (e) {
    return !!e && e.code === "ENOENT";
  }
}

// Whether a name is a plain file now (lstat: not a link or junction, and not a folder).
async function isPlainFile(p) {
  try {
    return (await fsp.lstat(p)).isFile();
  } catch (e) {
    return false;
  }
}

// Removes the new file a failed create made, by its name, but only while the name is still
// that file (lstat: a plain file with the ID of the file that was opened): never a link or
// junction, a folder, or a file someone else put there. True when no file of this write is
// left at the name.
async function removeCreated(target, id) {
  let st;
  try {
    st = await fsp.lstat(target, { bigint: true });
  } catch (e) {
    return !!e && e.code === "ENOENT";
  }
  if (!id || !st.isFile() || st.dev !== id.dev || st.ino !== id.ino) return false;
  return removeFile(target);
}

// A new file: created exclusively, so a file that appears meanwhile is never overwritten.
// Windows follows a link or junction at the name even then, so nothing is written until the
// name is seen to be the plain file just made. When writing fails, what was written is
// removed again (see removeCreated).
async function createFile(target, buf) {
  let fh;
  try {
    fh = await fsp.open(target, "wx");
  } catch (e) {
    throw writeError(e, target, "create");
  }
  let id = null;
  try {
    id = await fh.stat({ bigint: true }).catch(() => null);
    if (!(await isPlainFile(target))) {
      throw new ToolError(target + " changed while it was being created (it is not a plain file now), so nothing was written to it. " +
        "If it is a link or junction now, an empty file or folder may have been made where it leads.");
    }
    await fh.writeFile(buf);
    await fh.close();
  } catch (e) {
    await fh.close().catch(() => {});
    if (e instanceof ToolError) throw e;
    throw writeError(e, target, (await removeCreated(target, id)) ? "create" : "partial");
  }
}

const tmpNameFor = (target) =>
  path.join(path.dirname(target), "." + path.basename(target) + "." + crypto.randomBytes(4).toString("hex") + ".tmp");

// On Windows: a copy of the old file, opened and emptied, to write the new bytes into, so that
// the file keeps its attributes and alternate data streams; null when it cannot be made (the
// file is read-only, or another program holds it). Not on macOS: there copyFile makes a plain
// byte copy (no clone, no extended attributes, no ACL), so a copy would only cost a read and a
// write of the whole old file before it is emptied.
async function openCopy(target, tmp, ours) {
  let fh = null;
  try {
    await fsp.copyFile(target, tmp, fs.constants.COPYFILE_EXCL);
    ours.push(tmp);
    fh = await fsp.open(tmp, "r+");
    await fh.truncate(0);
    return fh;
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    if (ours.includes(tmp) && (await removeFile(tmp))) ours.splice(ours.indexOf(tmp), 1);
    return null;
  }
}

// An existing file: the new bytes go to a temporary file next to it, which is then renamed
// over it, so the file is never half written. When that fails, the temporary file is removed
// and the old file is as it was. The platform is read when this is called (it words a failure for
// the system it happened on).
async function replaceFile(target, buf, st, platform = process.platform) {
  const ours = []; // temporary files of this write that exist
  let fh = null;
  let tmp = null;
  try {
    if (IS_WIN) fh = await openCopy(target, (tmp = tmpNameFor(target)), ours);
    if (!fh) {
      tmp = tmpNameFor(target);
      fh = IS_WIN ? await fsp.open(tmp, "wx") : await fsp.open(tmp, "wx", st.mode & 0o777);
      ours.push(tmp);
      if (!IS_WIN) await fh.chmod(st.mode & 0o777).catch(() => {});
    }
    await fh.writeFile(buf);
    // (on macOS fsync does not ask the drive to empty its own cache, as F_FULLFSYNC would; the
    // rename after it still keeps a power cut from leaving an empty or half written file)
    await fh.sync().catch(() => {});
    await fh.close();
    fh = null;
    await fsp.rename(tmp, target);
    ours.splice(ours.indexOf(tmp), 1);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    const left = [];
    for (const f of ours) if (!(await removeFile(f))) left.push(f);
    throw writeError(e, target, "replace", left, platform);
  }
}

// Backs up an existing file and replaces it (run mode, after the commit); returns where the
// backup copy is.
async function backupAndReplace(target, buf, st, backupDir) {
  let saved;
  try {
    saved = await backup(target, backupDir, true);
  } catch (e) {
    throw new ToolError("The backup copy of " + target + " could not be made (" + ft.codeOf(e) + "), so nothing was written.");
  }
  try {
    await replaceFile(target, buf, st);
  } catch (e) {
    // The file was not changed, so the copy of it is not a version that was replaced: no copy
    // and no row in the list of replaced files for it, however often the model tries again.
    if (saved) await fsp.unlink(saved).catch(() => {});
    throw e;
  }
  if (saved) await recordBackup(backupDir, saved, target);
  return saved;
}

// Writes buf as the file t names (from resolveForWrite): a new file, with the folders it needs,
// or a replacement of the existing one after a backup. Run mode only, after the user agreed to
// the card: it first checks that nothing changed since (opts.expect), and calls opts.onCommit
// just before the first change to the disk. Returns { target, saved }: where the file is (its
// real path, after the folders were made) and where the backup copy is (null for a new file).
async function saveBytes(t, buf, ctx, opts) {
  checkExpect(opts.expect, t.st, t.target);
  const commit = committer(opts, t.target);
  let target = t.target;
  let saved = null;
  if (t.st) {
    await checkUnchanged(target, t.st);
    commit();
    saved = await backupAndReplace(target, buf, t.st, opts.backupDir);
  } else {
    let made = [];
    if (t.folder.missing.length) {
      commit();
      made = await makeFolders(t.folder);
      // The folders exist now: they must be the ones the checks were for.
      try {
        const real = await fsp.realpath(path.dirname(target));
        await checkRealFolder(real, ctx);
        if (!samePath(path.join(real, t.name), target)) {
          throw new ToolError("The folder " + path.dirname(target) + " changed while it was being made, so nothing was written.");
        }
        await checkWritable(path.join(real, t.name), ctx);
        target = path.join(real, t.name);
      } catch (e) {
        await removeFolders(made);
        throw e instanceof ToolError ? e : new ToolError("Cannot open the folder " + path.dirname(target) + " (" + ft.codeOf(e) + "). Nothing was written.");
      }
    }
    commit();
    try {
      await createFile(target, buf);
    } catch (e) {
      await removeFolders(made);
      throw e;
    }
  }
  return { target, saved };
}

// ---------- write_file ----------

// An existing file's encoding and line ends, for write_file. A file up to 8 MB is read whole.
// Of a larger one, the first 64 KB give the BOM and the line ends, and without a BOM all of
// it is read, 1 MB at a time, to tell UTF-8 from Windows-1252 and to look for NUL bytes.
// Throws for a file that looks binary: a NUL anywhere in a file without a BOM (see hasNul).
async function formatOf(file, size, name) {
  if (size <= WRITE_LIMITS.editFileBytes) {
    const buf = await fsp.readFile(file);
    if (!ft.bomOf(buf) && hasNul(buf)) throw binaryError(name);
    const dec = ft.decodeWhole(buf);
    return { enc: encodingOf(buf), eol: eolFor(dec ? dec.text : "", name) };
  }
  const fh = await fsp.open(file, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const h = head.subarray(0, bytesRead);
    const bom = ft.bomOf(h);
    let text = "";
    if (!bom) text = h.toString("latin1");
    else try { text = new TextDecoder(bom.enc).decode(h.subarray(bom.skip), { stream: true }); } catch (e) { /* line ends unknown */ }
    const eol = eolFor(text, name);
    if (bom) return { enc: encodingOf(h), eol };
    const scan = await scanBytes(fh);
    if (scan.nul) throw binaryError(name);
    return { enc: scan.utf8 ? UTF8 : CP1252, eol };
  } finally {
    await fh.close();
  }
}

async function writeFileTool(args, ctx, opts) {
  const t = await resolveForWrite(arg(args, "path"), ctx);
  if (opts.mode !== "check") checkTarget(opts.expect, t.target);
  const content = textValue(pick(args, KEYS.content), "content", WRITE_LIMITS.contentChars, true);
  const overwrite = boolArg(pick(args, KEYS.overwrite));
  if (t.st && !overwrite) {
    throw new ToolError("The file " + t.target + " already exists (" + fmtSize(t.st.size) + "). To replace all of it, call write_file " +
      "again with overwrite: true; to change part of it, use edit_file.");
  }
  if (t.st && t.st.size > WRITE_LIMITS.replaceFileBytes) {
    throw new ToolError(t.target + " is " + fmtSize(t.st.size) + ", too large to replace with write_file.");
  }

  // The new bytes: an existing file keeps its encoding and line ends; a new file is UTF-8,
  // with Windows line ends for batch files, which need them.
  let enc = UTF8;
  let eol = eolFor("", t.name);
  let was = null;
  if (t.st) {
    const f = await formatOf(t.target, t.st.size, t.name);
    enc = f.enc;
    eol = f.eol;
    was = enc.label;
  }
  const text = withEol(content, eol);
  let buf = encode(text, enc);
  let note = "";
  const warnings = [];
  const runs = codeWarning(t.code);
  if (runs) warnings.push(runs);
  if (!buf) {
    note = " It was saved as UTF-8, because the text has characters that Windows-1252 cannot hold.";
    warnings.push("The file is Windows-1252 now. It will be saved as UTF-8, because the new text has characters that Windows-1252 cannot hold.");
    enc = UTF8;
    buf = encode(text, enc);
  }

  const action = t.st ? "Replace" : "Create";
  const card = {
    tool: "write_file",
    action,
    path: t.target,
    exists: !!t.st,
    oldSize: t.st ? t.st.size : 0,
    newSize: buf.length,
    newLines: lineCount(content),
    encoding: enc.label,
    preview: ft.cutAt(content, WRITE_LIMITS.previewChars),
    previewCut: content.length > WRITE_LIMITS.previewChars ? content.length - ft.cutAt(content, WRITE_LIMITS.previewChars).length : 0,
  };
  if (was) card.oldEncoding = was;
  if (t.folder.missing.length) card.newFolders = true;
  if (warnings.length) card.warnings = warnings;
  if (opts.mode === "check") {
    // A file that is replaced shows what changes in it, not only the new text.
    if (t.st && t.st.size <= WRITE_LIMITS.diffFileBytes) {
      try {
        const dec = decodeExact(await fsp.readFile(t.target));
        if (dec) {
          const d = replaceDiff(dec.text, text);
          const longLines = d.longLines;
          delete d.longLines;
          Object.assign(card, d);
          // The card says what it leaves out: lines that did not fit, and lines cut short.
          const more = [];
          if (d.diffCut || d.diffCutRemoved || d.diffCutAdded) more.push(CUT_ROWS_WARNING);
          if (longLines) more.push(CUT_LINES_WARNING);
          if (more.length) card.warnings = (card.warnings || []).concat(more);
        }
      } catch (e) { /* no diff: the card shows the new text */ }
    }
    return Object.assign(ok("", action + " " + t.name), { card, expect: expectOf(t.st, t.target) });
  }

  const { target, saved } = await saveBytes(t, buf, ctx, opts);
  const what = (t.st ? "Replaced " : "Created ") + target + " (" + fmtSize(buf.length) + ", " + plural(lineCount(content), "line") + ", " + enc.label + ").";
  const text2 = what + note + (saved ? "\nThe previous version was saved as " + saved + "." : "");
  return ok(text2, (t.st ? "Replaced " : "Created ") + path.basename(target) + " (" + fmtSize(buf.length) + ")");
}

// ---------- edit_file ----------

// Where each occurrence starts.
function occurrences(text, needle) {
  const at = [];
  let i = text.indexOf(needle);
  while (i !== -1) {
    at.push(i);
    i = text.indexOf(needle, i + needle.length);
  }
  return at;
}

// Where old_text occurs, as [start, end) in text. A line end in old_text (\n or \r\n) matches
// either kind in the file, since read_file shows lines without their \r, and a match takes a
// Windows line end whole: it never starts or ends between its \r and its \n.
function findAll(text, oldText) {
  const needle = oldText.replace(/\r\n/g, "\n");
  if (!text.includes("\r\n")) return occurrences(text, needle).map((i) => [i, i + needle.length]);
  // The text with each \r\n as \n, and where the \n of each one is in it.
  const norm = text.replace(/\r\n/g, "\n");
  const pairs = [];
  for (let i = text.indexOf("\r\n"), k = 0; i !== -1; i = text.indexOf("\r\n", i + 2), k++) pairs.push(i - k);
  // A place in norm, back in text: one more for each \r\n before it.
  const back = (k) => {
    let lo = 0;
    let hi = pairs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[mid] < k) lo = mid + 1; else hi = mid;
    }
    return k + lo;
  };
  return occurrences(norm, needle).map((i) => [back(i), back(i + needle.length)]);
}

const lineAt = (text, i) => text.slice(0, i).split("\n").length;

const UTF8_WARNING = "The whole file will be saved as UTF-8 (it is Windows-1252 now), because the new text has characters that " +
  "Windows-1252 cannot hold. Accented letters and symbols elsewhere in it are then stored differently, and programs that " +
  "expect Windows-1252 may show them wrongly.";

async function editFileTool(args, ctx, opts) {
  const t = await resolveForWrite(arg(args, "path"), ctx);
  if (opts.mode !== "check") checkTarget(opts.expect, t.target);
  if (!t.st) throw new ToolError("Not found: " + t.target + ". edit_file changes existing files; use write_file to create one.");
  const oldText = textValue(pick(args, KEYS.old_text), "old_text", WRITE_LIMITS.editTextChars, false);
  const newText = textValue(pick(args, KEYS.new_text), "new_text", WRITE_LIMITS.editTextChars, true);
  const all = boolArg(pick(args, KEYS.replace_all));
  const same = "old_text and new_text are the same, so there is nothing to change.";
  if (oldText.replace(/\r\n/g, "\n") === newText.replace(/\r\n/g, "\n")) throw new ToolError(same);
  if (t.st.size > WRITE_LIMITS.editFileBytes) {
    throw new ToolError(t.target + " is " + fmtSize(t.st.size) + "; edit_file works on files up to " + fmtSize(WRITE_LIMITS.editFileBytes) + ".");
  }

  const buf = await fsp.readFile(t.target);
  const dec = decodeExact(buf);
  if (!dec) throw new ToolError(t.name + " looks like a binary file, not text.");
  if (!dec.exact) {
    throw new ToolError(t.name + " has bytes that are not valid " + dec.enc.label + ", so saving an edit would change them too. " +
      "The file was not changed.");
  }
  const enc = dec.enc;
  const text = dec.text;

  const hits = findAll(text, oldText);
  if (!hits.length) throw new ToolError(notFoundMessage(text, oldText, t.target));
  if (hits.length > 1 && !all) {
    const lines = hits.slice(0, 10).map((h) => lineAt(text, h[0])).join(", ");
    throw new ToolError("old_text occurs " + hits.length + " times in " + t.target + " (lines " + lines + (hits.length > 10 ? ", ..." : "") +
      "). Include more of the surrounding text so that it occurs once, or set replace_all: true.");
  }
  // new_text gets the file's line ends.
  const put = withEol(newText, eolFor(text, t.name));
  const use = all ? hits : hits.slice(0, 1);
  let result = "";
  let last = 0;
  for (const [s, e] of use) {
    result += text.slice(last, s) + put;
    last = e;
  }
  result += text.slice(last);
  if (result === text) throw new ToolError(same);
  let out = encode(result, enc);
  let note = "";
  let label = enc.label;
  const warnings = [];
  const runs = codeWarning(t.code);
  if (runs) warnings.push(runs);
  if (!out) {
    out = encode(result, UTF8);
    label = "UTF-8";
    note = " The file was saved as UTF-8, because the new text has characters that Windows-1252 cannot hold.";
    warnings.push(UTF8_WARNING);
  }

  const shownDiff = diffLines(text, hits[0][0], hits[0][1], put);
  const card = {
    tool: "edit_file",
    action: "Edit",
    path: t.target,
    count: use.length,
    encoding: label,
    oldEncoding: enc.label,
    diff: shownDiff.rows,
  };
  // The card says what it leaves out: lines that did not fit (every one of them counted by a
  // marker row, on this card), and lines cut short.
  if (shownDiff.cut) {
    card.diffCut = shownDiff.cut;
    if (shownDiff.cutRemoved) card.diffCutRemoved = shownDiff.cutRemoved;
    if (shownDiff.cutAdded) card.diffCutAdded = shownDiff.cutAdded;
    warnings.push(CUT_ROWS_WARNING);
  }
  if (shownDiff.longLines) warnings.push(CUT_LINES_WARNING);
  if (warnings.length) card.warnings = warnings;
  if (opts.mode === "check") return Object.assign(ok("", "Edit " + t.name), { card, expect: expectOf(t.st, t.target) });

  checkExpect(opts.expect, t.st, t.target);
  const target = t.target;
  await checkUnchanged(target, t.st);
  committer(opts, target)();
  const saved = await backupAndReplace(target, out, t.st, opts.backupDir);

  const at = hits[0][0];
  const firstLine = lineAt(result, at);
  const shown = ft.splitLines(result).slice(Math.max(0, firstLine - 3), firstLine - 1 + Math.max(1, lineCount(put)) + 2);
  const from = Math.max(1, firstLine - 2);
  const body = shown.slice(0, WRITE_LIMITS.shownLines).map((l, k) => (from + k) + ": " + ft.cutAt(l, 2000)).join("\n");
  const text2 = "Edited " + target + ": replaced " + plural(use.length, "occurrence") + " (" + label + ")." + note +
    "\nAround the " + (use.length > 1 ? "first " : "") + "change it now reads:\n" + body +
    (saved ? "\nThe previous version was saved as " + saved + "." : "");
  return ok(text2, "Edited " + path.basename(target) + ": " + plural(use.length, "change"));
}

// Why old_text was not found, with a hint when it differs only in spaces at line ends or in
// the line numbers a model may have copied from read_file. (Line ends need no hint: \n and
// \r\n match each other.)
function notFoundMessage(text, oldText, file) {
  let msg = "old_text was not found in " + file + ".";
  const norm = (s) => s.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n");
  if (norm(text).includes(norm(oldText))) {
    msg += " It matches if spaces at the ends of lines are ignored: copy the text exactly, including trailing spaces.";
  } else if (/^\s*\d+: /m.test(oldText)) {
    msg += " It looks like it includes the line numbers that read_file adds; leave those out.";
  } else {
    msg += " Read the file again and copy the text exactly, including spaces, tabs and line breaks.";
  }
  return msg;
}

// A line for the approval card. A line longer than the card shows (CARD_LINE_CHARS) is cut,
// and the cut says so, with how many characters it left out; so the user never sees a line
// that looks whole when it is not. focus is where the line starts to differ from the one it is
// compared with: the part shown starts a little before it, so a change far into a long line
// (minified JSON, a CSV row) is on the card. Returns { text, cut }.
const CARD_LINE_CHARS = 2000;
function cardLine(s, focus) {
  s = String(s);
  if (s.length <= CARD_LINE_CHARS) return { text: s, cut: false };
  let from = focus > CARD_LINE_CHARS - 200 ? focus - 100 : 0;
  if (from > 0 && from < s.length) from = ft.safeStart(s, from);
  const part = ft.cutAt(s.slice(from), CARD_LINE_CHARS);
  const after = s.length - from - part.length;
  return {
    text: (from > 0 ? "[... " + from.toLocaleString("en-US") + " characters] " : "") + part +
      (after > 0 ? " [... " + after.toLocaleString("en-US") + " more characters]" : ""),
    cut: true,
  };
}

const CUT_LINES_WARNING = "Some lines are longer than the card can show, so only part of each is shown, with a marker " +
  "where the rest is. Open \"Arguments as sent\" to see more of it, or deny if that is not enough to decide.";
const CUT_ROWS_WARNING = "Not all of this change is shown: the card has room for only some of the lines, and a marker says " +
  "how many are not shown. Open \"Arguments as sent\" to see more of it, or deny if that is not enough to decide.";

// How many of a budget of rows each side of a change may use: all of a side that is short, and
// about half each when both are long, so that neither side is left out because the other came
// first. Returns [rows for the removed lines, rows for the added lines]; budget is at least 2.
function shareBudget(nOld, nNew, budget) {
  if (nOld + nNew <= budget) return [nOld, nNew];
  if (nOld <= budget / 2) return [nOld, budget - nOld];
  if (nNew <= budget / 2) return [budget - nNew, nNew];
  const half = Math.floor(budget / 2);
  return [half, budget - half];
}

// The first rows of a run of changed lines that fit in share rows, the last of them a marker
// that says how many lines of the run are not shown. Returns { rows, left }.
function cutRun(rows, share, what) {
  if (rows.length <= share) return { rows, left: 0 };
  const shown = rows.slice(0, Math.max(0, share - 1));
  const left = rows.length - shown.length;
  shown.push({ n: null, t: " ", text: "[... " + left.toLocaleString("en-US") + " more " + what + " lines]", marker: true });
  return { rows: shown, left };
}

// The unchanged lines beside a change: the two nearest the change are shown, and a marker row
// says how many others there are (up to four lines are all shown: a marker for one or two would
// hardly save a row). The nearest are the last of the lines before a change, the first of those
// after.
function squeezeContext(rows, nearest) {
  if (rows.length <= 4) return rows;
  const marker = { n: null, t: " ", text: "[... " + (rows.length - 2).toLocaleString("en-US") + " unchanged lines]", marker: true };
  return nearest === "last" ? [marker].concat(rows.slice(-2)) : rows.slice(0, 2).concat(marker);
}

// Where two lines first differ.
function firstDifference(a, b) {
  let c = 0;
  while (c < a.length && c < b.length && a.charCodeAt(c) === b.charCodeAt(c)) c++;
  return c;
}

// The changed lines for the approval card: a few lines before, the old lines with "-", the
// new ones with "+", a few after. start and end are where old_text is in text. Lines that are
// the same at the start and at the end of old_text and new_text (a model that quotes a block to
// change one line in it) are context, not changes: the two nearest the change are shown, and a
// marker row says how many others there are, so that the rows go to the lines that change. The
// rows are limited (WRITE_LIMITS.diffLines): when the old and the new lines do not both fit,
// each side gets about half, so that the new lines are never left out because the old ones came
// first, and a marker row says how many lines of a side are left out. Returns { rows, cut,
// cutRemoved, cutAdded, longLines }: the rows, how many lines are not shown (and how many of
// them are removed and how many added), and how many shown lines are cut short.
function diffLines(text, start, end, put) {
  const before = text.slice(0, start);
  const startLine = before.split("\n").length;
  const lineStart = before.lastIndexOf("\n") + 1;
  const lineEndAt = text.indexOf("\n", end);
  const oldBlock = text.slice(lineStart, lineEndAt === -1 ? text.length : lineEndAt);
  const newBlock = text.slice(lineStart, start) + put + text.slice(end, lineEndAt === -1 ? text.length : lineEndAt);
  const strip = (l) => (l.endsWith("\r") ? l.slice(0, -1) : l);
  const all = ft.splitLines(text);
  const olds = oldBlock.split("\n").map(strip);
  const news = newBlock.split("\n").map(strip);
  // The final newline of the file ends its last line; it does not start another, empty one. Not
  // when the edit takes that newline away (new_text does not end with one): that is a change of
  // the file, and it stays on the card as a removed empty line, as on write_file's.
  if (lineEndAt === -1 && end === text.length && text.endsWith("\n")) {
    const after = text.slice(0, start) + put;
    if (after === "" || after.endsWith("\n")) {
      if (olds.length > 1) olds.pop();
      if (news.length && news[news.length - 1] === "" && (news.length > 1 || put === "")) news.pop();
    }
  }
  // The lines that are the same at the start and at the end of both sides are not changes.
  let same = 0;
  while (same < olds.length && same < news.length && olds[same] === news[same]) same++;
  let sameEnd = 0;
  while (sameEnd < olds.length - same && sameEnd < news.length - same && olds[olds.length - 1 - sameEnd] === news[news.length - 1 - sameEnd]) sameEnd++;

  const context = (n, line) => ({ n, t: " ", text: line });
  const lead = [];
  for (let n = Math.max(1, startLine - 2); n < startLine; n++) lead.push(context(n, all[n - 1]));
  for (let k = 0; k < same; k++) lead.push(context(startLine + k, olds[k]));
  const oldEnd = startLine + olds.length - 1;
  const trail = [];
  for (let k = olds.length - sameEnd; k < olds.length; k++) trail.push(context(startLine + k, olds[k]));
  for (let n = oldEnd + 1; n <= Math.min(all.length, oldEnd + 2); n++) trail.push(context(n, all[n - 1]));
  const above = squeezeContext(lead, "last");
  const below = squeezeContext(trail, "first");

  const midOld = olds.slice(same, olds.length - sameEnd).map((l, k) => ({ n: startLine + same + k, t: "-", text: l, focus: k < news.length - same - sameEnd ? firstDifference(l, news[same + k]) : 0 }));
  const midNew = news.slice(same, news.length - sameEnd).map((l, k) => ({ n: null, t: "+", text: l, focus: k < olds.length - same - sameEnd ? firstDifference(l, olds[same + k]) : 0 }));
  // How many rows each side may use.
  const budget = Math.max(2, WRITE_LIMITS.diffLines - above.length - below.length);
  const [shareOld, shareNew] = shareBudget(midOld.length, midNew.length, budget);
  const removed = cutRun(midOld, shareOld, "removed");
  const added = cutRun(midNew, shareNew, "added");
  const out = above.concat(removed.rows, added.rows, below);
  let longLines = 0;
  const rows = out.map((d) => {
    const c = d.marker ? { text: d.text, cut: false } : cardLine(d.text, d.focus || 0);
    if (c.cut) longLines++;
    return { n: d.n, t: d.t, text: c.text };
  });
  return { rows, cut: removed.left + added.left, cutRemoved: removed.left, cutAdded: added.left, longLines };
}

// What write_file changes in a file it replaces, for the approval card: the lines that differ,
// with two lines around each change, in the shape of edit_file's diff ({ n, t, text }: the
// old line's number for " " and "-", null for "+"). The rows are limited
// (WRITE_LIMITS.diffLines). A change too long for the rows that are left is cut so that its
// removed and its added lines both show, about half the rows each, and a marker row at the end
// of each says how many lines of that side are not shown. Returns { diff, diffCut } and, when
// changed lines are not on the card, { diffCutRemoved, diffCutAdded }: these are the lines of
// changes (removed and added, never the context, the "..." rows or the empty line after a
// final newline) that are not shown. diffCut counts those that no marker row counts, the lines
// of the changes after the last row of the card, which the card ends with ("[... N more
// lines]"); diffCutRemoved and diffCutAdded count all that are not shown, those of the markers
// too. { diff: [] } when nothing changes.
function replaceDiff(oldText, newText) {
  const strip = (l) => (l.endsWith("\r") ? l.slice(0, -1) : l);
  const a = oldText === "" ? [] : oldText.split("\n").map(strip);
  const b = newText === "" ? [] : newText.split("\n").map(strip);
  // The final newline ends the last line; it does not start another, empty one. (When only one of
  // the texts has it, the change of it is shown, as an empty line.)
  const aEnds = a.length > 1 && a[a.length - 1] === "";
  const bEnds = b.length > 1 && b[b.length - 1] === "";
  if (aEnds && (bEnds || !b.length)) a.pop();
  if (bEnds && (aEnds || !a.length)) b.pop();
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  if (s === a.length && s === b.length) return { diff: [] };

  // The ops between the common start and end: " " keeps a line, "-" drops one, "+" adds one.
  const ops = [];
  const n = ea - s;
  const m = eb - s;
  if (n * m <= WRITE_LIMITS.diffCells) {
    // Longest common subsequence of the lines in the middle.
    const w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i * w + j] = a[s + i] === b[s + j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[s + i] === b[s + j]) { ops.push([" ", s + i, a[s + i]]); i++; j++; }
      else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) { ops.push(["-", s + i, a[s + i]]); i++; }
      else { ops.push(["+", null, b[s + j]]); j++; }
    }
    while (i < n) { ops.push(["-", s + i, a[s + i]]); i++; }
    while (j < m) { ops.push(["+", null, b[s + j]]); j++; }
  } else {
    // Too many lines to line up: the middle is shown as removed and added.
    for (let i = 0; i < n; i++) ops.push(["-", s + i, a[s + i]]);
    for (let j = 0; j < m; j++) ops.push(["+", null, b[s + j]]);
  }
  const all = [];
  for (let k = Math.max(0, s - 2); k < s; k++) all.push([" ", k, a[k]]);
  all.push(...ops);
  for (let k = ea; k < Math.min(a.length, ea + 2); k++) all.push([" ", k, a[k]]);

  // Keep the changes and two lines around each; "..." stands for a stretch left out.
  const near = new Array(all.length).fill(false);
  all.forEach((o, k) => {
    if (o[0] === " ") return;
    for (let x = Math.max(0, k - 2); x <= Math.min(all.length - 1, k + 2); x++) near[x] = true;
  });
  // A removed line and the added line that takes its place (the k-th "-" and the k-th "+" of a
  // run of "-" followed by a run of "+") start to differ at some column; a line too long for
  // the card is shown from there, so that the change is on the card.
  const focus = new Array(all.length).fill(0);
  for (let k = 0; k < all.length;) {
    if (all[k][0] !== "-") { k++; continue; }
    let e1 = k;
    while (e1 < all.length && all[e1][0] === "-") e1++;
    let e2 = e1;
    while (e2 < all.length && all[e2][0] === "+") e2++;
    for (let x = 0; x < Math.min(e1 - k, e2 - e1); x++) {
      const p = String(all[k + x][2]);
      const q = String(all[e1 + x][2]);
      let c = 0;
      while (c < p.length && c < q.length && p.charCodeAt(c) === q.charCodeAt(c)) c++;
      focus[k + x] = c;
      focus[e1 + x] = c;
    }
    k = e2;
  }
  const out = [];
  let gap = false;
  all.forEach((o, k) => {
    if (!near[k]) { gap = true; return; }
    if (gap && out.length) out.push({ n: null, t: " ", text: "...", cut: false });
    gap = false;
    const c = cardLine(o[2], focus[k]);
    out.push({ n: o[1] === null ? null : o[1] + 1, t: o[0], text: c.text, cut: c.cut });
  });

  // The rows that fit, in the order of the file. A run of changes that does not fit in what is
  // left of the rows gets it shared between its removed and its added lines (one row of each
  // side is its marker); with room for less than a line and a marker of each side it is left,
  // with everything after it, to the count at the end of the card.
  const limit = WRITE_LIMITS.diffLines;
  const shown = [];
  let goneOld = 0;
  let goneNew = 0;
  let uncounted = 0;
  let i = 0;
  while (i < out.length) {
    if (out[i].t === " ") {
      if (shown.length >= limit) break;
      shown.push(out[i++]);
      continue;
    }
    let e = i;
    while (e < out.length && out[e].t !== " ") e++;
    const run = out.slice(i, e);
    const room = limit - shown.length;
    if (run.length <= room) {
      for (const r of run) shown.push(r);
      i = e;
      continue;
    }
    const olds = run.filter((r) => r.t === "-");
    const news = run.filter((r) => r.t === "+");
    if (room < (olds.length && news.length ? 4 : 2)) break;
    const [shareOld, shareNew] = shareBudget(olds.length, news.length, room);
    const removed = cutRun(olds, shareOld, "removed");
    const added = cutRun(news, shareNew, "added");
    for (const r of removed.rows.concat(added.rows)) shown.push(r);
    goneOld += removed.left;
    goneNew += added.left;
    i = e;
  }
  for (; i < out.length; i++) {
    if (out[i].t === "-") goneOld++;
    else if (out[i].t === "+") goneNew++;
    else continue;
    uncounted++;
  }
  const res = { diff: shown.map((r) => ({ n: r.n, t: r.t, text: r.text })), diffCut: uncounted };
  if (goneOld) res.diffCutRemoved = goneOld;
  if (goneNew) res.diffCutAdded = goneNew;
  // Only the lines that are on the card count.
  const longLines = shown.filter((r) => r.cut).length;
  if (longLines) res.longLines = longLines;
  return res;
}

// ---------- write_docx ----------

const DOCX_WRITE_LIMITS = {
  contentChars: 1000000, // the text of one write_docx call
};
// What replacing a Word document loses: the new one is made from plain text alone.
const DOCX_LOST = "The old document's formatting, images and tables, its comments and its tracked changes are lost: " +
  "the new one is made from this text alone.";
// The line docx.readDocx adds when it cuts a long document.
const DOCX_CUT_MARK = /\n?\[\.\.\. the document is longer than this tool reads \.\.\.\]$/;

async function writeDocxTool(args, ctx, opts) {
  const docx = require("./docx");
  const t = await resolveForWrite(arg(args, "path"), ctx, ["docx"]);
  if (opts.mode !== "check") checkTarget(opts.expect, t.target);
  const content = textValue(pick(args, KEYS.content), "content", DOCX_WRITE_LIMITS.contentChars, true);
  const overwrite = boolArg(pick(args, KEYS.overwrite));
  if (t.st && !overwrite) {
    throw new ToolError("The file " + t.target + " already exists (" + fmtSize(t.st.size) + "). To replace all of it, call write_docx " +
      "again with overwrite: true; to read it first, use read_docx. " + DOCX_LOST);
  }
  if (t.st && t.st.size > WRITE_LIMITS.replaceFileBytes) {
    throw new ToolError(t.target + " is " + fmtSize(t.st.size) + ", too large to replace with write_docx.");
  }

  // The package: built from the text, then read back, so a document the tool cannot read
  // itself (or that lost text on the way) is refused before anything is written.
  let buf;
  try { buf = docx.buildDocx(content); } catch (e) {
    if (e instanceof docx.DocxError) throw new ToolError(e.message);
    throw new ToolError("Building the document failed: " + String((e && e.message) || e));
  }
  let back;
  try { back = docx.readDocx(buf); } catch (e) {
    throw new ToolError("The document built from that text could not be read back (" +
      String((e && e.message) || e) + "), so nothing was written.");
  }
  // The paragraphs written, as the reader counts them before it cuts a long document (the text
  // it returns stops at 20,000 paragraphs or 400,000 characters; read_docx shows no more).
  const readBack = (back.text || "").replace(DOCX_CUT_MARK, "");
  const readable = readBack ? readBack.split("\n").filter((l) => l.trim()).length : 0;
  const paragraphs = Number.isInteger(back.paragraphs) ? back.paragraphs : readable;
  // Every line of the text that is not blank (once the characters XML cannot hold are dropped, as
  // the builder does) is a paragraph that the reader must find again. A document that comes back
  // with another number of them lost or gained text on the way, and is not written. (This is
  // the reader's own count, made before it cuts a long document; the note a cut adds is not a
  // paragraph.) buildDocx drops those characters from the whole text before it reads the
  // list and heading markers, so a line of only a marker and such characters is still one
  // paragraph (the marker itself): count it the same way here. Were the order the other way
  // round, the line would come back empty and every such write would be refused (the test
  // "a line of only a list or heading marker" fails then).
  const xml = require("./xml");
  const lines = content.split(/\r\n?|[\n\v\f]/).filter((l) => xml.clean(l).trim()).length;
  if (paragraphs !== lines) {
    throw new ToolError("The document built from that text could not be read back (it has " + fmtNum(paragraphs) + " paragraphs, but the text has " +
      fmtNum(lines) + " that are not blank), so nothing was written.");
  }
  const warnings = [];
  if (t.st) warnings.push("This document is replaced by a new one made from the text below. " + DOCX_LOST);
  if (readable < paragraphs) {
    warnings.push("The document has " + fmtNum(paragraphs) + " paragraphs, but read_docx shows only the first " + fmtNum(readable) + " of them.");
  }

  const action = t.st ? "Replace" : "Create";
  const card = {
    tool: "write_docx",
    action,
    path: t.target,
    exists: !!t.st,
    oldSize: t.st ? t.st.size : 0,
    newSize: buf.length,
    newLines: paragraphs,
    encoding: "Office Open XML",
    preview: ft.cutAt(content, WRITE_LIMITS.previewChars),
    previewCut: content.length > WRITE_LIMITS.previewChars ? content.length - ft.cutAt(content, WRITE_LIMITS.previewChars).length : 0,
  };
  if (t.folder.missing.length) card.newFolders = true;
  if (warnings.length) card.warnings = warnings;
  if (opts.mode === "check") return Object.assign(ok("", action + " " + t.name), { card, expect: expectOf(t.st, t.target) });

  checkExpect(opts.expect, t.st, t.target);
  const commit = committer(opts, t.target);
  let target = t.target;
  let saved = null;
  if (t.st) {
    await checkUnchanged(target, t.st);
    commit();
    saved = await backupAndReplace(target, buf, t.st, opts.backupDir);
  } else {
    let made = [];
    if (t.folder.missing.length) {
      commit();
      made = await makeFolders(t.folder);
      // The folders exist now: they must be the ones the checks were for.
      try {
        const real = await fsp.realpath(path.dirname(target));
        await checkRealFolder(real, ctx);
        if (!samePath(path.join(real, t.name), target)) {
          throw new ToolError("The folder " + path.dirname(target) + " changed while it was being made, so nothing was written.");
        }
        await checkWritable(path.join(real, t.name), ctx);
        target = path.join(real, t.name);
      } catch (e) {
        await removeFolders(made);
        throw e instanceof ToolError ? e : new ToolError("Cannot open the folder " + path.dirname(target) + " (" + ft.codeOf(e) + "). Nothing was written.");
      }
    }
    commit();
    try {
      await createFile(target, buf);
    } catch (e) {
      await removeFolders(made);
      throw e;
    }
  }
  const what = (t.st ? "Replaced " : "Created ") + target + " (" + fmtSize(buf.length) + ", " + plural(paragraphs, "paragraph") + ").";
  const text2 = what + (readable < paragraphs ? "\nNote: read_docx shows only the first " + fmtNum(readable) + " of them." : "") +
    (saved ? "\nThe previous version was saved as " + saved + "." : "");
  return ok(text2, (t.st ? "Replaced " : "Created ") + path.basename(target) + " (" + fmtSize(buf.length) + ")");
}

// ---------- entry ----------

// Runs or checks one write tool. Never throws. opts: { roots: the chosen folders, writable:
// the ones the model may write in (all of them when absent), denyDirs, backupDir, mode:
// "check" | "run", expect, onCommit }.
async function runWriteTool(name, args, opts) {
  const o = opts || {};
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let r;
  let ctx = null;
  try {
    ctx = await ft.prepareContext(o);
    await markWritable(ctx, o);
    if (!ctx.roots.some((x) => x.writable)) throw noWriteFolders();
    if (officeWrite.NAMES.includes(name)) r = await officeWrite.run(name, a, ctx, o, INTERNALS);
    else if (name === "write_file") r = await writeFileTool(a, ctx, o);
    else if (name === "edit_file") r = await editFileTool(a, ctx, o);
    else if (name === "write_docx") r = await writeDocxTool(a, ctx, o);
    else r = fail("Error: there is no tool named " + JSON.stringify(String(name)) + ".", "Unknown tool");
  } catch (e) {
    r = failure(e);
  }
  // A call that failed says which chosen folders were left out of it: the cause may be one of them
  // ("outside the folders you may write to", "no folder you may write to").
  const left = r.ok ? "" : ft.skippedNote(ctx);
  const res = { ok: r.ok, text: wellFormed(String(r.text) + (left ? "\n[" + left + "]" : "")), summary: wellFormed(String(r.summary || "")) };
  if (r.card) res.card = JSON.parse(JSON.stringify(r.card, (k, v) => (typeof v === "string" ? wellFormed(v) : v)));
  if (r.expect) res.expect = r.expect;
  return res;
}

// What officewrite.js builds on: the path checks, the card's comparison state and the writing.
const INTERNALS = { resolveForWrite, checkTarget, saveBytes, expectOf, pick, textValue, KEYS, WRITE_LIMITS };

module.exports = { WRITE_TOOL_DEFS, WRITE_TOOL_NAMES, WRITE_LIMITS, runWriteTool, encode, encodingOf, eolOf, listBackups, restoreBackup, replaceDiff, replaceFile, writeError, storedName };
