#!/usr/bin/env node
import {
  accessSync,
  chmodSync,
  copyFileSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { isInstallable, retiredRefusal } from "./types.js";
import { acquireFromRelease, cargoMissingMessage, mcpCommandFor, purgeReleaseBinaries } from "./release-binary.js";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dirDigest as skillDirDigest } from "./kept-skills.js";

// ---------------------------------------------------------------------------
// This is the reference implementation of the wicked-installer per-CLI install
// script interface (contract v1 + v1.1 extensions). It is modeled directly on
// src/install-codex.ts (the normative v1 reference) and keeps the same skeleton,
// helper names, and flag surface so the family stays recognizable. Claude-specific
// behavior: multi config-dir fan-out, mcpServers wiring into .claude.json, hooks
// scaffolding, verbs (install|status|uninstall), and install marker v2.
//
// Self-contained by design: no imports from other src/ modules, node: builtins only
// (INTERFACE.md §15). Claude Code PLUGINS (type "claude-plugin", e.g. wicked-garden) are
// not installed by this script at all: the central picker registers them through Claude
// Code's own plugin CLI (src/claude-plugin.ts) after dispatching this script WITHOUT them —
// see §12.1/§14. Legacy copies an earlier run of this script left behind are reported by the
// picker and left in place (their removal is tracked separately).
// Cross-platform: path.join everywhere, where/which gated on platform, .cmd spawn
// rule for npm/npx, atomic tmp+rename with Windows retry, no unix-only shell tricks.
// ---------------------------------------------------------------------------

type ProductStatus = "stable" | "active" | "preview" | "design" | "retired";
type ProductType = "npm-cli" | "npm-lib" | "mcp-binary" | "claude-plugin" | "desktop-binary";
type InstallType = "npm-global" | "npm-run" | "binary" | "manual" | "github-binary" | "git-plugin" | "cargo";

type Verb = "install" | "status" | "uninstall";
const VERBS = new Set<Verb>(["install", "status", "uninstall"]);

interface McpServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

interface InstallAction {
  type: InstallType;
  package?: string;
  command?: string;
  args?: string[];
  instructions?: string;
  githubRepo?: string;
  assetPattern?: string;
  mcpInstructions?: string;
  repo?: string;
  dest?: string;
  crate?: string;
  crates?: string[];
  release?: { githubRepo: string; binaries: string[]; assetPrefix?: string; checksums?: string }; // prebuilt archives (src/release-binary.ts)
  version?: string;
  marketplace?: string; // claude-plugin: marketplace source for `claude plugin marketplace add`
  pluginId?: string;    // claude-plugin: `<plugin>@<marketplace>`
}

interface Product {
  id: string;
  displayName: string;
  description: string;
  type: ProductType;
  standalone: boolean;
  opinionated: boolean;
  status: ProductStatus;
  requires: string[];
  recommended?: string[];
  install: InstallAction;
  // v1.1: optional MCP block. Unknown-field tolerant — absent on most products.
  mcp?: Record<string, McpServerSpec>;
  note?: string;
  successors?: string[];
}

interface Registry {
  version: string;
  products: Product[];
}


interface Options {
  verb: Verb;
  productIds: string[];
  all: boolean;
  // Every --claude-home occurrence (resolved + tilde-expanded). Empty ⇒ fall to env/probe.
  homeFlags: string[];
  registryPath: string;
  sourceRoot: string;
  dryRun: boolean;
  json: boolean;
  force: boolean;
  skipBinaries: boolean;
  purgeBinaries: boolean;
}

interface AssetCounts {
  skills: number;
  agents: number;
  commands: number;
  mcp: number;
  hooks: number;
}

type ActionKind =
  | "copy-skill"
  | "write-json-key"
  | "merge-hook"
  | "acquire"
  | "migrate-removed"
  | "collision-skipped"
  | "collision-moved"
  | "restore-prior"
  | "remove";

type ActionResult = "ok" | "planned" | "skipped" | "failed";

interface Action {
  kind: ActionKind;
  target: string;
  result: ActionResult;
  detail?: string;
}

interface InstallReport {
  productId: string;
  displayName: string;
  success: boolean;
  skipped: boolean;
  message: string;
  delivery?: "registered" | "copied" | "acquired" | "manual" | "planned";
  version?: string;
  heuristic?: boolean;
  assets: AssetCounts;
  actions: Action[];
  notes: string[];
}

interface PackageSource {
  root: string;
  cleanup?: string;
  source: "local" | "npm-pack" | "git";
}

// -------- Install marker v2 --------

type MarkerFileRecord =
  | { kind: "dir" | "file"; path: string; sha256?: string }
  | { kind: "json-key"; file: string; pointer: string; wroteHash: string; prior?: unknown }
  | { kind: "hooks-entry"; file: string; event: string; ownerMatch: { commandContains: string } };

interface MarkerProduct {
  version?: string;
  installedAt: string;
  source?: "local" | "npm-pack" | "git";
  lastResult: "installed" | "partial" | "failed";
  assets?: Record<string, number>;
  files: MarkerFileRecord[];
  notes: string[];
}

interface MarkerV2 {
  markerVersion: 2;
  cli: "claude";
  configDir: string;
  installerVersion?: string;
  updatedAt: string;
  products: Record<string, MarkerProduct>;
}

interface LegacyMarker {
  installedAt?: string;
  claudeHome?: string;
  products?: Array<{ id: string; success?: boolean; skipped?: boolean; assets?: unknown; notes?: string[] }>;
}

interface MarkerRaw {
  v2?: MarkerV2;
  legacy?: LegacyMarker;
  corrupt: boolean;
  // Why the marker did not parse, when `corrupt` — surfaced in the fail-closed diagnostic.
  reason?: string;
}

interface Target {
  dir: string;
  mcpFile: string;
  origin: "flag" | "env" | "probe" | "fallback";
}

interface Resolution {
  targets: Target[];
  primary: string;
  cliPresent: boolean;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKIP_BINARY_EXTS = /\.(md|txt|sha256|sha512|asc|json|toml|yaml|yml|xml|html|css|js|ts)$/i;
const COPY_SKIP_SEGMENTS = new Set([
  ".git",
  ".next",
  ".turbo",
  "coverage",
  "dist",
  "node_modules",
  "target",
]);
// Claude config-dir identity markers (ANY-of). See §11.1 / §11.2.
const IDENTITY_MARKERS = ["settings.json", "plugins", "projects"];
// Legacy (unregistered) Claude Code plugin copies are never removed by this script; their removal is tracked here.
const LEGACY_CLEANUP_ISSUE = "https://github.com/mikeparcewski/wicked-installer/issues/20";

// ---------------------------------------------------------------------------
// Paths & platform helpers
// ---------------------------------------------------------------------------

function defaultRegistryPath(): string {
  const packaged = join(__dirname, "..", "registry.json");
  if (existsSync(packaged)) return packaged;
  return resolve(process.cwd(), "registry.json");
}

function findDefaultSourceRoot(): string {
  const candidates = [
    resolve(__dirname, "..", ".."),
    resolve(process.cwd(), ".."),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "wicked-installer", "registry.json"))) return candidate;
    if (existsSync(join(candidate, "wicked-testing", "package.json"))) return candidate;
  }
  return process.cwd();
}

// Leading ~ only, followed by /, \, or end-of-string. Function replacement so a $
// in the home path cannot be interpreted as a replacement token (spec §1.1).
function expandHome(value: string): string {
  return value.replace(/^~(?=$|[/\\])/, () => homedir());
}

// Split on runs of separators (`+`) so JSON.stringify's escaped Windows backslashes
// (`\\`, two chars) collapse to a single `/` instead of an empty segment -> `//`.
// Without `+`, containsOwner's forward-slash owner key fails to match the `//`-laden
// stringified hook payload on Windows (idempotency + uninstall break). Collapsing runs
// is also correct/idempotent for the real-path callers (toMarkerPath, marker compares).
function normalizeSlash(value: string): string {
  return value.split(/[\\/]+/).join("/");
}

// Synchronous sleep without spawning a shell (Windows rename backoff).
function sleepSync(ms: number): void {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
}

function installerVersion(): string | undefined {
  try {
    const p = join(__dirname, "..", "package.json");
    if (existsSync(p)) return (JSON.parse(readFileSync(p, "utf8")) as { version?: string }).version;
  } catch {
    /* ignore */
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Options {
  // --help/-h routed before verb defaulting (§3.2).
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  let verb: Verb = "install";
  let rest = argv;
  const first = argv[0];
  if (first && VERBS.has(first as Verb)) {
    verb = first as Verb;
    rest = argv.slice(1);
  }

  const productIds: string[] = [];
  const homeFlags: string[] = [];
  let all = false;
  let registryPath = defaultRegistryPath();
  let sourceRoot = process.env.WICKED_SOURCE_ROOT
    ? expandHome(process.env.WICKED_SOURCE_ROOT)
    : findDefaultSourceRoot();
  let dryRun = false;
  let json = false;
  let force = false;
  let skipBinaries = false;
  let purgeBinaries = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--all") {
      all = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--skip-binaries") {
      skipBinaries = true;
    } else if (arg === "--purge-binaries") {
      purgeBinaries = true;
    } else if (arg === "--claude-home" && rest[i + 1]) {
      i += 1;
      homeFlags.push(resolve(expandHome(rest[i])));
    } else if (arg.startsWith("--claude-home=")) {
      homeFlags.push(resolve(expandHome(arg.slice("--claude-home=".length))));
    } else if (arg === "--registry" && rest[i + 1]) {
      i += 1;
      registryPath = expandHome(rest[i]);
    } else if (arg.startsWith("--registry=")) {
      registryPath = expandHome(arg.slice("--registry=".length));
    } else if (arg === "--source-root" && rest[i + 1]) {
      i += 1;
      sourceRoot = expandHome(rest[i]);
    } else if (arg.startsWith("--source-root=")) {
      sourceRoot = expandHome(arg.slice("--source-root=".length));
    } else if (arg === "--products" && rest[i + 1]) {
      i += 1;
      productIds.push(...rest[i].split(",").map((id) => id.trim()).filter(Boolean));
    } else if (arg.startsWith("--products=")) {
      productIds.push(...arg.slice("--products=".length).split(",").map((id) => id.trim()).filter(Boolean));
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      productIds.push(arg);
    }
  }

  return {
    verb,
    productIds,
    all,
    homeFlags,
    registryPath: resolve(registryPath),
    sourceRoot: resolve(sourceRoot),
    dryRun,
    json,
    force,
    skipBinaries,
    purgeBinaries,
  };
}

function printHelp(): void {
  console.log([
    "wicked-installer Claude Code install piece",
    "",
    "Usage:",
    "  install-claude [verb] <product ids...>",
    "  install-claude --products wicked-bus,wicked-estate",
    "  install-claude --all",
    "  install-claude status --all",
    "  install-claude uninstall <ids...> | --all [--dry-run] [--json] [--claude-home <dir>]...",
    "  install-claude mcp upsert|remove <key> ...   (one ad-hoc MCP server; `mcp --help`)",
    "",
    "Verbs (default: install):",
    "  install    Acquire + wire assets into every resolved config dir",
    "  status     Read-only: report installed products from install markers",
    "  uninstall  Remove exactly what install created (marker-driven)",
    "",
    "Options:",
    "  --claude-home <dir>   Config dir to write into (repeatable; default: $CLAUDE_CONFIG_DIR or ~/.claude)",
    "  --registry <file>     Registry JSON path",
    "  --source-root <dir>   Local wicked-* checkout root, used before npm pack",
    "  --skip-binaries       Copy Claude assets without npm/cargo binary installation",
    "  --purge-binaries      uninstall only: also remove npm/cargo globals",
    "  --dry-run             Print what would happen without writing",
    "  --json                Emit machine-readable report",
    "  --force               Overwrite/take-ownership semantics (see contract §8)",
  ].join("\n"));
}

function loadRegistry(path: string): Registry {
  const data = JSON.parse(readFileSync(path, "utf8")) as Registry;
  if (!Array.isArray(data.products)) {
    throw new Error(`invalid registry: ${path}`);
  }
  return data;
}

function resolveProducts(registry: Registry, ids: string[], all: boolean): Product[] {
  const byId = new Map(registry.products.map((product) => [product.id, product]));
  // One predicate for every CLI path (src/types.ts): `--all` takes only installable products,
  // and a retired product — named or pulled in through `requires` — is refused with its
  // successors rather than acquired.
  const requested = all
    ? registry.products.filter(isInstallable).map((product) => product.id)
    : ids;

  if (requested.length === 0) {
    throw new Error("no products selected; pass product ids or --all");
  }

  const out: Product[] = [];
  const seen = new Set<string>();

  function add(id: string, requiredBy?: string): void {
    if (seen.has(id)) return;
    const product = byId.get(id);
    if (!product) throw new Error(`unknown product: ${id}`);
    const refusal = retiredRefusal(product, requiredBy);
    if (refusal) throw new Error(refusal);
    seen.add(id);
    for (const req of product.requires) add(req, id);
    out.push(product);
  }

  for (const id of requested) add(id);
  return out;
}

function log(options: Options, message: string): void {
  if (!options.json) console.log(message);
}

// ---------------------------------------------------------------------------
// Child processes (Windows .cmd rule + --json stdout purity)
// ---------------------------------------------------------------------------

function commandExists(cmd: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
}

// Quote ONE argument for cmd.exe when spawning an npm/npx .cmd shim with { shell: true }.
// Implements the CommandLineToArgvW backslash/quote rule (MSVCRT), then relies on the
// surrounding double quotes to neutralize every cmd metacharacter that is literal inside
// quotes: space & | < > ( ) ^ and " itself. Caveat: cmd expands %VAR% (always) and !VAR!
// (only with delayed expansion, which Node does not enable) even inside quotes and there is
// no command-line escape for them — so % is NOT in the bare set and % / !-bearing data must
// never be routed through a .cmd (installer args are package names, semver, and a tmpdir()
// path, none of which contain % or !). See INTERFACE.md §1.1. This is the conforming
// reference the spec points at.
function winQuote(arg: string): string {
  if (arg === "") return '""';
  // Bare pass-through only for a conservatively safe, metacharacter-free set (no %).
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
  let out = '"';
  for (let i = 0; i < arg.length; ) {
    let slashes = 0;
    while (i < arg.length && arg[i] === "\\") {
      slashes += 1;
      i += 1;
    }
    if (i === arg.length) {
      // Backslashes immediately before the closing quote are doubled.
      out += "\\".repeat(slashes * 2);
      break;
    } else if (arg[i] === '"') {
      // Backslashes before an embedded quote are doubled, then the quote is escaped.
      out += "\\".repeat(slashes * 2 + 1) + '"';
      i += 1;
    } else {
      out += "\\".repeat(slashes) + arg[i];
      i += 1;
    }
  }
  return `${out}"`;
}

function run(cmd: string, args: string[], options: Options, cwd?: string, capture = false): string {
  const rendered = [cmd, ...args].join(" ");
  if (options.dryRun) {
    log(options, `  dry-run: ${rendered}${cwd ? `  (cwd: ${cwd})` : ""}`);
    return "";
  }
  // npm/npx are .cmd shims on Windows; Node >= 20.12 no longer auto-resolves them.
  const useShell = process.platform === "win32" && (cmd === "npm" || cmd === "npx");
  const spawnArgs = useShell ? args.map(winQuote) : args;
  // Capture (rather than inherit) whenever --json so child output never pollutes the report.
  const cap = capture || options.json;
  const result = spawnSync(cmd, spawnArgs, {
    cwd,
    encoding: "utf8",
    shell: useShell,
    stdio: cap ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.status !== 0) {
    const detail = cap ? `${result.stderr || result.stdout || ""}`.trim() : "";
    throw new Error(`${rendered} failed${detail ? `: ${detail}` : ""}`);
  }
  return capture ? (result.stdout ?? "") : "";
}

// ---------------------------------------------------------------------------
// Config-dir resolution (§11.1)
// ---------------------------------------------------------------------------

function markerDirFor(dir: string): string {
  return join(dir, "wicked-installer");
}

function markerPathFor(dir: string): string {
  return join(markerDirFor(dir), "claude-install.json");
}

// ---------------------------------------------------------------------------
// No-follow path access under a trusted root (the config dir, or the home dir for the
// default MCP state file). EVERY filesystem operation this script performs on a path below
// a root goes through lstatChainNoFollow first, so no read, write, backup, rename or
// removal can be redirected through a symlink anywhere in the chain — parents included.
// The root itself is trusted as the user gave it (CLAUDE_CONFIG_DIR may legitimately be a
// symlinked directory); everything below it must be real.
// ---------------------------------------------------------------------------

class UnsafePathError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(`${path}: ${reason}`);
    this.name = "UnsafePathError";
  }
}

type ChainResult =
  | { exists: true; abs: string; kind: "dir" | "file" | "other" }
  | { exists: false; abs: string };

/**
 * lstat every component of `relPath` below `root`, parents included. Throws UnsafePathError
 * when any component is a symlink, a parent is not a directory, the path escapes the root
 * (`..` or absolute), or a component cannot be stat'd for a reason other than absence.
 * Returns exists:false only when a component is genuinely absent (ENOENT on a non-link
 * path). Never follows a link.
 */
function lstatChainNoFollow(root: string, relPath: string): ChainResult {
  const normalized = normalizeSlash(relPath);
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(normalized)) {
    throw new UnsafePathError(relPath, "absolute path where a path under the config dir was expected");
  }
  const segments = normalized.split("/").filter((seg) => seg !== "" && seg !== ".");
  if (segments.some((seg) => seg === "..")) throw new UnsafePathError(join(root, relPath), "parent-traversing path");
  const leaf = join(root, ...segments);
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { exists: false, abs: leaf };
      throw new UnsafePathError(current, `cannot stat (${code ?? String(err)})`);
    }
    if (st.isSymbolicLink()) throw new UnsafePathError(current, "is a symlink — refusing to follow it");
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !st.isDirectory()) throw new UnsafePathError(current, "not a directory");
    if (isLeaf) return { exists: true, abs: current, kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other" };
  }
  return { exists: true, abs: root, kind: "dir" };
}

/** The same check for an absolute path known to sit under `root` (escapes throw). */
function chainUnder(root: string, abs: string): ChainResult {
  return lstatChainNoFollow(root, relative(root, abs));
}

/** The trusted root for a config file: the config dir, or the home dir for the default MCP state file. */
function rootFor(target: Target, abs: string): string {
  return abs === target.mcpFile ? dirname(abs) : target.dir;
}

/**
 * Presence for discovery only. A link or an unstat-able entry is evidence that SOMETHING is
 * there — so the dir is treated as present and the path is then judged where it is used
 * (a dangling marker link, for instance, must reach the corrupt-marker diagnostic, not be
 * mistaken for "no Claude here").
 */
function presentNoFollow(root: string, relPath: string): boolean {
  try {
    return lstatChainNoFollow(root, relPath).exists;
  } catch (err) {
    if (err instanceof UnsafePathError) return true;
    throw err;
  }
}

/** True when `relPath` below `root` exists and is a real (non-link) directory; unsafe chains read as false. */
function realDirNoFollow(root: string, relPath: string): boolean {
  try {
    const state = lstatChainNoFollow(root, relPath);
    return state.exists && state.kind === "dir";
  } catch (err) {
    if (err instanceof UnsafePathError) return false;
    throw err;
  }
}

function hasIdentity(dir: string): boolean {
  if (!existsSync(dir)) return false; // the root itself is trusted as given (it may be a symlinked dir)
  return IDENTITY_MARKERS.some((m) => presentNoFollow(dir, m));
}

function dirIsPresent(dir: string): boolean {
  return hasIdentity(dir) || presentNoFollow(dir, join("wicked-installer", "claude-install.json"));
}

// Split CLAUDE_CONFIG_DIR on path.delimiter + ',' — ';'+',' on Windows so a bare
// ':' can never shatter a C:\ path; ':'+',' elsewhere.
function splitConfigDirValue(value: string): string[] {
  const parts = value.split(process.platform === "win32" ? /[;,]/ : /[:,]/);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// The default ~/.claude home keeps its state file at ~/.claude.json (in homedir);
// any override dir gets <dir>/.claude.json (Claude Code relocates state there).
function mcpFileFor(dir: string): string {
  const defaultHome = resolve(homedir(), ".claude");
  return dir === defaultHome ? join(homedir(), ".claude.json") : join(dir, ".claude.json");
}

function makeTarget(dir: string, origin: Target["origin"]): Target {
  const resolved = resolve(dir);
  return { dir: resolved, mcpFile: origin === "env" ? join(resolved, ".claude.json") : mcpFileFor(resolved), origin };
}

function resolveTargets(options: Options): Resolution {
  // 1. Explicit flags win as the full set (trusted; created if absent).
  if (options.homeFlags.length > 0) {
    const targets = [...new Set(options.homeFlags.map((d) => resolve(d)))].map((d) => makeTarget(d, "flag"));
    return { targets, primary: targets[0].dir, cliPresent: true };
  }

  // 2. CLAUDE_CONFIG_DIR is authoritative and exclusive when SET. Set-but-empty ("", blanks,
  //    a bare ":" or ",") is a misconfiguration, not "unset": falling through to ~/.claude
  //    would write into a dir the user explicitly steered Claude Code away from.
  if ("CLAUDE_CONFIG_DIR" in process.env) {
    const env = process.env.CLAUDE_CONFIG_DIR ?? "";
    const dirs = [...new Set(splitConfigDirValue(env).map((d) => resolve(expandHome(d))))]; // `cfg:cfg` is one target, as in the central resolver
    if (dirs.length === 0) {
      throw new Error(`CLAUDE_CONFIG_DIR is set but names no directory (value: ${JSON.stringify(env)}) — unset it to use ~/.claude, or point it at a config dir`);
    }
    const targets = dirs.map((d) => makeTarget(d, "env"));
    return { targets, primary: targets[0].dir, cliPresent: true };
  }

  // 3. Probe the default home, identity-filtered. Only ~/.claude is a config root Claude
  //    Code actually reads (its state file ~/.claude.json sits alongside it); no other
  //    default dir is read, so probing others would fan out into dirs whose assets never
  //    load. The exclusive alternative is CLAUDE_CONFIG_DIR (step 2) or --claude-home (step 1).
  const probes = [resolve(homedir(), ".claude")];
  const passing = probes.filter(dirIsPresent);
  if (passing.length > 0) {
    const targets = passing.map((d) => makeTarget(d, "probe"));
    return { targets, primary: targets[0].dir, cliPresent: true };
  }

  // 4. Nothing present: install creates ~/.claude; status/uninstall exit 2.
  const fallback = resolve(homedir(), ".claude");
  return { targets: [makeTarget(fallback, "fallback")], primary: fallback, cliPresent: false };
}

function ensureConfigDir(dir: string, options: Options): void {
  const dirs = [dir, join(dir, "skills")];
  if (options.dryRun) {
    for (const d of dirs) log(options, `  dry-run: mkdir -p ${d}`);
    return;
  }
  mkdirSync(dir, { recursive: true }); // the root itself
  const skills = lstatChainNoFollow(dir, "skills"); // a symlinked skills/ is refused, never followed
  if (!skills.exists) mkdirSync(skills.abs);
  else if (skills.kind !== "dir") throw new UnsafePathError(skills.abs, "not a directory");
  accessSync(dir, fsConstants.W_OK);
}

// ---------------------------------------------------------------------------
// Marker path <-> absolute path translation
// ---------------------------------------------------------------------------

function toMarkerPath(configDir: string, absPath: string): string {
  const rel = relative(configDir, absPath);
  if (rel && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    return normalizeSlash(rel);
  }
  const home = homedir();
  let p = absPath;
  if (p === home || p.startsWith(home + sep)) {
    p = `~${p.slice(home.length)}`;
  }
  return normalizeSlash(p);
}

function fromMarkerPath(configDir: string, markerPath: string): string {
  let p = markerPath;
  if (p.startsWith("~/") || p === "~" || p.startsWith("~\\")) p = expandHome(p);
  p = p.split("/").join(sep);
  if (isAbsolute(p)) return resolve(p);
  return resolve(configDir, p);
}

// ---------------------------------------------------------------------------
// Atomic JSON writes + backups
// ---------------------------------------------------------------------------

function renameWithRetry(from: string, to: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY")) {
        sleepSync(100);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function atomicWriteJson(root: string, filePath: string, data: unknown, options: Options): void {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (options.dryRun) {
    log(options, `  dry-run: write ${filePath}`);
    return;
  }
  // No component below the root may be a link, and the leaf, if present, must be a regular file.
  const state = chainUnder(root, filePath);
  if (state.exists && state.kind !== "file") throw new UnsafePathError(filePath, "not a regular file");
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = join(dirname(filePath), `${basename(filePath)}.wicked-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, text);
  renameWithRetry(tmp, filePath);
}

const backedUpThisRun = new Set<string>();

function pruneBackups(backupsDir: string, base: string): void {
  try {
    const matches = readdirSync(backupsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.startsWith(`${base}.`) && e.name.endsWith(".bak"))
      .map((e) => e.name)
      .sort();
    while (matches.length > 5) {
      const oldest = matches.shift();
      if (oldest) rmSync(join(backupsDir, oldest), { force: true });
    }
  } catch {
    /* best-effort */
  }
}

function backupConfigFile(configDir: string, root: string, filePath: string, options: Options): void {
  if (options.dryRun) return;
  if (backedUpThisRun.has(filePath)) return; // set ONLY after a successful exclusive copy (below)
  const source = chainUnder(root, filePath);
  if (!source.exists) return;
  if (source.kind !== "file") throw new UnsafePathError(filePath, "not a regular file");
  const backupsDir = join(configDir, "wicked-installer", "backups");
  const backups = lstatChainNoFollow(configDir, join("wicked-installer", "backups"));
  if (!backups.exists) mkdirSync(backupsDir, { recursive: true });
  else if (backups.kind !== "dir") throw new UnsafePathError(backupsDir, "not a directory");
  // The destination LEAF is validated too, never handed to a copy blindly: the predictable
  // `<base>.<stamp>.bak` is used only when genuinely absent. A link at that leaf (dangling or not)
  // is neither followed nor replaced, and an existing regular file is not overwritten — either
  // way a fresh unique name is chosen and validated the same way. A link or other problem in a
  // PARENT component is refused outright. The copy itself is exclusive (COPYFILE_EXCL).
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  const base = basename(filePath);
  let leaf: string | undefined;
  for (let attempt = 0; attempt < 8 && leaf === undefined; attempt += 1) {
    const name = attempt === 0 ? `${base}.${stamp}.bak` : `${base}.${stamp}.${randomBytes(4).toString("hex")}.bak`;
    const candidate = join(backupsDir, name);
    try {
      const state = lstatChainNoFollow(configDir, join("wicked-installer", "backups", name));
      if (!state.exists) leaf = candidate; // occupied (regular file, dir, …) ⇒ next name
    } catch (err) {
      if (!(err instanceof UnsafePathError) || err.path !== candidate) throw err;
      // a link (or an unstat-able entry) AT the leaf ⇒ left alone, next name
    }
  }
  if (leaf === undefined) throw new UnsafePathError(join(backupsDir, `${base}.${stamp}.bak`), "no free backup name after 8 attempts");
  copyFileSync(filePath, leaf, fsConstants.COPYFILE_EXCL);
  backedUpThisRun.add(filePath); // a refused or failed backup never marks the file as backed up
  pruneBackups(backupsDir, base);
}

/**
 * Back up, then write, a config file. A refused backup (a link or non-regular entry anywhere
 * in the backups chain, at the leaf, or at the source) FAILS the write it protects: nothing is
 * written, the `ok` actions that described this write are flipped to `failed` naming the
 * refusal, and the error propagates so the product is reported failed — a later product that
 * touches the same file goes through the very same check (nothing is remembered as backed up).
 */
function backupThenWrite(target: Target, file: string, data: unknown, options: Options, actions: Action[], describes: (a: Action) => boolean): void {
  // EVERY failure — a refused path (UnsafePathError) or a plain I/O error (EACCES, ENOSPC, a
  // failed rename …) in the backup or the write — flips the describing actions to `failed` with
  // the diagnostic preserved, and propagates; nothing is ever silently swallowed.
  const fail = (stage: "backup" | "write", err: unknown): never => {
    const detail = err instanceof UnsafePathError
      ? `not written — ${stage} refused: ${err.message}`
      : `not written — ${stage} failed: ${err instanceof Error ? err.message : String(err)}`;
    for (const a of actions) {
      if (describes(a) && (a.result === "ok" || a.result === "planned")) {
        a.result = "failed";
        a.detail = detail;
      }
    }
    throw new Error(`${file}: ${detail}`);
  };
  try {
    backupConfigFile(target.dir, rootFor(target, file), file, options);
  } catch (err) {
    fail("backup", err);
  }
  try {
    atomicWriteJson(rootFor(target, file), file, data, options);
  } catch (err) {
    fail("write", err);
  }
}

// ---------------------------------------------------------------------------
// JSON pointer + canonical hashing
// ---------------------------------------------------------------------------

function encodePointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

function pointerTokens(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function getByPointer(root: unknown, pointer: string): unknown {
  let cur: unknown = root;
  for (const tok of pointerTokens(pointer)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[tok];
  }
  return cur;
}

function deleteByPointer(root: unknown, pointer: string): void {
  const toks = pointerTokens(pointer);
  let cur: unknown = root;
  for (let i = 0; i < toks.length - 1; i += 1) {
    if (cur === null || typeof cur !== "object") return;
    cur = (cur as Record<string, unknown>)[toks[i]];
  }
  if (cur && typeof cur === "object") delete (cur as Record<string, unknown>)[toks[toks.length - 1]];
}

function setByPointer(root: unknown, pointer: string, value: unknown): void {
  const toks = pointerTokens(pointer);
  let cur: unknown = root;
  for (let i = 0; i < toks.length - 1; i += 1) {
    const o = cur as Record<string, unknown>;
    if (o[toks[i]] === null || typeof o[toks[i]] !== "object") o[toks[i]] = {};
    cur = o[toks[i]];
  }
  (cur as Record<string, unknown>)[toks[toks.length - 1]] = value;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function hashValue(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex")}`;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function containsOwner(value: unknown, ownerKey: string): boolean {
  try {
    return normalizeSlash(JSON.stringify(value) ?? "").includes(ownerKey);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Acquisition (§5) — identical dispatch to codex, with acquire actions recorded
// ---------------------------------------------------------------------------

function installProductBinaries(product: Product, options: Options, actions: Action[]): string[] {
  const install = product.install;
  const notes: string[] = [];

  if (options.skipBinaries) {
    notes.push("binary/package installation skipped by --skip-binaries");
    actions.push({ kind: "acquire", target: product.id, result: "skipped", detail: "--skip-binaries" });
    return notes;
  }

  switch (install.type) {
    case "npm-global": {
      if (!install.package) throw new Error(`${product.id}: install.package required`);
      run("npm", ["install", "-g", install.package], options);
      actions.push({ kind: "acquire", target: install.package, result: options.dryRun ? "planned" : "ok", detail: "npm -g" });
      break;
    }
    case "npm-run": {
      if (!install.package) throw new Error(`${product.id}: install.package required`);
      notes.push(`Claude assets installed directly; not running ${install.package} ${install.command ?? "install"} because package installers may target other CLIs`);
      actions.push({ kind: "acquire", target: install.package, result: "skipped", detail: "npm-run: assets staged directly" });
      break;
    }
    case "cargo": {
      // A product may ship more than one crate (install.crates), e.g. wicked-estate +
      // wicked-estate-mcp — one without the other is a broken install.
      const singleCrate = install.crate ?? install.package;
      const crates = Array.isArray(install.crates) && install.crates.length > 0
        ? install.crates
        : singleCrate ? [singleCrate] : [];
      if (crates.length === 0) throw new Error(`${product.id}: install.crate required`);
      // Prebuilt + sha256-verified from the product's GitHub release first; cargo only when the
      // release has no binary for this platform (src/release-binary.ts).
      const release = acquireFromRelease(product.id, install, { dryRun: options.dryRun === true, log: (line) => log(options, line) });
      notes.push(...release.notes);
      if (release.action === "done") {
        actions.push({ kind: "acquire", target: product.id, result: options.dryRun ? "planned" : "ok", detail: release.detail });
        break;
      }
      if (!commandExists("cargo")) {
        throw new Error(cargoMissingMessage(product.id, install, release.reason));
      }
      // `--version` only pins a single crate; with several, pin per-crate via name@version.
      const names = install.version && crates.length > 1
        ? crates.map((c) => `${c}@${install.version}`)
        : crates;
      const args = ["install", ...names];
      if (install.version && crates.length === 1) args.push("--version", install.version);
      run("cargo", args, options);
      actions.push({ kind: "acquire", target: crates.join(" "), result: options.dryRun ? "planned" : "ok", detail: "cargo install" });
      break;
    }
    case "github-binary": {
      installGithubBinary(product, options);
      actions.push({ kind: "acquire", target: product.id, result: options.dryRun ? "planned" : "ok", detail: "github-binary" });
      break;
    }
    case "manual":
    case "binary": {
      notes.push(install.instructions ?? `${product.displayName} requires manual installation`);
      break;
    }
    case "git-plugin": {
      notes.push("git plugin assets copied directly for Claude");
      break;
    }
    default: {
      const neverInstall: never = install.type;
      throw new Error(`unsupported install type: ${neverInstall as string}`);
    }
  }

  if (install.mcpInstructions) notes.push(install.mcpInstructions);
  return notes;
}

function installGithubBinary(product: Product, options: Options): void {
  const install = product.install;
  if (!install.githubRepo) throw new Error(`${product.id}: install.githubRepo required`);

  const platform = process.platform;
  const arch = process.arch;
  const osName: Record<string, string> = { darwin: "darwin", linux: "linux", win32: "windows" };
  const archName: Record<string, string> = { x64: "x86_64", arm64: "aarch64" };
  const os = osName[platform] ?? platform;
  const cpu = archName[arch] ?? arch;

  const releaseJson = run(
    "node",
    [
      "-e",
      "const u=process.argv[1];fetch(u).then(async r=>{if(!r.ok)throw new Error(String(r.status));process.stdout.write(await r.text())}).catch(e=>{console.error(e.message);process.exit(1)})",
      `https://api.github.com/repos/${install.githubRepo}/releases/latest`,
    ],
    options,
    undefined,
    true,
  );
  if (options.dryRun) return;

  const release = JSON.parse(releaseJson) as { assets?: Array<{ name: string; browser_download_url: string }> };
  const assets = release.assets ?? [];
  const pattern = install.assetPattern
    ? new RegExp(install.assetPattern)
    : new RegExp(`${os}.*${cpu}|${cpu}.*${os}`, "i");
  const asset = assets.find((candidate) => pattern.test(candidate.name) && !candidate.name.endsWith(".sha256"));
  if (!asset) throw new Error(`no ${os}-${cpu} asset found in ${install.githubRepo}`);

  const isWin = process.platform === "win32";
  const binDir = isWin
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "wicked", "bin")
    : join(homedir(), ".local", "bin");
  mkdirSync(binDir, { recursive: true });
  const dest = join(binDir, isWin ? `${product.id}.exe` : product.id);
  const tmp = mkdtempSync(join(tmpdir(), `wicked-claude-${product.id}-`));

  try {
    const archive = join(tmp, asset.name);
    run(
      "node",
      [
        "-e",
        "const u=process.argv[1],p=process.argv[2];fetch(u).then(async r=>{if(!r.ok)throw new Error(String(r.status));require('fs').writeFileSync(p,Buffer.from(await r.arrayBuffer()))}).catch(e=>{console.error(e.message);process.exit(1)})",
        asset.browser_download_url,
        archive,
      ],
      options,
    );

    if (/\.(tar\.gz|tgz|tar\.bz2|tar\.xz|zip)$/i.test(asset.name)) {
      if (asset.name.endsWith(".zip") && process.platform !== "win32") {
        run("unzip", ["-o", archive, "-d", tmp], options);
      } else {
        run("tar", ["-xf", archive, "-C", tmp], options);
      }
      const binary = findBinary(tmp, product.id, asset.name);
      if (!binary) throw new Error(`no binary found in ${asset.name}`);
      renameSync(binary, dest);
    } else {
      cpSync(archive, dest, { force: true });
    }
    if (!isWin) {
      // chmod on unix only; Windows relies on the .exe suffix (no chmod).
      chmodSync(dest, 0o755);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function findBinary(dir: string, productId: string, archiveName: string): string | undefined {
  const priority: string[] = [];
  const rest: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = findBinary(full, productId, archiveName);
      if (sub) rest.push(sub);
    } else if (entry.isFile() && entry.name !== archiveName && !SKIP_BINARY_EXTS.test(entry.name)) {
      if (entry.name === productId || entry.name === `${productId}-mcp` || entry.name.startsWith(productId)) {
        priority.push(full);
      } else {
        rest.push(full);
      }
    }
  }
  return priority[0] ?? rest[0];
}

// ---------------------------------------------------------------------------
// Staging (§6)
// ---------------------------------------------------------------------------

function productPackageName(product: Product): string | undefined {
  return product.install.package ?? product.install.crate ?? product.id;
}

function localProductRoot(product: Product, options: Options): string | undefined {
  const candidates = [
    join(options.sourceRoot, product.id),
    join(options.sourceRoot, productPackageName(product) ?? product.id),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json")) || existsSync(join(candidate, "skills"))) {
      return candidate;
    }
  }
  return undefined;
}

function wouldUseNpmPack(product: Product, options: Options): boolean {
  return !localProductRoot(product, options)
    && product.install.type !== "git-plugin"
    && !!product.install.package;
}

function stageProduct(product: Product, options: Options): PackageSource | undefined {
  const local = localProductRoot(product, options);
  if (local) return { root: local, source: "local" };

  if (product.install.type === "git-plugin" && product.install.repo) {
    const tmp = mkdtempSync(join(tmpdir(), `wicked-claude-${product.id}-`));
    const dest = join(tmp, "repo");
    run("git", ["clone", "--depth", "1", product.install.repo, dest], options);
    return { root: dest, cleanup: tmp, source: "git" };
  }

  const packageName = product.install.package;
  if (!packageName || options.dryRun) return undefined;

  const tmp = mkdtempSync(join(tmpdir(), `wicked-claude-${product.id}-`));
  try {
    const output = run("npm", ["pack", packageName, "--json", "--pack-destination", tmp], options, undefined, true);
    const packed = JSON.parse(output) as Array<{ filename?: string }>;
    const filename = packed[0]?.filename;
    if (!filename) throw new Error(`npm pack did not return a filename for ${packageName}`);
    const tarball = join(tmp, filename);
    run("tar", ["-xzf", tarball, "-C", tmp], options);
    return { root: join(tmp, "package"), cleanup: tmp, source: "npm-pack" };
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

function readStagedVersion(root: string): { version?: string; refused?: string } {
  let manifest: ChainResult;
  try {
    manifest = lstatChainNoFollow(root, "package.json"); // no-follow: a symlinked manifest is not read
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    return { refused: err.message };
  }
  if (!manifest.exists) return {};
  if (manifest.kind !== "file") return { refused: `${manifest.abs}: not a regular file` };
  try {
    return { version: (JSON.parse(readFileSync(manifest.abs, "utf8")) as { version?: string }).version };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Copy helpers (§6/§7)
// ---------------------------------------------------------------------------

// Judge only the path below the tree being copied (a global npm install puts the source root under node_modules, #128).
function shouldCopy(src: string, root: string): boolean {
  if (basename(src) === ".DS_Store") return false;
  const parts = relative(root, src).split(/[\\/]/);
  return !parts.some((part) => COPY_SKIP_SEGMENTS.has(part));
}

/**
 * Copy a source tree (staging / checkout — outside the config dir) to `dest` below `root`
 * (the config dir). EVERY destination path — each directory and each file leaf — is walked
 * no-follow through lstatChainNoFollow before it is created or written: a link anywhere is
 * refused (UnsafePathError), an existing directory is reused, an existing regular file is
 * unlinked and re-created exclusively (COPYFILE_EXCL). Source symlinks are never copied — a
 * link is never planted inside the config dir — and are returned so the caller can report them.
 */
function copyTree(root: string, src: string, dest: string, options: Options): { skippedLinks: string[] } {
  const skippedLinks: string[] = [];
  if (options.dryRun) {
    log(options, `  dry-run: copy ${src} -> ${dest}`);
    return { skippedLinks };
  }
  const parent = chainUnder(root, dirname(dest));
  if (!parent.exists) mkdirSync(dirname(dest), { recursive: true }); // every existing component verified real above
  else if (parent.kind !== "dir") throw new UnsafePathError(dirname(dest), "not a directory");

  const copyEntry = (from: string, to: string): void => {
    if (!shouldCopy(from, src)) return;
    const st = lstatSync(from);
    if (st.isSymbolicLink()) {
      skippedLinks.push(from);
      return;
    }
    const state = chainUnder(root, to);
    if (st.isDirectory()) {
      if (!state.exists) mkdirSync(to);
      else if (state.kind !== "dir") throw new UnsafePathError(to, "not a directory");
      for (const entry of readdirSync(from, { withFileTypes: true })) copyEntry(join(from, entry.name), join(to, entry.name));
      return;
    }
    if (!st.isFile()) return; // sockets, fifos, devices: never copied
    if (state.exists) {
      if (state.kind !== "file") throw new UnsafePathError(to, "not a regular file");
      rmSync(to, { force: true });
    }
    copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  };
  copyEntry(src, dest);
  return { skippedLinks };
}

function readSkillName(skillDir: string, root?: string): string | undefined {
  const skillFile = join(skillDir, "SKILL.md");
  if (root !== undefined) {
    // A skill dir inside the config dir: walk it no-follow (source-side staging dirs pass no root).
    const state = chainUnder(root, skillFile);
    if (!state.exists || state.kind !== "file") return undefined;
  } else if (!existsSync(skillFile)) {
    return undefined;
  }
  const body = readFileSync(skillFile, "utf8");
  return body.match(/^name:\s*["']?([^"'\n]+)["']?\s*$/m)?.[1]?.trim();
}

function claudeSkillName(productId: string, name: string, rel: string): string {
  if (name.startsWith("wicked-") || name.includes(":")) return name;
  const suffix = name || rel.replace(/[\\/]+/g, "-");
  return `${productId}-${suffix}`;
}

function sanitizePathPart(value: string): string {
  return value
    .replace(/[:/\\]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function rewriteCopiedSkillName(root: string, dest: string, originalName: string | undefined, nextName: string, options: Options): void {
  if (!originalName || originalName === nextName || options.dryRun) return;
  const skillFile = join(dest, "SKILL.md");
  const state = chainUnder(root, skillFile);
  if (!state.exists || state.kind !== "file") return;
  const body = readFileSync(skillFile, "utf8");
  const updated = body.replace(/^name:\s*["']?([^"'\n]+)["']?\s*$/m, `name: ${nextName}`);
  writeFileSync(skillFile, updated);
}

// Prefer platform/<cli>/ content over the generic skill body when present (§7.1).
// A skill ships skills/<skill>/platform/claude/ with files that REPLACE the generic
// equivalents; when absent, the generic content is used as-is.
function skillCopyRoot(root: string, skillRoot: string): { dir: string; refused?: string } {
  const override = join(skillRoot, "platform", "claude");
  try {
    const manifest = lstatChainNoFollow(root, relative(root, join(override, "SKILL.md")));
    return { dir: manifest.exists && manifest.kind === "file" ? override : skillRoot };
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    return { dir: skillRoot, refused: err.message };
  }
}

interface SkillDiscovery {
  roots: string[];
  /** Source paths behind a symlink (or a non-regular manifest): never read, never copied — reported. */
  refused: string[];
}

/**
 * Skill roots under `<root>/skills`, walked NO-FOLLOW from the staged source root down: a
 * symlinked skill dir, a symlinked `SKILL.md` (or one behind a symlinked parent) is refused —
 * its external contents are never parsed for a name or copied — and reported to the caller.
 */
function findSkillRoots(root: string): SkillDiscovery {
  const out: SkillDiscovery = { roots: [], refused: [] };
  const skillsDir = join(root, "skills");
  let top: ChainResult;
  try {
    top = lstatChainNoFollow(root, "skills");
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    out.refused.push(skillsDir);
    return out;
  }
  if (!top.exists || top.kind !== "dir") return out;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        out.refused.push(full);
        continue;
      }
      if (!entry.isDirectory()) continue;
      const manifestPath = join(full, "SKILL.md");
      let manifest: ChainResult;
      try {
        manifest = lstatChainNoFollow(root, relative(root, manifestPath));
      } catch (err) {
        if (!(err instanceof UnsafePathError)) throw err;
        out.refused.push(manifestPath);
        continue;
      }
      if (manifest.exists && manifest.kind === "file") out.roots.push(full);
      else if (!manifest.exists) walk(full);
      else out.refused.push(manifestPath);
    }
  };
  walk(skillsDir);
  return out;
}

// ---------------------------------------------------------------------------
// Skill install with ownership / collision / replace-on-install (§8.5/§8.6)
// ---------------------------------------------------------------------------

function skillDirOwner(markerPathRel: string, marker: MarkerV2, selfId: string): string | undefined {
  const norm = normalizeSlash(markerPathRel);
  for (const [pid, entry] of Object.entries(marker.products)) {
    if (pid === selfId) continue;
    for (const f of entry.files) {
      if ((f.kind === "dir" || f.kind === "file") && normalizeSlash(f.path) === norm) return pid;
    }
  }
  return undefined;
}

/**
 * installer#87 (DES B): an existing skill dir this installer's marker does not record is never overwritten or deleted:
 * it is moved to `<host home>/wicked-installer/kept-skills/<name>-<stamp>` (one rename on the same volume), then the
 * skill installs. Duplicated per script by design (INTERFACE.md §15: each host script is self-contained).
 */
function keepAside(home: string, dest: string, now: Date = new Date()): string {
  // installer#101: never move through a link. `wicked-installer/kept-skills` is walked no-follow before and after it
  // is created, and so is each candidate name: a planted link anywhere in that chain throws UnsafePathError, so the
  // caller refuses and the person's dir stays where it is.
  const rel = join("wicked-installer", "kept-skills");
  const existing = lstatChainNoFollow(home, rel);
  if (existing.exists && existing.kind !== "dir") throw new UnsafePathError(existing.abs, "not a directory");
  if (!existing.exists) mkdirSync(join(home, rel), { recursive: true });
  const made = lstatChainNoFollow(home, rel);
  if (!made.exists || made.kind !== "dir") throw new UnsafePathError(join(home, rel), "not a directory");
  const source = chainUnder(home, dest);
  // A skill dir, or (installer#118) a prior-era agents/ or commands/ file.
  if (!source.exists || (source.kind !== "dir" && source.kind !== "file")) throw new UnsafePathError(dest, "not a directory or file");
  // No ':' or '.' in the name: Windows refuses ':' in a path segment.
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let name = `${basename(dest)}-${stamp}`;
  for (let n = 1; lstatChainNoFollow(home, join(rel, name)).exists; n++) name = `${basename(dest)}-${stamp}-${n}`;
  const kept = join(home, rel, name);
  renameSync(dest, kept);
  return kept;
}

/**
 * installer#101: relative links inside `dir` whose target lies outside it can dangle or point elsewhere once the dir
 * is moved. Counted no-follow before the move so the report can say so (the bytes they pointed to are untouched).
 * Best effort: a subdir or link it cannot read is skipped, never a reason to stop the move.
 */
function linksLeavingDir(dir: string): number {
  let count = 0;
  const walk = (at: string): void => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(at, entry.name);
      if (entry.isSymbolicLink()) {
        let to: string;
        try {
          to = readlinkSync(abs);
        } catch {
          continue;
        }
        const resolved = resolve(at, to);
        if (!isAbsolute(to) && resolved !== dir && !strictlyInside(dir, resolved)) count += 1;
      } else if (entry.isDirectory()) {
        walk(abs);
      }
    }
  };
  walk(dir);
  return count;
}

/**
 * installer#104: a skill dir record's pathname is not proof the dir is still the installer's copy (a person may have
 * replaced it with their own). The record carries this digest of the dir as written: sorted relative paths, each
 * file's bytes, and any link or other entry, walked no-follow below `root`. Throws when the dir cannot be read.
 */
export function dirDigest(root: string, abs: string): string {
  chainUnder(root, abs);
  // wicked-installer#100: one digest for every host script (./kept-skills.js); the bytes it hashes are unchanged.
  return skillDirDigest(abs);
}

function prevRecord(prev: MarkerProduct | undefined, markerPathRel: string): MarkerFileRecord | undefined {
  return prev?.files.find((f) => f.kind === "dir" && normalizeSlash(f.path) === normalizeSlash(markerPathRel));
}

/** True only when the record carries a digest and the dir on disk still has it; an unreadable dir is not proof. */
function stillAsRecorded(root: string, abs: string, rec: MarkerFileRecord | undefined): boolean {
  if (!rec || (rec.kind !== "dir" && rec.kind !== "file") || typeof rec.sha256 !== "string") return false;
  try {
    return dirDigest(root, abs) === rec.sha256;
  } catch {
    return false;
  }
}

function keptAction(target: string, kept: string, leaving = 0, why = "a skill dir this installer did not write"): Action {
  // On stderr at once: a later error (a marker that cannot be written, say) can end the run before any report, and the
  // person must still learn where their dir went. stdout stays pure for --json.
  console.error(`kept ${target} at ${kept}`);
  const links = leaving > 0 ? `; ${leaving} relative link(s) inside point outside it and may dangle or point elsewhere now` : "";
  return { kind: "collision-moved", target, result: "ok", detail: `${why}; moved to ${kept} before the install${links}` };
}

// Two-signal signature: frontmatter name references the product AND the body
// mentions the product id. A third-party dir squatting the name never matches.
function skillSignatureMatches(dest: string, productId: string, root: string): boolean {
  const name = readSkillName(dest, root);
  if (!name) return false;
  const skillFile = join(dest, "SKILL.md");
  const state = chainUnder(root, skillFile);
  if (!state.exists || state.kind !== "file") return false;
  const body = readFileSync(skillFile, "utf8");
  const nameOwns = name.startsWith(productId) || name.startsWith("wicked-");
  return nameOwns && body.includes(productId);
}

function pruneOwnerFile(marker: MarkerV2, ownerId: string, markerPathRel: string): void {
  const owner = marker.products[ownerId];
  if (!owner) return;
  const norm = normalizeSlash(markerPathRel);
  owner.files = owner.files.filter(
    (f) => !((f.kind === "dir" || f.kind === "file") && normalizeSlash(f.path) === norm),
  );
}

function installSkills(
  product: Product,
  root: string,
  target: Target,
  options: Options,
  actions: Action[],
  marker: MarkerV2,
  mp: MarkerProduct,
  prev: MarkerProduct | undefined,
): number {
  const skillsDir = join(root, "skills");
  const discovery = findSkillRoots(root);
  for (const refused of discovery.refused) {
    actions.push({ kind: "copy-skill", target: normalizeSlash(relative(root, refused)), result: "skipped", detail: "refused: behind a symlink in the source tree — not read, not copied" });
  }
  const roots = discovery.roots;
  let count = 0;

  for (const skillRoot of roots) {
    const rel = relative(skillsDir, skillRoot);
    const originalName = readSkillName(skillRoot, root);
    const nextName = claudeSkillName(product.id, originalName ?? "", rel);
    const destName = sanitizePathPart(nextName);
    const dest = join(target.dir, "skills", destName);
    const markerPathRel = toMarkerPath(target.dir, dest);
    const copySource = skillCopyRoot(root, skillRoot);
    if (copySource.refused) {
      actions.push({ kind: "copy-skill", target: normalizeSlash(relative(root, skillRoot)), result: "skipped", detail: `refused: ${copySource.refused} — skill not read, not copied` });
      continue;
    }
    const copyFrom = copySource.dir;

    // Walk the destination no-follow: a symlinked skills/ or dest is refused (UnsafePathError
    // fails this product's install closed), a non-directory entry is a foreign collision.
    const destState = options.dryRun ? { exists: false as const, abs: dest } : lstatChainNoFollow(target.dir, join("skills", destName));
    if (destState.exists && destState.kind !== "dir") {
      actions.push({ kind: "collision-skipped", target: markerPathRel, result: options.force ? "failed" : "skipped", detail: "foreign entry present (not a directory); rename it and re-run" });
      continue;
    }
    if (destState.exists && !options.dryRun) {
      const owner = skillDirOwner(markerPathRel, marker, product.id);
      if (owner && owner !== product.id) {
        if (options.force) {
          // installer#104: the other product's record is a pathname too. Its dir is deleted only while it still has
          // that product's digest; a changed or pre-fingerprint dir is moved to kept-skills first.
          const ownerRec = prevRecord(marker.products[owner], markerPathRel);
          if (stillAsRecorded(target.dir, dest, ownerRec)) {
            rmSync(dest, { recursive: true, force: true });
          } else {
            const leaving = linksLeavingDir(dest);
            const kept = keepAside(target.dir, dest);
            actions.push(keptAction(markerPathRel, kept, leaving, `a skill dir recorded to ${owner} that changed since it was written (or was recorded without a fingerprint)`));
          }
          pruneOwnerFile(marker, owner, markerPathRel);
          actions.push({ kind: "collision-skipped", target: markerPathRel, result: "ok", detail: `ownership transferred from ${owner}` });
        } else {
          actions.push({ kind: "collision-skipped", target: markerPathRel, result: "skipped", detail: `owned by ${owner}` });
          continue;
        }
      } else if (stillAsRecorded(target.dir, dest, prevRecord(prev, markerPathRel))) {
        // Ours by this product's prior marker entry AND unchanged since it was written (installer#104: the pathname alone
        // is not proof): replace-on-install so upstream-deleted files don't linger.
        rmSync(dest, { recursive: true, force: true });
      } else if (prevRecord(prev, markerPathRel)) {
        // Recorded, but the dir is no longer what this installer wrote (a person replaced or edited it), or the record
        // predates fingerprints: it may be theirs. Kept, never deleted.
        const leaving = linksLeavingDir(dest);
        const kept = keepAside(target.dir, dest);
        actions.push(keptAction(markerPathRel, kept, leaving, "a recorded skill dir that changed since this installer wrote it (or was recorded without a fingerprint)"));
      } else {
        // installer#87 (DES B): no record, so it may be the person's own dir, whatever its SKILL.md says. Move it to
        // <config>/wicked-installer/kept-skills/ before the install; never overwrite or delete it.
        const leaving = linksLeavingDir(dest);
        const kept = keepAside(target.dir, dest);
        actions.push(keptAction(markerPathRel, kept, leaving));
      }
    }

    const copied = copyTree(target.dir, copyFrom, dest, options);
    if (copied.skippedLinks.length > 0) {
      actions.push({ kind: "copy-skill", target: markerPathRel, result: "skipped", detail: `symlinks in the source were not copied (a link is never planted in the config dir): ${copied.skippedLinks.map((l) => relative(copyFrom, l)).join(", ")}` });
    }
    rewriteCopiedSkillName(target.dir, dest, originalName, nextName, options);
    // installer#104: the digest of the dir as written is the proof a later run checks before replacing or removing it.
    mp.files.push(options.dryRun ? { kind: "dir", path: markerPathRel } : { kind: "dir", path: markerPathRel, sha256: dirDigest(target.dir, dest) });
    actions.push({ kind: "copy-skill", target: markerPathRel, result: options.dryRun ? "planned" : "ok" });
    count += 1;
  }

  // Compat shim: wicked-testing version stamp read by downstream wg-check consumers.
  if (product.id === "wicked-testing") {
    const stampAbs = join(target.dir, "skills", ".wicked-testing-version");
    const ver = readStagedVersion(root).version ?? "";
    if (options.dryRun) {
      log(options, `  dry-run: write ${stampAbs}`);
    } else {
      const stamp = lstatChainNoFollow(target.dir, join("skills", ".wicked-testing-version"));
      if (stamp.exists && stamp.kind !== "file") throw new UnsafePathError(stampAbs, "not a regular file");
      mkdirSync(dirname(stampAbs), { recursive: true });
      writeFileSync(stampAbs, `${ver}\n`);
    }
    mp.files.push({ kind: "file", path: toMarkerPath(target.dir, stampAbs) });
    actions.push({ kind: "copy-skill", target: toMarkerPath(target.dir, stampAbs), result: options.dryRun ? "planned" : "ok", detail: "version stamp" });
  }

  return count;
}

// ---------------------------------------------------------------------------
// MCP wiring (§8.3) — read-modify-write into <target>/.claude.json mcpServers
// ---------------------------------------------------------------------------

function expandMcpSpec(spec: McpServerSpec): { command: string; args: string[]; env?: Record<string, string> } {
  const out: { command: string; args: string[]; env?: Record<string, string> } = {
    command: expandHome(spec.command),
    args: spec.args ? spec.args.slice() : [],
  };
  if (spec.env) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.env)) env[k] = expandHome(v);
    out.env = env;
  }
  return out;
}

function wireMcp(
  product: Product,
  target: Target,
  options: Options,
  actions: Action[],
  notes: string[],
  mp: MarkerProduct,
  prev: MarkerProduct | undefined,
  /** false for the mcp verb: an identical entry counts as this installer's only when a record already exists. */
  adoptIdentical = true,
): number {
  const block = product.mcp;
  if (!block || Object.keys(block).length === 0) return 0;

  const file = target.mcpFile;
  const fileMarker = toMarkerPath(target.dir, file);
  let obj: Record<string, unknown> = {};

  let fileState: ChainResult;
  try {
    fileState = chainUnder(rootFor(target, file), file);
    if (fileState.exists && fileState.kind !== "file") throw new UnsafePathError(file, "not a regular file");
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    actions.push({ kind: "write-json-key", target: fileMarker, result: "failed", detail: `refused: ${err.reason}` });
    notes.push(`mcp wiring skipped: ${err.message}`);
    return 0;
  }

  if (fileState.exists) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      actions.push({ kind: "write-json-key", target: fileMarker, result: "failed", detail: `unreadable ${file}` });
      notes.push(`mcp wiring skipped: cannot read ${file}`);
      return 0;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never clobber a corrupt config with {} — fail the action, leave file byte-identical.
      actions.push({ kind: "write-json-key", target: fileMarker, result: "failed", detail: `corrupt JSON; fix or remove ${file} and re-run` });
      notes.push(`mcp wiring skipped: corrupt ${file}`);
      return 0;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      actions.push({ kind: "write-json-key", target: fileMarker, result: "failed", detail: `unexpected JSON shape in ${file}` });
      return 0;
    }
    obj = parsed as Record<string, unknown>;
  }

  const rawServers = obj.mcpServers;
  const serverMap: Record<string, unknown> =
    rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
      ? (rawServers as Record<string, unknown>)
      : {};

  const prevHashes = new Map<string, string>();
  const prevPriors = new Map<string, unknown>();
  if (prev) {
    for (const f of prev.files) {
      if (f.kind === "json-key" && f.file === fileMarker) {
        prevHashes.set(f.pointer, f.wroteHash);
        if (!adoptIdentical) prevPriors.set(f.pointer, f.prior);
      }
    }
  }

  let changed = false;
  let count = 0;

  for (const name of Object.keys(block)) {
    const desired = expandMcpSpec(block[name]);
    // A bare command stays bare only when PATH already resolves it to the binary the installer
    // prefers (the one just installed, or its verified release install); otherwise the entry
    // carries that binary's absolute path — so Claude Code starts the release the installer put
    // in ~/.local/bin, not an older cargo copy on PATH, and needs no PATH edit.
    if (!desired.command.includes("/") && !desired.command.includes("\\")) desired.command = mcpCommandFor(desired.command);
    const pointer = `/mcpServers/${encodePointerToken(name)}`;
    const actionTarget = `${fileMarker}${pointer}`;
    const existing = serverMap[name];
    const desiredHash = hashValue(desired);
    // A repeated or updated managed command must retain the original forced replacement for removal.
    const unchangedOwner = existing !== undefined && prevHashes.get(pointer) === hashValue(existing);
    let priorForMarker: unknown = unchangedOwner ? prevPriors.get(pointer) ?? null : null;

    if (existing === undefined) {
      serverMap[name] = desired;
      changed = true;
      actions.push({ kind: "write-json-key", target: actionTarget, result: options.dryRun ? "planned" : "ok", detail: "added" });
    } else if (deepEqual(existing, desired)) {
      actions.push({ kind: "write-json-key", target: actionTarget, result: options.dryRun ? "planned" : "skipped", detail: "already current" });
      // an identical entry this installer has no record of is the person's. Recording it would let a later
      // `mcp remove` delete it as "the entry this installer wrote", so it is left unrecorded.
      if (!adoptIdentical && !unchangedOwner) {
        notes.push(`mcpServers.${name} is already configured identically and was not written by wicked-installer; left as the person's, not recorded`);
        continue;
      }
    } else if (unchangedOwner) {
      serverMap[name] = desired;
      changed = true;
      actions.push({ kind: "write-json-key", target: actionTarget, result: options.dryRun ? "planned" : "ok", detail: "updated" });
    } else {
      // Present and foreign.
      if (options.force) {
        priorForMarker = existing;
        serverMap[name] = desired;
        changed = true;
        actions.push({ kind: "write-json-key", target: actionTarget, result: options.dryRun ? "planned" : "ok", detail: "overwrote foreign (--force)" });
      } else {
        actions.push({ kind: "write-json-key", target: actionTarget, result: "skipped", detail: "foreign value; use --force to overwrite" });
        continue;
      }
    }

    mp.files.push({ kind: "json-key", file: fileMarker, pointer, wroteHash: desiredHash, prior: priorForMarker });
    count += 1;

    // PATH-resolution warning for bare command names (§4.1).
    const cmd = desired.command;
    if (!cmd.includes("/") && !cmd.includes("\\") && !commandExists(cmd)) {
      notes.push(`mcp server '${name}' command '${cmd}' not found on PATH, in ~/.local/bin or in ~/.cargo/bin — install it (npx wicked-installer install ${product.id}) and re-run`);
    }
  }

  if (changed) {
    obj.mcpServers = serverMap;
    backupThenWrite(target, file, obj, options, actions, (a) => a.kind === "write-json-key" && a.target.startsWith(fileMarker));
  }

  return count;
}

// ---------------------------------------------------------------------------
// Hooks wiring (§8.4) — structured handler; inert until a product ships hooks/
// ---------------------------------------------------------------------------

function rewritePluginRoot(value: unknown, rootAbs: string): unknown {
  if (typeof value === "string") return value.split("${CLAUDE_PLUGIN_ROOT}").join(rootAbs);
  if (Array.isArray(value)) return value.map((v) => rewritePluginRoot(v, rootAbs));
  if (value && typeof value === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) o[k] = rewritePluginRoot(v, rootAbs);
    return o;
  }
  return value;
}

function wireHooks(
  product: Product,
  root: string,
  target: Target,
  options: Options,
  actions: Action[],
  notes: string[],
  mp: MarkerProduct,
): number {
  // The source manifest is walked NO-FOLLOW from the staged source root: a symlinked
  // hooks.json (or a symlinked hooks/ parent) is never read — its external contents would
  // otherwise be parsed and written into settings.json — and is reported instead.
  const hooksJson = join(root, "hooks", "hooks.json");
  let hooksState: ChainResult;
  try {
    hooksState = lstatChainNoFollow(root, join("hooks", "hooks.json"));
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    actions.push({ kind: "merge-hook", target: `${product.id}/hooks/hooks.json`, result: "skipped", detail: `refused: source manifest ${err.message} — not read, hooks not wired` });
    notes.push(`${product.id}: hooks/hooks.json in the source is behind a symlink — refused, nothing read or wired`);
    return 0;
  }
  if (!hooksState.exists) return 0;
  if (hooksState.kind !== "file") {
    actions.push({ kind: "merge-hook", target: `${product.id}/hooks/hooks.json`, result: "skipped", detail: "refused: source manifest is not a regular file — not read, hooks not wired" });
    return 0;
  }

  // 1. Copy the product payload to an owned root (replace-on-install) — walked no-follow first.
  const payloadRoot = join(target.dir, "wicked-installer", "products", product.id);
  if (!options.dryRun) {
    let payloadState: ChainResult;
    try {
      payloadState = lstatChainNoFollow(target.dir, join("wicked-installer", "products", product.id));
      if (payloadState.exists && payloadState.kind !== "dir") throw new UnsafePathError(payloadRoot, "not a directory");
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      actions.push({ kind: "merge-hook", target: toMarkerPath(target.dir, payloadRoot), result: "failed", detail: `refused: ${err.reason}` });
      notes.push(`hooks wiring skipped: ${err.message}`);
      return 0;
    }
    if (payloadState.exists) rmSync(payloadRoot, { recursive: true, force: true });
    mkdirSync(payloadRoot, { recursive: true });
  } else {
    log(options, `  dry-run: refresh payload ${payloadRoot}`);
  }
  for (const sibling of ["hooks", "lib", "scenarios", "schemas", "scripts", "bin"]) {
    const src = join(root, sibling);
    if (!existsSync(src)) continue;
    const copied = copyTree(target.dir, src, join(payloadRoot, sibling), options);
    if (copied.skippedLinks.length > 0) {
      notes.push(`${product.id}: symlinks in the source were not copied into ${payloadRoot} (a link is never planted in the config dir): ${copied.skippedLinks.map((l) => relative(root, l)).join(", ")}`);
    }
  }
  mp.files.push({ kind: "dir", path: toMarkerPath(target.dir, payloadRoot) });
  actions.push({ kind: "merge-hook", target: toMarkerPath(target.dir, payloadRoot), result: options.dryRun ? "planned" : "ok", detail: "payload copied" });

  // 2. Parse hooks.json.
  let hooksDef: Record<string, unknown>;
  try {
    hooksDef = JSON.parse(readFileSync(hooksJson, "utf8")) as Record<string, unknown>;
  } catch {
    notes.push(`hooks.json parse failed for ${product.id}`);
    return 0;
  }
  const eventsRaw = hooksDef.hooks && typeof hooksDef.hooks === "object" ? hooksDef.hooks : hooksDef;
  const events = eventsRaw as Record<string, unknown>;

  // 3. Merge into <target>/settings.json event arrays — the file walked no-follow.
  const settingsFile = join(target.dir, "settings.json");
  let settings: Record<string, unknown> = {};
  let settingsState: ChainResult;
  try {
    settingsState = lstatChainNoFollow(target.dir, "settings.json");
    if (settingsState.exists && settingsState.kind !== "file") throw new UnsafePathError(settingsFile, "not a regular file");
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    actions.push({ kind: "merge-hook", target: toMarkerPath(target.dir, settingsFile), result: "failed", detail: `refused: ${err.reason}` });
    notes.push(`hooks wiring skipped: ${err.message}`);
    return 0;
  }
  if (settingsState.exists) {
    try {
      settings = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    } catch {
      actions.push({ kind: "merge-hook", target: toMarkerPath(target.dir, settingsFile), result: "failed", detail: "corrupt settings.json; fix or remove and re-run" });
      return 0;
    }
  }
  const settingsHooks: Record<string, unknown> =
    settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
      ? (settings.hooks as Record<string, unknown>)
      : {};

  const ownerKey = `wicked-installer/products/${product.id}`;
  let count = 0;

  for (const [event, groupsRaw] of Object.entries(events)) {
    if (!Array.isArray(groupsRaw)) continue;
    const rewritten = groupsRaw.map((g) => rewritePluginRoot(g, payloadRoot));
    const existingArr = Array.isArray(settingsHooks[event]) ? (settingsHooks[event] as unknown[]) : [];
    // Remove all owned entries for this product, then insert the current desired set.
    const kept = existingArr.filter((g) => !containsOwner(g, ownerKey));
    settingsHooks[event] = [...kept, ...rewritten];
    mp.files.push({ kind: "hooks-entry", file: toMarkerPath(target.dir, settingsFile), event, ownerMatch: { commandContains: ownerKey } });
    actions.push({ kind: "merge-hook", target: `${toMarkerPath(target.dir, settingsFile)}#${event}`, result: options.dryRun ? "planned" : "ok" });
    count += 1;
  }

  if (count > 0) {
    settings.hooks = settingsHooks;
    const settingsMarker = toMarkerPath(target.dir, settingsFile);
    backupThenWrite(target, settingsFile, settings, options, actions, (a) => a.kind === "merge-hook" && a.target.startsWith(`${settingsMarker}#`));
  }

  return count;
}

// ---------------------------------------------------------------------------
// Stale-artifact purge (§8.1 marker-driven stale-sweep + §12.4 legacy sweeps) —
// remove this product's own historical orphans only, never touching shared JSON
// config or a file the product did not create.
// ---------------------------------------------------------------------------

/**
 * Purge stale on-disk artifacts a PRIOR install of this product left behind that are
 * no longer part of its footprint — specifically the pre-skills-only `agents/` and
 * `commands/` trees. Garden and testing are skills-only now (this script never copies
 * agents/commands, §7.2), but older installs seeded `<configDir>/agents/<productId>*.md`
 * and `<configDir>/commands/<productId>/`, which must be cleaned on upgrade.
 *
 * Two ownership-scoped passes — a file this product did not create is never removed:
 *  1. Marker-driven (§8.1): every `agents/`|`commands/` dir/file the PRIOR marker entry
 *     recorded that the current run did not re-create (diffed against the freshly
 *     journaled `mp.files`) is deleted — precise removal of exactly what was listed.
 *  2. Naming-heuristic (§12.4): pre-marker installs have no file list, so match this
 *     product's own naming only — `agents/<productId>*.md`, the `commands/<productId>/`
 *     dir, and `commands/<productId>:*` variants. A shared prefix boundary check keeps a
 *     foreign file (e.g. wicked-business vs wicked-bus) from ever matching.
 *
 * Called after the skills copy + MCP/hooks wiring so pass 1 can diff against the
 * complete current footprint. `--dry-run` reports each removal as a planned
 * `migrate-removed` action and writes nothing. Purged paths are recorded in both the
 * report actions and the marker entry's `notes[]`.
 */
function purgeStaleArtifacts(
  product: Product,
  target: Target,
  options: Options,
  actions: Action[],
  mp: MarkerProduct,
  prev: MarkerProduct | undefined,
): void {
  const done = new Set<string>();

  const purge = (abs: string, markerPath: string, detail: string): void => {
    const key = normalizeSlash(markerPath);
    if (done.has(key)) return;
    if (!strictlyInside(target.dir, abs)) {
      done.add(key);
      actions.push({ kind: "migrate-removed", target: markerPath, result: "failed", detail: "refused: path is not strictly inside the config dir — nothing removed" });
      return;
    }
    if (isSharedDiscoveryDir(target.dir, abs)) return; // never delete a shared discovery dir itself
    let state: ChainResult;
    try {
      state = chainUnder(target.dir, abs);
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      done.add(key);
      actions.push({ kind: "migrate-removed", target: markerPath, result: "skipped", detail: `refused: ${err.reason}` });
      return;
    }
    if (!state.exists) return;
    done.add(key);
    // installer#118: these were never recorded with a fingerprint, so nothing proves one is still the installer's copy
    // (a person may have edited it, or written their own under the product's name). It leaves Claude's discovery dirs
    // either way, by one move to kept-skills, never by a delete.
    if (options.dryRun) {
      log(options, `  dry-run: move ${abs} to wicked-installer/kept-skills/`);
      actions.push({ kind: "migrate-removed", target: markerPath, result: "planned", detail: `${detail}; would move it to wicked-installer/kept-skills/ (not deleted: nothing proves it unchanged)` });
      return;
    }
    try {
      const leaving = state.kind === "dir" ? linksLeavingDir(abs) : 0;
      const kept = keepAside(target.dir, abs);
      actions.push(keptAction(markerPath, kept, leaving, `a prior-era ${detail} this installer no longer installs, recorded with no fingerprint (it may hold your edits)`));
      mp.notes.push(`moved stale ${detail} to kept-skills: ${markerPath}`);
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      actions.push({ kind: "migrate-removed", target: markerPath, result: "skipped", detail: `left in place: ${err.reason}` });
    }
  };

  const isLegacyArtifact = (rel: string): boolean => rel.startsWith("agents/") || rel.startsWith("commands/");

  // True when `name` is one of THIS product's own artifacts: the exact product id or the
  // id followed by a namespace separator. The boundary stops a foreign file that merely
  // shares a prefix (wicked-business vs wicked-bus) from ever matching.
  const ownedName = (name: string): boolean =>
    name === product.id || (name.startsWith(product.id) && /^[-:._]/.test(name.slice(product.id.length)));

  // 1. Marker-driven: prior agents/commands paths this run did not re-create.
  const current = new Set<string>();
  for (const f of mp.files) {
    if (f.kind === "dir" || f.kind === "file") current.add(normalizeSlash(f.path));
  }
  for (const f of prev?.files ?? []) {
    if (f.kind !== "dir" && f.kind !== "file") continue;
    const rel = normalizeSlash(f.path);
    if (!isLegacyArtifact(rel) || current.has(rel)) continue;
    purge(fromMarkerPath(target.dir, f.path), f.path, "agents/commands artifact (marker)");
  }

  // 2. Naming-heuristic (pre-marker migration): this product's own agents/ + commands/.
  const agentsDir = join(target.dir, "agents");
  if (realDirNoFollow(target.dir, "agents")) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.endsWith(".md") && ownedName(entry.name)) {
        const abs = join(agentsDir, entry.name);
        purge(abs, toMarkerPath(target.dir, abs), "agent (heuristic)");
      }
    }
  }
  const commandsDir = join(target.dir, "commands");
  if (realDirNoFollow(target.dir, "commands")) {
    for (const entry of readdirSync(commandsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (ownedName(entry.name)) {
        const abs = join(commandsDir, entry.name);
        purge(abs, toMarkerPath(target.dir, abs), "command (heuristic)");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Install marker read / init / flush
// ---------------------------------------------------------------------------

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Structural validation of a v2 marker, field by field, for everything install / status /
 * uninstall consume: every product record (`installedAt`, `lastResult`, optional `version` /
 * `source` / `assets`, `files`, `notes`) and every file record (`dir`/`file` → `path`;
 * `json-key` → `file`, `pointer`, `wroteHash`; `hooks-entry` → `file`, `event`,
 * `ownerMatch.commandContains`). Returns the first problem, or undefined when the marker is
 * sound — a malformed record makes the whole marker unusable (fail closed) rather than
 * something a consumer trips over after the run has started writing.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/; // C0, DEL and C1
const UNSAFE_ID_CHARS = /[\\/\s\u0000-\u001f\u007f-\u009f]/;

/** A product id as a marker key / v1 `id`: it becomes a path segment (`commands/<id>`, `<id>-*`), so exactly one safe segment. */
function isSafeMarkerId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value !== "." && value !== ".." && !value.startsWith(".") && !UNSAFE_ID_CHARS.test(value);
}

/**
 * A marker-recorded path that a removal may act on (`dir`/`file` → `path`): a non-empty RELATIVE
 * path with no empty, `.` or `..` segment, no leading separator or drive, no `~`, no control
 * characters, that resolves strictly INSIDE the config dir (checked on the normalized value,
 * never on a realpath). Anything else — `""`, `skills/..`, `/abs`, `a/../..` — would resolve to
 * the config dir itself or above it and reach a recursive removal, so it makes the marker unusable.
 */
function markerPathProblem(value: unknown, dir: string): string | undefined {
  if (typeof value !== "string") return "not a string";
  if (value === "") return "empty";
  if (CONTROL_CHARS.test(value)) return "contains control characters";
  // Segments are judged on the RAW value (each `/` or `\\` is a boundary — nothing is collapsed), so
  // `skills//x`, a leading separator, `.` and `..` are all refused before any normalisation.
  const segments = value.split(/[\\/]/);
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith("~")) return "not a relative path";
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return "has an empty, `.` or `..` segment";
  const rel = relative(dir, resolve(dir, ...segments));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "does not resolve strictly inside the config dir";
  return undefined;
}

/** A recorded config FILE (`json-key`/`hooks-entry` → `file`): inside the config dir, or exactly the target's MCP state file. */
function markerFileProblem(value: unknown, dir: string): string | undefined {
  if (typeof value === "string" && value === toMarkerPath(dir, mcpFileFor(dir))) return undefined;
  return markerPathProblem(value, dir);
}

/**
 * Structural validation of a v2 marker, field by field, for everything install / status /
 * uninstall consume: every product record (`installedAt`, `lastResult`, optional `version` /
 * `source` / `assets`, `files`, `notes`) and every file record (`dir`/`file` → `path`;
 * `json-key` → `file`, `pointer`, `wroteHash`; `hooks-entry` → `file`, `event`,
 * `ownerMatch.commandContains`), plus every value a removal could act on: product keys are safe
 * path segments, recorded paths resolve strictly inside `dir`, owner keys are substantive.
 * Returns the first problem, or undefined when the marker is sound — a malformed record makes
 * the whole marker unusable (fail closed) rather than something a consumer trips over after the
 * run has started writing or removing.
 */
function markerV2Problem(value: unknown, dir: string): string | undefined {
  if (!isPlainObject(value) || value.markerVersion !== 2) return "not a markerVersion 2 object";
  if (value.cli !== "claude") return "cli: missing or not \"claude\"";
  if (typeof value.configDir !== "string") return "configDir: missing or not a string";
  if (typeof value.updatedAt !== "string") return "updatedAt: missing or not a string";
  if (value.installerVersion !== undefined && typeof value.installerVersion !== "string") return "installerVersion: not a string";
  if (!isPlainObject(value.products)) return "products: not an object map";
  const str = (v: unknown): v is string => typeof v === "string";
  for (const [id, rec] of Object.entries(value.products)) {
    const at = `products.${JSON.stringify(id)}`;
    if (!isSafeMarkerId(id)) return `${at}: product id is not a safe path segment`;
    if (!isPlainObject(rec)) return `${at}: not an object`;
    if (rec.version !== undefined && !str(rec.version)) return `${at}.version: not a string`;
    if (!str(rec.installedAt)) return `${at}.installedAt: missing or not a string`;
    if (rec.source !== undefined && rec.source !== "local" && rec.source !== "npm-pack" && rec.source !== "git") return `${at}.source: unknown value`;
    if (rec.lastResult !== "installed" && rec.lastResult !== "partial" && rec.lastResult !== "failed") return `${at}.lastResult: unknown value`;
    if (rec.assets !== undefined && !(isPlainObject(rec.assets) && Object.values(rec.assets).every((n) => Number.isInteger(n) && (n as number) >= 0))) return `${at}.assets: not a map of non-negative integer counts`;
    if (!Array.isArray(rec.notes) || !rec.notes.every(str)) return `${at}.notes: missing or not an array of strings`;
    if (!Array.isArray(rec.files)) return `${at}.files: missing or not an array`;
    for (let i = 0; i < rec.files.length; i += 1) {
      const f: unknown = rec.files[i];
      const fat = `${at}.files[${i}]`;
      if (!isPlainObject(f)) return `${fat}: not an object`;
      switch (f.kind) {
        case "dir":
        case "file": {
          const problem = markerPathProblem(f.path, dir);
          if (problem) return `${fat}.path: ${problem}`;
          break;
        }
        case "json-key": {
          const problem = markerFileProblem(f.file, dir);
          if (problem) return `${fat}.file: ${problem}`;
          if (!str(f.pointer) || f.pointer === "" || !f.pointer.startsWith("/") || CONTROL_CHARS.test(f.pointer)) return `${fat}.pointer: not a non-empty JSON pointer`;
          if (!str(f.wroteHash) || f.wroteHash === "") return `${fat}.wroteHash: missing or empty`;
          break;
        }
        case "hooks-entry": {
          const problem = markerFileProblem(f.file, dir);
          if (problem) return `${fat}.file: ${problem}`;
          if (!str(f.event) || f.event === "" || CONTROL_CHARS.test(f.event)) return `${fat}.event: missing or empty`;
          if (!isPlainObject(f.ownerMatch) || !str(f.ownerMatch.commandContains)) return `${fat}.ownerMatch.commandContains: missing or not a string`;
          const owner = f.ownerMatch.commandContains;
          if (CONTROL_CHARS.test(owner)) return `${fat}.ownerMatch.commandContains: contains control characters`;
          if (owner.length < 8) return `${fat}.ownerMatch.commandContains: too short to identify an owner (min 8 chars)`;
          break;
        }
        default:
          return `${fat}.kind: unknown record kind ${JSON.stringify(f.kind)}`;
      }
    }
  }
  return undefined;
}

function isMarkerV2(value: unknown, dir: string): value is MarkerV2 {
  return markerV2Problem(value, dir) === undefined;
}

/** A v1 marker: an object whose optional `products` is an array of objects carrying a string `id`. */
function isLegacyMarker(value: unknown): value is LegacyMarker {
  if (!isPlainObject(value) || value.markerVersion !== undefined) return false;
  if (value.products === undefined) return true;
  // Each `id` becomes a path segment in the heuristic uninstall (`commands/<id>`, `<id>-*`): one safe segment or the marker is unusable.
  return Array.isArray(value.products) && value.products.every((p) => isPlainObject(p) && isSafeMarkerId(p.id));
}

function readMarkerRaw(dir: string): MarkerRaw {
  const p = markerPathFor(dir);
  // The whole chain below the config dir — `wicked-installer/` included — is walked no-follow:
  // a symlinked parent or leaf (dangling or not), a non-regular file, or an unstat-able
  // component makes the marker unusable, so install fails closed and nothing at that path is
  // ever followed, created or replaced. Only a genuinely absent path is "no marker".
  let state: ChainResult;
  try {
    state = lstatChainNoFollow(dir, join("wicked-installer", "claude-install.json"));
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    return { corrupt: true, reason: err.message };
  }
  if (!state.exists) return { corrupt: false };
  if (state.kind !== "file") return { corrupt: true, reason: `${p}: not a regular file` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    return { corrupt: true, reason: err instanceof Error ? err.message : String(err) };
  }
  if (isPlainObject(parsed) && parsed.markerVersion === 2) {
    const problem = markerV2Problem(parsed, dir);
    if (problem !== undefined) return { corrupt: true, reason: `malformed v2 marker: ${problem}` };
    return { v2: parsed as unknown as MarkerV2, corrupt: false };
  }
  // Any other valid JSON must be a v1 marker of the shape consumers index; anything else
  // (`{"products": {}}`, an array, a string, a `markerVersion: 2` without a products map …)
  // would crash a consumer instead of failing closed — so it is unusable, like invalid JSON.
  if (isLegacyMarker(parsed)) return { legacy: parsed, corrupt: false };
  return { corrupt: true, reason: "unrecognised marker shape (neither a v2 marker with a products map nor a v1 marker with a products array)" };
}

/**
 * An existing marker that does not parse is a stop, not a blank slate: overwriting it would
 * destroy the ownership/uninstall records it holds, and this script never renames or rewrites
 * a file it cannot read. The install fails closed and the bytes stay untouched.
 */
function corruptMarkerMessage(dir: string, reason?: string, verb: "install" | "uninstall" = "install"): string {
  const why = reason ? ` (${reason})` : "";
  if (verb === "uninstall") {
    return `${markerPathFor(dir)}: install marker is unusable${why} — refusing to uninstall: the manifest of what this installer wrote cannot be trusted, so nothing was removed anywhere. Fix or move the file, then re-run.`;
  }
  return `${markerPathFor(dir)}: install marker is unusable${why} — refusing to install: continuing would overwrite it and lose the ownership/uninstall records it holds. Fix or move the file, then re-run. Nothing was written.`;
}

function loadOrInitMarker(dir: string): MarkerV2 {
  const raw = readMarkerRaw(dir);
  if (raw.v2) return raw.v2;
  if (raw.corrupt) throw new Error(corruptMarkerMessage(dir, raw.reason)); // backstop — runInstall checks first
  // Fresh v2. A pre-existing v1/legacy marker is upgraded, not dropped (§10.2): every product
  // entry it lists is carried forward as a v2 entry with no file manifest — the bookkeeping that
  // something was installed survives, and nothing is deleted on the strength of the upgrade.
  const products: Record<string, MarkerProduct> = {};
  for (const p of raw.legacy?.products ?? []) {
    if (!p || typeof p.id !== "string") continue;
    const legacyNotes = Array.isArray(p.notes) ? p.notes.filter((n): n is string => typeof n === "string") : [];
    products[p.id] = {
      installedAt: raw.legacy?.installedAt ?? new Date().toISOString(),
      lastResult: p.success === false ? "failed" : "installed",
      // Only non-negative integer counts are carried forward: the upgraded record must itself pass
      // markerV2Problem on the next run, so a v1 `assets: { skills: "x" }` is dropped, not copied.
      assets: isPlainObject(p.assets)
        ? Object.fromEntries(Object.entries(p.assets).filter((kv): kv is [string, number] => Number.isInteger(kv[1]) && (kv[1] as number) >= 0))
        : undefined,
      files: [],
      notes: [...legacyNotes, "carried forward from a v1 marker: no file manifest (exact uninstall unavailable — re-run install to upgrade bookkeeping)"],
    };
  }
  return {
    markerVersion: 2,
    cli: "claude",
    configDir: dir,
    installerVersion: installerVersion(),
    updatedAt: new Date().toISOString(),
    products,
  };
}

function flushMarkerV2(dir: string, marker: MarkerV2, options: Options): void {
  atomicWriteJson(dir, markerPathFor(dir), marker, options);
}

// ---------------------------------------------------------------------------
// install verb
// ---------------------------------------------------------------------------

/**
 * A Claude Code PLUGIN (wicked-garden) is not installed by this script. Copying it into
 * skills/ or wiring its hooks would produce a copy Claude Code never loads; registering it
 * needs Claude Code's own plugin CLI, which the central picker drives through the shared
 * mechanism (src/claude-plugin.ts) AFTER this script has run — this script stays
 * self-contained (§15) and writes nothing for the product. Reported as a manual step so a
 * direct invocation still says what to do.
 */
function pluginManagedCentrally(product: Product): InstallReport {
  return {
    productId: product.id,
    displayName: product.displayName,
    success: true,
    skipped: true,
    message: `${product.displayName}: Claude Code plugin — registered by the central installer, not copied by this script`,
    assets: { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 },
    actions: [],
    notes: [
      `run \`npx wicked-installer install ${product.id}\` (or the interactive installer) to register it through \`claude plugin marketplace add\` + \`claude plugin install\`; this script writes no skills/, settings.json or .claude.json entries for plugins`,
    ],
  };
}

function installOneInstall(
  product: Product,
  options: Options,
  targets: Target[],
  markers: Map<string, MarkerV2>,
): InstallReport {
  if (product.type === "claude-plugin") return pluginManagedCentrally(product);

  const notes: string[] = [];
  const actions: Action[] = [];
  let assets: AssetCounts = { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 };
  let source: PackageSource | undefined;
  let version: string | undefined;
  const skipped = product.install.type === "manual" || product.install.type === "binary";

  try {
    log(options, `Installing ${product.displayName} for Claude...`);
    notes.push(...installProductBinaries(product, options, actions));

    source = stageProduct(product, options);
    if (source) {
      const staged = readStagedVersion(source.root);
      version = staged.version;
      if (staged.refused) {
        // Treated like every other refused source manifest: named, never read, the install goes on without a version.
        actions.push({ kind: "acquire", target: `${product.id}/package.json`, result: "skipped", detail: `refused: source manifest ${staged.refused} — not read, version unknown` });
        notes.push(`${product.id}: package.json in the source is behind a symlink — refused, version unknown`);
      }
    }

    let lastSkills = 0;
    let lastMcp = 0;
    let lastHooks = 0;

    for (const target of targets) {
      const marker = markers.get(target.dir);
      if (!marker) continue;
      const prev = marker.products[product.id];
      const mp: MarkerProduct = {
        version,
        installedAt: new Date().toISOString(),
        source: source ? source.source : undefined,
        lastResult: "partial",
        assets: { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 },
        files: [],
        notes: [],
      };
      // Journal: set the (partial) entry immediately so a crash keeps a footprint.
      marker.products[product.id] = mp;

      let skillCount = 0;
      let hookCount = 0;
      if (source) {
        skillCount = installSkills(product, source.root, target, options, actions, marker, mp, prev);
      }
      const mcpCount = wireMcp(product, target, options, actions, notes, mp, prev);
      if (source) {
        hookCount = wireHooks(product, source.root, target, options, actions, notes, mp);
        // Purge pre-skills-only agents/commands this product left in prior installs, now
        // that the current (skills-only) footprint is fully journaled in mp.files.
        purgeStaleArtifacts(product, target, options, actions, mp, prev);
      }

      mp.assets = { skills: skillCount, agents: 0, commands: 0, mcp: mcpCount, hooks: hookCount };
      mp.lastResult = "installed";
      lastSkills = skillCount;
      lastMcp = mcpCount;
      lastHooks = hookCount;
    }

    assets = { skills: lastSkills, agents: 0, commands: 0, mcp: lastMcp, hooks: lastHooks };

    if (source) {
      notes.push(`assets source: ${source.source}`);
    } else if (options.dryRun && wouldUseNpmPack(product, options)) {
      notes.push("asset counts unavailable (dry-run, npm-pack source)");
    } else {
      notes.push("no package assets found for Claude");
    }
    if (targets.length > 1) notes.push(`fanned out to ${targets.length} config dirs`);

    const assetSummary = `skills=${assets.skills}, mcp=${assets.mcp}, hooks=${assets.hooks}`;
    // What was delivered (EXP-01): an MCP server or hook written into settings is wired into
    // Claude Code (`registered`); skills alone are `copied`; a binary alone is `acquired`.
    // Whether each capability can then RUN is the central readiness check, not this script's.
    const delivery = options.dryRun ? "planned"
      : skipped ? "manual"
      : assets.mcp > 0 || assets.hooks > 0 ? "registered"
      : assets.skills > 0 ? "copied" : "acquired";
    return {
      productId: product.id,
      displayName: product.displayName,
      success: true,
      skipped,
      message: `${product.displayName}: ${skipped ? "manual step noted" : delivery} (${assetSummary})`,
      delivery,
      version,
      assets,
      actions,
      notes,
    };
  } catch (err) {
    return {
      productId: product.id,
      displayName: product.displayName,
      success: false,
      skipped: false,
      message: `${product.displayName}: failed: ${err instanceof Error ? err.message : String(err)}`,
      version,
      assets,
      actions,
      notes,
    };
  } finally {
    if (source?.cleanup && !options.dryRun) {
      rmSync(source.cleanup, { recursive: true, force: true });
    }
  }
}

function runInstall(options: Options, registry: Registry): number {
  const products = resolveProducts(registry, options.productIds, options.all);
  const resolution = resolveTargets(options);

  // Fail closed on an unparseable marker BEFORE anything is staged, copied, deleted or written
  // (also under --dry-run, §13.4): the diagnostic names the file and the cause; its bytes stay as they are.
  for (const target of resolution.targets) {
    const raw = readMarkerRaw(target.dir);
    if (raw.corrupt) throw new Error(corruptMarkerMessage(target.dir, raw.reason));
  }

  // Only Claude Code plugins selected (after dependency expansion): this script owns none of that
  // work (§12.1), so it must not create the config dir, initialise or upgrade the marker, or flush
  // it — a manual-step report per product and nothing written.
  if (products.every((p) => p.type === "claude-plugin")) {
    emitReport(options, "install", resolution, products.map(pluginManagedCentrally));
    return 0;
  }

  if (!resolution.cliPresent && resolution.targets[0].origin === "fallback") {
    log(options, `Claude command/home not detected; creating ${resolution.primary} because Claude was selected.`);
  }

  for (const target of resolution.targets) ensureConfigDir(target.dir, options);

  const markers = new Map<string, MarkerV2>();
  for (const target of resolution.targets) markers.set(target.dir, loadOrInitMarker(target.dir));

  const reports: InstallReport[] = [];
  for (const product of products) {
    reports.push(installOneInstall(product, options, resolution.targets, markers));
    // Incremental flush after each product: a crash loses at most the in-flight one.
    for (const target of resolution.targets) {
      const marker = markers.get(target.dir);
      if (!marker) continue;
      marker.updatedAt = new Date().toISOString();
      flushMarkerV2(target.dir, marker, options);
    }
  }

  emitReport(options, "install", resolution, reports);
  return reports.some((report) => !report.success) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// status verb (read-only)
// ---------------------------------------------------------------------------

function runStatus(options: Options, registry: Registry): number {
  const resolution = resolveTargets(options);
  if (!resolution.cliPresent) {
    if (!options.json) console.log("Claude not detected (no config dir or install marker present).");
    emitReport(options, "status", resolution, []);
    return 2;
  }

  const byId = new Map(registry.products.map((p) => [p.id, p]));
  const markerByTarget = new Map<string, MarkerRaw>();
  for (const target of resolution.targets) markerByTarget.set(target.dir, readMarkerRaw(target.dir));

  const idsPresent = new Set<string>();
  for (const target of resolution.targets) {
    const m = markerByTarget.get(target.dir);
    if (!m) continue;
    if (m.v2) Object.keys(m.v2.products).forEach((id) => idsPresent.add(id));
    else if (m.legacy?.products) m.legacy.products.forEach((p) => idsPresent.add(p.id));
  }

  let selected: string[];
  if (options.all) selected = [...idsPresent];
  else if (options.productIds.length) selected = options.productIds;
  else selected = [...idsPresent];
  // Claude Code plugins are not this script's (§12.1): their registration is reported by the
  // central installer's `status`, and a marker entry for one can only be a legacy copy an
  // earlier run left behind — so they are not reported here at all.
  selected = selected.filter((id) => byId.get(id)?.type !== "claude-plugin");

  // Marker corruption is a property of the config dir, not of any product selection: an
  // unparseable marker contributes no ids, so a plain `status` or `--all` would otherwise pass it
  // by. Report it (on stderr, so --json stdout stays pure) and fail the query regardless.
  let hadParseError = false;
  for (const target of resolution.targets) {
    const m = markerByTarget.get(target.dir);
    if (m?.corrupt) {
      hadParseError = true;
      console.error(`${markerPathFor(target.dir)}: install marker is unusable${m.reason ? ` (${m.reason})` : ""} — status cannot describe this config dir; fix or move the file`);
    }
  }
  const reports: InstallReport[] = [];

  for (const id of selected) {
    const notes: string[] = [];
    let anyPresent = false;

    for (const target of resolution.targets) {
      const m = markerByTarget.get(target.dir);
      if (!m) continue;
      if (m.corrupt) {
        notes.push(`${target.dir}: corrupt marker`);
        hadParseError = true;
        continue;
      }
      if (m.legacy && !m.v2) {
        const has = m.legacy.products?.some((p) => p.id === id);
        if (has) {
          anyPresent = true;
          notes.push(`${target.dir}: legacy-marker (exact uninstall unavailable — re-run install to upgrade bookkeeping)`);
        } else {
          notes.push(`${target.dir}: missing`);
        }
        continue;
      }
      const entry = m.v2?.products[id];
      if (!entry) {
        notes.push(`${target.dir}: missing`);
        continue;
      }
      anyPresent = true;

      // Recorded paths are judged no-follow: a link (or an escape) where a file/dir was recorded
      // counts as missing / externally modified — never followed to see what is behind it.
      const recordedPresent = (root: string, abs: string): boolean => {
        try {
          return chainUnder(root, abs).exists;
        } catch (err) {
          if (err instanceof UnsafePathError) return false;
          throw err;
        }
      };
      const missing = entry.files.filter(
        (f) => (f.kind === "dir" || f.kind === "file") && !recordedPresent(target.dir, fromMarkerPath(target.dir, f.path)),
      );
      let modifiedExternally = false;
      for (const f of entry.files) {
        if (f.kind !== "json-key") continue;
        const abs = fromMarkerPath(target.dir, f.file);
        if (!recordedPresent(rootFor(target, abs), abs)) {
          modifiedExternally = true;
          continue;
        }
        try {
          const cur = getByPointer(JSON.parse(readFileSync(abs, "utf8")), f.pointer);
          if (cur === undefined || hashValue(cur) !== f.wroteHash) modifiedExternally = true;
        } catch {
          modifiedExternally = true;
        }
      }

      // §12.2 state is integrity-derived and never requires an (usually
      // unresolvable) registryVersion: partial from marker lastResult, stale on
      // integrity drift (missing recorded paths OR a json-key that no longer
      // hashes to wroteHash), current otherwise. entry.version is informational.
      let state: string = "current";
      if (entry.lastResult === "partial") state = "partial";
      if (missing.length || modifiedExternally) state = "stale";
      notes.push(`${target.dir}: ${state} (version ${entry.version ?? "unknown"})`);
      if (modifiedExternally) notes.push(`${target.dir}: modified-externally (json-key drift)`);
    }

    const display = byId.get(id)?.displayName ?? id;
    reports.push({
      productId: id,
      displayName: display,
      success: true,
      skipped: false,
      message: `${display}: ${anyPresent ? "installed" : "not installed"}`,
      assets: { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 },
      actions: [],
      notes,
    });
  }

  emitReport(options, "status", resolution, reports);
  return hadParseError ? 1 : 0;
}

// ---------------------------------------------------------------------------
// uninstall verb (marker-driven exact removal)
// ---------------------------------------------------------------------------

/**
 * Removal guard, independent of the parser: an absolute path a removal is about to act on must
 * lie strictly INSIDE the config dir — never the dir itself, never above or beside it. Checked on
 * the resolved path (no realpath) at every removal call site, so a record a future parser lets
 * through still cannot reach a recursive removal of the config dir.
 */
function strictlyInside(configDir: string, abs: string): boolean {
  const rel = relative(configDir, abs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isSharedDiscoveryDir(configDir: string, abs: string): boolean {
  const shared = [
    join(configDir, "skills"),
    join(configDir, "agents"),
    join(configDir, "commands"),
    markerDirFor(configDir),
    join(markerDirFor(configDir), "products"),
  ];
  return shared.includes(abs);
}

/**
 * Remove `dir` when it is an empty real directory strictly inside `root`. A path outside the
 * root (or the root itself), a link anywhere in its chain, or an I/O failure is a named `failed`
 * action — never a silent no-op. A non-empty directory is simply left (no action: that is the
 * normal case, not a failure).
 */
export function tryRemoveEmptyDir(root: string, dir: string, actions: Action[]): void {
  const target = toMarkerPath(root, dir);
  if (!strictlyInside(root, dir)) {
    actions.push({ kind: "remove", target, result: "failed", detail: "refused: path is not strictly inside the config dir — not removed" });
    return;
  }
  let state: ChainResult;
  try {
    state = chainUnder(root, dir);
  } catch (err) {
    if (!(err instanceof UnsafePathError)) throw err;
    actions.push({ kind: "remove", target, result: "failed", detail: `refused: ${err.reason} — not removed` });
    return;
  }
  if (!state.exists || state.kind !== "dir") return;
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir); // non-recursive by construction: only an EMPTY directory
  } catch (err) {
    actions.push({ kind: "remove", target, result: "failed", detail: `could not remove the empty directory: ${err instanceof Error ? err.message : String(err)}` });
  }
}

function removeMarkerEntry(
  entry: MarkerProduct,
  target: Target,
  options: Options,
  actions: Action[],
  notes: string[] = [],
): number {
  let failures = 0;
  const refuseOutside = (kind: ActionKind, disp: string): void => {
    actions.push({ kind, target: disp, result: "failed", detail: "refused: recorded path is not strictly inside the config dir — nothing removed" });
    failures += 1;
  };
  // Every recorded path is walked no-follow first (chainUnder): a symlink anywhere in the chain,
  // an escape from the root, or a non-regular file is refused — never read, backed up, written or
  // removed. `refusal` returns the reason, or undefined when the path is safe and present.
  const refusal = (root: string, abs: string, want: "file" | "any"): { skip: string } | { absent: true } | undefined => {
    let state: ChainResult;
    try {
      state = chainUnder(root, abs);
    } catch (err) {
      if (err instanceof UnsafePathError) return { skip: `refused: ${err.reason}` };
      throw err;
    }
    if (!state.exists) return { absent: true };
    if (want === "file" && state.kind !== "file") return { skip: "refused: not a regular file" };
    return undefined;
  };

  // Config entries first (json-key, hooks-entry), then payload dirs/files.
  for (const f of entry.files) {
    if (f.kind === "json-key") {
      const abs = fromMarkerPath(target.dir, f.file);
      const disp = `${f.file}${f.pointer}`;
      if (abs !== target.mcpFile && !strictlyInside(target.dir, abs)) {
        refuseOutside("remove", disp);
        continue;
      }
      const verdict = refusal(rootFor(target, abs), abs, "file");
      if (verdict && "absent" in verdict) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: "file absent" });
        continue;
      }
      if (verdict) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: verdict.skip });
        continue;
      }
      let obj: unknown;
      try {
        obj = JSON.parse(readFileSync(abs, "utf8"));
      } catch {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: "corrupt config; manual-review" });
        continue;
      }
      const cur = getByPointer(obj, f.pointer);
      if (cur === undefined) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: "already gone" });
        continue;
      }
      if (hashValue(cur) !== f.wroteHash) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: `user changed this; remove ${f.pointer} manually` });
        continue;
      }
      if (f.prior !== undefined && f.prior !== null) {
        setByPointer(obj, f.pointer, f.prior);
        actions.push({ kind: "restore-prior", target: disp, result: options.dryRun ? "planned" : "ok" });
      } else {
        deleteByPointer(obj, f.pointer);
        actions.push({ kind: "remove", target: disp, result: options.dryRun ? "planned" : "ok" });
      }
      if (!options.dryRun) {
        try {
          backupThenWrite(target, abs, obj, options, actions, (a) => (a.kind === "remove" || a.kind === "restore-prior") && a.target === disp);
        } catch {
          failures += 1; // the `remove`/`restore-prior` action now reads `failed` with the refusal; nothing was written
          continue;
        }
      }
    } else if (f.kind === "hooks-entry") {
      const abs = fromMarkerPath(target.dir, f.file);
      const disp = `${f.file}#${f.event}`;
      if (abs !== target.mcpFile && !strictlyInside(target.dir, abs)) {
        refuseOutside("remove", disp);
        continue;
      }
      const verdict = refusal(rootFor(target, abs), abs, "file");
      if (verdict && "absent" in verdict) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: "file absent" });
        continue;
      }
      if (verdict) {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: verdict.skip });
        continue;
      }
      let settings: Record<string, unknown>;
      try {
        settings = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
      } catch {
        actions.push({ kind: "remove", target: disp, result: "skipped", detail: "corrupt settings.json; manual-review" });
        continue;
      }
      const hooksObj =
        settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
          ? (settings.hooks as Record<string, unknown>)
          : {};
      const arr = Array.isArray(hooksObj[f.event]) ? (hooksObj[f.event] as unknown[]) : [];
      const kept = arr.filter((g) => !containsOwner(g, f.ownerMatch.commandContains));
      if (kept.length) hooksObj[f.event] = kept;
      else delete hooksObj[f.event];
      settings.hooks = hooksObj;
      actions.push({ kind: "remove", target: disp, result: options.dryRun ? "planned" : "ok" });
      if (!options.dryRun) {
        try {
          backupThenWrite(target, abs, settings, options, actions, (a) => a.kind === "remove" && a.target === disp);
        } catch {
          failures += 1; // as above: action flipped to `failed`, nothing written
          continue;
        }
      }
    }
  }

  for (const f of entry.files) {
    if (f.kind !== "dir" && f.kind !== "file") continue;
    const abs = fromMarkerPath(target.dir, f.path);
    // Independent of the parser: never the config dir itself, never above or beside it.
    if (!strictlyInside(target.dir, abs)) {
      refuseOutside("remove", f.path);
      continue;
    }
    if (isSharedDiscoveryDir(target.dir, abs)) {
      actions.push({ kind: "remove", target: f.path, result: "skipped", detail: "shared discovery dir preserved" });
      continue;
    }
    const verdict = refusal(target.dir, abs, "any");
    if (verdict && "absent" in verdict) {
      actions.push({ kind: "remove", target: f.path, result: "skipped", detail: "absent" });
      continue;
    }
    if (verdict) {
      actions.push({ kind: "remove", target: f.path, result: "skipped", detail: verdict.skip });
      continue;
    }
    // installer#104: a recorded skill dir is removed only while it is still what this installer wrote; otherwise (a
    // person replaced or edited it, or the record predates fingerprints) it is moved to kept-skills, never deleted.
    const keep = f.kind === "dir" && normalizeSlash(f.path).startsWith("skills/") && !stillAsRecorded(target.dir, abs, f);
    if (options.dryRun) {
      log(options, `  dry-run: ${keep ? "move to wicked-installer/kept-skills/" : "remove"} ${abs}`);
      actions.push({ kind: "remove", target: f.path, result: "planned", ...(keep ? { detail: "would move to wicked-installer/kept-skills/ (changed since installed, or recorded without a fingerprint)" } : {}) });
    } else if (keep) {
      try {
        const kept = keepAside(target.dir, abs);
        console.error(`kept ${f.path} at ${kept}`); // at once: survives a later error that ends the run before a report
        actions.push({ kind: "remove", target: f.path, result: "ok", detail: `moved to ${kept}: changed since this installer wrote it (or recorded without a fingerprint), so it is kept, not deleted` });
        notes.push(`${f.path} kept at ${kept} (changed since installed, or recorded without a fingerprint)`);
      } catch (err) {
        const why = `not moved (${err instanceof Error ? err.message : String(err)}); the dir is left in place`;
        actions.push({ kind: "remove", target: f.path, result: "failed", detail: why });
        notes.push(`${f.path} ${why}`);
        failures += 1;
      }
    } else {
      rmSync(abs, { recursive: true, force: true });
      actions.push({ kind: "remove", target: f.path, result: "ok" });
    }
  }
  return failures;
}

// v1/legacy marker mode: remove only product-prefixed paths this convention would
// have created, signature/prefix-gated; never touch shared JSON config. Skill dirs are moved to
// kept-skills, never deleted (installer#99).
function heuristicUninstall(
  id: string,
  target: Target,
  options: Options,
  actions: Action[],
  notes: string[],
): number {
  let failures = 0;
  notes.push(`${target.dir}: v1 marker — heuristic removal (shared JSON config left for manual-review)`);
  const removePath = (abs: string): void => {
    if (!strictlyInside(target.dir, abs)) {
      actions.push({ kind: "remove", target: toMarkerPath(target.dir, abs), result: "failed", detail: "refused: path is not strictly inside the config dir — nothing removed" });
      failures += 1;
      return;
    }
    let state: ChainResult;
    try {
      state = chainUnder(target.dir, abs);
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      actions.push({ kind: "remove", target: toMarkerPath(target.dir, abs), result: "skipped", detail: `refused: ${err.reason}` });
      return;
    }
    if (!state.exists) return;
    if (options.dryRun) {
      log(options, `  dry-run: remove ${abs}`);
      actions.push({ kind: "remove", target: toMarkerPath(target.dir, abs), result: "planned" });
    } else {
      rmSync(abs, { recursive: true, force: true });
      actions.push({ kind: "remove", target: toMarkerPath(target.dir, abs), result: "ok" });
    }
  };

  const realDir = (rel: string): boolean => {
    try {
      const state = lstatChainNoFollow(target.dir, rel);
      return state.exists && state.kind === "dir";
    } catch (err) {
      if (err instanceof UnsafePathError) {
        notes.push(`${target.dir}: ${err.message} — skipped`);
        return false;
      }
      throw err;
    }
  };
  // installer#99: a v1 marker records no skill paths, so the installer cannot tell its own copy from a person's dir of
  // the same name or signature. A matching skill dir is MOVED to <config>/wicked-installer/kept-skills/ (as installs
  // do since #92), never deleted; the action says where it went.
  const keepPath = (abs: string): void => {
    const rel = toMarkerPath(target.dir, abs);
    if (!strictlyInside(target.dir, abs)) {
      actions.push({ kind: "remove", target: rel, result: "failed", detail: "refused: path is not strictly inside the config dir — nothing moved" });
      failures += 1;
      return;
    }
    let state: ChainResult;
    try {
      state = chainUnder(target.dir, abs);
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      actions.push({ kind: "remove", target: rel, result: "skipped", detail: `refused: ${err.reason}` });
      return;
    }
    if (!state.exists) return;
    if (options.dryRun) {
      log(options, `  dry-run: move ${abs} to wicked-installer/kept-skills/`);
      actions.push({ kind: "remove", target: rel, result: "planned", detail: "would move to wicked-installer/kept-skills/ (a v1 marker cannot tell the installer's copy from yours)" });
      return;
    }
    try {
      const kept = keepAside(target.dir, abs);
      actions.push({ kind: "remove", target: rel, result: "ok", detail: `moved to ${kept}: a v1 marker cannot tell the installer's copy from yours, so it is kept, not deleted` });
      // On stderr at once, so the recovery path survives any later error that ends the run before a report (human and
      // --json alike: stdout stays pure). The note carries it into the report's human output.
      console.error(`kept ${rel} at ${kept}`);
      notes.push(`${rel} kept at ${kept} (a v1 marker cannot tell the installer's copy from yours)`);
    } catch (err) {
      // A refused or failed move leaves the dir where it is and keeps the marker record, so the uninstall can be re-run.
      const why = `not moved (${err instanceof Error ? err.message : String(err)}); the dir is left in place`;
      actions.push({ kind: "remove", target: rel, result: "failed", detail: why });
      notes.push(`${rel} ${why}`); // the human output prints notes, not actions
      failures += 1;
    }
  };
  const skillsDir = join(target.dir, "skills");
  if (realDir("skills")) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const abs = join(skillsDir, entry.name);
      if (entry.name.startsWith(`${id}-`) || skillSignatureMatches(abs, id, target.dir)) keepPath(abs);
    }
  }
  removePath(join(target.dir, "commands", id));
  const agentsDir = join(target.dir, "agents");
  if (realDir("agents")) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.startsWith(`${id}-`)) removePath(join(agentsDir, entry.name));
    }
  }
  return failures;
}

/**
 * `uninstall <claude-plugin product>`: nothing is removed. The plugin's registration is Claude
 * Code's (named here as the command to run), and any legacy copy this script's marker records is
 * left in place — its removal is tracked in LEGACY_CLEANUP_ISSUE. Read-only over the markers.
 */
function pluginUninstallNotice(product: Product, resolution: Resolution, markers: Map<string, MarkerRaw>): InstallReport {
  const pluginId = product.install.pluginId ?? `${product.id}@${product.id}`;
  const notes = [
    `the plugin registration is Claude Code's — remove it with: claude plugin uninstall ${pluginId} (with CLAUDE_CONFIG_DIR set to the config dir); check with: npx wicked-installer status`,
  ];
  for (const target of resolution.targets) {
    const m = markers.get(target.dir);
    const recorded = m?.v2
      ? m.v2.products[product.id] !== undefined
      : (m?.legacy?.products?.some((p) => p.id === product.id) ?? false);
    if (recorded) {
      notes.push(`${target.dir}: a legacy copy recorded in ${markerPathFor(target.dir)} is left in place — remove it with 'wicked-installer cleanup-legacy' (see ${LEGACY_CLEANUP_ISSUE})`);
    }
  }
  return {
    productId: product.id,
    displayName: product.displayName,
    success: true,
    skipped: true,
    message: `${product.displayName}: Claude Code plugin — nothing removed by this script`,
    assets: { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 },
    actions: [],
    notes,
  };
}

function runUninstall(options: Options, registry: Registry): number {
  const resolution = resolveTargets(options);
  if (!resolution.cliPresent) {
    if (!options.json) console.log("Claude not detected (no config dir or install marker present).");
    emitReport(options, "uninstall", resolution, []);
    return 2;
  }

  const byId = new Map(registry.products.map((p) => [p.id, p]));
  const markers = new Map<string, MarkerRaw>();
  for (const target of resolution.targets) markers.set(target.dir, readMarkerRaw(target.dir));

  // Fail closed BEFORE any removal or purge anywhere: an unusable marker in ANY selected target
  // means the manifest of what this installer wrote cannot be trusted — the other targets are
  // not touched either (also under --dry-run).
  for (const target of resolution.targets) {
    const m = markers.get(target.dir);
    if (m?.corrupt) throw new Error(corruptMarkerMessage(target.dir, m.reason, "uninstall"));
  }

  const idsPresent = new Set<string>();
  for (const target of resolution.targets) {
    const m = markers.get(target.dir);
    if (!m) continue;
    if (m.v2) Object.keys(m.v2.products).forEach((id) => idsPresent.add(id));
    else if (m.legacy?.products) m.legacy.products.forEach((p) => idsPresent.add(p.id));
  }

  let selected: string[];
  if (options.all) selected = [...idsPresent];
  else if (options.productIds.length) selected = options.productIds;
  else throw new Error("no products selected; pass product ids or --all");

  const reports: InstallReport[] = [];
  const dirty = new Set<string>(); // targets whose marker actually lost an entry — the only ones flushed or deleted
  let anyFailed = false;
  for (const id of selected) {
    // A Claude Code plugin is never this script's to remove: nothing pre-existing — not a legacy
    // skills/hooks copy, not a marker entry, not a config key — is deleted (LEGACY_CLEANUP_ISSUE
    // tracks that cleanup). Only the external command that removes the registration is named.
    // Short-circuited BEFORE any deletion or marker mutation below.
    const pluginProduct = byId.get(id);
    if (pluginProduct?.type === "claude-plugin") {
      reports.push(pluginUninstallNotice(pluginProduct, resolution, markers));
      continue;
    }

    const notes: string[] = [];
    const actions: Action[] = [];
    let heuristic = false;
    let anyRemoved = false;
    let failures = 0;
    let purgeFailed = false;

    for (const target of resolution.targets) {
      const m = markers.get(target.dir);
      if (!m) continue;
      if (m.legacy && !m.v2) {
        heuristic = true;
        const refused = heuristicUninstall(id, target, options, actions, notes);
        if (refused > 0) {
          // Something this run had to refuse: the record stays so the uninstall can be re-run.
          failures += refused;
          notes.push(`${target.dir}: ${refused} removal(s) refused — the marker record for ${id} is kept`);
          continue;
        }
        if (m.legacy.products) m.legacy.products = m.legacy.products.filter((p) => p.id !== id);
        anyRemoved = true;
        dirty.add(target.dir);
        continue;
      }
      const entry = m.v2?.products[id];
      if (!entry) {
        notes.push(`${target.dir}: not installed`);
        continue;
      }
      if (id.startsWith("mcp-server:") && !witnessedMcpWrite(entry) && claudeEntryPresent(target, id.slice("mcp-server:".length))) {
        failures += 1;
        notes.push(`${id}: ${legacyUnprovenNote(target, id.slice("mcp-server:".length))}, then run the uninstall again`);
        continue;
      }
      const firstAction = actions.length;
      const refused = removeMarkerEntry(entry, target, options, actions, notes);
      // A registered MCP server entry that cannot be handled (changed since this installer wrote it, unreadable, or
      // refused) is never dropped: its record, which may hold the value a --force write replaced, is kept, the entry is
      // left as it is, and this product is reported incomplete. Other products are still uninstalled.
      const blocked = id.startsWith("mcp-server:")
        ? actions.slice(firstAction).filter((x) => x.kind === "remove" && x.result === "skipped" && !/^(already gone|file absent)/.test(x.detail ?? ""))
        : [];
      if (refused === 0 && blocked.length > 0) {
        const key = id.slice("mcp-server:".length);
        failures += 1;
        notes.push(`${id}: mcpServers.${key} in ${target.mcpFile} was changed since wicked-installer wrote it, or cannot be read, so the entry and its record were kept (the record still holds any value a --force write replaced). ` +
          `To finish: put back the value wicked-installer wrote, or delete mcpServers.${key} by hand, then run the uninstall again for this Claude home (--claude-home ${JSON.stringify(target.dir)}): it restores your earlier value, or clears the record`);
        continue;
      }
      if (refused > 0) {
        // A refused backup or a refused path: the entry is KEPT (the manifest still describes
        // what is on disk), the product is reported failed and the run exits non-zero.
        failures += refused;
        notes.push(`${target.dir}: ${refused} removal(s) refused — the marker record for ${id} is kept`);
        continue;
      }
      if (m.v2) delete m.v2.products[id];
      anyRemoved = true;
      dirty.add(target.dir);
    }
    if (options.purgeBinaries) {
      const product = byId.get(id);
      // A purge that fails (or keeps a changed binary) is a failure of this uninstall, not a note.
      if (product && !purgeProductBinary(product, options, actions, notes)) purgeFailed = true;
    }
    if (failures > 0 || purgeFailed) anyFailed = true;

    const display = byId.get(id)?.displayName ?? id;
    const report: InstallReport = {
      productId: id,
      displayName: display,
      success: failures === 0 && !purgeFailed,
      skipped: false,
      message: failures > 0
        ? `${display}: failed: ${failures} removal(s) refused — see actions; nothing refused was removed, the marker record is kept`
        : purgeFailed
        ? `${display}: ${options.dryRun ? "would remove" : "removed"} what this script installed, but the binary purge is incomplete — see notes; re-run \`uninstall ${id} --purge-binaries\` once fixed`
        : `${display}: ${anyRemoved ? (options.dryRun ? "would remove" : "removed") : "not installed"}`,
      assets: { skills: 0, agents: 0, commands: 0, mcp: 0, hooks: 0 },
      actions,
      notes,
    };
    if (heuristic) report.heuristic = true;
    reports.push(report);
  }

  // Write back / delete markers — per target, and only for a target whose marker actually lost
  // an entry in this run. Every other marker (a target where nothing was removed, a run that
  // only emitted plugin notices) stays byte-identical. Housekeeping refusals are named actions.
  const housekeeping: Action[] = [];
  for (const target of resolution.targets) {
    if (!dirty.has(target.dir)) continue;
    const m = markers.get(target.dir);
    if (!m) continue;
    if (m.v2) {
      if (Object.keys(m.v2.products).length === 0) {
        if (options.dryRun) {
          log(options, `  dry-run: remove ${markerPathFor(target.dir)}`);
        } else {
          const marker = lstatChainNoFollow(target.dir, join("wicked-installer", "claude-install.json"));
          if (marker.exists && marker.kind === "file") rmSync(marker.abs, { force: true });
          tryRemoveEmptyDir(target.dir, markerDirFor(target.dir), housekeeping);
        }
      } else {
        m.v2.updatedAt = new Date().toISOString();
        flushMarkerV2(target.dir, m.v2, options);
      }
    } else if (m.legacy) {
      const remaining = m.legacy.products?.length ?? 0;
      if (remaining === 0) {
        if (options.dryRun) log(options, `  dry-run: remove ${markerPathFor(target.dir)}`);
        else {
          const marker = lstatChainNoFollow(target.dir, join("wicked-installer", "claude-install.json"));
          if (marker.exists && marker.kind === "file") rmSync(marker.abs, { force: true });
          tryRemoveEmptyDir(target.dir, markerDirFor(target.dir), housekeeping);
        }
      } else if (!options.dryRun) {
        atomicWriteJson(target.dir, markerPathFor(target.dir), m.legacy, options);
      }
    }
  }
  if (housekeeping.length > 0 && reports.length > 0) {
    const last = reports[reports.length - 1];
    last.actions.push(...housekeeping);
    if (housekeeping.some((a) => a.result === "failed")) {
      last.success = false;
      last.notes.push("marker directory housekeeping refused — see actions");
      anyFailed = true;
    }
  }

  emitReport(options, "uninstall", resolution, reports);
  return anyFailed ? 1 : 0;
}

/** Returns false when the purge failed or had to keep a binary it could not prove it installed. */
function purgeProductBinary(product: Product, options: Options, actions: Action[], notes: string[]): boolean {
  try {
    if (product.install.type === "npm-global" && product.install.package) {
      run("npm", ["rm", "-g", product.install.package], options);
      actions.push({ kind: "remove", target: product.install.package, result: options.dryRun ? "planned" : "ok", detail: "npm rm -g" });
    } else if (product.install.type === "cargo") {
      // A release install (~/.local/bin): only files still byte-identical to what was installed.
      let ok = true;
      let removedAny = false;
      if (product.install.release) {
        const purged = purgeReleaseBinaries(product.install.release, { dryRun: options.dryRun === true });
        notes.push(...purged.notes);
        for (const p of purged.kept) actions.push({ kind: "remove", target: p, result: "skipped", detail: "changed since install — kept" });
        if (purged.kept.length > 0) ok = false;
        if (purged.notes.some((n) => /^(removed|would remove) /.test(n))) removedAny = true;
      }
      // A cargo build (~/.cargo/bin): only when cargo is here to remove it.
      const single = product.install.crate ?? product.install.package;
      const crates = Array.isArray(product.install.crates) && product.install.crates.length > 0
        ? product.install.crates
        : single ? [single] : [];
      const cargoBin = process.env.CARGO_HOME ? join(process.env.CARGO_HOME, "bin") : join(homedir(), ".cargo", "bin");
      const cargoCopies = crates.filter((c) => existsSync(join(cargoBin, process.platform === "win32" ? `${c}.exe` : c)));
      if (cargoCopies.length > 0 && !commandExists("cargo")) {
        notes.push(`binary purge incomplete: ${cargoCopies.join(", ")} in ${cargoBin} were built by cargo, which is not installed — remove them by hand`);
        return false;
      }
      for (const crate of cargoCopies) {
        run("cargo", ["uninstall", crate], options);
        actions.push({ kind: "remove", target: crate, result: options.dryRun ? "planned" : "ok", detail: "cargo uninstall" });
        removedAny = true;
      }
      if (!removedAny) notes.push(`--purge-binaries found no ${product.id} binary to remove (looked for the release install in ~/.local/bin and for cargo builds in ${cargoBin})`);
      else notes.push("--purge-binaries removed the machine-scoped binary; other CLIs referencing it will lose it too");
      return ok;
    }
    notes.push("--purge-binaries removed the machine-scoped binary; other CLIs referencing it will lose it too");
    return true;
  } catch (err) {
    notes.push(`binary purge failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Report emission
// ---------------------------------------------------------------------------

function emitReport(options: Options, verb: Verb, resolution: Resolution, reports: InstallReport[]): void {
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          claudeHome: resolution.primary,
          contract: "1.1",
          verb,
          dryRun: options.dryRun,
          configDirs: resolution.targets.map((t) => t.dir),
          reports,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log("");
  for (const report of reports) {
    const status = report.success ? (report.skipped ? "manual" : "ok") : "failed";
    console.log(`[${status}] ${report.message}`);
    for (const note of report.notes) console.log(`  ${note}`);
    for (const line of actionLines(report.actions, report.notes)) console.log(`  ${line}`);
  }
}

/**
 * installer#105: the human output prints what a person must act on or recover, not only the summary: every failed,
 * skipped or moved-aside action with a detail (a kept-skills path, a refusal and its reason, "remove it manually").
 * A note that already says `<target> <detail>` is not repeated.
 */
function actionLines(actions: Action[] | undefined, notes: string[] = []): string[] {
  return (actions ?? [])
    .filter((a) => a.detail && (a.result === "failed" || a.result === "skipped" || a.kind === "collision-moved"))
    .filter((a) => !notes.includes(`${a.target} ${a.detail}`)) // a note already saying exactly this (installer#99's)
    .map((a) => `${a.target}: ${a.detail}`);
}

// ---------------------------------------------------------------------------
// mcp verb (§12.5) — one ad-hoc MCP server, by key, through mechanism 1's invariants (§8.3)
// ---------------------------------------------------------------------------
//
// `install-claude mcp upsert <key> --command <bin> [--arg <a>]... [--claude-home <dir>]...`
// `install-claude mcp remove <key> [--claude-home <dir>]...`
// The entry is a synthetic one-server block `{[key]: {command, args}}` wired by wireMcp (backup,
// atomic write, converge by name, foreign → collision-skipped unless --force) and recorded as a
// `json-key` under the synthetic product id `mcp-server:<key>`, so `status` and
// `uninstall --all` see it. No env is ever written: the CLI host launches the server with the
// operator's shell environment.

const MCP_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
type McpSub = "upsert" | "remove";
type McpResult = "written" | "converged" | "updated" | "removed" | "skipped" | "unsupported" | "manual" | "failed" | "planned";
interface McpEntry { cli: string; result: McpResult; target: string; detail: string }
interface McpArgs { sub: McpSub; key: string; command?: string; args: string[]; homes: string[]; dryRun: boolean; json: boolean; force: boolean }

class McpUsageError extends Error {}

function parseMcpArgs(argv: string[], homeFlags: string[]): McpArgs {
  const [sub, key, ...rest] = argv;
  if (sub !== "upsert" && sub !== "remove") throw new McpUsageError(`mcp: expected 'upsert' or 'remove', got ${JSON.stringify(sub ?? "")}`);
  if (!key || !MCP_KEY_RE.test(key)) throw new McpUsageError(`mcp ${sub}: key ${JSON.stringify(key ?? "")} must match ^[a-z][a-z0-9-]{0,63}$`);
  const out: McpArgs = { sub, key, args: [], homes: [], dryRun: false, json: false, force: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const valued = name === "--command" || name === "--arg" || homeFlags.includes(name);
    if (valued) {
      let value: string | undefined;
      if (arg !== name) value = arg.slice(name.length + 1);
      else if (i + 1 < rest.length) { i += 1; value = rest[i]; }
      if (value === undefined) throw new McpUsageError(`${name} requires a value`);
      if (name === "--command") out.command = value;
      else if (name === "--arg") out.args.push(value);
      else out.homes.push(resolve(expandHome(value)));
    } else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--force") out.force = true;
    else throw new McpUsageError(`unknown option: ${arg}`);
  }
  if (sub === "upsert") {
    if (!out.command) throw new McpUsageError("mcp upsert: --command <bin> is required");
    const cmd = expandHome(out.command);
    if (CONTROL_CHARS.test(cmd)) throw new McpUsageError("--command: contains control characters");
    if ((cmd.includes("/") || cmd.includes("\\")) && !isAbsolute(cmd)) throw new McpUsageError(`--command: ${JSON.stringify(out.command)} must be a bare command name or an absolute path`);
    out.command = cmd;
  }
  return out;
}

function emitMcp(a: McpArgs, entries: McpEntry[]): void {
  if (a.json) {
    console.log(JSON.stringify({ verb: a.sub, key: a.key, command: a.command ?? null, args: a.args, dryRun: a.dryRun, clis: entries }, null, 2));
    return;
  }
  for (const e of entries) console.log(`[${e.result}] ${e.cli}: ${e.target}${e.detail ? ` — ${e.detail}` : ""}`);
}

const mcpProductId = (key: string): string => `mcp-server:${key}`;

/** The fix-or-remove refusal for an unparseable state file (§8.3 invariant 2): nothing is written. */
function corruptStateFile(file: string): string | undefined {
  let state: ChainResult;
  try {
    state = chainUnder(dirname(file), file);
  } catch (err) {
    return err instanceof Error ? `refused: ${err.message}` : String(err);
  }
  if (!state.exists) return undefined;
  if (state.kind !== "file") return `refused: ${file} is not a regular file`;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isPlainObject(parsed)) return `unexpected JSON shape in ${file}; fix or remove ${file} and re-run`;
  } catch {
    return `corrupt JSON; fix or remove ${file} and re-run`;
  }
  return undefined;
}

// Older verb markers made no distinction between adopting an identical value and actually writing.
const VERB_WRITE_RECEIPT = "MCP configuration written, not adopted";
function witnessedMcpWrite(entry: MarkerProduct): boolean {
  return entry.notes?.includes(VERB_WRITE_RECEIPT) === true ||
    entry.files.some(f => f.kind === "json-key" && f.prior != null);
}

// An older record that cannot show this installer wrote the entry (no write receipt and no --force prior) is never acted
// on automatically: the entry and the record are kept and the person is told how to finish. Once the entry has been
// removed by hand, the next remove or uninstall retires the record, since nothing of the person's is left to lose.
function claudeEntryPresent(target: Target, key: string): boolean {
  try {
    return getByPointer(JSON.parse(readFileSync(target.mcpFile, "utf8")), `/mcpServers/${encodePointerToken(key)}`) !== undefined;
  } catch (err) {
    // A missing state file holds no entry; an unreadable one is treated as holding it, so nothing is retired.
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function legacyUnprovenNote(target: Target, key: string): string {
  return `an older wicked-installer recorded mcpServers.${key} without proof that it wrote it, so the entry and its record were kept. ` +
    `If you no longer want it, delete mcpServers.${key} from ${target.mcpFile} by hand, then run \`wicked-installer mcp remove ${key} --cli claude --claude-home ${JSON.stringify(target.dir)}\` to clear the record`;
}

function claudeMcpUpsert(a: McpArgs, target: Target, options: Options): McpEntry {
  const entry = (result: McpResult, detail: string): McpEntry => ({ cli: "claude", result, target: target.mcpFile, detail });
  const raw = readMarkerRaw(target.dir);
  if (raw.corrupt) return entry("failed", corruptMarkerMessage(target.dir, raw.reason));
  const id = mcpProductId(a.key);
  const product: Product = {
    id,
    displayName: `MCP server ${a.key}`,
    description: "ad-hoc MCP server written by `wicked-installer mcp upsert`",
    type: "mcp-binary",
    standalone: true,
    opinionated: false,
    status: "active",
    requires: [],
    install: { type: "manual" },
    mcp: { [a.key]: { command: a.command as string, args: a.args } },
  };
  if (!options.dryRun) mkdirSync(target.dir, { recursive: true }); // selecting claude is consent to create its home (§3.3)
  const marker = loadOrInitMarker(target.dir);
  const prev = marker.products[id];
  const mp: MarkerProduct = {
    installedAt: prev?.installedAt ?? new Date().toISOString(),
    lastResult: "installed",
    assets: { mcp: 1 },
    files: [],
    notes: [`written by \`wicked-installer mcp upsert ${a.key}\`; no env is recorded or written`],
  };
  const actions: Action[] = [];
  const notes: string[] = [];
  try {
    wireMcp(product, target, options, actions, notes, mp, prev && witnessedMcpWrite(prev) ? prev : undefined, false);
  } catch (err) {
    return entry("failed", err instanceof Error ? err.message : String(err));
  }
  const act = actions[actions.length - 1];
  if (!act) return entry("failed", "no action recorded");
  const extra = notes.length ? `; ${notes.join("; ")}` : "";
  if (act.result === "failed") return entry("failed", `${act.detail ?? "failed"}${extra}`);
  let result: McpResult;
  let detail: string;
  switch (act.detail) {
    case "added": result = "written"; detail = "added mcpServers entry"; break;
    case "already current": result = "converged"; detail = "already current"; break;
    case "updated": result = "updated"; detail = "updated the entry this installer wrote"; break;
    case "overwrote foreign (--force)": result = "updated"; detail = "overwrote a foreign entry (--force); its prior value is kept in the marker and restored on remove"; break;
    default: return entry("skipped", `collision-skipped: mcpServers.${a.key} holds a foreign value; use --force to overwrite${extra}`);
  }
  // No CLI config change belongs on the consent card. Retain any prior marker unchanged too.
  if (result === "converged") return entry(result, `${detail}${extra}`);
  if (options.dryRun) return entry("planned", `would be ${result}: ${detail}${extra}`);
  mp.notes.push(VERB_WRITE_RECEIPT);
  marker.products[id] = mp;
  marker.updatedAt = new Date().toISOString();
  try {
    flushMarkerV2(target.dir, marker, options);
  } catch (err) {
    return entry("failed", `config written but the marker was not: ${err instanceof Error ? err.message : String(err)}`);
  }
  return entry(result, `${detail}${extra}`);
}

function claudeMcpRemove(a: McpArgs, target: Target, options: Options): McpEntry {
  const entry = (result: McpResult, detail: string): McpEntry => ({ cli: "claude", result, target: target.mcpFile, detail });
  const raw = readMarkerRaw(target.dir);
  if (raw.corrupt) return entry("failed", corruptMarkerMessage(target.dir, raw.reason, "uninstall"));
  const corrupt = corruptStateFile(target.mcpFile);
  if (corrupt) return entry("failed", corrupt);
  const id = mcpProductId(a.key);
  const rec = raw.v2?.products[id];
  if (!raw.v2 || !rec) {
    let present = false;
    try {
      present = getByPointer(JSON.parse(readFileSync(target.mcpFile, "utf8")), `/mcpServers/${encodePointerToken(a.key)}`) !== undefined;
    } catch {
      present = false; // absent file
    }
    return present
      ? entry("skipped", `mcpServers.${a.key} was not written by wicked-installer; not removed`)
      : entry("skipped", `absent: no mcpServers.${a.key}`);
  }
  const actions: Action[] = [];
  if (!witnessedMcpWrite(rec) && claudeEntryPresent(target, a.key)) {
    return entry("manual", legacyUnprovenNote(target, a.key));
  }
  const refused = removeMarkerEntry(rec, target, options, actions);
  const act = actions.find((x) => x.kind === "remove" || x.kind === "restore-prior");
  if (refused > 0 || act?.result === "failed") return entry("failed", act?.detail ?? "removal refused; the marker record is kept");
  let result: McpResult;
  let detail: string;
  let dropRecord = true;
  if (act && (act.result === "ok" || act.result === "planned")) {
    result = "removed";
    detail = act.kind === "restore-prior" ? "restored the prior value recorded under --force" : "removed the entry this installer wrote";
  } else if (act?.detail?.startsWith("user changed this")) {
    result = "skipped";
    detail = `skipped-modified: mcpServers.${a.key} changed since this installer wrote it; remove it manually (the marker record is kept)`;
    dropRecord = false;
  } else {
    result = "skipped";
    detail = `absent: ${act?.detail ?? "nothing recorded"}`;
  }
  if (options.dryRun) return result === "removed" ? entry("planned", `would be removed: ${detail}`) : entry(result, detail);
  if (dropRecord) {
    delete raw.v2.products[id];
    try {
      if (Object.keys(raw.v2.products).length === 0) {
        const m = lstatChainNoFollow(target.dir, join("wicked-installer", "claude-install.json"));
        if (m.exists && m.kind === "file") rmSync(m.abs, { force: true });
        tryRemoveEmptyDir(target.dir, markerDirFor(target.dir), []);
      } else {
        raw.v2.updatedAt = new Date().toISOString();
        flushMarkerV2(target.dir, raw.v2, options);
      }
    } catch (err) {
      return entry("failed", `entry removed but the marker was not updated: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return entry(result, detail);
}

function printMcpHelp(): void {
  console.log([
    "install-claude mcp — write one MCP server into Claude Code's state file(s)",
    "",
    "Usage:",
    "  install-claude mcp upsert <key> --command <bin> [--arg <a>]... [--claude-home <dir>]... [--force] [--dry-run] [--json]",
    "  install-claude mcp remove <key> [--claude-home <dir>]... [--dry-run] [--json]",
    "",
    "No --env: the entry carries no environment; Claude Code launches the server with your shell environment.",
  ].join("\n"));
}

function runMcp(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    printMcpHelp();
    return 0;
  }
  let a: McpArgs;
  try {
    a = parseMcpArgs(argv, ["--claude-home"]);
  } catch (err) {
    if (!(err instanceof McpUsageError)) throw err;
    console.error(`Error: ${err.message}`);
    return 2;
  }
  const options: Options = {
    verb: "install", productIds: [], all: false, homeFlags: a.homes, registryPath: "", sourceRoot: "",
    dryRun: a.dryRun, json: true, force: a.force, skipBinaries: true, purgeBinaries: false,
  };
  let resolution: Resolution;
  try {
    resolution = resolveTargets(options);
  } catch (err) {
    emitMcp(a, [{ cli: "claude", result: "failed", target: "", detail: err instanceof Error ? err.message : String(err) }]);
    return 1;
  }
  const entries: McpEntry[] = [];
  for (const target of resolution.targets) {
    try {
      entries.push(a.sub === "upsert" ? claudeMcpUpsert(a, target, options) : claudeMcpRemove(a, target, options));
    } catch (err) {
      entries.push({ cli: "claude", result: "failed", target: target.mcpFile, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  emitMcp(a, entries);
  return entries.some((e) => e.result === "failed") ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // `mcp` is its own grammar (§12.5), routed before the product-verb parser.
  if (process.argv[2] === "mcp") {
    const code = runMcp(process.argv.slice(3));
    if (code) process.exit(code);
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  const registry = loadRegistry(options.registryPath);
  // Every positional must be a product id (or, for uninstall, a recorded `mcp-server:<key>`) —
  // also with --all, which would otherwise ignore an unknown word and act on every product.
  // An unknown id is refused on every verb: on uninstall it would otherwise reach the legacy
  // heuristic removal by name. (Retired products stay in the registry, so they still resolve.)
  const unknownIds = options.productIds.filter((id) => !registry.products.some((p) => p.id === id) && !(options.verb === "uninstall" && id.startsWith("mcp-server:")));
  if (unknownIds.length > 0) {
    console.error(`install-claude.js: unknown product or unsupported command: ${unknownIds.join(", ")} — nothing was installed, removed or changed.`);
    process.exit(1);
  }

  let code = 0;
  if (options.verb === "install") code = runInstall(options, registry);
  else if (options.verb === "status") code = runStatus(options, registry);
  else code = runUninstall(options, registry);

  if (code) process.exit(code);
}

// Run only as the entry script. Importing the compiled module (the test suite does, to exercise
// exported guards directly) executes nothing.
function isEntryScript(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main().catch((err: unknown) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
