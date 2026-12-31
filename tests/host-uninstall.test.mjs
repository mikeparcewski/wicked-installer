import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// wicked-installer#113: uninstall removes a recorded skill dir only while it has the digest the installer recorded. The
// markers below are written as #100's writer writes them: skillDigests from the shipped dirDigest (src/kept-skills.ts
// digestsFor, called by each script's writeInstallMarker).
const { dirDigest, pathDigest } = await import("../dist/kept-skills.js");
const hosts = { codex: ".codex", opencode: ".config/opencode", pi: ".pi/agent", antigravity: ".gemini" };
const cleanKeys = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_HOME", "PI_CODING_AGENT_DIR", "OPENCODE_CONFIG", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "WICKED_CLAUDE_BIN"];
function world() {
  const home = mkdtempSync(join(tmpdir(), "wicked-uninstall-"));
  const bin = join(home, "bin"); mkdirSync(bin);
  const w = { home, bin };
  stub(w, "codex", `'${join(ROOT, "tests/codex-stub.mjs")}' "$@"`);
  return w;
}
function run(w, cli, args, extra = {}) {
  const env = { ...process.env, HOME: w.home, USERPROFILE: w.home, PATH: `${w.bin}:/usr/bin:/bin`, NO_COLOR: "1", FORCE_COLOR: "0" };
  for (const key of cleanKeys) delete env[key];
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, [join(ROOT, "dist", cli === "central" ? "index.js" : `install-${cli}.js`), ...args], { env, cwd: w.home, encoding: "utf8", timeout: 60000 });
  r.out = `${r.stdout}${r.stderr}`;
  return r;
}
function json(r) { assert.ok(r.stdout.trim(), r.out); return JSON.parse(r.stdout); }
function marker(w, cli, products) {
  const home = join(w.home, hosts[cli]);
  const file = join(home, "wicked-installer", `${cli}-install.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ products }));
  const m = { home, file, skills: join(home, ...(cli === "antigravity" ? ["config", "skills"] : ["skills"])) };
  // Call once the skill dirs exist: records each recorded plain dir's digest, as the install did when it wrote it.
  m.digest = () => {
    for (const p of products) {
      // wicked-installer#115: a hook adapter (Pi extensions/, OpenCode plugins/) is recorded with its digest too.
      for (const rel of [["extensions", `${p.id}.ts`], ["extensions", `${p.id}-hooks`], ["plugins", `${p.id}.ts`], ["plugins", `${p.id}-hooks`]]) {
        if (rel[0] !== (cli === "pi" ? "extensions" : cli === "opencode" ? "plugins" : "")) continue;
        const abs = join(home, ...rel);
        if (existsSync(abs)) p.assetDigests = { ...(p.assetDigests ?? {}), [rel.join("/")]: pathDigest(abs) };
      }
      if (!Array.isArray(p.skills)) continue;
      p.skillDigests = {};
      for (const name of p.skills) {
        const dir = join(m.skills, name);
        try { if (lstatSync(dir).isDirectory()) p.skillDigests[name] = dirDigest(dir); } catch { /* absent or odd: no digest */ }
      }
    }
    writeFileSync(file, JSON.stringify({ products }));
  };
  return m;
}
function skill(base, name, frontmatter = name) {
  mkdirSync(join(base, name), { recursive: true });
  writeFileSync(join(base, name, "SKILL.md"), `---\nname: ${frontmatter}\n---\n`);
}
function stub(w, name, body) {
  const p = join(w.bin, name);
  writeFileSync(p, `#!/bin/sh\nexec '${process.execPath}' ${body}\n`); chmodSync(p, 0o755);
}
const entry = (id, skills = []) => ({ id, skills, assets: { skills: skills.length, hooks: 1 } });
for (const cli of Object.keys(hosts)) {
  test(`uninstall ${cli}: recorded assets only, dry run, named selection, and absent marker`, () => {
    const w = world();
    try {
      const m = marker(w, cli, [entry("wicked-garden", ["wicked-garden-one", "linked", "changed", "file", "../escape", ".hidden", "linked-header", "directory-header", "missing-header"]), entry("wicked-estate", ["wicked-estate-two"])]);
      skill(m.skills, "wicked-garden-one"); skill(m.skills, "wicked-estate-two"); skill(m.skills, "foreign"); skill(m.skills, "changed", "different");
      writeFileSync(join(m.skills, "file"), "keep");
      const outside = join(w.home, "outside"); skill(outside, "linked"); symlinkSync(join(outside, "linked"), join(m.skills, "linked"));
      skill(outside, "linked-header");
      mkdirSync(join(m.skills, "linked-header"));
      symlinkSync(join(outside, "linked-header", "SKILL.md"), join(m.skills, "linked-header", "SKILL.md"));
      mkdirSync(join(m.skills, "directory-header", "SKILL.md"), { recursive: true });
      mkdirSync(join(m.skills, "missing-header"));
      const adapter = cli === "opencode" ? "plugins" : cli === "pi" ? "extensions" : undefined;
      if (adapter) {
        mkdirSync(join(m.home, adapter, "wicked-garden-hooks"), { recursive: true });
        writeFileSync(join(m.home, adapter, "wicked-garden.ts"), "adapter");
      }
      m.digest();
      const before = readFileSync(m.file, "utf8");
      let r = run(w, cli, ["--json", "--dry-run", "uninstall", "--all"]);
      assert.equal(r.status, 0, r.out); assert.equal(readFileSync(m.file, "utf8"), before); assert.ok(existsSync(join(m.skills, "wicked-garden-one")));
      assert.match(JSON.stringify(json(r)), /would remove/);
      r = run(w, cli, ["--json", "uninstall", "wicked-garden"]);
      assert.equal(r.status, 0, r.out); assert.ok(!existsSync(join(m.skills, "wicked-garden-one"))); assert.ok(existsSync(join(m.skills, "wicked-estate-two")));
      assert.deepEqual(JSON.parse(readFileSync(m.file, "utf8")).products.map(p => p.id), ["wicked-estate"]);
      assert.ok(lstatSync(join(m.skills, "linked")).isSymbolicLink()); assert.ok(existsSync(join(m.skills, "foreign"))); assert.ok(existsSync(join(m.skills, "changed"))); assert.ok(existsSync(join(m.skills, "file")));
      assert.match(JSON.stringify(json(r)), /changed by hand; left in place/);
      assert.ok(json(r).reports[0].removed.includes(join(m.skills, "wicked-garden-one")), "JSON retains full removed paths");
      assert.ok(lstatSync(join(m.skills, "linked-header", "SKILL.md")).isSymbolicLink());
      assert.ok(lstatSync(join(m.skills, "directory-header", "SKILL.md")).isDirectory());
      assert.ok(existsSync(join(m.skills, "missing-header")));
      if (adapter) { assert.ok(!existsSync(join(m.home, adapter, "wicked-garden.ts"))); assert.ok(!existsSync(join(m.home, adapter, "wicked-garden-hooks"))); }
      r = run(w, cli, ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out); assert.ok(!existsSync(m.file)); assert.ok(!existsSync(dirname(m.file)));
      r = run(w, cli, ["uninstall", "--all", "--json"]); assert.equal(r.status, 2, r.out); assert.deepEqual(json(r).reports, []);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  });
  test(`uninstall ${cli}: legacy heuristic and malformed marker fail closed`, () => {
    const w = world();
    try {
      const m = marker(w, cli, [{ id: "wicked-garden", assets: { skills: 1 } }]);
      skill(m.skills, "wicked-garden-old"); skill(m.skills, "wicked-garden-changed", "foreign"); skill(m.skills, "foreign");
      let r = run(w, cli, ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out); assert.equal(json(r).reports[0].heuristic, true); assert.ok(!existsSync(join(m.skills, "wicked-garden-old"))); assert.ok(existsSync(join(m.skills, "wicked-garden-changed")));
      // #113: a name-prefix guess has no digest, so the dir is kept aside, never deleted.
      const kept = readdirSync(join(m.home, "wicked-installer", "kept-skills"));
      assert.equal(kept.filter((d) => d.startsWith("wicked-garden-old-")).length, 1, kept.join(", "));
      assert.deepEqual(json(r).reports[0].removed, []);
      for (const body of ['{bad', '{"products":{}}']) {
        mkdirSync(dirname(m.file), { recursive: true }); writeFileSync(m.file, body);
        r = run(w, cli, ["uninstall", "--all", "--json"]); assert.equal(r.status, 1, r.out); assert.ok(r.out.includes(m.file), r.out); assert.equal(readFileSync(m.file, "utf8"), body);
      }
      marker(w, cli, [entry("wicked-garden")]);
      r = run(w, cli, ["uninstall", "unknown", "--json"]); assert.equal(r.status, 1, r.out); assert.ok(existsSync(m.file));
      r = run(w, cli, ["uninstall", "wicked-bus", "--json"]); assert.equal(r.status, 0, r.out); assert.equal(json(r).reports[0].skipped, true);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  });
}

test("uninstall codex: plugin removal respects marketplace ownership and remaining users", () => {
  for (const [owned, shared] of [[true, false], [false, false], [true, true]]) {
    const w = world();
    try {
      const m = marker(w, "codex", [{ ...entry("wicked-garden"), codexPlugin: { pluginId: "wicked-garden@wicked-garden", marketplace: "wicked-garden", addedByInstaller: owned } }]);
      stub(w, "codex", `'${join(ROOT, "tests/codex-stub.mjs")}' "$@"`);
      writeFileSync(join(m.home, "stub-state.json"), JSON.stringify({ marketplaces: { "wicked-garden": { sourceType: "github", source: "acme/garden" } }, plugins: { "wicked-garden@wicked-garden": { version: "1" } } }));
      if (shared) {
        const body = JSON.parse(readFileSync(m.file, "utf8"));
        body.products.push({ ...entry("wicked-bus"), codexPlugin: { pluginId: "wicked-bus@wicked-garden", marketplace: "wicked-garden", addedByInstaller: false } });
        writeFileSync(m.file, JSON.stringify(body));
      }
      const log = join(w.home, "calls");
      const before = readFileSync(m.file, "utf8");
      const dry = run(w, "codex", ["uninstall", "wicked-garden", "--dry-run", "--json"], { CODEX_STUB_LOG: log });
      assert.equal(dry.status, 0, dry.out); assert.equal(readFileSync(m.file, "utf8"), before);
      assert.ok(readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).every(c => !c.argv.includes("remove")));
      const failure = run(w, "codex", ["uninstall", "wicked-garden", "--json"], { CODEX_STUB_LOG: log, CODEX_STUB_FAIL: "plugin-remove" });
      assert.equal(failure.status, 1, failure.out);
      assert.match(JSON.parse(readFileSync(m.file, "utf8")).products.find(p => p.id === "wicked-garden").lastFailure.message, /plugin remove/);
      writeFileSync(log, "");
      const r = run(w, "codex", ["uninstall", "wicked-garden", "--json"], { CODEX_STUB_LOG: log }); assert.equal(r.status, 0, r.out);
      const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse); assert.ok(calls.every(c => c.home === m.home));
      const mutations = calls.filter(c => c.argv.includes("remove")).map(c => c.argv);
      assert.deepEqual(mutations, [["plugin", "remove", "wicked-garden@wicked-garden"], ...(owned && !shared ? [["plugin", "marketplace", "remove", "wicked-garden"]] : [])]);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("uninstall opencode: removes only a direct product binary registration", () => {
  for (const command of ["wicked-estate-mcp", "user-wrapper"]) {
    const w = world();
    try {
      const m = marker(w, "opencode", [entry("wicked-estate")]);
      const file = join(m.home, "opencode.json");
      const original = "// user config comment\n" + JSON.stringify({ mcp: { servers: { "wicked-estate": { type: "local", command: [`/bin/${command}`] } } }, skills: { paths: [m.skills] } });
      writeFileSync(file, original);
      const r = run(w, "opencode", ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out);
      const after = readFileSync(file, "utf8");
      if (command === "user-wrapper") {
        assert.equal(after, original);
        assert.doesNotMatch(json(r).reports[0].message, /comments dropped/);
      } else {
        assert.equal(JSON.parse(after).mcp.servers["wicked-estate"], undefined);
        assert.deepEqual(JSON.parse(after).skills.paths, [m.skills]);
        assert.doesNotMatch(after, /user config comment/);
        assert.match(json(r).reports[0].message, /opencode\.json rewritten as JSON; JSONC comments dropped/);
      }
      assert.match(JSON.stringify(json(r)), command === "user-wrapper" ? /manual/ : /skills.paths/);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("central uninstall: human output has host headers, report statuses and path counts", () => {
  const w = world();
  try {
    const names = ["wicked-garden-one", "wicked-garden-two", "wicked-garden-three"];
    const m = marker(w, "pi", [entry("wicked-garden", names)]);
    for (const name of names) skill(m.skills, name);
    m.digest();
    const r = run(w, "central", ["uninstall", "wicked-garden", "wicked-estate", "--cli", "pi"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^pi:\n  \[ok\] wicked-garden: uninstalled from Pi\n    removed 3 path\(s\)\n/m);
    assert.match(r.stdout, /^    Binaries are machine-scoped and shared across CLIs; left in place\.$/m);
    assert.match(r.stdout, /^  \[skipped\] wicked-estate: not installed on Pi\n    removed 0 path\(s\)$/m);
    assert.ok(!r.stdout.includes(m.skills), "human output omits the removed path list");
    for (const name of names) assert.ok(!r.stdout.includes(name));
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("central uninstall (#113): an edited recorded skill dir is kept aside and the output says where", () => {
  const w = world();
  try {
    const names = ["wicked-garden-one", "wicked-garden-two"];
    const m = marker(w, "pi", [entry("wicked-garden", names)]);
    for (const name of names) skill(m.skills, name);
    m.digest();
    writeFileSync(join(m.skills, "wicked-garden-one", "SKILL.md"), "---\nname: wicked-garden-one\n---\nMY OWN EDIT\n");
    const r = run(w, "central", ["uninstall", "wicked-garden", "--cli", "pi"]);
    assert.equal(r.status, 0, r.out);
    const keptDir = join(m.home, "wicked-installer", "kept-skills");
    const kept = readdirSync(keptDir);
    assert.equal(kept.length, 1, kept.join(", "));
    assert.equal(readFileSync(join(keptDir, kept[0], "SKILL.md"), "utf8"), "---\nname: wicked-garden-one\n---\nMY OWN EDIT\n");
    assert.ok(!existsSync(join(m.skills, "wicked-garden-two")), "the unedited dir is removed");
    assert.match(r.stdout, /removed 1 path\(s\)/);
    assert.ok(r.stdout.includes(join(keptDir, kept[0])), r.stdout);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("uninstall codex: failed CLI output is capped at 300 characters and the entry is kept", () => {
  const w = world();
  try {
    const m = marker(w, "codex", [{ ...entry("wicked-garden"), codexPlugin: { pluginId: "wicked-garden@wicked-garden", marketplace: "wicked-garden", addedByInstaller: false } }]);
    const cliStub = join(w.home, "noisy-codex.mjs");
    writeFileSync(cliStub, `
      if (process.argv[3] === "list") console.log(JSON.stringify({ installed: [{ pluginId: "wicked-garden@wicked-garden" }] }));
      else { console.error("x".repeat(1000) + "omitted-tail"); process.exitCode = 1; }
    `);
    stub(w, "codex", `'${cliStub}' "$@"`);
    const r = run(w, "codex", ["uninstall", "--all", "--json"]);
    assert.equal(r.status, 1, r.out);
    const report = json(r).reports[0];
    assert.equal(report.message, `wicked-garden: codex plugin remove wicked-garden@wicked-garden failed: ${"x".repeat(300)}`);
    assert.doesNotMatch(r.out, /omitted-tail/);
    assert.equal(JSON.parse(readFileSync(m.file, "utf8")).products[0].lastFailure.message, report.message);
    const human = run(w, "central", ["uninstall", "--all", "--cli", "codex"]);
    assert.equal(human.status, 1, human.out);
    assert.match(human.stdout, /^codex:\n  \[failed\] wicked-garden: codex plugin remove .*\n    removed 0 path\(s\)$/m);
    assert.doesNotMatch(human.out, /omitted-tail/);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("central uninstall: dispatches all hosts and unregisters the Claude plugin with its config pinned", () => {
  const w = world();
  try {
    for (const cli of ["codex", "pi"]) { const m = marker(w, cli, [entry("wicked-garden", ["wicked-garden-one"])]); skill(m.skills, "wicked-garden-one"); m.digest(); }
    const cfg = join(w.home, ".claude"); mkdirSync(join(cfg, "plugins"), { recursive: true });
    writeFileSync(join(cfg, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "wicked-garden@wicked-garden": [{ scope: "user", version: "1", installPath: join(cfg, "plugins/cache/wicked-garden/wicked-garden/1") }] } }));
    const log = join(w.home, "claude.log");
    stub(w, "claude", `'${join(ROOT, "tests/claude-stub.mjs")}' "$@"`);
    const r = run(w, "central", ["uninstall", "--all", "--json"], { CLAUDE_STUB_LOG: log }); assert.equal(r.status, 0, r.out);
    const result = json(r); assert.equal(result.verb, "uninstall"); assert.equal(result.hosts.length, 5);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(calls.some(c => c.configDir === cfg && JSON.stringify(c.argv) === JSON.stringify(["plugin", "uninstall", "wicked-garden@wicked-garden"])));
    for (const cli of ["codex", "pi"]) assert.ok(!existsSync(join(w.home, hosts[cli], "skills/wicked-garden-one")));
    const empty = run(w, "central", ["uninstall"]); assert.equal(empty.status, 1, empty.out); assert.match(empty.out, /Usage:/);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

// installer#131: install without the Claude Code CLI writes plugins/<id> and registers nothing.
test("central uninstall: a bare plugin copy is named and left in place, never reported as nothing installed", () => {
  const w = world();
  try {
    const copy = join(w.home, ".claude", "plugins", "wicked-garden");
    mkdirSync(join(copy, ".claude-plugin"), { recursive: true });
    writeFileSync(join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "wicked-garden", version: "1.2.3" }));
    const args = ["uninstall", "wicked-garden", "--cli=claude", "--claude-home", join(w.home, ".claude")];
    const first = run(w, "central", [...args, "--json"]); assert.equal(first.status, 0, first.out);
    const [report] = json(first).hosts[0].reports;
    assert.match(report.message, /not registered with Claude Code .*, but a bare copy is left$/);
    assert.deepEqual(report.removed, []);
    assert.deepEqual(report.notes, [`a bare copy is left at ${copy}; Claude Code does not load it. The installer cannot tell who put it there; delete that folder to remove it`]);
    const human = run(w, "central", args);
    assert.ok(human.stdout.includes(`a bare copy is left at ${copy}`), human.out);
    assert.ok(existsSync(join(copy, ".claude-plugin", "plugin.json")), "the copy is not deleted");
    rmSync(copy, { recursive: true });
    const [gone] = json(run(w, "central", [...args, "--json"])).hosts[0].reports;
    assert.match(gone.message, /: not installed on Claude Code /);
    assert.deepEqual(gone.notes, []);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("uninstall codex: MCP removal requires a direct config entry and preserves plugin launchers", () => {
  for (const mode of ["config", "launcher", "plugin"]) {
    const w = world();
    try {
      const m = marker(w, "codex", [entry("wicked-estate")]);
      const log = join(w.home, "calls");
      const command = mode === "launcher" ? "wicked-garden" : "/bin/wicked-estate-mcp.exe";
      if (mode === "plugin") {
        const payload = join(w.home, "payload"); mkdirSync(join(payload, ".codex-plugin"), { recursive: true });
        writeFileSync(join(payload, ".codex-plugin/mcp.json"), JSON.stringify({ mcpServers: { "wicked-estate": { command } } }));
        writeFileSync(join(m.home, "stub-state.json"), JSON.stringify({ marketplaces: {}, plugins: { other: { path: payload } } }));
      } else writeFileSync(join(m.home, "config.toml"), `[mcp_servers.wicked-estate]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(mode === "launcher" ? ["run", "scripts/estate_mcp.mjs"] : [])}\n`);
      const r = run(w, "codex", ["uninstall", "--all", "--json"], { CODEX_STUB_LOG: log }); assert.equal(r.status, 0, r.out);
      const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
      assert.equal(calls.some(c => c.argv[0] === "mcp" && c.argv[1] === "remove"), mode === "config", mode);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

// wicked-installer#117: an MCP entry a person customized (env, timeouts, other keys beyond what the installer writes) is
// never dropped silently. Uninstall still removes the server (that is what it is asked to do), after keeping a copy of
// the entry in <home>/wicked-installer/kept-skills/ (mode 0600: an env can hold a secret) and reporting where.
const keptIn = (home) => { const d = join(home, "wicked-installer", "kept-skills"); return existsSync(d) ? readdirSync(d).map((n) => join(d, n)) : []; };

test("uninstall codex (#117): a customized MCP entry is removed after a copy is kept; a plain one leaves no copy", () => {
  for (const custom of [true, false]) {
    const w = world();
    try {
      const m = marker(w, "codex", [entry("wicked-estate")]);
      const config = join(m.home, "config.toml");
      writeFileSync(config, `[mcp_servers.wicked-estate]\ncommand = "/bin/wicked-estate-mcp"\n${custom ? 'startup_timeout_sec = 45\n\n[mcp_servers.wicked-estate.env]\nESTATE_TOKEN = "kept-test-value"\n' : ""}`);
      const r = run(w, "codex", ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(readFileSync(config, "utf8"), /mcp_servers\.wicked-estate/, "the server is removed");
      const kept = keptIn(m.home);
      if (!custom) { assert.deepEqual(kept, []); continue; }
      assert.equal(kept.length, 1, r.out);
      const text = readFileSync(kept[0], "utf8");
      assert.match(text, /ESTATE_TOKEN = "kept-test-value"/); // ggignore: a made-up test value
      assert.match(text, /startup_timeout_sec = 45/);
      assert.equal(lstatSync(kept[0]).mode & 0o777, 0o600);
      const actions = (json(r).reports[0].actions ?? []).filter((a) => a.kind === "collision-moved");
      assert.equal(actions.length, 1, r.stdout);
      assert.ok(actions[0].detail.includes(kept[0]), actions[0].detail);
      assert.ok(r.stderr.includes(kept[0]), "the kept path is on stderr");
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("uninstall opencode (#117): a customized MCP entry is removed after a copy is kept; a plain one leaves no copy", () => {
  for (const custom of [true, false]) {
    const w = world();
    try {
      const m = marker(w, "opencode", [entry("wicked-estate")]);
      const file = join(m.home, "opencode.json");
      const server = { type: "local", command: ["/bin/wicked-estate-mcp"], ...(custom ? { environment: { ESTATE_TOKEN: "kept-test-value" }, timeout: 9000 } : {}) }; // ggignore: a made-up test value
      writeFileSync(file, JSON.stringify({ mcp: { "wicked-estate": server } }));
      const r = run(w, "opencode", ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).mcp["wicked-estate"], undefined, "the server is removed");
      const kept = keptIn(m.home);
      if (!custom) { assert.deepEqual(kept, []); continue; }
      assert.equal(kept.length, 1, r.out);
      assert.deepEqual(JSON.parse(readFileSync(kept[0], "utf8")), server);
      assert.equal(lstatSync(kept[0]).mode & 0o777, 0o600);
      const actions = (json(r).reports[0].actions ?? []).filter((a) => a.kind === "collision-moved");
      assert.equal(actions.length, 1, r.stdout);
      assert.ok(actions[0].detail.includes(kept[0]), actions[0].detail);
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("mcp verb codex (#117): the person's env is not drift; a real drift keeps a copy of the entry before codex re-adds it", () => {
  const w = world();
  try {
    const home = join(w.home, ".codex"); mkdirSync(home, { recursive: true });
    const config = join(home, "config.toml");
    const original = '[mcp_servers.acme-notes]\ncommand = "node"\nargs = ["/srv/a.js"]\ntool_timeout_sec = 120\n\n[mcp_servers.acme-notes.env]\nACME_TOKEN = "kept-test-value"\n'; // ggignore: a made-up test value
    writeFileSync(config, original);
    const up = (...args) => run(w, "central", ["mcp", "upsert", "acme-notes", "--command", "node", ...args, "--cli", "codex", "--codex-home", home, "--json"]);
    const same = up("--arg", "/srv/a.js");
    assert.equal(same.status, 0, same.out);
    assert.equal(json(same).clis[0].result, "converged", same.stdout);
    assert.equal(readFileSync(config, "utf8"), original, "a converged entry is not rewritten");
    assert.deepEqual(keptIn(home), []);

    // the entry was written by the person: without --force it is collision-skipped and config.toml is untouched.
    const skipped = up("--arg", "/srv/b.js");
    assert.equal(skipped.status, 0, skipped.out);
    assert.equal(json(skipped).clis[0].result, "skipped", skipped.stdout);
    assert.equal(readFileSync(config, "utf8"), original, "an entry the installer did not write is left byte-identical");
    assert.deepEqual(keptIn(home), []);

    const moved = up("--arg", "/srv/b.js", "--force");
    assert.equal(moved.status, 0, moved.out);
    assert.equal(json(moved).clis[0].result, "updated", moved.stdout);
    const kept = keptIn(home);
    assert.equal(kept.length, 1, moved.out);
    assert.match(readFileSync(kept[0], "utf8"), /ACME_TOKEN = "kept-test-value"/); // ggignore: a made-up test value
    assert.match(readFileSync(kept[0], "utf8"), /tool_timeout_sec = 120/);
    assert.equal(lstatSync(kept[0]).mode & 0o777, 0o600);
    assert.ok(json(moved).clis[0].detail.includes(kept[0]), json(moved).clis[0].detail);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

// xreview r1 on #119: the person's own arguments count, a multi-line value is copied whole, an entry the scanner cannot
// place is never dropped, and the action claims only the copy.
test("uninstall codex (#117): added args are the person's; a multi-line env value is copied whole; the action claims only the copy", () => {
  for (const body of [
    'args = ["--db", "/srv/estate.db"]\n',
    '\n[mcp_servers.wicked-estate.env]\nNOTE = """\n[section]\nline two\n"""\nAFTER = "tail-value"\n',
  ]) {
    const w = world();
    try {
      const m = marker(w, "codex", [entry("wicked-estate")]);
      const config = join(m.home, "config.toml");
      writeFileSync(config, `[mcp_servers.wicked-estate]\ncommand = "/bin/wicked-estate-mcp"\n${body}`);
      const r = run(w, "codex", ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out);
      const kept = keptIn(m.home);
      assert.equal(kept.length, 1, r.out);
      const text = readFileSync(kept[0], "utf8");
      for (const line of body.split("\n").filter(Boolean)) assert.ok(text.includes(line), `${JSON.stringify(line)} missing from the copy:\n${text}`);
      const action = (json(r).reports[0].actions ?? []).find((a) => a.kind === "collision-moved");
      assert.doesNotMatch(action.detail, /removed/, "the action claims the copy, not the removal");
    } finally { rmSync(w.home, { recursive: true, force: true }); }
  }
});

test("uninstall opencode (#117): an argument added to the product's command is the person's, so a copy is kept", () => {
  const w = world();
  try {
    const m = marker(w, "opencode", [entry("wicked-estate")]);
    const file = join(m.home, "opencode.json");
    const server = { type: "local", command: ["/bin/wicked-estate-mcp", "--db", "/srv/estate.db"] };
    writeFileSync(file, JSON.stringify({ mcp: { "wicked-estate": server } }));
    const r = run(w, "opencode", ["uninstall", "--all", "--json"]); assert.equal(r.status, 0, r.out);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).mcp["wicked-estate"], undefined);
    const kept = keptIn(m.home);
    assert.equal(kept.length, 1, r.out);
    assert.deepEqual(JSON.parse(readFileSync(kept[0], "utf8")), server);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("mcp verb codex (#117): an entry the scanner cannot place with certainty is handed back, never removed", () => {
  const w = world();
  try {
    const home = join(w.home, ".codex"); mkdirSync(home, { recursive: true });
    const config = join(home, "config.toml");
    const original = '[mcp_servers.acme-notes]\ncommand = "node"\nargs = ["/srv/a.js"]\n\n[mcp_servers]\nacme-notes.startup_timeout_sec = 30\n';
    writeFileSync(config, original);
    const log = join(w.home, "calls");
    const r = run(w, "central", ["mcp", "remove", "acme-notes", "--cli", "codex", "--codex-home", home, "--json"], { CODEX_STUB_LOG: log });
    assert.equal(r.status, 0, r.out);
    assert.equal(json(r).clis[0].result, "manual", r.stdout);
    assert.match(json(r).clis[0].detail, /cannot be read with certainty/);
    assert.equal(readFileSync(config, "utf8"), original);
    assert.ok(readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).every((c) => c.argv[1] !== "remove"), "codex mcp remove never ran");
    assert.deepEqual(keptIn(home), []);
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

// xreview r2 on #119.
test("mcp verb codex (#117): a multi-line string inside an inline table is refused whole; an HTTP entry is removed after its copy", () => {
  const w = world();
  try {
    const home = join(w.home, ".codex"); mkdirSync(home, { recursive: true });
    const config = join(home, "config.toml");
    const log = join(w.home, "calls");
    const remove = () => run(w, "central", ["mcp", "remove", "acme-notes", "--cli", "codex", "--codex-home", home, "--json"], { CODEX_STUB_LOG: log });
    // Valid TOML whose string lines look like a header and a key: the reader must not take them as such.
    const inline = '[mcp_servers.acme-notes]\ncommand = "node"\nenv = { NOTE = """\n[section]\nignored = \'#""" }\n';
    writeFileSync(config, inline);
    const r1 = remove();
    assert.equal(json(r1).clis[0].result, "manual", r1.stdout);
    assert.equal(readFileSync(config, "utf8"), inline);
    assert.deepEqual(keptIn(home), []);

    const http = '[mcp_servers.acme-notes]\nurl = "https://example.invalid/mcp"\n';
    writeFileSync(config, http);
    // a personal HTTP entry is skipped by default: unchanged, no backup.
    const r2 = remove();
    assert.equal(json(r2).clis[0].result, "skipped", r2.stdout);
    assert.equal(readFileSync(config, "utf8"), http);
    assert.deepEqual(keptIn(home), []);
    // With --force (consent) the backup is taken and the entry is actually removed, as originally intended.
    const r3 = run(w, "central", ["mcp", "remove", "acme-notes", "--cli", "codex", "--codex-home", home, "--json", "--force"], { CODEX_STUB_LOG: log });
    assert.equal(json(r3).clis[0].result, "removed", r3.stdout);
    const kept = keptIn(home);
    assert.equal(kept.length, 1, r3.out);
    assert.match(readFileSync(kept[0], "utf8"), /url = "https:\/\/example\.invalid\/mcp"/);
    assert.ok(!readFileSync(config, "utf8").includes("[mcp_servers.acme-notes]"), "the entry was actually removed");
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});

test("uninstall codex (#117): a recorded mcp-server entry the verb hands back keeps its marker record, and the uninstall says it is incomplete", () => {
  const w = world();
  try {
    const m = marker(w, "codex", [{ id: "mcp-server:acme-notes", success: true, skipped: false, assets: { skills: 0 }, notes: ["mcp upsert acme-notes"] }]);
    const config = join(m.home, "config.toml");
    const original = '[mcp_servers.acme-notes]\ncommand = "node"\n\n[mcp_servers]\nacme-notes.startup_timeout_sec = 30\n';
    writeFileSync(config, original);
    const r = run(w, "codex", ["uninstall", "--all", "--json"]);
    assert.notEqual(r.status, 0, r.out);
    assert.equal(readFileSync(config, "utf8"), original);
    assert.ok(JSON.parse(readFileSync(m.file, "utf8")).products.some((p) => p.id === "mcp-server:acme-notes"), "the record stays, so a later uninstall still knows the server");
  } finally { rmSync(w.home, { recursive: true, force: true }); }
});
