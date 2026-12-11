"use strict";
// Compare: ask another model the same prompt, one after the other (one graphics card holds one
// model). The last reply of a chat gets a Compare button; it lists the other models the server
// offers and, with the Models button's launchers, the ones that can be loaded first. The second
// answer is kept next to the first (msg.alt), marked with the model that wrote it, and is never
// sent with later requests. "Keep this one" makes it the answer; "Discard" removes it.
/* global server, models, model, generating, startGeneration, saveConvs, renderConvList, renderConversation, toast, currentConv, conversations, stoppedStreamId */
(function () {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };

  // The user message that the reply at `i` answers (the last one before it).
  function promptIndex(conv, i) {
    for (let k = Math.min(i, conv.messages.length - 1); k >= 0; k--) if (conv.messages[k].role === "user") return k;
    return -1;
  }

  // The model that wrote the reply at `i`: its own record, else the chat's, else the one picked.
  const usedBy = (conv, i) => conv.messages[i].model || conv.model || model;

  // An answer that can stand in for the first one: it has text, and did not end in an error
  // (a thinking model's reasoning alone, or a failed request, is not an answer).
  const hasAnswer = (m) => !!m && typeof m.content === "string" && m.content.trim() !== "" && !m.error;

  async function candidates(conv, i) {
    const used = usedBy(conv, i);
    const out = (models || []).filter((m) => m !== used).map((m) => ({ label: m, model: m }));
    if (window.Launchers) {
      let list = [];
      try { list = await window.Launchers.list(); } catch (e) { list = []; }
      for (const l of list) if (!l.loaded) out.push({ label: l.name + " (loads it first)", launcher: l.id });
    }
    return out;
  }

  // Whether `prompt` is still the question of the chat on screen: loading a model takes minutes,
  // and the page is not locked meanwhile (another chat can be opened or deleted, a message sent).
  function stillAsking(conv, prompt) {
    if (generating || currentConv() !== conv || conversations.indexOf(conv) < 0) return false;
    const at = conv.messages.indexOf(prompt);
    if (at < 0) return false;
    for (let k = conv.messages.length - 1; k > at; k--) if (conv.messages[k].role === "user") return false;
    return true;
  }

  // The comparison being made: the chat, its prompt, and the earlier comparisons of that prompt,
  // which a new one replaces only once it has an answer (see generationEnded); stoppedBefore is
  // the stream the user last pressed Stop on (renderer.js), to tell if it was one of this one's.
  let pending = null;
  const lastStopped = () => (typeof stoppedStreamId === "undefined" ? null : stoppedStreamId);

  async function run(conv, i, choice) {
    if (generating) return;
    // The server can have gone since the button was drawn (Regenerate looks again too). A model that has
    // to be loaded first (a launcher) brings its own server.
    if (!choice.launcher && !server) { toast("Not connected to a server: open Settings to connect."); return; }
    const u = promptIndex(conv, i);
    if (u < 0) return;
    // The prompt is kept by reference: its index moves when a summary marker is put above it.
    const prompt = conv.messages[u];
    let target = choice.model;
    if (choice.launcher) {
      if (!(await window.Launchers.switchTo(choice.launcher))) return;
      target = model; // setServer picked the model that is loaded now
      if (!target) { toast("The model did not come up"); return; }
      if (!stillAsking(conv, prompt)) { toast("Compare was not run: the chat changed while the model was loading."); return; }
    }
    // Only one other answer at a time: an earlier comparison for this prompt is replaced, but
    // not before the new one has an answer, or a failed one would leave neither.
    const old = conv.messages.filter((m, k) => m.alt && k > conv.messages.indexOf(prompt));
    const stoppedBefore = lastStopped();
    startGeneration(conv, {
      // upTo is worked out when the request is made, after any summary has been put into the chat.
      compare: { get upTo() { return conv.messages.indexOf(prompt) + 1; }, model: target },
      noTools: true,
    });
    pending = { conv, prompt, old, stoppedBefore };
  }

  // A turn has ended (contextmeter.js says so, while the chat is being put right): a comparison
  // that got a whole answer replaces the earlier ones; one that did not (it failed, was stopped
  // or was cut off by the connection closing) leaves them, and its empty, failed or partial
  // reply is taken away with a word on why. With no earlier comparison nothing is taken away:
  // the reply stays, with Discard (and Keep this one, if it has text) to decide.
  function generationEnded() {
    const p = pending;
    if (!p || generating) return;
    pending = null;
    const { conv, prompt, old, stoppedBefore } = p;
    const at = conv.messages.indexOf(prompt);
    if (at < 0) return;
    const fresh = conv.messages.filter((m, k) => m.alt && k > at && old.indexOf(m) < 0);
    // The user pressed Stop on a stream since the comparison began (renderer.js remembers the
    // last): the comparison's own, as nothing else is asked meanwhile.
    const stopped = lastStopped() !== null && lastStopped() !== stoppedBefore;
    const whole = (m) => hasAnswer(m) && !stopped && m.incomplete !== "closed";
    if (!old.length) return;
    if (fresh.some(whole)) {
      conv.messages = conv.messages.filter((m) => old.indexOf(m) < 0);
      return;
    }
    const why = fresh.map((m) => m.error).find(Boolean);
    const said = why ? "gave no answer: " + String(why).slice(0, 160)
      : stopped ? "was stopped"
        : fresh.some((m) => m.incomplete === "closed") ? "was cut off, as the connection closed"
          : "gave no answer";
    conv.messages = conv.messages.filter((m) => fresh.indexOf(m) < 0);
    toast("The comparison " + said + ". The earlier one is kept.");
  }

  function addCompareButton(bar, conv, i) {
    const m = conv.messages[i];
    if (!m || m.role !== "assistant" || m.alt) return;
    const btn = el("button", "", "Compare");
    btn.title = "Ask another model the same prompt, and keep both answers";
    let opening = false;   // the list of models is being fetched
    let cancelled = false; // and a second click came meanwhile: it closes the menu before it is there
    btn.addEventListener("click", async () => {
      const old = bar.querySelector(".cmp-menu");
      if (old) { old.remove(); return; }
      if (opening) { cancelled = true; return; }
      opening = true;
      cancelled = false;
      let list;
      try { list = await candidates(conv, i); } finally { opening = false; }
      if (cancelled) { cancelled = false; return; }
      if (!list.length) { toast("There is no other model to compare with. Add one in launchers.json (Models button)."); return; }
      const menu = el("div", "cmp-menu");
      for (const c of list) {
        const b = el("button", "", c.label);
        b.addEventListener("click", () => { menu.remove(); run(conv, i, c); });
        menu.appendChild(b);
      }
      bar.appendChild(menu);
    });
    bar.appendChild(btn);
  }

  // Another answer from the model that gave this one: the first is kept and the new one stands
  // beside it, with Keep this one and Discard, as for another model; only one other answer is kept,
  // so asking again replaces it once the new one has an answer. Not for a turn that used tools: the
  // other answer is asked without them, and the two could not be compared fairly.
  function addAgainButton(bar, conv, i) {
    const m = conv.messages[i];
    if (!m || m.role !== "assistant" || m.alt) return;
    const u = promptIndex(conv, i);
    if (u < 0) return;
    if (conv.messages.slice(u + 1, i + 1).some((x) => x.role === "tool" || (Array.isArray(x.toolCalls) && x.toolCalls.length))) return;
    const written = usedBy(conv, i);
    // The model that wrote it, if the server still offers it; else the one picked (as Regenerate does).
    const target = (models || []).indexOf(written) !== -1 ? written : model;
    if (!target) return;
    const btn = el("button", "", "Another answer");
    btn.title = "Ask " + target + " again and keep both answers, to pick the better one";
    btn.addEventListener("click", () => {
      // The models the server offers can have changed since the button was drawn: asked again now.
      const now = (models || []).indexOf(usedBy(conv, i)) !== -1 ? usedBy(conv, i) : model;
      if (!now) { toast("There is no model to ask: pick one in the top bar."); return; }
      run(conv, i, { model: now });
    });
    bar.appendChild(btn);
  }

  function addAltButtons(bar, conv, i) {
    // Keep this one: only for an answer. A failed request or a reply that is all reasoning has
    // none, and keeping it would delete the real answer and switch the chat to the failed model.
    if (hasAnswer(conv.messages[i])) {
      const keep = el("button", "", "Keep this one");
      keep.title = "Make this the answer to the prompt, and remove the first one";
      keep.addEventListener("click", () => {
        const u = promptIndex(conv, i);
        const mine = conv.messages[i];
        if (u < 0 || generating || !hasAnswer(mine)) return;
        // The first answer is everything between the prompt and this one (its tool steps too).
        delete mine.alt;
        conv.messages.splice(u + 1, i - (u + 1));
        conv.model = mine.model || conv.model;
        delete conv.usage;
        saveConvs();
        renderConvList();
        renderConversation();
      });
      bar.appendChild(keep);
    }
    const drop = el("button", "", "Discard");
    drop.title = "Remove this answer; the first one stays";
    drop.addEventListener("click", () => {
      if (generating) return;
      conv.messages.splice(i, 1);
      saveConvs();
      renderConversation();
    });
    bar.appendChild(drop);
  }

  window.Compare = { addCompareButton, addAgainButton, addAltButtons, candidates, run, generationEnded };
})();
