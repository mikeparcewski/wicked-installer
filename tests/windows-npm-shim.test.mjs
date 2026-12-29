import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { claudeBinary, prepareClaudeSpawn, probeOnPath } from "../dist/claude-plugin.js";
import { preflight } from "../dist/readiness.js";

function fixture(t, names) {
  const dir = mkdtempSync(join(tmpdir(), "npm tools "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of names) writeFileSync(join(dir, name), "fixture only\n", { mode: 0o700 });
  return { Path: dir, PATHEXT: ".exe;.cmd", USERPROFILE: dir };
}

test("the Windows npm shim beats its extensionless sibling, including in readiness", (t) => {
  const env = fixture(t, ["npm", "npm.cmd"]);
  const probe = probeOnPath("npm", env, "win32");
  assert.deepEqual(probe, { state: "found", path: join(env.Path, "npm.cmd") });
  const need = { kind: "backend", bin: "absent", npx: "example" };
  const calls = [];
  const [row] = preflight([{ id: "sample", capabilities: [{ id: "test", label: "test", needs: [need] }] }], {
    env, platform: "win32", spawn: (bin, args) => {
      calls.push([bin, args]);
      return { status: 0, stdout: "1.0.0", stderr: "" };
    },
  });
  assert.deepEqual(calls, [[probe.path, ["view", "example", "version"]]]);
  assert.equal(row.state, "pending"); // A reachable fallback is not an installation.

  const bin = win32.join("C:\\Program Files", basename(probe.path));
  assert.deepEqual(prepareClaudeSpawn(bin, ["a b"], "win32"), {
    cmd: '"C:\\Program Files\\npm.cmd"', argv: ['"a b"'], shell: true,
  });
  for (const unsafe of ["%TEMP%", "!PATH!"]) {
    assert.throws(() => prepareClaudeSpawn(bin, [unsafe], "win32"), /refusing to route/);
    assert.throws(() => prepareClaudeSpawn(win32.join("C:\\", unsafe, "npm.cmd"), [], "win32"), /refusing to route/);
  }
});

test("Windows respects PATH and PATHEXT order and skips a bare file with no launcher", (t) => {
  const first = fixture(t, ["npm", "tool", "tool.CMD"]);
  assert.equal(probeOnPath("tool", { Path: first.Path }, "win32").path, join(first.Path, "tool.CMD"));
  assert.equal(probeOnPath("tool", { Path: first.Path, PATHEXT: ".exe" }, "win32").state, "absent");
  const second = fixture(t, ["npm.exe", "npm.cmd", "uv.exe"]);
  assert.deepEqual(probeOnPath("npm", first, "win32"), { state: "absent" });
  const env = { ...first, Path: [first.Path, second.Path].join(";") };
  assert.equal(probeOnPath("npm", env, "win32").path, join(second.Path, "npm.exe"));
  assert.equal(probeOnPath("npm", { ...env, PATHEXT: ".cmd;.exe" }, "win32").path, join(second.Path, "npm.cmd"));
  writeFileSync(join(first.Path, "npm.cmd"), "fixture only\n");
  assert.equal(probeOnPath("npm", env, "win32").path, join(first.Path, "npm.cmd"));
  assert.equal(probeOnPath("uv.exe", env, "win32").path, join(second.Path, "uv.exe"));
  const exact = join(first.Path, "npm");
  assert.equal(claudeBinary({ ...env, WICKED_CLAUDE_BIN: exact }), exact);
  if (process.platform !== "win32") assert.equal(probeOnPath("npm", first, "linux").path, exact);
});

test("native Windows readiness calls npm.cmd under a path with spaces", {
  skip: process.platform !== "win32" && "native Windows only",
}, (t) => {
  const env = fixture(t, ["npm", "npm.cmd"]);
  env.SystemRoot = process.env.SystemRoot;
  env.ComSpec = process.env.ComSpec;
  writeFileSync(join(env.Path, "npm.cmd"), [
    "@echo off",
    'if not "%~1"=="view" exit /B 2',
    'if not "%~2"=="example" exit /B 3',
    'if not "%~3"=="version" exit /B 4',
    "echo 1.2.3",
    "",
  ].join("\r\n"));
  const needs = [{ kind: "backend", bin: "absent", npx: "example" }];
  const [row] = preflight([{ id: "sample", capabilities: [{ id: "test", label: "test", needs }] }], { env });
  assert.equal(row.state, "pending");
  assert.match(row.needs[0].detail, /npm registry answers \(example@1\.2\.3\)/);
});
