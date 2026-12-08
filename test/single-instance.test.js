"use strict";
// The installed app has one window; a copy run from source can be started more than once.

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadMain } = require("./helpers/electron-stub");

// main.js does its start-up work when it is loaded, so each start loads it afresh.
async function start(app) {
  delete require.cache[require.resolve("../main.js")];
  const main = loadMain({ app });
  await main.ready;
  return main;
}

const lock = (obtained) => ({ isPackaged: true, requestSingleInstanceLock: () => obtained });

test("the installed app: starting it again brings the open window forward", async () => {
  const main = await start(lock(true));
  const window = main.window();
  assert.ok(window);
  window.minimized = true;
  main.emitApp("second-instance");
  assert.equal(window.minimized, false);
  assert.equal(window.focused, 1);
});

test("the installed app: the second start opens no window and quits", async () => {
  const main = await start(lock(false));
  assert.equal(main.window(), null);
  assert.deepEqual(main.quitLog, ["quit"]);
});

test("a copy run from source does not ask for the lock", async () => {
  const main = await start({ requestSingleInstanceLock: () => { throw new Error("must not be asked"); } });
  assert.ok(main.window());
  assert.deepEqual(main.quitLog, []);
});
