// mcp-ownership-profiles.test.mjs — uninstall --all never drops a registered entry it cannot handle (a --force write the
// person changed afterwards, or an unreadable state file), and every recovery command names the home it was run for.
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
const DIST = dirname(INDEX);
const runScript = (sb, cli, args) => {
  const r = spawnSync(process.execPath, [join(DIST, `install-${cli}.js`), ...args], { env: sb.env, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};
const mcpAt = (sb, cli, home, ...args) => {
  const r = spawnSync(process.execPath, [INDEX, "mcp", ...args, "--cli", cli, `--${cli}-home`, home, "--json"], { env: sb.env, encoding: "utf8" });
  return JSON.parse(r.stdout).clis[0];
};
const A = { command: "theirs", args: ["--user"] };
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const claudeFiles = (home) => ({ state: join(home, ".claude.json"), marker: join(home, "wicked-installer", "claude-install.json") });
// --force over the person's entry A in `home`, then the person changes the written entry B to C.
function forcedThenChanged(sb, home) {
  mkdirSync(home, { recursive: true });
  writeFileSync(claudeFiles(home).state, JSON.stringify({ mcpServers: { [KEY]: A }, mine: true }));
  assert.equal(mcpAt(sb, "claude", home, "upsert", KEY, "--command", "node", "--arg", SERVER, "--force").result, "updated");
  const st = readJson(claudeFiles(home).state); st.mcpServers[KEY].args.push("--their-change");
  writeFileSync(claudeFiles(home).state, JSON.stringify(st));
}
const priorRecorded = (home) => readJson(claudeFiles(home).marker).products[`mcp-server:${KEY}`]?.files?.[0]?.prior;

test("claude uninstall --all: force A→B, person changes B→C: C is kept, the record with A is kept, non-zero with recovery text; other servers still uninstall", () => {
  const sb = sandbox();
  try {
    const home = sb.claudeHome;
    forcedThenChanged(sb, home);
    assert.equal(mcpAt(sb, "claude", home, "upsert", "other-notes", "--command", "node", "--arg", SERVER).result, "written");
    const c = readJson(claudeFiles(home).state).mcpServers[KEY];
    const r = runScript(sb, "claude", ["uninstall", "--all", "--claude-home", home, "--json"]);
    assert.notEqual(r.status, 0, r.out);
    const after = readJson(claudeFiles(home).state);
    assert.deepEqual(after.mcpServers[KEY], c, "the person's change C is intact");
    assert.equal(after.mcpServers["other-notes"], undefined, "the other server was uninstalled");
    assert.deepEqual(priorRecorded(home), A, "the record keeps the recoverable earlier value A");
    assert.ok(has(r.out, `--claude-home ${JSON.stringify(home)}`), r.out);
    // Finishing as the message says: put back what wicked-installer wrote, run the uninstall again: A is restored.
    const st = readJson(claudeFiles(home).state); st.mcpServers[KEY].args.pop(); writeFileSync(claudeFiles(home).state, JSON.stringify(st));
    const again = runScript(sb, "claude", ["uninstall", "--all", "--claude-home", home, "--json"]);
    assert.equal(again.status, 0, again.out);
    assert.deepEqual(readJson(claudeFiles(home).state).mcpServers[KEY], A);
  } finally { sb.cleanup(); }
});

test("claude uninstall --all: an unreadable state file keeps the record and the file, and is non-zero", () => {
  const sb = sandbox();
  try {
    const home = sb.claudeHome;
    assert.equal(mcpAt(sb, "claude", home, "upsert", KEY, "--command", "node", "--arg", SERVER).result, "written");
    writeFileSync(claudeFiles(home).state, "{ not json");
    const marker = readFileSync(claudeFiles(home).marker, "utf8");
    const r = runScript(sb, "claude", ["uninstall", "--all", "--claude-home", home, "--json"]);
    assert.notEqual(r.status, 0, r.out);
    assert.equal(readFileSync(claudeFiles(home).state, "utf8"), "{ not json");
    assert.ok(readJson(claudeFiles(home).marker).products[`mcp-server:${KEY}`], "the record is kept");
    assert.ok(readFileSync(claudeFiles(home).marker, "utf8").length >= marker.length - 1);
  } finally { sb.cleanup(); }
});

test("claude, two homes with the same key: the recovery text names only the home being uninstalled; the other home is untouched", () => {
  const sb = sandbox();
  try {
    const one = join(sb.tmp, "claude-one"), two = join(sb.tmp, "claude-two");
    forcedThenChanged(sb, one);
    assert.equal(mcpAt(sb, "claude", two, "upsert", KEY, "--command", "node", "--arg", SERVER).result, "written");
    const twoBefore = [readFileSync(claudeFiles(two).state, "utf8"), readFileSync(claudeFiles(two).marker, "utf8")];
    const r = runScript(sb, "claude", ["uninstall", "--all", "--claude-home", one, "--json"]);
    assert.notEqual(r.status, 0, r.out);
    assert.ok(has(r.out, `--claude-home ${JSON.stringify(one)}`) && !r.out.includes(two), r.out);
    assert.deepEqual([readFileSync(claudeFiles(two).state, "utf8"), readFileSync(claudeFiles(two).marker, "utf8")], twoBefore);
  } finally { sb.cleanup(); }
});

test("codex, two homes with the same key: the forced-removal command names the home being uninstalled; the other home is untouched", STUBBED, () => {
  const sb = sandbox();
  try {
    const one = join(sb.tmp, "codex-one"), two = join(sb.tmp, "codex-two");
    for (const h of [one, two]) { mkdirSync(h); assert.equal(mcpAt(sb, "codex", h, "upsert", KEY, "--command", "node", "--arg", SERVER).result, "written"); }
    const st = readJson(join(one, "stub-state.json")); st[KEY].args.push("--their-change"); writeFileSync(join(one, "stub-state.json"), JSON.stringify(st));
    const twoBefore = [readFileSync(join(two, "stub-state.json"), "utf8"), readFileSync(join(two, "wicked-installer", "codex-install.json"), "utf8")];
    const r = runScript(sb, "codex", ["uninstall", "--all", "--codex-home", one, "--json"]);
    assert.notEqual(r.status, 0, r.out);
    assert.ok(has(r.out, `--codex-home ${JSON.stringify(one)} --force`) && !r.out.includes(two), r.out);
    assert.deepEqual([readFileSync(join(two, "stub-state.json"), "utf8"), readFileSync(join(two, "wicked-installer", "codex-install.json"), "utf8")], twoBefore);
  } finally { sb.cleanup(); }
});
