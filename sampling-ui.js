"use strict";
// Settings > Model settings: top-p, top-k, min-p, presence penalty and the thinking switch, kept
// for each model on its own (settings.sampling[model]). A box left empty sends nothing, so the
// server's own value stays in force. window.Sampling.forModel(model) is what renderer.js sends.
/* global settings, saveSettings, model */
(function () {
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  if (!card || !doneRow) return;

  const FIELDS = [
    { key: "top_p", label: "Top-p", min: 0, max: 1, step: 0.05, hint: "0 to 1" },
    { key: "top_k", label: "Top-k", min: 0, max: 1000, step: 1, hint: "0 = off" },
    { key: "min_p", label: "Min-p", min: 0, max: 1, step: 0.01, hint: "0 to 1" },
    { key: "presence_penalty", label: "Presence penalty", min: -2, max: 2, step: 0.1, hint: "-2 to 2" },
  ];

  function all() {
    if (!settings.sampling || typeof settings.sampling !== "object") settings.sampling = {};
    return settings.sampling;
  }

  // What a request for this model carries: only the boxes with a number in them, and the thinking choice.
  function forModel(name) {
    const mine = (name && all()[name]) || {};
    const sampling = {};
    for (const f of FIELDS) {
      const v = mine[f.key];
      if (typeof v === "number" && Number.isFinite(v)) sampling[f.key] = v;
    }
    const thinking = mine.thinking === "on" || mine.thinking === "off" ? mine.thinking : undefined;
    return { sampling, thinking };
  }

  const section = document.createElement("div");
  section.className = "upd-section smp-section";
  section.innerHTML =
    '<div class="upd-title">Model settings</div>' +
    '<p class="upd-text" id="smpText"></p>' +
    '<div class="smp-grid" id="smpGrid">' +
    FIELDS.map((f) =>
      '<label>' + f.label + ' <span class="smp-hint">(' + f.hint + ')</span>' +
      '<input type="number" id="smp_' + f.key + '" min="' + f.min + '" max="' + f.max + '" step="' + f.step + '" placeholder="server\'s own" /></label>'
    ).join("") +
    '<label>Thinking <span class="smp-hint">(models that can)</span>' +
    '<select id="smp_thinking"><option value="">Model\'s own</option><option value="on">On</option><option value="off">Off</option></select></label>' +
    "</div>" +
    '<div class="btnrow"><button type="button" id="smpReset">Use the server\'s own values</button></div>';
  card.insertBefore(section, doneRow);
  const byId = (id) => section.querySelector("#" + id);

  const current = () => (typeof model === "string" ? model : "");
  // The model the boxes were last filled for. An edit belongs to that one, which the text above
  // them names, even if the picked model has changed since (a load that finished while Settings
  // was open): otherwise the next edit would copy this model's values to the other one.
  let shown = "";

  function refresh() {
    const name = current();
    shown = name;
    const mine = (name && all()[name]) || {};
    byId("smpText").textContent = name
      ? "For " + name + " (the model picked at the top). Leave a box empty to use the server's own value; these are kept for this model only."
      : "Connect to a server and pick a model first.";
    for (const f of FIELDS) {
      const box = byId("smp_" + f.key);
      box.value = typeof mine[f.key] === "number" ? String(mine[f.key]) : "";
      box.disabled = !name;
    }
    byId("smp_thinking").value = mine.thinking === "on" || mine.thinking === "off" ? mine.thinking : "";
    byId("smp_thinking").disabled = !name;
    byId("smpReset").disabled = !name;
  }

  function store() {
    const name = shown;
    if (!name) return;
    const next = {};
    for (const f of FIELDS) {
      const raw = byId("smp_" + f.key).value.trim();
      if (raw === "") continue;
      const n = Number(raw);
      if (Number.isFinite(n)) next[f.key] = Math.min(f.max, Math.max(f.min, f.key === "top_k" ? Math.round(n) : n));
    }
    const t = byId("smp_thinking").value;
    if (t === "on" || t === "off") next.thinking = t;
    if (Object.keys(next).length) all()[name] = next; else delete all()[name];
    saveSettings();
  }

  for (const f of FIELDS) byId("smp_" + f.key).addEventListener("change", () => { store(); refresh(); });
  byId("smp_thinking").addEventListener("change", store);
  byId("smpReset").addEventListener("click", () => {
    const name = shown;
    if (name) { delete all()[name]; saveSettings(); }
    refresh();
  });

  window.Sampling = { forModel, FIELDS };
  window.refreshSampling = refresh;
})();
