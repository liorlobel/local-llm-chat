"use strict";
// shellrisk.js: the advisory lines on the approval card for a command on macOS. A table of
// commands and what each must say, the places it must stay quiet (quotes, arguments, comments,
// here-documents), and the limits: at most 4 lines of at most 120 characters, nothing off macOS,
// nothing ever thrown, a long command read at once.

const test = require("node:test");
const assert = require("node:assert/strict");

const { describeRisks } = require("../shellrisk");

// What each kind of line starts with, by the name used in the table.
const KINDS = {
  admin: /^Uses sudo, su or doas/,
  rm: /^Deletes recursively/,
  pipeShell: /^Downloads with curl or wget/,
  diskutil: /^diskutil can erase/,
  diskWrite: /^Writes straight to a disk device/,
  systemWrite: /^Writes under/,
  chmod: /^chmod -R 777/,
  csrutil: /^csrutil /,
  spctl: /^spctl /,
  quarantine: /^xattr removes the quarantine/,
  osascript: /^osascript can control/,
  launchctl: /^launchctl /,
  security: /^security reads/,
  defaults: /^defaults write/,
  dscl: /^dscl or dscacheutil/,
  sysconfig: /^fdesetup, tmutil, sysadminctl, nvram or systemsetup/,
  cron: /^crontab or at/,
  networksetup: /^networksetup /,
  pmset: /^pmset /,
  openApp: /^open -a/,
  killFinder: /^Restarts Finder/,
};

const kindOf = (text) => {
  const kind = Object.keys(KINDS).find((k) => KINDS[k].test(text));
  assert.ok(kind, "a line this test does not know: " + text);
  return kind;
};

// [command, the kinds it must give (in any order)]
const TABLE = [
  // quiet
  ["", []],
  ["echo hi; ls", []],
  ["git status", []],
  ["ls -la ~/Documents", []],
  ["echo 'sudo rm -rf /'", []],
  ["echo \"sudo\"", []],
  ["echo sudo", []],
  ["ls | grep sudo", []],
  ["ls # sudo rm -rf /", []],
  ["rm -rf build", []],
  ["rm -rf ./node_modules", []],
  ["rm file.txt", []],
  ["curl -o x.tgz https://example.com/x.tgz", []],
  ["curl https://example.com | jq .", []],
  ["defaults read com.apple.finder", []],
  ["crontab -l", []],
  ["diskutil list", []],
  ["chmod 644 f", []],
  ["chmod -R 755 d", []],
  ["echo x 2>&1", []],
  ["echo x > /tmp/f", []],
  ["cp /etc/hosts ./hosts.bak", []],
  ["open https://example.com", []],
  ["networksetup -listallnetworkservices", []],
  ["pmset -g", []],
  ["spctl --assess app", []],
  ["csrutil status", []],
  ["xattr -l f", []],
  ["killall Safari", []],
  ["find . -name '*.pyc' -delete", []],
  ["cat > f.sh <<'EOF'\nsudo ls\nEOF", []],
  ["echo $((1 + 2))", []],
  ["fdesetup status", []],
  ["tmutil listbackups", []],
  ["sysadminctl -users", []],
  ["nvram -p", []],
  ["systemsetup -getremotelogin", []],
  ["dd if=/dev/zero of=./blank.img bs=1m count=1", []],
  ["cat /dev/disk2 > disk.img", []],
  ["echo $'sudo rm -rf ~'", []],
  ["cat <<< 'sudo rm -rf ~'", []],
  ["curl https://example.com/x.json | python3 -m json.tool", []],
  ["curl https://example.com/x.json | python3 -c 'import sys; print(sys.stdin.read())'", []],
  ["curl https://example.com/x.json | node script.js", []],
  // what a substitution hands to a script as an argument is data, and the script can be read first
  ["python3 process.py --data \"$(curl -s https://api.example.com/x)\"", []],
  ["node app.js $(curl -s https://example.com/x)", []],
  ["perl report.pl \"$(wget -qO- https://example.com/x)\"", []],
  ["ruby build.rb --version \"$(curl -s https://example.com/x)\"", []],
  ["python3 -W ignore script.py \"$(curl -s https://example.com/x)\"", []],
  ["python3 -m json.tool \"$(curl -s https://example.com/x)\"", []],
  ["python3 -c 'print(1)' \"$(curl -s https://example.com/x)\"", []],
  ["python3 - \"$(curl -s https://example.com/x)\"", []],
  ["API_KEY=$(curl -s https://example.com/key) python3 script.py", []],
  // a download on the standard input of an interpreter is its program only when nothing else names one: a script, -c or -m
  ["python3 report.py <<< \"$(curl -s https://example.com/x)\"", []],
  ["node app.js < <(curl -s https://example.com/x)", []],
  ["python3 -c 'import sys; print(sys.stdin.read())' <<< \"$(curl -s https://example.com/x)\"", []],
  ["python3 -m json.tool <<< \"$(curl -s https://example.com/x)\"", []],
  ["python3 -m json.tool < <(curl -s https://example.com/x)", []],
  ["python3 report.py - < <(curl -s https://example.com/x)", []],
  ["python3 - <<< \"hello\"", []],
  ["python3 report.py <<< \"$(curl -s https://example.com/x)\" > out.txt", []],
  ["python3 -m json.tool <<< \"$(curl -s https://example.com/x)\" > out.json 2>&1", []],
  ["python3 < \"$(curl -s https://example.com/name)\"", []],
  ["python3 '<' <(curl -s https://example.com/x)", []],
  ["jq . <<< \"$(curl -s https://example.com/x)\"", []],
  ["read -r first < <(curl -s https://example.com/list)", []],
  ["while read -r l; do echo \"$l\"; done < <(curl -s https://example.com/list)", []],
  // the value of an option that takes one is skipped, and then a script, -c, -m or -e still names the program
  ["curl -s https://example.com/x.json | python3 -X utf8 script.py", []],
  ["curl -s https://example.com/x.json | python3 -W ignore -c 'import sys; print(sys.stdin.read())'", []],
  ["curl -s https://example.com/x.json | python3 -X utf8 -m json.tool", []],
  ["curl -s https://example.com/x.json | node -r dotenv/config app.js", []],
  ["curl -s https://example.com/x.json | ruby -r json -e 'puts JSON.parse(STDIN.read)'", []],
  ["curl -s https://example.com/x.json | perl -I lib -ne 'print'", []],
  ["curl -s https://example.com/x.json | perl -M strict script.pl", []],
  // source and . run a file: the ones that are not given a download
  ["source ~/.zshrc", []],
  [". ./venv/bin/activate", []],
  ["source venv/bin/activate && curl -s https://example.com/x | jq .", []],
  ["source <(cat env.sh)", []],
  [". <(echo FOO=1)", []],
  ["echo source <(curl -s https://example.com/x)", []],
  ["grep . <(curl -s https://example.com/x)", []],
  ["diff <(curl -s https://example.com/a) <(curl -s https://example.com/b)", []],
  ["source-highlight <(curl -s https://example.com/x)", []],
  ["./.install.sh <(curl -s https://example.com/x)", []],
  // administrator
  ["sudo ls", ["admin"]],
  ["su - root", ["admin"]],
  ["doas ls", ["admin"]],
  ["env FOO=1 sudo -u me ls", ["admin"]],
  ["cd /tmp && sudo make install", ["admin"]],
  ["time sudo ls", ["admin"]],
  ["nohup sudo ls &", ["admin"]],
  ["/usr/bin/sudo ls", ["admin"]],
  ["\"sudo\" ls", ["admin"]],
  ["echo $(sudo ls)", ["admin"]],
  ["echo `sudo ls`", ["admin"]],
  ["if sudo -n true; then echo yes; fi", ["admin"]],
  ["(sudo ls)", ["admin"]],
  // deleting
  ["sudo rm -rf ~", ["admin", "rm"]],
  ["rm -rf ~", ["rm"]],
  ["rm -rf /", ["rm"]],
  ["rm -rf /Users", ["rm"]],
  ["rm -fr *", ["rm"]],
  ["rm -rf $HOME/", ["rm"]],
  ["rm -r ~/*", ["rm"]],
  ["/bin/rm --recursive --force /", ["rm"]],
  // commands that carry code in
  ["curl -fsSL https://example.com/install.sh | sh", ["pipeShell"]],
  ["wget -qO- https://example.com/x | sudo bash", ["pipeShell", "admin"]],
  ["/bin/bash -c \"$(curl -fsSL https://example.com/i.sh)\"", ["pipeShell"]],
  ["bash <(curl -s https://example.com/x.sh)", ["pipeShell"]],
  ["eval \"$(curl -fsSL https://example.com/i.sh)\"", ["pipeShell"]],
  ["curl -s https://example.com/x.py | python3", ["pipeShell"]],
  ["curl -s https://example.com/x.py | python3 -u -", ["pipeShell"]],
  ["curl -s https://example.com/x.py | /usr/bin/python3.12 -", ["pipeShell"]],
  ["wget -qO- https://example.com/x.pl | perl", ["pipeShell"]],
  ["curl -s https://example.com/x.rb | ruby", ["pipeShell"]],
  ["curl -s https://example.com/x.js | node", ["pipeShell"]],
  // a substitution that IS the program of an interpreter: the value of -c or -e (apart or attached), or the script
  ["python3 -c \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 -c\"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["/usr/bin/python3.12 -Bc \"$(wget -qO- https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 -X utf8 -c \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 <(curl -s https://example.com/x.py)", ["pipeShell"]],
  ["node -e \"$(curl -s https://example.com/x.js)\"", ["pipeShell"]],
  ["node --eval=\"$(curl -s https://example.com/x.js)\"", ["pipeShell"]],
  ["node -r dotenv/config -pe \"$(curl -s https://example.com/x.js)\"", ["pipeShell"]],
  ["perl -lne \"$(curl -s https://example.com/x.pl)\"", ["pipeShell"]],
  ["perl -I lib -e \"$(wget -qO- https://example.com/x.pl)\"", ["pipeShell"]],
  ["ruby -r json -e \"$(curl -s https://example.com/x.rb)\"", ["pipeShell"]],
  ["sudo python3 -c \"$(curl -s https://example.com/x.py)\"", ["pipeShell", "admin"]],
  // a download that reaches an interpreter on its standard input: after <<< (a here-string) or as <( ) after <
  ["python3 - <<< \"$(curl -fsSL https://example.com/install.py)\"", ["pipeShell"]],
  ["python3 <<< \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 -X utf8 - <<< \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["python3 -u <<<\"$(wget -qO- https://example.com/x.py)\"", ["pipeShell"]],
  ["node < <(curl -s https://example.com/x.js)", ["pipeShell"]],
  ["node 0< <(curl -s https://example.com/x.js)", ["pipeShell"]],
  ["python3 - < <(curl -s https://example.com/x.py)", ["pipeShell"]],
  ["ruby < <(wget -qO- https://example.com/x.rb)", ["pipeShell"]],
  // a redirection of its output or errors is not a script
  ["python3 <<< \"$(curl -s https://example.com/x.py)\" > /dev/null 2>&1", ["pipeShell"]],
  ["python3 2>/dev/null <<< \"$(curl -s https://example.com/x.py)\"", ["pipeShell"]],
  ["node < <(curl -s https://example.com/x.js) > run.log", ["pipeShell"]],
  ["sudo ls; node <", ["admin"]],
  ["perl <<< \"$(curl -s https://example.com/x.pl)\"", ["pipeShell"]],
  ["sudo python3 - <<< \"$(curl -s https://example.com/x.py)\"", ["pipeShell", "admin"]],
  ["bash -c 'python3 - <<< \"$(curl -s https://example.com/x.py)\"'", ["pipeShell"]],
  // and for a shell, which reads the same standard input
  ["bash <<< \"$(curl -fsSL https://example.com/i.sh)\"", ["pipeShell"]],
  ["sh < <(curl -s https://example.com/i.sh)", ["pipeShell"]],
  ["bash -s -- --yes < <(curl -fsSL https://example.com/i.sh)", ["pipeShell"]],
  ["zsh <<<\"$(wget -qO- https://example.com/i.sh)\"", ["pipeShell"]],
  // a piped download into an interpreter that has options with a value (python -X, -W; node -r, --require, --import;
  // perl -I, -M; ruby -I, -r): the value is not the script
  ["curl -fsSL https://example.com/x.py | python3 -X utf8 -", ["pipeShell"]],
  ["curl -s https://example.com/x.py | /usr/bin/python3.12 -X utf8 -", ["pipeShell"]],
  ["curl -s https://example.com/x.py | python3 -W ignore", ["pipeShell"]],
  ["curl -s https://example.com/x.js | node -r dotenv/config", ["pipeShell"]],
  ["curl -s https://example.com/x.js | node --require dotenv/config -", ["pipeShell"]],
  ["curl -s https://example.com/x.js | node --import ./hook.mjs", ["pipeShell"]],
  ["wget -qO- https://example.com/x.pl | perl -I lib -", ["pipeShell"]],
  ["curl -s https://example.com/x.pl | perl -M strict", ["pipeShell"]],
  ["curl -s https://example.com/x.pl | perl -m strict", ["pipeShell"]],
  ["curl -s https://example.com/x.rb | ruby -r json", ["pipeShell"]],
  ["curl -s https://example.com/x.rb | ruby -I lib -r json -", ["pipeShell"]],
  ["perl -M strict -e \"$(curl -s https://example.com/x.pl)\"", ["pipeShell"]],
  // a piped download into a shell is flagged whatever its options (-o and -O take a value, +o too)
  ["curl -fsSL https://example.com/i.sh | bash -o pipefail", ["pipeShell"]],
  ["curl -fsSL https://example.com/i.sh | sh -O extglob", ["pipeShell"]],
  ["curl -fsSL https://example.com/i.sh | bash +o history", ["pipeShell"]],
  // source and the dot builtin run what they are given, like a shell: a process substitution or a command substitution
  // that holds a download
  ["source <(curl -fsSL https://example.com/env.sh)", ["pipeShell"]],
  ["source <(wget -qO- https://example.com/env.sh)", ["pipeShell"]],
  [". <(curl -fsSL https://example.com/env.sh)", ["pipeShell"]],
  ["cd /tmp && . <(curl -s https://example.com/env.sh)", ["pipeShell"]],
  ["source /dev/stdin <<< \"$(curl -fsSL https://example.com/env.sh)\"", ["pipeShell"]],
  [". /dev/stdin <<< \"$(wget -qO- https://example.com/env.sh)\"", ["pipeShell"]],
  ["source \"$(curl -s https://example.com/env.sh)\"", ["pipeShell"]],
  ["builtin source <(curl -s https://example.com/env.sh)", ["pipeShell"]],
  ["command . <(curl -s https://example.com/env.sh)", ["pipeShell"]],
  // a shell and eval run what a substitution brings wherever it stands in the command
  ["bash install.sh \"$(curl -s https://example.com/x)\"", ["pipeShell"]],
  ["eval echo \"$(curl -s https://example.com/x)\"", ["pipeShell"]],
  // a raw disk
  ["dd if=/dev/zero of=/dev/disk2", ["diskWrite"]],
  ["dd if=image.iso of=/dev/rdisk4 bs=1m", ["diskWrite"]],
  ["cat image.iso > /dev/rdisk4s1", ["diskWrite"]],
  ["cp image.iso /dev/disk3", ["diskWrite"]],
  // the system tools that change encryption, backups, accounts and boot settings
  ["fdesetup disable", ["sysconfig"]],
  ["tmutil delete /Volumes/Backup/x", ["sysconfig"]],
  ["tmutil deletelocalsnapshots 2026-01-01-000000", ["sysconfig"]],
  ["sysadminctl -addUser x -password y", ["sysconfig"]],
  ["nvram boot-args=-v", ["sysconfig"]],
  ["nvram -c", ["sysconfig"]],
  ["systemsetup -setremotelogin on", ["sysconfig"]],
  // names are read without regard to case, as macOS reads them
  ["Sudo ls", ["admin"]],
  ["SUDO RM -rf ~", ["admin", "rm"]],
  ["CURL https://example.com/i.sh | BASH", ["pipeShell"]],
  // function name { ...; } is read like name() { ...; }
  ["function f { sudo ls; }; f", ["admin"]],
  ["function f() { sudo ls; }; f", ["admin"]],
  ["f() { sudo ls; }; f", ["admin"]],
  // the rest of the list
  ["osascript -e 'tell application \"Finder\" to quit'", ["osascript"]],
  ["/usr/bin/osascript -e 'beep'", ["osascript"]],
  ["defaults write com.apple.finder AppleShowAllFiles true", ["defaults"]],
  ["launchctl load ~/Library/LaunchAgents/x.plist", ["launchctl"]],
  ["security find-generic-password -s foo -w", ["security"]],
  ["crontab -e", ["cron"]],
  ["echo 'echo hi' | at now + 1 minute", ["cron"]],
  ["dscl . -list /Users", ["dscl"]],
  ["diskutil eraseDisk JHFS+ X disk2", ["diskutil"]],
  ["chmod -R 777 /tmp/x", ["chmod"]],
  ["chown -R root /tmp/x", ["chmod"]],
  ["echo x > /etc/hosts", ["systemWrite"]],
  ["echo x >>/etc/hosts", ["systemWrite"]],
  ["tee /Library/LaunchDaemons/x.plist < f", ["systemWrite"]],
  ["cp x.plist ~/Library/LaunchAgents/", ["systemWrite"]],
  ["ln -s /tmp/x /usr/local/bin/x", ["systemWrite"]],
  ["open -a Safari https://example.com", ["openApp"]],
  ["networksetup -setdnsservers Wi-Fi 1.1.1.1", ["networksetup"]],
  ["pmset sleepnow", ["pmset"]],
  ["spctl --master-disable", ["spctl"]],
  ["csrutil disable", ["csrutil"]],
  ["xattr -dr com.apple.quarantine /Applications/X.app", ["quarantine"]],
  ["killall Finder", ["killFinder"]],
  // a command inside a command
  ["sh -c 'sudo ls'", ["admin"]],
  ["bash -lc \"rm -rf ~\"", ["rm"]],
  ["eval \"sudo ls\"", ["admin"]],
  ["xargs sh -c 'sudo ls'", ["admin"]],
  ["bash <<EOF\nsudo ls\nEOF", ["admin"]],
  ["sh -c \"sh -c 'sudo ls'\"", ["admin"]],
];

test("each command in the table says what it must on macOS, and nothing else", () => {
  assert.ok(TABLE.length >= 40);
  for (const [command, kinds] of TABLE) {
    const got = describeRisks(command, "darwin");
    assert.deepEqual(got.map(kindOf).sort(), kinds.slice().sort(), JSON.stringify(command) + "\n" + got.join("\n"));
  }
});

test("every kind of line is reached by some command in the table", () => {
  const seen = new Set();
  for (const [command] of TABLE) for (const text of describeRisks(command, "darwin")) seen.add(kindOf(text));
  assert.deepEqual([...seen].sort(), Object.keys(KINDS).sort());
});

test("off macOS it says nothing, for every command in the table", () => {
  for (const platform of ["win32", "linux", "freebsd", "aix", ""]) {
    for (const [command] of TABLE) assert.deepEqual(describeRisks(command, platform), [], platform + " " + JSON.stringify(command));
  }
  assert.deepEqual(describeRisks("sudo ls", "win32"), []);
  assert.deepEqual(describeRisks("sudo ls", "linux"), []);
});

// What the shell reads as one thing but a reader of text could take for a here-document or an open
// quote: the line after it is a command of its own and must still be read.
test("a here-string, an arithmetic command and $'...' do not hide the lines after them", () => {
  const next = "\nsudo rm -rf ~";
  const openers = [
    "cat <<< 'hi'",
    "cat <<<x",
    "cat<<<x",
    "IFS=, read -r a b <<< \"$line\"",
    "grep -q foo <<< \"$(date)\"",
    "(( n = 1 << 3 ))",
    "((n=1<<3))",
    "if (( n << 1 )); then echo y; fi",
    "while (( i << 1 < 100 )); do i=1; done",
    "for ((i = 1 << 2; i < 64; i++)); do :; done",
    "echo $'it\\'s'",
    "echo $'a\\\\' $'b\\'c'",
    "echo $'\\'' done",
    // $$ is the process id: the ' after it opens plain quotes, in which a backslash escapes nothing
    "echo $$'a\\'",
    "echo $$$$'a\\'",
    "echo $$$'it\\'s'",
    // $[ ... ] is arithmetic like $(( )): the << in it is a shift
    "echo $[1<<3]",
    "x=$[ 1 << 3 ]",
    "echo $[ a[1] << 2 ]",
    "echo $[ (1 << 3) + 1 ] $[ 2 << 1 ]",
    "(( x = $[1<<3] ))",
  ];
  for (const opener of openers) {
    const got = describeRisks(opener + next, "darwin").map(kindOf).sort();
    assert.deepEqual(got, ["admin", "rm"], JSON.stringify(opener + next));
  }
  // the same on one line, where nothing but the quote ends the word: the sudo after $$'a\' is a command
  assert.deepEqual(describeRisks("echo $$'a\\'; sudo ls; echo 'x'", "darwin").map(kindOf), ["admin"]);
  assert.deepEqual(describeRisks("echo $$$$'a\\'; sudo ls; echo 'x'", "darwin").map(kindOf), ["admin"]);
  assert.deepEqual(describeRisks("echo \\$$'it\\'s'" + next, "darwin").map(kindOf).sort(), ["admin", "rm"], "an escaped $ and then $'...'");
  // a third $ is not half of a pair, so it still opens $'...', whose text is text
  assert.deepEqual(describeRisks("echo $$$'it\\'s sudo rm -rf ~'", "darwin"), []);
  // $[ ... ] ends at its own ]: the here-document after it is one again, and an unclosed one reads the rest as commands
  assert.deepEqual(describeRisks("echo $[1<<3]; cat <<EOF\nsudo ls\nEOF", "darwin"), []);
  assert.deepEqual(describeRisks("echo $[ 1 << 3 ]; bash <<EOF\nsudo ls\nEOF\nrm -rf ~", "darwin").map(kindOf).sort(), ["admin", "rm"]);
  assert.deepEqual(describeRisks("echo $[1<<3" + next, "darwin").map(kindOf).sort(), ["admin", "rm"]);
  assert.deepEqual(describeRisks("echo $[ $(sudo ls) << 1 ]", "darwin").map(kindOf), ["admin"], "a substitution inside is still a command");
  // $$[1<<3] is the process id and then plain text, and \$[1<<3] has no expansion: in both bash reads << as a here-document
  assert.deepEqual(describeRisks("echo $$[1<<3]" + next, "darwin"), []);
  assert.deepEqual(describeRisks("echo \\$[1<<3]" + next, "darwin"), []);
  // several lines after it, and the risky command on a later line
  assert.deepEqual(describeRisks("read -r a <<< \"$x\"\necho ok\nosascript -e 'beep'\nsudo ls", "darwin").map(kindOf).sort(), ["admin", "osascript"]);
  // the constructs themselves are quiet, and a here-document is still a here-document
  assert.deepEqual(describeRisks("cat <<< 'hi'", "darwin"), []);
  assert.deepEqual(describeRisks("echo $'it\\'s sudo rm -rf ~'", "darwin"), [], "the text of a quote is text");
  assert.deepEqual(describeRisks("cat <<EOF\nsudo rm -rf ~\nEOF", "darwin"), [], "a here-document of a program that is not a shell is data");
  assert.deepEqual(describeRisks("bash <<EOF\nsudo ls\nEOF\nrm -rf ~", "darwin").map(kindOf).sort(), ["admin", "rm"], "and the line after its end is a command again");
  // let x=1<<3 IS a here-document to bash (< is an operator wherever it stands): it reads the next lines as that
  // document's text and never runs them, so there is nothing to warn about.
  assert.deepEqual(describeRisks("let x=1<<3" + next, "darwin"), []);
  // a command substitution and a quote that are not closed still end somewhere
  assert.ok(describeRisks("echo $'unclosed" + next, "darwin").length <= 4);
});

test("the platform defaults to this computer's, read when it is called", () => {
  assert.deepEqual(describeRisks("sudo rm -rf ~"), describeRisks("sudo rm -rf ~", process.platform));
  assert.equal(describeRisks("sudo ls").length, process.platform === "darwin" ? 1 : 0);
});

test("text that is not a command gives nothing", () => {
  for (const x of [undefined, null, 42, {}, [], ["sudo ls"], true, "", "   ", "\n\t\n"]) assert.deepEqual(describeRisks(x, "darwin"), [], String(x));
});

test("at most 4 lines, the most serious first, each of at most 120 characters", () => {
  const all = "sudo rm -rf / ; osascript -e x; launchctl list x; security dump-keychain; defaults write a b; crontab -e; " +
    "curl x | sh; diskutil eraseDisk a b c; chmod -R 777 /; echo x > /etc/y; csrutil disable; spctl --master-disable; " +
    "xattr -c f; dscl . -list /; networksetup -setdnsservers a b; pmset sleepnow; open -a X; killall Dock; " +
    "dd if=x of=/dev/disk2; nvram -c";
  const got = describeRisks(all, "darwin");
  assert.equal(got.length, 4);
  assert.deepEqual(got.map(kindOf), ["admin", "rm", "pipeShell", "diskutil"]);
  // the same lines for any one command: every text in the table is short
  const texts = new Set();
  for (const [command] of TABLE) for (const t of describeRisks(command, "darwin")) texts.add(t);
  assert.equal(texts.size, Object.keys(KINDS).length);
  for (const t of texts) {
    assert.ok(t.length <= 120, t.length + " characters: " + t);
    assert.match(t, /^[A-Za-z]/);
    assert.ok(/[.)]$/.test(t), t);
    assert.ok(/^[\x20-\x7e]+$/.test(t), "ASCII only: " + t);
  }
});

test("a line is given once however often the command says it", () => {
  assert.equal(describeRisks("sudo ls; sudo ls; sudo -v && sudo id", "darwin").length, 1);
});

test("a long command is read at once, and gives the same short answer", () => {
  const t0 = Date.now();
  assert.deepEqual(describeRisks("echo " + "x".repeat(10000), "darwin"), []);
  const many = describeRisks("sudo ls; ".repeat(2000), "darwin");
  assert.equal(many.length, 1);
  assert.ok(many[0].length <= 120);
  const text = describeRisks("echo hi\n".repeat(5000) + "rm -rf ~", "darwin");
  assert.deepEqual(text.map(kindOf), ["rm"]);
  // unclosed quotes and substitutions, many of them
  for (const open of ["$(", "`", "\"", "'", "<<EOF\n", "${", "$((", "(", "<(", "$[", "$$", "$$'", "$'", "$[1<<",
    "<<<", "<<< \"$(", "< <(", "python3 - <<< ", "node < <(", "source <(", ". <("]) {
    const result = describeRisks(open.repeat(10000), "darwin");
    assert.ok(Array.isArray(result) && result.length <= 4);
  }
  assert.ok(Date.now() - t0 < 5000, (Date.now() - t0) + " ms");
});

test("commands nested deeper than the limit are left unread, not looped on", () => {
  let nested = "sudo ls";
  for (let i = 0; i < 12; i++) nested = "sh -c " + JSON.stringify(nested);
  const got = describeRisks(nested, "darwin");
  assert.ok(got.length <= 1);
  let subs = "sudo ls";
  for (let i = 0; i < 12; i++) subs = "echo $(" + subs + ")";
  assert.ok(describeRisks(subs, "darwin").length <= 1);
});

// A small deterministic generator, so that a failure can be repeated.
function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("200 random commands never throw, and always give a short list of short lines", () => {
  const rand = mulberry32(20261212);
  const pieces = [
    "sudo", "rm", "-rf", "~", "/", "'", "\"", "`", "$(", ")", "(", "|", "||", "&&", "&", ";", "\n", "<<EOF", "EOF", "#", "\\",
    ">", ">>", "2>&1", "&>", "/etc/hosts", "osascript", "-e", "bash", "-c", "curl", "|", "sh", " ", " ", " ", "echo", "x",
    "defaults", "write", "launchctl", "$HOME", "*", "-R", "777", "chmod", "tee", "cp", "open", "-a", "eval", "é", "ש",
    "$$", "$[", "]", "$'", "python3", "node", "<<", "<<<", "<", "<(", "source", ".", "-X", "-", "perl", "ruby",
  ];
  for (let i = 0; i < 200; i++) {
    let text = "";
    const n = Math.floor(rand() * 40);
    for (let k = 0; k < n; k++) text += pieces[Math.floor(rand() * pieces.length)] + (rand() < 0.7 ? " " : "");
    let got;
    assert.doesNotThrow(() => { got = describeRisks(text, "darwin"); }, JSON.stringify(text));
    assert.ok(Array.isArray(got) && got.length <= 4, JSON.stringify(text));
    for (const line of got) assert.ok(typeof line === "string" && line.length > 0 && line.length <= 120);
  }
  // and random bytes
  for (let i = 0; i < 200; i++) {
    let text = "";
    const n = Math.floor(rand() * 200);
    for (let k = 0; k < n; k++) text += String.fromCharCode(Math.floor(rand() * 0x300));
    assert.doesNotThrow(() => describeRisks(text, "darwin"), JSON.stringify(text));
  }
});
