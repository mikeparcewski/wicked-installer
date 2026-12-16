#!/usr/bin/env node
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
// The one sanctioned shared module (INTERFACE.md §15): dependency-free lifecycle predicate.
import { isInstallable, retiredRefusal } from "./types.js";
import { acquireFromRelease, cargoMissingMessage } from "./release-binary.js";
import { KeptSkills, retireAsset, retireSkillDir } from "./kept-skills.js";

type ProductStatus = "stable" | "active" | "preview" | "design" | "retired";
type ProductType = "npm-cli" | "npm-lib" | "mcp-binary" | "claude-plugin" | "desktop-binary";
type InstallType = "npm-global" | "npm-run" | "binary" | "manual" | "github-binary" | "git-plugin" | "cargo";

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
  note?: string;
  successors?: string[];
}

interface Registry {
  version: string;
  products: Product[];
}

interface Options {
  productIds: string[];
  all: boolean;
  piHome: string;
  registryPath: string;
  sourceRoot: string;
  dryRun: boolean;
  json: boolean;
  force: boolean;
  skipBinaries: boolean;
}

interface AssetCounts {
  skills: number;
  hooks: number;
}

interface InstallReport {
  productId: string;
  displayName: string;
  success: boolean;
  skipped: boolean;
  message: string;
  delivery?: Delivery;
  pending?: string[];
  assets: AssetCounts;
  notes: string[];
  /** wicked-installer#100: a same-named skill dir moved to kept-skills (`collision-moved`), on every outcome. */
  actions?: unknown[];
}

interface PackageSource {
  root: string;
  cleanup?: string;
  source: "local" | "npm-pack" | "git";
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

// Quote ONE argument for cmd.exe when spawning an npm/npx .cmd shim with { shell: true }
// (INTERFACE.md §1.1 — required for new scripts). Implements the CommandLineToArgvW
// backslash/quote rule (MSVCRT); the surrounding double quotes then neutralize every cmd
// metacharacter that is literal inside quotes.
function winQuote(arg: string): string {
  if (arg === "") return '""';
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
  let out = '"';
  for (let i = 0; i < arg.length; ) {
    let slashes = 0;
    while (i < arg.length && arg[i] === "\\") { slashes += 1; i += 1; }
    if (i === arg.length) { out += "\\".repeat(slashes * 2); break; }
    else if (arg[i] === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; i += 1; }
    else { out += "\\".repeat(slashes) + arg[i]; i += 1; }
  }
  return `${out}"`;
}

function existingDirs(paths: string[]): string[] {
  return [...new Set(paths.filter((dir) => existsSync(dir)))];
}

function piAssetDirs(root: string, leaf: string): string[] {
  return existingDirs([join(root, leaf), join(root, ".claude", leaf)]);
}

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

function expandHome(path: string): string {
  // Function replacement so a `$&` in the home path cannot corrupt it (INTERFACE.md §1.1).
  return path.replace(/^~(?=$|[/\\])/, () => homedir());
}

// Pi resolves its global config root to $PI_CODING_AGENT_DIR (tilde-expanded) when set,
// else ~/.pi/agent — verified against the pi-coding-agent package's getAgentDir():
//   const envDir = process.env[ENV_AGENT_DIR];        // ENV_AGENT_DIR = "PI_CODING_AGENT_DIR"
//   if (envDir) return expandTildePath(envDir);
//   return join(homedir(), CONFIG_DIR_NAME, "agent"); // CONFIG_DIR_NAME = ".pi"
function defaultPiHome(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return expandHome(envDir);
  return join(homedir(), ".pi", "agent");
}

function parseArgs(argv: string[]): Options {
  const productIds: string[] = [];
  let all = false;
  let piHome = defaultPiHome();
  let registryPath = defaultRegistryPath();
  let sourceRoot = process.env.WICKED_SOURCE_ROOT
    ? expandHome(process.env.WICKED_SOURCE_ROOT)
    : findDefaultSourceRoot();
  let dryRun = false;
  let json = false;
  let force = false;
  let skipBinaries = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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
    } else if (arg === "--pi-home" && argv[i + 1]) {
      i += 1;
      piHome = expandHome(argv[i]);
    } else if (arg.startsWith("--pi-home=")) {
      piHome = expandHome(arg.slice("--pi-home=".length));
    } else if (arg === "--registry" && argv[i + 1]) {
      i += 1;
      registryPath = expandHome(argv[i]);
    } else if (arg.startsWith("--registry=")) {
      registryPath = expandHome(arg.slice("--registry=".length));
    } else if (arg === "--source-root" && argv[i + 1]) {
      i += 1;
      sourceRoot = expandHome(argv[i]);
    } else if (arg.startsWith("--source-root=")) {
      sourceRoot = expandHome(arg.slice("--source-root=".length));
    } else if (arg === "--products" && argv[i + 1]) {
      i += 1;
      productIds.push(...argv[i].split(",").map((id) => id.trim()).filter(Boolean));
    } else if (arg.startsWith("--products=")) {
      productIds.push(...arg.slice("--products=".length).split(",").map((id) => id.trim()).filter(Boolean));
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      productIds.push(arg);
    }
  }

  return {
    productIds,
    all,
    piHome: resolve(piHome),
    registryPath: resolve(registryPath),
    sourceRoot: resolve(sourceRoot),
    dryRun,
    json,
    force,
    skipBinaries,
  };
}

function printHelp(): void {
  console.log([
    "wicked-installer Pi install piece",
    "",
    "Usage:",
    "  install-pi.js uninstall <ids...> | --all [--dry-run] [--json] [--pi-home <dir>]",
    "  install-pi <product ids...>",
    "  install-pi --products wicked-bus,wicked-estate",
    "  install-pi --all",
    "",
    "Options:",
    "  --pi-home <dir>        Pi agent config root to write into (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
    "  --registry <file>      Registry JSON path",
    "  --source-root <dir>    Local wicked-* checkout root, used before npm pack",
    "  --skip-binaries        Copy Pi assets without npm/cargo binary installation",
    "  --dry-run              Print what would happen without writing",
    "  --json                 Emit machine-readable report",
    "  --force                Reserved for callers that want overwrite semantics",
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

function commandExists(cmd: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
}

function run(
  cmd: string,
  args: string[],
  options: Options,
  cwd?: string,
  capture = false,
  env?: NodeJS.ProcessEnv,
): string {
  const rendered = [cmd, ...args].join(" ");
  if (options.dryRun) {
    log(options, `  dry-run: ${rendered}${cwd ? `  (cwd: ${cwd})` : ""}`);
    return "";
  }
  // Windows npm/npx are .cmd shims: Node ≥ 20.12 refuses to auto-resolve a .cmd
  // without { shell: true }, and shell mode needs each arg pre-quoted (INTERFACE.md §1.1).
  // Real executables (git, cargo, node, tar) spawn unquoted, no shell.
  const useShell = process.platform === "win32" && (cmd === "npm" || cmd === "npx");
  const result = spawnSync(cmd, useShell ? args.map(winQuote) : args, {
    cwd,
    env,
    encoding: "utf8",
    shell: useShell,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.status !== 0) {
    const detail = capture ? `${result.stderr || result.stdout || ""}`.trim() : "";
    throw new Error(`${rendered} failed${detail ? `: ${detail}` : ""}`);
  }
  return capture ? result.stdout : "";
}

function ensurePiHome(options: Options): void {
  const dirs = [
    options.piHome,
    join(options.piHome, "skills"),
  ];
  if (options.dryRun) {
    for (const dir of dirs) log(options, `  dry-run: mkdir -p ${dir}`);
    return;
  }
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  accessSync(options.piHome, fsConstants.W_OK);
}

function installProductBinaries(product: Product, options: Options): string[] {
  const install = product.install;
  const notes: string[] = [];

  if (options.skipBinaries) {
    notes.push("binary/package installation skipped by --skip-binaries");
    return notes;
  }

  switch (install.type) {
    case "npm-global": {
      if (!install.package) throw new Error(`${product.id}: install.package required`);
      run("npm", ["install", "-g", install.package], options);
      break;
    }
    case "npm-run": {
      if (!install.package) throw new Error(`${product.id}: install.package required`);
      notes.push(`Pi assets installed directly; not running ${install.package} ${install.command ?? "install"} because package installers may target other CLIs`);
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
      break;
    }
    case "github-binary": {
      installGithubBinary(product, options);
      break;
    }
    case "manual":
    case "binary": {
      notes.push(install.instructions ?? `${product.displayName} requires manual installation`);
      break;
    }
    case "git-plugin": {
      notes.push("git plugin assets copied directly for Pi");
      break;
    }
    default: {
      const neverInstall: never = install.type;
      throw new Error(`unsupported install type: ${neverInstall}`);
    }
  }

  if (install.mcpInstructions) notes.push(install.mcpInstructions);
  return notes;
}

// Pi has NO MCP-server registration mechanism (INTERFACE.md §8.3: skip with an explicit
// note, never fabricate). Verified: `pi --help` exposes only install/remove/uninstall/
// update/list/config — there is no `pi mcp` subcommand; and ~/.pi/agent/settings.json
// carries no mcpServers map (the only "mcp" string in the pi-coding-agent package is a
// vendored syntax-highlighter grammar). So an mcp-binary product's server cannot be wired
// into Pi from here — its binary is still acquired (installProductBinaries), but the user
// must register it in an MCP-capable CLI.
function notePiMcpUnsupported(product: Product): string[] {
  const binaryName = product.install.crate ?? product.install.package ?? product.id;
  return [
    `Pi has no MCP-server registration mechanism (no 'pi mcp' subcommand, no mcpServers config); ` +
    `${product.id}'s MCP server (${binaryName}) is not wired into Pi — register it in an MCP-capable CLI instead.`,
  ];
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

  const binDir = join(homedir(), ".local", "bin");
  mkdirSync(binDir, { recursive: true });
  const dest = join(binDir, product.id);
  const tmp = mkdtempSync(join(tmpdir(), `wicked-pi-${product.id}-`));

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
    chmodSync(dest, 0o755);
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

function productPackageName(product: Product): string | undefined {
  return product.install.package ?? product.install.crate ?? product.id;
}

function localProductRoot(product: Product, options: Options): string | undefined {
  const candidates = [
    join(options.sourceRoot, product.id),
    join(options.sourceRoot, productPackageName(product) ?? product.id),
  ];
  for (const candidate of candidates) {
    if (
      existsSync(join(candidate, "package.json")) ||
      piAssetDirs(candidate, "skills").length > 0
    ) {
      return candidate;
    }
  }
  return undefined;
}

function stageProduct(product: Product, options: Options): PackageSource | undefined {
  const local = localProductRoot(product, options);
  if (local) return { root: local, source: "local" };

  if (product.install.type === "git-plugin" && product.install.repo) {
    const tmp = mkdtempSync(join(tmpdir(), `wicked-pi-${product.id}-`));
    const dest = join(tmp, "repo");
    run("git", ["clone", "--depth", "1", product.install.repo, dest], options);
    return { root: dest, cleanup: tmp, source: "git" };
  }

  const packageName = product.install.package;
  if (!packageName || options.dryRun) return undefined;

  const tmp = mkdtempSync(join(tmpdir(), `wicked-pi-${product.id}-`));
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

// Judge only the part of the path BELOW the tree being copied: a global npm install puts the
// whole source root under a node_modules directory, which must not veto the copy (#128).
function shouldCopy(src: string, root: string): boolean {
  if (basename(src) === ".DS_Store") return false;
  const parts = relative(root, src).split(/[\\/]/);
  return !parts.some((part) => COPY_SKIP_SEGMENTS.has(part));
}

function copyTree(src: string, dest: string, options: Options): void {
  if (options.dryRun) {
    log(options, `  dry-run: copy ${src} -> ${dest}`);
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (p) => shouldCopy(p, src),
  });
}

function readSkillName(skillDir: string): string | undefined {
  const skillFile = join(skillDir, "SKILL.md");
  if (!existsSync(skillFile)) return undefined;
  const body = readFileSync(skillFile, "utf8");
  return body.match(/^name:\s*["']?([^"'\n]+)["']?\s*$/m)?.[1]?.trim();
}

function piSkillName(productId: string, name: string, rel: string): string {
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

function rewriteCopiedSkillName(dest: string, originalName: string | undefined, nextName: string, options: Options): void {
  if (!originalName || originalName === nextName || options.dryRun) return;
  const skillFile = join(dest, "SKILL.md");
  if (!existsSync(skillFile)) return;
  const body = readFileSync(skillFile, "utf8");
  const updated = body.replace(
    /^name:\s*["']?([^"'\n]+)["']?\s*$/m,
    `name: ${nextName}`,
  );
  writeFileSync(skillFile, updated);
}

function findSkillRoots(skillsDir: string): string[] {
  if (!existsSync(skillsDir)) return [];
  const roots: string[] = [];

  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const direct = join(skillsDir, entry.name);
    if (existsSync(join(direct, "SKILL.md"))) {
      roots.push(direct);
      continue;
    }
    roots.push(...findSkillRootsRecursive(direct));
  }

  return roots;
}

function findSkillRootsRecursive(dir: string): string[] {
  const roots: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (!entry.isDirectory()) continue;
    if (existsSync(join(full, "SKILL.md"))) {
      roots.push(full);
    } else {
      roots.push(...findSkillRootsRecursive(full));
    }
  }
  return roots;
}

function collectSkillRoots(root: string): string[] {
  const roots = new Set<string>();
  for (const skillsDir of piAssetDirs(root, "skills")) {
    for (const skillRoot of findSkillRoots(skillsDir)) {
      roots.add(skillRoot);
    }
  }
  return [...roots];
}

function copySkills(product: Product, root: string, options: Options): number {
  const roots = collectSkillRoots(root);
  let count = 0;

  for (const skillRoot of roots) {
    const skillsDir = piAssetDirs(root, "skills").find((dir) => skillRoot.startsWith(dir)) ?? join(root, "skills");
    const rel = relative(skillsDir, skillRoot);
    const originalName = readSkillName(skillRoot);
    const nextName = piSkillName(product.id, originalName ?? "", rel);
    const dest = join(options.piHome, "skills", sanitizePathPart(nextName));
    keptSkills.keepUnlessOwn(product.id, options.piHome, dest, previousMarkerEntries(join(options.piHome, "wicked-installer", "pi-install.json")).find((e) => e.id === product.id), options.dryRun);
    copyTree(skillRoot, dest, options);
    rewriteCopiedSkillName(dest, originalName, nextName, options);
    keptSkills.wrote(product.id, dest, options.dryRun);
    recordCopiedSkill(product.id, sanitizePathPart(nextName));
    count += 1;
  }

  return count;
}

// Pi has NO JSON hook format — its only lifecycle-hook mechanism is a TypeScript
// EXTENSION (loaded via jiti, no compilation). A product opts in by shipping
// hooks/pi-extension.ts; the extension resolves its sibling scripts from
// "<extensionBasename>-hooks" next to itself at runtime.
function piExtensionSource(root: string): string | undefined {
  for (const dir of [join(root, "hooks"), join(root, ".claude", "hooks")]) {
    const file = join(dir, "pi-extension.ts");
    if (existsSync(file)) return file;
  }
  return undefined;
}

function installPiExtension(product: Product, root: string, options: Options): { installed: number; notes: string[] } {
  const notes: string[] = [];
  const extSrc = piExtensionSource(root);
  if (!extSrc) {
    notes.push("no Pi extension (hooks/pi-extension.ts) in package; skills-only install");
    return { installed: 0, notes };
  }

  const extensionsDir = join(options.piHome, "extensions");
  const extDest = join(extensionsDir, `${product.id}.ts`);
  const hooksDest = join(extensionsDir, `${product.id}-hooks`);
  const srcHooksDir = dirname(extSrc);

  if (options.dryRun) {
    log(options, `  dry-run: copy ${extSrc} -> ${extDest}`);
    log(options, `  dry-run: copy hook scripts from ${srcHooksDir} -> ${hooksDest} (excluding pi-extension.ts)`);
    notes.push(`would install Pi extension ${product.id}.ts + ${product.id}-hooks/`);
    return { installed: 1, notes };
  }

  // wicked-installer#115: an adapter file or hooks dir that is not provably this product's unchanged copy (its digest in
  // the marker's assetDigests) is moved to kept-skills first, never written over.
  const prior = previousMarkerEntries(join(options.piHome, "wicked-installer", "pi-install.json")).find((e) => e.id === product.id);
  keptSkills.keepAssetUnlessOwn(product.id, options.piHome, extDest, prior, false);
  keptSkills.keepAssetUnlessOwn(product.id, options.piHome, hooksDest, prior, false);
  mkdirSync(extensionsDir, { recursive: true });
  writeFileSync(extDest, readFileSync(extSrc, "utf8"));

  // The extension file itself lands at extensions/<id>.ts; every OTHER entry that sits
  // beside it in the source hooks dir is a runtime hook script the extension references
  // from <id>-hooks/.
  mkdirSync(hooksDest, { recursive: true });
  for (const entry of readdirSync(srcHooksDir, { withFileTypes: true })) {
    if (entry.name === "pi-extension.ts") continue;
    const from = join(srcHooksDir, entry.name);
    if (!shouldCopy(from, srcHooksDir)) continue;
    cpSync(from, join(hooksDest, entry.name), { recursive: true, force: true, filter: (p) => shouldCopy(p, srcHooksDir) });
  }
  keptSkills.wroteAsset(product.id, options.piHome, extDest, false);
  keptSkills.wroteAsset(product.id, options.piHome, hooksDest, false);
  notes.push(`installed Pi extension ${product.id}.ts + ${product.id}-hooks/`);
  return { installed: 1, notes };
}

function copyPiAssets(product: Product, root: string, options: Options): { assets: AssetCounts; notes: string[] } {
  const skills = copySkills(product, root, options);
  const extension = installPiExtension(product, root, options);
  return {
    assets: { skills, hooks: extension.installed },
    notes: extension.notes,
  };
}

/** wicked-installer#100: an unrecorded same-named skill dir is moved to kept-skills, never overwritten. */
const keptSkills = new KeptSkills();

/** Skill dir names copied per product in this run — recorded in the marker so `status` can check each one. */
const copiedSkills = new Map<string, string[]>();
function recordCopiedSkill(productId: string, name: string): void {
  const list = copiedSkills.get(productId) ?? [];
  if (!list.includes(name)) list.push(name);
  copiedSkills.set(productId, list);
}

interface MarkerEntry { id: string; [key: string]: unknown }

/** Entries an earlier run recorded (an unreadable marker yields none — it is then rewritten from this run). */
function previousMarkerEntries(markerPath: string): MarkerEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { products?: unknown };
    return Array.isArray(parsed?.products)
      ? (parsed.products as unknown[]).filter((p): p is MarkerEntry => !!p && typeof p === "object" && typeof (p as MarkerEntry).id === "string")
      : [];
  } catch {
    return [];
  }
}

function writeInstallMarker(options: Options, reports: InstallReport[]): void {
  const markerDir = join(options.piHome, "wicked-installer");
  const markerPath = join(markerDir, "pi-install.json");
  // Entries for products this run did not touch are KEPT: a run for one product must not erase
  // what an earlier run recorded about another (`status` reads this inventory). A failed run
  // keeps the product's earlier entry and notes the failure beside it.
  const previous = previousMarkerEntries(markerPath);
  const touched = new Set(reports.map((r) => r.productId));
  const products: MarkerEntry[] = previous.filter((p) => !touched.has(p.id));
  for (const report of reports) {
    const prior = previous.find((p) => p.id === report.productId);
    if (!report.success && prior) {
      products.push({ ...prior, lastFailure: { at: new Date().toISOString(), message: report.message } });
      continue;
    }
    const skills = copiedSkills.get(report.productId);
    products.push({
      id: report.productId,
      success: report.success,
      skipped: report.skipped,
      assets: report.assets,
      notes: report.notes,
      ...(skills && skills.length > 0 ? { skills, skillDigests: keptSkills.digestsFor(report.productId, skills) } : {}),
      ...keptSkills.assetDigestsFor(report.productId),
    });
  }
  const body = {
    installedAt: new Date().toISOString(),
    piHome: options.piHome,
    products,
  };

  if (options.dryRun) {
    log(options, `  dry-run: write ${markerPath}`);
    return;
  }
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(markerPath, `${JSON.stringify(body, null, 2)}\n`);
}

/**
 * What this script delivered, in one word (EXP-01): `registered` = wired into the host (an MCP
 * server), `copied` = skill files placed but nothing registered, `acquired` = a binary only,
 * `manual` = a step the operator performs, `planned` = --dry-run. Whether a capability is then READY is a separate,
 * read-only check (`wicked-installer status`, src/readiness.ts).
 */
type Delivery = "registered" | "copied" | "acquired" | "manual" | "planned";

/**
 * Runtime this script deliberately did not provision. An `npm-run` product's skills reach its
 * scripts only through that package's launcher, which this script never installs — say so when
 * the launcher is not already on PATH instead of reporting the copy as a finished install.
 */
function runtimePending(product: Product): string[] {
  const pkg = product.install.package;
  if (product.install.type !== "npm-run" || !pkg || commandExists(pkg)) return [];
  return [`${pkg} launcher not on PATH — script-backed skills are pending: run \`npm i -g ${pkg}\` (the \`npx ${pkg}\` fallback needs the network at first use)`];
}

async function installOne(product: Product, options: Options): Promise<InstallReport> {
  const notes: string[] = [];
  let assets: AssetCounts = { skills: 0, hooks: 0 };
  let source: PackageSource | undefined;

  try {
    log(options, `Installing ${product.displayName} for Pi...`);
    notes.push(...installProductBinaries(product, options));

    // Pi has no MCP-server registration mechanism, so an mcp-binary product's server
    // cannot be wired in here — its binary is acquired above; note the gap explicitly.
    if (product.type === "mcp-binary") {
      notes.push(...notePiMcpUnsupported(product));
    }

    source = stageProduct(product, options);
    if (source) {
      const result = copyPiAssets(product, source.root, options);
      assets = result.assets;
      notes.push(...result.notes);
      notes.push(`assets source: ${source.source}`);
    } else {
      notes.push("no package assets found for Pi");
    }

    const skipped = product.install.type === "manual" || product.install.type === "binary";
    const assetSummary = `skills=${assets.skills} hooks=${assets.hooks}`;
    const delivery: Delivery = options.dryRun ? "planned" : skipped ? "manual" : assets.skills > 0 ? "copied" : "acquired";
    const pending = runtimePending(product);
    return {
      productId: product.id,
      displayName: product.displayName,
      success: true,
      skipped,
      message: `${product.displayName}: ${skipped ? "manual step noted" : delivery} (${assetSummary})${pending.length > 0 ? " — runtime pending" : ""}`,
      delivery,
      pending,
      assets,
      notes,
    };
  } catch (err) {
    return {
      productId: product.id,
      displayName: product.displayName,
      success: false,
      skipped: false,
      message: `${product.displayName}: failed: ${err instanceof Error ? err.message : String(err)}`,
      assets,
      notes,
    };
  } finally {
    if (source?.cleanup && !options.dryRun) {
      rmSync(source.cleanup, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// mcp verb (INTERFACE.md §12.5) — one ad-hoc MCP server, by key. Self-contained copy of the
// verb grammar (§15: no shared modules between install scripts). No env is ever written: the
// CLI host launches the server with the operator's shell environment.
// ---------------------------------------------------------------------------

const MCP_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const MCP_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
type McpSub = "upsert" | "remove";
type McpResult = "written" | "converged" | "updated" | "removed" | "skipped" | "unsupported" | "manual" | "failed" | "planned";
interface McpEntry { cli: string; result: McpResult; target: string; detail: string }
interface McpArgs { sub: McpSub; key: string; command?: string; args: string[]; homes: string[]; dryRun: boolean; json: boolean; force: boolean }

class McpUsageError extends Error {}

// Leading `~` only, function replacement (§1.1) so a `$&` in the home path cannot corrupt it.
function mcpExpandHome(value: string): string {
  return value.replace(/^~(?=$|[/\\])/, () => homedir());
}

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
      else out.homes.push(resolve(mcpExpandHome(value)));
    } else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--force") out.force = true;
    else throw new McpUsageError(`unknown option: ${arg}`);
  }
  if (sub === "upsert") {
    if (!out.command) throw new McpUsageError("mcp upsert: --command <bin> is required");
    const cmd = mcpExpandHome(out.command);
    if (MCP_CONTROL_CHARS.test(cmd)) throw new McpUsageError("--command: contains control characters");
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

/** Parse + help for the verb; a number is the exit code to return without running. */
function mcpArgsOrExit(argv: string[], homeFlags: string[], cli: string): McpArgs | number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log([
      `install-${cli} mcp — register one ad-hoc MCP server`,
      "",
      "Usage:",
      `  install-${cli} mcp upsert <key> --command <bin> [--arg <a>]... [${homeFlags[0]} <dir>] [--force] [--dry-run] [--json]`,
      `  install-${cli} mcp remove <key> [${homeFlags[0]} <dir>] [--dry-run] [--json]`,
      "",
      "No --env: the entry carries no environment; the CLI launches the server with your shell environment.",
    ].join("\n"));
    return 0;
  }
  try {
    return parseMcpArgs(argv, homeFlags);
  } catch (err) {
    if (!(err instanceof McpUsageError)) throw err;
    console.error(`Error: ${err.message}`);
    return 2;
  }
}

function runMcp(argv: string[]): number {
  const parsed = mcpArgsOrExit(argv, ["--pi-home"], "pi");
  if (typeof parsed === "number") return parsed;
  const home = parsed.homes.length ? parsed.homes[parsed.homes.length - 1] : defaultPiHome();
  emitMcp(parsed, [{
    cli: "pi",
    result: "unsupported",
    target: home,
    detail: "unsupported: Pi has no MCP-server registration mechanism (no 'pi mcp' subcommand, no mcpServers config — INTERFACE §8.3); register the server in an MCP-capable CLI",
  }]);
  return 0;
}

interface UninstallReport {
  productId: string;
  success: boolean;
  skipped: boolean;
  message: string;
  removed: string[];
  notes: string[];
  heuristic?: boolean;
  /** wicked-installer#113: a recorded skill dir kept aside instead of removed (`collision-moved`). */
  actions?: Array<{ kind: string; target: string; result: string; detail: string }>;
}

function runUninstall(options: Options): number {
  const home = options.piHome;
  const file = join(home, "wicked-installer", "pi-install.json");
  const reports: UninstallReport[] = [];
  const emit = (): void => {
    if (options.json) console.log(JSON.stringify({ verb: "uninstall", piHome: home, reports }, null, 2));
    else if (!reports.length) console.log("not installed on Pi");
    else for (const r of reports) {
      console.log(`[${r.success ? "ok" : "failed"}] ${r.message}`);
      for (const path of r.removed) console.log(`  removed ${path}`);
      for (const note of r.notes) console.log(`  ${note}`);
    }
  };
  const registry = loadRegistry(options.registryPath);
  const ids = options.productIds.filter((id) => id !== "uninstall");
  const unknown = ids.filter((id) => !registry.products.some((p) => p.id === id));
  if (unknown.length || (!ids.length && !options.all)) {
    console.error(`install-pi.js: ${unknown.length ? `unknown product or unsupported command: ${unknown.join(", ")}` : "uninstall requires <ids...> or --all"}`);
    return 1;
  }
  if (!existsSync(home) || !existsSync(file)) { emit(); return 2; }
  let body: Record<string, unknown> & { products: Array<Record<string, unknown> & { id: string }> };
  try {
    body = JSON.parse(readFileSync(file, "utf8")) as typeof body;
    if (!body || !Array.isArray(body.products)) throw new Error("products is not an array");
    if (body.products.some((p) => !p || typeof p.id !== "string")) throw new Error("invalid product entry");
  } catch (err) {
    console.error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const selected = options.all ? body.products.map((p) => p.id) : [...new Set(ids)];
  const persist = (): void => {
    if (options.dryRun) return;
    if (!body.products.length) {
      rmSync(file);
      if (!readdirSync(dirname(file)).length) rmSync(dirname(file), { recursive: true });
    } else {
      const tmp = `${file}.wicked-tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
      renameSync(tmp, file);
    }
  };
  for (const id of selected) {
    const entry = body.products.find((p) => p.id === id);
    const report: UninstallReport = { productId: id, success: true, skipped: !entry, message: entry ? `${id}: uninstalled from Pi` : `${id}: not installed on Pi`, removed: [], notes: [] };
    reports.push(report);
    if (!entry) continue;
    const remove = (path: string, directory: boolean): void => {
      let stat;
      try { stat = lstatSync(path); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) {
        report.notes.push(`${path}: not a ${directory ? "plain directory" : "regular file"}; left in place`);
        return;
      }
      // wicked-installer#115: a hook adapter is removed only while it has the digest its install recorded; else kept.
      const out = retireAsset(home, path, entry, options.dryRun);
      if (out.kind === "removed") report.removed.push(path);
      else if (out.kind === "planned") report.notes.push(out.note);
      else {
        report.notes.push(`${out.action.target} ${out.action.detail}`);
        report.actions = [...(report.actions ?? []), out.action];
      }
    };
    try {
      const skillsDir = join(home, "skills");
      const assets = entry.assets as { skills?: number; hooks?: number } | undefined;
      const heuristic = !Array.isArray(entry.skills) && (assets?.skills ?? 0) > 0;
      if (heuristic) report.heuristic = true;
      const names: unknown[] = Array.isArray(entry.skills) ? entry.skills : heuristic && existsSync(skillsDir) ? readdirSync(skillsDir).filter((n) => n.startsWith(`${id}-`)) : [];
      for (const name of names) {
        if (typeof name !== "string" || !name || name.startsWith(".") || /[\\/]/.test(name) || dirname(resolve(skillsDir, name)) !== resolve(skillsDir)) {
          report.notes.push(`invalid recorded skill name ${JSON.stringify(name)}; left in place`);
          continue;
        }
        const path = join(skillsDir, name);
        let stat;
        try { stat = lstatSync(path); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; throw err; }
        if (!stat.isDirectory() || stat.isSymbolicLink()) { report.notes.push(`${path}: not a plain directory; left in place`); continue; }
        const skillFile = join(path, "SKILL.md");
        if (!existsSync(skillFile) || !lstatSync(skillFile).isFile() || sanitizePathPart(readSkillName(path) ?? "") !== name) { report.notes.push(`${path}: changed by hand; left in place`); continue; }
        // wicked-installer#113: removed only while it has the digest the install recorded; else kept aside, never lost.
        const out = retireSkillDir(home, path, entry, options.dryRun);
        if (out.kind === "removed") report.removed.push(path);
        else if (out.kind === "planned") report.notes.push(out.note);
        else {
          report.notes.push(`${out.action.target} ${out.action.detail}`);
          report.actions = [...(report.actions ?? []), out.action];
        }
      }
      if ((assets?.hooks ?? 0) > 0 && /^[a-z][a-z0-9-]*$/.test(id)) {
        remove(join(home, "extensions", `${id}.ts`), false);
        remove(join(home, "extensions", `${id}-hooks`), true);
      }
      report.notes.push("Binaries are machine-scoped and shared across CLIs; left in place.");
      body.products = body.products.filter((p) => p !== entry);

      persist();
      if (options.dryRun) report.message = `${id}: would uninstall from Pi`;
    } catch (err) {
      report.success = false;
      report.message = `${id}: ${err instanceof Error ? err.message : String(err)}`;
      if (!body.products.includes(entry)) body.products.push(entry);
      entry.lastFailure = { at: new Date().toISOString(), message: report.message };
      try { persist(); } catch (writeErr) { report.notes.push(`cannot write ${file}: ${String(writeErr)}`); }
    }
  }
  emit();
  return reports.some((r) => !r.success) ? 1 : 0;
}

async function main(): Promise<void> {
  // `mcp` is its own grammar (§12.5), routed before the product parser.
  if (process.argv[2] === "mcp") {
    const code = runMcp(process.argv.slice(3));
    if (code) process.exit(code);
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.productIds[0] === "uninstall") {
    process.exitCode = runUninstall(options);
    return;
  }
  if (options.productIds.includes("status")) {
    console.error("install-pi.js: `status` is not supported by this script yet; run `wicked-installer status`.");
    if (options.json) console.log(JSON.stringify({ verb: "status", supported: false, reports: [] }));
    process.exitCode = 1;
    return;
  }
  const registry = loadRegistry(options.registryPath);
  // Every positional must be a product id — also with --all, which would otherwise ignore an
  // unknown word (a mistyped or unsupported verb such as `list`) and install every product.
  const unknownIds = options.productIds.filter((id) => !registry.products.some((p) => p.id === id));
  if (unknownIds.length > 0) {
    console.error(`install-pi.js: unknown product or unsupported command: ${unknownIds.join(", ")} — nothing was installed or changed.`);
    process.exit(1);
  }
  const products = resolveProducts(registry, options.productIds, options.all);

  if (!commandExists("pi") && !existsSync(options.piHome)) {
    log(options, `Pi command/home not detected; creating ${options.piHome} because Pi was selected.`);
  }

  ensurePiHome(options);

  const reports: InstallReport[] = [];
  for (const product of products) {
    reports.push(keptSkills.attach(await installOne(product, options)));
  }
  writeInstallMarker(options, reports);

  if (options.json) {
    console.log(JSON.stringify({ piHome: options.piHome, reports }, null, 2));
  } else {
    console.log("");
    for (const report of reports) {
      const status = report.success ? (report.skipped ? "manual" : "ok") : "failed";
      console.log(`[${status}] ${report.message}`);
      for (const note of report.notes) console.log(`  ${note}`);
      for (const item of report.pending ?? []) console.log(`  pending: ${item}`);
    }
  }

  if (reports.some((report) => !report.success)) process.exit(1);
}

main().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
