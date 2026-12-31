/**
 * The local Kubernetes cluster wicked-crew's governed seats run on (the k8s runner, wicked-core
 * k8s-swap). Two halves:
 *
 * - {@link checkKubernetes}: the readiness need (`kind: "kubernetes"`), read-only. It resolves ONE
 *   target (kubectl, the kubeconfig file, a context whose API server is on this machine) and makes
 *   every observation through it: the cluster answers, it has the single node the engine supports,
 *   that node's kubelet limits each pod's processes (`podPidsLimit` 1..4096, from the node's
 *   `configz`), and the engine's own `wicked-core cluster status` says crew's part is installed and
 *   its sandbox controller is ready.
 * - {@link ensureClusterForCrew}: after crew is installed, `wicked-core cluster install
 *   --admin-context <ctx> --admin-kubeconfig <file> --home <crew's state home>` on THAT target, and
 *   only when the engine reported crew's part missing (or its controller not ready). The engine's
 *   install is what proves the cluster can hold seats: it forks past the pod process limit in a
 *   probe pod and checks a NetworkPolicy deny holds, and refuses (removing what it made) otherwise.
 *
 * The installer never changes the cluster's own settings: a missing `pod-max-pids` or a stopped
 * cluster is the operator's to fix, said with the fix.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

/** The desktop apps' local contexts, in preference order. On native Linux, kind (`kind-<cluster>`) and
 *  k3s (`default`) contexts come after them; `WICKED_K8S_ADMIN_CONTEXT` names another (still local) one. */
export const LOCAL_CONTEXTS = ["rancher-desktop", "docker-desktop"] as const;
/** The context k3s writes to `/etc/rancher/k3s/k3s.yaml`. */
export const K3S_CONTEXT = "default";
/** The process limit the engine's seats need (wicked-core `FloorUnarmed::PidsUnlimited`). */
export const PODS_PIDS_MAX = 4096;
/** API server hosts that are this machine (Rancher Desktop: 127.0.0.1; Docker Desktop: kubernetes.docker.internal). */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "kubernetes.docker.internal"]);
/** The engine's install can apply manifests, roll out the controller, build the floor image and probe: minutes. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

export type Spawn = (bin: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => { status: number | null; stdout: string; stderr: string; error?: string; timedOut?: boolean };

export interface KubeCtx {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** PATH probes only: spawn nothing (`--dry-run`). */
  probeOnly: boolean;
  spawn: Spawn;
}

/** What was established, as a decision (a mutation is never decided from prose). */
export type KubeState =
  | "no_kubectl" | "config_unreadable" | "no_local_context" | "not_local" | "unreachable" | "topology"
  | "pids_unreadable" | "pids_unlimited" | "no_engine" | "engine_unanswered"
  | "builder_unavailable" | "not_installed" | "controller_not_ready" | "daemon_unreachable" | "ready" | "unchecked";

export interface KubeNeed {
  need: string;
  met: boolean;
  verified?: boolean;
  detail: string;
  remedy?: string;
  state: KubeState;
}

export interface Target {
  kubectl: string;
  kubeconfig: string;
  context: string;
  /** Picked by its name on native Linux (kind-*, k3s's default), not named by the operator or a desktop
   *  app. A loopback API server can be a tunnel to another machine, so the installer checks a guessed
   *  cluster but never installs into it on its own: it prints the command instead. */
  guessed?: boolean;
}

const NEED = "local Kubernetes (governed seats run in pods)";
const START = "start Rancher Desktop (Preferences → Kubernetes → Enable)";
/** Where the engine documents kind and k3s (image loading, pod process limit, NetworkPolicy). */
const LINUX_GUIDE = "\"Kubernetes on Linux\" in the wicked-core README: https://github.com/mikeparcewski/wicked-core#readme";
const PIDS_DROP_IN = `/etc/rancher/k3s/config.yaml.d/wicked-pids.yaml with \`kubelet-arg+: ["pod-max-pids=${PODS_PIDS_MAX}"]\``;

/** Linux outside WSL2 (WSL2: Linux with WSL_DISTRO_NAME set), where kind and k3s are the local clusters. */
export function isNativeLinux(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return platform === "linux" && (env.WSL_DISTRO_NAME ?? "") === "";
}

/** What the single node reports about itself (`kubectl get nodes`): kind sets `spec.providerID` to
 *  `kind://<provider>/<cluster>/<node>` (kind pkg/cluster/internal/kubeadm/config.go, `provider-id`), and a
 *  k3s kubelet's version carries `+k3s` (e.g. `v1.36.5+k3s1`). */
export interface NodeFacts {
  name: string;
  providerID: string;
  kubeletVersion: string;
}

/** Which cluster a target is, for its remedies. Desktop contexts, and every context off native Linux, are
 *  Rancher Desktop's (the supported desktop app). On native Linux the node decides once it is read (kind's
 *  providerID, k3s's kubelet version), else the context's name (`kind-<cluster>`, k3s's `default`);
 *  anything else is `other`, whose remedies name no product. */
export type Cluster = { flavour: "rancher" } | { flavour: "k3s" } | { flavour: "other" } | { flavour: "kind"; name: string };

/** A kind cluster name as kind accepts it (lowercase letters, digits, dots, hyphens): safe to print as is. */
const KIND_NAME = /^[a-z0-9][a-z0-9.-]{0,99}$/;
const KIND_PROVIDER = /^kind:\/\/[a-z]+\/([^/]+)\/[^/]+$/;

export function clusterOf(context: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, node?: NodeFacts): Cluster {
  if (context === undefined || !isNativeLinux(env, platform) || (LOCAL_CONTEXTS as readonly string[]).includes(context)) return { flavour: "rancher" };
  if (node !== undefined) {
    const kind = KIND_PROVIDER.exec(node.providerID)?.[1];
    if (kind !== undefined && KIND_NAME.test(kind)) return { flavour: "kind", name: kind };
    return /\+k3s\d*$/.test(node.kubeletVersion) ? { flavour: "k3s" } : { flavour: "other" };
  }
  const kind = /^kind-(.+)$/.exec(context)?.[1];
  if (kind !== undefined && KIND_NAME.test(kind)) return { flavour: "kind", name: kind };
  return context === K3S_CONTEXT ? { flavour: "k3s" } : { flavour: "other" };
}

/** How to start the cluster (its API server does not answer). */
function startFix(c: Cluster): string {
  if (c.flavour === "kind") return `start the kind cluster's node container: \`docker start ${c.name}-control-plane\` (or \`podman start\` / \`nerdctl start\` if you created it with podman or nerdctl), then run the installer again`;
  if (c.flavour === "k3s") return "start k3s: `sudo systemctl start k3s` (on OpenRC: `sudo rc-service k3s start`), then run the installer again";
  if (c.flavour === "other") return "start the cluster, then run the installer again";
  return START;
}

/** The single-node cluster to use instead of a multi-node one. */
function topologyFix(c: Cluster): string {
  return c.flavour === "kind" ? "use a kind cluster with only a control-plane node (no worker nodes)"
    : c.flavour === "k3s" ? "use a single-node k3s server (no agents joined)"
    : c.flavour === "other" ? `use a single-node local cluster; see ${LINUX_GUIDE}`
    : "use Rancher Desktop's single-node cluster";
}

/** What to do when no local cluster exists yet, for the platform the installer runs on. */
function noClusterFix(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const rancher = `install Rancher Desktop, then ${START}. Docker Desktop's Kubernetes can't set the pod process limit crew needs`;
  return isNativeLinux(env, platform) ? `${rancher}. On Linux, a single-node kind or k3s cluster also works; see ${LINUX_GUIDE}` : rancher;
}

/** The pod process limit fix for the cluster a context names (and, once it answers, its node reports),
 *  on the platform the installer runs on. Never a command that deletes anything. */
export function pidsFix(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, context?: string, node?: NodeFacts): string {
  const c = clusterOf(context, env, platform, node);
  if (c.flavour === "kind") {
    return `set the kubelet's podPidsLimit to ${PODS_PIDS_MAX}. kind applies it only when a cluster is created, so the ${c.name} cluster has to be recreated, which deletes it and everything in it: create it again from a kind config whose control-plane node has a kubeadmConfigPatches entry \`kind: KubeletConfiguration\` with \`podPidsLimit: ${PODS_PIDS_MAX}\`, with a network plugin that enforces NetworkPolicy. The example config is in ${LINUX_GUIDE}`;
  }
  if (c.flavour === "k3s") {
    // The #70 appending drop-in: k3s adds it to any kubelet-arg already set in /etc/rancher/k3s/config.yaml.
    return `set the kubelet's pod-max-pids to ${PODS_PIDS_MAX}: run \`sudo mkdir -p /etc/rancher/k3s/config.yaml.d && echo 'kubelet-arg+: ["pod-max-pids=${PODS_PIDS_MAX}"]' | sudo tee /etc/rancher/k3s/config.yaml.d/wicked-pids.yaml\`, then \`sudo systemctl restart k3s\` (on OpenRC: \`sudo rc-service k3s restart\`). k3s adds that kubelet-arg to any you already set in /etc/rancher/k3s/config.yaml. If your k3s service uses another config file (--config or K3S_CONFIG_FILE) or passes its own --kubelet-arg=pod-max-pids, set it there instead. For more, see ${LINUX_GUIDE}`;
  }
  if (c.flavour === "other") return `set the kubelet's pod process limit (podPidsLimit, or the kubelet flag --pod-max-pids) to ${PODS_PIDS_MAX} in your cluster's kubelet configuration, then restart the kubelet. For kind and k3s, see ${LINUX_GUIDE}`;
  const script = platform === "win32" || (platform === "linux" && !isNativeLinux(env, platform))
    ? "create a wicked-pids.start script in %LOCALAPPDATA%\\rancher-desktop\\provisioning from the WSL shell with Unix line endings"
    : `add a provision script entry (mode: system) in ${platform === "darwin" ? "~/Library/Application Support" : "~/.local/share"}/rancher-desktop/lima/_config/override.yaml`;
  return `set the kubelet's pod-max-pids to ${PODS_PIDS_MAX}: ${script} to write ${PIDS_DROP_IN}; then quit and restart Rancher Desktop. For full commands, see "Limit processes per pod" in the install guide: https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md`;
}

/** The fix when the node's kubelet config could not be read. On Rancher Desktop, its recipe too (as
 *  before); elsewhere the limit is not known to be wrong, so a read-access check with the exact read. */
function pidsUnreadableFix(t: Target, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, node?: NodeFacts): string {
  if (clusterOf(t.context, env, platform, node).flavour === "rancher") return `check it, or ${pidsFix(env, platform, t.context, node)}`;
  const read = node === undefined ? ["get", "nodes"] : ["get", "--raw", `/api/v1/nodes/${node.name}/proxy/configz`];
  const command = [pastePath(t.kubectl, env, platform), "--kubeconfig", pastePath(t.kubeconfig, env, platform), `--context=${t.context}`, ...read].map((w) => shellWord(w, platform)).join(" ");
  return `make sure your kubeconfig's account can list the cluster's nodes and read the kubelet config (\`${command}\` must work), then run the installer again`;
}

export function defaultSpawn(baseEnv: NodeJS.ProcessEnv): Spawn {
  return (bin, args, opts = {}) => {
    const timeoutMs = opts.timeoutMs ?? 20_000;
    // A child that ignores SIGTERM must not hang the installer.
    const res = spawnSync(bin, args, { env: opts.env ?? baseEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const error = res.error ? (timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : (res.error as NodeJS.ErrnoException).code ?? "could not run") : undefined;
    return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", ...(error ? { error } : {}), ...(timedOut ? { timedOut } : {}) };
  };
}

function pathOf(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? "";
}

function homeOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return (platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE) ?? homedir();
}

function isExecutable(p: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (platform !== "win32") accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A diagnostic path: home paths (including another account's) spelled `~`; not for pasted commands. */
export function publicPath(p: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const home = homeOf(env, platform).replace(/[\\/]+$/, "");
  if (home !== "" && (p === home || p.startsWith(home + "/") || p.startsWith(home + "\\"))) return "~" + p.slice(home.length);
  // Another account's home (or another spelling of one) is never printed as is.
  return p.replace(/^\/(?:private\/)?(?:Users|home)\/[^/]+/, "~").replace(/^[A-Za-z]:\\+Users\\+[^\\]+/, "~");
}

/** An external diagnostic (kubectl, the engine) as it may be printed: one line, no control characters,
 *  credential shapes and URL userinfo redacted, home paths spelled `~`, bounded (default 240; sanitized before the cut). */
export function publicDiagnostic(raw: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, maxLength = 240): string {
  const home = homeOf(env, platform).replace(/[\\/]+$/, "");
  let s = (raw.trim().split(/\r?\n/)[0] ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  s = s
    .replace(/\b(authorization)\s*[:=]\s*\S+(?:\s+\S+)?/gi, "$1: [redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/g, "$1 [redacted]")
    .replace(/((?:\b|_)(?:token|password|passwd|secret|api[ _-]?key))(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1$2[redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(?:ghp|gho|ghu|ghs|github_pat|sk|xox[abprs])[-_][A-Za-z0-9_-]{12,}/g, "[redacted]");
  if (home !== "") s = s.split(home).join("~");
  s = s.replace(/\/(?:Users|home)\/[^/\s"'`]+/g, "~").replace(/[A-Za-z]:\\+Users\\+[^\\\s"'`]+/g, "~");
  return s.length <= maxLength ? s : `${s.slice(0, maxLength - 1)}…`;
}

/** A pasteable path: abbreviate only this user's HOME; other paths must keep their literal meaning. */
function pastePath(p: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const home = homeOf(env, platform).replace(/[\\/]+$/, "");
  return home !== "" && (p === home || p.startsWith(home + "/") || p.startsWith(home + "\\")) ? "~" + p.slice(home.length) : p;
}

/** A shell word that pastes safely (POSIX single quotes; PowerShell-style on Windows). */
export function shellWord(s: string, platform: NodeJS.Platform): string {
  if (/^[A-Za-z0-9._/~:=@+-]+$/.test(s)) return s;
  const quote = (x: string) => (platform === "win32" ? `'${x.replace(/'/g, "''")}'` : `'${x.replace(/'/g, `'\\''`)}'`);
  // A leading ~/ stays outside the quotes so the shell still expands it.
  return s.startsWith("~/") ? `~/${quote(s.slice(2))}` : quote(s);
}

/** kubectl as the engine resolves it: `WICKED_KUBECTL`, else PATH, else where the desktop apps put it. */
export function findKubectl(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const named = (env.WICKED_KUBECTL ?? "").trim();
  if (named !== "" && /[\\/]/.test(named)) return isExecutable(named, platform) ? named : null;
  const name = named !== "" ? named : platform === "win32" ? "kubectl.exe" : "kubectl";
  for (const dir of pathOf(env).split(delimiter)) if (dir !== "" && isExecutable(join(dir, name), platform)) return join(dir, name);
  if (named !== "") return null;
  const home = homeOf(env, platform);
  const extra = platform === "win32"
    ? [join("C:", "Program Files", "Docker", "Docker", "resources", "bin", name), join(home, ".rd", "bin", name)]
    : [join(home, ".rd", "bin", name), "/Applications/Docker.app/Contents/Resources/bin/kubectl"];
  return extra.find((p) => isExecutable(p, platform)) ?? null;
}

/** crew's state home: `~/.wicked-crew`, crew's default `--db` parent (what `wicked-crew serve` uses). */
export function crewStateHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return join(homeOf(env, platform), ".wicked-crew");
}

function platformPackage(platform: NodeJS.Platform, arch: string): string | null {
  const abi = platform === "darwin" && arch === "arm64" ? "darwin-arm64"
    : platform === "darwin" && arch === "x64" ? "darwin-x64"
    : platform === "linux" && arch === "x64" ? "linux-x64-gnu"
    : platform === "linux" && arch === "arm64" ? "linux-arm64-gnu"
    : platform === "win32" && arch === "x64" ? "win32-x64-msvc"
    : null;
  return abi === null ? null : `wicked-core-ts-${abi}`;
}

/** The `wicked-core` binary crew runs: `WICKED_CORE_EXE`, else the one bundled with the FIRST
 *  `wicked-crew` on PATH (the one `wicked-crew serve` runs; never another installation's). */
export function findWickedCore(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, arch: string = process.arch): string | null {
  const set = (env.WICKED_CORE_EXE ?? "").trim();
  if (set !== "") return isExecutable(set, platform) ? set : null;
  const exe = platform === "win32" ? "wicked-core.exe" : "wicked-core";
  const pkg = platformPackage(platform, arch);
  if (pkg === null) return null;
  const crewBin = platform === "win32" ? "wicked-crew.cmd" : "wicked-crew";
  for (const dir of pathOf(env).split(delimiter)) {
    if (dir === "" || !isExecutable(join(dir, crewBin), platform)) continue;
    // The first launcher decides: its package root, found from the bin's real path (or, for npm's
    // Windows shim, the node_modules beside it).
    const roots: string[] = [];
    try {
      let at = dirname(realpathSync(join(dir, crewBin)));
      for (let i = 0; i < 6; i++, at = dirname(at)) roots.push(at);
    } catch { /* the shim case */ }
    roots.push(join(dir, "node_modules", "wicked-crew"));
    for (const root of roots) {
      try {
        if ((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: string }).name !== "wicked-crew") continue;
      } catch { continue; }
      return [join(root, "node_modules", pkg, exe), join(dirname(root), pkg, exe)].find((p) => isExecutable(p, platform)) ?? null;
    }
    return null;
  }
  return null;
}

/** The local contexts to try, in order: the operator's `WICKED_K8S_ADMIN_CONTEXT` alone, else the
 *  {@link LOCAL_CONTEXTS} the kubeconfig defines, then (native Linux only) its `kind-<cluster>` contexts
 *  in kubeconfig order and k3s's `default` (with no platform: the desktop contexts only). Never the current
 *  context. A `guessed` one whose API server is not this machine, or whose cluster entry is gone (a deleted
 *  kind cluster's), is passed over, not refused: another kubeconfig's `default` is common. */
export function contextCandidates(contexts: string[], env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): { context: string; guessed: boolean }[] {
  const named = (env.WICKED_K8S_ADMIN_CONTEXT ?? "").trim();
  if (named !== "") return contexts.includes(named) ? [{ context: named, guessed: false }] : [];
  const out = LOCAL_CONTEXTS.filter((c) => contexts.includes(c)).map((context) => ({ context, guessed: false }));
  if (platform === undefined || !isNativeLinux(env, platform)) return out;
  const linux = [...contexts.filter((c) => c !== K3S_CONTEXT && clusterOf(c, env, platform).flavour === "kind"), ...(contexts.includes(K3S_CONTEXT) ? [K3S_CONTEXT] : [])];
  return [...out, ...linux.map((context) => ({ context, guessed: true }))];
}

/** The first context {@link contextCandidates} would try. */
export function pickContext(contexts: string[], env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string | null {
  return contextCandidates(contexts, env, platform)[0]?.context ?? null;
}

/** Whether an API server URL is this machine. */
export function isLocalServer(server: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(server).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function lines(s: string): string[] {
  return s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Resolve the one target every observation (and the install) uses. */
export function resolveTarget(ctx: KubeCtx): { target: Target } | { need: KubeNeed } {
  const { env, platform } = ctx;
  const say = (state: KubeState, detail: string, remedy?: string): { need: KubeNeed } => ({ need: { need: NEED, met: false, state, detail, ...(remedy ? { remedy } : {}) } });
  const kubectl = findKubectl(env, platform);
  if (kubectl === null) return say("no_kubectl", "kubectl is not installed, so there is no local Kubernetes for crew's seats", noClusterFix(env, platform));
  // The engine runs kubectl without KUBECONFIG and is handed the admin kubeconfig explicitly, so pin one FILE.
  const candidates = (env.KUBECONFIG ?? "").split(delimiter).filter(Boolean);
  // A merged KUBECONFIG list has no single file to hand the engine; the desktop apps write one file.
  if (candidates.length > 1) return say("config_unreadable", "KUBECONFIG lists more than one file; the engine is handed one admin kubeconfig", "point KUBECONFIG at the one file that holds your local cluster (Rancher Desktop writes ~/.kube/config), then run the installer again");
  if (candidates.length === 0) candidates.push(join(homeOf(env, platform), ".kube", "config"));
  let lastError = "";
  for (const kubeconfig of candidates) {
    if (!existsSync(kubeconfig)) continue;
    const listed = ctx.spawn(kubectl, ["--kubeconfig", kubeconfig, "config", "get-contexts", "-o", "name"]);
    if (listed.status !== 0) { lastError = publicDiagnostic(listed.stderr || listed.error || "no answer", env, platform); continue; }
    for (const { context, guessed } of contextCandidates(lines(listed.stdout), env, platform)) {
      const shown = publicDiagnostic(context, env, platform);
      const view = ctx.spawn(kubectl, ["--kubeconfig", kubeconfig, "config", "view", "--minify", "--context", context, "-o", "jsonpath={.clusters[0].cluster.server} {.clusters[0].cluster.proxy-url}"]);
      const [server = "", proxy = ""] = view.stdout.trim().split(/\s+/);
      if (view.status !== 0 || server === "") {
        // A stale guessed entry must not hide a later local cluster, or read as an unreadable kubeconfig.
        if (guessed) continue;
        return say("config_unreadable", `the ${shown} context's API server could not be read (${publicDiagnostic(view.stderr || view.error || "empty", env, platform)})`, "check the kubeconfig, then run the installer again");
      }
      // A local-looking server reached through a proxy is the proxy's cluster, not this machine's.
      if (!isLocalServer(server) || proxy !== "") {
        if (guessed) continue;
        return say("not_local", `the ${shown} context points at ${publicDiagnostic(proxy !== "" ? `${server} through the proxy ${proxy}` : server, env, platform)}, which is not this machine; crew's seats run only on a local cluster`, `${START}, or point WICKED_K8S_ADMIN_CONTEXT at a local context`);
      }
      return { target: { kubectl, kubeconfig, context, ...(guessed ? { guessed } : {}) } };
    }
  }
  if (lastError !== "") return say("config_unreadable", `the kubeconfig could not be read (${lastError})`, "check the kubeconfig (KUBECONFIG or ~/.kube/config), then run the installer again");
  const named = (env.WICKED_K8S_ADMIN_CONTEXT ?? "").trim();
  const linux = isNativeLinux(env, platform);
  const known = linux ? `${LOCAL_CONTEXTS.join(", ")}, a kind-<cluster> context, or k3s's ${K3S_CONTEXT} context on this machine` : LOCAL_CONTEXTS.join(" or ");
  const setIt = "or, if your kubeconfig already has a context for a cluster on this machine, run the installer again with WICKED_K8S_ADMIN_CONTEXT set to that context's name (`kubectl config get-contexts` lists them)";
  const create = linux ? `${START}, or create a single-node kind or k3s cluster (k3s writes its kubeconfig to /etc/rancher/k3s/k3s.yaml, readable only by root: copy it to a file you own and point KUBECONFIG at that file); see ${LINUX_GUIDE}` : START;
  return say("no_local_context", named !== "" ? `no kubeconfig defines the context WICKED_K8S_ADMIN_CONTEXT names` : `no kubeconfig defines a local context (${known}); the current context is never used`, named !== "" ? "set WICKED_K8S_ADMIN_CONTEXT to a context `kubectl config get-contexts` lists, or unset it" : `${create}; ${setIt}`);
}

/** Each node's name, providerID and kubelet version, one tab-separated row per node. kubectl unescapes
 *  `\t` and `\n` itself. */
export const NODES_JSONPATH = 'jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.spec.providerID}{"\\t"}{.status.nodeInfo.kubeletVersion}{"\\n"}{end}';

function kube(t: Target, ctx: KubeCtx, args: string[]) {
  return ctx.spawn(t.kubectl, ["--kubeconfig", t.kubeconfig, "--context", t.context, ...args, "--request-timeout=10s"]);
}

/** The cluster's nodes, as {@link NodeFacts}. */
function listNodes(t: Target, ctx: KubeCtx): NodeFacts[] | { detail: string } {
  const nodes = kube(t, ctx, ["get", "nodes", "-o", NODES_JSONPATH]);
  if (nodes.status !== 0) return { detail: `its nodes could not be listed (${publicDiagnostic(nodes.stderr || nodes.error || "no answer", ctx.env, ctx.platform)})` };
  return nodes.stdout.split(/\r?\n/).filter((l) => l.trim() !== "").map((row) => {
    const [name = "", providerID = "", kubeletVersion = ""] = row.split("\t").map((f) => f.trim());
    return { name, providerID, kubeletVersion };
  });
}

/** The single node's kubelet `podPidsLimit` (`/api/v1/nodes/<node>/proxy/configz`). */
function readPids(t: Target, node: NodeFacts, ctx: KubeCtx): { pids: number } | { detail: string } {
  const raw = kube(t, ctx, ["get", "--raw", `/api/v1/nodes/${node.name}/proxy/configz`]);
  if (raw.status !== 0) return { detail: `its kubelet config could not be read (${publicDiagnostic(raw.stderr || raw.error || "no answer", ctx.env, ctx.platform)})` };
  try {
    const v = (JSON.parse(raw.stdout) as { kubeletconfig?: { podPidsLimit?: unknown } }).kubeletconfig?.podPidsLimit;
    return { pids: typeof v === "number" ? v : -1 };
  } catch {
    return { detail: "its kubelet config was not JSON" };
  }
}

/** The engine's `cluster status` document, validated; `null` when it is not one. */
function statusDoc(stdout: string): { configured: boolean; reachable: boolean; controllerReady: boolean | null } | null {
  try {
    const v = JSON.parse(stdout.trim()) as Record<string, unknown> | null;
    if (v === null || typeof v !== "object" || Array.isArray(v) || typeof v.configured !== "boolean" || typeof v.reachable !== "boolean") return null;
    const c = v.controller as Record<string, unknown> | null | undefined;
    return { configured: v.configured, reachable: v.reachable, controllerReady: c !== null && typeof c === "object" && typeof c.ready === "boolean" ? c.ready : null };
  } catch {
    return null;
  }
}

/** The command an operator can paste: only this user's HOME spelled `~`, other paths literal, each word quoted. */
export function installCommand(core: string, t: Target, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return [pastePath(core, env, platform), "cluster", "install", "--admin-context", t.context, "--admin-kubeconfig", pastePath(t.kubeconfig, env, platform), "--home", pastePath(crewStateHome(env, platform), env, platform)]
    .map((w) => shellWord(w, platform)).join(" ")
    .replace(/^'/, platform === "win32" ? "& '" : "'");
}

/** The engine's environment for a target: kubectl pinned (`WICKED_KUBECTL`), no inherited KUBECONFIG. */
function engineEnv(env: NodeJS.ProcessEnv, t: Target): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, WICKED_KUBECTL: t.kubectl };
  // The engine's own overrides would point its status or install at another cluster than the one checked.
  delete out.KUBECONFIG;
  delete out.WICKED_K8S_KUBECONFIG;
  delete out.WICKED_K8S_CONTEXT;
  return out;
}

type Checked = KubeNeed & { target?: Target; core?: string };

/** Core chooses the first runtime whose engine answers. A docker on PATH need not be that one. */
function dockerBuilderIssue(core: string, t: Target, ctx: KubeCtx): string | null {
  const env = engineEnv(ctx.env, t);
  const status = ctx.spawn(core, ["seat-image", "status", "--json"], { timeoutMs: 15_000, env });
  if (status.status !== 0 || status.error || status.timedOut) return null;
  let runtime: unknown;
  try { runtime = JSON.parse(status.stdout)?.runtime; } catch { return null; }
  if (typeof runtime !== "string" || !isAbsolute(runtime) || basename(runtime) !== "docker") return null;
  if (/^(0|false|f)$/i.test(env.DOCKER_BUILDKIT?.trim() ?? "")) return "DOCKER_BUILDKIT disables BuildKit for Crew's Docker image builds";
  const r = ctx.spawn(runtime, ["buildx", "version"], { timeoutMs: 5000, env });
  if (r.timedOut) return "the Docker buildx check timed out";
  return r.status === 0 && !r.error ? null : "the Docker CLI chosen by wicked-core has no working buildx plugin";
}


/** The readiness need. Spawns nothing under `probeOnly`. */
export function checkKubernetes(ctx: KubeCtx): Checked {
  const { env, platform } = ctx;
  if (ctx.probeOnly) {
    const kubectl = findKubectl(env, platform);
    return kubectl === null
      ? { need: NEED, met: false, state: "no_kubectl", detail: "kubectl is not installed, so there is no local Kubernetes for crew's seats", remedy: noClusterFix(env, platform) }
      : { need: NEED, met: true, verified: false, state: "unchecked", detail: `kubectl found at ${publicPath(kubectl, env, platform)}; the cluster was not checked (--dry-run)` };
  }
  const resolved = resolveTarget(ctx);
  if ("need" in resolved) return resolved.need;
  const t = resolved.target;
  const shownCtx = publicDiagnostic(t.context, env, platform);
  const fail = (state: KubeState, detail: string, remedy?: string, core?: string): Checked => ({ need: NEED, met: false, state, detail, ...(remedy ? { remedy } : {}), target: t, ...(core ? { core } : {}) });
  const version = ctx.spawn(t.kubectl, ["--kubeconfig", t.kubeconfig, "--context", t.context, "version", "-o", "json", "--request-timeout=10s"]);
  if (version.status !== 0) return fail("unreachable", `the ${shownCtx} cluster does not answer (${publicDiagnostic(version.stderr || version.error || "no answer", env, platform)})`, startFix(clusterOf(t.context, env, platform)));
  const nodes = listNodes(t, ctx);
  if (!Array.isArray(nodes)) return fail("pids_unreadable", `the ${shownCtx} cluster answers, but ${nodes.detail}`, pidsUnreadableFix(t, env, platform));
  const node = nodes[0];
  if (nodes.length !== 1 || node === undefined || !/^[a-z0-9.-]{1,253}$/.test(node.name)) return fail("topology", `the ${shownCtx} cluster answers, but it has ${nodes.length} nodes; the engine supports a single-node local cluster`, topologyFix(clusterOf(t.context, env, platform, node)));
  const limit = readPids(t, node, ctx);
  if ("detail" in limit) return fail("pids_unreadable", `the ${shownCtx} cluster answers, but ${limit.detail}`, pidsUnreadableFix(t, env, platform, node));
  if (limit.pids <= 0 || limit.pids > PODS_PIDS_MAX) {
    return fail("pids_unlimited", `the ${shownCtx} kubelet sets no pod process limit of ${PODS_PIDS_MAX} or less (podPidsLimit ${limit.pids}), so the engine refuses every seat (pids_unlimited)`, pidsFix(env, platform, t.context, node));
  }
  const core = findWickedCore(env, platform);
  if (core === null) return fail("no_engine", `the ${shownCtx} cluster answers (pod process limit ${limit.pids}), but the wicked-core binary that installs crew's part of it was not found`, "npm i -g wicked-crew (it carries wicked-core), then run the installer again");
  const status = ctx.spawn(core, ["cluster", "status", "--json", "--home", crewStateHome(env, platform)], { env: engineEnv(env, t) });
  const parsed = statusDoc(status.stdout);
  // A document counts only with the exit it belongs to: 0 for an installed daemon, 1 for "not configured".
  const doc = parsed !== null && status.error === undefined && ((status.status === 0 && parsed.configured) || (status.status === 1 && !parsed.configured && !parsed.reachable) || (status.status === 1 && parsed.configured && !parsed.reachable)) ? parsed : null;
  const command = `run \`${installCommand(core, t, env, platform)}\``;
  if (doc === null) {
    return fail("engine_unanswered", `wicked-core cluster status gave no status (${publicDiagnostic(status.stderr || status.error || "not a status document", env, platform)}); this wicked-core may predate the Kubernetes runner`, "npm i -g wicked-crew@latest, then run the installer again", core);
  }
  if (!t.guessed && (!doc.configured || (doc.reachable && doc.controllerReady === false))) {
    const issue = dockerBuilderIssue(core, t, ctx);
    if (issue) return fail("builder_unavailable", issue,
      "Crew's worker launcher requires BuildKit. Install Docker's buildx plugin, unset DOCKER_BUILDKIT if disabled, verify `docker buildx version`, then run the installer again", core);
  }
  if (!doc.configured) return fail("not_installed", `the ${shownCtx} cluster answers and limits pod processes (${limit.pids}), but crew's part of it is not installed; the install proves seat isolation`, `${command} (it also proves NetworkPolicy is enforced)`, core);
  // The admin account just read the cluster, so starting it is not the fix; the install writes crew's account again.
  if (!doc.reachable) return fail("daemon_unreachable", `crew's part of the ${shownCtx} cluster is installed, but the cluster does not answer crew's own account (for example, after the cluster was reset or recreated)`, `${command} to set crew's account up again`, core);
  if (doc.controllerReady === false) return fail("controller_not_ready", `the ${shownCtx} cluster's sandbox controller is not ready`, command, core);
  if (doc.controllerReady === null) return fail("engine_unanswered", "wicked-core cluster status could not read the sandbox controller", "run the installer again; if it persists, run `wicked-core cluster status --home ~/.wicked-crew` by hand", core);
  return { need: NEED, met: true, state: "ready", detail: `${shownCtx}: answers, pod process limit ${limit.pids}, crew's part installed and its sandbox controller ready`, target: t, core };
}

/** The line the installer prints when Rancher Desktop runs the containerd engine (wicked-core#1449). */
export const RANCHER_CONTAINERD_WARNING = "On Rancher Desktop, choose the dockerd (moby) container engine (Preferences → Container Engine). With containerd, crew's floor images aren't visible to the kubelet and seats won't start (wicked-core#1449).";

/**
 * Read-only: on the `rancher-desktop` context, whether its node runs the containerd engine (the
 * kubelet's `containerRuntimeVersion` is `containerd://…`; dockerd reads `docker://…`). The engine
 * builds its images with the first container CLI that answers, which under containerd is `nerdctl`
 * into a namespace the kubelet does not read. Changes nothing; any read failure says nothing.
 */
export function rancherContainerdWarning(t: Target, ctx: { spawn: Spawn }): string | null {
  if (t.context !== "rancher-desktop") return null;
  const r = ctx.spawn(t.kubectl, ["--kubeconfig", t.kubeconfig, "--context", t.context, "get", "nodes", "-o", "jsonpath={.items[*].status.nodeInfo.containerRuntimeVersion}", "--request-timeout=10s"]);
  return r.status === 0 && /(^|\s)containerd:\/\//.test(r.stdout) ? RANCHER_CONTAINERD_WARNING : null;
}

/** Docker as the engine tries it: crew's PATH first, then desktop apps' usual locations. */
function findDocker(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const named = (env.WICKED_CONTAINER_RUNTIME ?? "").trim();
  if (named !== "" && basename(named) !== "docker") return null;
  if (isAbsolute(named)) return named;
  const name = named || (platform === "win32" ? "docker.exe" : "docker");
  for (const dir of pathOf(env).split(delimiter)) if (dir !== "" && isExecutable(join(dir, name), platform)) return join(dir, name);
  if (named !== "") return null;
  const home = homeOf(env, platform);
  return [join(home, ".rd", "bin", name), join(home, ".orbstack", "bin", name), join(home, ".colima", "bin", name), join("/usr/local/bin", name), join("/opt/homebrew/bin", name), ...(platform === "darwin" ? ["/Applications/Docker.app/Contents/Resources/bin/docker"] : [])]
    .find((p) => isExecutable(p, platform)) ?? null;
}

/** Read-only context diagnosis after container_runtime_down. Failed reads omit only that observation. */
function dockerRuntimeDiagnostic(core: string, t: Target, ctx: KubeCtx): string | null {
  const { env, platform } = ctx;
  const named = (env.WICKED_CONTAINER_RUNTIME ?? "").trim();
  if (named !== "" && basename(named) !== "docker") return `WICKED_CONTAINER_RUNTIME chose ${publicPath(named, env, platform)}; its engine did not answer. Retry: ${installCommand(core, t, env, platform)}`;
  const docker = findDocker(env, platform);
  if (docker === null) return null;
  const command = shellWord(pastePath(docker, env, platform), platform);
  const hostOverride = (env.DOCKER_HOST ?? "").trim() !== "";
  const contextOverride = (env.DOCKER_CONTEXT ?? "").trim();
  const unset = `${hostOverride ? "unset DOCKER_HOST && " : ""}${contextOverride !== "" && contextOverride !== "rancher-desktop" ? "unset DOCKER_CONTEXT && " : ""}`;
  const overrides = `${hostOverride ? " DOCKER_HOST overrides Docker contexts." : ""}${contextOverride !== "" ? " DOCKER_CONTEXT overrides the current Docker context." : ""}`;
  const read = (args: string[]): string | null => {
    try {
      const r = ctx.spawn(docker, ["context", ...args], { timeoutMs: 5000, env: engineEnv(env, t) });
      return r.status === 0 && !r.error && !r.timedOut ? r.stdout.trim() : null;
    } catch { return null; }
  };
  const current = read(["show"]);
  const endpoint = current && !hostOverride ? read(["inspect", current, "--format", "{{.Endpoints.docker.Host}}"]) : null;
  const contexts = read(["ls", "--format", "{{.Name}}"]);
  const shown = `docker CLI at \`${publicPath(docker, env, platform)}\``;
  const context = current ? `current context \`${publicDiagnostic(current, env, platform)}\`${endpoint ? ` (${publicDiagnostic(endpoint, env, platform)})` : ""}` : "";
  if (t.context === "rancher-desktop" && current && (current !== "rancher-desktop" || unset !== "") && contexts !== null) {
    const bin = dirname(docker);
    const rdSocket = join(dirname(bin), "docker.sock");
    const host = existsSync(join(homeOf(env, platform), ".rd", "docker.sock")) ? '"host=unix://$HOME/.rd/docker.sock"'
      : platform !== "win32" && basename(bin) === "bin" && basename(dirname(bin)) === ".rd" && existsSync(rdSocket) ? shellWord(`host=unix://${rdSocket}`, platform) : null;
    const remedy = lines(contexts).includes("rancher-desktop") ? `${command} context use rancher-desktop`
      : host !== null ? `${command} context create rancher-desktop --docker ${host} && ${command} context use rancher-desktop` : null;
    if (remedy !== null) return `Rancher Desktop's Kubernetes answers, but wicked-core could not reach its engine to build crew's images. The ${shown} reports ${context}.${overrides}\nRun: \`${unset}${remedy}\`, then run the installer again${unset !== "" ? " in the same shell" : ""}.`;
  }
  return `The ${shown}${context ? ` with ${context}` : ""} was tried, but its engine did not answer.${overrides}\nStart the runtime, then run the installer again.\nRun: \`${installCommand(core, t, env, platform)}\`.`;
}

export interface EnsureClusterResult {
  action: "not-needed" | "installed" | "already" | "skipped" | "failed";
  message: string;
}

/**
 * After crew is in place: install crew's part of the local cluster, on the target the check
 * resolved, when the engine reported it missing (or its controller not ready). A stopped cluster, a
 * missing pod process limit or a remote context is the operator's: nothing is changed. Under `dryRun`
 * nothing is spawned. `env` is crew's own environment (its PATH), as for readiness.
 */
export function ensureClusterForCrew(input: { productIds: string[]; dryRun: boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; spawn?: Spawn; warn?: (line: string) => void }): EnsureClusterResult {
  if (!input.productIds.includes("wicked-crew")) return { action: "not-needed", message: "" };
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  if (findKubectl(env, platform) === null) {
    const linux = isNativeLinux(env, platform) ? ` On Linux, a single-node kind or k3s cluster also works; see ${LINUX_GUIDE}` : "";
    return { action: "skipped", message: `No local Kubernetes yet: crew's governed seats run in pods. Install Rancher Desktop and ${START}, then run the installer again. Docker Desktop's Kubernetes can't set the pod process limit crew needs.${linux}` };
  }
  if (input.dryRun) return { action: "skipped", message: "Would install crew's part of the local Kubernetes cluster (wicked-core cluster install) [dry-run]." };
  const spawn = input.spawn ?? defaultSpawn(env);
  const check = checkKubernetes({ env, platform, probeOnly: false, spawn });
  // Before anything is installed: a Rancher Desktop on the containerd engine cannot start crew's seats.
  if (check.target !== undefined) {
    const warning = rancherContainerdWarning(check.target, { spawn });
    if (warning !== null) input.warn?.(warning);
  }
  if (check.met) return { action: "already", message: `Kubernetes for crew: ${check.detail}.` };
  if ((check.state !== "not_installed" && check.state !== "controller_not_ready") || check.target === undefined || check.core === undefined) {
    return { action: "skipped", message: `Kubernetes for crew is not ready: ${check.detail}.${check.remedy ? ` Fix: ${check.remedy}.` : ""}` };
  }
  const t = check.target;
  // A context picked by its name could be a tunnel to another machine's cluster: the operator decides.
  if (t.guessed === true) {
    return { action: "skipped", message: `Kubernetes for crew: ${check.detail}. The installer chose the ${publicDiagnostic(t.context, env, platform)} context by its name, so it does not change that cluster on its own. If it is a cluster on this machine, run \`${installCommand(check.core, t, env, platform)}\`, or run the installer again with WICKED_K8S_ADMIN_CONTEXT set to ${publicDiagnostic(t.context, env, platform)}.` };
  }
  const run = spawn(check.core, ["cluster", "install", "--admin-context", t.context, "--admin-kubeconfig", t.kubeconfig, "--home", crewStateHome(env, platform)], { timeoutMs: INSTALL_TIMEOUT_MS, env: engineEnv(env, t) });
  const shown = publicDiagnostic(t.context, env, platform);
  if (run.status === 0) return { action: "installed", message: `Installed crew's part of the ${shown} cluster (pod process limit and NetworkPolicy enforcement proven by wicked-core).` };
  if (run.timedOut === true) return { action: "failed", message: `wicked-core cluster install did not finish within ${INSTALL_TIMEOUT_MS / 60_000} min; the installer stopped waiting, and the engine's own steps may still be finishing. Check \`wicked-core cluster status --home ~/.wicked-crew\` before running \`${installCommand(check.core, t, env, platform)}\` again.` };
  const stderr = run.stderr || run.error || "no reason given";
  const host = (env.DOCKER_HOST ?? "").trim();
  const diagnostic = publicDiagnostic(host ? stderr.split(host).join("[redacted]") : stderr, env, platform, 4000);
  const docker = /\bcontainer_runtime_down\b/.test(run.stderr) ? dockerRuntimeDiagnostic(check.core, t, { env, platform, probeOnly: false, spawn }) : null;
  return { action: "failed", message: `wicked-core cluster install refused the ${shown} cluster: ${diagnostic}${docker ? `\n${docker}` : ""}` };
}
