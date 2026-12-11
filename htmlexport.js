"use strict";
// Export a chat as one web page (the second kind of file in the Export dialog, next to Markdown):
// the messages drawn as in the chat (code, tables, formulas, diagrams), with their own style sheet
// and nothing fetched from anywhere. The page carries a Content-Security-Policy that allows no
// script and no outside file, so that it is safe to open whatever the chat held. It follows the
// reader's light or dark setting.
(function () {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const STYLE = [
    ":root { color-scheme: light dark; --bg: #faf9f5; --card: #ffffff; --text: #2d2d28; --muted: #77746b; --border: #ddd9cf; --accent: #c96442; --user: #e8e6dd; --code: #f2f0e9; --danger: #c93c3c; --ok: #3d8b4f; --wait: #b07f24;",
    "  --tk-kw: #8839ef; --tk-str: #40a02b; --tk-com: #8c8fa1; --tk-num: #d65d0e; --tk-fn: #1e66f5; --tk-bi: #179299; --tk-var: #df8e1d; --tk-tag: #1e66f5; --tk-att: #df8e1d; --tk-key: #d20f39; --tk-at: #df8e1d; }",
    "@media (prefers-color-scheme: dark) { :root { --bg: #242422; --card: #2e2e2b; --text: #e8e6e1; --muted: #a09d95; --border: #3d3d38; --accent: #d97757; --user: #3a3a35; --code: #1a1a18; --danger: #e05c5c; --ok: #58b368; --wait: #d9a13b;",
    "  --tk-kw: #cba6f7; --tk-str: #a6e3a1; --tk-com: #7f849c; --tk-num: #fab387; --tk-fn: #89b4fa; --tk-bi: #94e2d5; --tk-var: #f9e2af; --tk-tag: #89b4fa; --tk-att: #f9e2af; --tk-key: #f38ba8; --tk-at: #f9e2af; } }",
    "* { box-sizing: border-box; }",
    "body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 system-ui, -apple-system, 'Segoe UI', sans-serif; }",
    "main { max-width: 820px; margin: 0 auto; padding: 32px 20px 64px; }",
    "h1 { font-size: 24px; margin: 0 0 4px; }",
    ".note { color: var(--muted); font-size: 13px; margin: 4px 0 10px; }",
    ".msg { margin: 18px 0 0; padding: 12px 16px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); overflow-wrap: anywhere; }",
    ".msg.user { background: var(--user); }",
    ".msg.alt { border-style: dashed; }",
    ".msg.cont { margin-top: 8px; }",
    ".msg > h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 6px; }",
    ".md p, .md li, .md h1, .md h2, .md h3, .md h4, .md h5, .md h6, .md blockquote, .md th, .md td, .plain { unicode-bidi: plaintext; text-align: start; }",
    ".plain { white-space: pre-wrap; }",
    ".md p { margin: 0 0 10px; } .md p:last-child { margin-bottom: 0; }",
    ".md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin: 14px 0 8px; line-height: 1.3; font-size: 1.1em; }",
    ".md ul, .md ol { margin: 0 0 10px; padding-inline-start: 24px; }",
    ".md blockquote { margin: 0 0 10px; padding: 2px 0 2px 12px; border-inline-start: 3px solid var(--accent); color: var(--muted); }",
    ".md hr { border: none; border-top: 1px solid var(--border); margin: 14px 0; }",
    ".md a { color: var(--accent); }",
    ".md code { background: var(--code); border: 1px solid var(--border); padding: 1px 5px; border-radius: 5px; font-family: Consolas, 'Cascadia Code', monospace; font-size: 13px; }",
    ".codeblock { margin: 8px 0; border: 1px solid var(--border); border-radius: 10px; background: var(--code); overflow: hidden; }",
    ".codebar { padding: 5px 12px; font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--border); font-family: Consolas, monospace; }",
    ".copybtn { display: none; }",
    ".codeblock pre { margin: 0; padding: 10px 12px; overflow-x: auto; }",
    ".codeblock code { background: none; border: none; padding: 0; font-size: 13px; line-height: 1.5; }",
    ".tablewrap { overflow-x: auto; margin: 8px 0; border: 1px solid var(--border); border-radius: 10px; width: fit-content; max-width: 100%; }",
    "table { border-collapse: collapse; font-size: 13.5px; } th, td { padding: 6px 12px; border-bottom: 1px solid var(--border); text-align: start; vertical-align: top; } tr:last-child > td { border-bottom: none; } th { background: var(--code); }",
    ".md .al-c { text-align: center; } .md .al-r { text-align: right; }",
    ".math-block { overflow-x: auto; margin: 8px 0; }",
    ".diagram-svg { padding: 8px; overflow-x: auto; } .diagram-src { display: none; }",
    ".tk-kw { color: var(--tk-kw); } .tk-str { color: var(--tk-str); } .tk-com { color: var(--tk-com); font-style: italic; } .tk-num { color: var(--tk-num); } .tk-fn { color: var(--tk-fn); } .tk-bi { color: var(--tk-bi); } .tk-var { color: var(--tk-var); } .tk-tag { color: var(--tk-tag); } .tk-att { color: var(--tk-att); } .tk-key { color: var(--tk-key); } .tk-at { color: var(--tk-at); }",
  ].join("\n");

  // deps: { render(markdown) -> html, toolLines(message, chat) -> [markdown lines] }; the page's own
  // by default, so that the build can also be tried without a page.
  function build(conv, deps) {
    const draw = (deps && deps.render) || window.renderMarkdown;
    // The bullets and numbers of a list go to the side its text starts from, as in the chat.
    const render = (s) => String(draw(s)).replace(/<(ul|ol)(?=[\s>])/g, '<$1 dir="auto"');
    const toolLines = (deps && deps.toolLines) || ((m, c) => (window.FileAccess && window.FileAccess.exportLines ? window.FileAccess.exportLines(m, c) : []));
    const title = (conv && typeof conv.title === "string" && conv.title.trim()) || "Chat";
    const parts = [];
    let prev = "";
    for (const m of (conv && Array.isArray(conv.messages) ? conv.messages : [])) {
      if (!m || typeof m !== "object" || m.role === "tool") continue;
      if (m.role === "summary") {
        parts.push('<p class="note">(From here on, the model got a summary of the messages above.)</p>');
        prev = "";
        continue;
      }
      const text = typeof m.content === "string" ? m.content : "";
      const calls = Array.isArray(m.toolCalls) && m.toolCalls.length;
      let head;
      let cls;
      if (m.alt && m.role === "assistant") {
        head = "Assistant (" + (typeof m.model === "string" && m.model ? m.model : "another model") + ") - answer to compare, not part of the conversation";
        cls = "assistant alt";
        prev = "alt";
      } else if (m.role === "user") {
        head = "You";
        cls = "user";
        prev = "user";
      } else {
        // The replies of one turn (split by tool calls) are one answer, as in the chat.
        head = prev === "assistant" ? "" : "Assistant";
        cls = "assistant" + (prev === "assistant" ? " cont" : "");
        prev = "assistant";
      }
      let body = "";
      // What you wrote is shown as you wrote it (the chat does not turn it into formatting); the model's is formatted.
      if (m.role === "user" && !m.alt) body += text ? '<div class="plain">' + esc(text) + "</div>" : '<p class="note">(empty)</p>';
      else if (text || !calls) body += '<div class="md">' + (text ? render(text) : '<p class="note">(empty)</p>') + "</div>";
      if (calls) body += '<div class="md">' + render(toolLines(m, conv).join("\n")) + "</div>";
      if (Array.isArray(m.images) && m.images.length) body += '<p class="note">(images attached: ' + m.images.length + ")</p>";
      if (Array.isArray(m.files) && m.files.length) {
        for (const f of m.files) {
          const name = f && typeof f === "object" ? String(f.name || f.path || "file") : String(f);
          body += '<p class="note">(attached file: ' + esc(name) + ")</p>";
        }
      }
      parts.push('<section class="msg ' + cls + '">' + (head ? "<h2>" + esc(head) + "</h2>" : "") + body + "</section>");
    }
    return "<!DOCTYPE html>\n" +
      '<html lang="en"><head><meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">\n' +
      "<title>" + esc(title) + "</title>\n<style>\n" + STYLE + "\n</style></head><body><main>\n" +
      "<h1>" + esc(title) + "</h1>\n" +
      '<p class="note">Exported from Local LLM Chat - ' + esc(new Date().toLocaleString()) + "</p>\n" +
      parts.join("\n") + "\n</main></body></html>\n";
  }

  window.HtmlExport = { build };
})();
