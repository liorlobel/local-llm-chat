"use strict";
// Advisory text for the approval card of run_command on macOS: what a command mentions that
// reaches further than its folder or than this app's own rights (sudo, osascript, the Keychain,
// launchd, rm -rf on the home folder...). The card shows it as extra warning lines; it never
// approves, refuses or changes a command, because a scan of text cannot be a gate (variables,
// eval, base64 and aliases get around it). The user decides, with the command in front of them.
//
// It reads the command as words, not as a substring search: it splits the text at the places a
// shell starts a new command (; & | newline, parentheses, $( ), backticks) with quotes and
// backslashes understood, and looks at the first word of each part (after sudo, env, time and
// the like) and at its flags. So `echo 'sudo'` says nothing, `sudo rm -rf ~` says two things.
// Nothing is run or expanded. A command given to sh -c, bash -c or eval, and the text a shell reads
// from a here-document, is read the same way, a few levels deep.
// Off macOS it says nothing at all: the Windows and Linux cards stay as they are.

const os = require("os");

const MAX_ITEMS = 4;   // lines on the card: more than this would bury the command
const MAX_DEPTH = 3;   // sh -c inside sh -c inside $( ): deeper is left unread
const MAX_SCAN = 100000;

// Each at most 120 characters, in the order they are shown when there are more than MAX_ITEMS.
const RISKS = [
  ["admin", "Uses sudo, su or doas: it runs as administrator where no password is needed."],
  ["rm", "Deletes recursively or by force at /, ~, /Users or with a bare *: this cannot be undone."],
  ["pipeShell", "Downloads with curl or wget and runs it at once (shell, eval or interpreter): code nobody has read."],
  ["diskutil", "diskutil can erase or repartition a disk and destroy what is on it."],
  ["diskWrite", "Writes straight to a disk device (/dev/disk): whatever is on that disk is destroyed."],
  ["systemWrite", "Writes under /Library, /System, /etc, /usr or a LaunchAgents folder (system files, or code run at login)."],
  ["chmod", "chmod -R 777 or chown -R changes who owns or may use a whole folder tree."],
  ["csrutil", "csrutil changes System Integrity Protection."],
  ["spctl", "spctl changes Gatekeeper, the macOS check on downloaded apps."],
  ["quarantine", "xattr removes the quarantine flag, so macOS skips its safety check for that file."],
  ["osascript", "osascript can control other apps on this Mac (AppleScript, tell application)."],
  ["launchctl", "launchctl starts, stops or installs background services."],
  ["security", "security reads or changes the Keychain (passwords and certificates)."],
  ["defaults", "defaults write or delete changes the settings of macOS or of an app."],
  ["dscl", "dscl or dscacheutil reads or changes user accounts."],
  ["sysconfig", "fdesetup, tmutil, sysadminctl, nvram or systemsetup changes disk encryption, backups, accounts or boot settings."],
  ["cron", "crontab or at schedules a job that keeps running later."],
  ["networksetup", "networksetup changes the network settings of this Mac."],
  ["pmset", "pmset changes the power and sleep settings of this Mac."],
  ["openApp", "open -a starts another application."],
  ["killFinder", "Restarts Finder, the Dock or the menu bar, which can close windows."],
];
const TEXT = new Map(RISKS);
const ORDER = RISKS.map((r) => r[0]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
// What runs downloaded text as code: a shell, eval, source or the dot builtin, or an interpreter (python3.12 too).
const INTERPRETERS = /^(?:python[0-9.]*|perl|ruby|node)$/;
const RUNNERS = (name) => SHELLS.has(name) || name === "eval" || name === "source" || name === "." || INTERPRETERS.test(name);
// The options of an interpreter that take the next word as their value (python3 -W ignore, ruby -r json):
// that word is not the script. -c and -e are not in it: their value IS the program.
const OPTION_VALUE = {
  python: ["-W", "-X"], node: ["-r", "--require", "--import", "-C", "--conditions", "--loader", "--experimental-loader"],
  perl: ["-I", "-M", "-m"], ruby: ["-I", "-r", "-C", "-E"],
};
const valueOptions = (name) => OPTION_VALUE[name.replace(/[0-9.]+$/, "")] || [];
// Whether an interpreter takes its program from standard input: no script, no -c or -m value, or a bare -.
// (python3 -m json.tool reads data from a pipe, python3 and python3 - read a program.) The value of an option
// that takes one is not a script: python3 -X utf8 - reads a program, python3 -X utf8 x.py does not.
function readsProgram(name, args) {
  const takes = valueOptions(name);
  for (let k = 0; k < args.length; k++) {
    if (args[k] === "-") return true;
    if (!args[k].startsWith("-")) return false;
    if (takes.includes(args[k])) k++;
  }
  return true;
}
// Whether a word of an interpreter's command line brings in fetched text (fetched(word)) as the program: in
// an option (-c"$(curl ...)"), as the value of -c or -e, or as the script. What follows the script (or the
// code of -c and -e) is its arguments: python3 report.py "$(curl ...)" hands it data it can read first.
function programFetched(name, words, fetched) {
  const takes = valueOptions(name);
  for (let k = 0; k < words.length; k++) {
    if (fetched(words[k])) return true;
    const a = words[k].text;
    if (a === "-" || !a.startsWith("-")) return false;
    if (takes.includes(a)) k++;
  }
  return false;
}
// A redirection in a word: >file, 2>&1, &>file, <file; a bare > or < (nothing after it) has its target in the next word.
const REDIRECT = /^(?:[0-9]*|&)(>>?|<>?)[|&]?(.*)$/;
// The same for the words of an interpreter's command line, which also takes fetched text as its program when that
// reaches it on its standard input (python3 - <<< "$(curl ...)", node < <(curl ...)) and no script, -c or -m names
// another one. Redirections are not words of the command line, so they are set aside first: the operand of <<<,
// the <( ) after a bare <, and any other redirection (2>&1, > file) with its target.
function interpreterFetched(name, words, fetched) {
  const own = [];
  const input = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const redirect = w.lit || w.here ? null : REDIRECT.exec(w.text);
    if (w.here) input.push(w);
    else if (!redirect) own.push(w);
    else if (!redirect[2] && k + 1 < words.length) {
      const target = words[++k];
      if (redirect[1] === "<" && target.proc) input.push(target);
    }
  }
  return programFetched(name, own, fetched) || (input.some(fetched) && readsProgram(name, own.map((w) => w.text)));
}
// The words after which a (( starts an arithmetic test: if ((x << 2)), while ((...)), for ((...)).
const BEFORE_ARITH = new Set(["if", "then", "else", "elif", "while", "until", "do", "for", "!", "{"]);

// Words that run another command: the options they take, in the form that takes a value. A
// shell keyword (if, then, do...) is one too, so that what follows it is looked at.
const WRAPPERS = {
  env: ["-u", "-S", "-P", "-C"], command: [], exec: ["-a"], nohup: [], time: [], nice: ["-n"], builtin: [],
  caffeinate: ["-t", "-w"], xargs: ["-I", "-n", "-P", "-L", "-s", "-E", "-d", "-J"],
  sudo: ["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-U", "-D", "-R", "-T"], doas: ["-u", "-C"],
  if: [], then: [], else: [], elif: [], while: [], until: [], do: [], "!": [], "{": [],
};

// ---------- reading the command as words ----------

const newSegment = (piped) => ({ words: [], piped, bodies: [] });

// The index of the close that ends the open read just before from (")" for "(", "]" for "["), or
// s.length when it is never closed (the rest is then taken as inside it).
function closeGroup(s, from, open, close) {
  let depth = 1;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j === -1) return s.length;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      i = j;
    } else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return s.length;
}

const closeParen = (s, from) => closeGroup(s, from, "(", ")");

function closeBacktick(s, from) {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "`") return i;
  }
  return s.length;
}

// text as segments: { words: [{ text, subs, lit, here, proc }], piped, bodies }. piped: it was reached by |.
// subs: the segments of command substitutions inside the word. lit: some of it was quoted.
// here: it follows <<< (a here-string). proc: it holds a <( ) process substitution.
// bodies: the here-documents given to the command.
function tokenize(text, depth) {
  const out = [];
  const docs = [];
  const n = text.length;
  let seg = newSegment(false);
  let cur = null;
  let i = 0;
  let arithEnd = -1;   // inside (( ... )) or $[ ... ] up to here: << is a shift there, not a here-document
  let dollarAt = -1;   // where the last unquoted $ was added to a word: $' starts ANSI-C quotes
  let hereNext = false;   // after <<<: the next word is the text the command reads as its standard input

  const word = () => {
    if (!cur) { cur = { text: "", subs: [], lit: false, here: hereNext, proc: false }; hereNext = false; }
    return cur;
  };
  const endWord = () => { if (cur) { seg.words.push(cur); cur = null; } };
  const endSeg = (piped) => { endWord(); hereNext = false; if (seg.words.length) out.push(seg); seg = newSegment(piped); };

  // A substitution runs as a command of its own: its words are looked at too.
  const subst = (inner) => {
    const w = word();
    w.text += "$()";
    if (depth < MAX_DEPTH) w.subs.push(...tokenize(inner, depth + 1));
  };

  // text[j] starts $( , <( , >( or a backtick: the index after the substitution.
  const readSubst = (j) => {
    if (text[j] === "`") {
      const end = closeBacktick(text, j + 1);
      subst(text.slice(j + 1, end));
      return end + 1;
    }
    const end = closeParen(text, j + 2);
    if (text[j] === "$" && text[j + 2] === "(") word().text += "$(())"; // arithmetic, not a command
    else {
      subst(text.slice(j + 2, end));
      if (text[j] === "<") word().proc = true;   // <( ): a file name that stands for the output of a command
    }
    return end + 1;
  };

  const readDouble = (j) => {
    const w = word();
    w.lit = true;
    let k = j + 1;
    while (k < n && text[k] !== '"') {
      const c = text[k];
      if (c === "\\" && k + 1 < n) { w.text += text[k + 1]; k += 2; }
      else if (c === "`" || (c === "$" && text[k + 1] === "(")) k = readSubst(k);
      else { w.text += c; k++; }
    }
    return k + 1;
  };

  // text[j..j+1] is "<<": the delimiter is remembered, the body is read at the end of the line.
  const readHeredoc = (j) => {
    let k = j + 2;
    const strip = text[k] === "-";
    if (strip) k++;
    while (text[k] === " " || text[k] === "\t") k++;
    let delim = "";
    while (k < n && !/[\s;&|<>()]/.test(text[k])) {
      if (text[k] === "'" || text[k] === '"') {
        const close = text.indexOf(text[k], k + 1);
        const end = close === -1 ? n : close;
        delim += text.slice(k + 1, end);
        k = end + 1;
      } else if (text[k] === "\\") { delim += text[k + 1] || ""; k += 2; }
      else delim += text[k++];
    }
    if (delim) docs.push({ delim, strip, owner: seg });
    return k;
  };

  // From the start of the line after a here-document operator: the bodies, up to their delimiters.
  const readBodies = (from) => {
    let pos = from;
    for (const d of docs.splice(0)) {
      const lines = [];
      while (pos < n) {
        let end = text.indexOf("\n", pos);
        if (end === -1) end = n;
        const line = text.slice(pos, end);
        pos = end + 1;
        if ((d.strip ? line.replace(/^\t+/, "") : line) === d.delim) break;
        lines.push(line);
      }
      d.owner.bodies.push(lines.join("\n"));
    }
    return Math.min(pos, n);
  };

  while (i < n) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\n" && i + 1 < n) {
        const w = word();
        w.text += text[i + 1];
        w.lit = true;
      }
      i += 2;
    } else if (c === "'" && cur && dollarAt === i - 1) {
      // $'...': a backslash escapes the next character, so \' does not end it; the $ is not text.
      let k = i + 1;
      let s = "";
      while (k < n && text[k] !== "'") {
        if (text[k] === "\\" && k + 1 < n) { s += text[k + 1]; k += 2; } else s += text[k++];
      }
      cur.text = cur.text.slice(0, -1) + s;
      cur.lit = true;
      i = k + 1;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      const end = close === -1 ? n : close;
      const w = word();
      w.text += text.slice(i + 1, end);
      w.lit = true;
      i = end + 1;
    } else if (c === '"') {
      i = readDouble(i);
    } else if (c === "`" || ((c === "$" || c === "<" || c === ">") && text[i + 1] === "(")) {
      i = readSubst(i);
    } else if (c === "<" && text[i + 1] === "<" && text[i + 2] === "<") {
      endWord();
      hereNext = true;
      i += 3;
    } else if (c === "<" && text[i + 1] === "<" && i >= arithEnd) {
      i = readHeredoc(i);
    } else if (c === "#" && !cur) {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "\n") {
      endWord();
      i++;
      if (docs.length) i = readBodies(i);
      endSeg(false);
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (c === ";" || c === "(" || c === ")") {
      if (c === "(" && text[i + 1] === "(" && i >= arithEnd && !cur && seg.words.every((w) => !w.lit && BEFORE_ARITH.has(w.text))) {
        arithEnd = closeParen(text, i + 1);
      }
      endSeg(false);
      i++;
    } else if (c === "&") {
      if (text[i + 1] === "&") { endSeg(false); i += 2; }
      else if (text[i - 1] === ">" || text[i - 1] === "<" || text[i + 1] === ">") { word().text += c; i++; } // 2>&1, &>file
      else { endSeg(false); i++; }
    } else if (c === "|") {
      if (text[i + 1] === "|") { endSeg(false); i += 2; }
      else { endSeg(true); i += text[i + 1] === "&" ? 2 : 1; }
    } else if (c === "$" && text[i + 1] === "$" && text[i + 2] !== "(") {
      // $$ is the process id, taken as a pair: a ' after it opens plain quotes, and only a third $ could open $'...'
      word().text += "$$";
      i += 2;
    } else if (c === "$" && text[i + 1] === "[") {
      // $[ ... ] is the old form of $(( )): a << in it is a shift, as in (( ))
      if (i >= arithEnd) arithEnd = closeGroup(text, i + 2, "[", "]");
      word().text += "$[";
      i += 2;
    } else {
      word().text += c;
      if (c === "$") dollarAt = i;
      i++;
    }
  }
  endSeg(false);
  return out;
}

// ---------- what a command mentions ----------

const baseName = (t) => t.slice(t.lastIndexOf("/") + 1);

// The command of a segment, after assignments (FOO=1) and the words that run another command
// (env, time, sudo...): { name, args, wrappers }.
function commandOf(words) {
  const wrappers = [];
  let i = 0;
  while (i < words.length) {
    const t = words[i].text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    // macOS compares file names without regard to case, so Sudo and RM run the same programs.
    const name = baseName(t).toLowerCase();
    if (name === "function" && !words[i].lit && i + 1 < words.length) { i += 2; continue; }
    const takesValue = Object.prototype.hasOwnProperty.call(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (!takesValue) break;
    wrappers.push(name);
    i++;
    while (i < words.length && words[i].text.startsWith("-")) i += takesValue.includes(words[i].text) ? 2 : 1;
  }
  if (i >= words.length) return { name: "", args: [], wrappers };
  return { name: baseName(words[i].text).toLowerCase(), args: words.slice(i + 1).map((w) => w.text), wrappers };
}

const REMOVE_TARGETS = new Set([
  "/", "/*", "~", "~/", "~/*", "$HOME", "$HOME/", "$HOME/*", "${HOME}", "${HOME}/", "${HOME}/*",
  "/Users", "/Users/", "/Users/*", "*", "./*",
]);
const SYSTEM_PATH = /^(?:\/(?:Library|System|etc|usr|private\/etc)(?:\/|$)|(?:~|\$HOME|\$\{HOME\})\/Library\/LaunchAgents(?:\/|$))/;

// /dev/disk2, /dev/rdisk4s1: a whole disk or one volume of it.
const DISK_DEVICE = /^\/dev\/r?disk[0-9]/;

function isSystemPath(p, home) {
  if (SYSTEM_PATH.test(p)) return true;
  return !!home && (p === home + "/Library/LaunchAgents" || p.startsWith(home + "/Library/LaunchAgents/"));
}

function isRemoveTarget(p, home) {
  return REMOVE_TARGETS.has(p) || (!!home && (p === home || p === home + "/" || p === home + "/*"));
}

// > file, >> file, 2>file, &>file: where a redirection writes. A quoted word is text, not an operator.
function redirections(words) {
  const targets = [];
  words.forEach((w, k) => {
    if (w.lit) return;
    const m = /^(?:[0-9]*|&)>{1,2}\|?(?!&)(.*)$/.exec(w.text);
    if (!m) return;
    const target = m[1] || (words[k + 1] && words[k + 1].text);
    if (target) targets.push(target);
  });
  return targets;
}

const nonFlags = (args) => args.filter((a) => !a.startsWith("-"));

// What the command of one segment does, added to found.
function check(cmd, prev, seg, ctx) {
  const { name, args, wrappers } = cmd;
  const found = ctx.found;
  const has = (re) => args.some((a) => re.test(a));
  if (wrappers.includes("sudo") || wrappers.includes("doas") || name === "su" || name === "doas") found.add("admin");

  if (name === "rm" && (has(/^-[A-Za-z]*[rRf][A-Za-z]*$/) || args.includes("--recursive") || args.includes("--force")) &&
      nonFlags(args).some((a) => isRemoveTarget(a, ctx.home))) found.add("rm");
  if ((name === "chmod" && has(/^-[A-Za-z]*R/) && has(/^(?:0?777|a\+rwx|ugo\+rwx)$/)) ||
      ((name === "chown" || name === "chgrp") && has(/^-[A-Za-z]*R/))) found.add("chmod");
  if (name === "diskutil" && has(/^(?:erase|partition|secureerase|zerodisk|randomdisk|reformat|delete)/i)) found.add("diskutil");

  // curl | sh, curl | python3, and sh -c "$(curl ...)", eval "$(curl ...)", sh <(curl ...), source <(curl ...)
  // or python3 - <<< "$(curl ...)"
  const fetches = (c) => c && (c.name === "curl" || c.name === "wget");
  if (RUNNERS(name)) {
    if (seg.piped && fetches(prev) && (SHELLS.has(name) || (INTERPRETERS.test(name) && readsProgram(name, args)))) found.add("pipeShell");
    // A shell, eval, source or . runs what a substitution brings wherever it stands; an interpreter only when it is
    // its program (or its standard input, when it has no other program).
    const fetched = (w) => w.subs.some((sub) => fetches(commandOf(sub.words)));
    if (INTERPRETERS.test(name) ? interpreterFetched(name, seg.words.slice(seg.words.length - args.length), fetched) : seg.words.some(fetched)) found.add("pipeShell");
  }

  // Writes: tee to every file, cp, mv, ln and install to the last one, dd to of=.
  const written = redirections(seg.words);
  if (name === "tee") written.push(...nonFlags(args));
  else if (["cp", "mv", "ln", "install"].includes(name)) { const last = nonFlags(args).pop(); if (last) written.push(last); }
  else if (name === "dd") for (const a of args) if (a.startsWith("of=")) written.push(a.slice(3));
  if (written.some((p) => isSystemPath(p, ctx.home))) found.add("systemWrite");
  if (written.some((p) => DISK_DEVICE.test(p))) found.add("diskWrite");

  if (name === "csrutil" && !args.includes("status")) found.add("csrutil");
  if (name === "spctl" && has(/^--(?:master-disable|global-disable|disable|enable|add|remove)$/)) found.add("spctl");
  if (name === "xattr" && (has(/^-[A-Za-z]*c/) || (has(/^-[A-Za-z]*d/) && has(/quarantine/)))) found.add("quarantine");
  if (name === "osascript") found.add("osascript");
  if (name === "launchctl") found.add("launchctl");
  if (name === "security") found.add("security");
  if (name === "defaults" && has(/^(?:write|delete|import|remove|rename)$/)) found.add("defaults");
  if (name === "dscl" || name === "dscacheutil") found.add("dscl");
  if ((name === "fdesetup" && !args.includes("status")) ||
      (name === "tmutil" && has(/^(?:delete|deletelocalsnapshots|disable|enable|setdestination|removedestination|restore|thinlocalsnapshots|addexclusion|removeexclusion)$/)) ||
      (name === "sysadminctl" && !has(/^-(?:users|secureTokenStatus)$/)) ||
      (name === "nvram" && (has(/=/) || has(/^-[A-Za-z]*[cdr]/))) ||
      (name === "systemsetup" && has(/^-set/i))) found.add("sysconfig");
  if ((name === "crontab" && !args.includes("-l")) || name === "at") found.add("cron");
  if (name === "networksetup" && has(/^-(?:set|add|remove|create|delete|order)/)) found.add("networksetup");
  if (name === "pmset" && !args.includes("-g")) found.add("pmset");
  if (name === "open" && has(/^-[A-Za-z]*a/)) found.add("openApp");
  if ((name === "killall" || name === "pkill") && has(/^(?:Finder|Dock|SystemUIServer|loginwindow|WindowServer)$/i)) found.add("killFinder");
}

// The commands inside this one: sh -c 'text', eval text, and the here-documents a shell reads.
function inner(cmd, seg, depth, ctx) {
  if (SHELLS.has(cmd.name)) {
    const k = cmd.args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (k !== -1 && cmd.args[k + 1] !== undefined) scan(tokenize(cmd.args[k + 1], depth + 1), depth + 1, ctx);
    for (const body of seg.bodies) scan(tokenize(body, depth + 1), depth + 1, ctx);
  } else if (cmd.name === "eval") {
    scan(tokenize(cmd.args.join(" "), depth + 1), depth + 1, ctx);
  }
}

function scan(segments, depth, ctx) {
  segments.forEach((seg, k) => {
    const cmd = commandOf(seg.words);
    check(cmd, seg.piped && k > 0 ? commandOf(segments[k - 1].words) : null, seg, ctx);
    if (depth < MAX_DEPTH) inner(cmd, seg, depth, ctx);
    for (const w of seg.words) if (w.subs.length) scan(w.subs, depth + 1, ctx);
  });
}

function homeDir() {
  try { return os.homedir(); } catch (e) { return ""; }
}

// Sentences about what the command mentions, most serious first: at most MAX_ITEMS, none off
// macOS, none for text that is not a command. It never throws: advice must not stop the card.
function describeRisks(command, platform = process.platform) {
  if (platform !== "darwin" || typeof command !== "string" || !command.trim()) return [];
  const ctx = { found: new Set(), home: homeDir() };
  try {
    scan(tokenize(command.slice(0, MAX_SCAN), 0), 0, ctx);
  } catch (e) {
    return [];
  }
  return ORDER.filter((id) => ctx.found.has(id)).slice(0, MAX_ITEMS).map((id) => TEXT.get(id));
}

module.exports = { describeRisks };
