/**
 * Capability readiness (EXP-01): is what the installer delivered actually RUNNABLE here?
 *
 * The install result already says what happened per product and CLI — `registered` (wired into
 * the host), `copied` (files placed, nothing registered), `acquired` (a binary), `manual`. None of
 * those answers "will the capability run?": Garden's skills copied into Codex reach their scripts
 * only through the `wicked-garden` launcher and a Python 3 interpreter, and its evidence gate needs
 * the `wicked-vault` backend. This module checks each capability's declared needs
 * (registry.json `capabilities`) and answers `ready` or `pending`, with the reason and the remedy.
 *
 * The central check looks up executables, runs declared doctors, Python and Node version probes,
 * `uv --version` and `uv sync --help`, and delegates cluster checks to kubernetes.ts. UV_OFFLINE=1
 * is passed to doctors and uv. No Crew startup or real package sync is attempted. A shell shim
 * may have its own behavior. Git probes ask for the version and commit identity.
 * Online readiness can also use `npm view <pkg> version` and `gh auth status`.
 * An `npx` fallback is NEVER counted as ready: it resolves a
 * package at first use, which needs the network and a registry that answers — "resolvable" is not
 * "runnable offline" — so a missing launcher with a reachable fallback is still `pending`.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { prepareClaudeSpawn, probeOnPath } from "./claude-plugin.js";
import type { Capability, CapabilityNeed, Product } from "./types.js";
import { dirname, join } from "node:path";
import { findInstalledBinary, pathFix } from "./release-binary.js";
import { detectInstallMode, npmGlobalPrefix, pathGuidance } from "./path-guidance.js";
import { applePlaceholder, gitTools, type GitToolNeed } from "./git-tools.js";
import { findUv, uvInstallCommand, UV_PYTHON } from "./uv.js";
import { checkKubernetes, defaultSpawn as kubeDefaultSpawn, type Spawn as KubeSpawn } from "./kubernetes.js";
import { CREW_FINDS_INSTALLER_LOCATIONS, crewEnv, crewGardenFloor, crewKnowsInstallerLocations, findGardenForCrew, homeOf, isCrewGardenHit, semverCompare } from "./crew-garden.js";

/**
 * `unchecked` means a probe was skipped or could not establish readiness.
 */
export type ReadinessState = "ready" | "pending" | "unchecked" | "n/a";

/**
 * Hosts whose hook events the installer wires (INTERFACE.md §8.4: a CLI wires hooks only once its
 * hook config and event model are stated there — today only Claude Code's settings.json is).
 * On every other host a product's hooks are not installed, so nothing it ships blocks by itself.
 */
export const HOOK_HOSTS: ReadonlySet<string> = new Set(["claude"]);

/** Hosts with no hook events at all. Pi and OpenCode have none the installer wires either, but take a product's own adapter (hooks/pi-extension.ts, hooks/opencode-plugin.ts) when it ships one. */
const ADAPTER_HOSTS: ReadonlySet<string> = new Set(["pi", "opencode"]);

const HOST_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "Pi", antigravity: "Antigravity" };

function hostName(host: string): string {
  return HOST_NAMES[host] ?? host.charAt(0).toUpperCase() + host.slice(1);
}

export interface NeedResult {
  /** e.g. "launcher wicked-garden", "python >= 3.10", "backend wicked-vault". */
  need: string;
  met: boolean;
  /** False when a probe was skipped or inconclusive. */
  verified?: boolean;
  detail: string;
  /** What to do when unmet. */
  remedy?: string;
}

export interface CapabilityReadiness {
  productId: string;
  capability: string;
  label: string;
  optional: boolean;
  neededFor?: string;
  state: ReadinessState;
  needs: NeedResult[];
}

export interface PreflightOptions {
  /** CLI slugs the products were delivered to; a capability with `hosts` is checked only when one matches. Absent ⇒ every capability. */
  hosts?: string[];
  /**
   * Per product, the hosts it was actually delivered to (overrides `hosts` for that product). A
   * host whose delivery FAILED is not one: a failed Claude Code registration must not leave a
   * "ready … (Claude Code)" row behind (first-run C5).
   */
  hostsFor?: (productId: string) => string[];
  /** Skip npm fallback and GitHub sign-in requests. */
  offline?: boolean;
  /**
   * PATH probes only — spawn nothing (`--dry-run`, whose contract allows no spawn but the
   * `claude --version` probe, INTERFACE.md §13). Found-on-PATH counts as met and says the
   * self-check / version was not run; the npx fallback is reported as not checked.
   */
  probeOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Did the host's script install a hook adapter for the product (its report / marker `assets.hooks` > 0)? */
  hookAdapter?: (host: string, productId: string) => boolean;
  /** Seam for tests; default spawns synchronously with a timeout. `extraEnv` is laid over the env. */
  spawn?: (bin: string, args: string[], extraEnv?: Record<string, string>) => { status: number | null; stdout: string; stderr: string; error?: string };
}

const SPAWN_TIMEOUT_MS = 20_000;

/** Laid over the env of a launcher self-check: uv's own switch for "use the cache, never the network". */
const DOCTOR_ENV: Record<string, string> = { UV_OFFLINE: "1" };

function defaultSpawn(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  return (bin: string, args: string[], extraEnv?: Record<string, string>) => {
    let prepared;
    try {
      prepared = prepareClaudeSpawn(bin, args, platform);
    } catch (err) {
      return { status: null, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) };
    }
    const res = spawnSync(prepared.cmd, prepared.argv, {
      env: extraEnv ? { ...env, ...extraEnv } : env,
      encoding: "utf8",
      shell: prepared.shell,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SPAWN_TIMEOUT_MS,
    });
    const error = res.error ? ((res.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `timed out after ${SPAWN_TIMEOUT_MS / 1000}s` : res.error.message) : undefined;
    return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", ...(error ? { error } : {}) };
  };
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0] ?? "";
}

/** `X.Y[.Z]` ≥ `min`? Unparseable ⇒ false. */
export function versionAtLeast(found: string, min: string): boolean {
  const a = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(found);
  const b = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(min);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    const x = Number(a[i] ?? 0);
    const y = Number(b[i] ?? 0);
    if (x !== y) return x > y;
  }
  return true;
}

interface Ctx {
  /** Judging wicked-crew's own needs: crew resolves binaries on its PATH only (env is crewEnv). */
  crew?: boolean;
  /** Per Garden capability. A successful doctor names the interpreter the launcher actually selected. */
  garden?: { hooks: boolean; doctorVersion?: string | null };
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  offline: boolean;
  probeOnly: boolean;
  spawn: NonNullable<PreflightOptions["spawn"]>;
  /** A test's spawn seam, adapted for the Kubernetes need (absent: that need spawns with crew's env). */
  kubeSpawn?: KubeSpawn;
  npxCache: Map<string, { reachable: boolean; detail: string }>;
  gitTool: (need: GitToolNeed) => NeedResult;
}

/** Can the `npx <pkg>` fallback resolve the package right now? Never "ready" either way. */
function npxReachable(pkg: string, ctx: Ctx): { reachable: boolean; detail: string } {
  const cached = ctx.npxCache.get(pkg);
  if (cached) return cached;
  let out: { reachable: boolean; detail: string };
  const npm = probeOnPath("npm", ctx.env, ctx.platform);
  if (npm.state !== "found") {
    out = { reachable: false, detail: "npm is not on PATH, so there is no npx fallback" };
  } else {
    const res = ctx.spawn(npm.path, ["view", pkg, "version"]);
    const version = firstLine(res.stdout);
    out = res.status === 0 && version
      ? { reachable: true, detail: `npm registry answers (${pkg}@${version})` }
      : { reachable: false, detail: `npm registry unreachable (${res.error ?? (firstLine(res.stderr) || (res.status === 0 ? "no version in the reply" : `exit ${res.status ?? "?"}`))})` };
  }
  ctx.npxCache.set(pkg, out);
  return out;
}

/** The checked environment's home (tests and sandboxes set HOME), else this user's. */
function homeOfCtx(ctx: Ctx): string {
  return homeOf(ctx.env, ctx.platform);
}

function checkBin(need: Extract<CapabilityNeed, { bin: string }>, ctx: Ctx): NeedResult {
  const label = `${need.kind} ${need.bin}`;
  const install = need.npx
    ? `npm i -g ${need.npx}`
    : need.product ? `npx wicked-installer install ${need.product}` : `put ${need.bin} on PATH`;
  const probe = probeOnPath(need.bin, ctx.env, ctx.platform);
  if (probe.state === "found") {
    if (!need.doctor) return { need: label, met: true, detail: `on PATH (${probe.path})` };
    if (ctx.probeOnly) return { need: label, met: true, verified: false, detail: `on PATH (${probe.path}); \`${need.bin} ${need.doctor.join(" ")}\` not run under --dry-run` };
    // installer#84: garden's doctor runs `uv run … python --version`, and uv downloads a Python
    // runtime and wheels (~28 MiB) when the launcher's environment is not built yet. A readiness
    // check never fetches, so uv runs offline: a built environment still answers.
    const res = ctx.spawn(probe.path, need.doctor, DOCTOR_ENV);
    let report: { ok?: unknown; reason?: unknown; python?: { kind?: unknown; version?: unknown; reason?: unknown } } | undefined;
    try {
      report = JSON.parse(res.stdout);
    } catch {
      report = undefined;
    }
    if (report && report.ok === true && res.status === 0 && !res.error && report.python?.kind === "uv" && !report.python.version) {
      if (ctx.garden && need.bin === "wicked-garden") ctx.garden.doctorVersion = null;
      // The uv rung was picked, but uv could not run python offline: the environment is not built.
      return {
        need: label,
        met: false,
        detail: `on PATH, but its Python environment is not built yet: uv downloads a Python runtime and packages (about 28 MiB) the first time \`${need.bin}\` runs a script`,
        remedy: `run \`${need.bin} ${need.doctor.join(" ")}\` once while online (it builds the environment under the user cache), then check again`,
      };
    }
    if (report && report.ok === true && res.status === 0 && !res.error) {
      if (ctx.garden && need.bin === "wicked-garden") {
        const kind = report.python?.kind;
        const version = typeof kind === "string" && ["venv", "uv", "python3", "python", "py"].includes(kind)
          ? gardenPythonVersion(report.python?.version) : undefined;
        ctx.garden.doctorVersion = version ?? null;
        if (!version) return { need: label, met: true, verified: false, detail: "Garden could not confirm its selected Python. Check `wicked-garden doctor` in the same terminal" };
      }
      const py = report.python && typeof report.python.kind === "string" ? `, python ${String(report.python.version ?? report.python.kind)}` : "";
      return { need: label, met: true, detail: `on PATH; \`${need.bin} ${need.doctor.join(" ")}\` ok${py}` };
    }
    const why = res.error
      ? res.error
      : report
      ? String(report.reason ?? report.python?.reason ?? (report.ok === true ? `self-check exited ${res.status ?? "?"}` : "self-check reported not ok"))
      : (firstLine(res.stderr) || `no JSON from \`${need.bin} ${need.doctor.join(" ")}\` (exit ${res.status ?? "?"})`);
    return { need: label, met: false, detail: `on PATH but its self-check failed: ${why}`, remedy: `run \`${need.bin} ${need.doctor.join(" ")}\` and fix what it reports` };
  }
  if (probe.state === "unknown") {
    return { need: label, met: false, detail: `could not check PATH (${probe.reason})`, remedy: install };
  }
  if (need.product) {
    // Installed by the installer, off PATH: ~/.local/bin (release) or ~/.cargo/bin (cargo). The
    // installer's MCP entries and garden's launcher use that absolute path, so it runs; a shell does not find it.
    // Not for crew: its daemon runs `wicked-estate` by name on its own PATH (ctx.env), never through an MCP entry.
    const off = ctx.crew ? undefined : findInstalledBinary(need.bin, { env: ctx.env, platform: ctx.platform, home: homeOfCtx(ctx) });
    if (off && off.source === "~/.local/bin") {
      // Release asset layout: the shell-specific line (and, on macOS, the quarantine note). Nothing is written.
      const guide = pathGuidance({ binary: need.bin, mode: "asset", binDir: dirname(off.path), env: ctx.env, home: homeOfCtx(ctx), platform: ctx.platform });
      return { need: label, met: true, detail: `installed at ${off.path} (not on PATH: MCP entries use this path). ${guide.join("\n")}` };
    }
    if (off && off.source !== "PATH") {
      return { need: label, met: true, detail: `installed at ${off.path} (not on PATH: MCP entries use this path; to run it from a shell, ${pathFix(dirname(off.path), ctx.platform, { env: ctx.env, home: homeOfCtx(ctx), binary: need.bin })})` };
    }
    if (!off && !ctx.crew && ctx.platform !== "win32") {
      // npm global install whose bin dir is off PATH: the MCP entries cannot find it by name, so it is not met.
      const prefix = npmGlobalPrefix(ctx.env, ctx.platform, !ctx.probeOnly);
      const loc = prefix ? detectInstallMode(need.bin, { home: homeOfCtx(ctx), npmPrefix: prefix, platform: ctx.platform }) : undefined;
      if (loc && loc.mode === "npm") {
        const guide = pathGuidance({ binary: need.bin, mode: "npm", binDir: loc.binDir, env: ctx.env, home: homeOfCtx(ctx), platform: ctx.platform });
        return { need: label, met: false, detail: `installed by npm at ${join(loc.binDir, need.bin)}, which is not on PATH`, remedy: guide.length > 0 ? guide.join("\n") : install };
      }
    }
  }
  if (!need.npx) return { need: label, met: false, detail: "not on PATH", remedy: install };
  if (ctx.offline || ctx.probeOnly) {
    return { need: label, met: false, detail: `not on PATH; the \`npx ${need.npx}\` fallback was not checked (${ctx.offline ? "--offline" : "--dry-run"}) and needs the network at first use`, remedy: `${install} (while online)` };
  }
  const npx = npxReachable(need.npx, ctx);
  return npx.reachable
    ? { need: label, met: false, detail: `not on PATH; only the \`npx ${need.npx}\` fallback is available — ${npx.detail}, but it fetches at first use and fails offline`, remedy: `${install} to make it ready offline` }
    : { need: label, met: false, detail: `not on PATH, and the \`npx ${need.npx}\` fallback cannot resolve it: ${npx.detail}`, remedy: `${install} once online` };
}

/** Garden's pyproject.toml admits Python 3.10 through 3.15. Ignore numbers in arbitrary tool diagnostics. */
function gardenPythonVersion(raw: unknown): string | undefined {
  return typeof raw === "string" ? /^Python ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(raw.trim())?.[1] : undefined;
}

const gardenSupports = (version: string, min: string): boolean => versionAtLeast(version, min) && !versionAtLeast(version, "3.16");

/** The same PATH interpreter check serves readiness and the interactive Python offer. */
export function probePython(min: string, opts: Pick<PreflightOptions, "env" | "platform" | "probeOnly" | "spawn"> & { gardenHooks?: boolean } = {}): NeedResult & { versions: Record<string, string> } {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const spawn = opts.spawn ?? defaultSpawn(env, platform);
  const label = `python >= ${min}`;
  // Garden hooks run python3 || python || py -3. A later interpreter runs only if the earlier hook fails.
  const candidates: Array<[string, string[]]> = [["python3", []], ["python", []]];
  if (opts.gardenHooks || platform === "win32") candidates.push(["py", ["-3"]]);
  const seen: string[] = [];
  const versions: Record<string, string> = {};
  const unsure = (detail: string) => ({
    need: label, met: true, verified: false, versions,
    detail: `${detail}. Check \`python3 --version\`, \`python --version\` and \`py -3 --version\` in Claude Code's environment. Put Python ${min} through 3.15 first on PATH`,
  });
  for (const [name, pre] of candidates) {
    const probe = probeOnPath(name, env, platform);
    if (opts.gardenHooks && probe.state === "unknown") return unsure(`Could not locate ${name} reliably`);
    if (probe.state !== "found") continue;
    if (opts.probeOnly) return { need: label, met: true, verified: false, detail: `${name} on PATH (${probe.path}); version not checked under --dry-run`, versions };
    if (applePlaceholder(probe.path, { platform, spawn })) {
      if (opts.gardenHooks) return unsure(`Could not verify Apple developer tools for ${name}`);
      versions[name] = "Apple developer tools could not be verified";
      seen.push(`${name}: ${versions[name]}`);
      continue;
    }
    const res = spawn(probe.path, [...pre, "--version"]);
    if (opts.gardenHooks) {
      const command = [name, ...pre].join(" ");
      const found = res.status === 0 && !res.error ? gardenPythonVersion(res.stdout.trim() || res.stderr) : undefined;
      if (!found) return unsure(`Could not confirm ${command} --version`);
      versions[name] = `Python ${found}`;
      if (!gardenSupports(found, min)) {
        seen.push(`${command}: ${versions[name]}`);
        continue;
      }
      if (seen.length) return unsure(`${seen.join("; ")} runs before ${command} (Python ${found}). Hook fallback depends on an earlier failure`);
      return { need: label, met: true, detail: `${command}: Python ${found}`, versions };
    }
    const version = firstLine(`${res.stdout}\n${res.stderr}`.trim());
    versions[name] = res.status === 0 ? version || "no version" : res.error ?? `exit ${res.status ?? "?"}`;
    if (res.status === 0 && versionAtLeast(version, min)) {
      return { need: label, met: true, detail: `${name}${pre.length ? ` ${pre.join(" ")}` : ""}: ${version}`, versions };
    }
    seen.push(`${name}: ${versions[name]}`);
  }
  if (opts.gardenHooks) return { need: label, met: false, detail: seen.length ? `Garden hooks need Python ${min} through 3.15 (${seen.join("; ")})` : "no python3, python or py -3 on PATH", versions };
  return { need: label, met: false, detail: seen.length > 0 ? `no interpreter at or above ${min} (${seen.join("; ")})` : "no python3 / python on PATH", versions };
}

function checkPython(need: Extract<CapabilityNeed, { kind: "python" }>, ctx: Ctx): NeedResult {
  const selected = ctx.garden?.doctorVersion;
  if (need.launcher && selected !== undefined) {
    const label = `python >= ${need.min}`;
    if (selected === null) return { need: label, met: true, verified: false, detail: "Check the interpreter reported by `wicked-garden doctor`" };
    if (gardenSupports(selected, need.min)) return { need: label, met: true, detail: `Garden selected Python ${selected}` };
    return {
      need: label, met: false, detail: `Garden selected Python ${selected}, outside its supported range`,
      remedy: `check the interpreter selected by \`wicked-garden doctor\` and use Python ${need.min} through 3.15 in that environment`,
    };
  }
  const { versions, ...python } = probePython(need.min, { ...ctx, gardenHooks: ctx.garden?.hooks });
  if (python.met) return python;
  const label = python.need;
  const none = python.detail;
  // first-run-2 N2: name a real command. uv is the one mechanism: garden's launcher runs scripts
  // with a uv-managed Python when uv is on PATH; a host that calls python3 itself (Claude Code's
  // hooks) gets a uv-managed python3 installed as the default.
  const uv = findUv({ env: ctx.env, platform: ctx.platform, home: homeOfCtx(ctx) });
  if (need.launcher && uv?.onPath) {
    // The launcher's rung is `uv run --project <root> --frozen --no-dev python`: it needs a uv that answers and
    // knows those flags (uv >= UV_MIN); garden's npm package and plugin copies ship the uv.lock that rung reads.
    if (ctx.probeOnly) return { need: label, met: true, verified: false, detail: `uv-managed Python ${need.min}+ for garden's scripts: uv at ${uv.path} is on PATH; garden's launcher uses it (versions not checked under --dry-run; uv downloads Python at first use)` };
    const res = ctx.spawn(uv.path, ["--version"], DOCTOR_ENV);
    const version = firstLine(`${res.stdout}\n${res.stderr}`.trim());
    if (res.status === 0 && versionAtLeast(version, UV_MIN)) {
      return { need: label, met: true, detail: `uv-managed Python ${need.min}+ for garden's scripts: ${version} at ${uv.path} is on PATH and garden's launcher runs scripts with it (uv downloads it at first use); python3 on PATH is ${versions.python3 ?? "absent"}` };
    }
    return { need: label, met: false, detail: `${none}; uv at ${uv.path} ${res.status === 0 ? `is ${version || "of an unknown version"}, older than ${UV_MIN}` : "did not answer --version"}`, remedy: UV_UPGRADE };
  }
  // `--default` is a preview feature (uv 0.6 refuses it without `--preview`); a path with a space is quoted.
  const uvCmd = uv && !uv.onPath ? (/\s/.test(uv.path) ? `${ctx.platform === "win32" ? "& " : ""}"${uv.path}"` : uv.path) : "uv";
  const pyInstall = `${uvCmd} python install ${UV_PYTHON} --default --preview`;
  let remedy: string;
  if (uv === undefined) {
    remedy = need.launcher
      ? `install uv (${uvInstallCommand(ctx.platform, ctx.env)}), then open a new terminal: garden's launcher runs scripts with a uv-managed Python`
      : `install uv (${uvInstallCommand(ctx.platform, ctx.env)}), open a new terminal, then run \`uv python install ${UV_PYTHON} --default --preview\``;
  } else if (!uv.onPath) {
    remedy = need.launcher
      ? `uv is installed at ${uv.path} but not on PATH; ${pathFix(dirname(uv.path), ctx.platform, { env: ctx.env, home: homeOfCtx(ctx), binary: "uv" })}. Garden's launcher then runs scripts with a uv-managed Python`
      : `run \`${pyInstall}\`, then ${pathFix(dirname(uv.path), ctx.platform, { env: ctx.env, home: homeOfCtx(ctx), binary: "uv" })}`;
  } else {
    remedy = `run \`${pyInstall}\` (it puts python3 in uv's bin directory, ~/.local/bin by default, which must come before /usr/bin on PATH)`;
  }
  return { need: label, met: false, detail: none, remedy };
}

/** The oldest uv whose `uv run` takes `--frozen --no-dev` and downloads a managed Python on demand. */
const UV_MIN = "0.5.0";

const UV_UPGRADE = "update uv through the package manager that installed it, or reinstall uv, then check `uv --version`";
const NODE_GUIDE = "https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md#before-you-start";

function nodeUpgrade(min: string): string {
  return `install or select stable Node.js ${min} or later on PATH (${NODE_GUIDE}), confirm with \`node --version\` and retry in that terminal`;
}

/** A published version can have build metadata. A prerelease does not establish a stable floor. */
function stableNode(value: string): string | undefined {
  return /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.exec(value)?.[1];
}

/** Guard a real Crew install before installing even its first dependency. No tool runs here. */
export function crewRuntimeIssue(product: Product | undefined, dryRun: boolean, running = process.version): string | undefined {
  if (dryRun || product?.id !== "wicked-crew") return;
  const need = product.capabilities?.flatMap((c) => c.needs).find((n) => n.kind === "node");
  if (need?.kind !== "node") return;
  const version = stableNode(running);
  if (version && versionAtLeast(version, need.min)) return;
  const why = version ? `the installer is running on Node.js ${version}` : "the installer is not running on a recognizable stable Node.js release";
  return `Crew needs Node.js ${need.min} or later, but ${why}. No products were installed. Please ${nodeUpgrade(need.min)}.`;
}

/** The launcher needs the shell's Node before Crew extends PATH. Never run Crew as a probe. */
function checkNode(min: string, ctx: Ctx): NeedResult {
  const need = `Node.js ${min}+`;
  const remedy = nodeUpgrade(min);
  const found = probeOnPath("node", ctx.env, ctx.platform);
  if (found.state !== "found") return { need, met: false, detail: "could not find node on this terminal's PATH to start wicked-crew", remedy };
  if (ctx.probeOnly) return { need, met: true, verified: false, detail: `found at ${found.path}, version unchecked in a dry run` };
  let current = false;
  try {
    current = realpathSync(found.path) === realpathSync(process.execPath);
  } catch {
    return { need, met: false, detail: `could not resolve node at ${found.path}`, remedy };
  }
  const res = current ? undefined : ctx.spawn(found.path, ["--version"]);
  if (res && (res.status !== 0 || res.error)) return { need, met: false, detail: `node at ${found.path} failed its version check`, remedy };
  const version = stableNode(res ? res.stdout.trim() : process.version);
  if (!version) return { need, met: false, detail: `could not confirm a stable Node.js version at ${found.path}`, remedy };
  return versionAtLeast(version, min)
    ? { need, met: true, detail: `Node.js ${version} at ${found.path}` }
    : { need, met: false, detail: `Node.js ${version} at ${found.path} is too old for Crew`, remedy };
}

function checkNeed(need: CapabilityNeed, ctx: Ctx): NeedResult {
  if (need.kind === "node") return checkNode(need.min, ctx);
  if (need.kind === "git" || need.kind === "git-identity" || need.kind === "gh") return ctx.gitTool(need);
  if (need.kind === "uv") {
    // Only wicked-crew declares this need, and its ctx.env carries crew's own PATH (see preflight):
    // "met" = crew's `uv sync` will find it. A uv elsewhere (UV_INSTALL_DIR, CARGO_HOME) needs PATH.
    const found = findUv({ env: ctx.env, platform: ctx.platform, home: homeOfCtx(ctx) });
    if (found?.onPath) {
      if (ctx.probeOnly) return { need: "uv", met: true, verified: false, detail: `found at ${found.path}, sync support unchecked in a dry run` };
      // Match Crew's frozen Garden sync without installing Python, resolving dependencies or writing a project.
      const res = ctx.spawn(found.path, ["--version"], DOCTOR_ENV);
      const version = /^uv (\d+\.\d+\.\d+(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?)(?:[ \t]+\([^\r\n]*\))?$/.exec(res.stdout.trim())?.[1];
      const remedy = UV_UPGRADE + " and `uv sync --help` in the terminal that starts Crew";
      if (res.status !== 0 || res.error || !version) {
        return { need: "uv", met: false, detail: `uv at ${found.path} did not return a usable version`, remedy };
      }
      const help = ctx.spawn(found.path, ["sync", "--help"], DOCTOR_ENV);
      const flags = new Set(help.stdout.match(/--[\w-]+/g) ?? []);
      if (help.status !== 0 || help.error || !flags.has("--no-dev") || !flags.has("--frozen")) {
        return { need: "uv", met: false, detail: `uv ${version} at ${found.path} could not confirm support for sync --no-dev --frozen`, remedy };
      }
      return { need: "uv", met: true, detail: `uv ${version} at ${found.path} lists sync --no-dev --frozen. At first start Crew uses uv to prepare Garden's Python packages and downloads any missing ones. This check does not run that sync or check the login service.` };
    }
    if (found) return { need: "uv", met: false, detail: `installed at ${found.path}, which is not on PATH, so crew's \`uv sync\` cannot find it`, remedy: pathFix(dirname(found.path), ctx.platform, { env: ctx.env, home: homeOfCtx(ctx), binary: "uv" }) };
    return { need: "uv", met: false, detail: "not installed; wicked-crew needs uv to build each job's skills environment", remedy: uvInstallCommand(ctx.platform, ctx.env) };
  }
  if (need.kind === "crew-garden") {
    // Garden delivered to some host is not garden crew can load (first-run B3): check crew's own sources.
    const floor = crewGardenFloor(ctx.env, ctx.platform);
    const minimum = floor.from === "crew" && semverCompare(floor.version, floor.version) !== undefined ? floor.version : undefined;
    const hit = findGardenForCrew(ctx.env, ctx.platform, minimum);
    const label = "wicked-garden for crew";
    if (isCrewGardenHit(hit)) {
      const detail = `${hit.source}, version ${hit.version} (${hit.path})`;
      if (hit.source === "WICKED_CREW_SKILLS_SOURCE") return { need: label, met: true, detail: `${detail}. Crew accepts the explicit override without a version check` };
      if (minimum === undefined) return { need: label, met: true, verified: false, detail: `${detail}. Could not read this Crew installation's Garden minimum. Check the Crew installation on PATH and retry status` };
      return { need: label, met: true, detail: `${detail}. Crew requires ${floor.version} or later` };
    }
    if (!hit && minimum !== undefined) {
      const stale = findGardenForCrew(ctx.env, ctx.platform);
      if (isCrewGardenHit(stale)) return {
        need: label, met: false,
        detail: `${stale.source} reports ${stale.version}. Crew needs Garden ${floor.version} or later and found no compatible copy`,
        remedy: `update the ${stale.source} copy of wicked-garden to ${floor.version} or later, then repeat the status check`,
      };
    }
    if (hit) return { need: "wicked-garden for crew", met: false, detail: hit.refused };
    const modern = crewKnowsInstallerLocations(ctx.env, ctx.platform);
    return {
      need: "wicked-garden for crew",
      met: false,
      detail: modern
        ? "crew finds no wicked-garden plugin (it looks in Claude Code's and Codex's plugin caches and the wicked-garden npm package), so it would refuse every job"
        : `the wicked-crew on PATH is older than ${CREW_FINDS_INSTALLER_LOCATIONS} and looks for wicked-garden only in Claude Code's plugin dirs, where there is none, so it would refuse every job`,
      remedy: modern ? "npm i -g wicked-garden" : "npm i -g wicked-crew@latest",
    };
  }
  if (need.kind === "kubernetes") {
    // ctx.env is crew's own PATH (crewEnv): the kubectl and wicked-core crew's daemon will find.
    // The engine is spawned with that same env (plus its pinned kubectl), so the kube spawn takes an env.
    return checkKubernetes({ env: ctx.env, platform: ctx.platform, probeOnly: ctx.probeOnly, spawn: ctx.kubeSpawn ?? kubeDefaultSpawn(ctx.env) });
  }
  return need.kind === "python" ? checkPython(need, ctx) : checkBin(need, ctx);
}

function applies(cap: Capability, hosts: string[] | undefined): boolean {
  if (!hosts || !Array.isArray(cap.hosts)) return true;
  return cap.hosts.some((h) => hosts.includes(h));
}

/** Check every declared capability of `products` (registry order kept). Products without a `capabilities` block contribute nothing. */
export function preflight(products: Product[], opts: PreflightOptions = {}): CapabilityReadiness[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const injected = opts.spawn;
  const base: Omit<Ctx, "gitTool"> = { env, platform, offline: opts.offline === true, probeOnly: opts.probeOnly === true, spawn: injected ?? defaultSpawn(env, platform), ...(injected ? { kubeSpawn: (bin: string, args: string[]) => injected(bin, args) } : {}), npxCache: new Map() };
  const withGit = (c: Omit<Ctx, "gitTool">): Ctx => ({ ...c, gitTool: gitTools({ ...c, home: homeOf(c.env, c.platform) }) });
  const ctx = withGit(base);
  const out: CapabilityReadiness[] = [];
  for (const product of products) {
    const caps = Array.isArray(product.capabilities) ? product.capabilities : [];
    const hosts = opts.hostsFor ? opts.hostsFor(product.id) : opts.hosts;
    // The terminal finds the launcher and Node before the daemon can extend PATH for its tools.
    const hostEnv = product.id === "wicked-crew" ? crewEnv(ctx.env, ctx.platform) : ctx.env;
    const pctx = product.id === "wicked-crew"
      ? withGit({ ...base, crew: true, env: hostEnv, spawn: injected ?? defaultSpawn(hostEnv, platform) })
      : ctx;
    for (const cap of caps) {
      if (!applies(cap, hosts)) continue;
      const capCtx: Ctx = product.id === "wicked-garden" ? { ...pctx, garden: { hooks: cap.id === "plugin-scripts" } } : pctx;
      // Resolve Garden's selected interpreter once, independent of the order of the capability needs.
      const list = Array.isArray(cap.needs) ? cap.needs : [];
      const doctor = capCtx.garden && list.find((n) => n.kind === "launcher" && n.bin === "wicked-garden" && n.doctor);
      const report = doctor && checkNeed(doctor, capCtx);
      const needs = list.map((n) => {
        if (n === doctor && report) return report;
        const launcher = n.kind === "node" || (n.kind === "backend" && n.bin === "wicked-crew");
        return checkNeed(n, launcher ? ctx : capCtx);
      });
      out.push({
        productId: product.id,
        capability: cap.id,
        label: cap.label,
        optional: cap.optional === true,
        ...(cap.neededFor ? { neededFor: cap.neededFor } : {}),
        state: !needs.every((n) => n.met) ? "pending" : needs.some((n) => n.verified === false) ? "unchecked" : "ready",
        needs,
      });
    }
    // Say plainly where a product's hooks do not exist (no silent gap): one `n/a` row per host
    // without hook events. Never pending — there is nothing to install — and never "ready".
    if (product.shipsHooks === true && Array.isArray(hosts)) {
      for (const host of hosts) {
        if (HOOK_HOSTS.has(host)) continue;
        const adapterHost = ADAPTER_HOSTS.has(host);
        if (adapterHost && opts.hookAdapter?.(host, product.id) === true) continue; // the product's own adapter is installed
        const why = adapterHost
          ? `no ${product.id} hook adapter was installed for ${hostName(host)} (the installer wires no ${hostName(host)} hook events)`
          : `${hostName(host)} has no hook events, so no ${product.id} hook was installed`;
        out.push({
          productId: product.id,
          capability: `hooks:${host}`,
          label: `hooks — ${why}; nothing blocks on its own there: the evidence gate runs only when a skill calls it`,
          optional: true,
          state: "n/a",
          needs: [],
        });
      }
    }
  }
  return out;
}
