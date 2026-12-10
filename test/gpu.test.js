"use strict";
// The graphics card, for the tray indicator (gpu.js, gpu.ps1). The real driver setting is never
// written here: the router is tested with a fake that stands for the script, and the script itself
// is only run with a mode that makes it stop before it touches anything.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const gpu = require("../gpu");

// What gpu.ps1 prints after it has set a mode and read the setting back.
const VALUE = { Integrated: "00000000", Auto: "00000010", Nvidia: "00000001" };
const readback = (mode) => "0x10F9DC80=0x" + VALUE[mode] + " 0x10F9DC81=0x" + VALUE[mode];

test("apply asks for the mode and answers with the read-back the script printed", async () => {
  const asked = [];
  const router = gpu.createRouter({ run: async (mode) => { asked.push(mode); return { code: 0, stdout: "before: x\r\n" + readback(mode === "Show" ? "Auto" : mode) + "\r\n", stderr: "" }; } });
  assert.equal(await router.apply("Integrated"), readback("Integrated"));
  assert.equal(await router.apply("Auto"), readback("Auto"));
  assert.equal(await router.apply("Nvidia"), readback("Nvidia"));
  assert.equal(await router.show(), readback("Auto"));
  assert.deepEqual(asked, ["Integrated", "Auto", "Nvidia", "Show"]);
});

test("a read-back that is not the mode asked for is not a success", async () => {
  const says = (line) => gpu.createRouter({ run: async () => ({ code: 0, stdout: line + "\r\n", stderr: "" }) });
  await assert.rejects(says(readback("Nvidia")).apply("Integrated"), /did not confirm Integrated/);
  await assert.rejects(says("0x10F9DC80=status -160 0x10F9DC81=status -160").apply("Integrated"), /did not confirm/);
  await assert.rejects(says("0x10F9DC80=0x00000000 0x10F9DC81=0x00000001").apply("Integrated"), /did not confirm/, "both values must match");
  await assert.rejects(says("something else").apply("Auto"), /did not confirm Auto/);
  assert.equal(await says(readback("Auto") + " (already set, nothing written)").apply("Auto"), readback("Auto") + " (already set, nothing written)");
  assert.equal(await says("0x10f9dc80=0x00000010 0x10f9dc81=0x00000010").apply("Auto"), "0x10f9dc80=0x00000010 0x10f9dc81=0x00000010", "in either case");
});

test("LLMCHAT_NO_GPU makes the graphics helper refuse, so a test can never reach the card", async () => {
  const before = process.env.LLMCHAT_NO_GPU;
  process.env.LLMCHAT_NO_GPU = "1";
  try {
    const r = await gpu.runScript("Integrated", {});
    assert.equal(r.code, -1);
    assert.match(r.stderr, /switched off/);
    assert.equal(await gpu.usedMiB(), -1);
    assert.equal(await gpu.memoryText(), "");
    await assert.rejects(gpu.createRouter().apply("Integrated"), /switched off/);
  } finally {
    if (before === undefined) delete process.env.LLMCHAT_NO_GPU; else process.env.LLMCHAT_NO_GPU = before;
  }
});

test("a failed script throws what it said on its error output, else the exit code", async () => {
  const fails = (r) => gpu.createRouter({ run: async () => r }).apply("Nvidia");
  await assert.rejects(fails({ code: 1, stdout: "", stderr: "DRS_SetSetting 0x10F9DC80 failed: -137 (needs an elevated prompt)\r\n" }), /needs an elevated prompt/);
  await assert.rejects(fails({ code: 1, stdout: "", stderr: "" }), /failed \(exit 1\)/);
  await assert.rejects(fails({ code: -1, stdout: "", stderr: "Timed out after 30 seconds." }), /Timed out/);
});

test("only Integrated, Auto and Nvidia can be applied", async () => {
  let ran = 0;
  const router = gpu.createRouter({ run: async () => { ran++; return { code: 0, stdout: "ok", stderr: "" }; } });
  for (const bad of ["Show", "Holders", "integrated", "", undefined, "Nvidia; calc"]) await assert.rejects(router.apply(bad), /Unknown graphics mode/, String(bad));
  assert.equal(ran, 0, "the script is not run for a mode it was not given");
  assert.deepEqual(gpu.MODES, ["Integrated", "Auto", "Nvidia"]);
});

test("holders: the busiest card, without the server and the desktop, the biggest first", () => {
  const rows = [
    { name: "llama-server", luid: "0xA", mb: 14000 },
    { name: "dwm", luid: "0xA", mb: 300 },
    { name: "chrome", luid: "0xA", mb: 900 },
    { name: "chrome", luid: "0xA", mb: 600 },
    { name: "game", luid: "0xA", mb: 2200 },
    { name: "tiny", luid: "0xA", mb: 40 },
    { name: "intelapp", luid: "0xB", mb: 5000 },          // another, smaller card: not counted
    { name: "System", luid: "0xA", mb: 120 },
  ];
  assert.deepEqual(gpu.pickHolders(rows, { serverProcess: "llama-server", minMB: 100, top: 3 }), [{ name: "game", mb: 2200 }, { name: "chrome", mb: 1500 }]);
  // the server's own name is skipped with or without .exe, and whatever case
  assert.equal(gpu.pickHolders(rows, { serverProcess: "LLAMA-SERVER.EXE" }).some((h) => /llama/i.test(h.name)), false);
  assert.deepEqual(gpu.pickHolders(rows, { serverProcess: "llama-server", top: 1 }).map((h) => h.name), ["game"]);
  assert.deepEqual(gpu.pickHolders([], {}), []);
  assert.deepEqual(gpu.pickHolders("not a list", {}), []);
  assert.deepEqual(gpu.pickHolders([{ name: 5 }, null, { name: "x", luid: "a", mb: "many" }], {}), []);
});

test("holders are named in gigabytes", () => {
  assert.equal(gpu.formatHolders([{ name: "game", mb: 2252 }, { name: "chrome", mb: 1500 }]), "game (2.2 GB), chrome (1.5 GB)");
  assert.equal(gpu.formatHolders([]), "");
});

test("holders(): what the script printed, or nothing when it fails or prints rubbish", async () => {
  const rows = JSON.stringify([{ name: "game", luid: "0xA", mb: 2000 }, { name: "llama-server", luid: "0xA", mb: 9000 }]);
  assert.deepEqual(await gpu.holders({ serverProcess: "llama-server" }, { run: async () => ({ code: 0, stdout: rows + "\r\n", stderr: "" }) }), [{ name: "game", mb: 2000 }]);
  assert.deepEqual(await gpu.holders({}, { run: async () => ({ code: 1, stdout: "", stderr: "no counters" }) }), []);
  assert.deepEqual(await gpu.holders({}, { run: async () => ({ code: 0, stdout: "{not json", stderr: "" }) }), []);
  assert.deepEqual(await gpu.holders({}, { run: async () => { throw new Error("boom"); } }), []);
});

test("gpu.ps1 really runs through runScript, and a mode it does not know is refused before anything is done", async (t) => {
  const r = await gpu.runScript("Bogus", {});
  if (r.code === -1 && !/Unknown mode/.test(r.stderr)) { t.skip("no PowerShell here: " + r.stderr); return; }
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /Unknown mode 'Bogus'/);
  assert.equal(r.stdout.trim(), "", "nothing was done for it");
});

test("a script that says nothing is a failure, not a success", async () => {
  const router = gpu.createRouter({ run: async () => ({ code: 0, stdout: "\r\n", stderr: "" }) });
  await assert.rejects(router.apply("Nvidia"), /said nothing/);
  await assert.rejects(router.show(), /said nothing/);
});

test("the script fits on a command line with room to spare (it goes as an -EncodedCommand)", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "gpu.ps1"), "utf8");
  assert.ok(Buffer.from(text, "utf16le").toString("base64").length < 24000);
});

test("gpu.ps1 names every mode the app can ask for, and the two NVIDIA settings it writes", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "gpu.ps1"), "utf8");
  for (const m of [...gpu.MODES, "Show", "Holders"]) assert.ok(text.includes("'" + m + "'"), m);
  assert.ok(text.includes("0x10F9DC80u") && text.includes("0x10F9DC81u"));
  assert.match(text, /Integrated = 0x00; Auto = 0x10; Nvidia = 0x01/);
});

test("runScript reports a script it cannot read, and a shell that is not there, without throwing", async () => {
  const a = await gpu.runScript("Show", { scriptPath: path.join(__dirname, "no-such.ps1") });
  assert.equal(a.code, -1);
  assert.match(a.stderr, /could not be read/);
  const b = await gpu.runScript("Show", { pwsh: path.join(__dirname, "no-such-shell.exe"), timeoutMs: 5000 });
  assert.equal(b.code, -1);
  assert.ok(b.stderr.length > 0);
});

test("a failure from Windows PowerShell 5.1 is the message, not its CLIXML wrapper", async () => {
  const stderr = "#< CLIXML\r\nneeds an elevated prompt\r\n<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\"><Obj S=\"progress\" RefId=\"0\"><TN RefId=\"0\"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N=\"SourceId\">1</I64></MS></Obj></Objs>";
  assert.equal(gpu.lastLine(stderr), "needs an elevated prompt");
  await assert.rejects(gpu.createRouter({ run: async () => ({ code: 1, stdout: "", stderr }) }).apply("Integrated"), /^Error: needs an elevated prompt$/);
  assert.equal(gpu.lastLine("one\r\ntwo\r\n"), "two");
});
