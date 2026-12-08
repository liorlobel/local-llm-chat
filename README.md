# Local LLM Chat

A small desktop chat client for LLM servers running on your own machine or network:
[Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai), llama.cpp's server, Jan, or
anything else that speaks the OpenAI chat-completions API. Built with Electron, no runtime
dependencies.

- Streaming replies, with Stop
- Chats kept locally: search them, rename with a double-click, delete
- Edit and resend one of your messages, regenerate the last reply, copy any message
- Export a chat to a Markdown file
- Model picker (each chat remembers its model), system prompt and temperature
- Per-chat system prompt with saved presets (the **Prompt** button); a chat with its own prompt highlights the button
- Context length setting (`num_ctx`, Ollama only) for when the server default is too small
- A desktop notification when a reply finishes while the window is not focused
- Markdown: code blocks with syntax highlighting and a copy button, inline code, lists, tables, block quotes, links
- Dark and light theme
- Artifacts: open any code block in a side panel; HTML gets a live static preview
- Image attachments: Attach button, Ctrl+V or drag-drop (needs a vision model such as llava or qwen2-vl)

## Requirements

- [Node.js](https://nodejs.org) 22.12 or newer
- A running server with at least one model loaded

## Run from source

```sh
npm install
npm start
```

The first `npm start` downloads the Electron binary, so it takes a little longer.

## Connecting to a server

At start-up the app looks for a server on the usual local ports and connects to the first
one that answers:

| Server           | Address checked          |
|:-----------------|:-------------------------|
| Ollama           | `http://127.0.0.1:11434` |
| LM Studio        | `http://127.0.0.1:1234`  |
| llama.cpp server | `http://127.0.0.1:8080`  |
| Jan              | `http://127.0.0.1:1337`  |

For anything else, open **Settings**, enter the server URL and press **Connect**. Connect
tries exactly that address; **Auto-detect** scans the ports above again. A URL may be given
with or without `http://` and with or without a trailing `/v1`. A server chosen in Settings
is remembered and tried first on the next start, before the scan.

A server is recognised by its model list: `GET /api/tags` (Ollama) or `GET /v1/models`
(OpenAI-compatible). Chat requests go to `/api/chat` or `/v1/chat/completions`. API keys are
not supported, so services that need one will not work.

## Prompts and settings

The global system prompt, temperature and context length live in **Settings**. The **Prompt**
button in the top bar edits the current chat's own prompt, which overrides the global one for that
chat only; **Use global default** clears the override, and anything you type can be kept as a named
preset (Load, Save, Delete). Esc, a click outside, or **Done** saves it. Presets and per-chat
prompts are stored locally with the conversations.

Context length is sent to Ollama as `num_ctx`; `0` means the model's default window. Servers that
speak the OpenAI API ignore the setting.

## Keys

| Key           | Action                                              |
|:--------------|:----------------------------------------------------|
| Enter         | Send                                                |
| Shift + Enter | New line                                            |
| Esc           | Stop the reply; cancel an edit or rename            |
| Ctrl + N      | New chat                                            |
| Ctrl + K      | Search chats (titles and message text)              |
| Ctrl + E      | Export the current chat                             |
| Ctrl + Enter  | Save an edited message and resend it                |
| F5            | Reload the window                                   |

New chat, export, search and reload are also in the **File** and **View** menus. Editing a
message replaces everything after it in that chat.

## Where things are stored

Conversations, settings and prompt presets live in the app's own profile (Electron's `userData` directory,
in the window's `localStorage`); the window size and position are in `window-state.json`
next to it. An exported chat is written to the file you pick in the save dialog, which opens
in Downloads and, until the app is closed, in the folder you last exported to. The app
sends your messages only to the server you are connected to. Links in replies open in your
default browser.

## Build a Windows installer

```sh
npm run dist
```

This writes an NSIS installer to `dist/`. It is not code-signed, so Windows may show a
SmartScreen warning when it is run. Only a Windows target is configured; on other
platforms, run from source.

## Development

```sh
npm test
npm run lint
```

The tests use Node's built-in test runner and need nothing beyond `npm install`. They load
the main-process code with a stand-in for Electron and run it against small mock servers,
and they exercise the Markdown renderer directly.

`npm run lint` checks every file for references to globals it does not declare, which is the class
of bug that syntax checks and unit tests cannot see.

| File          | Role                                                          |
|:--------------|:--------------------------------------------------------------|
| `main.js`     | Main process: window, menu, server detection, chat, export    |
| `preload.js`  | The only bridge between the page and the main process         |
| `renderer.js` | UI logic                                                      |
| `markdown.js` | Markdown-to-HTML renderer (all model output is HTML-escaped)  |
| `highlight.js` | Syntax tokenizer for code blocks and the artifacts panel |
| `index.html`, `styles.css` | Page and styles                                  |
| `test/`       | Tests and their helpers                                       |

The page runs with context isolation, without Node integration, and under a
Content-Security-Policy that allows only the app's own scripts and
styles, plus inline styles inside the artifacts preview.

## Limitations

- Chat history is kept in `localStorage`, which has a fixed size limit. Single chats can be
  exported; there is no import and no backup of the whole history.
- Markdown support is a practical subset: no math or images.
- Editing a message that has images drops the images from the resent message.
- Attached images are resized to fit 1024 px before they are stored.
- The HTML preview in the artifacts panel is static: styles and data: images render, scripts do not run.
- The done-notification is best-effort: Windows notification settings can suppress toasts.

## License

[MIT](LICENSE)
