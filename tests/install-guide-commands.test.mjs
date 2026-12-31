import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const guide = readFileSync(new URL("../docs/INSTALL.md", import.meta.url), "utf8");
const mac = guide.split("## macOS install")[1].split("## Windows install")[0];
const windows = guide.split("## Windows install")[1];
const block = (section, heading) => section.split(heading)[1].match(/```bash\n([\s\S]*?)```/)[1];
// Every bash block of one step, up to the next heading of the same level.
const blocks = (section, heading) => [...section.split(heading)[1].split("\n### ")[0].matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).join("");

for (const [name, section, heading] of [
  ["macOS", mac, "### 3. Limit processes per pod"],
  ["WSL2", windows, "### 4. Limit processes per pod"],
]) test(`${name} provision script appends kubelet args through a drop-in (#70)`, () => {
  const script = block(section, heading);
  assert.match(script, /mkdir -p \/etc\/rancher\/k3s\/config\.yaml\.d/);
  assert.match(script, /cat > \/etc\/rancher\/k3s\/config\.yaml\.d\/wicked-pids\.yaml/);
  assert.match(script, /kubelet-arg\+:\n\s+- "pod-max-pids=4096"/);
  assert.doesNotMatch(script, />\s*\/etc\/rancher\/k3s\/config\.yaml(?:\s|$)/m);
});

for (const [step, heading, ...expected] of [
  [1, "### 1. Install the prerequisites", 'export PATH="/stub brew/node@22/bin:$PATH"', 'export PATH="/stub brew/python@3.12/libexec/bin:$PATH"'],
  // Each line prepends, so the last one added ends up first: ~/.local/bin, matching the export for this shell.
  [4, "### 4. Run the installer", 'export PATH="/stub npm/bin:$PATH"', 'export PATH="$HOME/.local/bin:$PATH"'],
]) test(`macOS step ${step} PATH prepend goes to ~/.zprofile and ~/.zshrc once each (#71)`, { skip: process.platform === "win32" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "wi-guide-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "brew"), `#!/bin/sh\nprintf '%s\\n' "/stub brew/$2"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "/stub npm"\n`, { mode: 0o755 });
  // Execute only the guide's assignments and startup-file loops, never its installs or sign-ins.
  const text = blocks(mac, heading);
  const assigns = text.split("\n").filter((line) => /^(PY312|NODE_BIN|NPM_BIN)=/.test(line));
  const loops = [...text.matchAll(/^for f in ~\/\.zprofile ~\/\.zshrc; do[\s\S]*?done$/gm)].map((m) => m[0]);
  assert.ok(loops.length > 0, "the step has a ~/.zprofile ~/.zshrc loop");
  assert.doesNotMatch(text, />> ~\/\.zprofile/, "no line appends to ~/.zprofile alone");
  assert.doesNotMatch(text, /\|\| echo /, "no bare echo append: it would glue onto a last line with no final newline");
  assert.doesNotMatch(text, /grep -qsF /, "the guard matches whole lines (grep -x)");
  const script = [...assigns, ...loops].join("\n");
  // Both files exist already and end without a newline: the guide's line must still land on its own line.
  writeFileSync(join(home, ".zprofile"), "# mine");
  writeFileSync(join(home, ".zshrc"), "fi");
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", `${script}\n${script}`], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, BASH_ENV: "/dev/null" }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const first = { ".zprofile": "# mine", ".zshrc": "fi" };
  for (const f of [".zprofile", ".zshrc"]) {
    const got = readFileSync(join(home, f), "utf8").split("\n").filter((line) => line.length > 0);
    assert.deepEqual(got, [first[f], ...expected], f);
  }
});

test("macOS explains zsh login shells and the non-login zshrc alternative (#71)", () => {
  assert.match(mac, /`~\/\.zprofile` is read by zsh[^.]*login shell/);
  assert.match(mac, /non-login zsh[\s\S]*~\/\.zshrc/);
});

test("WSL2 step 6 explains PATH before the block and exports it before serving (#71)", () => {
  const section = windows.split("### 6. Install and start")[1].split("### 7.")[0];
  assert.ok(section.indexOf("Ubuntu's own `~/.profile`") < section.indexOf("```bash"));
  assert.deepEqual(block(windows, "### 6. Install and start").trim().split("\n"), [
    'export PATH="$HOME/.local/bin:$(npm prefix -g)/bin:$PATH"',
    "npx -y wicked-installer@latest install wicked-crew wicked-interactive",
    "wicked-crew version",
    "wicked-crew serve",
  ]);
});

test("guide explains garden setup is for personal Claude Code sessions, not crew (#64)", () => {
  assert.match(guide, /"Run \/wicked-garden-core setup in Claude Code[^"]*"\. That step is for using Wicked Garden in your own Claude Code sessions; Wicked Crew doesn't need it\./);
});
