"use strict";
// Makes the process say it runs on another system, for the tests of code that reads process.platform when
// it is called (the Mac branches of main.js, keepawake.js, menu.js...). The code under test must have been
// loaded under the real platform if it works something out when it loads (a constant such as IS_WIN): this
// changes what process.platform answers from now on, and nothing that already happened.
//
//   withPlatform("darwin", () => { ... })          the platform is darwin inside, whatever comes out
//   withPlatform("darwin", async () => { ... })    and until the promise settles
//   platformTest("name", { platforms: ["darwin", "win32"] }, (platform) => { ... })
//                                                  one node:test test per platform, each run under it
//
// What does not follow a changed process.platform: worker threads and child processes (they have their own),
// the path module (path.join is the host's; take path.posix or path.win32 explicitly), and os.EOL.

const test = require("node:test");

const real = Object.getOwnPropertyDescriptor(process, "platform");
const set = (name) => Object.defineProperty(process, "platform", { value: name, configurable: true });
// Whatever the platform was when the call began (a test may nest, or load the stand-in for Electron with
// opts.platform): that is what comes back.
const snapshot = () => Object.getOwnPropertyDescriptor(process, "platform");
const put = (descriptor) => Object.defineProperty(process, "platform", descriptor);
process.once("exit", () => put(real));

function withPlatform(platform, fn) {
  if (typeof platform !== "string" || !platform) throw new TypeError("withPlatform: a platform name is needed");
  const before = snapshot();
  set(platform);
  let out;
  try {
    out = fn(platform);
  } catch (err) {
    put(before);
    throw err;
  }
  if (out && typeof out.then === "function") return out.finally(() => put(before));
  put(before);
  return out;
}

// One test per platform: "name (darwin)". opts is node:test's options plus platforms (default: win32, linux, darwin).
function platformTest(name, opts, fn) {
  const { platforms, ...testOpts } = opts || {};
  for (const platform of platforms || ["win32", "linux", "darwin"]) {
    test(name + " (" + platform + ")", testOpts, (t) => withPlatform(platform, () => fn(platform, t)));
  }
}

// The tests written before there was a Mac version say what a PC does: Windows wording, Ctrl as the shortcut key,
// no Mac menu. Run on a Mac (the macOS leg of CI), they would be asked about a Mac and fail. pcTest runs one as
// Linux there, the nearest Unix; the Mac branches have tests of their own that name darwin. Anywhere else it
// changes nothing at all: the platform stays the host's. (Decided when the module loads, from the real platform.)
const PC_PLATFORM = real.value === "darwin" ? "linux" : real.value;
function pcTest(name, opts, fn) {
  if (typeof opts === "function") { fn = opts; opts = {}; }
  return test(name, opts || {}, (t) => withPlatform(PC_PLATFORM, () => fn(t)));
}

module.exports = { withPlatform, platformTest, pcTest, PC_PLATFORM };
