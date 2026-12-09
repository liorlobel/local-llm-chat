"use strict";
// Runs one tool in a worker thread, so that the main process can stop it with
// worker.terminate() when it runs too long or the user presses Stop (fileaccess-main.js):
// the read tools (filetools.js), the write tools (writetools.js) fetch_url (webtools.js) and the Zotero library tools (librarytools.js).
// workerData.opts.mode is "check" for the approval card's look ahead, or "run".
//
// The worker posts one message, the result, with one exception: a write tool that is about
// to change the disk first posts { type: "commit", path }, so that the main process no longer
// ends it at any moment (a write ended half way could leave a cut-off file behind) but waits
// for the result.
const { parentPort, workerData } = require("worker_threads");

// The write tools (writetools.js): they may post a commit, and write_docx, write_xlsx and write_pptx
// write a binary package like the text tools do.
const WRITE_TOOLS = new Set(["write_file", "edit_file", "write_docx", "write_xlsx", "write_pptx"]);

async function run({ name, args, opts }) {
  const o = opts || {};
  if (WRITE_TOOLS.has(name)) {
    const onCommit = (target) => parentPort.postMessage({ type: "commit", path: typeof target === "string" ? target : "" });
    return require("./writetools").runWriteTool(name, args, Object.assign({}, o, { onCommit }));
  }
  // Only the time limit is passed on: allowPrivate and lookup exist for the tests alone.
  if (require("./librarytools").LIBRARY_TOOL_NAMES.includes(name)) return require("./librarytools").runLibraryTool(name, args, { dir: o.libraryDir });
  if (name === "fetch_url") return require("./webtools").fetchUrl(args, { timeoutMs: o.timeoutMs });
  const ft = require("./filetools");
  return o.mode === "check" ? ft.checkTool(name, args, o) : ft.runTool(name, args, o);
}

run(workerData).then(
  (result) => parentPort.postMessage(result),
  (err) => parentPort.postMessage({ ok: false, text: "Error: " + String((err && err.message) || err), summary: "Failed" })
);
