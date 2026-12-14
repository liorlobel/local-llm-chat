"use strict";
// Downloading the model the app was set up around (bundledmodel.js holds the manifest).
//
// A download is asked for by the page and runs here. It goes file by file into a temporary name and
// is renamed when the whole file has arrived and its size matches the manifest, so that a download
// cut short -- a full disk, a stopped network, a window closed -- leaves the old file, not half of
// a new one, and is never taken for a finished one. A file already the right size is not downloaded
// again.
//
// The source is the model's own page on Hugging Face. It is not the app's release server, and this
// module never touches the app's data folder.
//
// Everything that reaches the system (fetch, the filesystem, spawning) comes in through `deps`, so
// the logic is tested with fakes; `makeDownload` builds the real one.

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const zlib = require("zlib");

const CHUNK_LOG_BYTES = 512 * 1024 * 1024; // how often progress is reported
const TIMEOUT_MS = 30 * 60 * 1000; // a 38 GB file on a slow link is slow, not dead

// A Hugging Face file's download address. `resolve` may point at a mirror; the manifest's path is
// appended as-is.
function fileUrl(source, relPath) {
  const base = String(source).replace(/\/+$/, "");
  return base + "/resolve/main/" + String(relPath).split("/").map(encodeURIComponent).join("/");
}

// GETs a URL into a file under a temporary name, and answers with the bytes written.
// deps.get(url, outFile) -> Promise<{ bytes }>, rejecting on anything that went wrong.
function defaultGet(url, outFile) {
  return new Promise((resolve, reject) => {
    const tmp = outFile + ".part";
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    let got = 0;
    const req = https.get(url, (res) => {
      // A redirect: Hugging Face answers 302 to a CDN. Followed by hand, because fetch's own
      // redirect would re-send the request elsewhere without a word about it (as postChat in main.js).
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        defaultGet(res.headers.location, outFile).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("The server answered " + res.statusCode + " for " + url));
        return;
      }
      // A compressed answer would make the size check meaningless, so none is asked for.
      let stream = res;
      const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(zlib.createGunzip());
      else if (enc === "deflate") stream = res.pipe(zlib.createInflate());
      const fd = fs.openSync(tmp, "w");
      let done = false;
      const finish = (fn) => {
        if (done) return;
        done = true;
        try { fs.closeSync(fd); } catch (e) { /* already closed */ }
        fn();
      };
      stream.on("data", (buf) => { got += buf.length; });
      stream.on("error", (e) => {
        finish(() => { try { fs.unlinkSync(tmp); } catch (e2) { /* nothing was made */ } reject(e); });
      });
      stream.on("end", () => {
        finish(() => {
          try { fs.renameSync(tmp, outFile); } catch (e) {
            try { fs.unlinkSync(tmp); } catch (e2) { /* nothing was made */ }
            reject(e);
            return;
          }
          resolve({ bytes: got });
        });
      });
      stream.pipe(fs.createWriteStream(null, { fd }));
    });
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(new Error("The download timed out.")); });
    req.on("error", (e) => reject(e));
  });
}

function makeDownload(deps) {
  const MANIFEST = (deps && deps.manifest) || require("./bundledmodel").MANIFEST;
  const get = (deps && deps.get) || defaultGet;
  const statSize = (f) => { try { return fs.statSync(f).size; } catch (e) { return -1; } };

  // Runs in the background; the page is told through `send` as it goes. Returns a promise for the
  // whole download, so a test can await it.
  function start(opts) {
    const dir = (opts && opts.dir) || require("./bundledmodel").modelsDir((deps && deps.homeDir) || require("os").homedir());
    const only = opts && Array.isArray(opts.files) ? opts.files : null;
    const files = only
      ? MANIFEST.files.filter((f) => only.indexOf(f.name) !== -1)
      : MANIFEST.files;
    if (!files.length) return Promise.reject(new Error("There is nothing to download."));

    let cancelled = false;
    const api = {
      dir,
      cancel: () => { cancelled = true; },
      get cancelled() { return cancelled; },
    };

    const run = (async () => {
      for (const f of files) {
        if (cancelled) {
          const err = new Error("Stopped. Nothing that finished is lost; the rest can be downloaded again.");
          err.stopped = true;
          throw err;
        }
        const full = path.join(dir, f.path);
        const have = statSize(full);
        if (have === f.bytes) {
          send({ phase: "file-done", name: f.name, bytes: f.bytes, already: true });
          continue;
        }
        if (have > 0) {
          // A file of the wrong size is left where it is and named, rather than downloaded over:
          // the user should see what is on the disk before it is replaced.
          const err = new Error(f.name + " is on the disk at " + have.toLocaleString("en-US") +
            " bytes and wants " + f.bytes.toLocaleString("en-US") +
            ". Delete it (or finish it elsewhere) and download again.");
          err.blocked = f.name;
          throw err;
        }
        send({ phase: "file-start", name: f.name, bytes: f.bytes, of: files.length });
        // The folder is made here, not by the fetch: a table under ngram/ is not there yet, and the
        // download must not depend on the fetch doing it.
        fs.mkdirSync(path.dirname(full), { recursive: true });
        await get(fileUrl(MANIFEST.source, f.path), full);
        const after = statSize(full);
        if (after !== f.bytes) {
          try { fs.unlinkSync(full); } catch (e) { /* nothing to remove */ }
          const err = new Error(f.name + " came " + (after < 0 ? "short" : after.toLocaleString("en-US") + " bytes") +
            " and wanted " + f.bytes.toLocaleString("en-US") + ". It was put aside, not kept.");
          err.short = f.name;
          throw err;
        }
        send({ phase: "file-done", name: f.name, bytes: after });
      }
      // The launcher is written here, with the model: a script inside the app's bundle would name a
      // folder inside the signed app, where nothing can be written.
      const script = path.join(dir, "start.sh");
      fs.writeFileSync(script, require("./bundledmodel").LAUNCHER, { mode: 0o755 });
      send({ phase: "done", dir, script, port: 8080 });
      return { ok: true, dir, script };
    })();

    return run;
  }

  function send(state) {
    if (deps && typeof deps.send === "function") deps.send(state);
  }

  return { start, MANIFEST };
}

module.exports = { makeDownload, fileUrl, defaultGet, TIMEOUT_MS };
