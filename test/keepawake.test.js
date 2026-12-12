"use strict";
// Keeping a Mac awake while the app has work (keepawake.js): a reply, a tool run or a connected phone holds
// Electron's power-save blocker, and it is let go a minute after the last of them. Fake timers and a fake
// blocker: nothing here touches the system.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createKeepAwake, HOLD_MS, POLL_MS } = require("../keepawake");

// Timers that run when the test says so.
function clock() {
  let now = 0;
  let next = 0;
  const timers = new Map();
  const make = (fn, ms, repeat) => {
    const t = { id: ++next, at: now + ms, ms, fn, repeat, unref() { this.unrefd = true; return this; } };
    timers.set(t.id, t);
    return t;
  };
  return {
    setTimeout: (fn, ms) => make(fn, ms, false),
    setInterval: (fn, ms) => make(fn, ms, true),
    clearTimeout: (t) => { if (t) timers.delete(t.id); },
    clearInterval: (t) => { if (t) timers.delete(t.id); },
    pending: () => [...timers.values()],
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        now = due.at;
        if (due.repeat) due.at = now + due.ms; else timers.delete(due.id);
        due.fn();
      }
      now = target;
    },
  };
}

// A power-save blocker that records what it was asked.
function blocker(opts) {
  const o = opts || {};
  const log = [];
  let n = 0;
  return {
    log,
    start(type) {
      log.push(["start", type]);
      if (o.startThrows && log.filter((l) => l[0] === "start").length <= o.startThrows) throw new Error("no blocker");
      return ++n;
    },
    stop(id) {
      log.push(["stop", id]);
      if (o.stopThrows) throw new Error("already gone");
    },
  };
}

function make(opts) {
  const c = clock();
  const b = blocker(opts);
  let state = { chat: false, tool: false, remote: false };
  const k = createKeepAwake({
    powerSaveBlocker: b, platform: "darwin",
    setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: c.setInterval, clearInterval: c.clearInterval,
    sample: () => { if (state === "throw") throw new Error("not ready"); return state; },
  });
  return { k, c, b, set: (s) => { state = s; } };
}

const starts = (b) => b.log.filter((l) => l[0] === "start").length;
const stops = (b) => b.log.filter((l) => l[0] === "stop");

test("the constants: a minute's grace, and a look every 5 seconds", () => {
  assert.equal(HOLD_MS, 60000);
  assert.equal(POLL_MS, 5000);
});

test("a reply holds the blocker (prevent-app-suspension: the system stays awake, the display may sleep), once", () => {
  const { k, b } = make();
  k.activity("chat", true);
  assert.deepEqual(b.log, [["start", "prevent-app-suspension"]]);
  k.activity("chat", true);
  k.activity("tool", true);
  k.activity("remote", true);
  assert.equal(starts(b), 1, "one blocker for all of them");
});

test("it is let go a minute after the last activity, not before", () => {
  const { k, c, b } = make();
  k.activity("chat", true);
  k.activity("chat", false);
  assert.equal(stops(b).length, 0);
  assert.equal(c.pending().length, 1);
  assert.equal(c.pending()[0].ms, HOLD_MS);
  assert.equal(c.pending()[0].unrefd, true, "the timer does not keep the app alive");
  c.advance(HOLD_MS - 1);
  assert.equal(stops(b).length, 0, "still held");
  c.advance(1);
  assert.deepEqual(stops(b), [["stop", 1]]);
  assert.equal(c.pending().length, 0);
});

test("one kind going quiet changes nothing while another goes on", () => {
  const { k, c, b } = make();
  k.activity("chat", true);
  k.activity("remote", true);
  k.activity("chat", false);
  assert.equal(c.pending().length, 0, "no countdown while a phone is connected");
  c.advance(10 * HOLD_MS);
  assert.equal(stops(b).length, 0);
  k.activity("remote", false);
  c.advance(HOLD_MS);
  assert.equal(stops(b).length, 1);
});

test("new activity during the minute cancels the countdown, and the next quiet one starts a new minute", () => {
  const { k, c, b } = make();
  k.activity("tool", true);
  k.activity("tool", false);
  c.advance(HOLD_MS - 1000);
  k.activity("chat", true);
  assert.equal(c.pending().length, 0, "the old countdown is gone");
  c.advance(5 * HOLD_MS);
  assert.equal(stops(b).length, 0);
  assert.equal(starts(b), 1, "the same blocker the whole time");
  k.activity("chat", false);
  c.advance(HOLD_MS - 1);
  assert.equal(stops(b).length, 0);
  c.advance(1);
  assert.equal(stops(b).length, 1);
});

test("after it is let go, the next activity holds a new blocker", () => {
  const { k, c, b } = make();
  k.activity("chat", true);
  k.activity("chat", false);
  c.advance(HOLD_MS);
  k.activity("chat", true);
  assert.deepEqual(b.log, [["start", "prevent-app-suspension"], ["stop", 1], ["start", "prevent-app-suspension"]]);
});

test("saying that nothing is going on, when nothing is held, does nothing", () => {
  const { k, c, b } = make();
  k.activity("chat", false);
  k.activity("tool", false);
  assert.deepEqual(b.log, []);
  assert.equal(c.pending().length, 0);
});

test("a kind it does not know is ignored", () => {
  const { k, b } = make();
  k.activity("nothing", true);
  k.activity(undefined, true);
  assert.deepEqual(b.log, []);
});

test("poll() asks what the app is doing now (level, not a count): a missed end cannot hold the Mac for ever", () => {
  const { k, c, b, set } = make();
  set({ chat: true, tool: false, remote: false });
  k.poll();
  assert.equal(starts(b), 1);
  set({ chat: false, tool: false, remote: false });
  k.poll();
  assert.equal(c.pending().length, 1);
  c.advance(HOLD_MS);
  assert.equal(stops(b).length, 1);
});

test("poll(): a sample that fails leaves things as they were", () => {
  const { k, c, b, set } = make();
  set({ chat: true });
  k.poll();
  set("throw");
  assert.doesNotThrow(() => k.poll());
  assert.equal(starts(b), 1);
  assert.equal(c.pending().length, 0, "it is still held, and nothing is counting down");
});

test("poll(): a kind the sample leaves out is quiet", () => {
  const { k, b, set } = make();
  set({ remote: true });
  k.poll();
  assert.equal(starts(b), 1);
  set({});
  k.poll();
  assert.equal(stops(b).length, 0, "the countdown has begun, not ended");
});

test("start() looks every 5 seconds (a timer that does not keep the app alive), once however often it is called", () => {
  const { k, c, b, set } = make();
  k.start();
  k.start();
  assert.equal(c.pending().length, 1);
  assert.equal(c.pending()[0].ms, POLL_MS);
  assert.equal(c.pending()[0].unrefd, true);
  c.advance(POLL_MS - 1);
  assert.equal(starts(b), 0);
  set({ chat: true });
  c.advance(1);
  assert.equal(starts(b), 1, "found out at the next look");
  set({ chat: false });
  c.advance(POLL_MS);
  c.advance(HOLD_MS);
  assert.equal(stops(b).length, 1);
});

test("stop() lets go at once (no minute), stops looking, and forgets what was going on", () => {
  const { k, c, b } = make();
  k.start();
  k.activity("chat", true);
  k.stop();
  assert.deepEqual(stops(b), [["stop", 1]]);
  assert.equal(c.pending().length, 0, "no timer is left");
  k.activity("chat", false);
  c.advance(10 * HOLD_MS);
  assert.equal(stops(b).length, 1);
  k.stop();
  assert.equal(stops(b).length, 1, "a second stop has nothing to let go");
});

test("stop() in the middle of the minute lets go and cancels the countdown", () => {
  const { k, c, b } = make();
  k.activity("chat", true);
  k.activity("chat", false);
  k.stop();
  assert.equal(stops(b).length, 1);
  assert.equal(c.pending().length, 0);
});

test("after stop(), the app can be held again", () => {
  const { k, b } = make();
  k.activity("chat", true);
  k.stop();
  k.activity("chat", true);
  assert.equal(starts(b), 2);
});

test("a blocker that cannot be had is no error, and the next activity tries again", () => {
  const { k, b } = make({ startThrows: 1 });
  assert.doesNotThrow(() => k.activity("chat", true));
  k.activity("chat", true);
  assert.equal(starts(b), 2);
  assert.deepEqual(b.log.map((l) => l[0]), ["start", "start"]);
  k.stop();
  assert.equal(stops(b).length, 1, "only the blocker that was had is let go");
});

test("a blocker that is already gone is no error", () => {
  const { k, c, b } = make({ stopThrows: true });
  k.activity("chat", true);
  k.activity("chat", false);
  assert.doesNotThrow(() => c.advance(HOLD_MS));
  assert.equal(stops(b).length, 1);
  k.activity("chat", true);
  assert.equal(starts(b), 2, "it is not thought to be held still");
  assert.doesNotThrow(() => k.stop());
});

// ---------- the systems that are not a Mac ----------

for (const platform of ["win32", "linux"]) {
  test("pins " + platform + ": it does nothing at all (no blocker, no timer, no look at the app)", () => {
    const c = clock();
    const b = blocker();
    let looked = 0;
    const k = createKeepAwake({
      powerSaveBlocker: b, platform,
      setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: c.setInterval, clearInterval: c.clearInterval,
      sample: () => { looked++; return { chat: true }; },
    });
    k.start();
    k.activity("chat", true);
    k.poll();
    k.activity("chat", false);
    k.stop();
    c.advance(10 * HOLD_MS);
    assert.deepEqual(b.log, []);
    assert.equal(c.pending().length, 0);
    assert.equal(looked, 0);
  });
}

test("without Electron's blocker (a start without it) it does nothing and does not fail", () => {
  for (const powerSaveBlocker of [undefined, null, {}, { start() {} }]) {
    const c = clock();
    let looked = 0;
    const k = createKeepAwake({
      powerSaveBlocker, platform: "darwin",
      setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: c.setInterval, clearInterval: c.clearInterval,
      sample: () => { looked++; return { chat: true }; },
    });
    assert.doesNotThrow(() => { k.start(); k.activity("chat", true); k.poll(); k.stop(); });
    assert.equal(c.pending().length, 0);
    assert.equal(looked, 0);
  }
  assert.doesNotThrow(() => createKeepAwake().activity("chat", true));
});

test("the system is asked each time, not when it is made (a test, or a launch, may differ from the load)", () => {
  const b = blocker();
  const c = clock();
  const k = createKeepAwake({ powerSaveBlocker: b, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: c.setInterval, clearInterval: c.clearInterval });
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    k.activity("chat", true);
    assert.equal(starts(b), 0);
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    k.activity("chat", true);
    assert.equal(starts(b), 1);
  } finally {
    Object.defineProperty(process, "platform", real);
  }
});
