"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { highlight } = require("../highlight.js");

const span = (cls, text) => '<span class="' + cls + '">' + String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</span>";

// every name the fence of a SQL block is known by
const SQL_NAMES = ["sql", "sqlite", "postgres", "postgresql", "pgsql", "plpgsql", "mysql", "mariadb", "tsql", "plsql"];

/* ---------------- R ---------------- */

test("R keywords and constants are colored", () => {
  const html = highlight("if (x) TRUE else NULL", "r");
  assert.ok(html.includes(span("tk-kw", "if")));
  assert.ok(html.includes(span("tk-kw", "TRUE")));
  assert.ok(html.includes(span("tk-kw", "else")));
  assert.ok(html.includes(span("tk-kw", "NULL")));
});

test("R NA_ constants are not split", () => {
  const html = highlight("is.na(NA_integer_) || is.nan(NA)", "r");
  assert.ok(html.includes(span("tk-kw", "NA_integer_")));
  assert.ok(html.includes(span("tk-fn", "is.na")));
  assert.ok(html.includes(span("tk-kw", "NA")));
});

test("R comments and strings", () => {
  const html = highlight("# set it up\nx <- 'a b' # trailing", "r");
  assert.ok(html.includes(span("tk-com", "# set it up")));
  assert.ok(html.includes(span("tk-str", "'a b'")));
  assert.ok(html.includes(span("tk-com", "# trailing")));
});

test("R dotted function calls", () => {
  const html = highlight("df <- read.csv('data file.csv', sep = ',')", "r");
  assert.ok(html.includes(span("tk-fn", "read.csv")));
});

test("R numbers with L suffix and hex", () => {
  const html = highlight("n <- 42L; h <- 0xFF; r <- 1.5e-3", "r");
  assert.ok(html.includes(span("tk-num", "42L")));
  assert.ok(html.includes(span("tk-num", "0xFF")));
  assert.ok(html.includes(span("tk-num", "1.5e-3")));
});

test("R alias is case-insensitive", () => {
  const html = highlight("for (i in 1:10) print(i)", "RScript");
  assert.ok(html.includes(span("tk-kw", "for")));
  assert.ok(html.includes(span("tk-kw", "in")));
  assert.ok(html.includes(span("tk-fn", "print")));
});

/* ---------------- make ---------------- */

test("make targets and .PHONY", () => {
  const html = highlight("all: main.o util.o\n.PHONY: all clean", "make");
  assert.ok(html.includes(span("tk-at", "all")));
  assert.ok(html.includes(span("tk-at", ".PHONY")));
});

test("make assignments", () => {
  const html = highlight("CC = gcc\nCFLAGS := -O2\nEXTRA += -g\nOPT ?= 1", "make");
  assert.ok(html.includes(span("tk-var", "CC")));
  assert.ok(html.includes(span("tk-var", "CFLAGS")));
  assert.ok(html.includes(span("tk-var", "EXTRA")));
  assert.ok(html.includes(span("tk-var", "OPT")));
});

test("make variable references and automatic vars", () => {
  const html = highlight("\t$(CC) -o $@ $< $(filter %.o,$^)", "make");
  assert.ok(html.includes(span("tk-var", "$(CC)")));
  assert.ok(html.includes(span("tk-var", "$@")));
  assert.ok(html.includes(span("tk-var", "$<")));
  assert.ok(html.includes(span("tk-var", "$(filter %.o,$^)")));
});

test("make directives", () => {
  const html = highlight("ifeq ($(OS),Windows_NT)\ninclude config.mk\nendif", "make");
  assert.ok(html.includes(span("tk-kw", "ifeq")));
  assert.ok(html.includes(span("tk-kw", "include")));
  assert.ok(html.includes(span("tk-kw", "endif")));
});

test("make assignment with := is not a target", () => {
  const html = highlight("foo := bar", "make");
  assert.ok(html.includes(span("tk-var", "foo")));
  assert.ok(!html.includes(span("tk-at", "foo")));
});

/* ---------------- shared ---------------- */

test("output is HTML-escaped", () => {
  const html = highlight("a < b && c > d", "r");
  assert.ok(!html.includes("a < b"));
  assert.ok(html.includes("&lt;"));
  assert.ok(html.includes("&gt;"));
});

test("unterminated strings do not throw", () => {
  const html = highlight("x <- 'abc", "r");
  assert.equal(typeof html, "string");
  assert.ok(html.includes("abc"));
});

test("unknown language falls back to generic", () => {
  const html = highlight("if x then y", "brainfuck");
  assert.ok(html.includes(span("tk-kw", "if")));
});
/* ---------------- audit fixes ---------------- */

const timed = (fn) => {
  const started = process.hrtime.bigint();
  const out = fn();
  return [out, Number(process.hrtime.bigint() - started) / 1e6];
};

test("a long unbroken word is highlighted in linear time", () => {
  const dna = "ACGT".repeat(15000); // 60,000 characters on one line
  for (const lang of ["fasta", "text", "", "c", "html", "go"]) {
    const [html, ms] = timed(() => highlight(dna, lang));
    assert.equal(html, dna, lang);
    assert.ok(ms < 300, "'" + lang + "' took " + ms.toFixed(0) + " ms");
  }
  // the same holds for a word with digits and for a sequence of attributes without a value
  const [html, ms] = timed(() => highlight("<a " + "x1_".repeat(20000) + ">", "html"));
  assert.ok(html.includes("x1_x1_"), "the word is kept");
  assert.ok(ms < 300, "html took " + ms.toFixed(0) + " ms");
});

test("a block with a very long line, or a huge block, is shown as plain escaped text", () => {
  // 30,000 characters on one line: a minified blob, not code to read
  assert.equal(highlight("if (a < b) ".repeat(3000), "js"), "if (a &lt; b) ".repeat(3000));
  const huge = "if (a < b) {}\n".repeat(20000);
  const [html, ms] = timed(() => highlight(huge, "js"));
  assert.equal(html, "if (a &lt; b) {}\n".repeat(20000));
  assert.ok(ms < 500, "took " + ms.toFixed(0) + " ms");
  // ordinary code still gets its colors
  assert.ok(highlight("if (a < b) {}", "js").includes(span("tk-kw", "if")));
  assert.ok(highlight(("x = 1;\n").repeat(1000), "js").includes(span("tk-num", "1")));
});

test("generic: digits inside names are not numbers", () => {
  assert.equal(highlight("uint32_t x2 = buf1[0];", "c"), "uint32_t x2 = buf1[" + span("tk-num", "0") + "];");
  assert.equal(highlight("let a1 = 5;", "rust"), span("tk-kw", "let") + " a1 = " + span("tk-num", "5") + ";");
  assert.equal(highlight("x = 0x1F + 2.5e3", "c"), "x = " + span("tk-num", "0x1F") + " + " + span("tk-num", "2.5e3"));
  assert.ok(highlight("int main() { return 0; }", "c").includes(span("tk-fn", "main")));
});

test("generic: -- is a comment only when it stands apart, as in Lua or SQL", () => {
  const dec = highlight("for (int i = n; i >= 0; i--) { total += a[i]; }", "c");
  assert.ok(!dec.includes("tk-com"), dec);
  assert.ok(dec.includes(span("tk-kw", "for")));
  const post = highlight("x--; // dec", "cpp");
  assert.equal(post, "x--; " + span("tk-com", "// dec"));
  assert.ok(!highlight("--i;", "c").includes("tk-com"));
  assert.ok(!highlight("while (n-- > 0) {}", "c").includes("tk-com"));
  assert.ok(!highlight("x--", "go").includes("tk-com"));
  // a comment of its own
  assert.equal(highlight("-- a comment\nx = 1", "lua"), span("tk-com", "-- a comment") + "\nx = " + span("tk-num", "1"));
  assert.equal(highlight("x = 1 -- trailing", "lua"), "x = " + span("tk-num", "1") + " " + span("tk-com", "-- trailing"));
});

test("Lua, Haskell and the other languages whose comment is --: every form of it is a comment", () => {
  // long comments, annotations, a rule of dashes and a comment with no space after the dashes
  const lua = "--[[ block\n  of text ]] x = 1\n---@param a number\n----------\n--note\n--[==[ level\n]] still ]==] y = 2\ny = #t // 2 -- end";
  assert.equal(highlight(lua, "lua"),
    span("tk-com", "--[[ block\n  of text ]]") + " x = " + span("tk-num", "1") + "\n" + span("tk-com", "---@param a number") + "\n" +
    span("tk-com", "----------") + "\n" + span("tk-com", "--note") + "\n" + span("tk-com", "--[==[ level\n]] still ]==]") + " y = " + span("tk-num", "2") +
    "\ny = #t // " + span("tk-num", "2") + " " + span("tk-com", "-- end"));
  // a long comment that is not closed (a reply still streaming) runs to the end; ---[[ is a line comment
  assert.equal(highlight("--[[ start\nmore", "lua"), span("tk-com", "--[[ start\nmore"));
  assert.equal(highlight("---[[ x\ny", "lua"), span("tk-com", "---[[ x") + "\ny");
  assert.equal(highlight("--[x]", "luau"), span("tk-com", "--[x]"));
  // # and // are not comments there: # is Lua's length operator
  assert.ok(!highlight("n = #items\nd = a // b", "lua").includes("tk-com"));
  // Haskell
  assert.equal(highlight("-- c\nx = 1 --note\n{- block\n  more -} y", "haskell"),
    span("tk-com", "-- c") + "\nx = " + span("tk-num", "1") + " " + span("tk-com", "--note") + "\n" + span("tk-com", "{- block\n  more -}") + " y");
  assert.ok(highlight("--|", "hs").includes(span("tk-com", "--|")));
  assert.equal(highlight("{- open", "elm"), span("tk-com", "{- open"));
  // SQL, under the name of its dialects too
  for (const lang of SQL_NAMES) {
    assert.equal(highlight("--[[ x\n---- y\n--note\nselect 1", lang),
      span("tk-com", "--[[ x") + "\n" + span("tk-com", "---- y") + "\n" + span("tk-com", "--note") + "\n" + span("tk-kw", "select") + " " + span("tk-num", "1"), lang);
  }
});

test("SQL, under any of its dialect names: a double-quoted name or string is colored, # is not a comment", () => {
  for (const lang of SQL_NAMES) {
    assert.equal(highlight("select \"x y\", 'z' from t", lang),
      span("tk-kw", "select") + " " + span("tk-str", '"x y"') + ", " + span("tk-str", "'z'") + " " + span("tk-kw", "from") + " t", lang);
    // a string that is not closed runs to the end of its line, so streaming code colors as it arrives
    assert.equal(highlight('where "a\nb', lang), span("tk-kw", "where") + " " + span("tk-str", '"a\n') + "b", lang);
    // T-SQL #temp tables and the PostgreSQL #> operator are not comments
    assert.ok(!highlight("select * from #tmp where j #> '{a}' = x", lang).includes("tk-com"), lang);
  }
});

test("a decrement is not a comment in the C family, where the rule is by language and not by what follows the dashes", () => {
  const code = "for (i = n; i--; ) {}\n--i;\nx = a---b;\ny = --[z];";
  for (const lang of ["c", "cpp", "go", "rust", "java", "text", "", "unknown"]) {
    assert.ok(!highlight(code, lang).includes("tk-com"), lang + ": " + highlight(code, lang));
  }
  // the same text under a language of -- comments is a comment from the dashes on
  assert.ok(highlight("--i;", "lua").includes(span("tk-com", "--i;")));
  // an untagged block keeps the generic rule: a comment is "--" apart from the code and followed by white space
  assert.equal(highlight("-- text", ""), span("tk-com", "-- text"));
  assert.ok(!highlight("--[[ x", "").includes("tk-com"));
});
