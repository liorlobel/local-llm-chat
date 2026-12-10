"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { highlight } = require("../highlight.js");

const span = (cls, text) => '<span class="' + cls + '">' + String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</span>";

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
