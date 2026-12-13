#!/usr/bin/env node
// clean-install-journey.mjs: the automated clean-install journey (wicked-installer#86).
//
// Installs wicked-crew into a SCRATCH home and prefix, starts the daemon on a scratch port with a
// scratch state home, and reports pass/fail per step: install, daemon start, health, roster, cluster,
// the daemon's own namespace. It never touches your real home, state home or the default port (7701),
// and it never signs a seat in: sign-in is a person's step, so the roster step reports each seat's
// standing as information, not as a failure.
//
//   node scripts/clean-install-journey.mjs --tag next            # the next (RC) dist-tag
//   node scripts/clean-install-journey.mjs --tag latest --port 7791
//   node scripts/clean-install-journey.mjs --skip-install --bin <dir holding wicked-crew>
//   node scripts/clean-install-journey.mjs --url http://127.0.0.1:7741 --token-env MY_TOKEN_VAR --state-home <its state home>
//
// Exit 0 when no step failed; 1 otherwise. `--json` prints one JSON document instead of the table.
// A bearer token (daemon under auth=required) is read from the named environment variable inside this
// process and sent as a header only; it is never printed, logged or written.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PORT = 7791;
export const CONTEXT = "rancher-desktop";

/** A step's outcome. `pass` | `fail` | `skip` | `info`. */
const result = (step, status, detail, hint = null) => ({ step, status, detail, hint });

/** Parse argv (pure). Throws on an unknown flag or a bad value so a typo never runs a journey. */
export function parseArgs(argv) {
  const a = { tag: "latest", port: DEFAULT_PORT, scratch: null, skipInstall: false, bin: null, url: null, tokenEnv: null, stateHome: null, context: CONTEXT, json: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${f} needs a value`);
      return v;
    };
    if (f === "--tag") a.tag = val();
    else if (f === "--port") a.port = Number(val());
    else if (f === "--scratch") a.scratch = val();
    else if (f === "--bin") a.bin = val();
    else if (f === "--url") a.url = val();
    else if (f === "--token-env") a.tokenEnv = val();
    else if (f === "--state-home") a.stateHome = val();
    else if (f === "--context") a.context = val();
    else if (f === "--skip-install") a.skipInstall = true;
    else if (f === "--json") a.json = true;
    else if (f === "--keep") a.keep = true;
    else throw new Error(`unknown option ${f}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(a.tag)) throw new Error("--tag must be a dist-tag or version (letters, digits, . _ -)");
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error("--port must be 1-65535");
  if (a.port === 7701 && a.url === null) throw new Error("--port 7701 is the real daemon's port; pick another");
  return a;
}

/** The daemon's own namespace: `wicked-sys-w` + the first 12 hex of sha256 of the canonical state home
 *  (wicked-core src/k8s/mod.rs `daemon_namespace_name`; crew `gatewayNamespace`). */
export function daemonNamespace(stateHome) {
  let canon = stateHome;
  try { canon = realpathSync(stateHome); } catch { /* not there yet: the path itself */ }
  return `wicked-sys-w${createHash("sha256").update(canon).digest("hex").slice(0, 12)}`;
}

export function checkHealth(status, body) {
  if (status !== 200) return result("health", "fail", `GET /api/v1/health answered ${status}`, status === 401 ? "the daemon wants a bearer token: pass --token-env <VAR>" : "check the daemon's log in the scratch dir");
  if (body?.status !== "ok") return result("health", "fail", `health status is ${JSON.stringify(body?.status)}, not "ok"`, "read warnings in GET /api/v1/health");
  return result("health", "pass", `status ok${body.version ? `, version ${body.version}` : ""}`);
}

/** The roster must list seats; a signed-out seat is information (a person signs in), not a failure. */
export function checkRoster(status, body) {
  if (status !== 200) return result("roster", "fail", `GET /api/v1/roster answered ${status}`);
  const seats = Array.isArray(body?.roster) ? body.roster : null;
  if (seats === null || seats.length === 0) return result("roster", "fail", "the roster is empty", "wicked-garden and the seat CLIs must be installed");
  const states = seats.map((s) => `${s.key}:${s.signed_in === true ? "signed-in" : "signed-out"}`).join(" ");
  return result("roster", "pass", `${seats.length} seats (${states}); signing in is your step, in Studio > Helpers`);
}

/** The cluster row of GET /api/v1/system. */
export function checkCluster(status, body) {
  if (status !== 200) return result("cluster", "fail", `GET /api/v1/system answered ${status}`);
  const row = (body?.infra ?? []).find((r) => r.key === "cluster");
  if (!row) return result("cluster", "fail", "no cluster row in /system");
  if (row.state === "off") return result("cluster", "skip", `not used on this floor: ${row.reason}`);
  if (row.state === "ok") return result("cluster", "pass", row.reason);
  return result("cluster", "fail", `${row.state}: ${row.reason}`, row.remedy ?? null);
}

/** The daemon's own namespace exists (a fresh state home boots "cluster ok" without it until
 *  `wicked-core cluster install`; seat sign-in then fails with "namespaces ... not found"). */
export function checkNamespace(ns, getRc, getErr, installCmd) {
  if (getRc === 0) return result("namespace", "pass", `${ns} exists`);
  if (/NotFound|not found/i.test(getErr)) return result("namespace", "fail", `${ns} is missing, so seat sign-in will fail`, installCmd);
  return result("namespace", "fail", `could not read ${ns}: ${getErr.split("\n")[0].slice(0, 160)}`, "is Kubernetes running?");
}

async function getJson(base, path, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body };
}

async function waitHealthy(base, token, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await getJson(base, "/api/v1/health", token)).status > 0) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function which(name, env) {
  for (const d of (env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, name))) return join(d, name);
  return null;
}

/** Run the journey. `deps` lets a test replace the process and network edges. */
export async function runJourney(args, deps = {}) {
  const out = [];
  const spawnSyncFn = deps.spawnSync ?? spawnSync;
  const spawnFn = deps.spawn ?? spawn;
  const fetchJson = deps.getJson ?? getJson;
  const scratch = args.scratch ?? mkdtempSync(join(tmpdir(), "wicked-journey-"));
  const home = join(scratch, "home");
  const prefix = join(scratch, "prefix");
  const state = join(home, "wicked");
  for (const d of [home, prefix, state]) mkdirSync(d, { recursive: true });
  const realHome = process.env.HOME ?? "";
  const kubeconfig = process.env.KUBECONFIG ?? join(realHome, ".kube", "config");
  const bin = args.bin ?? join(prefix, "bin");
  const env = {
    ...process.env,
    HOME: home, WICKED_HOME: state, CREW_PORT: String(args.port),
    npm_config_prefix: prefix, npm_config_cache: join(scratch, "npm-cache"),
    KUBECONFIG: kubeconfig,
    PATH: `${bin}${delimiter}${join(home, ".local", "bin")}${delimiter}${process.env.PATH ?? ""}`,
  };
  const kubectl = which("kubectl", process.env) ?? join(realHome, ".rd", "bin", "kubectl");
  if (existsSync(kubectl)) env.WICKED_KUBECTL = kubectl;
  const token = args.tokenEnv ? process.env[args.tokenEnv] ?? null : null;
  if (args.tokenEnv && !token) out.push(result("token", "fail", `--token-env ${args.tokenEnv} names a variable that is not set`));
  let child = null;

  try {
    if (args.skipInstall || args.url) out.push(result("install", "skip", args.url ? "using the daemon at --url" : "--skip-install"));
    else {
      const r = spawnSyncFn("npx", ["-y", `wicked-installer@${args.tag}`, "install", "wicked-crew"], { env, encoding: "utf8", timeout: 600_000 });
      out.push(r.status === 0 ? result("install", "pass", `wicked-installer@${args.tag} install wicked-crew`) : result("install", "fail", `installer exited ${r.status}: ${(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 160)}`, "re-run with the same --scratch to keep the npm cache"));
    }
    if (out.some((s) => s.status === "fail")) return { scratch, steps: out };

    let base = args.url;
    if (!base) {
      base = `http://127.0.0.1:${args.port}`;
      child = spawnFn("wicked-crew", ["serve", "--port", String(args.port)], { env, stdio: "ignore", detached: false });
      const up = await (deps.waitHealthy ?? waitHealthy)(base, token, 60_000);
      out.push(up ? result("serve", "pass", `wicked-crew serve on port ${args.port}, state home under the scratch dir`) : result("serve", "fail", "the daemon did not answer within 60 s", "is wicked-crew on PATH (--bin)?"));
      if (!up) return { scratch, steps: out };
    }
    const h = await fetchJson(base, "/api/v1/health", token);
    out.push(checkHealth(h.status, h.body));
    const r = await fetchJson(base, "/api/v1/roster", token);
    out.push(checkRoster(r.status, r.body));
    const s = await fetchJson(base, "/api/v1/system", token);
    out.push(checkCluster(s.status, s.body));
    if (out.find((x) => x.step === "cluster")?.status === "skip") out.push(result("namespace", "skip", "no cluster on this floor"));
    else if (args.url && !args.stateHome) out.push(result("namespace", "skip", "the daemon at --url has its own state home; pass --state-home <path> to check its namespace"));
    else {
      const ns = daemonNamespace(args.stateHome ?? state);
      const k = spawnSyncFn(env.WICKED_KUBECTL ?? "kubectl", ["--context", args.context, "get", "namespace", ns], { env, encoding: "utf8", timeout: 30_000 });
      out.push(checkNamespace(ns, k.status, `${k.stderr ?? ""}`, `wicked-core cluster install --admin-context ${args.context} --home <the daemon's state home>`));
    }
  } finally {
    if (child && typeof child.pid === "number") { try { child.kill("SIGTERM"); } catch { /* gone */ } }
    if (!args.keep && !args.scratch && !deps.keepScratch) rmSync(scratch, { recursive: true, force: true });
  }
  return { scratch, steps: out };
}

export function render(steps) {
  const tag = { pass: "PASS", fail: "FAIL", skip: "SKIP", info: "INFO" };
  return steps.map((s) => `${tag[s.status]}  ${s.step.padEnd(10)} ${s.detail}${s.hint ? `\n            fix: ${s.hint}` : ""}`).join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`clean-install-journey: ${e.message}`); process.exit(2); }
  const { steps } = await runJourney(args);
  console.log(args.json ? JSON.stringify({ steps }, null, 2) : render(steps));
  const failed = steps.filter((s) => s.status === "fail").length;
  console.log(args.json ? "" : `\n${failed === 0 ? "JOURNEY OK" : `JOURNEY FAILED: ${failed} step(s)`}`);
  process.exit(failed === 0 ? 0 : 1);
}
