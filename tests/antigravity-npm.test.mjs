import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../dist/install-antigravity.js", import.meta.url));

function install(t, platform, tempName) {
  const root = mkdtempSync(join(tmpdir(), "antigravity-npm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, tempName);
  mkdirSync(temp);
  const home = join(root, "gemini");
  const calls = join(root, "calls.jsonl");
  const shim = join(root, "shim.cjs");
  writeFileSync(shim, `
    const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const child = require("node:child_process");
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
    child.spawnSync = (command, args, options) => {
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ command, args, shell: !!options.shell }) + "\\n");
      if (command === "npm") {
        if (process.platform === "win32" && !options.shell) return { status: null };
        return { status: 0, stdout: JSON.stringify([{ filename: "bus.tgz" }]) };
      }
      if (command === "tar") {
        const skill = join(args[3], "package", "skills", "sample");
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(skill, "SKILL.md"), "---\\nname: sample\\n---\\n");
        return { status: 0 };
      }
      return { status: 1 };
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, [
    "--require", shim, script, "wicked-bus", "--json", "--skip-binaries",
    "--source-root", root, "--gemini-home", home,
  ], { env: { TMP: temp, TEMP: temp, TMPDIR: temp, HOME: root, USERPROFILE: root }, encoding: "utf8" });
  return { result, calls: readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) };
}

for (const platform of ["win32", "linux"]) {
  test(`${platform}: Antigravity stages npm skills with the platform's spawn options`, (t) => {
    const { result, calls } = install(t, platform, "temp & spaces");
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).reports[0].assets.skills, 1);
    const tar = calls.find(({ command }) => command === "tar");
    assert.equal(tar.shell, false);
    assert.match(tar.args[3], /temp & spaces/);
    const pack = calls.find(({ command }) => command === "npm");
    assert.equal(pack.shell, platform === "win32");
    assert.deepEqual(pack.args, [
      "pack", "wicked-bus", "--json", "--pack-destination",
      platform === "win32" ? `"${tar.args[3]}"` : tar.args[3],
    ]);
  });
}

test("Windows reports an unsafe npm shim argument before it reaches cmd.exe", (t) => {
  const { result, calls } = install(t, "win32", "temp %WICKED_TEST_FIXTURE%");
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).reports[0].message, /cannot safely pass.*Windows npm shim/i);
  assert.ok(calls.every(({ command }) => command !== "npm"));
});
