"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderMarkdown, render } = require("../markdown.js");

const link = (href, text) => '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + text + "</a>";
const code = (lang, body) =>
  '<div class="codeblock"><div class="codebar"><span>' + lang +
  '</span><button class="copybtn" type="button">Copy</button></div><pre><code>' + body + "</code></pre></div>";

/* ---------------- inline ---------------- */

test("inline code is left alone by emphasis", () => {
  assert.equal(render("Use `a * b * c` here"), "<p>Use <code>a * b * c</code> here</p>");
  assert.equal(render("Call `f(**kwargs, **more)`"), "<p>Call <code>f(**kwargs, **more)</code></p>");
  assert.equal(render("Fit `y ~ a*b + c*d`"), "<p>Fit <code>y ~ a*b + c*d</code></p>");
  assert.equal(render("`*not italic*` and `**not bold**`"), "<p><code>*not italic*</code> and <code>**not bold**</code></p>");
});

test("asterisks in plain text are emphasis only when they wrap a word", () => {
  assert.equal(render("2 * 3 * 4 and a*b*c and f(*args, **kwargs)"), "<p>2 * 3 * 4 and a*b*c and f(*args, **kwargs)</p>");
  assert.equal(render("** not bold ** and * not italic *"), "<p>** not bold ** and * not italic *</p>");
});

test("bold, italic, both, and combinations with code", () => {
  assert.equal(render("**bold** *italic* ***both***"),
    "<p><strong>bold</strong> <em>italic</em> <strong><em>both</em></strong></p>");
  assert.equal(render("**bold with `code` inside** and *it with **bold** in*"),
    "<p><strong>bold with <code>code</code> inside</strong> and <em>it with <strong>bold</strong> in</em></p>");
  assert.equal(render("**Note:** something *important*."), "<p><strong>Note:</strong> something <em>important</em>.</p>");
});

test("code spans delimited by several backticks", () => {
  assert.equal(render("``a`b`` and `` ` `` and ```x```"), "<p><code>a`b</code> and <code>`</code> and <code>x</code></p>");
  assert.equal(render("an unmatched ` backtick"), "<p>an unmatched ` backtick</p>");
});

test("links: http(s) only; markers inside the URL survive", () => {
  assert.equal(render("[site](https://example.com/a_b*c*d?x=1&y=2)"),
    "<p>" + link("https://example.com/a_b*c*d?x=1&amp;y=2", "site") + "</p>");
  assert.equal(render("See [R](https://en.wikipedia.org/wiki/R_(programming_language))."),
    "<p>See " + link("https://en.wikipedia.org/wiki/R_(programming_language)", "R") + ".</p>");
  assert.equal(render("[the `foo` *docs*](https://example.com)"),
    "<p>" + link("https://example.com", "the <code>foo</code> <em>docs</em>") + "</p>");
  assert.equal(render("![alt text](https://example.com/a.png)"), "<p>" + link("https://example.com/a.png", "alt text") + "</p>");

  for (const notALink of [
    "[x](javascript:alert(1))",
    "[y](data:text/html,x)",
    "[f](file:///etc/passwd)",
    "[r](/relative/path)",
  ]) {
    assert.ok(!render(notALink).includes("<a "), notALink);
  }
  // A quote in the URL must not end the href attribute.
  const html = render('[z](http://a"onmouseover="alert(1))');
  assert.ok(!html.includes("<a "), html);
  assert.ok(!html.includes('"'), html);
});

/* ---------------- lists ---------------- */

test("numbered lists keep their numbers when code blocks interrupt them", () => {
  assert.equal(render("1. first\n```r\nx <- 1\n```\n2. second\n```r\ny <- 2\n```\n3. third"), [
    "<ol><li>first</li></ol>",
    code("r", "x &lt;- 1"),
    '<ol start="2"><li>second</li></ol>',
    code("r", "y &lt;- 2"),
    '<ol start="3"><li>third</li></ol>',
  ].join("\n"));
  assert.equal(render("5. five\n6. six"), '<ol start="5"><li>five</li><li>six</li></ol>');
  assert.equal(render("1) a\n2) b"), "<ol><li>a</li><li>b</li></ol>");
});

test("items separated by blank lines stay in one list", () => {
  assert.equal(render("1. **One**\n\n   details one\n\n2. **Two**\n\n   details two"),
    "<ol><li><p><strong>One</strong></p><p>details one</p></li>" +
    "<li><p><strong>Two</strong></p><p>details two</p></li></ol>");
});

test("a code block indented under an item belongs to that item", () => {
  assert.equal(render("1. Step:\n\n   ```bash\n   npm install\n\n   npm start\n   ```\n\n2. Next"),
    "<ol><li><p>Step:</p>" + code("bash", "npm install\n\nnpm start") + "</li><li><p>Next</p></li></ol>");
});

test("nested lists", () => {
  assert.equal(render("- a\n  - b\n    - c\n  - b2\n- d"),
    "<ul><li>a<ul><li>b<ul><li>c</li></ul></li><li>b2</li></ul></li><li>d</li></ul>");
  // two-space indentation under a numbered item, as models often write it
  assert.equal(render("1. one\n  - x\n  - y\n2. two\n   - z"),
    "<ol><li>one<ul><li>x</li><li>y</li></ul></li><li>two<ul><li>z</li></ul></li></ol>");
  assert.equal(render("* item one\n* **bold** item\n*not a list*"),
    "<ul><li>item one</li><li><strong>bold</strong> item</li></ul>\n<p><em>not a list</em></p>");
  assert.equal(render("+ a\n+ b"), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(render("- item2\n  continued"), "<ul><li>item2<br>continued</li></ul>");
});

test("a list may interrupt a paragraph, but '2019. Then' does not start one", () => {
  assert.equal(render("Steps:\n1. a\n2. b\n\nAnd in\n2019. Then more"),
    "<p>Steps:</p>\n<ol><li>a</li><li>b</li></ol>\n<p>And in<br>2019. Then more</p>");
  assert.equal(render("Options:\n- a\n- b"), "<p>Options:</p>\n<ul><li>a</li><li>b</li></ul>");
});

test("list nesting depth is bounded", () => {
  const deep = Array.from({ length: 40 }, (unused, i) => "  ".repeat(i) + "- l" + i).join("\n");
  const html = render(deep);
  assert.equal((html.match(/<ul>/g) || []).length, 12);
  assert.ok(html.includes("l39"), "text beyond the limit is still shown");
  assert.doesNotThrow(() => render("- ".repeat(5000) + "x"));
  assert.doesNotThrow(() => render(">".repeat(5000) + " x"));
});

/* ---------------- other blocks ---------------- */

test("tables", () => {
  assert.equal(
    render("| Name | Value | Note |\n|:-----|------:|:----:|\n| a | 1 | **x** |\n| b \\| c | 2 |\n| d | 3 | e | extra |\nafter"),
    '<div class="tablewrap"><table><thead><tr><th>Name</th><th class="al-r">Value</th><th class="al-c">Note</th></tr></thead>' +
    '<tbody><tr><td>a</td><td class="al-r">1</td><td class="al-c"><strong>x</strong></td></tr>' +
    '<tr><td>b | c</td><td class="al-r">2</td><td class="al-c"></td></tr>' +
    '<tr><td>d</td><td class="al-r">3</td><td class="al-c">e</td></tr></tbody></table></div>\n<p>after</p>');
  assert.equal(render("a | b\n--- | ---\n1 | 2"),
    '<div class="tablewrap"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>');
  // no delimiter row, or a delimiter row of the wrong width: not a table
  assert.equal(render("a | b\nplain text"), "<p>a | b<br>plain text</p>");
  assert.equal(render("| a | b | c |\n|---|---|"), "<p>| a | b | c |<br>|---|---|</p>");
});

test("block quotes", () => {
  assert.equal(render("> quoted **text**\n> - item\n>\n> second para\n\nafter"),
    "<blockquote><p>quoted <strong>text</strong></p>\n<ul><li>item</li></ul>\n<p>second para</p></blockquote>\n<p>after</p>");
  assert.equal(render("> a\n>> b"), "<blockquote><p>a</p>\n<blockquote><p>b</p></blockquote></blockquote>");
});

test("rules and headings", () => {
  assert.equal(render("above\n\n---\n\nbelow\n***\n- - -"), "<p>above</p>\n<hr>\n<p>below</p>\n<hr>\n<hr>");
  assert.equal(render("# H1\n## H2 ##\n###### H6\n####### seven\n#nospace"),
    "<h1>H1</h1>\n<h2>H2</h2>\n<h6>H6</h6>\n<p>####### seven<br>#nospace</p>");
  assert.equal(render("## Using `x` **now**"), "<h2>Using <code>x</code> <strong>now</strong></h2>");
});

test("fenced code", () => {
  assert.equal(render("```js\nconst a = 1 < 2 && \"q\";\n```"), code("js", "const a = 1 &lt; 2 &amp;&amp; &quot;q&quot;;"));
  assert.equal(render("```\n**not bold**\n# not a heading\n- not a list\n```"), code("code", "**not bold**\n# not a heading\n- not a list"));
  // still streaming: no closing fence yet
  assert.equal(render("text\n```python\nprint('hi')\nx = 1"), "<p>text</p>\n" + code("python", "print('hi')\nx = 1"));
  // a fence closes only with the same character, at least as long
  assert.equal(render("~~~md\n```js\ncode\n```\n~~~"), code("md", "```js\ncode\n```"));
  assert.equal(render("````\n```\ninner\n```\n````"), code("code", "```\ninner\n```"));
  // tabs inside code are content
  assert.equal(render("```make\nall:\n\tgcc x.c\n```"), code("make", "all:\n\tgcc x.c"));
  assert.equal(render("```<script>\nx\n```"), code("&lt;script&gt;", "x"));
});

test("paragraphs, line breaks and line endings", () => {
  assert.equal(render("line1\nline2\n\npara2"), "<p>line1<br>line2</p>\n<p>para2</p>");
  assert.equal(render("line1\r\nline2\r\n\r\n- a\r\n- b"), "<p>line1<br>line2</p>\n<ul><li>a</li><li>b</li></ul>");
  assert.equal(render(""), "");
  assert.equal(render("\n\n\n"), "");
  assert.equal(renderMarkdown(null), "");
  assert.equal(renderMarkdown(undefined), "");
  assert.equal(renderMarkdown(42), "<p>42</p>");
});

/* ---------------- safety ---------------- */

test("HTML in the source is always shown as text", () => {
  assert.equal(render("<img src=x onerror=alert(1)> <script>alert(1)</script> & \"q\" 'a'"),
    "<p>&lt;img src=x onerror=alert(1)&gt; &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot; 'a'</p>");
  for (const wrapper of ["# X", "- X", "1. X", "> X", "| X |\n|---|\n| X |", "**X**", "*X*", "`X`", "[X](https://e.com)", "```\nX\n```", "```X\n```"]) {
    const html = render(wrapper.replace(/X/g, "<b onclick=alert(1)>hi</b>"));
    assert.ok(!/<b[ >]/.test(html), wrapper + " -> " + html);
    // an info string shows only its first word as the language label
    const shown = wrapper === "```X\n```" ? "&lt;b" : "&lt;b onclick=alert(1)&gt;";
    assert.ok(html.includes(shown), wrapper + " -> " + html);
  }
});

test("NUL characters cannot forge the renderer's placeholders", () => {
  assert.equal(render("\u0000C<img src=x onerror=alert(1)>"), "<p>C&lt;img src=x onerror=alert(1)&gt;</p>");
  assert.equal(render("\u0000C99\u0000"), "<p>C99</p>");
  assert.equal(render("\u00000\u0000 and `code` and \u00001\u0000"), "<p>0 and <code>code</code> and 1</p>");
  assert.equal(render("[a\u00000\u0000b](https://e.com/\u00000\u0000) `x`"), "<p>" + link("https://e.com/0", "a0b") + " <code>x</code></p>");
});

// Everything a browser would treat as markup in the output must be a tag this
// renderer emits, with exactly the attributes it emits.
const GENERATED_TAG = new RegExp("^(?:" + [
  "</?(?:p|strong|em|code|pre|ul|ol|li|blockquote|table|thead|tbody|tr|th|td|h[1-6]|div|span|button|a)>",
  "<br>",
  "<hr>",
  '<ol start="[0-9]{1,9}">',
  '<t[hd] class="al-[cr]">',
  '<div class="(?:codeblock|codebar|tablewrap)">',
  '<button class="copybtn" type="button">',
  '<a href="https?://[^"<>\\s]*" target="_blank" rel="noopener noreferrer">',
].join("|") + ")$");

function assertOnlyGeneratedMarkup(html, source) {
  const where = " for source " + JSON.stringify(source);
  assert.ok(!html.includes("\u0000"), "NUL in output" + where);
  const text = html.replace(/<[^<>]*>/g, (tag) => {
    assert.match(tag, GENERATED_TAG, "unexpected tag " + tag + where);
    return "";
  });
  assert.ok(!/[<>"]/.test(text), "raw <, > or \" outside generated tags" + where);
}

test("fuzz: no input throws, and the output contains only generated markup", () => {
  const pieces = [
    "*", "**", "***", "`", "``", "```", "~~~", "\n", "\n\n", " ", "  ", "    ", "\t", "\r\n",
    "- ", "* ", "+ ", "1. ", "2) ", "10. ", "> ", ">> ", "# ", "### ", "|", "| a | b |", "|---|---|", ":--:", "---", "***",
    "[", "]", "(", ")", "![", "](", "](https://e.com/x)", "http://x.y/z", "https://a.b/(c)", "javascript:alert(1)",
    "<", ">", "&", "\"", "'", "\\", "\\|", "\u0000", "\u0000C1\u0000", "\u00000\u0000",
    "<script>alert(1)</script>", "</p>", "</code></pre>", "<img src=x onerror=alert(1)>", "\" onmouseover=\"alert(1)",
    "&lt;", "&quot;", "a", "b", "word", "1", "_", "é", "日本", "\u{1F600}",
  ];
  // mulberry32: small seeded PRNG, so a failure can be reproduced
  let state = 0x2f6e2b1;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let n = 0; n < 4000; n++) {
    const length = 1 + Math.floor(random() * 60);
    let source = "";
    for (let k = 0; k < length; k++) source += pieces[Math.floor(random() * pieces.length)];
    let html;
    assert.doesNotThrow(() => { html = render(source); }, "render threw for " + JSON.stringify(source));
    assertOnlyGeneratedMarkup(html, source);
    assert.equal(renderMarkdown(source), html);
  }
});

test("the markup check itself rejects injected markup", () => {
  assert.throws(() => assertOnlyGeneratedMarkup("<p><img src=x onerror=alert(1)></p>", ""));
  assert.throws(() => assertOnlyGeneratedMarkup('<p><a href="javascript:alert(1)" target="_blank" rel="noopener noreferrer">x</a></p>', ""));
  assert.throws(() => assertOnlyGeneratedMarkup('<p onclick="x">a</p>', ""));
  assert.throws(() => assertOnlyGeneratedMarkup("<p>a < b</p>", ""));
});

test("pathological input does not stall rendering", () => {
  const n = 5000;
  const inputs = [
    "*a ".repeat(n), "**a ".repeat(n), "***a ".repeat(n), "`a ".repeat(n), "[a](".repeat(n),
    "[a](http://x" + "(".repeat(n) + ")".repeat(n) + ")",
    "|a".repeat(n) + "|\n" + "|-".repeat(n) + "|\n" + "|b".repeat(n) + "|",
    "> x\n".repeat(n), "- item\n".repeat(n), "1. item\n\n".repeat(n), "```\ncode\n```\n".repeat(n),
    "- a\n" + "\n  x\n".repeat(n), "word ".repeat(40000),
  ];
  for (const source of inputs) {
    const started = process.hrtime.bigint();
    render(source);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, source.slice(0, 20) + "... took " + ms.toFixed(0) + " ms");
  }
});

/* ---------------- audit fixes ---------------- */

const timed = (fn) => {
  const started = process.hrtime.bigint();
  const out = fn();
  return [out, Number(process.hrtime.bigint() - started) / 1e6];
};

test("a backslash before punctuation escapes it, as in CommonMark", () => {
  assert.equal(render("The plan costs \\$5 per month or \\$50 per year."), "<p>The plan costs $5 per month or $50 per year.</p>");
  assert.equal(render("snake\\_case\\_name"), "<p>snake_case_name</p>");
  assert.equal(render("\\*not italic\\*"), "<p>*not italic*</p>");
  assert.equal(render("back\\\\slash"), "<p>back\\slash</p>");
  assert.equal(render("\\# not heading"), "<p># not heading</p>");
  assert.equal(render("a \\| b"), "<p>a | b</p>");
  // a backslash before a letter is just a backslash
  assert.equal(render("C:\\Users\\x\\n"), "<p>C:\\Users\\x\\n</p>");
  // the escaped character is still HTML-escaped
  assert.equal(render("\\<b\\>x\\&y \\\"q\\\""), "<p>&lt;b&gt;x&amp;y &quot;q&quot;</p>");
  // code is left alone
  assert.equal(render("`a\\_b`"), "<p><code>a\\_b</code></p>");
  assert.equal(render("```\na\\_b\n```"), code("code", "a\\_b"));
  // link text, and a formula next to an escaped dollar
  assert.equal(render("[a\\_b](https://e.com/x)"), "<p>" + link("https://e.com/x", "a_b") + "</p>");
  assert.match(render("\\$5 then $x^2$"), /^<p>\$5 then <math display="inline">/);
  // a formula that does not parse stays exactly as typed, backslashes included
  assert.equal(render("\\(\\unknown\\) and $\\unknown$"), "<p>\\(\\unknown\\) and $\\unknown$</p>");
  assert.equal(render("| x\\_y | b |\n|---|---|\n| 1\\*2 | 3 |"),
    '<div class="tablewrap"><table><thead><tr><th>x_y</th><th>b</th></tr></thead><tbody><tr><td>1*2</td><td>3</td></tr></tbody></table></div>');
});

test("a Windows path in prose keeps its backslashes, and the escapes around it still work", () => {
  const paths = ["C:\\Users\\me\\file.txt", "C:\\Users\\x\\.ssh\\id_rsa", "C:\\$Recycle.Bin", "C:\\Users\\x\\_internal", "c:\\\\Users\\\\x",
    "\\\\server\\share\\dir", "\\\\srv\\a\\_b\\.c", "%APPDATA%\\x\\.y", "%USERPROFILE%\\_z", "~\\docs\\_notes", "~\\.claude"];
  for (const p of paths) {
    assert.equal(render(p), "<p>" + p + "</p>", p);
    assert.equal(render("Open " + p + " now."), "<p>Open " + p + " now.</p>", p);
    assert.equal(render("(" + p + ")"), "<p>(" + p + ")</p>", p);
    assert.equal(render("**" + p + "**"), "<p><strong>" + p + "</strong></p>", p);
    assert.equal(render("- " + p + "\n- b"), "<ul><li>" + p + "</li><li>b</li></ul>", p);
    assert.equal(render("1. " + p), "<ol><li>" + p + "</li></ol>", p);
    assert.equal(render("# " + p), "<h1>" + p + "</h1>", p);
    assert.equal(render("> " + p), "<blockquote><p>" + p + "</p></blockquote>", p);
    assert.equal(render("| a |\n|---|\n| " + p + " |"),
      '<div class="tablewrap"><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>' + p + "</td></tr></tbody></table></div>", p);
    assert.equal(render("[" + p + "](https://e.com/x)"), "<p>" + link("https://e.com/x", p) + "</p>", p);
  }
  // a trailing backslash, a path next to a code span, and a path with an escape after it on the line
  assert.equal(render("(see C:\\Users\\me\\)."), "<p>(see C:\\Users\\me\\).</p>");
  assert.equal(render("C:\\a\\_b`x`"), "<p>C:\\a\\_b<code>x</code></p>");
  assert.equal(render("Copy C:\\Users\\me\\_x to \\$5 now"), "<p>Copy C:\\Users\\me\\_x to $5 now</p>");
  // a space in the path goes on when the next word has a backslash after its first character
  const spaced = ["C:\\Program Files\\App\\.config", "C:\\Program Files\\Python312\\_internal\\x.dll", "\\\\srv\\My Share\\_x\\.y", "%ProgramData%\\My App\\_log\\"];
  for (const p of spaced) {
    assert.equal(render(p), "<p>" + p + "</p>", p);
    assert.equal(render("(" + p + ")"), "<p>(" + p + ")</p>", p);
    assert.equal(render("see " + p + " now, \\$5"), "<p>see " + p + " now, $5</p>", p);
    assert.equal(render("**" + p + "**"), "<p><strong>" + p + "</strong></p>", p);
    assert.equal(render("- " + p + "\n- b"), "<ul><li>" + p + "</li><li>b</li></ul>", p);
    assert.equal(render("| a |\n|---|\n| " + p + " |"),
      '<div class="tablewrap"><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>' + p + "</td></tr></tbody></table></div>", p);
  }
  assert.equal(render("(C:\\Program Files\\App\\)"), "<p>(C:\\Program Files\\App\\)</p>");
  // ... and only then: what comes after a path and a space is read as CommonMark reads it
  assert.equal(render("C:\\a\\b \\$5 and C:\\c\\d \\_x"), "<p>C:\\a\\b $5 and C:\\c\\d _x</p>");
  assert.equal(render("C:\\Users\\me and snake\\_case"), "<p>C:\\Users\\me and snake_case</p>");
  // (the known limit: a word with no backslash in it ends the path, so a name with a space between two
  // folders, as in "Program Files (x86)", is not followed)
  assert.equal(render("C:\\Program Files (x86)\\App\\_x"), "<p>C:\\Program Files (x86)\\App_x</p>");
  // a long run of words with backslashes is one path, in no more time than anything else
  const [, msLong] = timed(() => render("C:\\a" + " b\\c".repeat(20000) + " \\$5" + " C:\\a".repeat(5000)));
  assert.ok(msLong < 500, "took " + msLong.toFixed(0) + " ms");
  // in backticks nothing is read as an escape either
  assert.equal(render("`C:\\Users\\x\\.ssh` and `%APPDATA%\\_x`"), "<p><code>C:\\Users\\x\\.ssh</code> and <code>%APPDATA%\\_x</code></p>");
  // what is not a path is still read as CommonMark reads it
  assert.equal(render("costs \\$5 and snake\\_case"), "<p>costs $5 and snake_case</p>");
  assert.equal(render("about ~\\$5"), "<p>about ~$5</p>");
  assert.equal(render("see foo:\\_bar"), "<p>see foo:_bar</p>");
  assert.equal(render("a\\\\b\\\\c"), "<p>a\\b\\c</p>");
  // (a regex in prose is not guessed at: in backticks it is kept as it is, outside them \. is a dot)
  assert.equal(render("regex \\d+\\.\\d+"), "<p>regex \\d+.\\d+</p>");
  assert.equal(render("regex `\\d+\\.\\d+`"), "<p>regex <code>\\d+\\.\\d+</code></p>");
  // long runs of the characters a path starts with take no longer than anything else
  const [, ms] = timed(() => render(("%ab".repeat(5000) + "\\\\" + "a".repeat(5000) + " C:".repeat(2000) + " \\\\a".repeat(2000) + " ~").repeat(5)));
  assert.ok(ms < 500, "took " + ms.toFixed(0) + " ms");
});

test("a code span inside a formula keeps its text and no placeholder leaks", () => {
  assert.equal(render("Inline `code` in $x `y` z$ formula"), "<p>Inline <code>code</code> in $x <code>y</code> z$ formula</p>");
  assert.equal(render("$x `y` z$"), "<p>$x <code>y</code> z$</p>");
  assert.equal(render("\\(`a`\\)"), "<p>\\(<code>a</code>\\)</p>");
  assert.equal(render("$$`a`$$ and `b`"), "<p>$$<code>a</code>$$ and <code>b</code></p>");

  const pieces = ["$", "$$", "\\(", "\\)", "\\[", "\\]", "`", "``", "```", "x", "^2", "\\frac{a}{b}", " ", "\n", "\\$", "\\text{a}", "$5", "*",
    "_", "\\", "[a](http://e.com)", "[", "](http://e.com)", "|", "\\\\", "\\_", "# ", "\\foo", "C:\\", "~\\", "%A%\\", "\\\\s\\"];
  let state = 0x1badf00d;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let n = 0; n < 20000; n++) {
    const length = 1 + Math.floor(random() * 14);
    let source = "";
    for (let k = 0; k < length; k++) source += pieces[Math.floor(random() * pieces.length)];
    let html;
    assert.doesNotThrow(() => { html = render(source); }, JSON.stringify(source));
    assert.ok(!html.includes("\u0000"), "NUL in output for " + JSON.stringify(source));
  }
});

test("a very wide table, or one of many short rows, is not expanded into millions of cells", () => {
  const wide = 3000;
  const bomb = "|" + "a|".repeat(wide) + "\n|" + "-|".repeat(wide) + "\n" + "|\n".repeat(3000);
  const [html, ms] = timed(() => render(bomb));
  assert.ok(!html.includes("<table"), "a header that wide is not a table");
  assert.ok(html.length < 100000, "got " + html.length + " characters");
  assert.ok(ms < 500, "took " + ms.toFixed(0) + " ms");

  const narrow = "|a|b|c|d|e|f|g|h|i|j|\n|-|-|-|-|-|-|-|-|-|-|\n" + "|\n".repeat(20000);
  const [t, ms2] = timed(() => render(narrow));
  assert.match(t, /<table>/);
  const cells = (t.match(/<t[hd][ >]/g) || []).length;
  assert.ok(cells >= 10 && cells <= 20000, cells + " cells");
  assert.ok(t.length < 2000000 && ms2 < 1000, t.length + " characters, " + ms2.toFixed(0) + " ms");

  // the limit is for the whole message, not for each table
  const many = ("|a|b|c|d|e|f|g|h|i|j|\n|-|-|-|-|-|-|-|-|-|-|\n" + "|\n".repeat(300) + "\n").repeat(40);
  assert.ok(((render(many).match(/<t[hd][ >]/g) || []).length) <= 20000);

  // a table that fits is untouched
  const fits = "|a|b|\n|-|-|\n" + "|1|2|\n".repeat(50);
  assert.equal((render(fits).match(/<td>/g) || []).length, 100);
});

test("a long run of white space inside a heading is rendered in linear time", () => {
  for (const ws of [" ", "\t"]) {
    const run = ws.repeat(80000);
    const [html, ms] = timed(() => render("# a" + run + "b"));
    assert.equal(html, "<h1>a" + run + "b</h1>");
    assert.ok(ms < 300, "took " + ms.toFixed(0) + " ms");
    const [html2, ms2] = timed(() => render("## a" + run + "b #"));
    assert.equal(html2, "<h2>a" + run + "b</h2>");
    assert.ok(ms2 < 300, "took " + ms2.toFixed(0) + " ms");
  }
  // what counts as a heading is unchanged
  assert.equal(render("# Title #"), "<h1>Title</h1>");
  assert.equal(render("##   Title   ##   "), "<h2>Title</h2>");
  assert.equal(render("# a #b"), "<h1>a #b</h1>");
  assert.equal(render("# C#"), "<h1>C#</h1>");
  assert.equal(render("# foo ## bar ##"), "<h1>foo ## bar</h1>");
  assert.equal(render("   # indented"), "<h1>indented</h1>");
  assert.equal(render("# "), "<h1></h1>");
  assert.equal(render("#"), "<p>#</p>");
});

test("only the first word of the fence info string is the language", () => {
  assert.equal(render("```python title=\"main.py\"\nx = 1\n```"), code("python", "x = 1"));
  assert.equal(render("```js {1,3}\nx\n```"), code("js", "x"));
  assert.equal(render("```html title=a.html\n<b>\n```"), code("html", "&lt;b&gt;"));
  assert.equal(render("~~~ r  \nx\n~~~"), code("r", "x"));
  assert.match(render("```mermaid title=x\ngraph TD\n A --> B\n```"), /<div class="codeblock diagram">/);
});

test("two display formulas on one line are two formulas, not one garbled one", () => {
  for (const src of ["$$a$$ and $$b$$", "$$a = 1$$, $$b = 2$$", "$$a$$ $$b$$", "\\[a\\] and \\[b\\]"]) {
    const html = render(src);
    assert.ok(!html.includes("<mi>$</mi>"), html);
    assert.equal((html.match(/<math /g) || []).length, 2, html);
  }
  assert.equal(render("$$a$$"), '<div class="math-block"><math display="block"><mi>a</mi></math></div>');
  assert.match(render("$$ a $$   "), /^<div class="math-block">/);
  assert.match(render("$$\na\n$$"), /^<div class="math-block">/);
});

test("a display formula that spans lines and is not understood stays exactly as typed", () => {
  // the backslashes of \\ and \{ and the opener's own are not read as escapes
  assert.equal(render("$$\n\\unknown{x} \\\\ y\n$$"), "<p>$$<br>\\unknown{x} \\\\ y<br>$$</p>");
  assert.equal(render("\\[\n\\foo \\{x\\}\n\\]"), "<p>\\[<br>\\foo \\{x\\}<br>\\]</p>");
  // nor is the markup in it
  assert.equal(render("$$\n\\unknown *a* _b_\n$$"), "<p>$$<br>\\unknown *a* _b_<br>$$</p>");
  // the text around it is its own paragraph, and html in it is escaped
  assert.equal(render("Before\n$$\n\\foo <b> &\n$$\nAfter"),
    "<p>Before</p>\n<p>$$<br>\\foo &lt;b&gt; &amp;<br>$$</p>\n<p>After</p>");
  // in a compact list item there is no paragraph
  assert.equal(render("- $$\n  \\foo \\{x\\}\n  $$"), "<ul><li>$$<br>\\foo \\{x\\}<br>$$</li></ul>");
  // on one line it stays as typed too, and one that is understood is still drawn
  assert.equal(render("$$\\unknown{x} \\\\ y$$"), "<p>$$\\unknown{x} \\\\ y$$</p>");
  assert.equal(render("\\[\\foo \\{x\\}\\]"), "<p>\\[\\foo \\{x\\}\\]</p>");
  assert.match(render("$$\n\\frac{a}{b}\n$$"), /^<div class="math-block">/);
});

test("a display formula that is not understood stays as typed inside a compact list item too", () => {
  // text before it keeps the line break between them
  assert.equal(render("1. First step:\n   $$\n   \\boxed{x} \\\\ y\n   $$\n2. Second"),
    "<ol><li>First step:<br>$$<br>\\boxed{x} \\\\ y<br>$$</li><li>Second</li></ol>");
  assert.equal(render("- a\n  \\[\n  \\foo \\{x\\}\n  \\]"), "<ul><li>a<br>\\[<br>\\foo \\{x\\}<br>\\]</li></ul>");
  // two of them in a row are two lines apart, not run together
  assert.equal(render("- $$\n  \\foo\n  $$\n  $$\n  \\bar\n  $$"), "<ul><li>$$<br>\\foo<br>$$<br>$$<br>\\bar<br>$$</li></ul>");
  // after a block there is no break to keep; at the start of the item there is none either
  assert.equal(render("- a\n  ```\n  x\n  ```\n  $$\n  \\foo\n  $$"), "<ul><li>a" + code("code", "x") + "$$<br>\\foo<br>$$</li></ul>");
  assert.equal(render("- $$\n  \\foo \\{x\\}\n  $$"), "<ul><li>$$<br>\\foo \\{x\\}<br>$$</li></ul>");
  // in a loose item it is a paragraph of its own
  assert.equal(render("- a\n\n  $$\n  \\foo\n  $$"), "<ul><li><p>a</p><p>$$<br>\\foo<br>$$</p></li></ul>");
  // the text after it keeps its line break too, and is still read as markdown
  assert.equal(render("- a\n  $$\n  \\boxed{x}\n  $$\n  after text\n- b"), "<ul><li>a<br>$$<br>\\boxed{x}<br>$$<br>after text</li><li>b</li></ul>");
  assert.equal(render("- $$\n  \\f\n  $$\n  *x* \\$5\n  more"), "<ul><li>$$<br>\\f<br>$$<br><em>x</em> $5<br>more</li></ul>");
  assert.equal(render("1. a\n   \\[\n   \\foo\n   \\]\n   b\n   $$\n   \\bar\n   $$\n   c"),
    "<ol><li>a<br>\\[<br>\\foo<br>\\]<br>b<br>$$<br>\\bar<br>$$<br>c</li></ol>");
  // but no break after a block of another kind, or before a list: they are blocks of their own
  assert.equal(render("- a\n  $$\n  \\foo\n  $$\n  - n"), "<ul><li>a<br>$$<br>\\foo<br>$$<ul><li>n</li></ul></li></ul>");
  assert.equal(render("- a\n  ```\n  x\n  ```\n  after"), "<ul><li>a" + code("code", "x") + "after</li></ul>");
  assert.equal(render("- a\n  # h\n  after"), "<ul><li>a<h1>h</h1>after</li></ul>");
});

test("a display formula that is not understood keeps its backslashes when it is never closed, or closed with text after it", () => {
  // a reply that is still streaming, or was cut off: the lines of the paragraph
  assert.equal(render("Here:\n$$\n\\begin{foo} x \\\\ y"), "<p>Here:</p>\n<p>$$<br>\\begin{foo} x \\\\ y</p>");
  assert.equal(render("\\[\n\\foo \\{x\\}"), "<p>\\[<br>\\foo \\{x\\}</p>");
  assert.equal(render("$$\n\\foo <b> &"), "<p>$$<br>\\foo &lt;b&gt; &amp;</p>");
  assert.equal(render("- a\n  $$\n  \\foo \\\\ b"), "<ul><li>a<br>$$<br>\\foo \\\\ b</li></ul>");
  // ... and only that paragraph: what follows a blank line is markdown again
  assert.equal(render("$$\n\\foo \\\\ y\n\nAfter *this* \\$5"), "<p>$$<br>\\foo \\\\ y</p>\n<p>After <em>this</em> $5</p>");
  // a closing line with text after it is typed too, the text included
  assert.equal(render("$$\n\\foo \\\\ bar\n$$ trailing"), "<p>$$<br>\\foo \\\\ bar<br>$$ trailing</p>");
  assert.equal(render("\\[\n\\foo \\{x\\}\n\\] and *more*"), "<p>\\[<br>\\foo \\{x\\}<br>\\] and *more*</p>");
  assert.equal(render("$$\n\\foo \\\\ bar\n$$ trailing\nnext *line* \\$5"), "<p>$$<br>\\foo \\\\ bar<br>$$ trailing</p>\n<p>next <em>line</em> $5</p>");
  assert.equal(render("$$ a \\\\\n\\foo\n$$ trailing"), "<p>$$ a \\\\<br>\\foo<br>$$ trailing</p>");
  // a closer after a blank line is not this formula's
  assert.equal(render("$$\n\\foo \\\\ y\n\nthen 5$$ and *x*"), "<p>$$<br>\\foo \\\\ y</p>\n<p>then 5$$ and <em>x</em></p>");
  // a line that only starts with the characters, and has text after them, is not taken for a formula
  assert.equal(render("\\[draft] first\n*second*"), "<p>[draft] first<br><em>second</em></p>");
  assert.equal(render("$$ is money\n*x* \\_y"), "<p>$$ is money<br><em>x</em> _y</p>");
  // a code block under a stray opener is still a code block: a fence ends the run of typed lines
  assert.equal(render("$$\n```js\nx\n```"), "<p>$$</p>\n" + code("js", "x"));
  assert.equal(render("\\[\n\\foo \\{x\\}\n~~~\ny\n~~~\nafter *x*"), "<p>\\[<br>\\foo \\{x\\}</p>\n" + code("code", "y") + "\n<p>after <em>x</em></p>");
  assert.equal(render("- a\n  $$\n  ```\n  x\n  ```"), "<ul><li>a<br>$$" + code("code", "x") + "</li></ul>");
  // (a line of backticks that is no fence, since its info string has one, is text like the rest)
  assert.equal(render("$$\n\\foo \\\\\n``` a`b\n\\bar \\{"), "<p>$$<br>\\foo \\\\<br>``` a`b<br>\\bar \\{</p>");
  // many openers, or long paragraphs with none closed, are no slower than anything else
  for (const src of ["$$ a\n".repeat(50000), "\\[\n\\foo\n".repeat(30000), "$$\n\\foo\n\n".repeat(20000), "$$\n".repeat(50000)]) {
    const [, ms] = timed(() => render(src));
    assert.ok(ms < 1500, JSON.stringify(src.slice(0, 12)) + " took " + ms.toFixed(0) + " ms");
  }
});

test("an escaped backtick is a plain backtick, also when two of them pair up", () => {
  assert.equal(render("\\`a\\`"), "<p>`a`</p>");
  assert.equal(render("Wrap code in \\`code\\`"), "<p>Wrap code in `code`</p>");
  assert.equal(render("a \\` b"), "<p>a ` b</p>");
  // an escaped backslash does not escape the backtick after it; three backslashes do
  assert.equal(render("a\\\\`b`"), "<p>a\\<code>b</code></p>");
  assert.equal(render("a\\\\\\`b`"), "<p>a\\`b`</p>");
  // a real code span is untouched, a backslash at its end included
  assert.equal(render("`a\\`"), "<p><code>a\\</code></p>");
  assert.equal(render("x `a` y `b`"), "<p>x <code>a</code> y <code>b</code></p>");
  // a long run of backslashes is no slower
  const [html, ms] = timed(() => render("\\".repeat(100000) + "`a`"));
  assert.equal(html, "<p>" + "\\".repeat(50000) + "<code>a</code></p>");
  assert.ok(ms < 500, "took " + ms.toFixed(0) + " ms");
  const [, ms2] = timed(() => render("\\`".repeat(50000)));
  assert.ok(ms2 < 500, "took " + ms2.toFixed(0) + " ms");
});

/* ---------------- shell globs on a Mac ---------------- */

// markdown.js asks the page's platform.js (globalThis.Platform here), when it renders, whether this is a Mac.
function withPlatform(platform, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "Platform");
  const before = globalThis.Platform;
  globalThis.Platform = platform;
  try { return fn(); } finally { if (had) globalThis.Platform = before; else delete globalThis.Platform; }
}

test("a Mac does not read ~/Documents/*.pdf and /tmp/*.txt as italics; every other platform renders it as it always did", () => {
  const line = "Run ls ~/Documents/*.pdf and then /tmp/*.txt";
  const plain = "<p>Run ls ~/Documents/*.pdf and then /tmp/*.txt</p>";
  const oldWay = "<p>Run ls ~/Documents/<em>.pdf and then /tmp/</em>.txt</p>";
  assert.equal(withPlatform({ isMac: true, name: "darwin" }, () => render(line)), plain);
  assert.equal(render(line), oldWay, "no platform.js (a test page, the phone's page): as before");
  assert.equal(withPlatform({ isMac: false, name: "win32" }, () => render(line)), oldWay);
  assert.equal(withPlatform({ isMac: false, name: "linux" }, () => render(line)), oldWay);
});

test("on a Mac the other emphasis is the same: words, bold, *a b* after a space, and a*b*c", () => {
  const cases = [
    ["**bold** *italic* ***both***", "<p><strong>bold</strong> <em>italic</em> <strong><em>both</em></strong></p>"],
    ["2 * 3 * 4 and a*b*c and f(*args, **kwargs)", "<p>2 * 3 * 4 and a*b*c and f(*args, **kwargs)</p>"],
    ["see (*this*) and \"*that*\"", "<p>see (<em>this</em>) and &quot;<em>that</em>&quot;</p>"],
    ["and *a/b* is a path inside italics", "<p>and <em>a/b</em> is a path inside italics</p>"],
  ];
  for (const [src, html] of cases) {
    assert.equal(withPlatform({ isMac: true, name: "darwin" }, () => render(src)), html, src);
    assert.equal(render(src), html, src + " (no platform)");
  }
});
