import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmedSetupIds, doneLine, renderReadiness } from "../dist/index.js";
import { crewRuntimeIssue } from "../dist/readiness.js";
import { getProduct } from "../dist/registry.js";

const ids = ["wicked-crew", "wicked-garden", "wicked-estate", "wicked-vault", "wicked-interactive"];
const reports = ids.map((productId) => ({ productId, success: true, skipped: false }));
const first = { present: true, parsed: true, status: 0, entries: reports };

test("setup requires an unambiguous first acquisition and its dependencies in any order", () => {
  assert.deepEqual(confirmedSetupIds(ids, first), ids);
  for (const bad of [undefined, { ...first, present: false }, { ...first, status: null }, { ...first, status: 1 }, { ...first, parsed: false }]) {
    assert.deepEqual(confirmedSetupIds(ids, bad), []);
  }
  for (const fault of [{ success: false }, { skipped: true }, { success: "yes" }]) {
    for (const id of ids.slice(0, 4)) {
      const entries = reports.map((e) => e.productId === id ? { ...e, ...fault } : e);
      for (const choice of [ids, [...ids].reverse()]) {
        const ok = confirmedSetupIds(choice, { ...first, entries });
        assert.ok(!ok.includes("wicked-crew"), id);
        assert.ok(ok.includes("wicked-interactive"), "unrelated installation remains usable");
      }
    }
  }
  assert.ok(!confirmedSetupIds(ids, { ...first, entries: reports.slice(1) }).includes("wicked-crew"));
  assert.ok(!confirmedSetupIds(ids, { ...first, entries: [...reports, reports[0]] }).includes("wicked-crew"));
  const partial = { ...first, status: 1, entries: reports.map(e => e.productId === "wicked-interactive" ? { ...e, success: false } : e) };
  assert.ok(confirmedSetupIds(ids, partial).includes("wicked-crew"));
});

test("a config-only Claude host permits Crew's own Garden check without claiming a host install", () => {
  const manual = reports.map(e => e.productId === "wicked-garden" ? { ...e, skipped: true, delivery: "manual" } : e);
  const host = { ...first, cli: "claude", entries: manual };
  assert.deepEqual(confirmedSetupIds(ids, host), ids);
  assert.ok(!confirmedSetupIds(ids.slice(1), host).includes("wicked-garden"));
  assert.ok(!confirmedSetupIds(ids, { ...host, cli: "codex" }).includes("wicked-crew"));
  for (const id of ["wicked-garden", "wicked-vault", "wicked-estate", "wicked-crew"]) {
    const entries = manual.map(e => e.productId === id ? { ...e, success: false } : e);
    assert.ok(!confirmedSetupIds(ids, { ...host, status: 1, entries }).includes("wicked-crew"), id);
  }
});

test("an unchecked required Garden hook cannot give a green completion message", () => {
  const row = { productId: "wicked-garden", label: "hooks", state: "unchecked", needs: [] };
  const pending = renderReadiness([row, { ...row, optional: true }, { ...row, state: "n/a" }], "Readiness");
  assert.equal(pending, 1);
  const line = doneLine({ dryRun: false }, pending, "absent");
  assert.match(line, /pending or unchecked/);
  assert.doesNotMatch(line, /Done!/);
  assert.match(doneLine({ dryRun: false }, 0, "ready"), /restart the service and verify its version/);
});

test("the picker plans Crew's own Garden copy if only the Claude config is present", {
  skip: process.platform === "win32" ? "POSIX fixture" : false,
}, (t) => {
  const home = mkdtempSync(join(tmpdir(), "picker config "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".claude"));
  const fn = [
    'import { dispatchToClis } from "./dist/index.js";',
    'const host = { cli: "claude", displayName: "Claude Code", scriptPath: "./dist/install-claude.js" };',
    'const ids = ["wicked-vault", "wicked-garden", "wicked-estate", "wicked-crew"];',
    'process.exitCode = await dispatchToClis([host], ids, { dryRun: true, force: false, offline: true, claudeHomes: [] });',
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", fn], {
    encoding: "utf8", timeout: 15000, env: { HOME: home, PATH: home },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /manual step/);
  assert.match(r.stdout, /npm install -g wicked-garden/);
  assert.doesNotMatch(r.stdout, /Crew setup skipped|ready\s+wicked-garden .*plugin hooks/);
  assert.deepEqual(readdirSync(join(home, ".claude")), []);
});

// Use real dispatch and subprocesses, with a fake old toolchain in an isolated home.
test("a later asset-only host cannot authorize old Crew to set up the cluster", {
  skip: process.platform === "win32" ? "POSIX fixture" : crewRuntimeIssue(getProduct("wicked-crew"), false),
}, (t) => {
  const home = mkdtempSync(join(tmpdir(), "picker upgrade "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const trace = join(home, "called");
  const calls = join(home, "reports");
  for (const bin of ["wicked-core", "wicked-crew", "kubectl", "npm"]) {
    writeFileSync(join(home, bin), '#!/bin/sh\necho "$0" >> "$TRACE"\nexit 1\n', { mode: 0o755 });
  }
  writeFileSync(join(home, "uv"), "#!/bin/sh\necho 'uv 0.13.14'\n", { mode: 0o755 });
  const mock = join(home, "host.mjs");
  writeFileSync(mock, [
    'import { appendFileSync } from "node:fs";',
    'const copy = process.argv.includes("--skip-binaries");',
    'appendFileSync(process.env.CALLS, copy ? "assets\\n" : "primary\\n");',
    'console.log(JSON.stringify({ reports: [{ productId: "wicked-crew", success: copy, skipped: false }] }));',
    'process.exitCode = copy ? 0 : 1;',
  ].join("\n"));
  const fn = [
    'import { dispatchToClis } from "./dist/index.js";',
    'const hosts = ["pi", "codex"].map(cli => ({ cli, displayName: cli, scriptPath: process.env.MOCK }));',
    'process.exitCode = await dispatchToClis(hosts, ["wicked-crew"], { dryRun: false, force: false, offline: true });',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", fn], {
    encoding: "utf8", timeout: 15000,
    env: { HOME: home, PATH: home, TRACE: trace, CALLS: calls, MOCK: mock, WICKED_K8S_ADMIN_CONTEXT: "local-fixture" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(calls, "utf8"), "primary\nassets\n");
  assert.equal(existsSync(trace), false, "no probe or setup should run against old binaries");
  assert.match(result.stdout, /Crew setup skipped/);
  assert.doesNotMatch(result.stdout, /Start Wicked Studio|wicked-crew serve|Done!/);
});
