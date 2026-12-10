"use strict";
// LaTeX math to MathML, for the formulas models write between $...$, $$...$$, \(...\) and \[...\].
// The browser engine draws MathML itself, so this needs no library. It covers what chat replies
// use: letters and numbers, Greek, sub- and superscripts, fractions, roots, sums, products,
// integrals and limits, accents, \left...\right, \text{...}, matrices and cases, and the usual
// relations and arrows. texToMathML(tex, display) returns the <math> element as HTML, or null
// when the text is not something it understands (the caller then leaves the source as it was).
// Everything that reaches the HTML is escaped here; nothing of the input is passed through.
(function (root) {
  const MAX_CHARS = 3000;
  const MAX_DEPTH = 24;

  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const GREEK = {
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ",
    iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ",
    varsigma: "ς", tau: "τ", upsilon: "υ", phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
    Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
    ell: "ℓ", hbar: "ℏ", aleph: "ℵ", partial: "∂", nabla: "∇", infty: "∞", emptyset: "∅", varnothing: "∅", Re: "ℜ", Im: "ℑ",
  };
  // Symbols that are operators or relations (drawn with space around them where that is usual).
  const OPS = {
    pm: "±", mp: "∓", times: "×", div: "÷", cdot: "⋅", ast: "∗", star: "⋆", circ: "∘", bullet: "∙", oplus: "⊕", otimes: "⊗",
    le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
    ll: "≪", gg: "≫", in: "∈", notin: "∉", ni: "∋", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇", cup: "∪", cap: "∩",
    setminus: "∖", wedge: "∧", vee: "∨", land: "∧", lor: "∨", neg: "¬", lnot: "¬", forall: "∀", exists: "∃", nexists: "∄",
    to: "→", rightarrow: "→", leftarrow: "←", gets: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔",
    implies: "⟹", iff: "⟺", mapsto: "↦", uparrow: "↑", downarrow: "↓", longrightarrow: "⟶", longleftarrow: "⟵",
    perp: "⊥", parallel: "∥", mid: "∣", angle: "∠", triangle: "△", prime: "′", ldots: "…", dots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
    langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋", degree: "°", checkmark: "✓", therefore: "∴", because: "∵",
  };
  // Operators that carry limits above and below (in a display) and a name drawn upright.
  const NAMED = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "log", "ln", "lg", "exp",
    "det", "dim", "ker", "deg", "gcd", "hom", "arg", "Pr", "lim", "max", "min", "sup", "inf", "limsup", "liminf", "argmax", "argmin", "mod", "bmod"]);
  const LIMITS = new Set(["lim", "max", "min", "sup", "inf", "limsup", "liminf", "argmax", "argmin", "det", "gcd", "Pr"]);
  const BIG = { sum: "∑", prod: "∏", coprod: "∐", bigcup: "⋃", bigcap: "⋂", bigoplus: "⨁", bigotimes: "⨂", bigvee: "⋁", bigwedge: "⋀" };
  const INTEGRALS = { int: "∫", iint: "∬", iiint: "∭", oint: "∮" };
  const ACCENTS = { hat: "^", widehat: "^", bar: "¯", overline: "¯", vec: "→", tilde: "~", widetilde: "~", dot: "˙", ddot: "¨", check: "ˇ", breve: "˘", acute: "´", grave: "`", overrightarrow: "→" };
  const SPACES = { quad: "1em", qquad: "2em", ",": "0.17em", ":": "0.22em", ";": "0.28em", " ": "0.28em", "!": "-0.17em", enspace: "0.5em" };
  const FENCES = { "(": "(", ")": ")", "[": "[", "]": "]", "|": "|", "\\{": "{", "\\}": "}", "\\|": "‖", "\\langle": "⟨", "\\rangle": "⟩", "\\lfloor": "⌊", "\\rfloor": "⌋", "\\lceil": "⌈", "\\rceil": "⌉", "/": "/", ".": "" };
  const DOUBLE = { A: "𝔸", B: "𝔹", C: "ℂ", D: "𝔻", E: "𝔼", F: "𝔽", G: "𝔾", H: "ℍ", I: "𝕀", J: "𝕁", K: "𝕂", L: "𝕃", M: "𝕄", N: "ℕ", O: "𝕆", P: "ℙ", Q: "ℚ", R: "ℝ", S: "𝕊", T: "𝕋", U: "𝕌", V: "𝕍", W: "𝕎", X: "𝕏", Y: "𝕐", Z: "ℤ", 1: "𝟙" };
  const MATRICES = { matrix: ["", ""], pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"], smallmatrix: ["", ""] };

  class TexError extends Error {}

  const TEXT_ESCAPES = ["_", "%", "$", "&", "#", "{", "}"];

  // Only a table's own entries: "constructor" and the like are not symbols.
  const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

  // ---------- tokens ----------

  function tokenize(src) {
    const out = [];
    let i = 0;
    let sp = false; // white space before the next token (text{...} keeps it)
    const push = (tok) => { tok.sp = sp; sp = false; out.push(tok); };
    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) { sp = true; i++; continue; }
      if (c === "\\") {
        const m = /^\\([A-Za-z]+\*?|.)/s.exec(src.slice(i, i + 40));
        if (!m) throw new TexError("bad command");
        push({ t: "cmd", v: m[1].replace(/\*$/, "") });
        i += m[0].length;
        continue;
      }
      if (/[0-9]/.test(c)) {
        const m = /^[0-9]+(?:\.[0-9]+)?/.exec(src.slice(i, i + 40));
        push({ t: "num", v: m[0] });
        i += m[0].length;
        continue;
      }
      if (/[A-Za-z]/.test(c)) { push({ t: "id", v: c }); i++; continue; }
      push({ t: "ch", v: c });
      i++;
    }
    return out;
  }

  // ---------- parser ----------

  function parse(tokens) {
    let p = 0;
    const peek = () => tokens[p];
    const isCh = (v) => tokens[p] && tokens[p].t === "ch" && tokens[p].v === v;
    const isCmd = (v) => tokens[p] && tokens[p].t === "cmd" && tokens[p].v === v;

    const mi = (v, variant) => "<mi" + (variant ? ' mathvariant="' + variant + '"' : "") + ">" + esc(v) + "</mi>";
    const mo = (v, attrs) => "<mo" + (attrs || "") + ">" + esc(v) + "</mo>";
    const mrow = (parts) => (parts.length === 1 ? parts[0] : "<mrow>" + parts.join("") + "</mrow>");

    // { ... } as one row; or one atom when the argument is not braced.
    function group(depth) {
      if (isCh("{")) {
        p++;
        const parts = sequence(depth + 1, (t) => t.t === "ch" && t.v === "}");
        if (!isCh("}")) throw new TexError("missing }");
        p++;
        return mrow(parts);
      }
      // Unbraced, TeX takes one character: \frac12 is 1 over 2, x^23 is x^2 then 3.
      const t = peek();
      if (t && t.t === "num" && t.v.length > 1) {
        tokens.splice(p, 1, { t: "num", v: t.v[0], sp: t.sp }, { t: "num", v: t.v.slice(1), sp: false });
      }
      const a = atom(depth + 1);
      if (a === null || a === "") throw new TexError("missing argument");
      return a;
    }

    // The text inside { ... } as plain text (for \text and friends).
    function rawText() {
      if (!isCh("{")) throw new TexError("missing {");
      p++;
      let depthB = 1;
      let s = "";
      while (p < tokens.length) {
        const t = tokens[p++];
        if (t.t === "ch" && t.v === "{") depthB++;
        else if (t.t === "ch" && t.v === "}") { depthB--; if (!depthB) return s; }
        if (t.sp && s) s += " ";
        // an escaped _ % $ & # { } is that character; other commands without a text form are dropped
        if (t.t === "cmd") s += (own(SPACES, t.v) !== undefined ? " " : own(OPS, t.v) || own(GREEK, t.v) || (TEXT_ESCAPES.includes(t.v) ? t.v : ""));
        else s += t.v;
      }
      throw new TexError("missing }");
    }

    function delimiter() {
      const t = tokens[p++];
      if (!t) throw new TexError("missing delimiter");
      const key = t.t === "cmd" ? "\\" + t.v : t.v;
      if (!Object.prototype.hasOwnProperty.call(FENCES, key)) throw new TexError("bad delimiter");
      return FENCES[key];
    }

    // One atom, with no scripts; null at the end of the input or at a closer.
    function atom(depth) {
      if (depth > MAX_DEPTH) throw new TexError("too deep");
      const t = peek();
      if (!t) return null;
      if (t.t === "num") { p++; return "<mn>" + esc(t.v) + "</mn>"; }
      if (t.t === "id") { p++; return mi(t.v); }
      if (t.t === "ch") {
        if (t.v === "{") return group(depth);
        if (t.v === "}" || t.v === "&") return null;
        if (t.v === "^" || t.v === "_") throw new TexError("script with no base");
        if (t.v === "$") throw new TexError("stray $"); // in TeX a bare $ in math mode is an error
        p++;
        if (t.v === "'") return "<mo>′</mo>";
        if ("+-=<>/*|:!?,;.()[]~".includes(t.v)) {
          if (t.v === "-") return mo("−");
          if (t.v === "*") return mo("∗");
          if (t.v === "~") return "<mspace width=\"0.28em\"></mspace>";
          if ("()[]".includes(t.v)) return mo(t.v, ' stretchy="false"');
          return mo(t.v);
        }
        return mi(t.v);
      }
      // a command
      const name = t.v;
      if (name === "\\" || name === "end" || name === "right") return null;
      p++;
      if (own(GREEK, name) !== undefined) return mi(GREEK[name], name === "partial" || name === "nabla" || name === "infty" || name === "emptyset" || name === "varnothing" ? "normal" : null);
      if (own(OPS, name) !== undefined) return mo(OPS[name]);
      if (own(SPACES, name) !== undefined) return '<mspace width="' + SPACES[name] + '"></mspace>';
      if (own(BIG, name) !== undefined) return mo(BIG[name], ' largeop="true" movablelimits="true"');
      if (own(INTEGRALS, name) !== undefined) return mo(INTEGRALS[name], ' largeop="true"');
      if (NAMED.has(name)) return mi(name === "bmod" ? "mod" : name, "normal");
      if (own(ACCENTS, name) !== undefined) return "<mover accent=\"true\">" + group(depth) + mo(ACCENTS[name]) + "</mover>";
      switch (name) {
        case "frac": case "dfrac": case "tfrac": { const a = group(depth); const b = group(depth); return "<mfrac>" + a + b + "</mfrac>"; }
        case "binom": case "dbinom": case "tbinom": { const a = group(depth); const b = group(depth); return "<mrow>" + mo("(") + '<mfrac linethickness="0">' + a + b + "</mfrac>" + mo(")") + "</mrow>"; }
        case "sqrt": {
          if (isCh("[")) {
            p++;
            const idx = sequence(depth + 1, (x) => x.t === "ch" && x.v === "]");
            if (!isCh("]")) throw new TexError("missing ]");
            p++;
            return "<mroot>" + group(depth) + mrow(idx) + "</mroot>";
          }
          return "<msqrt>" + group(depth) + "</msqrt>";
        }
        case "underline": return "<munder>" + group(depth) + mo("_") + "</munder>";
        case "underbrace": return "<munder>" + group(depth) + mo("⏟") + "</munder>";
        case "overbrace": return "<mover>" + group(depth) + mo("⏞") + "</mover>";
        case "text": case "mathrm": case "textrm": case "operatorname": case "mbox": case "textit": case "textbf": case "mathbf": case "boldsymbol": case "bm":
        case "mathit": case "mathsf": case "mathtt": case "mathcal": case "mathscr": case "mathfrak": case "mathbb": {
          if (name === "mathbb" && isCh("{")) {
            const s = rawText();
            return "<mi mathvariant=\"normal\">" + esc([...s].map((ch) => own(DOUBLE, ch) || ch).join("")) + "</mi>";
          }
          if (!isCh("{")) { const one = atom(depth + 1); return one || ""; }
          if (name === "mathbf" || name === "boldsymbol" || name === "bm") {
            p++;
            const parts = sequence(depth + 1, (x) => x.t === "ch" && x.v === "}");
            if (!isCh("}")) throw new TexError("missing }");
            p++;
            return '<mstyle mathvariant="bold">' + mrow(parts) + "</mstyle>";
          }
          const s = rawText();
          if (name === "operatorname" || name === "mathrm") return "<mi mathvariant=\"normal\">" + esc(s) + "</mi>";
          if (name === "mathit" || name === "textit") return "<mi>" + esc(s) + "</mi>";
          return "<mtext>" + esc(s) + "</mtext>";
        }
        case "left": {
          const open = delimiter();
          const parts = sequence(depth + 1, (x) => x.t === "cmd" && x.v === "right");
          if (!isCmd("right")) throw new TexError("missing \\right");
          p++;
          const close = delimiter();
          return "<mrow>" + (open ? mo(open, ' fence="true" stretchy="true"') : "") + parts.join("") + (close ? mo(close, ' fence="true" stretchy="true"') : "") + "</mrow>";
        }
        case "big": case "Big": case "bigg": case "Bigg": case "bigl": case "bigr": case "Bigl": case "Bigr": { const d = delimiter(); return d ? mo(d, ' stretchy="true"') : ""; }
        case "begin": return environment(depth);
        case "displaystyle": case "textstyle": case "scriptstyle": case "limits": case "nolimits": case "rm": case "hline": return "";
        case "not": { const a = atom(depth + 1); return "<mrow>" + (a || "") + mo("̸") + "</mrow>"; }
        case "stackrel": case "overset": { const top = group(depth); const base = group(depth); return "<mover>" + base + top + "</mover>"; }
        case "underset": { const under = group(depth); const base = group(depth); return "<munder>" + base + under + "</munder>"; }
        case "{": case "}": case "%": case "$": case "#": case "_": case "&": return mo(name);
        case "|": return mo("‖");
        case "\\": return null;
        default:
          throw new TexError("unknown command " + name);
      }
    }

    // A base with its sub- and superscripts.
    function scripted(depth) {
      const start = p;
      const base = atom(depth);
      if (base === null) return null;
      const baseTok = tokens[start];
      const named = baseTok && baseTok.t === "cmd" && (own(BIG, baseTok.v) !== undefined || LIMITS.has(baseTok.v));
      const isInt = baseTok && baseTok.t === "cmd" && own(INTEGRALS, baseTok.v) !== undefined;
      // \limits and \nolimits belong to the operator just read: they only choose where the scripts go
      let limits = null;
      while (isCmd("limits") || isCmd("nolimits")) { limits = tokens[p].v; p++; }
      let sub = null;
      let sup = null;
      let primes = "";
      while (p < tokens.length) {
        if (isCh("'")) { p++; primes += "′"; continue; }
        if (isCh("_") && sub === null) { p++; sub = group(depth); continue; }
        if (isCh("^") && sup === null) { p++; sup = group(depth); continue; }
        break;
      }
      if (primes) sup = sup === null ? mo(primes) : "<mrow>" + mo(primes) + sup + "</mrow>";
      if (sub === null && sup === null) return base;
      if (base === "") throw new TexError("script with no base"); // after \displaystyle and the like
      if (limits === null ? named && !isInt : limits === "limits") {
        if (sub !== null && sup !== null) return "<munderover>" + base + sub + sup + "</munderover>";
        return sub !== null ? "<munder>" + base + sub + "</munder>" : "<mover>" + base + sup + "</mover>";
      }
      if (sub !== null && sup !== null) return "<msubsup>" + base + sub + sup + "</msubsup>";
      return sub !== null ? "<msub>" + base + sub + "</msub>" : "<msup>" + base + sup + "</msup>";
    }

    // Parts until `stop(token)` (not consumed) or the end.
    function sequence(depth, stop) {
      const parts = [];
      while (p < tokens.length) {
        const t = tokens[p];
        if (stop && stop(t)) break;
        if (t.t === "ch" && t.v === "&") break; // a cell ends; outside a table the caller refuses it
        if (t.t === "ch" && t.v === "}") { if (stop) break; throw new TexError("unbalanced }"); }
        if (t.t === "cmd" && (t.v === "\\" || t.v === "end" || t.v === "right")) break;
        const a = scripted(depth);
        if (a === null) break;
        if (a !== "") parts.push(a);
      }
      return parts;
    }

    function environment(depth) {
      const full = rawText();
      // align*, equation* and gather* are the same tables without numbering
      const name = /^(?:align|equation|gather)\*$/.test(full) ? full.slice(0, -1) : full;
      if (own(MATRICES, name) === undefined && !["cases", "aligned", "align", "array", "gathered", "gather", "split", "equation"].includes(name)) throw new TexError("unknown environment " + full);
      if (name === "array" && isCh("{")) rawText(); // the column spec
      const rows = [];
      let row = [];
      let cell = [];
      const endCell = () => { row.push(cell); cell = []; };
      for (;;) {
        const parts = sequence(depth + 1);
        cell.push(...parts);
        if (isCh("&")) { p++; endCell(); continue; }
        if (isCmd("\\")) { p++; endCell(); rows.push(row); row = []; continue; }
        if (isCmd("end")) { p++; break; }
        throw new TexError("missing \\end");
      }
      const closing = rawText();
      if (closing !== full) throw new TexError("\\end mismatch");
      endCell();
      if (row.length > 1 || row[0].length) rows.push(row);
      else if (!rows.length) rows.push(row);
      const table = "<mtable" + (name === "cases" || name === "aligned" || name === "align" || name === "split" ? ' columnalign="left"' : "") + ">" +
        rows.map((r) => "<mtr>" + r.map((c) => "<mtd>" + mrow(c.length ? c : ["<mrow></mrow>"]) + "</mtd>").join("") + "</mtr>").join("") + "</mtable>";
      if (name === "cases") return "<mrow>" + mo("{", ' fence="true" stretchy="true"') + table + "</mrow>";
      const f = own(MATRICES, name);
      if (f && (f[0] || f[1])) return "<mrow>" + (f[0] ? mo(f[0], ' fence="true" stretchy="true"') : "") + table + (f[1] ? mo(f[1], ' fence="true" stretchy="true"') : "") + "</mrow>";
      return table;
    }

    const parts = sequence(0);
    if (p < tokens.length) throw new TexError("unexpected " + JSON.stringify(tokens[p].v));
    return parts;
  }

  function texToMathML(tex, display) {
    const src = String(tex == null ? "" : tex).trim();
    if (!src || src.length > MAX_CHARS) return null;
    try {
      const parts = parse(tokenize(src));
      if (!parts.length) return null;
      return '<math display="' + (display ? "block" : "inline") + '">' + (parts.length === 1 ? parts[0] : "<mrow>" + parts.join("") + "</mrow>") + "</math>";
    } catch (e) {
      if (e instanceof TexError) return null;
      throw e;
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { texToMathML };
  else root.TexMath = { texToMathML };
})(typeof globalThis !== "undefined" ? globalThis : this);
