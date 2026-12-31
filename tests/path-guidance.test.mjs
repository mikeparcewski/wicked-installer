// path-guidance.test.mjs — the PATH line for wicked-estate, per install mode and shell.
//
// npm mode: the bins are in npm's global bin dir. Asset mode: the release archive layout,
// ~/.local/bin. When that dir is off PATH the installer prints the exact line for zsh, bash or
// fish; when it is on PATH it prints nothing. It never writes a shell file, never says
// "notarized" and makes no Finder or browser claim. The quarantine note appears only for the
// asset layout on macOS. HOME is a temp dir; every expected line is a literal. Requires
// `npm run build` first.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { pathFix } = await import("../dist/release-binary.js");
const skip = process.platform === "win32";
const { pathGuidance, shellPathLine, detectInstallMode, detectShell, bashLoginFile, npmGlobalBinDir, quarantineNote, verifyCommand, verifyExpected, npmGlobalPrefix } =
  await import("../dist/path-guidance.js");

const BAN = [/notariz/i, /finder/i, /browser/i];

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "path-guidance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  return { root, home };
}

function exe(dir, name) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, "#!/bin/sh\necho 'wicked-estate 0.40.1'\n");
  chmodSync(p, 0o755);
  return p;
}

/** Every path under `dir` with its type, size and content: the before/after file-tree evidence. */
function tree(dir, rel = "") {
  const out = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, r));
    if (st.isDirectory()) out.push(`d ${r}`, ...tree(dir, r));
    else out.push(`f ${r} ${st.size} ${readFileSync(join(dir, r), "utf8")}`);
  }
  return out;
}

// The zsh target file, kept out of the raw templates so ${...} is not read as interpolation.
const ZFILES = '"${ZDOTDIR:-$HOME}/.zprofile" "${ZDOTDIR:-$HOME}/.zshrc"';
const ZSH_HOME_LOCAL = String.raw`for f in ${ZFILES}; do grep -qsxF 'export PATH="$HOME/.local/bin:$PATH"' "$f" || printf '\n%s\n' 'export PATH="$HOME/.local/bin:$PATH"' >> "$f"; done`;
const BASH_HOME_LOCAL = String.raw`for f in ~/.bashrc ~/.profile; do grep -qsxF 'export PATH="$HOME/.local/bin:$PATH"' "$f" || printf '\n%s\n' 'export PATH="$HOME/.local/bin:$PATH"' >> "$f"; done`;
const FISH_HOME_LOCAL = String.raw`fish_add_path --prepend --move "$HOME/.local/bin"  # fish 3.2 or later`;
const HEAD_TAIL = "which is not on PATH in this shell. To put it first on PATH in new shells, run this once (it adds one line to your own startup files), then open a new terminal:";

test("shell lines: exact zsh, bash and fish text for a dir under HOME", { skip }, (t) => {
  const { home } = scratch(t);
  const dir = join(home, ".local", "bin");
  assert.equal(shellPathLine("zsh", dir, home), ZSH_HOME_LOCAL);
  assert.equal(shellPathLine("bash", dir, home), BASH_HOME_LOCAL);
  assert.equal(shellPathLine("fish", dir, home), FISH_HOME_LOCAL);
});

test("shell lines: a dir outside HOME is named literally; special characters are escaped", { skip }, () => {
  assert.equal(shellPathLine("zsh", "/opt/homebrew/bin", "/Users/u"),
    String.raw`for f in ${ZFILES}; do grep -qsxF 'export PATH="/opt/homebrew/bin:$PATH"' "$f" || printf '\n%s\n' 'export PATH="/opt/homebrew/bin:$PATH"' >> "$f"; done`);
  assert.equal(shellPathLine("fish", "/opt/my $dir", "/Users/u"), String.raw`fish_add_path --prepend --move "/opt/my \$dir"  # fish 3.2 or later`);
  assert.equal(shellPathLine("bash", "/opt/it's", "/nonexistent-home"),
    String.raw`for f in ~/.bashrc ~/.profile; do grep -qsxF 'export PATH="/opt/it'\''s:$PATH"' "$f" || printf '\n%s\n' 'export PATH="/opt/it'\''s:$PATH"' >> "$f"; done`);
});

test("bash: the login line goes to the login file bash actually reads", { skip }, (t) => {
  const { home } = scratch(t);
  // None exists: ~/.profile (bash reads it at login; a new ~/.bash_profile would hide a later ~/.profile).
  assert.equal(bashLoginFile(home), ".profile");
  writeFileSync(join(home, ".profile"), "# existing\n");
  assert.equal(bashLoginFile(home), ".profile");
  assert.match(shellPathLine("bash", join(home, ".local", "bin"), home), /~\/\.bashrc ~\/\.profile; do/);
  writeFileSync(join(home, ".bash_login"), "# existing\n");
  assert.equal(bashLoginFile(home), ".bash_login");
  writeFileSync(join(home, ".bash_profile"), "# existing\n");
  assert.equal(bashLoginFile(home), ".bash_profile");
});

test("detectShell: zsh, bash and fish from $SHELL; anything else is undefined", () => {
  assert.equal(detectShell({ SHELL: "/bin/zsh" }), "zsh");
  assert.equal(detectShell({ SHELL: "/opt/homebrew/bin/bash" }), "bash");
  assert.equal(detectShell({ SHELL: "/usr/local/bin/fish" }), "fish");
  assert.equal(detectShell({ SHELL: "/bin/tcsh" }), undefined);
  assert.equal(detectShell({}), undefined);
});

test("detectInstallMode: npm global bin dir first, then ~/.local/bin, else undefined", { skip }, (t) => {
  const { root, home } = scratch(t);
  const prefix = join(root, "npm-prefix");
  assert.equal(npmGlobalBinDir(prefix, "darwin"), join(prefix, "bin"));
  assert.equal(detectInstallMode("wicked-estate", { home, npmPrefix: prefix }), undefined);
  exe(join(home, ".local", "bin"), "wicked-estate");
  assert.deepEqual(detectInstallMode("wicked-estate", { home, npmPrefix: prefix }), { mode: "asset", binDir: join(home, ".local", "bin") });
  exe(join(prefix, "bin"), "wicked-estate");
  assert.deepEqual(detectInstallMode("wicked-estate", { home, npmPrefix: prefix }), { mode: "npm", binDir: join(prefix, "bin") });
});

for (const shell of ["zsh", "bash", "fish"]) {
  for (const platform of ["darwin", "linux"]) {
    test(`npm mode, ${shell}, ${platform}: off PATH prints the exact line and no quarantine note; on PATH prints nothing`, { skip }, (t) => {
      const { root, home } = scratch(t);
      const binDir = join(root, "npm-prefix", "bin");
      exe(binDir, "wicked-estate");
      const off = pathGuidance({ binary: "wicked-estate", mode: "npm", binDir, env: { PATH: "/usr/bin:/bin", SHELL: `/bin/${shell}` }, home, platform, version: "v0.40.1" });
      const expected = {
        zsh: `for f in ${ZFILES}; do grep -qsxF 'export PATH="${binDir}:$PATH"' "$f" || printf '\\n%s\\n' 'export PATH="${binDir}:$PATH"' >> "$f"; done`,
        bash: `for f in ~/.bashrc ~/.profile; do grep -qsxF 'export PATH="${binDir}:$PATH"' "$f" || printf '\\n%s\\n' 'export PATH="${binDir}:$PATH"' >> "$f"; done`,
        fish: `fish_add_path --prepend --move "${binDir}"  # fish 3.2 or later`,
      }[shell];
      assert.deepEqual(off, [
        `npm installed wicked-estate in its global bin dir ${binDir}, ${HEAD_TAIL}`,
        `  ${shell}: ${expected}`,
        "  verify in a new terminal: command -v wicked-estate && wicked-estate --version",
        `  expected output: ${binDir}/wicked-estate, then wicked-estate 0.40.1`,
      ]);
      assert.ok(!off.join("\n").includes("quarantine"));
      for (const re of BAN) assert.doesNotMatch(off.join("\n"), re);
      const on = pathGuidance({ binary: "wicked-estate", mode: "npm", binDir, env: { PATH: `/usr/bin:${binDir}:/bin`, SHELL: `/bin/${shell}` }, home, platform });
      assert.deepEqual(on, []);
    });

    test(`asset mode, ${shell}, ${platform}: ~/.local/bin off PATH prints the exact line; on PATH prints nothing`, { skip }, (t) => {
      const { home } = scratch(t);
      const binDir = join(home, ".local", "bin");
      exe(binDir, "wicked-estate");
      const off = pathGuidance({ binary: "wicked-estate", mode: "asset", binDir, env: { PATH: "/usr/bin:/bin", SHELL: `/bin/${shell}` }, home, platform });
      const expected = { zsh: ZSH_HOME_LOCAL, bash: BASH_HOME_LOCAL, fish: FISH_HOME_LOCAL }[shell];
      const head = [
        `wicked-estate is in ${binDir} (the release archive layout), ${HEAD_TAIL}`,
        `  ${shell}: ${expected}`,
        "  verify in a new terminal: command -v wicked-estate && wicked-estate --version",
        `  expected output: ${binDir}/wicked-estate, then the wicked-estate version line`,
      ];
      if (platform === "darwin") {
        assert.deepEqual(off.slice(0, 4), head);
        assert.equal(off.length, 5);
        assert.equal(off[4], quarantineNote(binDir, "wicked-estate", "darwin"));
        assert.match(off[4], /com\.apple\.quarantine/);
      } else {
        assert.deepEqual(off, head);
      }
      for (const re of BAN) assert.doesNotMatch(off.join("\n"), re);
      const on = pathGuidance({ binary: "wicked-estate", mode: "asset", binDir, env: { PATH: `${binDir}:/usr/bin:/bin`, SHELL: `/bin/${shell}` }, home, platform });
      assert.deepEqual(on, []);
    });
  }
}

test("unknown $SHELL: the lines for all three shells", { skip }, (t) => {
  const { home } = scratch(t);
  const binDir = join(home, ".local", "bin");
  const lines = pathGuidance({ binary: "wicked-estate", mode: "asset", binDir, env: { PATH: "/usr/bin", SHELL: "/bin/tcsh" }, home, platform: "linux" });
  assert.deepEqual(lines.slice(1, 4), [`  zsh: ${ZSH_HOME_LOCAL}`, `  bash: ${BASH_HOME_LOCAL}`, `  fish: ${FISH_HOME_LOCAL}`]);
  assert.equal(lines[4], "  verify in a new terminal: command -v wicked-estate && wicked-estate --version");
});

test("no shell file is written: the scratch HOME file tree is identical before and after", { skip }, (t) => {
  const { root, home } = scratch(t);
  writeFileSync(join(home, ".profile"), "# existing profile\n");
  writeFileSync(join(home, ".zshrc"), "# existing zshrc\n");
  exe(join(home, ".local", "bin"), "wicked-estate");
  const npmBin = join(root, "npm-prefix", "bin");
  exe(npmBin, "wicked-estate");
  const before = tree(home);
  for (const shell of ["zsh", "bash", "fish", undefined]) {
    for (const platform of ["darwin", "linux"]) {
      pathGuidance({ binary: "wicked-estate", mode: "asset", binDir: join(home, ".local", "bin"), env: { PATH: "/usr/bin", HOME: home }, home, platform, shell });
      pathGuidance({ binary: "wicked-estate", mode: "npm", binDir: npmBin, env: { PATH: "/usr/bin", HOME: home }, home, platform, shell });
      detectInstallMode("wicked-estate", { home, npmPrefix: join(root, "npm-prefix"), platform });
      pathFix(join(home, ".local", "bin"), platform, { env: { HOME: home, ...(shell ? { SHELL: `/bin/${shell}` } : {}) }, home, binary: "uv" });
    }
  }
  assert.deepEqual(tree(home), before);
  for (const rc of [".zshenv", ".zprofile", ".bashrc", ".bash_profile", ".bash_login", ".config"]) {
    assert.ok(!before.some((l) => l.startsWith(`f ${rc}`) || l.startsWith(`d ${rc}`)), `${rc} must not exist`);
  }
});

test("the shipped guidance text never says notarized and makes no Finder or browser claim", () => {
  for (const f of ["path-guidance.js", "release-binary.js", "readiness.js"]) {
    // browser_download_url is the GitHub API's asset field name, not text shown to anyone.
    const src = readFileSync(join(ROOT, "dist", f), "utf8").replaceAll("browser_download_url", "");
    for (const re of BAN) assert.doesNotMatch(src, re, `${f} matches ${re}`);
  }
});

test("verification: the command and its expected output, version with or without a leading v", () => {
  assert.equal(verifyCommand("wicked-estate"), "command -v wicked-estate && wicked-estate --version");
  assert.equal(verifyExpected("wicked-estate", "/opt/homebrew/bin", "v0.40.1"), "/opt/homebrew/bin/wicked-estate, then wicked-estate 0.40.1");
  assert.equal(verifyExpected("wicked-estate", "/opt/homebrew/bin", "0.40.1"), "/opt/homebrew/bin/wicked-estate, then wicked-estate 0.40.1");
  assert.equal(verifyExpected("wicked-estate", "/opt/homebrew/bin"), "/opt/homebrew/bin/wicked-estate, then the wicked-estate version line");
});

test("npmGlobalPrefix: npm's own env answer wins; with spawning off (dry run) and no env answer it is undefined", () => {
  assert.equal(npmGlobalPrefix({ npm_config_prefix: "/opt/np" }, "darwin"), "/opt/np");
  assert.equal(npmGlobalPrefix({ NPM_CONFIG_PREFIX: "/opt/np2" }, "linux", false), "/opt/np2");
  assert.equal(npmGlobalPrefix({ PATH: "" }, "darwin", false), undefined);
});

// --- an OLDER copy earlier on PATH: the printed line must make the new one win --------------------

import { existsSync as exists } from "node:fs";
import { spawnSync as run } from "node:child_process";

function fakeVersion(dir, version) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "wicked-estate");
  writeFileSync(p, `#!/bin/sh\necho 'wicked-estate ${version}'\n`);
  chmodSync(p, 0o755);
}

for (const [shell, bin] of [["zsh", "/bin/zsh"], ["bash", "/bin/bash"]]) {
  for (const mode of ["npm", "asset"]) {
    test(`older install earlier on PATH, ${mode} mode, ${shell}: after the printed line the new one wins in -l and -i; plain -c keeps the old one`, { skip: skip || !exists(bin) }, (t) => {
      const { root, home } = scratch(t);
      const sys = join(root, "sys", "usr", "local", "bin"); // system-like, inside the temp dir only
      fakeVersion(sys, "0.30.0");
      const binDir = mode === "npm" ? join(root, "npm-prefix", "bin") : join(home, ".local", "bin");
      fakeVersion(binDir, "0.40.1");
      const startPath = `${sys}:/usr/bin:/bin`;
      const env = { HOME: home, PATH: startPath, TERM: "dumb", SHELL: bin };
      const lines = pathGuidance({ binary: "wicked-estate", mode, binDir, env, home, platform: process.platform, version: "0.40.1" });
      const add = lines.find((l) => l.startsWith(`  ${shell}: `)).slice(`  ${shell}: `.length);
      const verify = lines.find((l) => l.startsWith("  verify in a new terminal: ")).slice("  verify in a new terminal: ".length);
      const expected = lines.find((l) => l.startsWith("  expected output: ")).slice("  expected output: ".length);
      assert.equal(expected, `${binDir}/wicked-estate, then wicked-estate 0.40.1`);
      // stdin is /dev/null: bash sources ~/.bashrc even for -c when stdin is a socket (its rshd/sshd
      // rule), and node's default stdin pipe is a socketpair.
      const sh = (flags, cmd) => run(bin, [...flags, "-c", cmd], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 }).stdout.trim().split("\n").filter((l) => l.length > 0 && !/^bash-[\d.]+\$ ?$/.test(l));
      // Before: the old copy wins everywhere.
      assert.deepEqual(sh(["-l"], verify), [`${sys}/wicked-estate`, "wicked-estate 0.30.0"]);
      assert.equal(run(bin, ["-c", add], { env, encoding: "utf8" }).status, 0);
      for (const flags of [["-l"], ["-i"]]) {
        assert.deepEqual(sh(flags, verify), [`${binDir}/wicked-estate`, "wicked-estate 0.40.1"], `${shell} ${flags.join(" ")}`);
      }
      // Non-interactive, non-login: no startup file is read, so the inherited PATH (old first) stands.
      assert.deepEqual(sh([], verify), [`${sys}/wicked-estate`, "wicked-estate 0.30.0"]);
      // Applying the line again adds nothing.
      const files = shell === "zsh" ? [".zprofile", ".zshrc"] : [".bashrc", ".profile"];
      const before = files.map((f) => readFileSync(join(home, f), "utf8"));
      assert.equal(run(bin, ["-c", add], { env, encoding: "utf8" }).status, 0);
      assert.deepEqual(files.map((f) => readFileSync(join(home, f), "utf8")), before);
      for (const f of files) assert.equal(readFileSync(join(home, f), "utf8").trim().split("\n").length, 1, f);
    });
  }
}

test("fish: a backtick in the dir stays literal (fish does not escape it); sh still escapes it", () => {
  assert.equal(shellPathLine("fish", "/opt/a`b", "/h"), 'fish_add_path --prepend --move "/opt/a`b"  # fish 3.2 or later');
  assert.match(shellPathLine("zsh", "/opt/a`b", "/h"), /export PATH="\/opt\/a\\`b:\$PATH"/);
});

// --- a startup file with no final newline: the line must land on a line of its own ----------------

for (const [shell, bin, file, tail, check] of [
  ["bash", "/bin/bash", ".bashrc", 'if [ -n "$PS1" ]; then\n  :\nfi', ["/bin/bash", "-n"]],
  ["zsh", "/bin/zsh", ".zshrc", 'alias ll="ls -l"', ["/bin/zsh", "-n"]],
]) {
  test(`${shell}: ${file} with no final newline gets a separate prepend line; a re-run adds nothing; ${check.join(" ")} passes`, { skip: skip || !exists(bin) }, (t) => {
    const { root, home } = scratch(t);
    const binDir = join(root, "npm-prefix", "bin");
    fakeVersion(binDir, "0.40.1");
    const sys = join(root, "sys", "usr", "local", "bin");
    fakeVersion(sys, "0.30.0");
    const rc = join(home, file);
    writeFileSync(rc, tail); // no final newline
    const add = shellPathLine(shell, binDir, home);
    const env = { HOME: home, PATH: `${sys}:/usr/bin:/bin`, TERM: "dumb" };
    assert.equal(run(bin, ["-c", add], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status, 0);
    const exportLine = `export PATH="${binDir}:$PATH"`;
    assert.equal(readFileSync(rc, "utf8"), `${tail}\n${exportLine}\n`);
    const syntax = run(check[0], [check[1], rc], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
    // Re-run: unchanged.
    assert.equal(run(bin, ["-c", add], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status, 0);
    assert.equal(readFileSync(rc, "utf8"), `${tail}\n${exportLine}\n`);
    // The new copy wins in an interactive shell, with no syntax error.
    const r = run(bin, ["-i", "-c", "command -v wicked-estate && wicked-estate --version"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
    assert.deepEqual(r.stdout.trim().split("\n").filter((l) => l && !/^bash-[\d.]+\$ ?$/.test(l)), [`${binDir}/wicked-estate`, "wicked-estate 0.40.1"]);
    assert.doesNotMatch(r.stderr, /syntax error|parse error/);
  });

  test(`${shell}: a line glued onto other text (left by an older echo append) does not satisfy the whole-line guard`, { skip: skip || !exists(bin) }, (t) => {
    const { root, home } = scratch(t);
    const binDir = join(root, "npm-prefix", "bin");
    const rc = join(home, file);
    const exportLine = `export PATH="${binDir}:$PATH"`;
    writeFileSync(rc, `fi${exportLine}\n`);
    const add = shellPathLine(shell, binDir, home);
    assert.equal(run(bin, ["-c", add], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status, 0);
    assert.equal(readFileSync(rc, "utf8"), `fi${exportLine}\n\n${exportLine}\n`);
  });
}

test("a file that already ends in a newline gets one blank line, then the prepend line, once", { skip: skip || !exists("/bin/bash") }, (t) => {
  const { home } = scratch(t);
  writeFileSync(join(home, ".bashrc"), "# mine\n");
  const add = shellPathLine("bash", "/opt/x/bin", home);
  for (let i = 0; i < 2; i++) run("/bin/bash", ["-c", add], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore" });
  assert.equal(readFileSync(join(home, ".bashrc"), "utf8"), '# mine\n\nexport PATH="/opt/x/bin:$PATH"\n');
  assert.equal(readFileSync(join(home, ".profile"), "utf8"), '\nexport PATH="/opt/x/bin:$PATH"\n');
});
