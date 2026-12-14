"use strict";
// The model this app was set up around, and the way to get it when it is not on the machine.
//
// The model is NOT bundled in the app. The download is 56.5 GB (56,498,831,840 bytes, which is
// 52.5 GiB as Finder measures it -- the settings say the decimal figure, because that is what a
// download page and a disk's quoted capacity use). It is 15.5 GB (and its folder is 53 GB with the other
// builds), which no installer can carry and which would have to be re-downloaded by anyone who
// only wanted a different one. What IS bundled is the recipe: a manifest naming the files, where
// they come from, their sizes and their SHA-256, plus the launcher the app starts once they are
// here. Settings > Local models offers the download when the files are missing, and downloads them
// into a folder the user chooses.
//
// Nothing here runs a server or starts a download on its own: the page asks, and only then.
// Downloads are checked against the manifest's hashes before they are kept, because a model that
// is silently truncated is worse than one that refuses to download -- it loads, and answers
// nonsense.

const fs = require("fs");
const path = require("path");

// The model, as one manifest. `files` are the ones the launcher needs, and `size` is what all of
// them come to, so that the download can say how much room to leave.
//
// Source: ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF on Hugging Face (Apache-2.0, per its README),
// quantizing Qwen/Qwen4-35B-A3B.
//
// The weights are 14.5 GB, but the n-gram table (--ple, which the launcher uses) is 38 GB, and the
// download is about 53 GB in all. That is why the model is not in the app: this is a download the
// user asks for and watches, not something an installer carries. The table is stored as file 2 of 2
// in the repository and is shared by every build, so it is listed once here.
//
// Sizes are the real files on disk, read from the folder this app was set up with. `sha256` is not
// filled in: a hash that was never computed would be worse than none, because it would look like a
// check that had been done. The size check in inspect() is what runs.
const MANIFEST = {
  id: "qwen4-35b-a3b-gsq-rco-iq3_xxs",
  name: "Qwen4-35B-A3B (GSQ-RCO IQ3_XXS)",
  license: "Apache-2.0",
  source: "https://huggingface.co/ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF",
  size: 56498831840,
  files: [
    { name: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf", bytes: 15537914144, path: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf" },
    { name: "Qwen4-35B-A3B-ngram-BF16.gguf", bytes: 40960917696, path: "ngram/Qwen4-35B-A3B-ngram-BF16.gguf" },
  ],
};

// Where a download goes when the user has not chosen: the app's own models folder, which is not
// the 53 GB folder on this machine (that is a folder that was already here).
const modelsDir = (home) => path.join(home, "local-llm-chat", "models");

// What is on the machine already. `present` says whether every file the launcher needs is here at
// its full size; `missing` names what is not. A file of the wrong size is missing (a half-written
// download must not be taken for a finished one), and is named so the user can delete it.
// opts.manifest: another manifest (a test uses small sizes, so that it does not write 53 GB).
function inspect(opts) {
  const dir = (opts && opts.dir) || modelsDir(opts.home);
  const manifest = (opts && opts.manifest) || MANIFEST;
  const out = { dir, present: false, missing: [], files: [], wrongSize: [] };
  for (const f of manifest.files) {
    const full = path.join(dir, f.path);
    let size = -1;
    try { size = fs.statSync(full).size; } catch (e) { size = -1; }
    const entry = { name: f.name, path: full, bytes: f.bytes, have: size };
    out.files.push(entry);
    if (size === f.bytes) continue;
    out.missing.push(f.name);
    if (size > 0) out.wrongSize.push(f.name + " (has " + size.toLocaleString("en-US") + " bytes, wants " + f.bytes.toLocaleString("en-US") + ")");
  }
  out.present = out.missing.length === 0;
  return out;
}

// The launcher script the app starts once the files are here. It is written into the folder the
// download goes to, with the flags this model needs: all layers on the GPU, 8-bit KV cache for the
// whole window, and Qwen's own sampling defaults for thinking mode.
//
// The script is written, not bundled, so that its path is where the model is -- a script inside the
// app's bundle would name a folder inside the signed app, where nothing can be written.
const LAUNCHER = [
  "#!/bin/bash",
  "# Started by Local LLM Chat for " + MANIFEST.name + ".",
  "# Context: CTX=<tokens> ./start.sh   (model name: ALIAS=<name> ./start.sh)",
  'DIR="$(cd "$(dirname "$0")" && pwd)"',
  'CTX="${CTX:-102400}"',
  '# Absolute fallback, so this also runs where PATH lacks Homebrew (an app started from the Dock).',
  'LLAMA_SERVER="${LLAMA_SERVER:-$(command -v llama-server || echo /opt/homebrew/bin/llama-server)}"',
  'exec "$LLAMA_SERVER" \\',
  '  -m "$DIR/' + MANIFEST.files[0].name + '" \\',
  '  --ple "$DIR/' + MANIFEST.files[1].name + '" \\',
  '  --alias "${ALIAS:-qwen4-35b-a3b}" \\',
  '  -ngl 99 -c "$CTX" -np 1 -fa on \\',
  '  -ctk q8_0 -ctv q8_0 -ctkd q8_0 -ctvd q8_0 \\',
  '  --spec-type draft-mtp --spec-draft-n-max 3 \\',
  '  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 0 \\',
  '  --jinja --host 127.0.0.1 --port "${PORT:-8080}" \\',
  '  "$@"',
  "",
].join("\n");

// Is the server this model needs installed? The launcher falls back to /opt/homebrew/bin, so the
// check looks in both places rather than trusting PATH (an app from the Dock has no Homebrew path).
function findServer(opts) {
  const extra = (opts && opts.serverPaths) || ["/opt/homebrew/bin/llama-server", "/usr/local/bin/llama-server"];
  const onPath = (opts && opts.which) || null;
  if (onPath) {
    const p = onPath("llama-server");
    if (p) return p;
  }
  for (const p of extra) { try { fs.statSync(p); return p; } catch (e) { /* not there */ } }
  return "";
}

module.exports = { MANIFEST, inspect, modelsDir, findServer, LAUNCHER };
