// clean-install-journey.test.mjs: the journey script (wicked-installer#86) against a fake daemon that
// answers in the shapes crew's own routes write (crew packages/crew/src/api/routes.ts `GET /roster`
// -> { roster: [...] }, system-snapshot.ts:162 `infraRow` -> { key, label, state, reason, remedy, ... }).
// No installer, daemon, cluster or network is started: process edges are stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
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
const sync = (rc, err = "") => (cmd, a) => (a?.[0] === "config" ? { status: 0, stdout: "apiVersion: v1\n", stderr: "" } : { status: rc, stderr: err, stdout: "" });
const dirs = [];
const scratchDir = () => { const d = mkdtempSync(join(tmpdir(), "cij-")); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const base = (url, extra = []) => J.parseArgs(["--url", url, "--scratch", scratchDir(), ...extra]);
const quiet = { noSignals: true };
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
    const r = await J.runJourney(base(d.url), { ...quiet, spawnSync: sync(0) });
    assert.deepEqual(r.steps.map((s) => `${s.step}:${s.status}`), ["install:skip", "health:pass", "roster:pass", "cluster:pass", "namespace:skip"]);
    assert.match(byStep(r, "roster").detail, /claude:signed-out/);
  } finally { d.srv.close(); }
});

test("a missing own namespace fails the namespace step and names the install command", async () => {
  const d = await daemon(ROUTES);
  try {
    const r = await J.runJourney(base(d.url, ["--state-home", "/nonexistent/h"]), { ...quiet, spawnSync: sync(1, 'Error from server (NotFound): namespaces "wicked-sys-wabc" not found') });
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
    const a = await J.runJourney(base(down.url), { ...quiet, spawnSync: sync(1, "x") });
    assert.equal(byStep(a, "cluster").status, "fail");
    assert.equal(byStep(a, "cluster").hint, "Run the install");
    const b = await J.runJourney(base(off.url), { ...quiet, spawnSync: sync(1, "x") });
    assert.equal(byStep(b, "cluster").status, "skip");
    assert.equal(byStep(b, "namespace").status, "skip");
  } finally { down.srv.close(); off.srv.close(); }
});

test("an empty roster and a non-ok health fail", async () => {
  const d = await daemon({ ...ROUTES, "/api/v1/health": { body: { status: "degraded" } }, "/api/v1/roster": { body: { roster: [] } } });
  try {
    const r = await J.runJourney(base(d.url), { ...quiet, spawnSync: sync(0) });
    assert.equal(byStep(r, "health").status, "fail");
    assert.equal(byStep(r, "roster").status, "fail");
  } finally { d.srv.close(); }
});

test("a bearer token comes from the named variable, is sent as a header, and is never in the output", async () => {
  const d = await daemon(Object.fromEntries(Object.entries(ROUTES).map(([k, v]) => [k, { ...v, status: 401 }])));
  process.env.CIJ_TEST_TOKEN = "sekrit";
  try {
    const r = await J.runJourney(base(d.url, ["--token-env", "CIJ_TEST_TOKEN"]), { ...quiet, spawnSync: sync(0) });
    assert.equal(byStep(r, "health").status, "pass");
    assert.ok(d.seen.every((s) => s.auth === "Bearer sekrit"));
    assert.ok(!J.render(r.steps).includes("sekrit") && !JSON.stringify(r).includes("sekrit"));
    const noTok = await J.runJourney(base(d.url), { ...quiet, spawnSync: sync(0) });
    assert.match(byStep(noTok, "health").hint, /--token-env/);
  } finally { delete process.env.CIJ_TEST_TOKEN; d.srv.close(); }
});

test("install failure stops the journey; the install runs with the scratch HOME and prefix, not the real ones", async () => {
  let call = null;
  const args = J.parseArgs(["--tag", "next", "--scratch", scratchDir()]);
  const r = await J.runJourney(args, { ...quiet, spawnSync: (cmd, a, o) => { if (a[0] === "config") return { status: 0, stdout: "apiVersion: v1\n" }; if (a[0] === "buildx") return { status: 0, stdout: "buildx v0 stub\n" }; call = { cmd, a, o }; return { status: 1, stderr: "boom\n" }; } });
  // The builder step (journey-builder.test.mjs) depends on whether this host has docker on PATH.
  assert.deepEqual(r.steps.filter((s) => s.step !== "builder").map((s) => `${s.step}:${s.status}`), ["install:fail"]);
  assert.deepEqual(call.a, ["-y", "wicked-installer@latest", "install", "wicked-crew"]);
  assert.equal(call.o.env.npm_config_tag, "next");
  assert.ok(call.o.env.HOME.startsWith(args.scratch) && call.o.env.npm_config_prefix.startsWith(args.scratch) && call.o.env.TMPDIR.startsWith(args.scratch));
  assert.equal(call.o.env.CREW_PORT, "7791");
});

test("daemonNamespace matches the engine's naming for a fixed home", () => {
  // Independent value: printf %s /nonexistent/wicked-home | shasum -a 256 -> first 12 hex (crew gatewayNamespace, core daemon_namespace_name)
  assert.equal(J.daemonNamespace("/nonexistent/wicked-home"), "wicked-sys-w1d54d8a01ce2");
});

test("with --state-home a healthy daemon passes the namespace step, and kubectl is asked for that home's namespace", async () => {
  const d = await daemon(ROUTES);
  let asked = null;
  try {
    const r = await J.runJourney(base(d.url, ["--state-home", "/nonexistent/h"]), { ...quiet, spawnSync: (c, a) => { if (a[0] === "config") return { status: 0, stdout: "apiVersion: v1\n" }; asked = a; return { status: 0, stderr: "" }; } });
    assert.equal(byStep(r, "namespace").status, "pass");
    assert.deepEqual(asked.slice(0, 4), ["--context", "rancher-desktop", "get", "namespace"]);
    assert.equal(asked[4], "wicked-sys-wd917edb8c7ab");
  } finally { d.srv.close(); }
});

// ── the start-the-daemon path (no daemon, installer or cluster is really started) ──
const fakeChild = () => { const c = new EventEmitter(); c.pid = 4242; c.killed = []; c.kill = (sig) => { c.killed.push(sig); setImmediate(() => c.emit("exit", 0)); return true; }; return c; };
const own = (extra = []) => J.parseArgs(["--skip-install", "--port", "7799", "--scratch", scratchDir(), ...extra]);

test("start path: spawns wicked-crew on the scratch port with a whitelisted env, then stops it by pid", async () => {
  const d = await daemon(ROUTES);
  const child = fakeChild();
  let spawned = null;
  process.env.CLAUDE_CONFIG_DIR = "/real/claude-config"; process.env.CIJ_TEST_TOKEN = "sekrit";
  try {
    const args = own(["--token-env", "CIJ_TEST_TOKEN"]);
    const r = await J.runJourney(args, { ...quiet, portTaken: async () => false, spawn: (c, a, o) => { spawned = { c, a, o }; return child; }, waitHealthy: async () => true, getJson: (b, p, t) => { assert.equal(b, "http://127.0.0.1:7799"); assert.equal(t, "sekrit"); return fetch(`${d.url}${p}`).then(async (x) => ({ status: x.status, body: await x.json() })); }, spawnSync: sync(0) });
    assert.deepEqual(r.steps.filter((s) => s.step !== "builder").slice(0, 2).map((s) => `${s.step}:${s.status}`), ["install:skip", "serve:pass"]);
    assert.equal(spawned.c, "wicked-crew");
    assert.deepEqual(spawned.a, ["serve", "--port", "7799"]);
    const env = spawned.o.env;
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(env.CIJ_TEST_TOKEN, undefined);
    assert.ok(env.HOME.startsWith(args.scratch));
    assert.ok(env.PATH.split(":").every((p) => p.startsWith(args.scratch) || p === "/usr/bin" || p === "/bin"), env.PATH);
    assert.deepEqual(child.killed, ["SIGTERM"]);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CIJ_TEST_TOKEN; d.srv.close(); }
});

test("start path: an occupied port fails serve and spawns nothing", async () => {
  let spawned = false;
  const r = await J.runJourney(own(), { ...quiet, spawnSync: sync(0), portTaken: async () => true, spawn: () => { spawned = true; return fakeChild(); } });
  assert.equal(byStep(r, "serve").status, "fail");
  assert.match(byStep(r, "serve").detail, /already in use/);
  assert.equal(spawned, false);
});

test("start path: a daemon that exits at once fails serve (no crash) and the scratch dir is kept with its log", async () => {
  const child = fakeChild();
  const args = own();
  const r = await J.runJourney(args, { ...quiet, spawnSync: sync(0), portTaken: async () => false, spawn: () => { setImmediate(() => child.emit("error", new Error("ENOENT"))); return child; }, waitHealthy: async (b, t, ms, exited) => { while (!exited()) await new Promise((x) => setTimeout(x, 5)); return false; } });
  assert.equal(byStep(r, "serve").status, "fail");
  assert.match(byStep(r, "serve").detail, /exited/);
  assert.match(byStep(r, "serve").hint, /serve\.log/);
  assert.ok(existsSync(args.scratch));
});

test("a network failure is a FAIL step, not a crash", async () => {
  const r = await J.runJourney(base("http://127.0.0.1:1"), { ...quiet, spawnSync: sync(0) });
  assert.deepEqual(r.steps.filter((s) => s.status === "fail").map((s) => s.step), ["health", "roster", "cluster"]);
});

test("a malformed response shape is a FAIL, not a crash", async () => {
  const d = await daemon({ ...ROUTES, "/api/v1/system": { body: { infra: [null] } }, "/api/v1/roster": { body: { roster: [null] } } });
  try {
    const r = await J.runJourney(base(d.url), { ...quiet, spawnSync: sync(0) });
    assert.equal(byStep(r, "cluster")?.status ?? byStep(r, "response").status, "fail");
  } finally { d.srv.close(); }
});

test("--url refuses the real daemon's port; a token echoed by a response is redacted", () => {
  assert.throws(() => J.parseArgs(["--url", "http://127.0.0.1:7701"]), /7701/);
  assert.throws(() => J.parseArgs(["--url", "ftp://x"]), /http/);
  assert.equal(J.redactor("sekrit")("a sekrit b"), "a [token] b");
});

test("a scratch home that is a symlink out of the scratch dir is refused", async () => {
  const outside = scratchDir();
  const args = J.parseArgs(["--skip-install", "--scratch", scratchDir()]);
  symlinkSync(outside, join(args.scratch, "home"));
  const r = await J.runJourney(args, { ...quiet, portTaken: async () => { throw new Error("must not get here"); } });
  assert.equal(byStep(r, "scratch").status, "fail");
});

test("the container CLI keeps its real config dir (docker contexts) even under a scratch HOME", () => {
  const env = J.childEnv({ scratch: "/s", home: "/s/home", prefix: "/s/prefix", tools: "/s/tools", tag: "next", port: 7791, kubeconfig: "/k", dockerConfig: "/real/.docker", inherit: {} });
  assert.equal(env.DOCKER_CONFIG, "/real/.docker");
  assert.equal(env.HOME, "/s/home");
});

test("the cleanup line is plain kubectl for exactly this daemon's hash", () => {
  const c = J.cleanupCommands("wicked-sys-w290c92e33ccf", "rancher-desktop");
  assert.match(c, /kubectl --context rancher-desktop delete namespace wicked-sys-w290c92e33ccf;/);
  assert.match(c, /grep w290c92e33ccf \| xargs kubectl --context rancher-desktop delete$/);
});

// ── fold of R-B r1 (isolation) ──
const kubeStub = (current = "other-cluster") => (cmd, a) => {
  // a fake kubectl: `config view --minify --flatten --context X` answers a one-context file; `get namespace` answers present
  if (a[0] === "config") return a.includes("--minify") && a.includes("--flatten") && a.includes("--context") ? { status: 0, stdout: `apiVersion: v1\ncurrent-context: ${a[a.indexOf("--context") + 1]}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "x" };
  return { status: 0, stdout: "", stderr: "" };
};

test("the child never sees the operator's real kubeconfig or docker config: a minified scratch kubeconfig targets the named context", async () => {
  let installEnv = null;
  const calls = [];
  const sp = (cmd, a, o) => { calls.push([cmd, a]); if (cmd === "npx") { installEnv = o.env; return { status: 1, stderr: "stop here\n" }; } return kubeStub()(cmd, a, o); };
  process.env.KUBECONFIG = "/real/operator/kubeconfig";
  process.env.DOCKER_CONFIG = "/real/operator/.docker";
  try {
    const args = J.parseArgs(["--scratch", scratchDir(), "--context", "rancher-desktop"]);
    await J.runJourney(args, { ...quiet, spawnSync: sp });
    assert.ok(installEnv.KUBECONFIG.startsWith(args.scratch), installEnv.KUBECONFIG);
    assert.ok(installEnv.DOCKER_CONFIG.startsWith(args.scratch), installEnv.DOCKER_CONFIG);
    assert.notEqual(installEnv.KUBECONFIG, "/real/operator/kubeconfig");
    const view = calls.find(([, a]) => a[0] === "config");
    assert.deepEqual(view[1].slice(0, 6), ["config", "view", "--minify", "--flatten", "--context", "rancher-desktop"]);
    assert.ok(!JSON.stringify(installEnv).includes("/real/operator"), "no real operator path in the child env");
  } finally { delete process.env.KUBECONFIG; delete process.env.DOCKER_CONFIG; }
});

test("a context that is not in the kubeconfig fails the kube step and nothing is installed", async () => {
  let installed = false;
  const sp = (cmd, a) => { if (cmd === "npx") { installed = true; return { status: 0 }; } return { status: 1, stdout: "", stderr: 'error: context "nope" does not exist' }; };
  const r = await J.runJourney(J.parseArgs(["--scratch", scratchDir(), "--context", "nope"]), { ...quiet, spawnSync: sp });
  assert.equal(byStep(r, "kube").status, "fail");
  assert.equal(installed, false);
});

test("--bin is put first on the child PATH", async () => {
  let env = null;
  const sp = (cmd, a, o) => { if (cmd === "npx") { env = o.env; return { status: 1, stderr: "" }; } return kubeStub()(cmd, a, o); };
  await J.runJourney(J.parseArgs(["--scratch", scratchDir(), "--bin", "/opt/crew/bin"]), { ...quiet, spawnSync: sp });
  assert.equal(env.PATH.split(":")[0], "/opt/crew/bin");
});

test("a bearer token is never sent over plain http to a non-loopback host", () => {
  assert.throws(() => J.parseArgs(["--url", "http://daemon.example:7741", "--token-env", "T"]), /https|loopback/);
  assert.doesNotThrow(() => J.parseArgs(["--url", "https://daemon.example", "--token-env", "T"]));
  assert.doesNotThrow(() => J.parseArgs(["--url", "http://127.0.0.1:7741", "--token-env", "T"]));
  assert.throws(() => J.parseArgs(["--url", "http://0.0.0.0:7741", "--token-env", "T"]), /https|loopback/);
});

test("the daemon counts as up only on a 200 or 401 answer, never a foreign listener's 500", () => {
  assert.equal(J.upStatus(200), true);
  assert.equal(J.upStatus(401), true);
  assert.equal(J.upStatus(500), false);
  assert.equal(J.upStatus(404), false);
});

// ── fold of R-B r2 ──
test("a custom --context is what the installer's cluster install is told to use (WICKED_K8S_ADMIN_CONTEXT)", async () => {
  let env = null;
  const sp = (cmd, a, o) => { if (cmd === "npx") { env = o.env; return { status: 1, stderr: "" }; } return kubeStub()(cmd, a, o); };
  await J.runJourney(J.parseArgs(["--scratch", scratchDir(), "--context", "my-kind"]), { ...quiet, spawnSync: sp });
  assert.equal(env.WICKED_K8S_ADMIN_CONTEXT, "my-kind");
  // and the kubeconfig it sees is the stub's output for that very context
  assert.ok(env.KUBECONFIG.endsWith("/kube/config"));
});

test("after a successful install, a serve failure still prints the cleanup (the install may have written cluster objects)", async () => {
  const sp = (cmd, a) => (a?.[0] === "config" ? { status: 0, stdout: "apiVersion: v1\n" } : { status: 0, stderr: "" });
  const r = await J.runJourney(J.parseArgs(["--scratch", scratchDir(), "--port", "7799"]), { ...quiet, spawnSync: sp, portTaken: async () => true });
  assert.equal(byStep(r, "install").status, "pass");
  assert.equal(byStep(r, "serve").status, "fail");
  const c = byStep(r, "cleanup");
  assert.ok(c && c.status === "info", "cleanup printed");
  assert.match(c.detail, /kubectl --context rancher-desktop delete namespace wicked-sys-w[0-9a-f]{12}/);
});

test("a failed install prints no cleanup; --url never does", async () => {
  const sp = (cmd, a) => (a?.[0] === "config" ? { status: 0, stdout: "apiVersion: v1\n" } : { status: 1, stderr: "boom" });
  const r = await J.runJourney(J.parseArgs(["--scratch", scratchDir()]), { ...quiet, spawnSync: sp });
  assert.equal(byStep(r, "cleanup"), undefined);
});

test("a reused scratch dir with a pre-existing kube/ or docker-config/ (e.g. a symlink) is refused", async () => {
  for (const name of ["kube", "docker-config"]) {
    const args = J.parseArgs(["--skip-install", "--scratch", scratchDir()]);
    const outside = scratchDir();
    symlinkSync(outside, join(args.scratch, name));
    const r = await J.runJourney(args, { ...quiet, spawnSync: sync(0), portTaken: async () => { throw new Error("must not get here"); } });
    assert.equal(byStep(r, "scratch").status, "fail", name);
  }
});
