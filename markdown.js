"use strict";
/*
 * Markdown-to-HTML renderer for assistant messages. No dependencies.
 *
 * Handles what local models commonly produce: paragraphs, # headings, fenced code
 * blocks, inline code, bold and italic, http(s) links, bullet and numbered lists
 * (nested, loose, keeping their start number), block quotes, tables, rules and backslash
 * escapes (\$ \* \_ and the rest of ASCII punctuation). Tables are capped (columns, and cells per message).
 * Anything else is shown as plain text.
 *
 * Safety model: source text is always HTML-escaped before any markup is added, and
 * the only tags and attributes in the output are the literal ones written in this
 * file. NUL characters are removed from the input up front, because they delimit
 * the placeholders used while inline markup is processed.
 *
 * Loaded with a <script> tag in the app and with require() in the tests.
 */
(function (root) {
  const NUL = "\u0000";
  const MAX_DEPTH = 12; // nesting limit for lists and block quotes
  const MAX_TABLE_COLS = 64; // a wider header is not a table
  const MAX_TABLE_CELLS = 20000; // cells in all the tables of one message
  let cellBudget = 0; // what is left of MAX_TABLE_CELLS while one message is rendered

  // Formulas (mathml.js) and diagrams (diagram.js) are optional: without them the source stays text.
  const lib = (name, file) => root[name] || (typeof module === "object" && module.exports ? require(file) : null);
  const unescapeHtml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /* ---------------- inline ---------------- */

  // A run of N backticks, the shortest text that follows, then a run of exactly N. The run cannot open
  // after a backslash that is itself not escaped (an odd number of them: \` is a plain backtick, \\`
  // is a backslash and a code span). The (?=`) first keeps the look-behind off every other position.
  const CODE_SPAN = /(?=`)(?<!`)(?<!(?<!\\)(?:\\\\)*\\)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;
  // [text](url) or ![alt](url), http(s) only; one level of (...) allowed in the URL.
  const LINK = /!?\[([^\[\]]+)\]\((https?:\/\/(?:[^\s()\u0000]|\([^\s()\u0000]*\))+)\)/gi;
  // A backslash and the ASCII punctuation it escapes, in already-escaped text (so & < > " appear
  // as entities).
  const ESCAPED = /\\(&(?:amp|lt|gt|quot);|[!#$%'()*+,\-./:;=?@\[\\\]^_`{|}~])/g;
  // A Windows path in prose: C:\Users\me\.ssh, ~\docs, %APPDATA%\x, \\server\share. Its backslashes are
  // not escapes (\. \_ \$ would lose them), so it is held as typed. The path runs to the next white
  // space, or to a | * ? (so "**C:\x**" is still bold) or a code-span placeholder (\x00). A space goes
  // on with it only when the next word has a backslash after its first character (C:\Program Files\App\),
  // so "C:\x \$5" still reads "$5" and a path whose next word has no backslash (C:\Program Files (x86)\App)
  // is held up to that space only. "~\" counts only before a name, so "~\$5" still reads as "about $5".
  const WIN_PATH = /(?<![\w\\])(?:(?:[A-Za-z]:|%[A-Za-z_][A-Za-z0-9_]*%)\\|~\\(?=[\w.])|\\\\[\w.$-]+\\)[^\s|*?\x00]*(?: [^\s\\|*?\x00]+\\[^\s|*?\x00]*)*/g;

  // Delimiters must hug the text ("2 * 3 * 4" is not emphasis), and a single * does
  // not open or close inside a word ("a*b*c" is not emphasis either). The length cap
  // keeps a long line full of unmatched asterisks from costing quadratic time.
  // On a Mac a "/" does not open a single * either: models give a Mac shell advice full of globs, and
  // "ls ~/Documents/*.pdf and /tmp/*.txt" would read as italics from the first * to the second. Anywhere else
  // that line renders as it always did, so the choice is made from the page's own platform.js when it is called
  // (the web page of the phone, which has no platform.js, renders as before too).
  const EM_ONE = /(?<![\w*])\*(?=[^\s*])(.{1,2000}?)(?<=[^\s*])\*(?![\w*])/g;
  const EM_ONE_MAC = /(?<![\w*/])\*(?=[^\s*])(.{1,2000}?)(?<=[^\s*])\*(?![\w*])/g;
  function emphasis(s) {
    return s
      .replace(/\*\*\*(?=\S)(.{1,2000}?)(?<=\S)\*\*\*(?!\*)/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*(?=\S)(.{1,2000}?)(?<=\S)\*\*(?!\*)/g, "<strong>$1</strong>")
      .replace(root.Platform && root.Platform.isMac ? EM_ONE_MAC : EM_ONE, "<em>$1</em>");
  }

  // Raw source text of one line (or table cell) -> HTML.
  function inline(raw) {
    const held = [];
    const hold = (html) => NUL + (held.push(html) - 1) + NUL;

    let s = escapeHtml(String(raw).replace(/\u0000/g, ""));

    // Code spans first: nothing inside them is markup.
    s = s.replace(CODE_SPAN, (match, ticks, body) => {
      if (body.length > 2 && body[0] === " " && body[body.length - 1] === " " && body.trim()) {
        body = body.slice(1, -1);
      }
      return hold("<code>" + body + "</code>");
    });

    // Formulas: $$...$$ and \[...\] (as a display), $...$ and \(...\). The text is already
    // escaped, so what the formula holds is unescaped for the parser, which escapes it again.
    const T = lib("TexMath", "./mathml.js");
    if (T && /[$\\]/.test(s)) {
      // A formula that is not understood is held as typed, so the passes after this one (backslash
      // escapes, emphasis) leave it alone. A held code span inside it (a NUL placeholder) cannot go
      // through the parser, so that formula stays as typed too.
      const put = (m, body, display) => {
        const html = body.indexOf(NUL) < 0 ? T.texToMathML(unescapeHtml(body), display) : null;
        return hold(html || m);
      };
      s = s.replace(/(?<!\\)\$\$([^$\n]{1,500}?)\$\$/g, (m, b) => put(m, b, true));
      s = s.replace(/\\\[([\s\S]{1,500}?)\\\]/g, (m, b) => put(m, b, true));
      s = s.replace(/\\\(([\s\S]{1,500}?)\\\)/g, (m, b) => put(m, b, false));
      // Like pandoc: no space inside the dollars, and no digit right after the closing one, so
      // "costs $5 and $10" is not a formula.
      s = s.replace(/(?<![\\$\w])\$(?=[^\s$])((?:[^$\n\\]|\\.){1,300}?)(?<=[^\s\\])\$(?![\d$])/g, (m, b) => put(m, b, false));
    }

    // A backslash before ASCII punctuation is dropped and the character is kept as text (CommonMark),
    // held so that emphasis does not read it as a marker. Code and formulas are already held.
    const unescape = (t) => t.replace(WIN_PATH, (path) => hold(path)).replace(ESCAPED, (match, ch) => hold(ch));

    // Then links, so that emphasis markers inside a URL are left alone. The text is
    // already escaped here; a URL that contained a quote or angle bracket is not a link.
    s = s.replace(LINK, (match, text, url) => {
      if (/&(?:quot|lt|gt);/.test(url)) return match;
      return hold('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + emphasis(unescape(text)) + "</a>");
    });

    s = emphasis(unescape(s));

    // Put the held pieces back. A link or a formula that was not understood can hold other pieces,
    // hence more than one pass; a placeholder still left after that is dropped.
    for (let pass = 0; pass < 8 && s.indexOf(NUL) >= 0; pass++) {
      s = s.replace(/\u0000(\d+)\u0000/g, (match, n) => held[+n] || "");
    }
    return s.indexOf(NUL) >= 0 ? s.replace(/\u0000\d+\u0000/g, "") : s;
  }

  /* ---------------- blocks ---------------- */

  const FENCE_OPEN = /^([ \t]*)(`{3,}|~{3,})[ \t]*(.*)$/;
  const HEADING_OPEN = /^ {0,3}(#{1,6})([ \t]+)/;
  const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
  const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
  const TABLE_DELIMITER_CELL = /^:?-+:?$/;
  const BLOCK_HTML = /^<(?:div|ul|ol|blockquote|h[1-6]|hr)[ >]/; // what blocks() emits that is not a line of text

  const isBlank = (line) => !line.trim();
  const isOrdered = (marker) => marker.length > 1;
  // The match of a line that opens a fenced code block (a backtick fence has no backtick in its info string).
  const fenceAt = (line) => {
    const m = FENCE_OPEN.exec(line);
    return m && !(m[2][0] === "`" && m[3].indexOf("`") >= 0) ? m : null;
  };

  // Width of the leading whitespace in columns (a tab advances to the next multiple of 4).
  function indentOf(line) {
    let cols = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === " ") cols++;
      else if (line[i] === "\t") cols += 4 - (cols % 4);
      else break;
    }
    return cols;
  }

  // Removes up to `cols` columns of leading whitespace.
  function dedent(line, cols) {
    let seen = 0;
    let i = 0;
    while (i < line.length && seen < cols) {
      if (line[i] === " ") seen++;
      else if (line[i] === "\t") seen += 4 - (seen % 4);
      else break;
      i++;
    }
    return line.slice(i);
  }

  // "## Title ##" -> [2, "Title"]; null when the line is not a heading. Done with string
  // operations: one regex with a lazy text and an optional closing run of #s backtracks
  // quadratically over a long run of white space.
  function headingAt(line) {
    const open = HEADING_OPEN.exec(line);
    if (!open) return null;
    const rest = line.slice(open[0].length);
    const isWhite = (c) => c === " " || c === "\t";
    let end = rest.length;
    while (end > 0 && isWhite(rest[end - 1])) end--;
    let k = end;
    while (k > 0 && rest[k - 1] === "#") k--;
    // A closing run of #s counts only after white space ("C#" is text); the text stops before that space.
    let stop = end;
    if (k < end && k > 0 && isWhite(rest[k - 1])) { stop = k; while (stop > 0 && isWhite(rest[stop - 1])) stop--; }
    return [open[1].length, rest.slice(0, stop)];
  }

  function closesFence(line, fence) {
    const t = line.trim();
    if (t.length < fence.length) return false;
    for (let i = 0; i < t.length; i++) if (t[i] !== fence[0]) return false;
    return true;
  }

  // ```mermaid: a flowchart drawn as a picture, with the source kept (hidden) for Copy. Anything
  // diagram.js does not draw stays a code block.
  function diagramBlock(text) {
    const D = lib("Diagram", "./diagram.js");
    const svg = D ? D.renderDiagram(text) : null;
    if (!svg) return null;
    return '<div class="codeblock diagram"><div class="codebar"><span>diagram</span>' +
      '<button class="copybtn" type="button">Copy</button></div><div class="diagram-svg">' + svg +
      '</div><pre class="diagram-src"><code>' + escapeHtml(text) + "</code></pre></div>";
  }

  function codeBlock(lang, text) {
    if (String(lang).trim().toLowerCase() === "mermaid") {
      const d = diagramBlock(text);
      if (d) return d;
    }
    return '<div class="codeblock"><div class="codebar"><span>' + escapeHtml(lang || "code") +
      '</span><button class="copybtn" type="button">Copy</button></div><pre><code>' +
      escapeHtml(text) + "</code></pre></div>";
  }

  // "| a | b |" -> ["a", "b"]. A pipe written as \| belongs to the cell.
  function splitRow(line) {
    let s = line.trim();
    if (s[0] === "|") s = s.slice(1);
    if (s[s.length - 1] === "|" && s[s.length - 2] !== "\\") s = s.slice(0, -1);
    const cells = [];
    let cell = "";
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "\\" && s[i + 1] === "|") { cell += "|"; i++; }
      else if (s[i] === "|") { cells.push(cell.trim()); cell = ""; }
      else cell += s[i];
    }
    cells.push(cell.trim());
    return cells;
  }

  // A table needs a header row and a delimiter row (|---|:--:|) with the same number
  // of cells. Returns null when lines[start] does not begin one.
  function tableAt(lines, start) {
    if (start + 1 >= lines.length) return null;
    if (lines[start].indexOf("|") < 0 || lines[start + 1].indexOf("|") < 0) return null;
    const head = splitRow(lines[start]);
    const delimiter = splitRow(lines[start + 1]);
    if (delimiter.length !== head.length) return null;
    // Every row gets one cell per header column, so a wide header with many short rows would
    // grow without bound: refuse a header that is too wide, and stop at the message's cell budget.
    if (head.length > MAX_TABLE_COLS || head.length > cellBudget) return null;
    for (const cell of delimiter) if (!TABLE_DELIMITER_CELL.test(cell)) return null;
    cellBudget -= head.length;

    const align = delimiter.map((cell) => {
      const left = cell[0] === ":";
      const right = cell[cell.length - 1] === ":";
      return left && right ? ' class="al-c"' : right ? ' class="al-r"' : "";
    });
    const row = (tag, cells) =>
      "<tr>" + head.map((unused, k) => "<" + tag + align[k] + ">" + inline(cells[k] || "") + "</" + tag + ">").join("") + "</tr>";

    let html = '<div class="tablewrap"><table><thead>' + row("th", head) + "</thead>";
    let i = start + 2;
    const body = [];
    while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf("|") >= 0 && cellBudget >= head.length) {
      body.push(row("td", splitRow(lines[i])));
      cellBudget -= head.length;
      i++;
    }
    if (body.length) html += "<tbody>" + body.join("") + "</tbody>";
    return { html: html + "</table></div>", next: i };
  }

  // Consecutive items of one list starting at lines[start] (which must match LIST_ITEM).
  function listAt(lines, start, depth) {
    const first = lines[start].match(LIST_ITEM);
    const ordered = isOrdered(first[2]);
    const sameList = (line) => {
      const m = line.match(LIST_ITEM);
      return m && !RULE.test(line) && isOrdered(m[2]) === ordered ? m : null;
    };

    const items = [];
    let loose = false;
    let i = start;
    let m;
    while (i < lines.length && (m = sameList(lines[i]))) {
      const indent = indentOf(m[1]);
      const gap = m[3].length <= 4 && m[3].indexOf("\t") < 0 ? m[3].length : 1;
      const contentCol = indent + m[2].length + gap;
      // Nested content is normally indented to the item's text. Models often indent
      // by just two spaces under "1. ", so accept that as well.
      const childIndent = Math.min(contentCol, indent + 2);
      const body = [m[4]];
      i++;

      // The item owns the lines that follow at child indentation, blank lines included.
      while (i < lines.length) {
        if (!isBlank(lines[i])) {
          if (indentOf(lines[i]) < childIndent) break;
          body.push(dedent(lines[i], contentCol));
          i++;
        } else {
          let j = i;
          while (j < lines.length && isBlank(lines[j])) j++;
          if (j >= lines.length || indentOf(lines[j]) < childIndent) break;
          for (; i < j; i++) body.push("");
        }
      }
      items.push(body);

      // Blank lines before another item of this list make it "loose" (items get
      // paragraphs); blank lines before anything else end the list.
      let j = i;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j > i) {
        if (j >= lines.length || !sameList(lines[j])) break;
        loose = true;
        i = j;
      }
    }

    const number = ordered ? parseInt(first[2], 10) : 1;
    const open = !ordered ? "<ul>" : number === 1 ? "<ol>" : '<ol start="' + number + '">';
    const html = items.map((body) => {
      const tight = !loose && !body.some(isBlank);
      return "<li>" + blocks(body, depth + 1, tight).join("") + "</li>";
    }).join("");
    return { html: open + html + (ordered ? "</ol>" : "</ul>"), next: i };
  }

  // Lines -> array of HTML blocks. With `tight`, paragraphs are emitted without <p>
  // (the text of a compact list item).
  function blocks(lines, depth, tight) {
    const out = [];
    const nest = depth < MAX_DEPTH;
    let para = [];
    // Without a <p> around it, a piece of text after another one (the typed lines of a formula that is
    // not understood, below) needs the line break that the paragraph would have been.
    const lineBreak = () => (out.length && !BLOCK_HTML.test(out[out.length - 1]) ? "<br>" : "");
    const flush = () => {
      if (!para.length) return;
      const html = para.map(inline).join("<br>");
      out.push(tight ? lineBreak() + html : "<p>" + html + "</p>");
      para = [];
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;

      if (isBlank(line)) { flush(); i++; continue; }

      // ``` or ~~~ fenced code. An unclosed fence runs to the end, which is what a
      // reply looks like while it is still streaming.
      m = fenceAt(line);
      if (m) {
        flush();
        const fenceIndent = indentOf(m[1]);
        const code = [];
        i++;
        while (i < lines.length && !closesFence(lines[i], m[2])) {
          code.push(dedent(lines[i], fenceIndent));
          i++;
        }
        if (i < lines.length) i++; // the closing fence
        // the language is the first word of the info string ("python title=x.py" is python)
        out.push(codeBlock(/^\S*/.exec(m[3].trim())[0], code.join("\n")));
        continue;
      }

      // $$ ... $$ or \[ ... \] on lines of their own: a formula shown on its own. Without a
      // closing line (a reply still streaming), or when the text is no formula, it stays text.
      m = line.match(/^[ \t]*(\$\$|\\\[)(.*)$/);
      const T = m && lib("TexMath", "./mathml.js");
      if (T) {
        const closer = m[1] === "$$" ? "$$" : "\\]";
        const first = m[2];
        let body = null;
        let end = i;
        const same = first.lastIndexOf(closer);
        if (same >= 0 && first.slice(same + closer.length).trim() === "") body = first.slice(0, same);
        else {
          const acc = [first];
          for (let k = i + 1; k < lines.length && k < i + 60; k++) {
            const at = lines[k].indexOf(closer);
            if (at >= 0) {
              if (lines[k].slice(at + closer.length).trim() === "") { acc.push(lines[k].slice(0, at)); body = acc.join("\n"); end = k; }
              break;
            }
            acc.push(lines[k]);
          }
        }
        const html = body !== null ? T.texToMathML(body, true) : null;
        if (html) { flush(); out.push('<div class="math-block">' + html + "</div>"); i = end + 1; continue; }
        // A formula over several lines that is not understood stays as typed. Through inline() it would
        // lose the backslash of \\ \{ and \[. (On one line inline() holds it as typed, and it also copes
        // with two formulas on a line that starts with one.) That holds when it is closed, when its
        // closing line has text after it, and when it is never closed (a reply still streaming, or cut
        // off): the lines of its paragraph, up to the closing one. A code fence ends the run, so that
        // a stray "$$" does not turn the code block under it into text.
        let typedEnd = -1;
        if (body !== null && end > i && first.indexOf(closer) < 0) typedEnd = end;
        else if (body === null && first.indexOf(closer) < 0) {
          let last = i;
          while (last + 1 < lines.length && last < i + 60 && !isBlank(lines[last + 1]) && !fenceAt(lines[last + 1])) last++;
          let k = i + 1;
          while (k <= last && lines[k].indexOf(closer) < 0) k++;
          if (k <= last) typedEnd = k;
          else if (first.trim() === "") typedEnd = last; // "$$" or "\[" alone: nothing else it could be
        }
        if (typedEnd >= 0) {
          flush();
          const typed = lines.slice(i, typedEnd + 1).map(escapeHtml).join("<br>");
          out.push(tight ? lineBreak() + typed : "<p>" + typed + "</p>");
          i = typedEnd + 1;
          continue;
        }
      }

      const heading = headingAt(line);
      if (heading) {
        flush();
        out.push("<h" + heading[0] + ">" + inline(heading[1]) + "</h" + heading[0] + ">");
        i++;
        continue;
      }

      if (RULE.test(line)) { flush(); out.push("<hr>"); i++; continue; }

      if (nest && QUOTE.test(line)) {
        flush();
        const quoted = [];
        while (i < lines.length && (m = lines[i].match(QUOTE))) { quoted.push(m[1]); i++; }
        out.push("<blockquote>" + blocks(quoted, depth + 1, false).join("\n") + "</blockquote>");
        continue;
      }

      m = nest && line.match(LIST_ITEM);
      // A list may start mid-paragraph only with a non-empty item, and a numbered one
      // only at 1, so that "...in\n2019. Then" stays a paragraph.
      if (m && (!para.length || (m[4].trim() && (!isOrdered(m[2]) || parseInt(m[2], 10) === 1)))) {
        flush();
        const list = listAt(lines, i, depth);
        out.push(list.html);
        i = list.next;
        continue;
      }

      const table = tableAt(lines, i);
      if (table) { flush(); out.push(table.html); i = table.next; continue; }

      para.push(line);
      i++;
    }
    flush();
    return out;
  }

  /* ---------------- entry points ---------------- */

  function render(src) {
    const text = String(src == null ? "" : src).replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
    cellBudget = MAX_TABLE_CELLS;
    return blocks(text.split("\n"), 0, false).join("\n");
  }

  function renderMarkdown(src) {
    try {
      return render(src);
    } catch (e) {
      // A renderer bug must never make a conversation impossible to open: show the text.
      const text = String(src == null ? "" : src).replace(/\u0000/g, "");
      return "<p>" + escapeHtml(text).replace(/\r\n?|\n/g, "<br>") + "</p>";
    }
  }

  if (typeof module === "object" && module.exports) {
    module.exports = { renderMarkdown, render, escapeHtml };
  } else {
    root.renderMarkdown = renderMarkdown;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
