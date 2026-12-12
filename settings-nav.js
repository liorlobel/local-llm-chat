// Settings: a row of chips under the title that jumps to a section (Tools, Updates, ...) and
// marks the one on screen, and the cross that closes the card. The sections are built by the other
// modules, so the row is made each time Settings is opened, from the sections that are there.
(function () {
  const card = document.getElementById("settingsCard");
  const overlay = document.getElementById("settingsOverlay");
  const head = card && card.querySelector(".set-head");
  if (!card || !overlay || !head) return;

  // The cross does what Done does (it also keeps the server address, see closeSettings).
  const cross = document.getElementById("settingsClose");
  if (cross) cross.addEventListener("click", () => { const done = document.getElementById("settingsDone"); if (done) done.click(); });

  // "Status icon in the menu bar" is what the same section is called on a Mac.
  const SHORT = { "Status icon in the system tray": "Status icon", "Status icon in the menu bar": "Status icon", "Open the window from anywhere": "Shortcut", "Model settings": "This model", "Remote control": "Remote" };
  let nav = null;
  let chips = [];

  // A section that is hidden (one that a computer has no use for) gets no chip: it has no place on the card to scroll to or to mark.
  function sections() {
    return Array.from(card.children).filter((c) => c.classList && !c.classList.contains("hidden") && (c.classList.contains("fa-section") || c.classList.contains("upd-section")) && c.querySelector(".fa-title, .upd-title"));
  }

  function mark() {
    if (!chips.length) return;
    const top = card.getBoundingClientRect().top + head.offsetHeight + 40;
    let on = chips[0];
    for (const c of chips) if (c.section.getBoundingClientRect().top <= top) on = c;
    for (const c of chips) c.button.classList.toggle("on", c === on);
  }

  function build() {
    if (!nav) {
      nav = document.createElement("nav");
      nav.className = "set-nav";
      nav.setAttribute("aria-label", "Settings sections");
      head.appendChild(nav);
    }
    nav.textContent = "";
    chips = [];
    for (const section of sections()) {
      const title = section.querySelector(".fa-title, .upd-title").textContent.trim();
      const button = document.createElement("button");
      button.type = "button";
      button.className = "set-chip";
      button.textContent = SHORT[title] || title;
      button.title = title;
      button.addEventListener("click", () => section.scrollIntoView({ block: "start" }));
      nav.appendChild(button);
      chips.push({ button, section });
    }
    mark();
  }

  card.addEventListener("scroll", mark, { passive: true });
  if (typeof MutationObserver === "function") {
    new MutationObserver(() => { if (!overlay.classList.contains("hidden")) build(); }).observe(overlay, { attributes: true, attributeFilter: ["class"] });
  }
})();
