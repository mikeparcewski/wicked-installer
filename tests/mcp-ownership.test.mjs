// mcp-ownership.test.mjs — the mcp verb never claims, replaces or removes an entry it
// did not write, or one the person changed after the install, unless --force; --force (consent) behaves as before.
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
    tmp, claudeHome, codexHome, ocHome,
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

test("claude (E3): an identical entry the person wrote converges, is NOT recorded, and a later remove leaves it", () => {
  const probe = sandbox(); let written;
  try { probe.claude("upsert"); written = JSON.parse(readFileSync(probe.stateFile, "utf8")).mcpServers[KEY]; } finally { probe.cleanup(); }
  const sb = sandbox();
  try {
    mkdirSync(sb.claudeHome, { recursive: true });
    const original = JSON.stringify({ mcpServers: { [KEY]: written }, mine: true });
    writeFileSync(sb.stateFile, original);
    const up = sb.claude("upsert");
    assert.equal(up.result, "converged");
    assert.match(up.detail, /not written by wicked-installer; left as the person's/);
    assert.equal(existsSync(sb.markerFile), false, "no marker record claims the person's entry");
    const rm = sb.claude("remove");
    assert.equal(rm.result, "skipped");
    assert.equal(readFileSync(sb.stateFile, "utf8"), original, "remove never deletes the person's identical entry");
  } finally { sb.cleanup(); }
});

test("claude: an entry the installer wrote is recorded, converges and is removed (unchanged behaviour)", () => {
  const sb = sandbox();
  try {
    assert.equal(sb.claude("upsert").result, "written");
    assert.equal(sb.claude("upsert").result, "converged");
    assert.ok(existsSync(sb.markerFile));
    assert.equal(sb.claude("remove").result, "removed");
    assert.equal(JSON.parse(readFileSync(sb.stateFile, "utf8")).mcpServers[KEY], undefined);
  } finally { sb.cleanup(); }
});

test("codex upsert: a different entry the person registered is collision-skipped; --force replaces it; then ours", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    const state = JSON.stringify({ [KEY]: { command: "theirs", args: ["--user"] } });
    writeFileSync(sb.codexState, state);
    const r1 = sb.codex("upsert");
    assert.equal(r1.result, "skipped");
    assert.match(r1.detail, /collision-skipped: .*not written by wicked-installer.*--force/);
    assert.equal(readFileSync(sb.codexState, "utf8"), state);
    assert.ok(sb.calls().every((c) => c.argv[1] === "get"), "no remove or add without --force");
    assert.equal(sb.codex("upsert", "--force").result, "updated");
    assert.deepEqual(JSON.parse(readFileSync(sb.codexState, "utf8"))[KEY], { command: "node", args: [SERVER] });
    assert.equal(sb.codex("upsert", "--arg", "--verbose").result, "updated", "ours now: a change needs no --force");
  } finally { sb.cleanup(); }
});

test("codex remove: a server the person registered is not removed without --force; --force removes it", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    const state = JSON.stringify({ [KEY]: { command: "theirs", args: ["--user"] } });
    writeFileSync(sb.codexState, state);
    const r1 = sb.codex("remove");
    assert.equal(r1.result, "skipped");
    assert.match(r1.detail, /not written by wicked-installer; not removed/);
    assert.equal(readFileSync(sb.codexState, "utf8"), state);
    assert.equal(sb.codex("remove", "--force").result, "removed");
    assert.deepEqual(JSON.parse(readFileSync(sb.codexState, "utf8")), {});
  } finally { sb.cleanup(); }
});

test("codex: a server the installer wrote and the person then changed is theirs: upsert and remove skip it; --force acts", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const st = JSON.parse(readFileSync(sb.codexState, "utf8")); st[KEY].args.push("--their-flag");
    writeFileSync(sb.codexState, JSON.stringify(st));
    const edited = readFileSync(sb.codexState, "utf8");
    const up = sb.codex("upsert");
    assert.equal(up.result, "skipped");
    assert.match(up.detail, /changed since wicked-installer wrote it/);
    const rm = sb.codex("remove");
    assert.equal(rm.result, "skipped");
    assert.equal(readFileSync(sb.codexState, "utf8"), edited, "the person's change is kept");
    assert.equal(sb.codex("remove", "--force").result, "removed");
  } finally { sb.cleanup(); }
});

test("codex: fresh install, idempotent re-run, remove, second remove", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const n = sb.calls().length;
    assert.equal(sb.codex("upsert").result, "converged");
    assert.ok(sb.calls().slice(n).every((c) => c.argv[1] === "get"));
    assert.equal(sb.codex("remove").result, "removed");
    assert.equal(sb.codex("remove").result, "skipped");
  } finally { sb.cleanup(); }
});

test("opencode: a different entry the person wrote is skipped; --force updates its command, keeps other keys, records it", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.ocHome, { recursive: true });
    const original = JSON.stringify({ mcp: { [KEY]: { type: "local", command: ["theirs", "--user"], timeout: 5000 } } }, null, 2);
    writeFileSync(sb.ocFile, original);
    const r1 = sb.opencode("upsert");
    assert.equal(r1.result, "skipped");
    assert.match(r1.detail, /not written by wicked-installer/);
    assert.equal(readFileSync(sb.ocFile, "utf8"), original);
    assert.equal(existsSync(join(sb.ocHome, "wicked-installer", "opencode-mcp.json")), false);
    assert.equal(sb.opencode("upsert", "--force").result, "updated");
    const after = JSON.parse(readFileSync(sb.ocFile, "utf8")).mcp[KEY];
    assert.deepEqual(after.command, ["node", SERVER]);
    assert.equal(after.timeout, 5000);
    assert.equal(sb.opencode("upsert", "--arg", "--verbose").result, "updated", "recorded: a change needs no --force");
  } finally { sb.cleanup(); }
});

test("opencode: an entry the verb wrote and the person then changed is skipped without --force", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.ocHome, { recursive: true });
    assert.equal(sb.opencode("upsert").result, "written");
    const cfg = JSON.parse(readFileSync(sb.ocFile, "utf8")); cfg.mcp[KEY].command = ["node", "/their/server.js"];
    writeFileSync(sb.ocFile, JSON.stringify(cfg, null, 2));
    const edited = readFileSync(sb.ocFile, "utf8");
    const up = sb.opencode("upsert", "--arg", "--verbose");
    assert.equal(up.result, "skipped");
    assert.match(up.detail, /changed since wicked-installer wrote it/);
    assert.equal(readFileSync(sb.ocFile, "utf8"), edited);
    assert.equal(sb.opencode("remove").result, "manual", "opencode remove stays manual");
  } finally { sb.cleanup(); }
});

test("--dry-run (the plan the consent card shows) reports skipped for entries that are not ours and writes nothing", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.claudeHome, { recursive: true }); mkdirSync(sb.codexHome); mkdirSync(sb.ocHome, { recursive: true });
    writeFileSync(sb.stateFile, JSON.stringify({ mcpServers: { [KEY]: { command: "theirs" } } }));
    writeFileSync(sb.codexState, JSON.stringify({ [KEY]: { command: "theirs", args: [] } }));
    writeFileSync(sb.ocFile, JSON.stringify({ mcp: { [KEY]: { type: "local", command: ["theirs"] } } }));
    const before = [sb.stateFile, sb.codexState, sb.ocFile].map((f) => readFileSync(f, "utf8"));
    assert.equal(sb.claude("upsert", "--dry-run").result, "skipped");
    assert.equal(sb.codex("upsert", "--dry-run").result, "skipped");
    assert.equal(sb.opencode("upsert", "--dry-run").result, "skipped");
    assert.equal(sb.codex("remove", "--dry-run").result, "skipped");
    assert.deepEqual([sb.stateFile, sb.codexState, sb.ocFile].map((f) => readFileSync(f, "utf8")), before);
  } finally { sb.cleanup(); }
});

test("Claude preserves the original user value across convergence, update and removal", () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.claudeHome);
    const original = { command: "my-service", args: ["--mine"], enabled: false };
    writeFileSync(sb.stateFile, JSON.stringify({ mcpServers: { [KEY]: original } }));
    assert.equal(sb.claude("upsert", "--force").result, "updated");
    const recorded = readFileSync(sb.markerFile, "utf8");
    assert.equal(sb.claude("upsert", "--dry-run").result, "converged");
    assert.equal(sb.claude("upsert").result, "converged");
    assert.equal(readFileSync(sb.markerFile, "utf8"), recorded);
    assert.equal(sb.claude("upsert", "--arg", "--additional").result, "updated");
    assert.equal(sb.claude("remove").result, "removed");
    assert.deepEqual(JSON.parse(readFileSync(sb.stateFile, "utf8")).mcpServers[KEY], original);
  } finally { sb.cleanup(); }
});

test("Claude does not adopt a matching command the person edited after install", () => {
  const sb = sandbox();
  try {
    assert.equal(sb.claude("upsert").result, "written");
    const old = readFileSync(sb.markerFile, "utf8");
    const cfg = JSON.parse(readFileSync(sb.stateFile, "utf8"));
    cfg.mcpServers[KEY].args.push("--mine");
    const text = JSON.stringify(cfg);
    writeFileSync(sb.stateFile, text);
    assert.equal(sb.claude("upsert", "--arg", "--mine").result, "converged");
    assert.equal(readFileSync(sb.markerFile, "utf8"), old);
    assert.equal(sb.claude("remove").result, "skipped");
    assert.equal(readFileSync(sb.stateFile, "utf8"), text);
  } finally { sb.cleanup(); }
});

test("Codex does not trust a legacy id, an unreadable sidecar or an unknown sidecar schema", STUBBED, () => {
  for (const state of [undefined, "{", JSON.stringify({version: 2, servers: {}})]) {
    const sb = sandbox();
    try {
      mkdirSync(sb.codexHome);
      assert.equal(sb.codex("upsert").result, "written");
      const side = join(sb.codexHome, "wicked-installer", "codex-mcp.json");
      if (state === undefined) rmSync(side); else writeFileSync(side, state);
      const original = JSON.stringify({ [KEY]: { command: "theirs", args: ["--custom"] } });
      writeFileSync(sb.codexState, original);
      const n = sb.calls().length;
      assert.equal(sb.codex("upsert", "--dry-run").result, "skipped");
      assert.equal(sb.codex("upsert").result, "skipped");
      assert.equal(sb.codex("remove").result, "skipped");
      assert.ok(sb.calls().slice(n).every(c => c.argv[1] === "get"));
      assert.equal(readFileSync(sb.codexState, "utf8"), original);
      if (state !== undefined) assert.equal(readFileSync(side, "utf8"), state);
    } finally { sb.cleanup(); }
  }
});

test("Codex added settings are personal even if command and args still match", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const file = join(sb.codexHome, "config.toml");
    const raw = '[mcp_servers.' + KEY + ']\ncommand = "node"\nargs = ["' + SERVER + '"]\ntool_timeout_sec = 87\n';
    writeFileSync(file, raw);
    const before = readFileSync(sb.codexState, "utf8");
    assert.equal(sb.codex("remove").result, "skipped");
    assert.equal(sb.codex("upsert", "--arg", "--next").result, "skipped");
    assert.equal(readFileSync(sb.codexState, "utf8"), before);
    assert.equal(readFileSync(file, "utf8"), raw);
  } finally { sb.cleanup(); }
});

test("Codex removal of an absent server retires stale ownership only on apply", STUBBED, () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.codexHome);
    assert.equal(sb.codex("upsert").result, "written");
    const original = readFileSync(sb.codexState, "utf8");
    const side = join(sb.codexHome, "wicked-installer", "codex-mcp.json");
    const marker = join(sb.codexHome, "wicked-installer", "codex-install.json");
    const before = [side, marker].map(f => readFileSync(f, "utf8"));
    writeFileSync(sb.codexState, "{}");
    assert.equal(sb.codex("remove", "--dry-run").result, "skipped");
    assert.deepEqual([side, marker].map(f => readFileSync(f, "utf8")), before);
    assert.equal(sb.codex("remove").result, "skipped");
    writeFileSync(sb.codexState, original);
    assert.equal(sb.codex("remove").result, "skipped");
    assert.equal(readFileSync(sb.codexState, "utf8"), original);
  } finally { sb.cleanup(); }
});

test("OpenCode ownership cannot transfer to the same command in another config", STUBBED, () => {
  const sb = sandbox();
  try {
    assert.equal(sb.opencode("upsert").result, "written");
    const orig = readFileSync(sb.ocFile, "utf8");
    rmSync(sb.ocFile);
    const other = join(sb.ocHome, "opencode.json");
    writeFileSync(other, orig);
    assert.equal(sb.opencode("upsert", "--arg", "--next").result, "skipped");
    assert.equal(readFileSync(other, "utf8"), orig);
  } finally { sb.cleanup(); }
});

test("OpenCode preserves a commented config even when a specific command edit was forced", STUBBED, () => {
  const sb = sandbox();
  try {
    assert.equal(sb.opencode("upsert").result, "written");
    const raw = "// team notes\n" + readFileSync(sb.ocFile, "utf8");
    writeFileSync(sb.ocFile, raw);
    for (const flags of [["--dry-run"], [], ["--force"]]) {
      assert.equal(sb.opencode("upsert", "--arg", "--next", ...flags).result, "manual");
      assert.equal(readFileSync(sb.ocFile, "utf8"), raw);
    }
  } finally { sb.cleanup(); }
});

test("Claude treats an ambiguous older v2 marker as unwitnessed", () => {
  const sb = sandbox();
  try {
    assert.equal(sb.claude("upsert").result, "written");
    const doc = JSON.parse(readFileSync(sb.markerFile, "utf8"));
    const rec = doc.products["mcp-server:" + KEY];
    rec.notes = rec.notes.slice(0, 1);
    const original = readFileSync(sb.stateFile, "utf8");
    const previous = JSON.stringify(doc);
    writeFileSync(sb.markerFile, previous);
    assert.equal(sb.claude("upsert").result, "converged");
    assert.equal(sb.claude("upsert", "--arg", "--changed").result, "skipped");
    assert.equal(sb.claude("remove").result, "manual");
    assert.equal(readFileSync(sb.markerFile, "utf8"), previous);
    assert.equal(readFileSync(sb.stateFile, "utf8"), original);
  } finally { sb.cleanup(); }
});
