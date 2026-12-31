// Filesystem-only samples and injected replies. Never start the product, a package manager or a service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crewRuntimeIssue, preflight } from "../dist/readiness.js";
import { getProduct, getBundle } from "../dist/registry.js";
import { resolve } from "../dist/resolver.js";

const crew = getProduct("wicked-crew");
const needs = crew.capabilities.find((c) => c.id === "daemon").needs;
const sample = (...kinds) => ({ ...crew, capabilities: [{ id: "daemon", label: "Crew", needs: needs.filter((n) => kinds.includes(n.kind)) }] });
const noCommand = () => assert.fail("unexpected subprocess");
const posix = { skip: process.platform === "win32" };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "crew-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), home = join(root, "home"), local = join(home, ".local", "bin");
  for (const dir of [bin, local]) mkdirSync(dir, { recursive: true });
  const stub = (dir, name) => writeFileSync(join(dir, name), "fixture only\n", { mode: 0o700 });
  const check = (product, spawn = noCommand, probeOnly = false) => preflight([product], {
    env: { HOME: home, PATH: bin }, platform: "linux", offline: true, probeOnly, spawn,
  })[0];
  return { bin, local, stub, check };
}

test("the Crew floor follows both direct and resolved selections without blocking plans or unrelated products", () => {
  for (const requested of [["wicked-crew"], ["wicked-core"], getBundle("quick-start").products]) {
    const { added, selected } = resolve(requested);
    const product = [...added, ...selected].find((p) => p.id === "wicked-crew");
    for (const running of ["v20.20.2", "v21.7.1", "v22.11.9", "v22.12.0-rc.1", "v25.0.0-nightly", "bad"]) {
      const message = crewRuntimeIssue(product, false, running);
      assert.match(message, /22\.12\.0.*No products were installed/);
      assert.match(message, /INSTALL\.md#before-you-start.*node --version/);
      assert.equal(crewRuntimeIssue(product, true, running), undefined);
    }
    for (const running of ["v22.12.0", "v24.12.1", "v24.12.1+3"]) {
      assert.equal(crewRuntimeIssue(product, false, running), undefined);
    }
  }
  for (const other of [undefined, getProduct("wicked-bus"), getProduct("wicked-garden")]) {
    assert.equal(crewRuntimeIssue(other, false, "v20.20.2"), undefined);
  }
  assert.match(crewRuntimeIssue({ ...crew, capabilities: [{ needs: [{ kind: "node", min: "27.1.0" }] }] }, false, "v26.0.0"), /27\.1\.0/);
});

test("Crew can find uv and Estate after boot but cannot bootstrap itself or node from its extended PATH", posix, (t) => {
  const { local, stub, check } = fixture(t);
  for (const name of ["node", "wicked-crew", "uv", "wicked-estate"]) stub(local, name);
  const row = check(sample("backend", "node", "uv"), noCommand, true);
  assert.equal(row.state, "pending");
  assert.deepEqual(row.needs.filter((n) => !n.met).map((n) => n.need), ["backend wicked-crew", "Node.js 22.12.0+"]);
  const absent = check(sample("node")).needs[0];
  assert.match(absent.detail, /terminal's PATH/);
  assert.match(absent.remedy, /INSTALL\.md#before-you-start/);
});

test("a symlink to the current runtime needs no self-invocation, but dry-run still says unchecked", posix, (t) => {
  const { bin, check } = fixture(t);
  symlinkSync(process.execPath, join(bin, "node"));
  assert.equal(check(sample("node"), noCommand, true).state, "unchecked");
  assert.equal(check(sample("node")).state, crewRuntimeIssue(crew, false) ? "pending" : "ready");
});

test("probe only the original PATH node and the daemon's uv, including a local build suffix", posix, (t) => {
  const { bin, local, stub, check } = fixture(t);
  for (const name of ["node", "wicked-crew"]) stub(bin, name);
  for (const name of ["uv", "node", "wicked-estate"]) stub(local, name);
  const calls = [];
  const row = check(sample("backend", "node", "uv"), (path, args, extra) => {
    calls.push([path, ...args]);
    if (path === join(local, "uv")) assert.deepEqual(extra, { UV_OFFLINE: "1" });
    return { status: 0, stdout: ["v22.12.0", "uv 0.13.14+3 (sample build)", "--no-dev --frozen"][calls.length - 1], stderr: "" };
  });
  assert.equal(row.state, "ready");
  assert.deepEqual(calls, [[join(bin,"node"), "--version"], [join(local,"uv"), "--version"], [join(local,"uv"), "sync", "--help"]]);
  const detail = row.needs.find((n) => n.need === "uv").detail;
  assert.match(detail, /uv 0\.13\.14\+3 .*first start.*downloads any missing ones/);
  assert.match(detail, /does not run that sync or check the login service/);
});

test("invalid and nightly versions cannot establish readiness and tool diagnostics stay private", posix, (t) => {
  const { bin, stub, check } = fixture(t);
  for (const [kind, stdout] of [["node", "v24.0.0-nightly"], ["uv", "uv 0.13.14+"], ["uv", "uv 0.13.14\n(injected)"]]) {
    stub(bin, kind);
    const row = check(sample(kind), (_bin, args) => {
      assert.deepEqual(args, ["--version"]);
      return { status: 0, stdout, stderr: "sample-private" };
    });
    assert.equal(row.state, "pending");
    assert.doesNotMatch(JSON.stringify(row), /sample-private|injected|nightly/);
    if (kind === "node") assert.match(row.needs[0].detail, /stable Node.js/);
  }
});
