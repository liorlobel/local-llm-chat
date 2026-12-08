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