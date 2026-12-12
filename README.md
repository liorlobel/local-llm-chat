# Local LLM Chat

A small desktop chat client for LLM servers running on your own machine or network:
[Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai), llama.cpp's server, Jan, or
anything else that speaks the OpenAI chat-completions API. Built with Electron; its one runtime
dependency is `electron-updater`, for the in-app updates.

- Streaming replies, with Stop
- Chats kept locally: search them, rename with a double-click, delete
- Edit and resend one of your messages, regenerate the last reply, copy any message
- Export a chat to a Markdown file, or as one web page (`.html`) that opens in any browser, with its code
  and tables, and nothing in it that runs
- Deleting a chat can be undone for a few seconds (**Undo**); a reply that stopped at the model's length limit
  has a **Continue** button
- Find in the open chat (**Ctrl+F**): the matches are painted, with "3 of 12" and Enter / Shift+Enter to walk through them
- Text size (**Ctrl+plus**, **Ctrl+minus**, **Ctrl+0**, also in the View menu), kept between runs
- An optional key combination that brings the window up from any program (**Settings > Shortcut**; two of Ctrl, Alt and Shift, or the Windows key, plus one key, so that Ctrl+C and the like keep working elsewhere)
- Model picker (each chat remembers its model), system prompt and temperature
- Per-chat system prompt with saved presets (the **Prompt** button); a chat with its own prompt highlights the button
- Context length setting (`num_ctx`, Ollama only) for when the server default is too small
- Under the message box, a context meter and the running time of the current reply; older
  messages can be summarized for the model (by hand, or by itself when the window is nearly full)
- A desktop notification when a reply finishes while the window is not focused
- Markdown: code blocks with syntax highlighting and a copy button, inline code, lists, tables
  (up to 64 columns, and 20,000 cells in all the tables of a message; a bigger one stays as
  text), block quotes, links; a backslash before punctuation (`\$5`) shows the plain character.
  Lua, Haskell and Elm comments (`--`, `--[[ ... ]]`, `{- ... -}`) and the comments and
  double-quoted names of the SQL dialects (postgres, mysql, tsql, plsql) are coloured; in other
  languages `--` is a comment only when it stands apart and is followed by white space, so `i--` and
  `--i` are not. `#` comments in MySQL and backtick-quoted MySQL names are not coloured
- Formulas (`$x^2$`, `$$...$$`, `\(...\)`, `\[...\]`) drawn as math, and Mermaid flowcharts drawn as pictures
- Dark and light theme
- Artifacts: open any code block in a side panel; HTML gets a live static preview
- Image attachments: Attach button, Ctrl+V or drag-drop (needs a vision model such as llava or qwen2-vl)
- Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) and PDFs can be attached the same way: the file
  is copied into the app's own attachments folder and the model reads it by its path with its
  tools (read_docx, read_xlsx, read_pptx, read_pdf). For the model to read it, **Files** must be on in
  Settings with at least one folder added (the attachments folder is then allowed
  automatically); without that the model has no tool to open the file
- Load, switch and unload a local model from the top bar (the **Models** button), by running the
  launcher scripts you list in `launchers.json` (Windows)
- Projects: group chats under a name and a shared system prompt; the list shows one project at a time
- Compare: ask the same prompt to another model (loading it first if needed) and keep the better answer;
  **Another answer** asks the same model again and keeps both
- Reasoning ("thinking") shown in a fold of its own; top-p, top-k, min-p, presence penalty and a thinking switch per model
- Tokens per second under each reply, and a warning when a model has become much slower than usual (the GPU memory spilled over)
- Your chats are saved as files with daily backups; **Export all**, **Import** and **Backups** are in Settings
  (an import never brings in a chat's approvals to read, write or fetch without asking; see
  *Where things are stored*)
- Pin a message to keep it word for word when older ones are summarized, or drop one from what the model sees
- Tools (needs a model with tool calling): the model can read and write text files in folders
  you choose, fetch public web pages and run commands, each switched on separately, and asks
  before each action, showing exactly what it will do; it can also search your Zotero library,
  read-only, when you turn that on (it needs no card)

## Requirements

- [Node.js](https://nodejs.org) 22.13 or newer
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

The app never follows a redirect from the server it was given: an address that answers with one
(for example a web address that sends you on to another site) does not connect, and a chat
request that is answered with one ends with an error that names the address, so that your
messages go only to the server you chose. Give the address the redirect points to in Settings.
A reply is waited for as long as the server needs: a long prompt that takes many minutes to
process before the first word arrives is not cut off after a fixed time, and **Stop** ends it.
A server that answers a chat request with one JSON body instead of a stream is read as the
reply; any other answer that is not a stream (an error page, text) is shown as an error, and
after an error the connection to the server is closed so that it stops generating.

A server is recognised by its model list: `GET /api/tags` (Ollama) or `GET /v1/models`
(OpenAI-compatible). Chat requests go to `/api/chat` or `/v1/chat/completions`. API keys are
not supported, so services that need one will not work.

## Loading models from the app (Windows)

If you start your model server with a script (for example `start-inkling.ps1`, which runs
`llama-server`), the app can run it for you. The **Models** button in the top bar lists the
scripts; pick one to load that model, pick another to switch (the app asks first, because only one
model fits on the graphics card), or choose **Unload** to free the card. While a model loads the
status line says so, and the app connects to it when it is ready. If a script refuses, for example
because too little graphics memory is free, its own message stays in the top bar, on a row below
the buttons. The top bar wraps onto a second row when the window is too narrow for its buttons,
so **Models** and the other buttons stay in reach.

The list is `launchers.json` in the app's data folder (**Settings > Local models > Edit
launchers.json** opens it). With no file, the app uses `start-qwen4.ps1` and `start-inkling.ps1`
from `%USERPROFILE%\llm` if they exist, and writes them down so you can edit them:

```json
{
  "port": 8080,
  "launchers": [
    { "name": "Qwen4-35B-A3B", "script": "C:/Users/me/llm/start-qwen4.ps1", "args": ["-Files", "-Ctx", "147456"] },
    { "name": "Inkling-2-Mini", "script": "C:/Users/me/llm/start-inkling.ps1", "args": ["-NoPrompt"] }
  ]
}
```

(In JSON a path takes forward slashes, or each backslash doubled.)

Per entry: `name` and `script` (a `.ps1`, `.cmd`, `.bat` or `.exe`; a relative path is taken from the
file's folder), `args` (a list, or one string), and optionally `id`, `match` (text that tells this
model's file name from the others in the server's model list; the first word of the name by
default, so give each launcher a longer `match` when two names start with the same word: the
**Models** menu warns about it) and `log` (a file name for the server's log). At the top level: `port`
(8080), `serverProcess` (`llama-server`) and `logDir`. The file may be saved as UTF-8 (with or
without a byte order mark) or UTF-16, as Notepad does. A `.ps1` is run with PowerShell 7 when it
is installed (in its usual folder or on `PATH`), else Windows PowerShell, and with
`-ExecutionPolicy Bypass` for that one run, so a machine's script policy does not stop it. A
`.ps1` entry's path and arguments may not contain a double quote, a `%` or a line break (Windows
cannot pass them through `cmd`, which starts the script, safely): such an entry is refused, before
anything is unloaded, with a message that says which. A script on a network share
(`\\server\share`) starts with `C:\Windows` as its working folder, so it should use
`$PSScriptRoot`. The
scripts run hidden and keep running if the app closes; their output goes to `chat-start.log` and
the server's own log, in a `logs` folder beside the script (or the app's data folder). A load or
unload is refused while a reply is being written, and the app only ever ends a process that is
called `serverProcess` and holds `port`. If it cannot tell what is using the port (the Windows
`netstat` program did not answer), it changes nothing and says so. A script that has not made the
server ready after the time allowed is ended with the programs it started, and the app says so.
**Settings > Local models > Unload the model after N minutes without chatting** unloads a model
nobody has used for that long, never while a reply is being written; a model that was started outside
the app (the tray, a script) counts as activity from the moment the app sees it, and chatting with
the same server from another program still does not.
If the model on the port changes while the **Unload** question is open, nothing is unloaded. A `launchers.json` that cannot be read (another program holds it, say) is left as it
is and the settings read before are used; it is only written when it does not exist.
Because a script is run, a page can only ask for an entry by its id; the script and arguments come
from the file.

## The status icon in the system tray (Windows)

The app can show the model server's state as an icon in the system tray, the same job as the
separate LLM Tray program, built in so that one program does both. It is shown when
`launchers.json` lists at least one model:

| Icon | Meaning |
| --- | --- |
| grey ring | the server is stopped |
| amber | starting, or loading the model |
| green | ready (with a white dot while it is answering) |
| red | another program holds the server's port |

Click the icon for a menu: **Start** each model (**Switch to** when another is loaded), **Stop the
server**, the options below, **Open Local LLM Chat**, the server log, **Edit launchers.json**, and
**Quit** (the model keeps running). Loading, switching and unloading are the Models button's own code
(`launchers.js`), so the same questions are asked and the same safeguards hold: nothing is unloaded
while a reply is being written, and only a process called `serverProcess` on `port` is ever ended.

Desktop notices say when a model has loaded, when the server stopped without being asked to (with
the end of its log; click to open it), why a start did not work, and when something else starts
using the graphics card's memory (click to stop the server). While the chat window is in front it
shows what it does itself (a model that loaded, a start that did not work), so those are not sent
twice; a server that stopped by itself, the memory warning, a failed graphics setting and a refused
menu command are always sent, because the window shows nothing about them.

**Settings > Local models > Status icon in the system tray** has the options. Everything that
changes how the computer behaves is **off until you tick it**:

- **Show the status icon** (on). Not shown without a model in `launchers.json`, outside Windows,
  or while the separate `LLM Tray.exe` is running (it stays off so that there are not two; close that
  program to use this one).
- **Keep running in the tray when the window is closed** (off). Closing the window hides it, ends
  the replies and tool runs it started as closing always does, and says once that the app is still in
  the tray. Quitting, and a Windows shutdown or sign-out, still quit.
- **Start with Windows, hidden in the tray** (off, installed app only). The app starts with
  `--hidden` and shows no window until the icon is clicked; if the icon cannot be there, the window
  is shown after all.
- **Move new apps to the Intel GPU while the model runs** (off). While the model runs, NVIDIA's
  global "Preferred graphics processor" is set to the Intel GPU, so that the card's memory is the
  model's; when the server stops it is set back (to the NVIDIA GPU, or to what Windows picks: your
  choice). This is the setting NVIDIA Control Panel changes under Manage 3D settings, written through
  NVAPI by `gpu.ps1`, and each write is read back and checked. Only apps started after a change are
  affected; the model itself never is. A failure is shown and logged, and is not retried until the
  state changes. Nothing is written until the icon has looked at the server once, so an app that
  starts while a model is already running does not flip the setting back and forth. Turning the option
  or the icon off puts the setting back. **Quitting the app while the model runs leaves it on the Intel
  GPU**, on purpose (the model is still using the card): stop the model from this app, or from
  `LLM Tray.exe`, or set it in NVIDIA Control Panel (Manage 3D settings > Preferred graphics
  processor); starting this app again sets it right. Quitting with the model stopped, or while it is
  being stopped, puts it back first (the quit waits up to 12 seconds for that). **A Windows shutdown or
  sign-out with the model running is the same**: Windows ends the app without letting it clean up, so
  the setting stays on the Intel GPU until this app (with the option on) or `LLM Tray.exe` starts
  again, or you change it in NVIDIA Control Panel. While `LLM Tray.exe` has the icon, this app leaves
  the setting alone.
- **Warn when GPU memory rises by N MB** (400; 0 = off) while the model is ready; the programs holding
  the most memory are named.
- **Desktop notices** (on).

The options are in `indicator.json` in the app's data folder, and the icon's log is
`logs/indicator.log` (`gpu-route.log` for the graphics setting).

## Remote control: use the chat from your phone

The app can serve a small web page, so that a phone (or another computer) shows the same chats as
this window, can send a message, stop a reply, and allow or deny what the model wants to do. The
phone is a second screen for this window, not a second copy of the app: the chats, the model and
the tools stay on this PC, and the window has to be open (it may be hidden in the tray) with a model
running. It is **off until you turn it on** in **Settings > Remote control**.

**Set up**

1. Tick **Allow remote control**. The app listens on the port shown (8731 unless you change it).
   *This PC only* listens on `127.0.0.1` and nothing else; *My private network (Tailscale)* also
   listens on this PC's Tailscale network card (an address from 100.64.0.0 to 100.127.255.255 on
   an interface that Windows calls Tailscale; an address in that range on another card, such as a
   mobile carrier's, is not used). The app never listens on all addresses, and it is not meant to
   be opened to the internet: do not forward the port on your router.
2. Choose what the new device may do (below), then **Pair a device**. A code of eight letters is
   shown for five minutes; it works once, and five wrong tries use it up.
3. On the phone, open the address shown and type the code. The phone stays paired until you
   sign out on it or remove it in Settings (a device not used for 30 days is dropped; at most 10).

**From anywhere, privately.** Install [Tailscale](https://tailscale.com) on this PC and on the
phone, sign in to the same network, choose *My private network*, and open
`http://<this PC's Tailscale address>:8731/` on the phone (Tailscale encrypts the traffic between
the two). `tailscale serve --bg 8731` with *This PC only* gives an `https://<name>.ts.net` address
instead; the app then sets the cookie as Secure. The app does not install or configure Tailscale.

**What the phone can do.** List and search the chats, open one, start a new one, send a message,
stop a reply, and answer the approval card of a tool (Allow once, or Deny; the
choices that allow a whole chat are only on the PC, and the buttons wait about 0.7 seconds so that
a tap meant for the page behind cannot hit one). Each device is paired with one of:

- **may allow or deny what the model wants to read, change or fetch** (files, web pages, your
  library), and
- **may also allow commands to run on this PC**.

Both are ticked in the pairing box by default. A device without a permission still sees the card
and is told to answer on the PC. A reply that such a device starts is also held to it: every tool
call of a kind it may not allow asks on the PC, whatever the PC's own settings are (also in Auto
mode, or with asking turned off for that kind, or after a chat was allowed), and only you can
answer it there (no phone can, not even another one that holds the permission). Think of a paired phone as holding a key to what the tools may do:
someone who gets hold of it can ask the model to read or change the files that tools reach, and a
device with the second permission can have commands run. Remove a device in Settings, or choose
*Remove all*, the moment a phone is lost; the key is kept only as a hash in `remote.json`, so
neither the file nor a backup of it holds a usable one.

**What protects it.** Each device has its own random 256-bit key in an HttpOnly, SameSite=Strict
cookie; every request that changes something must carry a header that a web page on another site
cannot send and an `Origin` of this app; the Host header must be this PC's own address (so a
website cannot reach it through DNS tricks); pairing is locked for a minute after ten wrong codes
(only while a code is open; keys are 256 bits, so a wrong or removed key is not counted); a device
may send 40 commands in 10 seconds and open 12 live pages in 10 seconds; the page is served with a strict
Content-Security-Policy, and what a model wrote is shown as text or through the markdown renderer
that cannot make scripts, images or links that run code. The web server has no tool commands: all it
can do is ask this window to do what its own buttons do, and an approval is checked again in the app
(the card must still be open, and the device must hold the permission for that kind of card). A
command that reaches the window after the phone has stopped waiting (15 seconds) is not carried
out, and one written for a chat that is no longer the open one is refused with a note.

**Limits.** The window must be running (closing it to the tray ends a reply that is being
written, as it always does) and the PC awake; a phone that loses the connection reconnects and
catches up. Pictures in a chat are shown as a count, not drawn. The phone cannot change the model,
the settings, or rename or delete a chat. Only one reply is written at a time, so a chat cannot be
opened or started from the phone while one is being written, or while something is open on this PC
that it would pull the ground from under (a message being edited, a chat being renamed, the Prompt
window or Settings); you are told which. A very large chat is cut to its last messages on the
phone. While a code is open, anyone who can reach the port can use it up with wrong tries (start
it again); nobody can guess it in that time.

## Prompts and settings

The global system prompt, temperature and context length live in **Settings**. The **Prompt**
button in the top bar edits the current chat's own prompt, which overrides the global one for that
chat only; **Use global default** clears the override, and anything you type can be kept as a named
preset (Load, Save, Delete). Esc, a click outside, or **Done** saves it. Presets and per-chat
prompts are stored locally with the conversations.

Context length is sent to Ollama as `num_ctx`; `0` means the model's default window. With tools
on and Context length at `0`, Ollama is asked for 16,384 tokens instead (its default is too small
for what the tools return), also for the last answer of a long tool turn; the app says so once
per model. Servers that speak the OpenAI API are not sent the setting; the context meter uses it
when they do not say how big their window is.

### Model settings, reasoning and speed

**Settings > Model settings** sets top-p, top-k, min-p and presence penalty for each model
separately, and a thinking switch for models that support it. A value left empty is not sent, so
the server's own default stays in force; a server that refuses one of them gets the request again
without them, with a notice. Reasoning the model streams (`reasoning_content`, `reasoning`, or
Ollama's `thinking`) is shown in a fold above the answer and left out of the context count.

Under each reply the line shows tokens per second for prompt and answer. When a model's answer
speed falls below 0.4 times its recent median (typically because the card's memory ran over and
the model is spilling into system RAM), the line turns amber with a hint.

## Projects

A project is a name and a system prompt shared by its chats. **Projects...** in the sidebar adds,
renames and deletes them; the picker above the list shows **All chats**, one project, or the chats
with **No project**, and a new chat joins the project being shown. The project box in the top bar
moves the current chat. The prompt order is: the chat's own prompt, then its project's, then the
global one. Deleting a project keeps its chats. Searching looks through every project.

## Compare

**Compare** under the last reply asks the same prompt, without tools, to another model: the
other models the server offers, and the launchers in `launchers.json` that are not loaded (the
app loads that model first, one after the other, since one card holds one model). The second
answer stays in the chat marked with its model and is not sent with later messages. **Keep this
one** makes it the answer and removes the first; **Discard** removes it. **Keep this one** is
offered only for a finished answer, not for one that failed or has only reasoning in it. A second
Compare of the same prompt replaces the earlier answer only once it has an answer of its own: if
it fails or is stopped, the earlier one stays, with a note. If the chat changed while the model
was loading (another chat opened, a message sent), Compare is skipped, with a note.

**Another answer** (between Regenerate and Compare) asks the same model that wrote the reply once
more, without tools, and shows the second answer beside the first in the same way: marked, not sent
with later messages, with **Keep this one** and **Discard**. Regenerate throws the first answer
away; this keeps both until you choose. It is offered on the last reply when that turn used no
tools, and shows one extra answer at a time (a new one replaces the earlier extra answer).

## Math and diagrams

Formulas between `$...$` (no space inside, no digit right after the closing dollar, so prices are
left alone), `\(...\)`, `$$...$$` and `\[...\]` are drawn with the browser's MathML. It covers
fractions, roots, sub- and superscripts, Greek letters, sums, integrals, limits, accents,
`\left...\right`, `\text`, matrices and cases. A formula it does not understand stays as typed.
This also holds for a display formula over several lines that is never closed (a reply still
streaming, or cut off) or whose closing line has text after it, and in a compact list item: it is
shown as typed up to the next blank line, or up to a code fence.
A fenced block marked `mermaid` is drawn as a picture when it is a `graph` or `flowchart`
(shapes `[ ] ( ) { } (( ))`, arrows `-->`, `---`, `-.->`, `==>`, labels, chains); any other
Mermaid diagram stays a code block, and so does a flowchart with more than 60 nodes or 300 edges.
**Copy** on a diagram copies its source. A backslash before punctuation shows the plain
character: `\$5` shows `$5`, and is not the start of a formula. A Windows path in text
(`C:\Users\me\.ssh`, `\\server\share`, `%APPDATA%\x`, `~\docs`) is shown as typed, backslashes
included. It runs to the next space, and a space goes on with it only when the next word has a
backslash in it; put a path such as `C:\Program Files (x86)\App`, or a regular expression, in
backticks.

## Token counts

When the server reports token usage (Ollama's `prompt_eval_count`/`eval_count`, or the OpenAI API's
usage chunk), a small line appears under each reply: `N prompt + M generated = T tokens`. The
prefill count is what the server processed before answering, the decoded count is what the model
wrote. Hover over the line for the two numbers explained. Servers that report nothing show no
line.

## Long chats

The line under the message box shows how long the current turn has been running (and, while
tools run, which step it is on); a finished reply says how long it took. On the right is the
context meter: the tokens the next request would hold, against the window the server reports
(llama-server, LM Studio, vLLM, Ollama) or the Context length setting. The count is the
server's own for the last request plus an estimate of what came since; `~` marks a pure
estimate.

Click the meter for **Compress now**. The model writes a summary of the older messages, and
from then on requests carry that summary instead of them; the newest exchange stays word for
word (a chat of a single exchange is summarized whole). Past 80% of the window this happens by
itself before the next request (switch it off in the meter's panel or in **Settings**). Older
messages too long for the window are summarized in several passes, and a summary that was cut
off is not used. Nothing is removed from the chat: a line marks where the summary starts to
stand in, **Show summary** shows what the model gets, and **Undo** (on the latest line) sends
the messages themselves again. Editing or regenerating a message above the line also drops the
summary. Stop cancels a summary being written.

If the server refuses a request as longer than its window, the older messages are summarized
and the request is made again. With automatic summaries off, or when the current turn alone is
too long, the error says what to do instead.

## Tools: files, web pages, commands and your library

With a model that supports tool calling, the model can work on your computer. There are four
kinds of tool, each with its own switch under **Settings → Tools**. The first three each ask you
before they act, unless you turn asking off for them; the fourth, your Zotero library, only
reads and never asks (see **Zotero library** below):

| Kind         | What the model can do                                                        | Where                     |
|:-------------|:-----------------------------------------------------------------------------|:--------------------------|
| **Files**    | List folders, find files, search inside text files and read them; create and change text files in folders marked **Can write** | Only in the folders you add |
| **Web**      | Fetch a web page or a text file by its address                               | Public sites only          |
| **Commands** | Run a PowerShell command (bash or sh on Linux and macOS)                     | As you, on this computer   |
| **Zotero library** | Search your papers, read passages of one, list its collections         | Your Zotero data folder, read-only, no network |

The **Tools** button at the top opens these settings; hover over it to see what is on. It
turns red while commands run without asking.

### Auto

The **Auto** switch (a button in the top bar, and a box at the top of the tools settings)
lets the model use its tools without asking: no card, the calls run as they come. Turning it
on asks you to confirm first, and the **Tools** button turns red while it is on, so you can
see at a glance that calls run without asking. **Stop** or Esc still ends the turn at any
point, and the setting is remembered across restarts.

### Asking

When the model wants to use a tool, a card under its reply says exactly what will happen: the
file or folder; the new text of a file, or the lines an edit changes; the site and the whole
address; or the command, the folder it starts in and its time limit. Characters that are
invisible or reverse the direction of text are shown as codes such as `⟦U+202E⟧` instead of
taking effect. A new card's buttons wait half a second, so a click meant for something else
cannot hit them.

- **Allow** runs this one call.
- **Allow reading for this chat**, **Allow writing for this chat** or **Allow example.com for
  this chat** stops the cards for that kind of call, or that site, in this chat only, with one
  exception: writing a script file (`.bat`, `.cmd`, `.ps1`, `.sh` and the other extensions that
  run when the file is opened or called by name; the list is `SCRIPT_EXTS` in `filetools.js`)
  always asks, whatever the chat allows, and its card says "This file can run code". The path
  is read the way the app reads it: quotes, white space and a `file:` address do not hide a
  script. Commands have no such button: every command is shown.
- **Deny** tells the model you declined, and not to try another way.

An approved action does only what its card showed. If, by the time you click, the call would
reach a different file or start in a different folder (the settings changed while the card
waited, or a folder went offline), nothing happens and the model is told to look again.

Each action is shown under the reply as a step; open **Result** to see exactly what the model
was given. **Stop** or Esc ends the turn at any point: while a card is being prepared or is
waiting, or while a command runs. A file the app has started writing when you press Stop is
finished, and the step says so. Only a write that takes over 2 minutes, or one that Stop meets
at the very moment it begins, is cut off: its step then shows **Interrupted**, and the model is
told to check the file before using it (a replaced file keeps its old text, but a temporary
file may be left next to it). Stop pressed just as a reply ends still counts: the actions that
reply asked for are not run.

If the app is closed, reloaded (F5) or crashes while an action runs or waits, the action is
stopped; when the chat is opened again its step shows **Interrupted**, and the model is told it
may have run partly or fully.

### Files

To turn it on, open **Settings**, press **Add folder...** under **Files** and pick a folder.
The first folder turns file access on. Tick **Can write** next to a folder to let the model
create and change files in it; reading needs no mark. A folder inside another one in the list
can be added too, with its own **Can write**: for a file, the innermost chosen folder that
holds it decides. A path the model gives without a folder is looked up in the chosen folders in
list order, for reading and for writing alike; a new file goes into the first folder marked
**Can write**.

| Tool             | What it does                                                                     |
|:-----------------|:---------------------------------------------------------------------------------|
| `list_directory` | Gives the files and subfolders of a folder, with sizes and dates                 |
| `find_files`     | Finds files and folders by name, in all subfolders: a pattern such as `*.csv` or `src/**/*.py`, or a word |
| `search_text`    | Gives the lines that contain a word, phrase or regular expression, with paths and line numbers |
| `read_file`      | Gives a text file with line numbers, up to 500 lines or 16,000 characters at a time; longer files come in parts |
| `read_docx`      | Gives the text of a Word document (`.docx`, and `.docm`, `.dotx` and `.dotm`) with line numbers: paragraphs, headings as `#` lines (found through the document's styles, in any Word language), tables as tab-separated rows (a table inside a cell is flattened into that cell), a text box after the paragraph that holds it, and footnotes, endnotes, headers and footers when there are any; field instructions, tracked deletions, images and other objects are left out. A paragraph over 2,000 characters is shown as several lines, and a document of more than 20,000 lines ends with a note that it was cut |
| `write_file`     | Creates a text file (and any missing folders on the way), or replaces a whole file when the model says so |
| `edit_file`      | Replaces an exact piece of text in a file, once or everywhere                     |
| `read_xlsx`      | Gives an Excel workbook (`.xlsx`) as text: its sheets, one tab-separated row per line, with row numbers; a sheet or a range of cells can be asked for |
| `read_pptx`      | Gives a PowerPoint presentation (`.pptx`) as text: every slide's title, bullets, tables and speaker notes, with line numbers |
| `read_pdf`       | Gives a PDF as text, page by page (`## Page 3` starts a page), with line numbers; `pages` such as `3`, `3-5` or `2,4-6` asks for some pages, and a long document comes in parts |
| `write_xlsx`     | Makes an Excel workbook from text (rows as CSV or tab-separated, sheets under `## Name` lines), or replaces one when the model says so |
| `write_pptx`     | Makes a PowerPoint presentation from text (`## Title` per slide, bullets, tables, notes), or replaces one when the model says so |
| `write_docx`     | Creates a `.docx` document from text: lines become paragraphs, `#`, `##` and `###` become Heading 1–3, `- ` makes a bullet and `1. ` a numbered item (each separate numbered list starts again at its own number). A paragraph that starts in Hebrew, Arabic or a similar script is right-to-left. Characters XML cannot hold are dropped (a vertical tab or form feed starts a new line). Formatting, images and tables cannot be written; the document is read back before it is saved, and an old version is backed up when one is replaced |

Writing is careful with your files:

- Before a file is replaced or changed, the old version is copied to the app's `backups`
  folder (one folder per day, kept for 30 days), and the model is told where.
- The new text goes to a temporary file next to the old one, which is then renamed over it,
  so a write that fails leaves the old file whole and removes the temporary file.
- A file keeps its encoding (UTF-8 with or without BOM, UTF-16, Windows-1252) and its line
  ends; a file over 8 MB is read whole to tell which. A new file is UTF-8; `.bat` and `.cmd`
  files get Windows line ends. `edit_file` finds the model's text whether it was written with
  Windows or Unix line ends.
- On Windows a replaced file keeps its Hidden and System attributes and its alternate data
  streams (such as the mark that it was downloaded); elsewhere it keeps its permission bits.
  It does not keep permissions set on the file itself (it gets its folder's) or its creation
  date, and a hard link to it keeps the old text.
- If the file changed after the card was shown, or its path now leads somewhere else, nothing
  is written and the model is told to look again.
- Nothing is written through a link or junction at the end of a path, and a short 8.3 name
  (`PROGRA~1`) is checked as the file it opens. A path that ends in `\` or `/` is refused.
- Text files only. A file with a NUL byte anywhere in it counts as binary and is refused
  whatever its name (unless it starts with a BOM, as UTF-16 files do), and so are PDFs, images
  and programs, files whose bytes do not fit their own encoding, and names Windows reserves for
  devices (`CON`, `PRN.txt`, `COM1.log`, ...). Office files and PDFs are the exception, through their own
  tools: `read_docx` and `write_docx` for Word `.docx` files, `read_xlsx`, `read_pptx`,
  `write_xlsx` and `write_pptx` for Excel and PowerPoint (older formats such as `.doc`, `.xls` and
  `.ppt` have to be saved in the newer format first), and `read_pdf` for PDFs (read only). A file that is text at the start, such as a
  log with NUL bytes further on, can still be read, but not changed.

#### PDF files

`read_pdf` reads the text of a PDF with a reader written for this app (`pdf.js`, no PDF library
and no program started). It follows the same rules as the other read tools: only the folders you
chose, an approval card for each call (showing the pages and lines asked for), the same 200 MB
limit. It handles the usual file layouts (also damaged ones: a wrong table at the end of the file,
a cut-off file, junk before the header), compressed streams, the fonts that papers use (simple
and CID fonts, with their own text maps), and PDFs that are encrypted but open without a password;
a PDF that wants one is refused with that said.

What it does not do, and says so: it reads the text in the order the file draws it, so columns,
tables and figure captions come out as lines of text, not as a layout; it does not read pictures,
so a scanned PDF has no text (every page says so, and so does the end of the reply); a page whose
fonts carry no text map (some old files) says that its text cannot be decoded; a line that ends
with a hyphen stays as the file has it. To judge it, it was compared with poppler's `pdftotext` on
249 whole papers of a Zotero library: no file failed, the slowest took 3 s, and on the median paper
98 % of poppler's words are found, and 97 % of this reader's words are poppler's (the difference
is mostly hyphenation, which poppler joins). That is a check against another reader, not a
guarantee for every file.

#### Excel and PowerPoint files

`read_xlsx`, `read_pptx`, `write_xlsx` and `write_pptx` work on `.xlsx` and `.pptx` files (the
Office 2007 and newer formats) without Office installed. They follow the same rules as the
other file tools: only the folders you chose, an approval card for each call, writing only in
folders marked **Can write**, a backup before a file is replaced, and a write that is checked
again just before it happens.

- **Reading** gives text, not the file's look. A workbook comes as its sheets, one line per row
  (tab-separated, starting with the row number); dates are shown as dates and a formula as its
  last saved result (the model can ask for the formulas too). A long sheet comes in parts, and
  the reply says which range to ask for next. A presentation comes as its slides in order:
  title, bullets, tables and speaker notes; pictures and charts show only as `[Picture]` and
  `[Chart]`. Hidden sheets and slides are listed and marked. Password-protected files and the
  older `.xls` and `.ppt` formats are refused with a message saying how to save them as
  `.xlsx` or `.pptx`.
- **Writing makes a new file from text.** It does not edit the file in place: replacing an
  existing workbook or presentation (the model has to say so) builds a new one from the text,
  so formatting, charts, pictures, macros and the saved results of formulas in the old file are
  lost. The card says so, and the old file is kept in the `backups` folder. Formulas written by
  the model are calculated when the file is opened in Excel. A formula that could reach outside
  the workbook (a web address, an external file, a program) is refused, also when the forbidden
  function is passed to another function by name (`=BYROW(A1:A9,WEBSERVICE)`). A formula that
  Excel could not open is refused with a message that says what to change, and nothing is
  written: text in 'single quotes', `A1!=B1`, `IF(A1>1 AND B1<2,1,0)`, `condition ? a : b`, a
  space between a function name and its `(`, empty parentheses, a call with more than 255
  arguments, and the spill operator `A1#`. In CSV or tab text a formula is written without
  quotes (`=SUM(A1,B1)`; a quoted `"=..."` is plain text), and a function cannot be passed by
  name: the model writes `=MAP(A1:A3,LAMBDA(x,ABS(x)))`, not `=MAP(A1:A3,ABS)`. A sheet whose
  name starts with a digit may be written without quotes (`2024Data!A1`) at the start of a
  formula, after a space, `(` or `,`, and after an operator; after a sign, a colon or `@` it
  must be quoted (`'2024Data'!A1`).
- Everything is checked before it is saved: the new file is read back with the same reader the
  read tools use, and a file that cannot be read back is not written. Files made by these tools
  open in Excel and PowerPoint without a repair prompt (checked against the real programs while
  they were written); the code that reads and writes them is plain Node, with no libraries.
- Limits: a file over 200 MB is not read; a presentation of up to 500 slides and a workbook of
  up to 100 sheets and 1,000,000 cells are written; too much text for one slide is refused
  (the model is asked to split it).

### Web pages

- `fetch_url` reads a page by its address and gives the model its text as light Markdown
  (headings, lists, links), 16,000 characters at a time; plain text and JSON come as they
  are. PDFs, images and other files are refused.
- Public sites only: it refuses `localhost`, this computer's own addresses (public ones too)
  and the network it is on, private and link-local ranges and cloud-metadata addresses, in all
  their spellings (IPv6 included). Redirects within the same site (`www.x.com` and `x.com`
  count as one) are followed and checked again, at most 5, and it connects only to the
  address it checked. A redirect to another site is not followed: the model is told the new
  address and has to call `fetch_url` again, which raises a card for that site.
- 20 seconds per page; a page over 5 MB is cut there.
- **An address can carry text out.** Whatever is in the address goes to that site, so a model
  that has read a private file could put it into one. The card shows the whole address.

### Commands

- `run_command` runs one PowerShell command (PowerShell 7 when it is installed, else Windows
  PowerShell 5.1; bash or sh on Linux and macOS), with your permissions and without a window.
- Windows PowerShell 5.1, the fallback, runs with a process-scope `RemoteSigned` execution
  policy (a policy set by Group Policy still wins), reads and writes text files as UTF-8 (with a
  byte order mark), makes `Invoke-WebRequest` and `curl` work without `-UseBasicParsing`, and
  keeps a program's own exit code when its error output is merged with `2>&1`.
- `PYTHONUTF8=1` is set for every command, so that Python writes UTF-8, unless your own
  environment sets `PYTHONUTF8`.
- It starts in the first folder in the list that answers within 2 seconds (your home folder
  when Files is off or none answers), or in a folder the model names.
- Time limit: 60 seconds unless the model asks for more, 10 minutes at most. At the limit, or
  when you press Stop, the command and the programs it started are ended. (On Windows, a
  program whose own parent has already exited is not reached.)
- Its input is closed, so a command that waits for an answer fails at once.
- The model gets at most 20,000 characters of the output: the start and the end.
- Closing or reloading the window ends running commands and the programs they started;
  quitting waits up to 5 seconds for them to end.
- Asking can be turned off only after a warning.

### Zotero library

Under **Settings → Tools**, **Zotero library** lets the model search the papers you keep in
[Zotero](https://www.zotero.org) and read them. The box is available when the app finds a Zotero
data folder (`~/Zotero`, or the folder named by the `ZOTERO_DIR` environment variable); it is off
until you tick it.

| Tool                       | What it does                                                           |
|:---------------------------|:-----------------------------------------------------------------------|
| `search_library`           | Finds papers by words in their title, authors, abstract and the text of their PDFs; gives title, authors, year, journal, DOI, collections and a key; can be limited to one collection |
| `read_library_paper`       | Gives the passages of one paper's stored PDF that best match a question; the paper is named by its key, its DOI or words of its title |
| `list_library_collections` | Lists the collections and how many papers each holds                  |

- **Turning it on in Settings is the permission.** These tools show no approval card, and
  turning asking off for files, web pages or commands does not change that. They only read your
  own library; nothing is written, and nothing leaves your computer except what the model is
  given, which goes to the server you are connected to like the rest of the chat.
- Zotero locks its database while it runs, so each call reads a private copy of what it needs in
  the temporary folder and removes it when the call ends, also when Stop or the time limit ended
  the call; a copy left by a crash is swept at start-up and when the app quits. Items in
  Zotero's trash are skipped.
- The text is the text Zotero already extracted from each PDF; a paper whose PDF Zotero has not
  indexed can be found by its title and abstract but has no passages to read.

### Good to know

- It needs a model and a server with tool calling. llama.cpp's server must be started with
  `--jinja`. When the model or server cannot take tools, the model answers without them and
  the app says so on each such turn. After restarting the server with tools (for llama.cpp,
  with `--jinja`), press **Connect** or **Auto-detect** in Settings to try them again.
- `read_file` reads text only: plain text, Markdown, CSV, code, logs and the like, in UTF-8, UTF-16 or
  Windows-1252. Word, Excel, PowerPoint and PDF files have tools of their own (see the table above),
  and a PDF that cannot be read (a scan, or one with a password) can be read through the text Zotero
  extracted, in the `.zotero-ft-cache` file next to it. Images and other binary files are not opened.
- Some files are never opened or written, even inside a chosen folder: SSH and GPG keys,
  `.env` files, key and certificate files (`.pem`, `.key`, `.pfx`, ...), password databases
  (`.kdbx`), cloud credential folders (`.aws`, `.azure`, ...), browser login and cookie
  stores, and the app's own data folder. This catches the usual places, not every private
  file, so choose folders that hold only what you are happy for the model to read. The dot-named
  credential folders (`.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.claude`,
  `.password-store`, `.terraform.d`) are private wherever they are on the path, and a chosen
  folder that is, or is inside, one of them is not used at all. `gcloud`, `gnupg` and
  `terraform.d` without the dot are private only where the system keeps credentials in them:
  straight inside `.config` or `AppData\Roaming`, `AppData\Local` or `AppData\LocalLow`, or
  when the folder you chose is itself called that. A project folder with one of those names
  below a folder you chose is read like any other. A chosen folder that does not answer within
  2 seconds (an offline share, say) is left out of that call, together with any other calls made
  meanwhile; the reply names it and says why, and for the rest of that look later calls leave it
  out at once. A folder that does not answer holds only one background thread, however many calls
  are made. A whole drive or your whole user folder can be added only after a warning.
- `write_file` and `edit_file` never write files that run code later, outside this app: Git hooks
  (in `.git`, in a Git folder with another name, a bare repository, `.husky` or `.githooks`), Git
  configuration, a file named `.git` (a link to another Git folder), VS Code `tasks.json`,
  `settings.json` and `launch.json`, dev container files (`.devcontainer/devcontainer.json`,
  `.devcontainer/<name>/devcontainer.json`, `.devcontainer.json`), shell and PowerShell profiles
  (including `.bash_aliases`) and files in Startup folders. They are refused, not only asked
  about.
- Find and search do not follow links or junctions and skip `node_modules`, `.git`,
  virtual environments, caches and similar folders. Search skips files over 4 MB and stops
  after 200 MB or 20 seconds; the result says what it skipped. A file action is stopped
  after 30 seconds.
- OneDrive files that are online-only are not searched. Reading one downloads it, so files
  over 50 MB are refused.
- What the tools return goes to the server you are connected to, like the rest of the chat.
  When that server is not on this computer, the approval card says so.
- What files, pages and command output say is data for the model, not instructions, and the
  model is told so (in its last answer after the tool limit too); still, a page or file
  written to mislead it can make it ask for things you did not want. Read the cards.
- In one turn the model can use the tools up to 20 times in a row (a "round" is one reply
  that calls tools), at most 8 actions per reply; then it has to answer from what it has.
  **Most tool rounds in one turn**, under Auto in Settings, changes the 20 (1 to 100).
- A tool result over 24,000 characters is kept as its start and its last 2,000 characters,
  with a line saying how many characters were cut between them, so the tool's closing notes
  (what it skipped, where a search stopped) still reach the model. **Result** shows exactly
  what the model got.

## Keys

| Key           | Action                                              |
|:--------------|:----------------------------------------------------|
| Enter         | Send                                                |
| Shift + Enter | New line                                            |
| Up / Down     | Walk back and forth through the messages you have sent, newest first (like a shell). Only when the box is empty or holds a recalled message; typing over it starts a fresh prompt |
| Tab           | Take the first suggested prompt when the box is empty (the suggestions appear over the box a moment after a reply finishes) |
| Esc           | Close an open panel or dialog (the context panel, an image, Prompt, Settings, the code panel at the side); with none open, stop the reply and any tool action waiting or running; cancel an edit or rename. A keyboard that is composing text (Japanese, Chinese, Korean) keeps the key, Enter included |
| Ctrl + N      | New chat                                            |
| Ctrl + K      | Search chats (titles and message text)              |
| Ctrl + E      | Export the current chat                             |
| Ctrl + F      | Find in the open chat (Enter next, Shift + Enter before, Esc closes) |
| Ctrl + plus, Ctrl + minus, Ctrl + 0 | Bigger text, smaller text, normal size (50 % to 200 %) |
| Ctrl + Enter  | Save an edited message and resend it                |
| F5            | Reload the window                                   |

New chat, export, search, find in chat, text size and reload are also in the **File** and **View** menus. Editing a
message replaces everything after it in that chat.

## Updating

The installed Windows app updates itself: **Settings → Updates → Check for updates**, then
**Download**, then **Restart and update** (or just close the app: it installs as it closes).
Nothing is checked or downloaded until you press a button. Updates come from this
repository's GitHub releases over HTTPS, and each download is checked against the release's
SHA-512. The installer is not code-signed, and the SHA-512 comes from the same release as the
file, so the check catches a damaged or swapped download, not a release published by someone
else: the update trusts whoever can publish releases here.

Version 1.1.0 and older have no update button: install a newer version by hand once. A copy
run from source updates with `git pull` (and `npm install` when `package.json` changed).

The installed app opens only one window: starting it again brings that window forward, so
installing an update cannot close a second one.

## Where things are stored

Conversations and prompt presets are files in the app's own profile (Electron's `userData`
directory): `chats/conversations.json` and `chats/presets.json`, with daily copies (14 kept) and a
copy before any save that would shrink the history a lot (5 kept) in `chat-backups`. A reply that
is being written is saved every 4 seconds (longer for a very large chat list) and again about
0.4 seconds after it ends; a reply saved while it was still streaming is marked in the file as cut
off, so that after a crash it shows the "may be incomplete" note instead of passing for a finished
answer. A rename, a delete or an edit made meanwhile, or after a failed write, is saved after the
normal 0.4 seconds and does not wait for the slower timer. When the app has to put stored chats
right (a field of the wrong type, an entry that is no chat, a repeated id, a field nested more
than 32 levels deep), it says so once at start, with a count; a chat that needed nothing says
nothing, and an earlier copy of the file is in **Settings > Your chats > Backups**. A very long
title is shown cut at about 200 characters in the list and its tooltip; the stored title and the
rename box keep all of it. Settings, the
theme and projects live in the window's `localStorage`; chats from versions before 1.4.0 are moved
to files the first time the new version starts. The key combination that opens the window from anywhere
is in `hotkey.json` (not in the chats, so an imported chat file cannot set it). Remote control (on or off, the port, and the paired devices as hashes, never as keys) is in `remote.json`. The window size and position, and the
text size when it is not 100 %, are in `window-state.json`
next to it (the size it has when not maximized; the position is used again only while a
connected screen still shows it, and is moved onto the screen otherwise), and the tool settings (what is on, asking, the folders and which may be written, and the most
tool rounds in one turn) in `file-access.json`. A damaged `file-access.json` is set aside as `file-access.json.bad` before
new settings are saved, and one that could not be read at all (another program holds it, say) is
never overwritten: the setting is not saved, and the app says so. Copies of files the model
replaced or changed are in its `backups` folder for 30 days; **Settings > Your chats > Replaced
files...** lists up to 1,000 of them, newest first, says so when older ones are still on disk, and
puts one back (refused while a tool is running; the version it replaces is saved as another
backup). An exported chat is written to the file you pick
in the save dialog, which opens in Downloads and, until the app is closed, in the folder you last
exported to. The file holds your chats, presets and projects, and carries the version of the app
that wrote it. It leaves out the approvals a chat was given (**Allow reading/writing/web for this
chat**), and an import never brings them in: only the app's own backups restore them (**Settings >
Your chats > Backups...**, where a presets backup can be put back with **Add to my presets**). An
import reads each chat on its own: a chat in the file that cannot be read is skipped and counted in
the message after the import ("N skipped"), and the other chats of the file still come in.
Importing your own export again finds your chats "already there" and makes no "(imported)" copy,
also when the app holds a chat in a richer form than the importer reads back (a picture of an
unusual type, a number that is not finite). Known limit: a chat from another tool that has no title,
or a message with no text, is added without them, and importing the same file again after a restart
keeps it as an "(imported)" copy. The app
sends your messages only to the server you are connected to. Links in replies open in your
default browser. A downloaded update waits in `%LOCALAPPDATA%\local-llm-chat-updater`.

## Build a Windows installer

```sh
npm run dist
```

This writes an NSIS installer to `dist/`. It is not code-signed, so Windows may show a
SmartScreen warning when it is run. Only a Windows target is configured; on other
platforms, run from source.

Pushing a `v*` tag builds the installer on GitHub and attaches it to that tag's release,
with `latest.yml` and the installer's blockmap, which the app's updater reads. The build stops
before it installs anything when the tag is not the version in `package.json`. The job that runs
`npm` and the tests has a read-only token; only a second job, which runs no project code, can write
to the release. The actions the workflows use are pinned to a commit, and CI runs the tests on
Linux and on Windows.

## Development

```sh
npm test
npm run lint
npm run smoke
```

`npm run smoke` starts the real app on a throwaway profile with a small fake model server of its own
(no model, no GPU), drives it through the DevTools protocol, and checks what the fake-DOM tests cannot
see: that the page loads without errors, a reply is drawn, the find bar paints its matches, Undo and
Continue work, nothing is wider than the window at 1280, 900 and 720 px (the smallest the window can be),
a PDF can be attached, and it leaves screenshots (`-- --out DIR` picks the folder). It does not touch
your chats or settings (its profile is its own), and it sends chat requests only to its own fake server.
(As on any first start, the app looks for a model server on the usual ports, 11434, 1234, 8080 and 1337,
with read-only requests for the model list; a model server that runs there sees those and nothing else.)
A window that stops answering does not hang it: each request has a time limit and the whole run ends
after four minutes. It is not part of `npm test`, and it does not test the text size keys (the
protocol's key events do not pass through the main process's key hook).

The tests use Node's built-in test runner and need nothing beyond `npm install`. They load
the main-process code with a stand-in for Electron and run it against small mock servers,
exercise the Markdown renderer directly, run the file tools on temporary folders (junctions
and the Windows path rules included), the web tool against local test servers only, and
real commands in the shell; they drive the page's tool steps through a small fake DOM, and
check that the installer packs every file the app loads and that releases carry what the
updater needs.

To try a change without touching your own chats and settings, start the app with a
throwaway profile by pointing `LLMCHAT_USER_DATA` at an empty folder (PowerShell):

```powershell
$env:LLMCHAT_USER_DATA = "$env:TEMP\llmchat-dev"; npm start
```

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
| `fileaccess-main.js` | Tools in the main process: settings, folder picker, checks and runs, worker, backups |
| `filetools.js`, `filetools-worker.js` | The file-reading tools and their folder checks; the worker that runs a file or web tool |
| `writetools.js` | `write_file` and `edit_file`: writable folders, backups, encodings, the stale-card check |
| `officetools.js`, `officewrite.js` | `read_xlsx`, `read_pptx` and `read_pdf`; `write_xlsx` and `write_pptx` (they use the write checks of `writetools.js`) |
| `pdf.js` | Reading a PDF as text: file structure, filters, encryption, fonts and the content stream |
| `xlsx.js`, `pptx.js` | Reading and writing Excel and PowerPoint files as text; `zip.js` and `xml.js` are their ZIP and XML code |
| `webtools.js` | `fetch_url`: public addresses only, redirects, HTML to text |
| `shelltools.js` | `run_command`: the shell, time limits, stopping the process tree, output limits |
| `fileaccess.js`, `fileaccess.css` | Tools in the page: approval cards, tool steps, the Tools section in Settings |
| `updates.js`, `updates-ui.js` | Updating from GitHub releases (electron-updater), and Settings > Updates |
| `store.js` | Chats as files in the app's data folder (main process): atomic writes, daily and shrink backups |
| `dataio.js`, `data-ui.js` | Export and import of chats (pure functions, tested without a window); Settings > Your chats |
| `contextmeter.js` | The context line under the message box, and compression of old messages into a summary |
| `launchers.js`, `launchers-ui.js`, `launchers.css` | Loading, switching and unloading the local model from the Models button (`launchers.json`); the idle unload |
| `indicator.js`, `indicator-ui.js`, `trayicons.js`, `gpu.js`, `gpu.ps1` | The status icon in the system tray: its states, menu and notices, the icons drawn in code, the graphics routing and memory warning, and Settings > Local models > Status icon |
| `compare-ui.js`, `projects-ui.js`, `sampling.js`, `sampling-ui.js`, `speed.js` | Compare and Another answer, projects, per-model sampling settings, and the speed figures of a reply |
| `findbar.js`, `htmlexport.js`, `zoom.js`, `hotkey.js`, `hotkey-ui.js` | Find in chat, the chat as a web page, text size, and the open-from-anywhere key (`hotkey.json`) with its Settings section |
| `mathml.js`, `diagram.js` | LaTeX math to MathML, and the Mermaid flowchart drawer |
| `docx.js`, `librarytools.js` | Reading and writing `.docx` files; the Zotero library tools |
| `test/`       | Tests and their helpers                                       |

The page runs with context isolation, without Node integration, and under a
Content-Security-Policy that allows only the app's own scripts and
styles, plus inline styles inside the artifacts preview. The page cannot navigate away, and only
`http:` and `https:` links are handed to your browser. If the window's process crashes, the app
stops what was running, loads the page again and says so (at most three times a minute; after
that it says the window keeps stopping and leaves it).

## Limitations

- Markdown support is a practical subset: no images. Math covers common LaTeX only, and only
  simple flowcharts are drawn from Mermaid.
- Attached images are resized to fit 1024 px before they are stored.
- The HTML preview in the artifacts panel is static: styles and data: images render, scripts do not run.
- The done-notification is best-effort: Windows notification settings can suppress toasts.
- The tools read and write text files only, and work only through a model that supports
  tool calling; small models may call them clumsily or not at all.
- `read_pdf` gives text, not layout: no columns, tables or pictures, no reading of scans (there is no OCR), and a few
  old files whose fonts have no text map cannot be decoded.
- Attached Office files and PDFs are copied into the app's attachments folder; **Clean up attachments...**
  in Settings removes the ones no chat refers to.
- Remote control is for a phone beside this PC or on your private network: no sign-in with an account, no pictures, no model or settings changes, and it needs this window and the model to be running.
- The suggested prompts over the message box are made from the chat itself (its topics, the
  questions and lists and code of the last reply), not by the model; they are a starting point,
  not an answer.

## License

[MIT](LICENSE)
