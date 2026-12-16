// installer#128: with installer and garden side by side in one npm global node_modules, the Pi, OpenCode and
// Antigravity scripts must find the garden source root by default and copy its skills (no WICKED_SOURCE_ROOT).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function globalPrefix(t) {
  const base = mkdtempSync(join(tmpdir(), "i128-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const nm = join(base, "prefix", "lib", "node_modules");
  const inst = join(nm, "wicked-installer");
  mkdirSync(inst, { recursive: true });
  cpSync(join(ROOT, "dist"), join(inst, "dist"), { recursive: true });
  cpSync(join(ROOT, "registry.json"), join(inst, "registry.json"));
  writeFileSync(join(inst, "package.json"), JSON.stringify({ name: "wicked-installer", version: "0.0.0", type: "module" }));
  const garden = join(nm, "wicked-garden");
  mkdirSync(join(garden, "skills", "wicked-garden-sample"), { recursive: true });
  writeFileSync(join(garden, "package.json"), JSON.stringify({ name: "wicked-garden", version: "0.0.0" }));
  writeFileSync(join(garden, "skills", "wicked-garden-sample", "SKILL.md"), "---\nname: wicked-garden-sample\ndescription: x\n---\nbody\n");
  return { base, inst, nm };
}

const HOSTS = [
  ["pi", "--pi-home", "skills"],
  ["opencode", "--opencode-home", "skills"],
  ["antigravity", "--gemini-home", join("antigravity", "skills")],
];

for (const [host, flag, sub] of HOSTS) {
  test(`${host}: default source root inside a global node_modules copies the garden skills`, (t) => {
    const { base, inst } = globalPrefix(t);
    const hostHome = join(base, `${host}-home`);
    mkdirSync(hostHome, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: base, USERPROFILE: base };
    const r = spawnSync(process.execPath, [join(inst, "dist", `install-${host}.js`), "wicked-garden", "--skip-binaries", "--json", flag, hostHome], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const found = [];
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name)); else if (e.name === "SKILL.md") found.push(join(d, e.name)); } };
    walk(hostHome);
    assert.ok(found.length >= 1, `no SKILL.md copied under the ${host} home (${sub})`);
  });
}
