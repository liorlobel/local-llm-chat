"use strict";
/* PHASE2-HIGHLIGHT: small hand-rolled syntax tokenizer for code blocks.
 * No dependencies, CSP-safe: ordered rule lists per language, first match at
 * the current position wins, every character is HTML-escaped. Unterminated
 * strings/comments are tolerated so partially streamed code still highlights.
 * Exposes Highlight.highlight(code, langName) -> HTML string.
 */
(function (root) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const kw = (words, flags) => new RegExp("\\b(?:" + words + ")\\b", (flags || "") + "y");

  const WS = [/\s+/y, null];
  const NUM = [/(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/y, "tk-num"];
  const DQ = [/"(?:\\[\s\S]|[^"\\\n])*(?:"|\n|$)/y, "tk-str"];
  const SQ = [/'(?:\\[\s\S]|[^'\\\n])*(?:'|\n|$)/y, "tk-str"];

  const jsRules = [
    WS,
    [/\/\/[^\n]*/y, "tk-com"],
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "tk-com"],
    [/`(?:\\[\s\S]|[^`\\])*(?:`|$)/y, "tk-str"],
    DQ, SQ,
    [kw("const|let|var|function|return|if|else|for|of|in|while|do|switch|case|default|break|continue|new|delete|typeof|instanceof|class|extends|super|this|import|export|from|as|async|await|try|catch|finally|throw|yield|void|static"), "tk-kw"],
    [kw("true|false|null|undefined|NaN|Infinity"), "tk-kw"],
    [kw("console|Math|JSON|Object|Array|String|Number|Boolean|Promise|Date|RegExp|Error|Map|Set|window|document|globalThis"), "tk-bi"],
    [/[A-Za-z_$][\w$]*(?=\s*\()/y, "tk-fn"],
    NUM,
    [/[A-Za-z_$][\w$]*/y, null],
  ];

  const pyRules = [
    WS,
    [/#[^\n]*/y, "tk-com"],
    [/(?:[fFrRbBuU]{1,3})?"""[\s\S]*?(?:"""|$)/y, "tk-str"],
    [/(?:[fFrRbBuU]{1,3})?'''[\s\S]*?(?:'''|$)/y, "tk-str"],
    [/(?:[fFrRbBuU]{1,3})?"(?:\\[\s\S]|[^"\\\n])*(?:"|\n|$)/y, "tk-str"],
    [/(?:[fFrRbBuU]{1,3})?'(?:\\[\s\S]|[^'\\\n])*(?:'|\n|$)/y, "tk-str"],
    [kw("def|class|return|if|elif|else|for|while|in|not|and|or|is|None|True|False|pass|lambda|with|as|try|except|finally|raise|yield|global|nonlocal|assert|del|import|from|async|await|match"), "tk-kw"],
    [kw("self|cls|print|len|range|int|str|float|list|dict|set|tuple|bool|open|enumerate|zip|map|filter|sum|min|max|abs|sorted|round|isinstance|type|super"), "tk-bi"],
    [/@[A-Za-z_][\w.]*/y, "tk-at"],
    [/[A-Za-z_]\w*(?=\s*\()/y, "tk-fn"],
    NUM,
    [/[A-Za-z_]\w*/y, null],
  ];

  const jsonRules = [
    WS,
    [/"(?:\\[\s\S]|[^"\\])*(?="\s*:)/y, "tk-key"],
    [/"(?:\\[\s\S]|[^"\\])*(?:"|\n|$)/y, "tk-str"],
    [kw("true|false|null"), "tk-kw"],
    NUM,
  ];

  const bashRules = [
    WS,
    [/#[^\n]*/y, "tk-com"],
    [/'(?:\\[\s\S]|[^'\\])*(?:'|\n|$)/y, "tk-str"],
    [/"(?:\\[\s\S]|[^"\\])*(?:"|\n|$)/y, "tk-str"],
    [/\$(?:\w+|\{[^}\n]*\})/y, "tk-var"],
    [kw("if|then|elif|else|fi|for|while|until|do|done|case|esac|function|in|select|return|break|continue|local|export|readonly|declare|unset|shift|source|alias|eval|exec|trap"), "tk-kw"],
    [kw("echo|printf|cd|ls|cat|grep|sed|awk|curl|wget|git|npm|npx|node|python|pip|sudo|apt|mkdir|rm|cp|mv|touch|chmod|kill|docker|ollama|ssh|scp|tar|find|xargs|sort|uniq|head|tail|wc|cut|tr|date|env|which"), "tk-bi"],
    [/[A-Za-z_][\w]*(?==)/y, "tk-var"],
    [/[A-Za-z_][\w.-]*/y, null],
  ];

  const htmlRules = [
    WS,
    [/<!--[\s\S]*?(?:-->|$)/y, "tk-com"],
    [/<![^>\n]*>/y, "tk-kw"],
    [/<\/?[A-Za-z][\w:.-]*/y, "tk-tag"],
    [/\/?>/y, "tk-tag"],
    [/"[^"\n]*"/y, "tk-str"],
    [/'[^'\n]*'/y, "tk-str"],
    [/[A-Za-z_][\w:.-]*(?=\s*=)/y, "tk-att"],
    [/[A-Za-z_][\w:.-]*/y, null], // a word is consumed whole, so the rules above run once per word
  ];

  const cssRules = [
    WS,
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "tk-com"],
    [/"(?:\\[\s\S]|[^"\\\n])*(?:"|\n|$)/y, "tk-str"],
    [/'(?:\\[\s\S]|[^'\\\n])*(?:'|\n|$)/y, "tk-str"],
    [/@[\w-]+/y, "tk-kw"],
    [/--[\w-]+/y, "tk-var"],
    [/#[0-9a-fA-F]{3,8}(?![\w-])/y, "tk-num"],
    [/[\w-]+(?=\s*\()/y, "tk-fn"],
    [/[A-Za-z-][\w-]*(?=\s*:)/y, "tk-att"],
    [/!important\b/y, "tk-kw"],
    [/[.#][A-Za-z_][\w-]*/y, "tk-at"],
    [/-?\d*\.?\d+(?:px|em|rem|%|s|ms|vh|vw|vmin|vmax|deg|turn|fr|ch|ex|pt|pc|in|cm|mm)?/y, "tk-num"],
    [/[A-Za-z_][\w-]*/y, null],
  ];

  const sqlRules = [
    WS,
    [/--[^\n]*/y, "tk-com"],
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "tk-com"],
    [/'(?:''|\\[\s\S]|[^'\\])*(?:'|\n|$)/y, "tk-str"],
    DQ, // a quoted name, or a string in MySQL: colored the same
    [kw("select|from|where|join|inner|left|right|outer|full|cross|on|using|group|by|order|having|limit|offset|distinct|as|and|or|not|null|is|in|like|between|exists|case|when|then|else|end|insert|into|values|update|set|delete|create|table|alter|drop|index|view|primary|key|foreign|references|default|unique|check|constraint|autoincrement|union|all|any|asc|desc|cascade|begin|commit|rollback|transaction|temporary","i"), "tk-kw"],
    [kw("count|sum|avg|min|max|length|substr|substring|replace|trim|upper|lower|cast|coalesce|nullif|round","i"), "tk-bi"],
    [/[A-Za-z_][\w$]*(?=\s*\()/y, "tk-fn"],
    NUM,
    [/[A-Za-z_][\w$]*/y, null],
  ];

  const rRules = [
    WS,
    [/#[^\n]*/y, "tk-com"],
    DQ, SQ,
    [kw("function|if|else|for|while|repeat|break|next|return|in|NA_integer_|NA_real_|NA_character_|NA_complex_|NA|TRUE|FALSE|NULL|Inf|NaN"), "tk-kw"],
    [/[A-Za-z.][\w.]*(?=\s*\()/y, "tk-fn"],
    [/(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)[Ll]?/y, "tk-num"],
    [/[A-Za-z.][\w.]*/y, null],
  ];

  const makeRules = [
    WS,
    [/#[^\n]*/y, "tk-com"],
    [/\$\([^)\n]*\)|\$\{[^}\n]*\}/y, "tk-var"],
    [/\$[<>?@+*%^|]/y, "tk-var"],
    DQ, SQ,
    [kw("ifeq|ifneq|ifdef|ifndef|else|endif|include|sinclude|vpath|define|endef|end|export|unexport|override"), "tk-kw"],
    [/[A-Za-z_][\w.$%+-]*(?=\s*(?:\+=|\?=|:=|=))/y, "tk-var"],
    [/[.]?[A-Za-z_][\w.$%+-]*(?=\s*:(?![:=]))/y, "tk-at"],
    NUM,
    [/[A-Za-z_][\w.%+-]*/y, null],
  ];
  // What the generic rules and the "--" languages below have in common after their comments and strings.
  const genericWords = [
    [kw("if|else|elif|then|for|while|do|end|function|fn|def|class|struct|enum|interface|type|impl|trait|public|private|protected|static|final|void|int|float|double|char|bool|string|var|val|let|mut|const|return|yield|await|async|import|include|from|export|package|use|module|new|delete|this|null|none|nil|true|false|switch|case|default|break|continue|try|catch|except|finally|throw|raise|match|when|in|of|and|or|not|is|with|pass|lambda|global|extern|unsigned|signed|short|long|sizeof|typedef|define|ifdef|ifndef|endif|pragma","i"), "tk-kw"],
    [/[A-Za-z_]\w*(?=\s*\()/y, "tk-fn"],
    NUM,
    [/[A-Za-z_]\w*/y, null], // a name is consumed whole: no digits of it colored as numbers, and one pass per word
  ];
  const genericRules = [
    WS,
    [/\/\/[^\n]*/y, "tk-com"],
    [/#[^\n]*/y, "tk-com"],
    [/(?<!\S)--(?=\s|$)[^\n]*/y, "tk-com"], // Lua, SQL, Haskell: "-- text"; not the decrement in "i--" or "--i"
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "tk-com"],
    [/<!--[\s\S]*?(?:-->|$)/y, "tk-com"],
    [/`(?:\\[\s\S]|[^`\\])*(?:`|$)/y, "tk-str"],
    DQ, SQ,
    ...genericWords,
  ];
  // Languages whose comment is "--" (and nothing else is: "#" is Lua's length operator, "//" its
  // integer division). Here "--" is a comment wherever it stands, which the generic rules cannot
  // say, because there "i--" and "--i" are decrements.
  const dashRules = [
    WS,
    [/--\[(=*)\[[\s\S]*?(?:\]\1\]|$)/y, "tk-com"], // Lua: --[[ ... ]] and --[==[ ... ]==]
    [/\{-[\s\S]*?(?:-\}|$)/y, "tk-com"], // Haskell: {- ... -}
    [/--[^\n]*/y, "tk-com"],
    DQ, SQ,
    ...genericWords,
  ];

  const RULES = {
    js: jsRules, py: pyRules, json: jsonRules, bash: bashRules,
    html: htmlRules, css: cssRules, sql: sqlRules, r: rRules, make: makeRules, dash: dashRules, generic: genericRules,
  };

  const ALIAS = {
    js: "js", javascript: "js", node: "js", jsx: "js", ts: "js", typescript: "js", tsx: "js", mjs: "js", cjs: "js",
    py: "py", python: "py", python3: "py", py3: "py",
    json: "json", jsonc: "json", json5: "json",
    sh: "bash", bash: "bash", shell: "bash", zsh: "bash", console: "bash", "shell-session": "bash", terminal: "bash",
    html: "html", htm: "html", xml: "html", svg: "html",
    css: "css", scss: "css", less: "css",
    sql: "sql", sqlite: "sql", postgres: "sql", postgresql: "sql", pgsql: "sql", plpgsql: "sql", mysql: "sql", mariadb: "sql", tsql: "sql", plsql: "sql",
    lua: "dash", luau: "dash", haskell: "dash", hs: "dash", elm: "dash", purescript: "dash",
    r: "r", rlang: "r", rscript: "r",
    make: "make", makefile: "make", gnumake: "make", mk: "make",
  };

  // Beyond these sizes a block is shown as plain text: one line of 20,000 characters is a minified
  // blob or a sequence, not code to read, and some rules take time in proportion to a line's length.
  const MAX_CHARS = 250000;
  const MAX_LINE = 20000;

  function longestLine(text) {
    let longest = 0;
    let from = 0;
    for (;;) {
      const nl = text.indexOf("\n", from);
      const end = nl < 0 ? text.length : nl;
      if (end - from > longest) longest = end - from;
      if (nl < 0) return longest;
      from = nl + 1;
    }
  }

  function highlight(code, lang) {
    const rules = RULES[ALIAS[String(lang == null ? "" : lang).toLowerCase().trim()] || "generic"];
    const text = String(code == null ? "" : code);
    if (text.length > MAX_CHARS || longestLine(text) > MAX_LINE) return esc(text);
    let out = "";
    let i = 0;
    while (i < text.length) {
      let hit = false;
      for (let k = 0; k < rules.length; k++) {
        const re = rules[k][0];
        re.lastIndex = i;
        const m = re.exec(text);
        if (m && m[0].length) {
          out += rules[k][1] ? '<span class="' + rules[k][1] + '">' + esc(m[0]) + "</span>" : esc(m[0]);
          i += m[0].length;
          hit = true;
          break;
        }
      }
      if (!hit) { out += esc(text[i]); i++; }
    }
    return out;
  }

  if (typeof module === "object" && module.exports) module.exports = { highlight: highlight };
  // This file's global is called Highlight, and so is the browser's class for painting ranges
  // (CSS.highlights). The browser's is kept as NativeHighlight before this one takes the name, for
  // findbar.js, which paints its matches with it.
  if (typeof root.Highlight === "function") root.NativeHighlight = root.Highlight;
  root.Highlight = { highlight: highlight };
})(typeof globalThis !== "undefined" ? globalThis : this);