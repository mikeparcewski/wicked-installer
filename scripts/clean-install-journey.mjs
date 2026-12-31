#!/usr/bin/env node
// clean-install-journey.mjs: the automated clean-install journey (wicked-installer#86).
//
// Installs wicked-crew into a SCRATCH home and prefix, starts the daemon on a scratch port with a
// scratch state home, and reports pass/fail per step: install, daemon start, health, roster, cluster,
// the daemon's own namespace. It never touches your real home, state home or the default port (7701),
// and it never signs a seat in: sign-in is a person's step, so the roster step reports each seat's
// standing as information, not as a failure.
//
//   node scripts/clean-install-journey.mjs --tag next            # install the wicked-* packages at their next (RC) dist-tag
//   node scripts/clean-install-journey.mjs --tag latest --port 7791
//   node scripts/clean-install-journey.mjs --skip-install --bin <dir holding wicked-crew>
//   node scripts/clean-install-journey.mjs --url http://127.0.0.1:7741 --token-env MY_TOKEN_VAR --state-home <its state home>
//
// Known limits: only the direct child process is stopped (no process group); a reused --scratch dir is not checked for
// freshness beyond its home/prefix/tmp; the install can still write to the ONE named context's cluster (that is its job).
//
// Isolation: the installer and daemon run with a WHITELISTED environment (no inherited CLAUDE_CONFIG_DIR, bus,
// governance or estate overrides, no token variable, a kubeconfig cut to the one --context, a scratch docker config) and a PATH holding only the scratch prefix, a scratch tools
// dir of symlinks to the few tools the journey needs, and /usr/bin:/bin, so a wicked package already installed on
// this machine is never discovered or upgraded. The installer may run `wicked-core cluster install` for the scratch
// state home: that leaves a namespace in the cluster, so the report ends with the command that removes it.
//
// Exit 0 when no step failed; 1 otherwise. `--json` prints one JSON document instead of the table.
// A bearer token (daemon under auth=required) is read from the named environment variable inside this
// process and sent as a header only; it is never printed, logged or written.
import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PORT = 7791;
export const CONTEXT = "rancher-desktop";

/** A step's outcome. `pass` | `fail` | `skip` | `info`. */
const result = (step, status, detail, hint = null) => ({ step, status, detail, hint });

/** Parse argv (pure). Throws on an unknown flag or a bad value so a typo never runs a journey. */
export function parseArgs(argv) {
  const a = { tag: "latest", installerTag: "latest", port: DEFAULT_PORT, scratch: null, skipInstall: false, bin: null, url: null, tokenEnv: null, stateHome: null, context: CONTEXT, json: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${f} needs a value`);
      return v;
    };
    if (f === "--tag") a.tag = val();
    else if (f === "--installer-tag") a.installerTag = val();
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
  for (const [flag, v] of [["--tag", a.tag], ["--installer-tag", a.installerTag]]) if (!/^[A-Za-z0-9._-]+$/.test(v)) throw new Error(`${flag} must be a dist-tag or version (letters, digits, . _ -)`);
  if (a.url !== null) {
    let u;
    try { u = new URL(a.url); } catch { throw new Error("--url must be a URL"); }
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("--url must be http or https");
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (a.tokenEnv !== null && u.protocol === "http:" && !loopback) throw new Error("--token-env over plain http is only allowed to a loopback host; use https");
    if (loopback && (u.port === "7701")) throw new Error("--url names port 7701, the real daemon's; pick another");
  }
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

/** The cleanup for one scratch daemon's cluster objects, as plain kubectl (the engine's `cluster uninstall` failed under a
 *  cleared environment with "context not found"): its namespace, then the role, binding and admission policy and binding
 *  named with the same hash. Only objects carrying THIS namespace's hash are matched. */
export function cleanupCommands(ns, context) {
  const hash = ns.replace(/^wicked-sys-/, "");
  const k = `kubectl --context ${context}`;
  return `${k} delete namespace ${ns}; ${k} get clusterrole,clusterrolebinding,validatingadmissionpolicy,validatingadmissionpolicybinding -o name | grep ${hash} | xargs ${k} delete`;
}

/** Redact the bearer token (and its header form) from any text before it is shown. */
export function redactor(token) {
  if (!token) return (t) => t;
  return (t) => String(t).split(token).join("[token]");
}

async function getJson(base, path, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  // redirect: manual, so a redirect can never carry the token (or the request) to another address.
  const res = await fetch(`${base}${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body };
}

/** Is something already listening on 127.0.0.1:port? (an occupied port must never read as our daemon) */
export function portTaken(port) {
  return new Promise((ok) => {
    const c = createConnection({ port, host: "127.0.0.1" });
    c.once("connect", () => { c.destroy(); ok(true); });
    c.once("error", () => ok(false));
    c.setTimeout(2000, () => { c.destroy(); ok(false); });
  });
}

/** A daemon answers health with 200, or 401 when it wants a token; any other status is not it (a foreign listener). */
export const upStatus = (status) => status === 200 || status === 401;

/** Wait for the daemon to answer; give up early when its process has already exited. */
async function waitHealthy(base, token, ms, exited) {
  const end = Date.now() + ms;
  while (Date.now() < end && !exited()) {
    try { if (upStatus((await getJson(base, "/api/v1/health", token)).status)) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** Tools the journey may use, resolved on the caller's PATH and linked into the scratch tools dir. */
const TOOLS = ["node", "npm", "npx", "git", "python3", "uv", "gh", "kubectl", "docker", "nerdctl", "rdctl", "claude", "codex", "curl", "sh"];

function linkTools(dir, pathVar, extraDirs) {
  mkdirSync(dir, { recursive: true });
  const found = [];
  for (const name of TOOLS) {
    for (const d of [...pathVar.split(delimiter), ...extraDirs]) {
      const p = d && join(d, name);
      if (p && existsSync(p)) { try { symlinkSync(p, join(dir, name)); found.push(name); } catch { /* already linked */ } break; }
    }
  }
  return found;
}

/** The only environment the installer and daemon see: scratch HOME and prefix, no inherited wicked/Claude/bus
 *  overrides and no token. */
export function childEnv({ scratch, home, prefix, tools, tag, port, kubeconfig, kubectl, dockerConfig, dockerHost = null, bin = null, context = null, inherit = process.env }) {
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: join(scratch, "tmp"), CREW_PORT: String(port),
    npm_config_prefix: prefix, npm_config_cache: join(scratch, "npm-cache"), npm_config_tag: tag, npm_config_update_notifier: "false",
    KUBECONFIG: kubeconfig,
    PATH: [...(bin ? [bin] : []), join(prefix, "bin"), join(home, ".local", "bin"), tools, "/usr/bin", "/bin"].join(delimiter),
  };
  for (const k of ["LANG", "LC_ALL", "TERM", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) if (inherit[k]) env[k] = inherit[k];
  if (kubectl) env.WICKED_KUBECTL = kubectl;
  // The installer's cluster install must target the context the minified kubeconfig actually holds.
  if (context) env.WICKED_K8S_ADMIN_CONTEXT = context;
  // The container CLI gets a scratch config dir (no operator contexts or credentials) and the engine's socket named
  // explicitly, so it cannot reach whatever the operator's current docker context points at.
  env.DOCKER_CONFIG = dockerConfig;
  if (dockerHost) env.DOCKER_HOST = dockerHost;
  return env;
}

/** The operator's buildx plugin, and nothing else of their docker config, for the child's scratch config: one symlink
 *  at <scratch docker config>/cli-plugins/docker-buildx. Looks in <real config>/cli-plugins and in the absolute
 *  `cliPluginsExtraDirs` the real config.json names (only that key is read). Writes no config.json, so no auths,
 *  credsStore, credHelpers or contexts reach the child. System plugin dirs (/usr/lib/docker/cli-plugins, ...) need no
 *  link: docker searches them whatever DOCKER_CONFIG says. Returns the linked plugin, or null. */
export function linkBuildxPlugin(realConfigDir, scratchConfigDir, platform = process.platform) {
  const name = platform === "win32" ? "docker-buildx.exe" : "docker-buildx";
  const dirs = [join(realConfigDir, "cli-plugins")];
  try {
    const extra = JSON.parse(readFileSync(join(realConfigDir, "config.json"), "utf8"))?.cliPluginsExtraDirs;
    if (Array.isArray(extra)) for (const d of extra) if (typeof d === "string" && isAbsolute(d)) dirs.push(d);
  } catch { /* no readable config: only the cli-plugins dir */ }
  for (const d of dirs) {
    let target;
    try { target = realpathSync(join(d, name)); } catch { continue; }
    let st;
    try { st = statSync(target); } catch { continue; }
    if (!st.isFile() || (platform !== "win32" && (st.mode & 0o111) === 0)) continue;
    const pluginDir = join(scratchConfigDir, "cli-plugins");
    mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(pluginDir, name));
    return target;
  }
  return null;
}

/** Does the docker CLI build with BuildKit in exactly the child's environment? `docker buildx version` must answer and
 *  DOCKER_BUILDKIT must not turn BuildKit off; without it crew's floor image is built with an empty launcher. */
export function childBuilder(docker, env, spawnSyncFn = spawnSync) {
  if (/^(0|false|f)$/i.test(String(env.DOCKER_BUILDKIT ?? "").trim())) {
    return result("builder", "fail", "DOCKER_BUILDKIT turns BuildKit off in the child's environment", "unset DOCKER_BUILDKIT");
  }
  const r = spawnSyncFn(docker, ["buildx", "version"], { env, encoding: "utf8", timeout: 15_000 });
  if (r.status === 0) return result("builder", "pass", `docker buildx answers in the child's environment: ${String(r.stdout ?? "").trim().split("\n")[0].slice(0, 120)}`);
  return result("builder", "fail", `docker buildx version failed in the child's environment (${r.error ? "did not run" : `exit ${r.status}`}), so crew's floor image would be built with an empty launcher`,
    "install the buildx plugin for this docker (docs/INSTALL.md, Docker image builder (buildx)); the child keeps only the plugin from your docker config");
}

const real = (p) => { try { return realpathSync(p); } catch { return p; } };

/** Run the journey. `deps` lets a test replace the process and network edges. */
export async function runJourney(args, deps = {}) {
  const out = [];
  const spawnSyncFn = deps.spawnSync ?? spawnSync;
  const spawnFn = deps.spawn ?? spawn;
  const fetchJson = deps.getJson ?? getJson;
  const taken = deps.portTaken ?? portTaken;
  const ownsScratch = args.scratch === null;
  const scratch = args.scratch ?? mkdtempSync(join(tmpdir(), "wicked-journey-"));
  const realHome = process.env.HOME ?? "";
  const token = args.tokenEnv ? process.env[args.tokenEnv] ?? null : null;
  const hide = redactor(token);
  const fail = (step, detail, hint = null) => out.push(result(step, "fail", hide(detail), hint && hide(hint)));
  let child = null;
  let exited = false;
  let installOk = false;
  let cleanupShown = false;
  const showCleanup = () => {
    if (cleanupShown || args.url || !installOk) return;
    cleanupShown = true;
    const ns = daemonNamespace(stateHome);
    out.push(result("cleanup", "info", `the scratch daemon's namespace ${ns} and its cluster-scoped objects may stay in the cluster (the install may have created them). Remove exactly them with: ${cleanupCommands(ns, args.context)}`));
  };
  let keep = args.keep;
  const logFile = join(scratch, "serve.log");

  // Directories are made fresh and must resolve inside the scratch dir (a symlink to the real home is refused).
  const home = join(scratch, "home");
  const prefix = join(scratch, "prefix");
  const stateHome = join(home, ".wicked-crew");
  for (const d of [scratch, home, prefix, join(scratch, "tmp")]) mkdirSync(d, { recursive: true });
  for (const d of [home, prefix, join(scratch, "tmp")]) {
    const r = real(d);
    if (!r.startsWith(`${real(scratch)}/`) || (realHome && real(realHome) === r)) { fail("scratch", `${d} resolves outside the scratch directory`, "use an empty scratch directory"); return { scratch, steps: out }; }
  }
  const toolsDir = join(scratch, "tools");
  const linked = linkTools(toolsDir, process.env.PATH ?? "", [join(realHome, ".rd", "bin")]);
  // Nothing of the operator's cluster or container credentials reaches the installer: a kubeconfig minified to the ONE
  // named context (the others, and the current-context, are unreachable) and a scratch docker config that names the
  // engine socket explicitly. The install may write cluster-scoped objects, so it must only ever see --context.
  const kubeDir = join(scratch, "kube");
  const kubeconfig = join(kubeDir, "config");
  const dockerDir = join(scratch, "docker-config");
  // A reused scratch dir must not hand us a pre-made kube/ or docker-config/ (a symlink there would send the kubeconfig
  // we write, or the docker config the child reads, somewhere else).
  for (const d of [kubeDir, dockerDir]) {
    let present = true;
    try { lstatSync(d); } catch { present = false; }
    if (present) { fail("scratch", `${d} already exists; use an empty scratch directory`, "pass a fresh --scratch, or none"); return { scratch, steps: out }; }
  }
  mkdirSync(kubeDir, { recursive: true, mode: 0o700 });
  mkdirSync(dockerDir, { recursive: true, mode: 0o700 });
  // The user's builder survives the scratch config: only the buildx plugin is linked in, never config.json.
  linkBuildxPlugin(process.env.DOCKER_CONFIG || join(realHome, ".docker"), dockerDir);
  const needsKube = !(args.url && !args.stateHome);
  if (needsKube) {
    const view = spawnSyncFn(linked.includes("kubectl") ? join(toolsDir, "kubectl") : "kubectl", ["config", "view", "--minify", "--flatten", "--context", args.context], { env: { HOME: realHome, PATH: `${toolsDir}${delimiter}/usr/bin:/bin`, ...(process.env.KUBECONFIG ? { KUBECONFIG: process.env.KUBECONFIG } : {}) }, encoding: "utf8", timeout: 30_000 });
    if (view.status !== 0 || !view.stdout) { fail("kube", `context ${args.context} could not be read from your kubeconfig: ${(view.stderr ?? "").trim().split("\n")[0].slice(0, 160)}`, "pass --context <name of a context that exists>"); return { scratch, steps: out }; }
    writeFileSync(kubeconfig, view.stdout, { mode: 0o600 });
  }
  const sock = join(realHome, ".rd", "docker.sock");
  const dockerHost = process.env.DOCKER_HOST ?? (existsSync(sock) ? `unix://${sock}` : null);
  const env = childEnv({ scratch, home, prefix, tools: toolsDir, tag: args.tag, port: args.port, kubeconfig, kubectl: linked.includes("kubectl") ? join(toolsDir, "kubectl") : null, dockerConfig: dockerDir, dockerHost, bin: args.bin ? resolve(args.bin) : null, context: args.context });
  if (args.tokenEnv && !token) fail("token", `--token-env ${args.tokenEnv} names a variable that is not set`);

  const finish = async () => {
    if (child && !exited && typeof child.pid === "number") {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      const end = Date.now() + 5000;
      while (!exited && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      if (!exited) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }
    if (ownsScratch && !keep && !deps.keepScratch) rmSync(scratch, { recursive: true, force: true });
  };
  const onSignal = (sig) => { finish().finally(() => process.exit(sig === "SIGINT" ? 130 : 143)); };
  if (!deps.noSignals) for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, onSignal);

  try {
    // The install and the daemon build crew's floor image with this docker: prove BuildKit first, as the child sees it.
    if (!args.url) {
      if (linked.includes("docker")) out.push(childBuilder(join(toolsDir, "docker"), env, spawnSyncFn));
      else out.push(result("builder", "info", "no docker CLI on PATH; the docker builder was not checked"));
      if (out[out.length - 1].status === "fail") { keep = true; return { scratch, steps: out }; }
    }
    if (args.skipInstall || args.url) out.push(result("install", "skip", args.url ? "using the daemon at --url" : "--skip-install"));
    else {
      const r = spawnSyncFn("npx", ["-y", `wicked-installer@${args.installerTag}`, "install", "wicked-crew"], { env, encoding: "utf8", timeout: 600_000 });
      if (r.status === 0) installOk = true;
      if (r.status === 0) out.push(result("install", "pass", `wicked-installer@${args.installerTag} install wicked-crew (packages at tag ${args.tag})`));
      else { keep = true; fail("install", `installer exited ${r.status}: ${(r.stderr ?? "").trim().split("\n").pop()?.slice(0, 160)}`, `scratch kept at ${scratch}`); }
    }
    if (out.some((s) => s.status === "fail")) return { scratch, steps: out };

    let base = args.url;
    if (!base) {
      base = `http://127.0.0.1:${args.port}`;
      if (await taken(args.port)) { fail("serve", `port ${args.port} is already in use, so this journey cannot start its own daemon`, "pass --port <free port>"); return { scratch, steps: out }; }
      const fd = openSync(logFile, "a");
      child = spawnFn("wicked-crew", ["serve", "--port", String(args.port)], { env, stdio: ["ignore", fd, fd] });
      child.once?.("error", () => { exited = true; });
      child.once?.("exit", () => { exited = true; });
      const up = await (deps.waitHealthy ?? waitHealthy)(base, token, 60_000, () => exited);
      if (up) out.push(result("serve", "pass", `wicked-crew serve on port ${args.port}, state home under the scratch dir`));
      else {
        keep = true;
        let tail = "";
        try { tail = readFileSync(logFile, "utf8").trim().split("\n").slice(-1)[0].slice(0, 160); } catch { /* no log */ }
        fail("serve", `${exited ? "the daemon exited" : "the daemon did not answer within 60 s"}${tail ? `: ${tail}` : ""}`, `is wicked-crew on the scratch PATH? log: ${logFile}`);
        return { scratch, steps: out };
      }
    }
    const step = async (name, path, check) => {
      try { const r = await fetchJson(base, path, token); out.push(check(r.status, r.body)); }
      catch (e) { fail(name, `GET ${path} failed: ${e?.cause?.code ?? e?.name ?? "error"}`, "is the daemon up? (--url, --token-env)"); }
    };
    const safe = (fn) => (st, body) => { try { return fn(st, body); } catch { return result("check", "fail", "unexpected response shape"); } };
    await step("health", "/api/v1/health", safe(checkHealth));
    await step("roster", "/api/v1/roster", safe(checkRoster));
    await step("cluster", "/api/v1/system", safe(checkCluster));
    for (const r of out) if (r.step === "check") r.step = "response";
    if (out.find((x) => x.step === "cluster")?.status === "skip") out.push(result("namespace", "skip", "no cluster on this floor"));
    else if (args.url && !args.stateHome) out.push(result("namespace", "skip", "the daemon at --url has its own state home; pass --state-home <path> to check its namespace"));
    else {
      const home2 = args.stateHome ?? stateHome;
      const ns = daemonNamespace(home2);
      const k = spawnSyncFn(env.WICKED_KUBECTL ?? "kubectl", ["--context", args.context, "get", "namespace", ns], { env, encoding: "utf8", timeout: 30_000 });
      out.push(checkNamespace(ns, k.status, `${k.stderr ?? ""}`, `wicked-core cluster install --admin-context ${args.context} --home <the daemon's state home>`));
      showCleanup();
    }
  } catch (e) {
    fail("journey", `unexpected error: ${e?.message ?? e}`);
  } finally {
    if (!deps.noSignals) for (const sig of ["SIGINT", "SIGTERM"]) process.removeListener(sig, onSignal);
    showCleanup();
    await finish();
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
  const hide = redactor(args.tokenEnv ? process.env[args.tokenEnv] : null);
  const { steps } = await runJourney(args);
  const failed = steps.filter((s) => s.status === "fail").length;
  console.log(hide(args.json ? JSON.stringify({ steps, failed }, null, 2) : `${render(steps)}\n\n${failed === 0 ? "JOURNEY OK" : `JOURNEY FAILED: ${failed} step(s)`}`));
  process.exit(failed === 0 ? 0 : 1);
}
