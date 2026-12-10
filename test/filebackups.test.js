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
  // (the empty line after a final newline is not a line: it is not shown, nor counted)
  assert.equal(text(wt.replaceDiff("a\nb\n", "a\nb\nc\n").diff), " 1:a| 2:b|+:c");
  const all = wt.replaceDiff("x\ny\n", "p\nq\nr\n");
  assert.equal(all.diff.filter((d) => d.t === "-").length, 2);
  assert.equal(all.diff.filter((d) => d.t === "+").length, 3);
});

// The rows of a diff that were cut: the lines that are on the card and the lines a marker row
// counts are all the lines of the change, and the card has both the removed and the added ones.
const kinds = (diff) => ({
  removed: diff.filter((d) => d.t === "-").length,
  added: diff.filter((d) => d.t === "+").length,
  markers: diff.filter((d) => d.t === " " && d.n === null && /^\[\.\.\. [\d,]+ more (removed|added) lines\]$/.test(d.text)).map((d) => d.text),
});

test("replaceDiff: more changes than fit are cut, both sides stay on the card, and the markers count lines", () => {
  const limit = wt.WRITE_LIMITS.diffLines;
  const old = lines(...Array.from({ length: 400 }, (_, i) => "old" + i));
  const neu = lines(...Array.from({ length: 400 }, (_, i) => "new" + i));
  const r = wt.replaceDiff(old, neu);
  assert.equal(r.diff.length, limit);
  const k = kinds(r.diff);
  // half of the rows each, the last row of each half is its marker
  assert.deepEqual([k.removed, k.added], [limit / 2 - 1, limit / 2 - 1]);
  assert.deepEqual(k.markers, ["[... 341 more removed lines]", "[... 341 more added lines]"]);
  assert.equal(r.diff[0].text, "old0");
  assert.equal(r.diff[limit / 2].text, "new0", "the added lines start where the removed ones end");
  assert.equal(r.diffCutRemoved, 341, "400 lines, 59 of them on the card");
  assert.equal(r.diffCutAdded, 341);
  assert.equal(r.diffCut, 0, "a marker row counts every one of them: nothing is left for the end of the card");
  assert.equal(k.removed + r.diffCutRemoved, 400, "the lines of the card and the lines not shown are the lines of the file");
});

test("replaceDiff: a huge middle is shown as removed then added, without the table, and both are on the card", () => {
  const k = Math.ceil(Math.sqrt(wt.WRITE_LIMITS.diffCells)) + 5;
  const r = wt.replaceDiff(lines(...Array.from({ length: k }, (_, i) => "a" + i)), lines(...Array.from({ length: k }, (_, i) => "b" + i)));
  assert.equal(r.diff[0].t, "-");
  const c = kinds(r.diff);
  assert.equal(r.diff.length, wt.WRITE_LIMITS.diffLines);
  assert.ok(c.added > 0 && c.removed > 0, "the added lines are not left out because the removed ones came first");
  assert.equal(c.removed + r.diffCutRemoved, k);
  assert.equal(c.added + r.diffCutAdded, k);
  assert.equal(r.diffCut, 0);
});

test("replaceDiff: a rewrite of any size shows what goes out and what comes in, and every line is either on the card or counted", () => {
  const limit = wt.WRITE_LIMITS.diffLines;
  for (const [o, n] of [[1, 1], [1, 500], [50, 500], [60, 60], [61, 61], [100, 120], [119, 120], [120, 120], [121, 121], [500, 1], [500, 500], [5000, 1], [5000, 5000]]) {
    const r = wt.replaceDiff(lines(...Array.from({ length: o }, (_, i) => "old " + i)), lines(...Array.from({ length: n }, (_, i) => "new " + i)));
    const c = kinds(r.diff);
    const what = o + " -> " + n;
    assert.ok(r.diff.length <= limit, what + ": " + r.diff.length + " rows");
    assert.ok(c.removed > 0 && c.added > 0, what + ": both sides are on the card");
    assert.equal(c.removed + (r.diffCutRemoved || 0), o, what + ": removed lines");
    assert.equal(c.added + (r.diffCutAdded || 0), n, what + ": added lines");
    assert.equal(r.diffCut, 0, what);
    // a marker only where lines are left out, and it says how many
    assert.equal(c.markers.length, (r.diffCutRemoved ? 1 : 0) + (r.diffCutAdded ? 1 : 0), what);
    if (r.diffCutRemoved) assert.ok(c.markers.includes("[... " + r.diffCutRemoved.toLocaleString("en-US") + " more removed lines]"), what);
    if (r.diffCutAdded) assert.ok(c.markers.includes("[... " + r.diffCutAdded.toLocaleString("en-US") + " more added lines]"), what);
  }
  // one that fits has no cut at all
  const fits = wt.replaceDiff(lines(...Array.from({ length: 60 }, (_, i) => "old " + i)), lines(...Array.from({ length: 60 }, (_, i) => "new " + i)));
  assert.deepEqual([fits.diff.length, fits.diffCut, fits.diffCutRemoved, fits.diffCutAdded], [120, 0, undefined, undefined]);
});

test("replaceDiff: the count is of changed lines, not of rows: not the context, not the gaps, not the empty line after a final newline", () => {
  const old = Array.from({ length: 1000 }, (_, i) => "line " + (i + 1));
  const neu = old.map((l, i) => (i % 6 === 2 ? "CHANGED " + i : l));
  const total = 167; // every sixth line, from the third
  const r = wt.replaceDiff(lines(...old), lines(...neu));
  const c = kinds(r.diff);
  assert.ok(r.diff.some((d) => d.text === "..."), "there are gaps between the changes");
  assert.ok(r.diff.some((d) => d.t === " " && d.text !== "..."), "and context around them");
  assert.ok(r.diff.length <= wt.WRITE_LIMITS.diffLines);
  assert.equal(r.diffCutRemoved, total - c.removed);
  assert.equal(r.diffCutAdded, total - c.added);
  assert.equal(r.diffCut, r.diffCutRemoved + r.diffCutAdded, "every line left out is one after the last row of the card");
  assert.equal(c.removed + c.added + r.diffCut, 2 * total, "each of the 167 lines changed: one removed, one added");
  assert.deepEqual(c.markers, []);
  // the empty line after a final newline is not a line, on either side
  assert.equal(text(wt.replaceDiff("a\n", "a\nb\n").diff), " 1:a|+:b");
  assert.equal(text(wt.replaceDiff("a\r\nb\r\n", "a\nB\n").diff), " 1:a|-2:b|+:B");
  assert.equal(text(wt.replaceDiff("", "x\n").diff), "+:x");
  assert.equal(text(wt.replaceDiff("x\n", "").diff), "-1:x");
  assert.deepEqual(wt.replaceDiff("", ""), { diff: [] });
  // ... but the final newline itself, added or taken away, is a change, and the card shows it
  assert.equal(text(wt.replaceDiff("a\nb", "a\nb\n").diff), " 1:a| 2:b|+:");
  assert.equal(text(wt.replaceDiff("a\nb\n", "a\nb").diff), " 1:a| 2:b|-3:");
});

test("replaceDiff: a rewrite that does not fit, and changes below it that are not on the card at all, are counted apart", () => {
  const old = [];
  const neu = [];
  for (let i = 0; i < 300; i++) { old.push("old " + i); neu.push("new " + i); }
  for (let i = 0; i < 20; i++) { old.push("keep " + i); neu.push("keep " + i); }
  for (let i = 0; i < 3; i++) { old.push("late old " + i); neu.push("late new " + i); }
  const r = wt.replaceDiff(lines(...old), lines(...neu));
  const c = kinds(r.diff);
  assert.equal(r.diff.length, wt.WRITE_LIMITS.diffLines);
  assert.deepEqual(c.markers, ["[... 241 more removed lines]", "[... 241 more added lines]"]);
  assert.equal(r.diffCut, 6, "3 removed and 3 added lines below, which no row of the card reaches");
  assert.equal(r.diffCutRemoved, 241 + 3, "all the removed lines that are not on the card");
  assert.equal(r.diffCutAdded, 241 + 3);
  assert.equal(c.removed + r.diffCutRemoved, 303);
  assert.equal(c.added + r.diffCutAdded, 303);
  // with room for less than a line and a marker of each side, the next change is left to the count
  const a = Array.from({ length: 57 }, (_, i) => "old " + i).concat(["keep 1", "keep 2", "keep 3", "keep 4", "late old 1", "late old 2", "late old 3"]);
  const b = Array.from({ length: 57 }, (_, i) => "new " + i).concat(["keep 1", "keep 2", "keep 3", "keep 4", "late new 1", "late new 2", "late new 3"]);
  const few = wt.replaceDiff(lines(...a), lines(...b));
  assert.equal(few.diff.length, 118, "114 rows of the first change and the four lines after it");
  assert.deepEqual([few.diffCut, few.diffCutRemoved, few.diffCutAdded], [6, 3, 3]);
  assert.deepEqual(kinds(few.diff).markers, []);
});

test("write_file's card says what it does not show: marker rows in the diff, the counts, and the warning", async () => {
  const f = fresh();
  const p = path.join(f.root, "big.txt");
  fs.writeFileSync(p, lines(...Array.from({ length: 200 }, (_, i) => "old " + i)));
  const c = await wt.runWriteTool("write_file", { path: p, content: lines(...Array.from({ length: 200 }, (_, i) => "new " + i)), overwrite: true }, f.opts({ mode: "check" }));
  assert.equal(c.ok, true, c.text);
  const k = kinds(c.card.diff);
  assert.ok(k.removed > 0 && k.added > 0, "the lines that go out and the lines that come in are both on the card");
  assert.deepEqual(k.markers, ["[... 141 more removed lines]", "[... 141 more added lines]"]);
  assert.deepEqual([c.card.diffCut, c.card.diffCutRemoved, c.card.diffCutAdded], [0, 141, 141]);
  assert.ok((c.card.warnings || []).some((w) => /Not all of this change is shown/.test(w)), "the markers alone raise the warning");
  assert.equal(c.card.longLines, undefined);
  // a change that fits has none of this
  fs.writeFileSync(p, lines("a", "b"));
  const small = await wt.runWriteTool("write_file", { path: p, content: lines("a", "B"), overwrite: true }, f.opts({ mode: "check" }));
  assert.deepEqual([small.card.diffCut, small.card.diffCutRemoved, small.card.diffCutAdded, small.card.warnings], [0, undefined, undefined, undefined]);
});

test("write_file's card for a replaced file carries the diff; a new file has none", async () => {
  const f = fresh();
  const p = path.join(f.root, "a.txt");
  fs.writeFileSync(p, lines("one", "two", "three"));
  const c = await wt.runWriteTool("write_file", { path: p, content: lines("one", "TWO", "three"), overwrite: true }, f.opts({ mode: "check" }));
  assert.equal(c.ok, true);
  assert.equal(text(c.card.diff), " 1:one|-2:two|+:TWO| 3:three");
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
