"use strict";
// What write_file shows when it replaces a file (a diff on the approval card), and the list of
// backups with putting one back (writetools.js listBackups, restoreBackup).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const wt = require("../writetools");

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-fb-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const root = path.join(base, "r" + ++n);
  const backups = path.join(base, "b" + n);
  fs.mkdirSync(root, { recursive: true });
  return { root, backups, opts: (extra) => Object.assign({ roots: [root], denyDirs: [], backupDir: backups, mode: "run" }, extra) };
};
const lines = (...l) => l.join("\n") + "\n";
const text = (d) => d.map((x) => x.t + (x.n === null ? "" : x.n) + ":" + x.text).join("|");

test("replaceDiff: one changed line, with two lines around it", () => {
  const r = wt.replaceDiff(lines("a", "b", "c", "d", "e", "f", "g"), lines("a", "b", "c", "D", "e", "f", "g"));
  assert.equal(text(r.diff), " 2:b| 3:c|-4:d|+:D| 5:e| 6:f");
  assert.equal(r.diffCut, 0);
});

test("replaceDiff: separate changes are joined by '...', and added and removed lines line up", () => {
  const old = lines(...Array.from({ length: 20 }, (_, i) => "l" + (i + 1)));
  const neu = old.replace("l3\n", "").replace("l15\n", "l15\nNEW\n");
  const r = wt.replaceDiff(old, neu);
  const t = text(r.diff);
  assert.match(t, /-3:l3/);
  assert.match(t, /\|\+:NEW\|/);
  assert.ok(r.diff.some((d) => d.text === "..." && d.t === " " && d.n === null), "a gap between the two changes");
  assert.equal(r.diff.filter((d) => d.t === "-").length, 1);
  assert.equal(r.diff.filter((d) => d.t === "+").length, 1);
  assert.ok(!t.includes("l8"), "the lines far from a change are not shown");
});

test("replaceDiff: nothing changes -> an empty diff; line ends do not count as a change", () => {
  assert.deepEqual(wt.replaceDiff("a\nb\n", "a\nb\n"), { diff: [] });
  assert.deepEqual(wt.replaceDiff("a\r\nb\r\n", "a\nb\n"), { diff: [] });
});

test("replaceDiff: a file with a new start, a new end, or a whole new text", () => {
  assert.equal(text(wt.replaceDiff("b\nc\n", "a\nb\nc\n").diff), "+:a| 1:b| 2:c");
  assert.equal(text(wt.replaceDiff("a\nb\n", "a\nb\nc\n").diff), " 1:a| 2:b|+:c| 3:");
  const all = wt.replaceDiff("x\ny\n", "p\nq\nr\n");
  assert.equal(all.diff.filter((d) => d.t === "-").length, 2);
  assert.equal(all.diff.filter((d) => d.t === "+").length, 3);
});

test("replaceDiff: more changes than fit are cut, and the count says how many", () => {
  const old = lines(...Array.from({ length: 400 }, (_, i) => "old" + i));
  const neu = lines(...Array.from({ length: 400 }, (_, i) => "new" + i));
  const r = wt.replaceDiff(old, neu);
  assert.equal(r.diff.length, wt.WRITE_LIMITS.diffLines);
  assert.equal(r.diffCut, 801 - wt.WRITE_LIMITS.diffLines, "400 removed, 400 added, and the empty line after the last newline");
});

test("replaceDiff: a huge middle is shown as removed then added, without the table", () => {
  const k = Math.ceil(Math.sqrt(wt.WRITE_LIMITS.diffCells)) + 5;
  const r = wt.replaceDiff(lines(...Array.from({ length: k }, (_, i) => "a" + i)), lines(...Array.from({ length: k }, (_, i) => "b" + i)));
  assert.equal(r.diff[0].t, "-");
  assert.equal(r.diffCut, 2 * k + 1 - wt.WRITE_LIMITS.diffLines);
});

test("write_file's card for a replaced file carries the diff; a new file has none", async () => {
  const f = fresh();
  const p = path.join(f.root, "a.txt");
  fs.writeFileSync(p, lines("one", "two", "three"));
  const c = await wt.runWriteTool("write_file", { path: p, content: lines("one", "TWO", "three"), overwrite: true }, f.opts({ mode: "check" }));
  assert.equal(c.ok, true);
  assert.equal(text(c.card.diff), " 1:one|-2:two|+:TWO| 3:three| 4:");
  assert.equal(c.card.preview, lines("one", "TWO", "three"), "the new text is still there for a card that shows it");
  const same = await wt.runWriteTool("write_file", { path: p, content: lines("one", "two", "three"), overwrite: true }, f.opts({ mode: "check" }));
  assert.deepEqual(same.card.diff, []);
  const neu = await wt.runWriteTool("write_file", { path: path.join(f.root, "new.txt"), content: "x" }, f.opts({ mode: "check" }));
  assert.equal(neu.card.diff, undefined);
});

test("write_file does not replace a binary file, and its card has no diff for a file over the size limit", async () => {
  const f = fresh();
  const p = path.join(f.root, "b.bin");
  fs.writeFileSync(p, Buffer.from([1, 2, 0, 3, 4]));
  const c = await wt.runWriteTool("write_file", { path: p, content: "text", overwrite: true }, f.opts({ mode: "check" }));
  assert.equal(c.ok, false, "a binary file is not replaced with text at all");
  const big = path.join(f.root, "big.txt");
  fs.writeFileSync(big, "x\n".repeat((wt.WRITE_LIMITS.diffFileBytes >> 1) + 10));
  const d = await wt.runWriteTool("write_file", { path: big, content: "y\n", overwrite: true }, f.opts({ mode: "check" }));
  assert.equal(d.card.diff, undefined);
});

test("every replaced file is listed with the file it came from, newest first", async () => {
  const f = fresh();
  const a = path.join(f.root, "a.txt");
  const b = path.join(f.root, "b.txt");
  fs.writeFileSync(a, "a1");
  fs.writeFileSync(b, "b1");
  await wt.runWriteTool("write_file", { path: a, content: "a2", overwrite: true }, f.opts());
  await new Promise((r) => setTimeout(r, 5));
  await wt.runWriteTool("write_file", { path: b, content: "b2", overwrite: true }, f.opts());
  await wt.runWriteTool("edit_file", { path: a, old_text: "a2", new_text: "a3" }, f.opts());
  const rows = await wt.listBackups(f.backups);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.original), [a, b, a]);
  assert.equal(fs.readFileSync(rows[0].backup, "utf8"), "a2");
  assert.equal(fs.readFileSync(rows[2].backup, "utf8"), "a1");
  assert.ok(rows[0].t >= rows[1].t && rows[1].t >= rows[2].t);
  assert.equal(rows[0].size, 2);
  assert.deepEqual(await wt.listBackups(f.backups, 2).then((x) => x.length), 2);
});

test("a copy that was removed drops out of the list; a bad line or a path outside is ignored", async () => {
  const f = fresh();
  const a = path.join(f.root, "a.txt");
  fs.writeFileSync(a, "a1");
  await wt.runWriteTool("write_file", { path: a, content: "a2", overwrite: true }, f.opts());
  const [row] = await wt.listBackups(f.backups);
  const outside = path.join(f.root, "elsewhere.txt");
  fs.writeFileSync(outside, "secret");
  fs.appendFileSync(f.backups + ".index.jsonl", "not json\n" + JSON.stringify({ t: 1, backup: outside, original: a, size: 6 }) + "\n{}\n");
  assert.equal((await wt.listBackups(f.backups)).length, 1);
  fs.unlinkSync(row.backup);
  assert.deepEqual(await wt.listBackups(f.backups), []);
  assert.deepEqual(await wt.listBackups(path.join(base, "no-such-folder")), []);
});

test("restoring puts the copy back, after copying what is there now", async () => {
  const f = fresh();
  const a = path.join(f.root, "a.txt");
  fs.writeFileSync(a, "version 1");
  await wt.runWriteTool("write_file", { path: a, content: "version 2", overwrite: true }, f.opts());
  const [row] = await wt.listBackups(f.backups);
  const r = await wt.restoreBackup(f.backups, row.backup);
  assert.equal(r.restored, a);
  assert.equal(fs.readFileSync(a, "utf8"), "version 1");
  assert.equal(fs.readFileSync(r.previous, "utf8"), "version 2", "the version it replaced is a backup too");
  const rows = await wt.listBackups(f.backups);
  assert.equal(rows.length, 2);
  assert.deepEqual(fs.readdirSync(f.root), ["a.txt"], "no temporary file is left");
  // And restoring that one undoes the restore.
  await wt.restoreBackup(f.backups, r.previous);
  assert.equal(fs.readFileSync(a, "utf8"), "version 2");
});

test("restoring a file that was deleted makes it again; a missing folder or a non-file is refused", async () => {
  const f = fresh();
  const a = path.join(f.root, "a.txt");
  fs.writeFileSync(a, "v1");
  await wt.runWriteTool("write_file", { path: a, content: "v2", overwrite: true }, f.opts());
  const [row] = await wt.listBackups(f.backups);
  fs.unlinkSync(a);
  const r = await wt.restoreBackup(f.backups, row.backup);
  assert.equal(r.previous, null);
  assert.equal(fs.readFileSync(a, "utf8"), "v1");

  fs.unlinkSync(a);
  fs.mkdirSync(a); // a folder where the file was
  await assert.rejects(wt.restoreBackup(f.backups, row.backup), /not a plain file/);
  fs.rmdirSync(a);
  fs.rmSync(f.root, { recursive: true });
  await assert.rejects(wt.restoreBackup(f.backups, row.backup), /not there any more/);
});

test("only a copy that is in the list can be restored", async () => {
  const f = fresh();
  const a = path.join(f.root, "a.txt");
  fs.writeFileSync(a, "v1");
  const stray = path.join(f.root, "stray.txt");
  fs.writeFileSync(stray, "evil");
  await assert.rejects(wt.restoreBackup(f.backups, stray), /not in the list/);
  await assert.rejects(wt.restoreBackup(f.backups, ""), /not in the list/);
  await assert.rejects(wt.restoreBackup(f.backups, path.join(f.backups, "..", "x")), /not in the list/);
  assert.equal(fs.readFileSync(a, "utf8"), "v1");
});
