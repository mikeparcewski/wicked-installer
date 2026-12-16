// installer#128: with installer and its sibling package in one npm global node_modules, every host script (Pi, OpenCode,
// Antigravity, Codex, Claude) must find the source root by default and copy its skills, never a nested node_modules.
// Needs dist/: run `npm run build` first (like every test that spawns a host script; CI builds before npm test).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function globalPrefix(t, pkg) {
  const base = mkdtempSync(join(tmpdir(), "i128-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const nm = join(base, "prefix", "lib", "node_modules");
  const inst = join(nm, "wicked-installer");
  mkdirSync(inst, { recursive: true });
  cpSync(join(ROOT, "dist"), join(inst, "dist"), { recursive: true });
  cpSync(join(ROOT, "registry.json"), join(inst, "registry.json"));
  writeFileSync(join(inst, "package.json"), JSON.stringify({ name: "wicked-installer", version: "0.0.0", type: "module" }));
  // The sibling package, laid out as npm writes it: 2 real skills plus a nested node_modules inside a skill dir.
  const dir = join(nm, pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0" }));
  for (const n of ["emit", "status"]) {
    mkdirSync(join(dir, "skills", `${pkg}-${n}`), { recursive: true });
    writeFileSync(join(dir, "skills", `${pkg}-${n}`, "SKILL.md"), `---\nname: ${pkg}-${n}\ndescription: x\n---\nbody\n`);
  }
  const nested = join(dir, "skills", `${pkg}-emit`, "node_modules", "dep");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "SKILL.md"), "---\nname: nested-dep\n---\nmust not be copied\n");
  return { base, inst };
}

const HOSTS = [
  ["pi", "--pi-home", "wicked-garden"],
  ["opencode", "--opencode-home", "wicked-garden"],
  ["antigravity", "--gemini-home", "wicked-garden"],
  ["codex", "--codex-home", "wicked-bus"],
  ["claude", "--claude-home", "wicked-bus"],
];

for (const [host, flag, pkg] of HOSTS) {
  test(`${host}: default source root inside a global node_modules copies the skills, never a nested node_modules`, (t) => {
    const { base, inst } = globalPrefix(t, pkg);
    const hostHome = join(base, `${host}-home`);
    mkdirSync(hostHome, { recursive: true });
    // The real registry with garden's required peer dropped, so no peer install (network) is attempted.
    const reg = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
    for (const p of reg.products) if (p.id === "wicked-garden") p.requires = [];
    const registry = join(base, "registry.json");
    writeFileSync(registry, JSON.stringify(reg));
    const env = { PATH: "/usr/bin:/bin", HOME: base, USERPROFILE: base, NO_COLOR: "1" };
    const r = spawnSync(process.execPath, [join(inst, "dist", `install-${host}.js`), pkg, "--skip-binaries", "--json", "--registry", registry, flag, hostHome], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const found = [];
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name)); else if (e.name === "SKILL.md") found.push(join(d, e.name)); } };
    walk(hostHome);
    assert.equal(found.length, 2, `expected exactly emit + status, got: ${found.join(", ")}`);
    assert.ok(found.every((f) => !f.includes("node_modules")), "a nested node_modules was copied");
  });
}
