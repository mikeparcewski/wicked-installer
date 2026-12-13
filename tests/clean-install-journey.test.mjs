// clean-install-journey.test.mjs: the journey script (wicked-installer#86) against a fake daemon that
// answers in the shapes crew's own routes write (crew packages/crew/src/api/routes.ts `GET /roster`
// -> { roster: [...] }, system-snapshot.ts:162 `infraRow` -> { key, label, state, reason, remedy, ... }).
// No installer, daemon, cluster or network is started: process edges are stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const J = await import("../scripts/clean-install-journey.mjs");

function daemon(routes) {
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    const r = routes[req.url];
    if (!r) { res.statusCode = 404; return res.end("{}"); }
    if (r.status === 401 && req.headers.authorization !== "Bearer sekrit") { res.statusCode = 401; return res.end("{}"); }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(r.body));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}
const row = (state, reason, remedy = null) => ({ infra: [{ key: "cluster", label: "Cluster", state, reason, remedy, checkedAt: "2026-12-13T00:00:00Z", durationMs: 3, details: {} }] });
const ROUTES = {
  "/api/v1/health": { body: { status: "ok", version: "0.28.0-rc.1" } },
  "/api/v1/roster": { body: { roster: [{ key: "claude", signed_in: false }, { key: "codex", signed_in: false }] } },
  "/api/v1/system": { body: row("ok", "ready (context rancher-desktop): 0 run namespaces") },
};
const sync = (rc, err = "") => () => ({ status: rc, stderr: err });
const base = (url, extra = []) => J.parseArgs(["--url", url, "--scratch", mkdtempSync(join(tmpdir(), "cij-")), ...extra]);
const byStep = (r, s) => r.steps.find((x) => x.step === s);

test("parseArgs: defaults, refuses 7701, unknown flags and bad tags", () => {
  assert.equal(J.parseArgs([]).tag, "latest");
  assert.equal(J.parseArgs(["--tag", "next"]).tag, "next");
  assert.throws(() => J.parseArgs(["--port", "7701"]), /real daemon/);
  assert.throws(() => J.parseArgs(["--nope"]), /unknown option/);
  assert.throws(() => J.parseArgs(["--tag", "a b;rm"]), /dist-tag/);
  assert.throws(() => J.parseArgs(["--tag"]), /needs a value/);
});

test("every step passes on a healthy daemon; signed-out seats are not a failure", async () => {
  const d = await daemon(ROUTES);
  try {
    const r = await J.runJourney(base(d.url), { spawnSync: sync(0) });
    assert.deepEqual(r.steps.map((s) => `${s.step}:${s.status}`), ["install:skip", "health:pass", "roster:pass", "cluster:pass", "namespace:skip"]);
    assert.match(byStep(r, "roster").detail, /claude:signed-out/);
  } finally { d.srv.close(); }
});

test("a missing own namespace fails the namespace step and names the install command", async () => {
  const d = await daemon(ROUTES);
  try {
    const r = await J.runJourney(base(d.url, ["--state-home", "/nonexistent/h"]), { spawnSync: sync(1, 'Error from server (NotFound): namespaces "wicked-sys-wabc" not found') });
    const ns = byStep(r, "namespace");
    assert.equal(ns.status, "fail");
    assert.match(ns.hint, /wicked-core cluster install --admin-context rancher-desktop --home/);
    assert.match(ns.detail, /seat sign-in will fail/);
  } finally { d.srv.close(); }
});

test("a cluster row that is down fails with the daemon's own remedy; an off row skips the namespace", async () => {
  const down = await daemon({ ...ROUTES, "/api/v1/system": { body: row("down", "no Kubernetes cluster is configured", "Run the install") } });
  const off = await daemon({ ...ROUTES, "/api/v1/system": { body: row("off", "not used: seats run on the host floor") } });
  try {
    const a = await J.runJourney(base(down.url), { spawnSync: sync(1, "x") });
    assert.equal(byStep(a, "cluster").status, "fail");
    assert.equal(byStep(a, "cluster").hint, "Run the install");
    const b = await J.runJourney(base(off.url), { spawnSync: sync(1, "x") });
    assert.equal(byStep(b, "cluster").status, "skip");
    assert.equal(byStep(b, "namespace").status, "skip");
  } finally { down.srv.close(); off.srv.close(); }
});

test("an empty roster and a non-ok health fail", async () => {
  const d = await daemon({ ...ROUTES, "/api/v1/health": { body: { status: "degraded" } }, "/api/v1/roster": { body: { roster: [] } } });
  try {
    const r = await J.runJourney(base(d.url), { spawnSync: sync(0) });
    assert.equal(byStep(r, "health").status, "fail");
    assert.equal(byStep(r, "roster").status, "fail");
  } finally { d.srv.close(); }
});

test("a bearer token comes from the named variable, is sent as a header, and is never in the output", async () => {
  const d = await daemon(Object.fromEntries(Object.entries(ROUTES).map(([k, v]) => [k, { ...v, status: 401 }])));
  process.env.CIJ_TEST_TOKEN = "sekrit";
  try {
    const r = await J.runJourney(base(d.url, ["--token-env", "CIJ_TEST_TOKEN"]), { spawnSync: sync(0) });
    assert.equal(byStep(r, "health").status, "pass");
    assert.ok(d.seen.every((s) => s.auth === "Bearer sekrit"));
    assert.ok(!J.render(r.steps).includes("sekrit") && !JSON.stringify(r).includes("sekrit"));
    const noTok = await J.runJourney(base(d.url), { spawnSync: sync(0) });
    assert.match(byStep(noTok, "health").hint, /--token-env/);
  } finally { delete process.env.CIJ_TEST_TOKEN; d.srv.close(); }
});

test("install failure stops the journey; the install runs with the scratch HOME and prefix, not the real ones", async () => {
  let call = null;
  const args = J.parseArgs(["--tag", "next", "--scratch", mkdtempSync(join(tmpdir(), "cij-"))]);
  const r = await J.runJourney(args, { spawnSync: (cmd, a, o) => { call = { cmd, a, o }; return { status: 1, stderr: "boom\n" }; } });
  assert.deepEqual(r.steps.map((s) => `${s.step}:${s.status}`), ["install:fail"]);
  assert.deepEqual(call.a, ["-y", "wicked-installer@next", "install", "wicked-crew"]);
  assert.ok(call.o.env.HOME.startsWith(args.scratch) && call.o.env.npm_config_prefix.startsWith(args.scratch) && call.o.env.WICKED_HOME.startsWith(args.scratch));
  assert.equal(call.o.env.CREW_PORT, "7791");
});

test("daemonNamespace matches the engine's naming for a fixed home", () => {
  // sha256("/nonexistent/wicked-home") first 12 hex, as crew gatewayNamespace computes it
  assert.match(J.daemonNamespace("/nonexistent/wicked-home"), /^wicked-sys-w[0-9a-f]{12}$/);
  assert.equal(J.daemonNamespace("/nonexistent/wicked-home"), J.daemonNamespace("/nonexistent/wicked-home"));
});

test("with --state-home a healthy daemon passes the namespace step, and kubectl is asked for that home's namespace", async () => {
  const d = await daemon(ROUTES);
  let asked = null;
  try {
    const r = await J.runJourney(base(d.url, ["--state-home", "/nonexistent/h"]), { spawnSync: (c, a) => { asked = a; return { status: 0, stderr: "" }; } });
    assert.equal(byStep(r, "namespace").status, "pass");
    assert.deepEqual(asked.slice(0, 4), ["--context", "rancher-desktop", "get", "namespace"]);
    assert.equal(asked[4], J.daemonNamespace("/nonexistent/h"));
  } finally { d.srv.close(); }
});
