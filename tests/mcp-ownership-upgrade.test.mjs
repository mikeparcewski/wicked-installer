// mcp-ownership-upgrade.test.mjs — prior values across repeated and updated writes, no re-adoption, Codex ownership
// metadata, Codex uninstall of registered entries, and Claude records written by older builds (never removed by inference).
// Same sandbox as mcp-verb.test.mjs: the BUILT dispatcher (dist/index.js), temp HOME, PATH = `node` link + stub
// `codex`/`opencode`; every path is inside the temp dir; every fixture is synthetic. Requires `npm run build`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const INDEX = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const POSIX = process.platform !== "win32";
const KEY = "acme-notes";
const SERVER = "/tmp/acme/dist/server.js";
const STUBBED = { skip: !POSIX && "stub CLIs are POSIX scripts" };

const CODEX_STUB = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const home = process.env.CODEX_HOME;
const a = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cli: "codex", argv: a, home }) + "\\n");
// like codex 0.160: a CODEX_HOME that does not exist is an error, for every subcommand
if (!fs.existsSync(home)) { process.stderr.write("Error: failed to resolve CODEX_HOME\\n"); process.exit(1); }
const sf = path.join(home, "stub-state.json");
const st = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, "utf8")) : {};
const save = () => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(sf, JSON.stringify(st)); };
if (a[0] !== "mcp") process.exit(64);
if (a[1] === "get") {
  const s = st[a[2]];
  if (!s) { process.stderr.write("Error: No MCP server named '" + a[2] + "' found.\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ name: a[2], enabled: true, transport: { type: "stdio", command: s.command, args: s.args, env: null, env_vars: [], cwd: null } }));
} else if (a[1] === "add") {
  const i = a.indexOf("--");
  st[a[2]] = { command: a[i + 1], args: a.slice(i + 2) }; save();
} else if (a[1] === "remove") {
  delete st[a[2]]; save();
} else process.exit(64);
`;

const OPENCODE_STUB = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cli: "opencode", argv: a, xdg: process.env.XDG_CONFIG_HOME }) + "\\n");
if (a[0] !== "mcp" || a[1] !== "add") process.exit(64);
// like opencode 1.x: no --global flag in its help
if (a.includes("--help")) { process.stdout.write("opencode mcp add <name>\\n\\nadd an MCP server\\n"); process.exit(0); }
const file = path.join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.jsonc");
const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { $schema: "https://opencode.ai/config.json" };
const i = a.indexOf("--");
cfg.mcp = { ...(cfg.mcp || {}), [a[2]]: { type: "local", command: a.slice(i + 1) } };
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
`;

function sandbox() {
  const tmp = mkdtempSync(join(tmpdir(), "wicked-mcp-owner-"));
  const bin = join(tmp, "bin"), home = join(tmp, "home"), work = join(tmp, "work");
  for (const d of [bin, home, work]) mkdirSync(d);
  if (POSIX) {
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(bin, "codex"), CODEX_STUB); chmodSync(join(bin, "codex"), 0o755);
    writeFileSync(join(bin, "opencode"), OPENCODE_STUB); chmodSync(join(bin, "opencode"), 0o755);
  }
  const log = join(tmp, "stub.log"); writeFileSync(log, "");
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: [bin, "/usr/bin", "/bin"].join(POSIX ? ":" : ";"), STUB_LOG: log };
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_CONFIG", "GEMINI_HOME", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) delete env[k];
  const claudeHome = join(tmp, "claude-home"), codexHome = join(tmp, "codex-home"), ocHome = join(tmp, "cfg", "opencode");
  const run = (...args) => {
    const res = spawnSync(process.execPath, [INDEX, "mcp", ...args], { env, encoding: "utf8", cwd: work });
    let json; try { json = JSON.parse(res.stdout); } catch { json = undefined; }
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
  };
  const one = (r) => { assert.equal(r.json?.clis?.length, 1, r.stdout + r.stderr); return r.json.clis[0]; };
  const upsertArgs = (extra) => ["--command", "node", "--arg", SERVER, ...extra];
  return {
    tmp, env, claudeHome, codexHome, ocHome,
    stateFile: join(claudeHome, ".claude.json"),
    markerFile: join(claudeHome, "wicked-installer", "claude-install.json"),
    codexState: join(codexHome, "stub-state.json"),
    ocFile: join(ocHome, "opencode.jsonc"),
    claude: (sub, ...extra) => one(run(sub, KEY, ...(sub === "upsert" ? upsertArgs(extra) : extra), "--cli", "claude", "--claude-home", claudeHome, "--json")),
    codex: (sub, ...extra) => one(run(sub, KEY, ...(sub === "upsert" ? upsertArgs(extra) : extra), "--cli", "codex", "--codex-home", codexHome, "--json")),
    opencode: (sub, ...extra) => one(run(sub, KEY, ...(sub === "upsert" ? upsertArgs(extra) : extra), "--cli", "opencode", "--opencode-home", ocHome, "--json")),
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}


// Text as printed, or JSON-escaped inside a --json report.
const has = (out, text) => out.includes(text) || out.includes(JSON.stringify(text).slice(1, -1));
const priorOf = (sb) => JSON.parse(readFileSync(sb.stateFile, "utf8")).mcpServers[KEY];
const userClaude = (sb) => { mkdirSync(sb.claudeHome, { recursive: true }); writeFileSync(sb.stateFile, JSON.stringify({ mcpServers: { [KEY]: { command: "theirs", args: ["--user"] } }, mine: true })); };

test("claude: --force over the person's entry, then remove, restores the person's entry exactly", () => {
  const sb = sandbox();
  try {
    userClaude(sb);
    assert.equal(sb.claude("upsert", "--force").result, "updated");
    assert.equal(sb.claude("remove").result, "removed");
    assert.deepEqual(priorOf(sb), { command: "theirs", args: ["--user"] });
  } finally { sb.cleanup(); }
});

test("claude: --force, then a repeat identical upsert, then remove still restores the person's prior entry", () => {
  const sb = sandbox();
  try {
    userClaude(sb);
    assert.equal(sb.claude("upsert", "--force").result, "updated");
    assert.equal(sb.claude("upsert").result, "converged");
    assert.equal(sb.claude("remove").result, "removed");
    assert.deepEqual(priorOf(sb), { command: "theirs", args: ["--user"] });
  } finally { sb.cleanup(); }
});

test("claude: --force, then an ordinary update, then remove still restores the person's prior entry", () => {
  const sb = sandbox();
  try {
    userClaude(sb);
    assert.equal(sb.claude("upsert", "--force").result, "updated");
    assert.equal(sb.claude("upsert", "--arg", "--verbose").result, "updated");
    assert.equal(sb.claude("remove").result, "removed");
    assert.deepEqual(priorOf(sb), { command: "theirs", args: ["--user"] });
  } finally { sb.cleanup(); }
});

test("claude: an entry the person changed is not re-adopted when a later upsert asks for exactly their version", () => {
  const sb = sandbox();
  try {
    assert.equal(sb.claude("upsert").result, "written");
    const s = JSON.parse(readFileSync(sb.stateFile, "utf8")); s.mcpServers[KEY].args.push("--verbose");
    writeFileSync(sb.stateFile, JSON.stringify(s));
    const edited = readFileSync(sb.stateFile, "utf8"), markerBefore = readFileSync(sb.markerFile, "utf8");
    assert.notEqual(sb.claude("upsert", "--arg", "--verbose").result, "updated");
    assert.equal(readFileSync(sb.markerFile, "utf8"), markerBefore);
    assert.equal(sb.claude("remove").result, "skipped");
    assert.equal(readFileSync(sb.stateFile, "utf8"), edited);
  } finally { sb.cleanup(); }
});

for (const [label, damage] of [
  ["missing", (f) => rmSync(f)],
  ["unparseable", (f) => writeFileSync(f, "{ not json")],
  ["without this key", (f) => writeFileSync(f, JSON.stringify({ version: 1, servers: {} }))],
]) {
  test(`codex: ownership metadata ${label} with an old marker id never authorizes acting on the person's later edits`, STUBBED, () => {
    const sb = sandbox();
    try {
      mkdirSync(sb.codexHome);
      assert.equal(sb.codex("upsert").result, "written");
      const meta = join(sb.codexHome, "wicked-installer", "codex-mcp.json");
      const st = JSON.parse(readFileSync(sb.codexState, "utf8")); st[KEY].args.push("--their-flag");
      writeFileSync(sb.codexState, JSON.stringify(st));
      damage(meta);
      const edited = readFileSync(sb.codexState, "utf8");
      assert.equal(sb.codex("upsert").result, "skipped");
      assert.equal(sb.codex("remove").result, "skipped");
      assert.equal(readFileSync(sb.codexState, "utf8"), edited);
      assert.equal(sb.codex("remove", "--force").result, "removed");
    } finally { sb.cleanup(); }
  });
}

const CODEX_SCRIPT = join(dirname(INDEX), "install-codex.js");
const uninstallCodex = (sb) => {
  const r = spawnSync(process.execPath, [CODEX_SCRIPT, "uninstall", "--all", "--codex-home", sb.codexHome, "--json"], { env: sb.env, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};
const codexMarker = (sb) => join(sb.codexHome, "wicked-installer", "codex-install.json");
// The marker as a value, ignoring only the normal `lastFailure` field an incomplete uninstall adds to the kept record.
const withoutLastFailure = (text) => { const m = JSON.parse(text); for (const p of m.products ?? []) delete p.lastFailure; return m; };

test("codex uninstall --all: a registered server the person changed keeps its exact ownership record and contents; non-zero, says how to finish", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const st = JSON.parse(readFileSync(sb.codexState, "utf8")); st[KEY].args.push("--their-flag");
    writeFileSync(sb.codexState, JSON.stringify(st));
    const edited = readFileSync(sb.codexState, "utf8");
    const markerBefore = readFileSync(codexMarker(sb), "utf8");
    const sidecar = join(sb.codexHome, "wicked-installer", "codex-mcp.json"), sidecarBefore = readFileSync(sidecar, "utf8");
    const r = uninstallCodex(sb);
    assert.notEqual(r.status, 0, r.out);
    assert.ok(has(r.out, `mcp remove acme-notes --cli codex --codex-home ${JSON.stringify(sb.codexHome)} --force`), r.out);
    assert.equal(readFileSync(sb.codexState, "utf8"), edited, "contents kept");
    assert.deepEqual(withoutLastFailure(readFileSync(codexMarker(sb), "utf8")), withoutLastFailure(markerBefore), "ownership record kept exactly (only lastFailure may be added)");
    assert.equal(readFileSync(sidecar, "utf8"), sidecarBefore, "the written-command record is kept exactly");
  } finally { sb.cleanup(); }
});

test("codex uninstall --all: a personal entry the installer never registered is untouched and not a failure", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const st = JSON.parse(readFileSync(sb.codexState, "utf8")); st["their-tool"] = { command: "theirs", args: ["--user"] };
    writeFileSync(sb.codexState, JSON.stringify(st));
    const r = uninstallCodex(sb);
    assert.equal(r.status, 0, r.out);
    const after = JSON.parse(readFileSync(sb.codexState, "utf8"));
    assert.equal(after[KEY], undefined);
    assert.deepEqual(after["their-tool"], { command: "theirs", args: ["--user"] });
  } finally { sb.cleanup(); }
});

// Claude records written by older builds carry no write receipt. They are simulated by removing the receipt.
const stripReceipt = (sb) => {
  const doc = JSON.parse(readFileSync(sb.markerFile, "utf8"));
  const rec = doc.products[`mcp-server:${KEY}`]; rec.notes = rec.notes.slice(0, 1);
  writeFileSync(sb.markerFile, JSON.stringify(doc));
};

for (const [label, prepare] of [
  ["after a backed-up write (a backup is no proof)", (sb) => { mkdirSync(sb.claudeHome, { recursive: true }); writeFileSync(sb.stateFile, JSON.stringify({ mine: true, mcpServers: {} })); }],
  ["with no backup", () => {}],
]) {
  test(`claude upgrade: an older unproven record ${label} is never removed: manual, entry and record kept, actionable note`, () => {
    const sb = sandbox();
    try {
      prepare(sb);
      assert.equal(sb.claude("upsert").result, "written");
      stripReceipt(sb);
      const before = [readFileSync(sb.stateFile, "utf8"), readFileSync(sb.markerFile, "utf8")];
      const rm = sb.claude("remove");
      assert.equal(rm.result, "manual", rm.detail);
      assert.ok(rm.detail.includes(`by hand, then run \`wicked-installer mcp remove acme-notes --cli claude --claude-home ${JSON.stringify(sb.claudeHome)}\``), rm.detail);
      assert.deepEqual([readFileSync(sb.stateFile, "utf8"), readFileSync(sb.markerFile, "utf8")], before);
    } finally { sb.cleanup(); }
  });
}

test("claude upgrade: an older unproven record whose entry the person changed is kept", () => {
  const sb = sandbox();
  try {
    assert.equal(sb.claude("upsert").result, "written");
    stripReceipt(sb);
    const s = JSON.parse(readFileSync(sb.stateFile, "utf8")); s.mcpServers[KEY].args.push("--their-flag");
    writeFileSync(sb.stateFile, JSON.stringify(s));
    const edited = readFileSync(sb.stateFile, "utf8");
    assert.equal(sb.claude("remove").result, "manual");
    assert.equal(readFileSync(sb.stateFile, "utf8"), edited);
  } finally { sb.cleanup(); }
});

test("claude upgrade: after the person deletes the entry by hand, remove retires the older record and touches nothing else", () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.claudeHome, { recursive: true });
    writeFileSync(sb.stateFile, JSON.stringify({ mine: true, mcpServers: {} }));
    assert.equal(sb.claude("upsert").result, "written");
    stripReceipt(sb);
    const s = JSON.parse(readFileSync(sb.stateFile, "utf8")); delete s.mcpServers[KEY];
    writeFileSync(sb.stateFile, JSON.stringify(s));
    const state = readFileSync(sb.stateFile, "utf8");
    const rm = sb.claude("remove");
    assert.equal(rm.result, "skipped", rm.detail);
    assert.equal(existsSync(sb.markerFile), false, "the record is retired");
    assert.equal(readFileSync(sb.stateFile, "utf8"), state, "the state file is untouched");
  } finally { sb.cleanup(); }
});
