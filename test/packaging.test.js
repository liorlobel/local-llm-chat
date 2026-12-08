"use strict";
// The installer packs only the files listed in package.json build.files. A module that the
// app loads but that is missing from that list works in "npm start" and breaks only in the
// installed app, so this test follows what the app loads, starting from main.js, and checks
// that every one of those files is listed (and that every listed file exists).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const listed = new Set(pkg.build.files);

// The app's own files that one file refers to: local require() calls, files named next to
// __dirname (the worker, the page), loadFile(), and the page's scripts and styles.
function refsOf(rel) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const dir = path.dirname(rel);
  const out = [];
  const add = (p) => {
    let r = path.posix.normalize(path.posix.join(dir.split(path.sep).join("/"), p));
    if (!path.extname(r)) r += ".js";
    out.push(r);
  };
  if (rel.endsWith(".js")) {
    for (const m of text.matchAll(/require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) add(m[1]);
    for (const m of text.matchAll(/__dirname\s*,\s*["']([\w.-]+\.(?:js|html|css))["']/g)) add(m[1]);
    for (const m of text.matchAll(/loadFile\(\s*["']([\w.-]+\.html)["']/g)) add(m[1]);
  } else if (rel.endsWith(".html")) {
    for (const m of text.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) add(m[1]);
    for (const m of text.matchAll(/<link[^>]*\shref="([^"]+)"/g)) add(m[1]);
  }
  return out.filter((r) => !/^[a-z]+:/i.test(r));
}

test("every file the app loads is in build.files", () => {
  const seen = new Set();
  const todo = [pkg.main];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    assert.ok(fs.existsSync(path.join(ROOT, f)), f + " is loaded but does not exist");
    for (const r of refsOf(f)) if (!seen.has(r)) todo.push(r);
  }
  const missing = [...seen].filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], "loaded by the app but not packed: " + missing.join(", "));
  // The walk reached the tool modules, so it really follows the lazy requires.
  for (const f of ["preload.js", "index.html", "renderer.js", "filetools-worker.js", "filetools.js", "writetools.js"]) {
    assert.ok(seen.has(f), f + " was not reached from " + pkg.main);
  }
});

test("every file in build.files exists", () => {
  for (const f of listed) assert.ok(fs.existsSync(path.join(ROOT, f)), f + " is listed but missing");
});

test("each release carries what the app needs to update itself", () => {
  assert.ok(pkg.dependencies && pkg.dependencies["electron-updater"]);
  assert.deepEqual(pkg.build.publish.map((p) => p.provider + " " + p.owner + "/" + p.repo), ["github liorlobel/local-llm-chat"]);
  // GitHub renames spaces in asset names, and latest.yml would then point at a missing file.
  assert.ok(pkg.build.nsis.artifactName && !/\s|\$\{productName\}/.test(pkg.build.nsis.artifactName));
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  for (const f of ["dist/*.exe", "dist/*.exe.blockmap", "dist/latest.yml"]) assert.ok(workflow.includes(f), f);
});
