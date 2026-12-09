"use strict";
// Compare: ask another model the same prompt, one after the other (one graphics card holds one
// model). The last reply of a chat gets a Compare button; it lists the other models the server
// offers and, with the Models button's launchers, the ones that can be loaded first. The second
// answer is kept next to the first (msg.alt), marked with the model that wrote it, and is never
// sent with later requests. "Keep this one" makes it the answer; "Discard" removes it.
/* global models, model, generating, startGeneration, saveConvs, renderConversation, renderConvList, toast, currentConv */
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

  async function run(conv, i, choice) {
    if (generating) return;
    const u = promptIndex(conv, i);
    if (u < 0) return;
    let target = choice.model;
    if (choice.launcher) {
      if (!(await window.Launchers.switchTo(choice.launcher))) return;
      target = model; // setServer picked the model that is loaded now
      if (!target) { toast("The model did not come up"); return; }
    }
    // Only one other answer at a time: an earlier comparison for this prompt is replaced.
    conv.messages = conv.messages.filter((m, k) => !(m.alt && k > u));
    saveConvs();
    renderConversation();
    startGeneration(conv, { compare: { upTo: u + 1, model: target }, noTools: true });
  }

  function addCompareButton(bar, conv, i) {
    const m = conv.messages[i];
    if (!m || m.role !== "assistant" || m.alt) return;
    const btn = el("button", "", "Compare");
    btn.title = "Ask another model the same prompt, and keep both answers";
    btn.addEventListener("click", async () => {
      const old = bar.querySelector(".cmp-menu");
      if (old) { old.remove(); return; }
      const list = await candidates(conv, i);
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

  function addAltButtons(bar, conv, i) {
    const keep = el("button", "", "Keep this one");
    keep.title = "Make this the answer to the prompt, and remove the first one";
    keep.addEventListener("click", () => {
      const u = promptIndex(conv, i);
      if (u < 0 || generating) return;
      // The first answer is everything between the prompt and this one (its tool steps too).
      const mine = conv.messages[i];
      delete mine.alt;
      conv.messages.splice(u + 1, i - (u + 1));
      conv.model = mine.model || conv.model;
      delete conv.usage;
      saveConvs();
      renderConvList();
      renderConversation();
    });
    const drop = el("button", "", "Discard");
    drop.title = "Remove this answer; the first one stays";
    drop.addEventListener("click", () => {
      if (generating) return;
      conv.messages.splice(i, 1);
      saveConvs();
      renderConversation();
    });
    bar.append(keep, drop);
  }

  window.Compare = { addCompareButton, addAltButtons, candidates, run };
})();
