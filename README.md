# Local LLM Chat

A small desktop chat client for LLM servers running on your own machine or network:
[Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai), llama.cpp's server, Jan, or
anything else that speaks the OpenAI chat-completions API. Built with Electron; its one runtime
dependency is `electron-updater`, for the in-app updates. It runs on Windows and on macOS (Apple
silicon); see *Requirements*.

- Streaming replies, with Stop
- Chats kept locally: search them, rename with a double-click, delete
- Edit and resend one of your messages, regenerate the last reply, copy any message
- Export a chat to a Markdown file, or as one web page (`.html`) that opens in any browser, with its code
  and tables, and nothing in it that runs
- Deleting a chat can be undone for a few seconds (**Undo**); a reply that stopped at the model's length limit
  has a **Continue** button
- Find in the open chat (**Ctrl+F**, **Cmd+F** on a Mac): the matches are painted, with "3 of 12" and Enter / Shift+Enter to walk through them
- Text size (**Ctrl+plus**, **Ctrl+minus**, **Ctrl+0**, also in the View menu; **Cmd** instead of Ctrl on a Mac), kept between runs
- An optional key combination that brings the window up from any program (**Settings > Shortcut**; two of Ctrl, Alt and Shift, or the Windows key, plus one key, so that Ctrl+C and the like keep working elsewhere; on a Mac, two of Control, Option, Shift and Command, one of them Control or Command)
- Model picker (each chat remembers its model), system prompt and temperature
- Per-chat system prompt with saved presets (the **Prompt** button); a chat with its own prompt highlights the button
- Context length setting (`num_ctx`, Ollama only) for when the server default is too small
- Under the message box, a context meter and the running time of the current reply; older
  messages can be summarized for the model (by hand, or by itself when the window is nearly full)
- A desktop notification when a reply finishes while the window is not focused (on a Mac this needs a signed app and your permission; see *Limitations*)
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
- Image attachments: Attach button, Ctrl+V (Cmd+V on a Mac) or drag-drop (needs a vision model such as llava or qwen2-vl)
- Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) and PDFs can be attached the same way: the file
  is copied into the app's own attachments folder and the model reads it by its path with its
  tools (read_docx, read_xlsx, read_pptx, read_pdf). For the model to read it, **Files** must be on in
  Settings with at least one folder added (the attachments folder is then allowed
  automatically); without that the model has no tool to open the file
- Load, switch and unload a local model from the top bar (the **Models** button), by running the
  launcher scripts you list in `launchers.json` (Windows and macOS)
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
- A Mac version (Apple silicon): the Mac's menu bar and Cmd keys, a status icon in the menu bar, commands in
  the Mac's shell, and the folder privacy questions of macOS taken into account (see *Install on a Mac* and
  *Using the app on a Mac*)

## Requirements

- Windows, or macOS 13 or newer on a Mac with Apple silicon (arm64). Intel Macs are not supported: the Mac
  download is arm64 only. There is no Linux app (the tests also run on Linux)
- [Node.js](https://nodejs.org) 22.13 or newer
- A running server with at least one model loaded

Node.js is needed only to run the app from source or to build it; the installed app brings its own.

## Run from source

```sh
npm install
npm start
```

The first `npm start` downloads the Electron binary, so it takes a little longer.

On a Mac the commands are the same. A copy run from source is not the installed app: there is no Gatekeeper
step, it keeps its chats in the same data folder as the installed app unless `LLMCHAT_USER_DATA` points
elsewhere (see *Development*), its name in the menu bar is Local LLM Chat and the Dock shows the app's icon
(the Dock label may still read Electron), Settings > Updates says that it updates with `git pull`, and
**Open at login** is for the installed app only.

## Install on a Mac (Apple silicon)

The Mac version is new. It was written and tested on other systems with the Mac simulated, and the project's
CI is set up to build and test it on a macOS machine; no person has used it on a Mac yet. The *Mac release
checklist* near the end lists what still has to be checked by hand. It needs macOS 13 or newer on a Mac with
Apple silicon (M1 or later). Intel Macs are not supported: the download is arm64 only.

1. Download `Local-LLM-Chat-<version>-mac-arm64.dmg` from the
   [latest release](https://github.com/liorlobel/local-llm-chat/releases/latest). Install from the `.dmg`;
   the `.zip` beside it is the same app packed for other tools, and `latest-mac.yml` is the file that the
   app's update check reads.
2. Open the `.dmg` and drag **Local LLM Chat** onto **Applications**, eject the disk image, and start the
   app from Applications. Do not run it from the disk image or from Downloads: macOS then runs it from a
   hidden read-only copy ("App Translocation"), and the app refuses to be set to open at login from there.
3. The first start is stopped by Gatekeeper, as described next.

**The first start.** The app is signed only with an ad-hoc signature, which is what Apple silicon needs
before it will run a program at all. It is not signed with an Apple Developer ID and not notarized, which
needs a paid Apple developer account that this project does not have. So macOS stops it the first time, with
a message that Apple cannot check it for malware. To allow it once, either:

- open the app and choose **Done** (not **Move to Trash**); then open **System Settings > Privacy &
  Security**, scroll down to **Security**, press **Open Anyway** next to the line about Local LLM Chat, and
  confirm with your password or Touch ID. macOS offers the button for about an hour after the blocked
  attempt (open the app again to get it back). The older way, Control-click and **Open**, no longer works on
  current versions of macOS (Sequoia and Tahoe); or
- in Terminal, once the app is in Applications, take off the quarantine mark that the browser put on the
  download: `xattr -dr com.apple.quarantine '/Applications/Local LLM Chat.app'`, then open the app.

After that the app opens like any other. A new version you download is quarantined again, so the step is
needed once per version. If macOS says the app is **damaged and can't be opened**, its signature seal is
broken, which means an incomplete or changed download; neither way above helps then: download it again.

**Checking the download.** Each release has a file `SHA256SUMS-mac.txt` with the SHA-256 of the `.dmg` and
the `.zip`. Before you allow an app that macOS cannot vouch for, check it: in Terminal, in the folder that
holds the download, run `shasum -a 256 -c SHA256SUMS-mac.txt` (it reports the file that is not there as
failed, so download both files, or compare the line that `shasum -a 256 <the .dmg>` prints with the one in
the list). The checksum comes from the same release as the file, so it catches a damaged or swapped
download, not a release published by someone else: as with the SHA-512 under *Updating*, you trust whoever
can publish releases here. A download made with `curl` carries no quarantine mark, so there is nothing to
allow; the same holds for an app you build yourself (*Build a macOS app*).

Later, macOS asks for permission when the app needs it: to reach some of your folders, the local network, and
to show notifications (*Using the app on a Mac*). The signature is ad hoc, so each version is a new identity
to macOS, and a question you answered for one version may be asked again for the next.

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

## Loading models from the app (macOS)

The **Models** button, its questions and its safeguards are the ones described under *Loading models from
the app (Windows)*: pick a model to load it, pick another to switch (the app asks first), or choose
**Unload**; nothing is unloaded while a reply is being written, and the app only ever ends a process that
is called `serverProcess` and holds `port`. A Mac has one memory for the model and every other program, so
the messages say "Only one model fits in memory at a time" and "removed from memory", and there is no
graphics card memory to guard. If the window is hidden or minimized (a pick from the menu bar item), the
question appears as a dialog of its own.

The list is `launchers.json` in the app's data folder (`~/Library/Application Support/local-llm-chat`;
**Settings > Local models > Edit launchers.json** opens it). A Mac has no default list: there is nothing to
pick until a model is listed, and **Edit launchers.json** writes an example for you to change:

```json
{
  "port": 8080,
  "launchers": [
    { "name": "My model", "script": "~/models/start-my-model.sh", "args": [] }
  ]
}
```

What differs from Windows, per entry:

- `script` is run according to its kind: a `.sh` by `/bin/bash` (the 3.2 that macOS ships; a `#!` line is
  not used), a `.zsh` or `.command` by `/bin/zsh`, a `.ps1` by PowerShell 7 (`pwsh`, looked for in
  `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/local/microsoft/powershell/7`, then in the folders of the
  top-level `path` list and of the entry's own `env.PATH` (below), then on the PATH; Windows PowerShell does
  not exist on a Mac, so without `pwsh` the entry is refused, and no execution policy is set), a `.py` by
  `python3` (looked for in those same folders of `path` and `env.PATH`, then on the PATH; the stub at
  `/usr/bin/python3` counts only when Apple's developer tools are installed), and any other file by itself,
  which has to be executable (`chmod +x`). A `.cmd`, `.bat`, `.exe` or `.msi` is refused as a Windows file,
  before anything is unloaded.
- A path may start with `~` or `$HOME`. A Windows path (a drive letter, backslashes) is listed with a
  warning and never started.
- `env` (an object, per entry) adds environment variables, and a top-level `path` (a list of folders) puts
  folders first in the PATH of every launcher. Those folders, and an `env.PATH` of the entry, are also where
  `pwsh` and `python3` are looked for before a `.ps1` or `.py` entry is refused, so `path` is the place to name
  a program that is not on the PATH. Without them a launcher gets the PATH that a Terminal would have, found as
  described under *Commands on a Mac*, because an app started from the Dock has only a short one.
- A launcher is run detached and keeps running when the app quits. To see what holds the port the app asks
  `lsof` (part of macOS) and `ps`, about your own processes only; if it cannot tell, it changes nothing and
  says so. **Unload** sends SIGTERM to the process that holds the port, waits 3 seconds and then sends
  SIGKILL, and waits up to 5 seconds until that process is really gone before it does anything else. It
  signals that one process and never a group, so a launcher that starts the server as a child and goes on
  running (a wrapper without `exec`) is left running after an Unload. The whole process group of a launcher is
  ended only when a launcher this app started fails, or does not make a server in time.
- Output goes to `chat-start.log` and the server's own log, in a `logs` folder beside the script when there
  is one, else in `logs` in the app's data folder (or the folder `logDir` names).
- When a launcher fails, the message says why where it can: exit code 126 (not executable: `chmod +x`),
  127 (a program was not found: add its folder to `path`), killed with SIGKILL (the Mac ran out of memory, or
  macOS blocked a downloaded program: `xattr -d com.apple.quarantine <the file>`), "Operation not permitted"
  (allow the app the folder in Privacy & Security > Files and Folders, or keep the model and script out of
  Desktop, Documents, Downloads and removable disks), and exit code 0 (the launcher has to stay running while
  the server runs: start the server with `exec`, or without `&`).

A worked example is in [`examples/mac`](examples/mac/README.md): a launcher script and a `launchers.json` that
load Qwen4-35B-A3B with llama.cpp at a 144K, 100K or 64K window on a 24 GB Mac, with the download commands,
the memory each size holds and the settings to use with it.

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

## The status icon in the menu bar (macOS)

On a Mac the status icon is an item in the menu bar, with the same job as the tray icon on Windows and the
same code behind it. It is shown when `launchers.json` lists at least one model. The icons are drawn in code:

| Icon | Meaning |
| --- | --- |
| ring, in the colour the menu bar gives its icons (dark or light) | the server is stopped |
| amber half-filled ring | starting, or loading the model |
| green disc | ready (with a white dot while it is answering) |
| red triangle with an exclamation mark | another program holds the server's port |

Click it for a menu: the newest notice as a greyed first line ("Last: ..."), the server's state, **Open Local
LLM Chat**, **Start** each model (**Switch to** when another is loaded), **Stop the server (unload the
model)**, **Open at login**, **Open log folder** (the folder of the
server's log), **Edit launchers.json**, and **Quit Local LLM Chat (the model keeps running)**. Loading,
switching and unloading are the Models button's own code (`launchers.js`), so the same questions are asked
and the same safeguards hold as under *Loading models from the app (macOS)*.

The options are in **Settings > Local models > Status icon in the menu bar**: **Show the status icon in the
menu bar**, **Open at login (installed app only)** (see *Using the app on a Mac*) and **Show desktop notices
(model loaded, server stopped)**. What is not there, and why:

- There is no graphics routing and no GPU memory warning. They are for a separate graphics card with memory
  of its own; on Apple silicon the model and every other program share one memory, so there is no card to
  protect. The Intel GPU option, `gpu.js` and `gpu.ps1` are for Windows only.
- There is no *Keep running when the window is closed* choice, as there is on Windows: closing the window
  always hides it and leaves the app running, and only **Cmd+Q** (or **Quit** in the icon's menu) ends the app.
- The separate `LLM Tray.exe` program is for Windows; there is nothing to turn off.

The options are kept in `indicator.json` in the app's data folder, and the icon's own log, `indicator.log`, is
in the system's log folder for the app, `~/Library/Logs/Local LLM Chat` (the folder Electron names; it has not
been checked on a Mac).

## Remote control: use the chat from your phone

The app can serve a small web page, so that a phone (or another computer) shows the same chats as
this window, can send a message, stop a reply, and allow or deny what the model wants to do. The
phone is a second screen for this window, not a second copy of the app: the chats, the model and
the tools stay on this PC, and the window has to be open (it may be hidden in the tray) with a model
running. It is **off until you turn it on** in **Settings > Remote control**. On a Mac, read *this Mac* for
*this PC* and *menu bar* for *tray* (the app does); *On a Mac*, at the end of this section, has what
differs.

**Set up**

1. Tick **Allow remote control**. The app listens on the port shown (8731 unless you change it).
   *This PC only* listens on `127.0.0.1` and nothing else; *My private network (Tailscale)* also
   listens on this PC's Tailscale network card (an address from 100.64.0.0 to 100.127.255.255 on
   an interface that the system calls Tailscale (on a Mac, `utun` and a number, with Tailscale's own IPv6
   address `fd7a:115c:a1e0::` on the same card); an address in that range on another card, such as a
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

**On a Mac.** The app and the phone page say *Mac* where this section says *PC*. Closing the window only
hides it, so remote control goes on; but closing it still ends a reply that is being written (one started
from a phone too), and **Cmd+Q** ends remote control. While a phone is connected the Mac is kept awake
(*Using the app on a Mac*). Tailscale's network interface on a Mac is called `utun` and a number, as other
VPNs' are, so an address in Tailscale's range on a `utun` interface is also looked for with Tailscale's own
IPv6 address (`fd7a:115c:a1e0::`) beside it; one without it is not listened on (it may belong to another VPN,
whose other devices could then reach the app), and Settings says so. With *This Mac only* chosen, the program
that comes with Tailscale from
tailscale.com is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`: run
`/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 8731` in Terminal to get the
`https://<name>.ts.net` address. Before it listens, the app tries the port on `127.0.0.1`; when another
program holds it, the error names it ("Port 8731 is in use by another program (name, pid 123). Choose
another port."). A pairing code runs out five minutes after it was made, by the clock, also when the Mac
slept meanwhile. The first time the app listens on the Tailscale address, macOS may ask whether Local LLM
Chat may accept incoming connections: choose **Allow**; if you chose **Don't Allow** before, open **System
Settings > Network > Firewall > Options** and allow it there (the wording of that question has not been
seen on a Mac). macOS may also ask for the Local Network permission (*Using the app on a Mac*).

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
Ollama's `thinking`) is shown in a fold above the answer. With later messages it goes back to the
model as `reasoning_content`, as models such as Qwen4 expect, and the context meter counts it. Ollama
is not sent it, and a server that refuses it gets the request again without it.

Under each reply the line shows tokens per second for prompt and answer. When a model's answer
speed falls below 0.4 times its recent median (typically because the card's memory ran over and
the model is spilling into system RAM), the line turns amber with a hint. On a Mac the hint says that
the Mac may be short of memory and swapping to disk, because the model shares it with every other app, and
suggests closing other apps, or using a smaller context or a smaller model.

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
| **Commands** | Run a command (PowerShell on Windows, bash on a Mac)                     | As you, on this computer   |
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
- On a Mac a replaced file is a new file, written next to the old one and renamed over it, under the name the
  folder lists it by. It keeps the old file's permission bits and nothing else of it: the Finder tags, the
  quarantine mark and the access list of the old file are not carried over (Node cannot copy them on macOS), so
  an edited file that was tagged or quarantined has lost those. A file that is locked in Finder, or in a folder
  macOS protects, is not written ("macOS did not allow writing ...").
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

#### Files on a Mac

What is different for the file tools on a Mac; the rules above hold unless a line here says otherwise.

- **Names.** A Mac's file system is usually case-insensitive and may keep an accented letter as one
  character or as two, so the tools compare names without regard to case or to that difference, and the model
  is told the home folder and that names that come from Finder may be decomposed Unicode. The names on the
  lists below (private, runs by itself, left out) are compared the way APFS folds case (a sharp s is `ss`, a
  ligature is its letters), not only by lower-casing. A path over 1,024 bytes, a name over 255 bytes, a NUL, and
  a resource fork (`file/..namedfork/rsrc`) are refused, and `/System/Volumes/Data/Users/me` is read as
  `/Users/me` (in a path given to a read or write tool, and at the end of a link that is spelled that way).
- **Add folder...** opens the Mac's own folder sheet (with a **New Folder** button), starting in your home
  folder. The second question appears for `/`, a whole disk in `/Volumes`, your home folder or a folder above
  it, `/Users`, `/System`, `/Library`, `/Volumes`, `/private` and `/Applications`. A `file-access.json` that
  was written on Windows keeps its folders (a drive letter, a network share): they are listed as not on this
  computer, never used, and can be removed.
- **What stays private**, besides the list under *Good to know*: shell and database histories
  (`.zsh_history`, `.bash_history`, `.python_history`, `.node_repl_history`, `.lesshst`, `.viminfo`,
  `.psql_history`, `.mysql_history`, `.zhistory`, `.sh_history`, `.sqlite_history`, `.irb_history`,
  `.rediscli_history`), keychains (`*.keychain`, `*.keychain-db`, and their `-wal` and `-shm` files),
  `Cookies.binarycookies`, the folders `Keychains`, `Cookies`, `Mail`, `Messages`, `Safari`, `Containers`,
  `Accounts`, `Calendars` and `Reminders` of `~/Library`, the `group.com.apple.*` folders of
  `~/Library/Group Containers`, and, in `~/Library/Application Support`, iPhone backups (`MobileSync`), the
  address book (`AddressBook`), the privacy database (`com.apple.TCC`), the password managers 1Password,
  Bitwarden, LastPass, Dashlane and KeePassXC, the messengers Signal, Slack, Discord and Telegram, and the
  profile folders of Chrome (also Beta, Dev and Canary), Chromium, Edge, Brave, Vivaldi, Arc, Opera and Firefox.
- **What is never written**, because macOS runs it by itself later: Launch Agents and Launch Daemons
  (`LaunchAgents`, `LaunchDaemons`), `Library/StartupItems`, `Library/Scripts`, the Services folder, an app's
  `Scripts` folder in `Application Support`, the program inside an app (`<name>.app/Contents/MacOS`) and the
  `Info.plist` and `document.wflow` right inside `<name>.app/Contents` (an app's settings and its Automator
  workflow), Automator `.workflow` and AppleScript `.scptd` folders, the shell, sudo, cron and periodic files in
  `/etc`, crontabs, and `.zlogout`. Those `Library` and `Application Support` folders count wherever they are
  in the path, also inside another `Library`. The card of a script written elsewhere says "This file can run code"
  for `.scpt`, `.scptd`, `.applescript`, `.tool`, `.workflow`, `.terminal`, `.webloc`, `.inetloc` and `.fileloc`
  files as well as for the kinds named under *Asking*.
- **Left out of lists and searches.** The files macOS scatters through folders (`.DS_Store`, `.localized`, `._`
  sidecar files, the Time Machine marker, the `Icon` file Finder makes for a custom folder icon) are left out
  of listings, finds and searches, and a listing says "(N macOS system files not shown)". Find and search do
  not walk into `.Trash`, `.Trashes`, `.Spotlight-V100`, `.fseventsd`, `.DocumentRevisions-V100`,
  `.TemporaryItems`, `.PKInstallSandboxManager`, `__MACOSX`, photo libraries (`*.photoslibrary`) or
  `~/Library/Caches`; `read_file` can still read a file in them that is named.
- **Pages, Numbers and Keynote** files are named "an Apple iWork document", which the tools cannot read: export
  it first (File > Export To) as `.docx`, `.xlsx`, `.pptx` or PDF. A `._` file is "a macOS metadata file", and
  `write_file` will not write a name that starts with `._`.
- **Privacy questions.** macOS protects Desktop, Documents, Downloads, iCloud Drive, removable disks and
  network volumes. The first time a tool opens something there, macOS asks on the Mac itself. The approval
  card of a call that touches one of those places says so, also on a phone, which cannot answer it. When
  access is refused the tool says "macOS blocked access (Privacy & Security > Files and Folders, or Full
  Disk Access). Allow Local LLM Chat there, then try again." (*Folders and the privacy prompts* has the
  steps.) The Zotero library is the same when it is in one of those places.
- **Who can read what the app writes.** Chats, `file-access.json` and the backups are readable by you only
  (folders mode 700, files mode 600). A write is flushed with `fsync`, which on a Mac may leave the data in
  the drive's cache for a moment, so a power cut right after a write can still lose it.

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
- On a Mac, an address that is really a file path (`/Users/me/notes.txt`, `~/notes.txt`) is refused with the
  advice to use `read_file`. Names that only a local network answers (ending in `.local`, `.lan`,
  `.home.arpa`, `.internal`, `.localdomain`, `.corp` or `.intranet`) are refused without a lookup, and so are
  the addresses 198.18.0.0 to 198.19.255.255 that VPN and proxy programs (Surge, Clash and the like) give
  every name in their "fake IP" mode; the refusal says so. `https` pages are checked against the
  certificates that come with the app and any file that `NODE_EXTRA_CA_CERTS` names, and also against the
  certificates in the Mac's own store (when the app's Node can read it), so a root certificate that your
  organization installed is trusted.
- **An address can carry text out.** Whatever is in the address goes to that site, so a model
  that has read a private file could put it into one. The card shows the whole address.

### Commands

- `run_command` runs one command, with your permissions and without a window: a PowerShell command on
  Windows (PowerShell 7 when it is installed, else Windows PowerShell 5.1), a bash command on a Mac
  (*Commands on a Mac*, below), bash or sh on Linux.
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

#### Commands on a Mac

- **The shell** is `/bin/bash`, the 3.2 that macOS ships (`/bin/zsh`, then `/bin/sh`, when it is not there),
  never a login shell, run as `bash -c`. The model is told that it is bash 3.2 with the BSD tools of macOS
  (no GNU `sed -i` without an extension, no `grep -P`, no `declare -A`, no `mapfile`) and that Homebrew tools
  are on the PATH when they are installed. The approval card and Settings call it "bash 3.2 on macOS".
- **The PATH** is the one your login shell gives a Terminal. A program started from the Dock or Finder is given
  only `/usr/bin:/bin:/usr/sbin:/sbin`, where `brew`, Homebrew's `git`, `node` or `cargo` would be "command
  not found", so once per run of the app it asks your shell for the real one (`zsh`, `bash` or `fish`, as
  `$SHELL -ilc`, with a limit of 5 seconds after which the shell and what it started are ended). The first
  command after the app starts can wait a few seconds for this (about 6 at most). The folders of that PATH
  are kept as the shell gives them, whether or not they exist yet (a tool installed into one later is found
  without restarting the app), and none is looked at on disk. If the shell cannot be asked, the app uses
  Homebrew's folders (`/opt/homebrew/bin`, `/opt/homebrew/sbin`) first, when they exist, then what
  `path_helper` says, then the folders that exist among `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`,
  `~/go/bin` and `~/.bun/bin`; only those guessed folders are checked on disk. Besides the PATH, only a
  short list of variables is taken from that shell, and only where the app does not have them: `MANPATH`,
  `INFOPATH`, `HOMEBREW_PREFIX`, `HOMEBREW_CELLAR`, `HOMEBREW_REPOSITORY`, `JAVA_HOME`, `GOPATH`, `GOROOT`,
  `CARGO_HOME`, `RUSTUP_HOME`, `PYENV_ROOT`, `NVM_DIR`, `VOLTA_HOME`, `ANDROID_HOME`, `LANG` and `LC_ALL`.
  The rest of your environment (an API key exported in `.zshrc`, say) is never copied. `LANG=en_US.UTF-8` and
  `TERM=dumb` are set when missing, and `PYTHONUTF8=1` as on Windows. A command that ends with exit code 127
  makes the app read the PATH again (at most every five minutes) and tells the model that an app started from
  Finder can have a shorter PATH than Terminal.
- **Permission questions.** A command that fails with "Operation not permitted", or runs into its time limit,
  in or about Desktop, Documents, Downloads, iCloud Drive or a disk in `/Volumes` may be waiting for the
  question that macOS asks on the Mac itself; the answer says so. An "Operation not permitted" that has
  nothing to do with those places gets a softer note: macOS may be waiting for a prompt or may have refused
  access, and a system protection or a file owned by another user cannot be changed by any setting. When a
  developer tool such as `git` or `make` is only the stub that offers to install Apple's command line tools,
  the answer says to run `xcode-select --install`.
- **sudo.** A command that uses `sudo` runs as administrator when `sudo` needs no password for you (closing
  the command's input is no protection against that). **Stop** and the time limit cannot end a program that
  runs as root.
- **Risk lines.** The card of a command can show up to four short lines about what the command mentions that
  reaches further than its folder: `sudo` or `su`, `rm -rf`, a download piped into a shell, `eval` or an
  interpreter, `diskutil`, a write straight to a disk device (`/dev/disk`), writes under system folders,
  `chmod` or `chown -R`, `osascript`, `launchctl`, `security`, `defaults write`, `dscl`, `fdesetup`, `tmutil`,
  `sysadminctl`, `nvram` or `systemsetup` changes, `cron` or `at`, `open -a`, and the like. They are advice,
  read from the text, and block nothing; the command itself is what you approve.
- **Stop and the time limit** send SIGTERM to the command's process group and SIGKILL 2.5 seconds later. A
  program that moved itself to another group (a daemon, `open`, `launchctl`, `tmux`) is not reached. A
  starting folder whose path is over 1,023 bytes is refused.

### Zotero library

Under **Settings → Tools**, **Zotero library** lets the model search the papers you keep in
[Zotero](https://www.zotero.org) and read them. The box is available when the app finds a Zotero
data folder (`~/Zotero`, or the folder named by the `ZOTERO_DIR` environment variable); it is off
until you tick it. On a Mac `ZOTERO_DIR`, when it is set, is still the only place looked at; otherwise the app
also looks at the `libraryDir` entry of `file-access.json` (there is no box for it in Settings: write it by
hand, as an absolute path), then the data folder that a Zotero profile under
`~/Library/Application Support/Zotero/Profiles` says to use (`useDataDir` in its `prefs.js`, which is how
Zotero itself reads it, so an old `~/Zotero` left behind does not hide it), then `~/Zotero`, then a data folder
that a profile names without saying to use it. When macOS refuses to let the app look (the library is in
Documents, say), the box says that a permission is the reason.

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
  are made. A whole drive or your whole user folder can be added only after a warning. On a Mac the list of private
places is longer, and the warning covers more folders (*Files on a Mac*).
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
  over 50 MB are refused. On a Mac the same holds for a file in iCloud Drive (or another cloud folder) that
  is not downloaded to this Mac: it is named as such, with the advice to download it first in Finder
  (right-click > Download Now). A large sparse file can be taken for one.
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
| Ctrl (Cmd on a Mac) + N | New chat                                            |
| Ctrl (Cmd on a Mac) + K | Search chats (titles and message text)              |
| Ctrl (Cmd on a Mac) + E | Export the current chat                             |
| Ctrl (Cmd on a Mac) + F | Find in the open chat (Enter next, Shift + Enter before, Esc closes) |
| Ctrl (Cmd on a Mac) + plus, + minus, + 0 | Bigger text, smaller text, normal size (50 % to 200 %) |
| Ctrl (Cmd on a Mac) + Enter | Save an edited message and resend it                |
| Cmd + G, Shift + Cmd + G (Mac only) | Next and previous match while finding in the chat |
| Cmd + , (Mac only) | Settings |
| Cmd + W (Mac only) | Hide the window: the app keeps running, what the window started is stopped |
| Cmd + Q (Mac only) | Quit the app |
| F5 (Cmd + R on a Mac) | Reload the window                                   |

New chat, export, search, find in chat, text size and reload are also in the **File** and **View** menus
(on a Mac, the menus of the menu bar, with the keys shown there). Editing a
message replaces everything after it in that chat.

## Using the app on a Mac

What is different on a Mac. It follows what the code does; none of it has been watched on a real Mac yet (see
the *Mac release checklist*).

### The window, the Dock and quitting

The red close button and **Cmd+W** hide the window; the app stays in the Dock and keeps running. As with the
tray on Windows, what the window started is stopped first: **closing the window stops a running reply**, a
tool that is running and an approval card that is waiting. **Cmd+Q**, or **Quit** in the Dock menu, quits
the app (a model the app started keeps running); a shutdown or log-out lets it quit at once. To bring the
window back, click the Dock icon, start the app again, choose **Open Local LLM Chat** in the menu bar item,
or press the key combination you set in Settings. A window left in full screen is not remembered between
runs (the text size is).

### Menus and keys

The menu bar is the usual one for a Mac: the **Local LLM Chat** menu (About, **Settings...** with Cmd+, and
**Check for Updates...**, Services, Hide, Quit), **File** (**New Chat** Cmd+N, **Export Chat** Cmd+E, Close
Cmd+W), **Edit**, **View** (**Search Chats** Cmd+K, **Find in Chat** Cmd+F, **Models**, Reload Cmd+R,
Developer Tools, Full Screen and the text size keys), **Window**, and **Help**, which opens this project's
page on GitHub. The keys are in *Keys*: Cmd takes the place of Ctrl, and **Cmd+Enter** saves an edited
message (Control+Enter does not). Right-click gives the usual edit menu in a text box, and **Copy** on a
selection or a link. A command that comes twice within a moment (the menu and the page both see the key) runs
once. A menu command (**New Chat**, **Settings...**, **Check for Updates...**) also brings back a window that is
minimized. **Cmd+,** or **Check for Updates...** while Settings is already open leaves what you typed there
alone, and **Cmd+F** while the find bar is open puts the cursor back in its box and selects the text without
moving the current match (unless the text, or the chat, has changed).

The key combination that opens the window from anywhere (**Settings > Shortcut**) takes two of Control,
Option, Shift and Command, one of them Control or Command, plus one key; Command or Option alone, and
Option+Shift, are refused, and so are the combinations macOS keeps for itself (Command+Space, Control+Space,
Command+Tab, Command+Q, Command+H, Command+W, Command+M).

### Folders and the privacy prompts

macOS protects Desktop, Documents, Downloads, iCloud Drive, removable disks and network volumes. The first
time a tool of this app (a file tool, a command, the Zotero library, a launcher) opens something in one of
them, macOS asks on the Mac itself whether Local LLM Chat may; choose **Allow**. A phone cannot answer it, and
the approval card of a call that touches one of those places says that macOS may ask. If you chose **Don't
Allow**, open **System Settings > Privacy & Security > Files and Folders** and switch the app on there
(**Full Disk Access** also works, but it is more than the app needs). A tool that is refused says so, and
does not pretend that the folder is empty. Keeping the models and the folders you add outside those places
avoids the questions. **The answers belong to one build**: the app is signed ad hoc, so each version is a new
identity to macOS and may be asked again. To forget every answer given to the app, in Terminal:
`tccutil reset All com.localllmchat.app`.

### Network

A model server on this Mac (`127.0.0.1`) needs nothing. When you connect to a server on another machine of
your network (an address you typed in **Settings**), macOS may ask whether Local LLM Chat may find and connect
to devices on your local network: choose **Allow**; the answer is in **System Settings > Privacy &
Security > Local Network**. While that permission is off, a chat to a server on another machine fails with "no
route to host", and the error then adds that macOS may be blocking local network access for this app, and
where to look. The questions for remote control are under *Remote control*.

### Opening at login, and staying awake

**Open at login (installed app only)**, in **Settings > Local models** and in the menu bar item's menu, adds
the app to **System Settings > General > Login Items**. The window opens at login: a Mac has no hidden start.
It works only for the installed app, and only when it runs from **Applications**: turning it on from
anywhere else is refused with "Move Local LLM Chat to the Applications folder first." (Settings shows the
sentence on its page, and the menu bar item's switch in a message box.) If macOS wants you
to approve the entry, the app says so ("Allow it in System Settings > General > Login Items."); approve it
there.

While a reply is being written, a tool is running or a phone is connected through remote control, the app
asks macOS not to put the Mac to sleep (the display may still go dark). It is looked at every few seconds,
and the request is let go a minute after the last of them ends, and when the app quits. There is nothing to
set.

### Notices

Desktop notices (a reply that finished while the window was in the background; from the status icon, a model
that loaded or a server that stopped) are macOS notifications. macOS shows them only to a signed app that you
allowed in **System Settings > Notifications**, and this app is signed only ad hoc, so they may never
appear, whatever you allow. The status icon does not depend on them: the newest of its notices is the first
line of its menu ("Last: ..."), **Settings > Local models** shows it as "Last notice", and a notice that
macOS refuses to show is noted once in `indicator.log`.

### Looks and text

With no choice stored, the theme follows the Mac's light or dark appearance and changes with it; the **Dark**
or **Light** button makes a choice that is kept. Scroll bars are the system's, code is shown in Menlo, and the
message box does not autocorrect or capitalize. In replies, a `*` right after a `/` (as in `src/*.js`) is
shown as typed instead of starting italics.

## Updating

The installed Windows app updates itself: **Settings → Updates → Check for updates**, then
**Download**, then **Restart and update** (or just close the app: it installs as it closes).
Nothing is checked or downloaded until you press a button. Updates come from this
repository's GitHub releases over HTTPS, and each download is checked against the release's
SHA-512. The installer is not code-signed, and the SHA-512 comes from the same release as the
file, so the check catches a damaged or swapped download, not a release published by someone
else: the update trusts whoever can publish releases here.

On a Mac the app does not install updates itself. **Settings > Updates > Check for updates** (or **Check
for Updates...** in the app menu) reads `latest-mac.yml` from this repository's latest GitHub release and,
when a newer version is there, says so ("Version X is available. This app does not install it by itself:
open the download page, get the new version and drag it to Applications.") with a button **Open the download
page**, which opens the release page in your browser (the address is fixed in the app). Quit the app
(**Cmd+Q**), download the new `.dmg`, check it (*Install on a Mac*), and drag the new **Local LLM Chat** onto
**Applications**, replacing the old one. Your chats and settings are not in the app and stay. The new
download has to be allowed once like the first one, and macOS may ask again for the folders you allowed.
Nothing is checked until you press the button. A release without `latest-mac.yml` is reported as having no
update information yet.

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
default browser. On Windows a downloaded update waits in `%LOCALAPPDATA%\local-llm-chat-updater`.

**On a Mac** the app's profile is `~/Library/Application Support/local-llm-chat`. The folder is named after
the package, not after the app's display name (Local LLM Chat), and the app fixes it there on purpose, so that
the name can never move it and strand your chats; `LLMCHAT_USER_DATA` points the app at another folder. It
holds what is listed above: `chats`, `chat-backups`, `backups`, `hotkey.json`, `remote.json`,
`window-state.json`, `file-access.json`, `indicator.json` and `launchers.json`. A Mac writes `hotkey.json`
with the system in it (`platform`); one copied from another system is shown in Settings but not used. Chats,
`file-access.json` and the backups are readable by you only. The status icon's log, `indicator.log`, is in
the system's log folder, `~/Library/Logs/Local LLM Chat` (the folder Electron names; not yet checked on a
Mac); a launcher's own logs are in a `logs` folder beside its script, or in `logs` in the profile. The Mac app
downloads no updates, so it keeps no update cache.

## Uninstall and removing your data (macOS)

Drag **Local LLM Chat** from **Applications** to the Trash. That removes the app and leaves your data, on
purpose: your chats, settings, `file-access.json` and backups stay in
`~/Library/Application Support/local-llm-chat`, so that a new install picks them up where you left off. Models,
launcher scripts and the folders the model worked in are not the app's and are not touched.

To remove everything the app has left on the Mac, quit it first (**Cmd+Q**), turn **Open at login** off if you
turned it on, and delete, if they exist:

- `~/Library/Application Support/local-llm-chat` (your chats, settings and backups: this is the part that
  cannot be got back, so export your chats or copy the folder first if you may want them)
- `~/Library/Logs/Local LLM Chat`
- `~/Library/Caches/com.localllmchat.app`
- `~/Library/Preferences/com.localllmchat.app.plist`
- `~/Library/Saved Application State/com.localllmchat.app.savedState`
- the app's entry under **System Settings > General > Login Items**, if it is still there

The answers you gave to the privacy questions (folders, notifications, local network) stay in macOS until you
reset them: in Terminal, `tccutil reset All com.localllmchat.app`.

## Build a Windows installer

```sh
npm run dist
```

This writes an NSIS installer to `dist/`. It is not code-signed, so Windows may show a
SmartScreen warning when it is run. The installer is built on Windows; the
Mac app is built on a Mac (*Build a macOS app*). There is no Linux build: run from source.

Pushing a `v*` tag builds the installer on GitHub and attaches it to that tag's release,
with `latest.yml` and the installer's blockmap, which the app's updater reads. The build stops
before it installs anything when the tag is not the version in `package.json`. The job that runs
`npm` and the tests has a read-only token; only a second job, which runs no project code, can write
to the release. The actions the workflows use are pinned to a commit, and CI runs the tests on
Linux, on Windows and on a Mac with Apple silicon (see *Development*).

## Build a macOS app

On a Mac with Apple silicon (electron-builder cannot make a Mac app on another system), after `npm install`:

```sh
npm run dist:mac
```

This writes `Local-LLM-Chat-<version>-mac-arm64.dmg` and `.zip`, and `latest-mac.yml`, to `dist/`. The app
inside is **ad-hoc signed**, with no hardened runtime and no notarization: an Apple silicon Mac will not start
an unsigned program, so an ad-hoc signature is the least that works, and the result is what *Install on a
Mac* describes (Gatekeeper, **Open Anyway**). An app you build and open on the same Mac is not quarantined, so
it starts without that step. `npm run pack:mac` makes only the unpacked `dist/mac-arm64/Local LLM Chat.app`,
for trying a change without making the disk image. The Mac icon is made from `icon.png` (512 px) for now.
The app is not sandboxed (`build/entitlements.mac.plist` has no sandbox key): it has to read the folders you
choose and run a shell.

`npm run dist:mac:signed` is for a build with an Apple Developer ID: hardened runtime and notarization, with
the environment variables `CSC_LINK` and `CSC_KEY_PASSWORD` (the certificate) and `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` (notarization). No signed build has been made yet, so it is
untried.

Pushing a `v*` tag also runs a second workflow, `release-mac.yml`, on a `macos-15` runner (Apple silicon). It is
separate from the Windows one on purpose, so that a failure on a Mac can never hold back the Windows
installer. It checks the tag against `package.json`, runs the linter and the tests (`npm run test:serial`),
builds the app, checks the result on the runner (the signature with `codesign`, that the app is arm64 only,
`Info.plist`, the disk image after mounting it, the zip after unpacking it, and, where the runner enforces
Gatekeeper, that Gatekeeper does not accept an ad-hoc signed app; otherwise the assessment is only written to
the log), and attaches the `.dmg`, the `.zip`, `latest-mac.yml` (which the app's update check reads) and
`SHA256SUMS-mac.txt` to the same release as the Windows files. It builds the signed and notarized app
(`dist:mac:signed`) instead only when the repository's secrets hold all five of `CSC_LINK`, `CSC_KEY_PASSWORD`
(a Developer ID certificate) and `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (the Apple account,
for notarization); with fewer it makes the ad-hoc build and the log names the missing ones, so a missing
secret never fails the release. No blockmaps are published: nothing reads them while a Mac is updated
by hand. The same rules hold as for the Windows workflow: the job that runs `npm` has a read-only token, only a
second job that runs no project code can write to the release, and the actions are pinned to a commit. Whichever
workflow gets there first makes the release, and neither waits for the other: if the Mac files are ready before
the Windows ones, or the Windows build fails, the release has no `latest.yml` until the Windows files arrive
(run the failed Windows workflow again), and an installed Windows copy that checks for an update meanwhile says
that the newest release has no update information yet.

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
protocol's key events do not pass through the main process's key hook). CI also runs it on a Mac (the
`mac-smoke` job); the Mac menu keys are not covered by it either.

The tests use Node's built-in test runner and need nothing beyond `npm install`. They load
the main-process code with a stand-in for Electron and run it against small mock servers,
exercise the Markdown renderer directly, run the file tools on temporary folders (junctions
and the Windows path rules included), the web tool against local test servers only, and
real commands in the shell; they drive the page's tool steps through a small fake DOM, and
check that the installer packs every file the app loads and that releases carry what the
updater needs.

The Mac code is tested without a Mac: the choices between systems are made in several modules, mostly through
an explicit platform argument that defaults to the system the code runs on (read when the function is called),
and the tests pass `darwin` in where there is such an argument, or fake the system with
`test/helpers/fake-platform.js` (`withPlatform`) where there is not, with fake file systems, processes and
Electron objects. The tests that start real processes and use the POSIX tools themselves (process groups,
`bash`, `lsof`) skip on Windows and run on the Linux and macOS legs of CI; the two that call `lsof` run on Linux
only where `lsof` is installed (they look for it in `/usr/sbin`, `/usr/bin`, `/usr/local/bin` and
`/opt/homebrew/bin`) and skip with "needs lsof" otherwise. `npm run test:serial` runs the same test files one at
a time; the Mac leg of CI uses it, because
tests that measure time are unreliable on a small shared runner when files run in parallel.
`npm test -- --test-concurrency=1` does not do that: npm puts what follows `--` after the list of files, where
Node ignores it, so the flag is inside the `test:serial` script. A few tests still measure wall-clock time (the
timing checks in `webtools.test.js`, say); they are the first suspects when the Mac leg fails on a busy
runner, but no Mac run has shown yet which ones. In CI the Mac runs on `macos-15` (Apple silicon): the test leg
(it may fail without failing the run until it has been green once), `mac-build` (builds the app as a release
does and checks the signature, that it is arm64 only, `Info.plist`, the disk image and the zip), and
`mac-smoke` (starts the real window; it does not block until it has been green once).

To try a change without touching your own chats and settings, start the app with a
throwaway profile by pointing `LLMCHAT_USER_DATA` at an empty folder (PowerShell):

```powershell
$env:LLMCHAT_USER_DATA = "$env:TEMP\llmchat-dev"; npm start
```

On a Mac, or in any POSIX shell (zsh, bash):

```sh
LLMCHAT_USER_DATA=/tmp/llmchat-dev npm start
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
| `shellenv.js`, `shellrisk.js` | On a Mac: the PATH and a few variables for commands and launchers, read once from the login shell; the advisory risk lines on a command's card |
| `platform.js`, `menu.js` | What the page knows about the computer it runs on (`window.Platform`: the modifier key, the words that differ on a Mac); the application menu of each system |
| `keepawake.js`, `loginitem.js` | On a Mac: keeping the Mac awake while there is work; Open at login (the login item) |
| `fileaccess.js`, `fileaccess.css` | Tools in the page: approval cards, tool steps, the Tools section in Settings |
| `updates.js`, `updates-ui.js` | Updating from GitHub releases (electron-updater), and Settings > Updates |
| `store.js` | Chats as files in the app's data folder (main process): atomic writes, daily and shrink backups |
| `dataio.js`, `data-ui.js` | Export and import of chats (pure functions, tested without a window); Settings > Your chats |
| `contextmeter.js` | The context line under the message box, and compression of old messages into a summary |
| `launchers.js`, `launchers-ui.js`, `launchers.css` | Loading, switching and unloading the local model from the Models button (`launchers.json`); the idle unload |
| `indicator.js`, `indicator-ui.js`, `trayicons.js`, `gpu.js`, `gpu.ps1` | The status icon (in the system tray on Windows, in the menu bar on a Mac): its states, menu and notices, the icons drawn in code, and Settings > Local models > Status icon. `gpu.js` and `gpu.ps1` are for Windows only: the graphics routing and the memory warning |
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

## Mac release checklist

Nothing of the Mac version has been run by a person on a Mac. Before a release is announced as working on a
Mac, someone has to go through this on a real Mac with Apple silicon (ideally on both Sequoia and Tahoe),
with a build downloaded from a release as a browser downloads it (so that it is quarantined), and write
down what differs from this README:

- [ ] First start: the app is stopped by Gatekeeper; **Open Anyway** appears in **Privacy & Security** and works,
      and so does the `xattr -dr com.apple.quarantine` route; "damaged" does not appear for a good download.
      `shasum -a 256 -c SHA256SUMS-mac.txt` passes; `codesign -dv` says `Signature=adhoc`.
- [ ] The app starts from Applications, and the menu bar title, About and the Dock say Local LLM Chat. The
      data folder is `~/Library/Application Support/local-llm-chat` (not renamed by the app's name), and the log
      folder is `~/Library/Logs/Local LLM Chat`.
- [ ] **Cmd+N**, **Cmd+E**, **Cmd+K** and **Cmd+F** each fire once (not twice, not none); **Cmd+,**,
      **Cmd+R**, **Cmd+minus**, **Cmd+0**, **Cmd+Enter** and **Cmd+G** work; each of **Cmd+=**,
      **Cmd+Shift+=** and the numpad plus makes the text one step bigger (not two steps, not none).
- [ ] **Cmd+W** and the red button hide the window and stop a running reply; the Dock icon brings it back;
      **Cmd+Q** quits (a model started from the app keeps running). Leaving full screen before hiding leaves no
      black Space.
- [ ] The menu bar item: the template ring follows a light and a dark menu bar and is sharp on a Retina
      screen; Start, Switch and Stop work with a `.sh` launcher (`lsof` finds the port, SIGTERM then SIGKILL
      ends the server); `.command`, an executable file, `.ps1` with and without `pwsh`, and the refusal of
      `.cmd`. **Open at login** works from Applications (and shows the approval line when macOS wants one) and
      is refused from the disk image or Downloads.
- [ ] A command that needs Homebrew on the PATH (`brew --version`, `git --version`), from an app started from
      the Dock and not from Terminal, finds it; a slow `.zprofile` does not stop the first command for more
      than about 6 seconds; Stop ends a long `sleep`; the Xcode command line tools hint appears on a Mac
      without them.
- [ ] A folder under Documents (and Desktop, Downloads, iCloud Drive, an external disk) added under Files
      makes macOS ask on first use; **Allow** works, **Don't Allow** gives the "macOS blocked access" message,
      and the approval card on a phone says that macOS may ask. A replaced file keeps its permission bits and
      loses its Finder tags and its quarantine mark (`xattr -l` before and after an edit shows it); a file locked
      in Finder is refused; an undownloaded iCloud file is named as such.
- [ ] Sleep and wake with remote control on: the Mac stays awake during a reply and while a phone is connected
      (`pmset -g assertions` shows the app's assertion, which is gone a minute after the last activity); the
      phone reconnects after a wake; a pairing code made before a sleep and used after the five minutes is
      refused.
- [ ] Tailscale: with Tailscale installed, **My private network** finds the `utun` address and the phone
      connects; with another VPN present no wrong address is used, and the warning for a missing Tailscale
      IPv6 address appears when it should (it ends "and the app does not listen on it", and Settings then shows
      its "No Tailscale address" note); the firewall question and the Local Network question appear, and
      their real wording matches this README; `/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg
      8731` works.
- [ ] Notices: whether a reply finished in the background gives a notification with this ad-hoc build, where
      it is listed in **System Settings > Notifications**, and that the "Last notice" line is there when it
      does not.
- [ ] Updates: **Check for Updates...** against a published release says up to date, and "Version X is
      available" with **Open the download page** when a newer one exists; with no `latest-mac.yml` it gives the
      "no update information yet" message.
- [ ] The look: dark and light follow the system live, the Dock icon (a 1024 px Mac icon is still to be made;
      the 512 px `icon.png` is used), overlay scroll bars, Menlo in code.
- [ ] The Zotero library is found in `~/Zotero` and through a profile's `prefs.js`; attaching a PDF and an
      `.xlsx` works; a `.pages` file is named as an iWork document.
- [ ] Uninstalling as the README describes leaves nothing behind except what it says, and
      `tccutil reset All com.localllmchat.app` forgets the answers.
- [ ] When the list has been done: turn the Mac legs of `ci.yml` (the lines marked FLIP AFTER FIRST GREEN RUN)
      into blocking ones.

## Limitations

- Markdown support is a practical subset: no images. Math covers common LaTeX only, and only
  simple flowcharts are drawn from Mermaid.
- Attached images are resized to fit 1024 px before they are stored.
- The HTML preview in the artifacts panel is static: styles and data: images render, scripts do not run.
- The done-notification is best-effort: Windows notification settings can suppress toasts. On a Mac it needs a
  signed app and your permission (System Settings > Notifications); this build is signed only ad hoc, so macOS
  may never show it, whatever you allow.
- The tools read and write text files only, and work only through a model that supports
  tool calling; small models may call them clumsily or not at all.
- `read_pdf` gives text, not layout: no columns, tables or pictures, no reading of scans (there is no OCR), and a few
  old files whose fonts have no text map cannot be decoded.
- Attached Office files and PDFs are copied into the app's attachments folder; **Clean up attachments...**
  in Settings removes the ones no chat refers to.
- Remote control is for a phone beside this PC or Mac, or on your private network: no sign-in with an account, no pictures, no model or settings changes, and it needs this window and the model to be running.
- The suggested prompts over the message box are made from the chat itself (its topics, the
  questions and lists and code of the last reply), not by the model; they are a starting point,
  not an answer.
- The Mac app is for Apple silicon only, is signed ad hoc and not notarized (the first start needs **Open
  Anyway** or `xattr`; *Install on a Mac*), and does not update itself.
- The Mac version has been tested with the Mac simulated, and is set up for a macOS CI runner, but no person
  has used it on a Mac yet (*Mac release checklist*).
- On a Mac there are no `.cmd`, `.bat` or `.exe` launchers, no graphics routing or memory warning, and no hidden
  start at login; there is no *Keep running when the window is closed* choice (closing the window always hides it).

## License

[MIT](LICENSE)
