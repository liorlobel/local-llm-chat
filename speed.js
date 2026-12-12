"use strict";
// What the page says about a reply's speed (UMD: window.Speed in the page, module.exports under Node).
//  - describe: "prefill 812 tok/s, decode 41.2 tok/s".
//  - slowdown: a reply that decoded far slower than the earlier replies of this chat with the
//    same model, which is how a model that no longer fits in GPU memory shows itself (the
//    context then spills into system RAM and decoding drops to a few tokens a second).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Speed = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const MIN_TOKENS = 30;   // a shorter reply is too short to time
  const MIN_EARLIER = 2;   // earlier replies needed to know what is usual
  const RATIO = 0.4;       // under this share of the usual speed is a slowdown

  const fmt = (x) => (x >= 100 ? String(Math.round(x)) : (Math.round(x * 10) / 10).toString());

  function describe(speed) {
    if (!speed || !(speed.decode > 0 || speed.prefill > 0)) return "";
    const parts = [];
    // A prefill of a few tokens (the rest was cached) says nothing about the speed.
    if (speed.prefill > 0 && speed.promptN >= 20) parts.push("prefill " + fmt(speed.prefill) + " tok/s");
    if (speed.decode > 0) parts.push((speed.est ? "decode about " : "decode ") + fmt(speed.decode) + " tok/s");
    return parts.join(", ");
  }

  const timed = (s) => !!s && s.decode > 0 && s.n >= MIN_TOKENS;

  // The usual decoding speed of the earlier replies before `msg`, or 0 when there is no basis.
  function usualBefore(messages, msg) {
    const s = msg && msg.speed;
    if (!timed(s)) return 0;
    const earlier = [];
    for (const m of messages) {
      if (m === msg) break;
      const p = m && m.speed;
      if (timed(p) && p.model === s.model && !!p.est === !!s.est) earlier.push(p.decode);
    }
    if (earlier.length < MIN_EARLIER) return 0;
    const recent = earlier.slice(-5).sort((a, b) => a - b);
    return recent[Math.floor(recent.length / 2)];
  }

  // On a Mac there is one memory for the processor and the graphics, so a model does not spill from the card into
  // RAM: a slowdown there is the system running short and swapping to the disk.
  const MAC_ADVICE = "This Mac may be short of memory and swapping to disk, because the model shares it with every other app: " +
    "close other apps, or use a smaller context or a smaller model.";
  const GPU_ADVICE = "If the model runs on the GPU, its memory may be full and spilling into system RAM: " +
    "close other programs that use the GPU, or use a smaller context.";

  // platformName is the page's platform (window.Platform.name); left out, it is the text this had before there was a Mac.
  function slowdown(messages, msg, platformName) {
    const usual = usualBefore(messages, msg);
    if (!usual || !(msg.speed.decode < usual * RATIO)) return null;
    return {
      decode: msg.speed.decode,
      usual,
      text: "Decoding slowed to " + fmt(msg.speed.decode) + " tok/s (usually about " + fmt(usual) + "). " +
        (platformName === "darwin" ? MAC_ADVICE : GPU_ADVICE),
    };
  }

  return { describe, slowdown, usualBefore, MIN_TOKENS, MIN_EARLIER, RATIO };
});
