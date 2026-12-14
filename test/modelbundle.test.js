"use strict";
// The bundled model: the manifest and the download that gets it when it is not on the machine.
// The model is never downloaded by a test -- the downloads here are answered by a fake `get`.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bundled = require("../bundledmodel");
const { makeDownload, fileUrl } = require("../modeldownload");

const T = { timeout: 20000 };

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-model-"));
}

test("the manifest names the files, their sizes and where they come from", T, () => {
  const m = bundled.MANIFEST;
  assert.equal(m.license, "Apache-2.0", "the model is Apache-2.0, per its own README");
  assert.match(m.source, /^https:\/\/huggingface\.co\//, "the source is its own page, not the app's server");
  assert.equal(m.files.length, 2, "the weights and the n-gram table");
  const total = m.files.reduce((n, f) => n + f.bytes, 0);
  assert.equal(total, m.size, "size is what the files come to");
  assert.ok(m.size > 40e9, "the download is tens of GB: the model is not in the app");
  for (const f of m.files) {
    assert.ok(f.bytes > 0, f.name + " has a size");
    assert.ok(!f.path.startsWith("/"), f.name + " is a path inside the folder, not an absolute one");
    assert.ok(!f.path.includes(".."), f.name + " cannot leave the folder");
  }
});

test("inspect says a model that is not there is not there", T, () => {
  const dir = tmpdir();
  const st = bundled.inspect({ dir });
  assert.equal(st.present, false, "nothing on the disk");
  assert.equal(st.missing.length, bundled.MANIFEST.files.length);
  // The default folder, asked for with no dir of its own: the app's own, not the 53 GB folder that
  // was already on this machine.
  const def = bundled.inspect({ home: "/Users/someone" });
  assert.equal(path.basename(def.dir), "models");
  assert.ok(def.dir.indexOf(path.join("local-llm-chat", "models")) !== -1, "it is the app's own folder");
});

test("a file that is there at the wrong size is missing, and named as such", T, () => {
  const dir = tmpdir();
  // A manifest of small sizes, so the test does not write 53 GB; inspect looks at sizes only.
  const m = require("../bundledmodel");
  const small = { files: [
    { name: "a.gguf", bytes: 100, path: "a.gguf" },
    { name: "b.gguf", bytes: 200, path: "ngram/b.gguf" },
  ] };
  fs.mkdirSync(path.join(dir, "ngram"), { recursive: true });
  fs.writeFileSync(path.join(dir, "a.gguf"), Buffer.alloc(100));   // right
  fs.writeFileSync(path.join(dir, "ngram/b.gguf"), Buffer.alloc(50)); // half written
  const st = m.inspect({ dir, manifest: small });
  assert.equal(st.present, false, "one of the two is not right");
  assert.equal(st.wrongSize.length, 1, "only b.gguf exists at a size that is not its own");
  assert.match(st.wrongSize[0], /^b\.gguf \(has 50 bytes, wants/, "the sizes are named");
  assert.deepEqual(st.missing, ["b.gguf"], "the right-sized file is not missing");
  assert.ok(!st.present, "and the model is not complete");
});

test("a file's address is the manifest's page with its path appended", T, () => {
  const url = fileUrl("https://huggingface.co/OWNER/REPO/", "ngram/table.gguf");
  assert.equal(url, "https://huggingface.co/OWNER/REPO/resolve/main/ngram/table.gguf");
  assert.equal(fileUrl("https://huggingface.co/OWNER/REPO", "a/b c.gguf"),
    "https://huggingface.co/OWNER/REPO/resolve/main/a/b%20c.gguf", "spaces are escaped, and / is kept");
});

test("a download writes the files, checks their sizes, and leaves the launcher", T, async () => {
  const dir = tmpdir();
  const seen = [];
  // A manifest of tiny sizes, so that the test does not write 53 GB.
  const small = { id: "test", name: "test", license: "Apache-2.0", source: "https://huggingface.co/O/R", size: 200, files: [
    { name: "model.gguf", bytes: 100, path: "model.gguf" },
    { name: "table.gguf", bytes: 100, path: "ngram/table.gguf" },
  ] };
  const dl2 = makeDownload({
    homeDir: "/tmp",
    send: (s) => seen.push(s),
    manifest: small,
    get: async (url, outFile) => {
      // The fake writes what the manifest asks for, which is what the size check then looks at.
      fs.writeFileSync(outFile, Buffer.alloc(100));
      seen.push("wrote " + path.basename(outFile));
      return { bytes: 100 };
    },
  });
  const res = await dl2.start({ dir });
  assert.equal(res.ok, true);
  for (const f of small.files) {
    assert.equal(fs.statSync(path.join(dir, f.path)).size, f.bytes, f.name + " is complete");
  }
  assert.ok(fs.existsSync(res.script), "the launcher was written beside the model");
  // The executable bit is asked for (the download writes the script with mode 0o755), but Windows
  // has no executable bit at all: mode there is read-only or not, and chmod does nothing. The
  // launcher is a shell script for a Mac or Linux, so on Windows the bit carries nothing either
  // way -- asking for it is checked, and having it is not required.
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(res.script).mode & 0o111 ? 1 : 0, 1, "and it can be run");
  }
  assert.ok(seen.some((s) => s.phase === "done"), "the page is told it finished");
});

test("a download that comes short is not kept", T, async () => {
  const dir = tmpdir();
  const small = { id: "t", name: "t", license: "Apache-2.0", source: "https://huggingface.co/O/R", size: 100, files: [
    { name: "model.gguf", bytes: 100, path: "model.gguf" },
  ] };
  const dl = makeDownload({
    homeDir: "/tmp",
    send: () => {},
    get: async (url, outFile) => { fs.writeFileSync(outFile, Buffer.alloc(10)); return { bytes: 10 }; },
    manifest: small,
  });
  await assert.rejects(dl.start({ dir }), /came 10 bytes and wanted 100/, "the size is named");
  assert.equal(fs.existsSync(path.join(dir, "model.gguf")), false, "a short file is put aside, not kept");
  assert.equal(fs.existsSync(path.join(dir, "model.gguf.part")), false, "and the half-written name is gone");
});

test("a file already the right size is not downloaded again", T, async () => {
  const dir = tmpdir();
  const small = { id: "t", name: "t", license: "Apache-2.0", source: "https://huggingface.co/O/R", size: 100, files: [
    { name: "model.gguf", bytes: 100, path: "model.gguf" },
  ] };
  fs.writeFileSync(path.join(dir, "model.gguf"), Buffer.alloc(100));
  let calls = 0;
  const dl = makeDownload({ homeDir: "/tmp", send: () => {}, get: async () => { calls++; return { bytes: 100 }; }, manifest: small });
  await dl.start({ dir });
  assert.equal(calls, 0, "nothing was fetched");
});

test("a file of the wrong size stops the download and is named, not replaced", T, async () => {
  const dir = tmpdir();
  const small = { id: "t", name: "t", license: "Apache-2.0", source: "https://huggingface.co/O/R", size: 100, files: [
    { name: "model.gguf", bytes: 100, path: "model.gguf" },
  ] };
  fs.writeFileSync(path.join(dir, "model.gguf"), Buffer.alloc(50));
  let calls = 0;
  const dl = makeDownload({ homeDir: "/tmp", send: () => {}, get: async () => { calls++; return { bytes: 100 }; }, manifest: small });
  await assert.rejects(dl.start({ dir }), /50 bytes and wants 100/, "what is on the disk is named");
  assert.equal(calls, 0, "nothing was downloaded over it");
  assert.equal(fs.statSync(path.join(dir, "model.gguf")).size, 50, "the file was left as it was");
});

test("only the files asked for are downloaded", T, async () => {
  const dir = tmpdir();
  const small = { id: "t", name: "t", license: "Apache-2.0", source: "https://huggingface.co/O/R", size: 200, files: [
    { name: "a.gguf", bytes: 100, path: "a.gguf" },
    { name: "b.gguf", bytes: 100, path: "b.gguf" },
  ] };
  const got = [];
  const dl = makeDownload({ homeDir: "/tmp", send: () => {}, manifest: small, get: async (url, outFile) => { got.push(path.basename(outFile)); fs.writeFileSync(outFile, Buffer.alloc(100)); return { bytes: 100 }; } });
  await dl.start({ dir, files: ["b.gguf"] });
  assert.deepEqual(got, ["b.gguf"], "only the one asked for");
  assert.equal(fs.existsSync(path.join(dir, "a.gguf")), false);
});

test("the launcher the download writes names the model's files and the GPU flags", T, () => {
  const script = bundled.LAUNCHER;
  assert.match(script, /llama-server/, "it runs llama-server");
  assert.ok(script.includes(bundled.MANIFEST.files[0].name), "it names the weights");
  assert.ok(script.includes(bundled.MANIFEST.files[1].name), "and the n-gram table");
  assert.match(script, /--ple/, "the table is loaded with --ple, not linked");
  assert.match(script, /-ngl 99/, "the layers go on the GPU");
  assert.match(script, /\/opt\/homebrew\/bin\/llama-server/, "it falls back to Homebrew, where PATH may lack it");
  assert.match(script, /--temp 1\.0/, "Qwen's sampling defaults for thinking mode");
  assert.ok(script.startsWith("#!/bin/bash"), "it is a shell script");
});
