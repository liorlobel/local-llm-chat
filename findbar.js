"use strict";
// Find in this chat (Ctrl+F): the matches in the messages on screen are marked, with "3 of 12", and
// Enter / Shift+Enter (or the arrows) walk through them. Ctrl+K searches the list of chats; this
// searches inside the open one. The marking uses the page's own highlight (CSS.highlights), which
// changes nothing in the messages, so a reply that is still being written is not disturbed.
// Only text that is on screen is searched: the buttons of a message, its "You" / "Assistant"
// label and anything inside a closed fold (reasoning, a tool's result) are not.
/* global currentConv, NativeHighlight */
(function () {
  const main = document.getElementById("main");
  const messages = document.getElementById("messages");
  if (!main || !messages) return;

  const LIMIT = 2000; // more matches than this are counted as "2000+"
  // The browser's Highlight class, which highlight.js keeps as NativeHighlight (its own global
  // Highlight is the code colouring, and hides the browser's). Looked up when it is used.
  const canMark = () => typeof CSS !== "undefined" && !!CSS && !!CSS.highlights && typeof NativeHighlight === "function";
  // On a Mac the application menu has Cmd+F (it sends the Find in Chat command, which opens the bar and selects the box
  // again), so the page does not also act on that key; the menu has no Find Next, so Cmd+G and Shift+Cmd+G are the page's.
  const mac = () => !!(window.Platform && window.Platform.isMac);

  const bar = document.createElement("div");
  bar.id = "findBar";
  bar.className = "findbar hidden";
  const input = document.createElement("input");
  input.id = "findInput";
  input.type = "text";
  input.dir = "auto";
  input.placeholder = "Find in this chat";
  input.setAttribute("aria-label", "Find in this chat");
  const count = document.createElement("span");
  count.id = "findCount";
  count.className = "find-count";
  const button = (id, label, title) => {
    const b = document.createElement("button");
    b.id = id;
    b.type = "button";
    b.className = "find-btn";
    b.textContent = label; // the arrows and the cross are drawn by styles.css
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  };
  const prev = button("findPrev", "Previous", "Previous match (Shift+Enter)");
  const next = button("findNext", "Next", "Next match (Enter)");
  const shut = button("findClose", "Close", "Close (Esc)");
  bar.append(input, count, prev, next, shut);
  main.insertBefore(bar, messages);

  let query = "";
  let hits = [];
  let at = -1;
  let lastChat = null;

  function textNodes(root, out) {
    for (const n of root.childNodes) {
      if (n.nodeType === 3) { if (n.data) out.push(n); }
      else if (n.nodeType === 1) textNodes(n, out);
    }
    return out;
  }

  // Text that is not the message's own: its buttons and its label.
  function skipped(el) {
    for (let p = el; p && p !== messages; p = p.parentNode) {
      if (p.tagName === "BUTTON" || (p.classList && (p.classList.contains("msg-actions") || p.classList.contains("who")))) return true;
    }
    return false;
  }
  // Text in a closed fold has no place on screen.
  const shown = (el) => !el || typeof el.getClientRects !== "function" || el.getClientRects().length > 0;

  function find(q) {
    const found = [];
    if (!q) return found;
    const needle = q.toLowerCase();
    for (const n of textNodes(messages, [])) {
      const data = n.data;
      // A letter whose lower case is longer (or shorter) would move every position after it:
      // such a piece of text is compared as it was typed.
      let hay = data.toLowerCase();
      let nd = needle;
      if (hay.length !== data.length) { hay = data; nd = q; }
      let i = hay.indexOf(nd);
      if (i === -1) continue;
      const p = n.parentNode;
      if (skipped(p) || !shown(p)) continue;
      while (i !== -1) {
        found.push({ node: n, start: i, end: i + nd.length });
        if (found.length >= LIMIT) return found;
        i = hay.indexOf(nd, i + Math.max(1, nd.length));
      }
    }
    return found;
  }

  function rangeOf(h) {
    try {
      const r = document.createRange();
      r.setStart(h.node, h.start);
      r.setEnd(h.node, h.end);
      return r;
    } catch (e) { return null; }
  }
  function unmark() {
    if (!canMark()) return;
    CSS.highlights.delete("find-hit");
    CSS.highlights.delete("find-now");
  }
  function mark() {
    if (!canMark()) return;
    unmark();
    const others = [];
    let now = null;
    hits.forEach((h, k) => {
      const r = rangeOf(h);
      if (!r) return;
      if (k === at) now = r; else others.push(r);
    });
    CSS.highlights.set("find-hit", new NativeHighlight(...others));
    if (now) {
      const hl = new NativeHighlight(now);
      hl.priority = 1;
      CSS.highlights.set("find-now", hl);
    }
  }

  function show() {
    count.textContent = !query ? "" : hits.length ? (at + 1) + " of " + (hits.length >= LIMIT ? LIMIT + "+" : hits.length) : "No matches";
    input.classList.toggle("none", !!query && !hits.length);
    prev.disabled = !hits.length;
    next.disabled = !hits.length;
  }
  // Whether an element scrolls by itself (a Thinking block, a long code block, or the list).
  function scrolls(p) {
    if (p.nodeType !== 1 || typeof getComputedStyle !== "function") return false;
    const o = getComputedStyle(p).overflowY;
    return (o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight;
  }
  // Brings the match itself into view, a third of the way down: not its whole message, which can be
  // taller than the window (a long pasted text) and would be centred, leaving the match off screen.
  // Every container that scrolls is moved, the innermost first (a match in an open Thinking block is
  // moved inside it, and then the list is moved to where the block is).
  function reveal() {
    const h = hits[at];
    if (!h) return;
    const r = rangeOf(h);
    const rect = () => {
      const b = r && typeof r.getBoundingClientRect === "function" ? r.getBoundingClientRect() : null;
      return b && (b.width || b.height) ? b : null;
    };
    let box = rect();
    if (!box) {
      const el = h.node.parentNode;
      if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "nearest" });
      return;
    }
    const chain = [];
    for (let p = h.node.parentNode; p && p !== document.body; p = p.parentNode) if (scrolls(p)) chain.push(p);
    if (!chain.length) chain.push(messages);
    const margin = 40;
    for (const sc of chain) {
      if (typeof sc.getBoundingClientRect !== "function") continue;
      const view = sc.getBoundingClientRect();
      if (box.top < view.top + margin || box.bottom > view.bottom - margin) sc.scrollTop += box.top - (view.top + view.height / 3);
      box = rect() || box;
    }
  }
  // Where a new search starts: the first match from the top of what is on screen, or the first.
  function startAt() {
    const top = typeof messages.getBoundingClientRect === "function" ? messages.getBoundingClientRect().top : 0;
    for (let k = 0; k < hits.length; k++) {
      const p = hits[k].node.parentNode;
      if (p && typeof p.getBoundingClientRect === "function" && p.getBoundingClientRect().top >= top) return k;
    }
    return 0;
  }

  // keep: the same place in the list, as when the chat changed under the search (a reply
  // streaming in); scroll: bring the match into view (the user asked, nothing else did).
  function run(keep, scroll) {
    hits = find(query);
    if (!hits.length) at = -1;
    else if (keep && at >= 0) at = Math.min(at, hits.length - 1);
    else at = startAt();
    mark();
    show();
    if (scroll) reveal();
  }
  function step(d) {
    if (!hits.length) return;
    at = (at + d + hits.length) % hits.length;
    mark();
    show();
    reveal();
  }

  const isOpen = () => !bar.classList.contains("hidden");
  function open() {
    // Not behind Settings (the key is left alone there, and so is the View menu's Find in Chat).
    const settings = document.getElementById("settingsOverlay");
    if (settings && !settings.classList.contains("hidden")) return;
    // On a Mac the menu's Find in Chat (Cmd+F) also comes here with the bar open, to put the cursor in the box and select
    // it again: with the same text, in the same chat, the search stays where it stands. (Ctrl+F elsewhere searches again, as it always did.)
    const again = mac() && isOpen();
    const before = query;
    const chatBefore = lastChat;
    bar.classList.remove("hidden");
    // Text that is selected in a message (a word or a short phrase) is what to look for.
    let sel = "";
    try { sel = typeof window.getSelection === "function" ? String(window.getSelection() || "") : ""; } catch (e) { sel = ""; }
    if (sel && sel.length <= 80 && !/[\r\n]/.test(sel)) input.value = sel;
    query = input.value;
    input.focus();
    input.select();
    lastChat = typeof currentConv === "function" ? currentConv() : null;
    if (query) { if (!(again && query === before && lastChat === chatBefore)) run(false, true); } else show();
  }
  // Cmd+G is the next match and Shift+Cmd+G the one before, as in every Mac find box; with the bar shut, Cmd+G opens it.
  function findAgain(e) {
    if (!mac() || !e.metaKey || e.ctrlKey || e.altKey || (e.key || "").toLowerCase() !== "g") return false;
    const settings = document.getElementById("settingsOverlay");
    if (settings && !settings.classList.contains("hidden")) return false;
    e.preventDefault();
    if (isOpen()) step(e.shiftKey ? -1 : 1); else open();
    return true;
  }
  function close() {
    if (!isOpen()) return;
    bar.classList.add("hidden");
    unmark();
    hits = [];
    at = -1;
    query = "";
    const box = document.getElementById("input");
    if (box) box.focus();
  }

  input.addEventListener("input", () => { query = input.value; run(false, true); });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation(); // the keys of this box are not the page's (Esc would stop a reply)
    if (e.isComposing || e.keyCode === 229) return; // a key of the input method, not the box's
    if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (mac()) findAgain(e);
    else if ((e.ctrlKey || e.metaKey) && (e.key || "").toLowerCase() === "f") { e.preventDefault(); input.select(); }
  });
  prev.addEventListener("click", () => step(-1));
  next.addEventListener("click", () => step(1));
  shut.addEventListener("click", close);

  document.addEventListener("keydown", (e) => {
    if (mac()) { findAgain(e); return; }
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if ((e.key || "").toLowerCase() !== "f") return;
    const settings = document.getElementById("settingsOverlay");
    if (settings && !settings.classList.contains("hidden")) return;
    e.preventDefault();
    open();
  });

  // The messages change while the bar is open (a reply streams in, another chat is opened): the
  // matches are found again, without moving what is on screen. In another chat the search starts over.
  if (typeof MutationObserver === "function") {
    let timer = null;
    new MutationObserver(() => {
      if (!isOpen()) return;
      // With nothing searched for, only the chat that is open is kept in mind: a later search in another chat is not a switch.
      if (!query) { lastChat = typeof currentConv === "function" ? currentConv() : null; return; }
      // One search per 200 ms at most, from the first change: a reply that streams in changes the
      // messages all the time, and a timer that starts again each time would never run.
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isOpen() || !query) return;
        const chat = typeof currentConv === "function" ? currentConv() : null;
        const same = chat === lastChat;
        lastChat = chat;
        run(same, !same);
      }, 200);
    }).observe(messages, { childList: true, subtree: true, characterData: true });
  }

  window.FindBar = { open, close, step, isOpen, state: () => ({ query, count: hits.length, at }) };
})();
