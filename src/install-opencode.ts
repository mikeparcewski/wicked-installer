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
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
// The one sanctioned shared module (INTERFACE.md §15): dependency-free lifecycle predicate.
import { isInstallable, retiredRefusal } from "./types.js";
import { acquireFromRelease, cargoMissingMessage, exeName, releaseBinDir, resolveMcpBinary } from "./release-binary.js";
import { KeptSkills, keepCopy, retireAsset, retireSkillDir } from "./kept-skills.js";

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
  opencodeHome: string;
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
// (INTERFACE.md §1.1 — required for new scripts; codex omits it as a documented v1 caveat).
// Implements the CommandLineToArgvW backslash/quote rule (MSVCRT); the surrounding double
// quotes then neutralize every cmd metacharacter that is literal inside quotes.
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

function opencodeAssetDirs(root: string, leaf: string): string[] {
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

function parseArgs(argv: string[]): Options {
  const productIds: string[] = [];
  let all = false;
  let opencodeHome = process.env.OPENCODE_CONFIG
    ? expandHome(process.env.OPENCODE_CONFIG)
    : join(homedir(), ".config", "opencode");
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
    } else if (arg === "--opencode-home" && argv[i + 1]) {
      i += 1;
      opencodeHome = expandHome(argv[i]);
    } else if (arg.startsWith("--opencode-home=")) {
      opencodeHome = expandHome(arg.slice("--opencode-home=".length));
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
    opencodeHome: resolve(opencodeHome),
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
    "wicked-installer OpenCode install piece",
    "",
    "Usage:",
    "  install-opencode.js uninstall <ids...> | --all [--dry-run] [--json] [--opencode-home <dir>]",
    "  install-opencode <product ids...>",
    "  install-opencode --products wicked-bus,wicked-estate",
    "  install-opencode --all",
    "",
    "Options:",
    "  --opencode-home <dir>  OpenCode config root to write into (default: $OPENCODE_CONFIG or ~/.config/opencode)",
    "  --registry <file>      Registry JSON path",
    "  --source-root <dir>    Local wicked-* checkout root, used before npm pack",
    "  --skip-binaries        Copy OpenCode assets without npm/cargo binary installation",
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
  // Real executables (git, cargo, node, tar, opencode) spawn unquoted, no shell.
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

function ensureOpencodeHome(options: Options): void {
  const dirs = [
    options.opencodeHome,
    join(options.opencodeHome, "skills"),
  ];
  if (options.dryRun) {
    for (const dir of dirs) log(options, `  dry-run: mkdir -p ${dir}`);
    return;
  }
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  accessSync(options.opencodeHome, fsConstants.W_OK);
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
      notes.push(`OpenCode assets installed directly; not running ${install.package} ${install.command ?? "install"} because package installers may target other CLIs`);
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
      notes.push("git plugin assets copied directly for OpenCode");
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
  const tmp = mkdtempSync(join(tmpdir(), `wicked-opencode-${product.id}-`));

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

function registerOpencodeMcp(product: Product, options: Options): string[] {
  const notes: string[] = [];
  if (product.type !== "mcp-binary") return notes;
  if (!commandExists("opencode")) {
    throw new Error("opencode CLI not found; cannot register MCP server");
  }

  const binaryName = product.install.crate ?? product.install.package ?? product.id;
  // The binary the installer prefers: the one this run installed, its verified release install
  // (~/.local/bin), else PATH, ~/.local/bin, ~/.cargo/bin — not ~/.cargo/bin alone, and never an
  // older PATH copy over the release just installed.
  const found = resolveMcpBinary(binaryName);
  const binaryPath = found?.path ?? join(releaseBinDir(), exeName(binaryName));
  if (!found) {
    if (options.dryRun) {
      notes.push(`would register OpenCode MCP server ${product.id} -> ${binaryPath} (once acquisition has put it there)`);
      return notes;
    }
    throw new Error(`MCP binary ${binaryName} not found on PATH, in ~/.local/bin or in ~/.cargo/bin — run \`npx wicked-installer install ${product.id}\` first`);
  }

  const result = opencodeMcpEntry({ sub: "upsert", key: product.id, command: binaryPath, args: [], homes: [options.opencodeHome], dryRun: options.dryRun, json: false, force: false });
  if (result.result === "failed") throw new Error(result.detail);
  notes.push(`OpenCode MCP server ${product.id}: ${result.detail}`);
  return notes;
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
      opencodeAssetDirs(candidate, "skills").length > 0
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
    const tmp = mkdtempSync(join(tmpdir(), `wicked-opencode-${product.id}-`));
    const dest = join(tmp, "repo");
    run("git", ["clone", "--depth", "1", product.install.repo, dest], options);
    return { root: dest, cleanup: tmp, source: "git" };
  }

  const packageName = product.install.package;
  if (!packageName || options.dryRun) return undefined;

  const tmp = mkdtempSync(join(tmpdir(), `wicked-opencode-${product.id}-`));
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

function opencodeSkillName(productId: string, name: string, rel: string): string {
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
  for (const skillsDir of opencodeAssetDirs(root, "skills")) {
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
    const skillsDir = opencodeAssetDirs(root, "skills").find((dir) => skillRoot.startsWith(dir)) ?? join(root, "skills");
    const rel = relative(skillsDir, skillRoot);
    const originalName = readSkillName(skillRoot);
    const nextName = opencodeSkillName(product.id, originalName ?? "", rel);
    const dest = join(options.opencodeHome, "skills", sanitizePathPart(nextName));
    keptSkills.keepUnlessOwn(product.id, options.opencodeHome, dest, previousMarkerEntries(join(options.opencodeHome, "wicked-installer", "opencode-install.json")).find((e) => e.id === product.id), options.dryRun);
    copyTree(skillRoot, dest, options);
    rewriteCopiedSkillName(dest, originalName, nextName, options);
    keptSkills.wrote(product.id, dest, options.dryRun);
    recordCopiedSkill(product.id, sanitizePathPart(nextName));
    count += 1;
  }

  return count;
}

// OpenCode has NO JSON hook format — its only lifecycle-hook mechanism is a TypeScript
// plugin. A product opts in by shipping hooks/opencode-plugin.ts; the plugin resolves its
// sibling scripts from "<pluginBasename>-hooks" next to itself at runtime.
function opencodePluginSource(root: string): string | undefined {
  for (const dir of [join(root, "hooks"), join(root, ".claude", "hooks")]) {
    const file = join(dir, "opencode-plugin.ts");
    if (existsSync(file)) return file;
  }
  return undefined;
}

function installOpencodePlugin(product: Product, root: string, options: Options): { installed: number; notes: string[] } {
  const notes: string[] = [];
  const pluginSrc = opencodePluginSource(root);
  if (!pluginSrc) {
    notes.push("no OpenCode plugin (hooks/opencode-plugin.ts) in package; skills-only install");
    return { installed: 0, notes };
  }

  const pluginsDir = join(options.opencodeHome, "plugins");
  const pluginDest = join(pluginsDir, `${product.id}.ts`);
  const hooksDest = join(pluginsDir, `${product.id}-hooks`);
  const srcHooksDir = dirname(pluginSrc);

  if (options.dryRun) {
    log(options, `  dry-run: copy ${pluginSrc} -> ${pluginDest}`);
    log(options, `  dry-run: copy hook scripts from ${srcHooksDir} -> ${hooksDest} (excluding opencode-plugin.ts)`);
    notes.push(`would install OpenCode plugin ${product.id}.ts + ${product.id}-hooks/`);
    return { installed: 1, notes };
  }

  // wicked-installer#115: an adapter file or hooks dir that is not provably this product's unchanged copy (its digest in
  // the marker's assetDigests) is moved to kept-skills first, never written over.
  const prior = previousMarkerEntries(join(options.opencodeHome, "wicked-installer", "opencode-install.json")).find((e) => e.id === product.id);
  keptSkills.keepAssetUnlessOwn(product.id, options.opencodeHome, pluginDest, prior, false);
  keptSkills.keepAssetUnlessOwn(product.id, options.opencodeHome, hooksDest, prior, false);
  mkdirSync(pluginsDir, { recursive: true });
  writeFileSync(pluginDest, readFileSync(pluginSrc, "utf8"));

  // The plugin file itself lands at plugins/<id>.ts; every OTHER entry that sits beside it
  // in the source hooks dir is a runtime hook script the plugin references from <id>-hooks/.
  mkdirSync(hooksDest, { recursive: true });
  for (const entry of readdirSync(srcHooksDir, { withFileTypes: true })) {
    if (entry.name === "opencode-plugin.ts") continue;
    const from = join(srcHooksDir, entry.name);
    if (!shouldCopy(from, srcHooksDir)) continue;
    cpSync(from, join(hooksDest, entry.name), { recursive: true, force: true, filter: (p) => shouldCopy(p, srcHooksDir) });
  }
  keptSkills.wroteAsset(product.id, options.opencodeHome, pluginDest, false);
  keptSkills.wroteAsset(product.id, options.opencodeHome, hooksDest, false);
  notes.push(`installed OpenCode plugin ${product.id}.ts + ${product.id}-hooks/`);
  return { installed: 1, notes };
}

function copyOpencodeAssets(product: Product, root: string, options: Options): { assets: AssetCounts; notes: string[] } {
  const skills = copySkills(product, root, options);
  const plugin = installOpencodePlugin(product, root, options);
  return {
    assets: { skills, hooks: plugin.installed },
    notes: plugin.notes,
  };
}

// Strip JSONC line/block comments while leaving comment-like sequences INSIDE strings
// intact (e.g. the "https://..." schema URL). A character-level scanner that tracks
// string state is used rather than a regex so the ":" before "//" never needs guarding.
function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let quote = "";
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (inLine) {
      if (ch === "\n") { inLine = false; out += ch; }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") { inBlock = false; i += 1; }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\") { out += next; i += 1; }      // escape: copy escaped char verbatim
      else if (ch === quote) { inString = false; }
      continue;
    }
    if (ch === '"' || ch === "'") { inString = true; quote = ch; out += ch; continue; }
    if (ch === "/" && next === "/") { inLine = true; i += 1; continue; }
    if (ch === "/" && next === "*") { inBlock = true; i += 1; continue; }
    out += ch;
  }
  return out;
}

/**
 * What a rewrite of an OpenCode config costs the person, said the same way by install and uninstall: the file is
 * rewritten as plain JSON, so its JSONC comments are gone. Comments are claimed lost only when `raw` had some.
 */
function jsoncRewriteNote(label: string, raw: string): string {
  return `${label} rewritten as JSON${stripJsonc(raw) === raw ? "" : "; JSONC comments dropped"}`;
}

// Atomic JSON write: serialize to a sibling temp file, then rename over the target so a
// crash mid-write can never leave the user's config truncated (INTERFACE.md §8.2 spirit).
// wicked-installer#117: the temp file is created exclusively under a fresh name (a planted file or link there is never
// written through) and carries the config's own permission bits, so a 0600 config holding env secrets stays 0600.
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  let mode = 0o644;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    /* a new config: the default mode */
  }
  const tmp = `${file}.wicked-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode });
  try {
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

// Register <opencodeHome>/skills in the config's `skills.paths` so OpenCode actually
// loads the skills we copied there. OpenCode does NOT auto-scan <configRoot>/skills — it
// only loads skills from (a) config-declared `skills.paths` and (b) an external scan under
// ~/.claude and ~/.agents (verified against the opencode 1.17.x binary; config shape is
// "skills": { "paths": [...], "urls": [...] }). Without this the copied skills are inert.
// Idempotent, dry-run-aware, and parse-failure-safe (never corrupts an unreadable config).
function registerSkillsPath(options: Options): { notes: string[]; rewrote?: string } {
  const notes: string[] = [];
  let raw: string | undefined;
  const skillsDir = join(options.opencodeHome, "skills");

  // Prefer an existing config file (the real one is .jsonc); seed .jsonc if neither exists.
  const jsoncPath = join(options.opencodeHome, "opencode.jsonc");
  const jsonPath = join(options.opencodeHome, "opencode.json");
  const target = existsSync(jsoncPath) ? jsoncPath : existsSync(jsonPath) ? jsonPath : jsoncPath;
  const label = basename(target);

  if (options.dryRun) {
    notes.push(`would register ${skillsDir} in ${label} skills.paths`);
    return { notes };
  }

  let cfg: Record<string, unknown>;
  if (existsSync(target)) {
    try {
      raw = readFileSync(target, "utf8");
    } catch (err) {
      notes.push(`could not read ${label} (${err instanceof Error ? err.message : String(err)}); register ${skillsDir} in skills.paths manually`);
      return { notes };
    }
    try {
      const parsed = JSON.parse(stripJsonc(raw)) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("config root is not a JSON object");
      }
      cfg = parsed as Record<string, unknown>;
    } catch (err) {
      // Do NOT rewrite a config we cannot parse — leave it byte-for-byte and tell the user.
      notes.push(`${label} is not parseable (${err instanceof Error ? err.message : String(err)}); left untouched — register ${skillsDir} in skills.paths manually`);
      return { notes };
    }
  } else {
    cfg = { $schema: "https://opencode.ai/config.json" };
  }

  const skills = (typeof cfg.skills === "object" && cfg.skills !== null && !Array.isArray(cfg.skills))
    ? (cfg.skills as Record<string, unknown>)
    : {};
  const paths = Array.isArray(skills.paths) ? (skills.paths as unknown[]).slice() : [];
  const already = paths.some((p) => typeof p === "string" && resolve(expandHome(p)) === resolve(skillsDir));
  if (already) {
    notes.push(`skills.paths already registers ${skillsDir}`);
    return { notes };
  }

  paths.push(skillsDir);
  skills.paths = paths;
  cfg.skills = skills;

  try {
    writeJsonAtomic(target, cfg);
  } catch (err) {
    notes.push(`failed to write ${label} (${err instanceof Error ? err.message : String(err)}); register ${skillsDir} in skills.paths manually`);
    return { notes };
  }
  notes.push(`registered ${skillsDir} in ${label} skills.paths`);
  if (raw === undefined) return { notes };
  // An existing config is rewritten as JSON: say so (stderr too, which the central summary passes through).
  const rewrote = jsoncRewriteNote(label, raw);
  notes.push(rewrote);
  console.error(`${target}: ${rewrote}`);
  return { notes, rewrote };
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
  const markerDir = join(options.opencodeHome, "wicked-installer");
  const markerPath = join(markerDir, "opencode-install.json");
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
    opencodeHome: options.opencodeHome,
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
    log(options, `Installing ${product.displayName} for OpenCode...`);
    notes.push(...installProductBinaries(product, options));

    // Register (or repair) the MCP server with the OpenCode CLI after its binary is
    // installed — an mcp-binary product is only usable in OpenCode once registered.
    if (product.type === "mcp-binary") {
      notes.push(...registerOpencodeMcp(product, options));
    }

    let configRewrite: string | undefined;
    source = stageProduct(product, options);
    if (source) {
      const result = copyOpencodeAssets(product, source.root, options);
      assets = result.assets;
      notes.push(...result.notes);
      // OpenCode won't load <home>/skills unless it's declared in the config's
      // skills.paths, so register it after any skills actually land.
      if (assets.skills > 0) {
        const registered = registerSkillsPath(options);
        notes.push(...registered.notes);
        configRewrite = registered.rewrote;
      }
      notes.push(`assets source: ${source.source}`);
    } else {
      notes.push("no package assets found for OpenCode");
    }

    const skipped = product.install.type === "manual" || product.install.type === "binary";
    const assetSummary = `skills=${assets.skills} hooks=${assets.hooks}`;
    const delivery: Delivery = options.dryRun ? "planned" : skipped ? "manual" : product.type === "mcp-binary" ? "registered" : assets.skills > 0 ? "copied" : "acquired";
    const pending = runtimePending(product);
    return {
      productId: product.id,
      displayName: product.displayName,
      success: true,
      skipped,
      message: `${product.displayName}: ${skipped ? "manual step noted" : delivery} (${assetSummary})${pending.length > 0 ? " — runtime pending" : ""}${configRewrite ? `; ${configRewrite}` : ""}`,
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
interface McpArgs { sub: McpSub; key: string; command?: string; args: string[]; homes: string[]; dryRun: boolean; json: boolean; force: boolean; verb?: boolean }

class McpUsageError extends Error {}

// Leading `~` only, function replacement (§1.1) so a `$&` in the home path cannot corrupt it.
function mcpExpandHome(value: string): string {
  return value.replace(/^~(?=$|[/\\])/, () => homedir());
}

function parseMcpArgs(argv: string[], homeFlags: string[]): McpArgs {
  const [sub, key, ...rest] = argv;
  if (sub !== "upsert" && sub !== "remove") throw new McpUsageError(`mcp: expected 'upsert' or 'remove', got ${JSON.stringify(sub ?? "")}`);
  if (!key || !MCP_KEY_RE.test(key)) throw new McpUsageError(`mcp ${sub}: key ${JSON.stringify(key ?? "")} must match ^[a-z][a-z0-9-]{0,63}$`);
  const out: McpArgs = { sub, key, args: [], homes: [], dryRun: false, json: false, force: false, verb: true };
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

// Quote ONE argument for cmd.exe when spawning a .cmd shim with { shell: true } (§1.1 recipe, verbatim).
function mcpWinQuote(arg: string): string {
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

/**
 * Spawn the CLI's own `mcp` subcommand (mechanism 2), output captured. On Windows an npm-installed
 * CLI is a `.cmd` shim, which needs the §1.1 recipe (shell + winQuote); cmd.exe expands `%`/`!`
 * even inside quotes, so user data carrying either is refused rather than passed through.
 */
function mcpSpawn(cmd: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; out: string; error?: string } {
  let shim = false;
  let exe = cmd;
  if (process.platform === "win32") {
    const where = spawnSync("where", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const first = (where.stdout ?? "").split(/\r?\n/).find(Boolean)?.trim() ?? "";
    shim = /\.(cmd|bat)$/i.test(first);
    // Run exactly the shim `where` resolved (quoted: it may sit under "Program Files").
    if (shim) exe = mcpWinQuote(first);
    if (shim && [first, ...args].some((a) => /[%!]/.test(a))) {
      return { status: null, out: "", error: `refused: ${cmd} is a .cmd shim and its path or an argument contains % or ! (cmd.exe would expand it); register this server by hand` };
    }
  }
  const res = spawnSync(exe, shim ? args.map(mcpWinQuote) : args, {
    env,
    encoding: "utf8",
    shell: shim,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  });
  if (res.error) return { status: null, out: "", error: res.error.message };
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function opencodeMcpHome(a: McpArgs): string {
  if (a.homes.length) return a.homes[a.homes.length - 1];
  return process.env.OPENCODE_CONFIG ? resolve(mcpExpandHome(process.env.OPENCODE_CONFIG)) : join(homedir(), ".config", "opencode");
}

// The file `opencode mcp add` reads and rewrites: an existing opencode.jsonc, else opencode.json,
// else the one it creates: opencode.jsonc for 1.x (verified against opencode 1.18.x), opencode.json
// for 2.x with `--global` (verified against 2.0.25).
function opencodeMcpFile(home: string, v2 = false): string {
  const jsonc = join(home, "opencode.jsonc");
  const json = join(home, "opencode.json");
  return existsSync(jsonc) ? jsonc : existsSync(json) ? json : v2 ? json : jsonc;
}

/**
 * (installer#43) Which opencode this is. 2.x's `mcp add` writes the PROJECT config (opencode.json in
 * the working directory, a git repository or not) unless it is given `--global`, and it writes the
 * entry under `mcp.servers.<name>` (1.x's flat `mcp.<name>` is deprecated in 2.x's schema, still
 * read). 1.x has no `--global` and writes `mcp.<name>` to the config XDG_CONFIG_HOME points at. Read
 * from the CLI's own help (read-only), once per process. A probe that fails or exits non-zero is
 * UNKNOWN, and nothing is written: guessing 1.x would let a 2.x write a stray project config.
 */
type OpencodeFlavor = "v1" | "v2" | { unknown: string };
let opencodeFlavorMemo: OpencodeFlavor | undefined;
function opencodeFlavor(env: NodeJS.ProcessEnv): OpencodeFlavor {
  if (opencodeFlavorMemo === undefined) {
    const help = mcpSpawn("opencode", ["mcp", "add", "--help"], env);
    opencodeFlavorMemo = help.error !== undefined
      ? { unknown: help.error }
      : help.status !== 0
        ? { unknown: `exited ${help.status}${help.out.trim() ? `: ${help.out.trim().slice(0, 200)}` : ""}` }
        : /(^|\s)--global(?=[\s=,]|$)/m.test(help.out) ? "v2" : "v1";
  }
  return opencodeFlavorMemo;
}

type OpencodeShape = "servers" | "flat";
const OPENCODE_UNDER: Record<OpencodeShape, string> = { servers: '"mcp" → "servers"', flat: '"mcp"' };
const asObject = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * State is read from the config file `opencode mcp add` writes — read-only. `opencode mcp list` is
 * not used: it launches every configured server to report its status. Every place the key is
 * registered is returned: 2.x's `mcp.servers.<key>` and 1.x's `mcp.<key>`. `mcp.servers` is 2.x's
 * map, unless it is itself a 1.x entry literally named "servers" (it then carries a `type`).
 */
function opencodeMcpRead(
  file: string,
  a: McpArgs,
): { state: "ok"; found: Array<{ shape: OpencodeShape; same: boolean; off: boolean }>; legacyServers: boolean } | { state: "error"; detail: string } {
  if (!existsSync(file)) return { state: "ok", found: [], legacyServers: false };
  let cfg: unknown;
  try {
    cfg = JSON.parse(stripJsonc(readFileSync(file, "utf8")));
  } catch (err) {
    return { state: "error", detail: `cannot parse ${file} (${err instanceof Error ? err.message : String(err)}); fix or remove it and re-run` };
  }
  const mcp = asObject(asObject(cfg)?.mcp);
  const servers = asObject(mcp?.servers);
  const serversIsMap = servers !== undefined && typeof servers.type !== "string";
  // wicked-installer#117: only the type and command are asked for. The environment, a timeout, enabled/disabled and any
  // other key are the person's: never drift, never replaced.
  const same = (cur: unknown): boolean => {
    const c = asObject(cur) ?? {};
    return c.type === "local" && JSON.stringify(c.command) === JSON.stringify([a.command, ...a.args]);
  };
  const off = (cur: unknown): boolean => asObject(cur)?.enabled === false || asObject(cur)?.disabled === true;
  const found: Array<{ shape: OpencodeShape; same: boolean; off: boolean }> = [];
  if (serversIsMap && servers[a.key] !== undefined) found.push({ shape: "servers", same: same(servers[a.key]), off: off(servers[a.key]) });
  if (mcp?.[a.key] !== undefined && !(a.key === "servers" && serversIsMap)) found.push({ shape: "flat", same: same(mcp[a.key]), off: off(mcp[a.key]) });
  return { state: "ok", found, legacyServers: servers !== undefined && !serversIsMap };
}

// `opencode mcp add` parses its argv with yargs, which turns a numeric-looking token into a number:
// `--arg 1` is written as `1`, and opencode then refuses its own config ("Expected string").
const OPENCODE_NUMERIC = /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$|^\s*0x[0-9a-f]+\s*$/i;

// the mcp verb records the command it wrote for each server in <home>/wicked-installer/opencode-mcp.json
// ({version: 1, servers: {<key>: {command, file, shape}}}). A product install (which owns its entries through opencode-install.json)
// never consults it. An entry with no record, or whose command the person changed since, is theirs.
function opencodeMcpRecordFile(home: string): string {
  return join(home, "wicked-installer", "opencode-mcp.json");
}

function opencodeMcpWrote(home: string, key: string, file: string, shape: OpencodeShape): unknown[] | undefined {
  try {
    const body = JSON.parse(readFileSync(opencodeMcpRecordFile(home), "utf8")) as { version?: unknown; servers?: Record<string, { command?: unknown; file?: unknown; shape?: unknown }> };
    if (body.version !== 1 || Array.isArray(body.servers)) return undefined;
    const rec = body.servers && typeof body.servers === "object" ? body.servers[key] : undefined;
    return rec && rec.file === basename(file) && rec.shape === shape && Array.isArray(rec.command) ? rec.command : undefined;
  } catch {
    return undefined;
  }
}

/** Record (or with `command` undefined, drop) the verb's server `key`. Returns a warning, or undefined. */
function recordOpencodeMcp(home: string, key: string, command: string[] | undefined, config: string, shape: OpencodeShape): string | undefined {
  const file = opencodeMcpRecordFile(home);
  let body: { version: number; servers: Record<string, unknown> } = { version: 1, servers: {} };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; servers?: unknown };
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.servers || typeof parsed.servers !== "object" || Array.isArray(parsed.servers)) {
        return `the record ${file} is not readable; the server was written but not recorded`;
      }
      body = { version: 1, servers: parsed.servers as Record<string, unknown> };
    }
    if (command) body.servers[key] = { command, file: basename(config), shape };
    else delete body.servers[key];
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.wicked-tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    return `could not record the server in ${file} (${err instanceof Error ? err.message : String(err)})`;
  }
  return undefined;
}

/** wicked-installer#117: set an existing entry's type and command in `file`, keeping every other key the person set. */
function updateOpencodeEntryInPlace(file: string, shape: OpencodeShape, a: McpArgs, entry: (result: McpResult, detail: string, target?: string) => McpEntry, home?: string): McpEntry {
  const command = [a.command ?? "", ...a.args];
  let raw: string;
  let cfg: Record<string, unknown>;
  try {
    raw = readFileSync(file, "utf8");
    const parsed = asObject(JSON.parse(stripJsonc(raw)));
    if (!parsed) throw new Error("config root is not a JSON object");
    cfg = parsed;
  } catch (err) {
    return entry("failed", `cannot re-read ${file} (${err instanceof Error ? err.message : String(err)}); nothing was written`, file);
  }
  const mcp = asObject(cfg.mcp);
  const map = shape === "servers" ? asObject(mcp?.servers) : mcp;
  if (map?.[a.key] === undefined) return entry("failed", `"${a.key}" is no longer in ${file}; nothing was written, re-run`, file);
  const server = asObject(map[a.key]);
  if (!server) return entry("manual", `"${a.key}" in ${file} is not an object; fix it by hand, then re-run`, file);
  // A remote server (or any other type) is the person's: turning it into a local one would leave a broken hybrid.
  if (server.type !== undefined && server.type !== "local") {
    return entry("manual", `"${a.key}" in ${file} is a ${JSON.stringify(server.type)} server, not a local one; change it by hand if it should run ${JSON.stringify(command)}`, file);
  }
  // a local entry the mcp verb did not write, or whose command the person changed since, is theirs: its
  // command is replaced only with --force (consent). Every other key is kept either way.
  if (a.verb && home !== undefined && !a.force) {
    const wrote = opencodeMcpWrote(home, a.key, file, shape);
    if (wrote === undefined) return entry("skipped", `collision-skipped: "${a.key}" in ${file} was not written by wicked-installer; use --force to replace its command (every other setting is kept)`, file);
    if (JSON.stringify(server.command) !== JSON.stringify(wrote)) return entry("skipped", `collision-skipped: "${a.key}" in ${file} was changed since wicked-installer wrote it; use --force to replace its command (every other setting is kept)`, file);
  }
  // Re-serializing this whole document would strip unrelated comments even under a targeted --force.
  if (a.verb && stripJsonc(raw) !== raw) {
    return entry("manual", `Keep the comments in ${file}: change the command for "${a.key}" by hand.`, file);
  }
  // A dry run reads and checks exactly as the real run does, so its preview never promises a write that is refused.
  if (a.dryRun) return entry("planned", `would be updated in place in ${file}: command ${JSON.stringify(command)}, every other setting kept`, file);
  let kept: string | undefined;
  if (a.verb && home && a.force) {
    // Keep only this entry. OpenCode has no automatic remove or restoration operation.
    kept = keepCopy(home, `${a.key}.mcp-entry.json`, `MCP server ${a.key} from ${file}`, JSON.stringify(server, null, 2) + "\n");
  }
  server.type = "local";
  server.command = command;
  try {
    writeJsonAtomic(file, cfg);
  } catch (err) {
    return entry("failed", `could not write ${file} (${err instanceof Error ? err.message : String(err)}); it was left as it was`, file);
  }
  const after = opencodeMcpRead(file, a);
  if (after.state !== "ok" || after.found.length !== 1 || !after.found[0]!.same) return entry("failed", `wrote ${file} but it does not hold the requested entry`, file);
  const off = after.found[0]!.off ? "; it is disabled there, as you set it, and was left disabled" : "";
  return entry("updated", `updated the command of "${a.key}" in ${file} in place, every other setting kept${off}${kept ? `; previous entry kept at ${kept}` : ""}; ${jsoncRewriteNote(basename(file), raw)}`, file);
}

function opencodeMcpEntry(a: McpArgs): McpEntry {
  const home = opencodeMcpHome(a);
  // Re-resolved once the flavor is known: a home with no config yet gets 2.x's opencode.json.
  let file = opencodeMcpFile(home);
  const readFrom = file;
  const entry = (result: McpResult, detail: string, target: string = file): McpEntry => ({ cli: "opencode", result, target, detail });
  const st = opencodeMcpRead(file, a);
  if (st.state === "error") return entry("failed", st.detail);
  const where = st.found.map((f) => OPENCODE_UNDER[f.shape]).join(" and ");
  const byHand = (shape: OpencodeShape) =>
    `add under ${OPENCODE_UNDER[shape]} in ${file}: ${JSON.stringify({ [a.key]: { type: "local", command: [a.command, ...a.args] } })}`;
  if (a.sub === "remove") {
    if (!st.found.length) return entry("skipped", `absent: no "mcp" entry named ${a.key}`);
    return entry("manual", `opencode has no 'mcp remove'; delete the "${a.key}" entry under ${where} in ${file}`);
  }
  // Registered twice (1.x and 2.x shapes): which one opencode runs is not ours to guess.
  if (st.found.length > 1) return entry("manual", `"${a.key}" is registered twice in ${file} (under ${where}); keep one, then re-run`);
  const env = { ...process.env, XDG_CONFIG_HOME: dirname(home) };
  const present = commandExists("opencode");
  const flavor = present ? opencodeFlavor(env) : undefined;
  if (typeof flavor === "object") {
    return entry("failed", `could not tell which opencode this is ('opencode mcp add --help' ${flavor.unknown}), so nothing was written; ${byHand("flat")}`);
  }
  const v2 = flavor === "v2";
  file = opencodeMcpFile(home, v2);
  const writes: OpencodeShape = v2 ? "servers" : "flat";
  // A 1.x entry literally named "servers" occupies the key 2.x writes its map under: an add would
  // write into that entry (opencode 2.0.25 does), leaving neither shape. Handed back before any write.
  if (v2 && st.legacyServers) {
    return entry("manual", `"mcp" → "servers" in ${file} is a 1.x server entry named "servers", where opencode 2.x keeps its server map; rename that entry, then re-run`);
  }
  const cur = st.found[0];
  // A match counts where this opencode reads it: 2.x reads both shapes, 1.x only its own.
  if (cur?.same && (v2 || flavor === undefined || cur.shape === "flat")) {
    return entry("converged", cur.off ? `already registered with this command and args; it is disabled in ${readFrom}, as you set it, and was left disabled` : "already registered with this command and args", readFrom);
  }
  // An entry in the shape this opencode does not write is updated by hand: an add would leave a second copy.
  if (cur && flavor !== undefined && cur.shape !== writes) {
    return entry("manual", `"${a.key}" is under ${OPENCODE_UNDER[cur.shape]} in ${file}, and this opencode writes ${OPENCODE_UNDER[writes]}: update that entry by hand (${byHand(cur.shape)})`);
  }
  // wicked-installer#117: an existing entry is updated in place, its type and command only. `opencode mcp add` replaces
  // the entry whole, which would drop the person's environment, timeout and other keys.
  if (cur) {
    const updated = updateOpencodeEntryInPlace(readFrom, cur.shape, a, entry, home);
    if (a.verb && updated.result === "updated") {
      const warn = recordOpencodeMcp(home, a.key, [a.command ?? "", ...a.args], readFrom, cur.shape);
      if (warn) updated.detail += `; ${warn}`;
    }
    return updated;
  }
  if (basename(home) !== "opencode") {
    return entry("manual", `config root ${home} is non-standard (its basename must be "opencode" to direct 'opencode mcp add'); ${byHand(writes)}`);
  }
  // 2.x writes a numeric-looking argument as a string; 1.x (and an unprobed CLI) as a number.
  if (!v2 && [a.command ?? "", ...a.args].some((v) => OPENCODE_NUMERIC.test(v))) {
    return entry("manual", `'opencode mcp add' would write a numeric-looking argument as a number (an invalid config); ${byHand(writes)}`);
  }
  const addArgs = ["mcp", "add", ...(v2 ? ["--global"] : []), a.key, "--", a.command ?? "", ...a.args];
  const rendered = `opencode ${addArgs.join(" ")}`;
  const result: McpResult = cur ? "updated" : "written";
  const target = opencodeMcpFile(home, v2);
  if (a.dryRun) return entry("planned", `would be ${result}: ${rendered}`, target);
  if (!present) return entry("failed", `opencode CLI not found on PATH; ${byHand(writes)}`);
  mkdirSync(home, { recursive: true });
  const add = mcpSpawn("opencode", addArgs, env);
  if (add.error || add.status !== 0) return entry("failed", `${rendered} failed: ${add.error ?? add.out.trim().slice(0, 300)}`, target);
  // `mcp add` is read-modify-write and overwrites a same-name entry; confirm what it wrote, where it
  // wrote it: exactly one entry, in the shape this opencode writes, holding the requested command.
  const written = opencodeMcpFile(home, v2);
  const after = opencodeMcpRead(written, a);
  const ok = after.state === "ok" && after.found.length === 1 && after.found[0]!.same && after.found[0]!.shape === writes;
  if (!ok) return entry("failed", `${rendered} exited 0 but ${written} does not hold the requested entry`, written);
  if (a.verb) {
    const warn = recordOpencodeMcp(home, a.key, [a.command ?? "", ...a.args], written, writes);
    if (warn) return entry(result, `${rendered}; ${warn}`, written);
  }
  return entry(result, rendered, written);
}

function runMcp(argv: string[]): number {
  const parsed = mcpArgsOrExit(argv, ["--opencode-home"], "opencode");
  if (typeof parsed === "number") return parsed;
  let e: McpEntry;
  try {
    e = opencodeMcpEntry(parsed);
  } catch (err) {
    e = { cli: "opencode", result: "failed", target: opencodeMcpHome(parsed), detail: err instanceof Error ? err.message : String(err) };
  }
  emitMcp(parsed, [e]);
  return e.result === "failed" ? 1 : 0;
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
  const home = options.opencodeHome;
  const file = join(home, "wicked-installer", "opencode-install.json");
  const reports: UninstallReport[] = [];
  const emit = (): void => {
    if (options.json) console.log(JSON.stringify({ verb: "uninstall", opencodeHome: home, reports }, null, 2));
    else if (!reports.length) console.log("not installed on OpenCode");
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
    console.error(`install-opencode.js: ${unknown.length ? `unknown product or unsupported command: ${unknown.join(", ")}` : "uninstall requires <ids...> or --all"}`);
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
    const report: UninstallReport = { productId: id, success: true, skipped: !entry, message: entry ? `${id}: uninstalled from OpenCode` : `${id}: not installed on OpenCode`, removed: [], notes: [] };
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
        remove(join(home, "plugins", `${id}.ts`), false);
        remove(join(home, "plugins", `${id}-hooks`), true);
      }
      const product = registry.products.find((p) => p.id === id);
      if (product?.type === "mcp-binary") {
        const configFile = opencodeMcpFile(home);
        const a: McpArgs = { sub: "remove", key: id, args: [], homes: [home], dryRun: options.dryRun, json: false, force: false };
        const state = opencodeMcpRead(configFile, a);
        if (state.state === "error") throw new Error(state.detail);
        if (state.found.length) {
          const raw = readFileSync(configFile, "utf8");
          const cfg = JSON.parse(stripJsonc(raw)) as Record<string, unknown>;
          const mcp = asObject(cfg.mcp)!;
          const binary = product.install.crate ?? product.install.package ?? id;
          let changed = false;
          for (const found of state.found) {
            const map = found.shape === "servers" ? asObject(mcp.servers)! : mcp;
            const command = asObject(map[id])?.command;
            if (Array.isArray(command) && typeof command[0] === "string" && basename(command[0]).replace(/\.exe$/i, "") === binary) {
              // wicked-installer#117: keys beyond what the installer writes (type, command, enabled: true) are the
              // person's: a copy of the entry is kept before it is removed.
              // The installer writes the bare binary as the whole command: an argument added to it is the person's too.
              const server = asObject(map[id])!;
              const custom = command.length !== 1 || Object.entries(server).some(([k, v]) => !(k === "type" || k === "command" || (k === "enabled" && v === true)));
              const at = `${configFile}:mcp.${found.shape === "servers" ? "servers." : ""}${id}`;
              if (options.dryRun) report.notes.push(`would remove ${id} from ${configFile}${custom ? `; would keep a copy of its settings in wicked-installer/kept-skills/ first` : ""}`);
              else {
                if (custom) {
                  const kept = keepCopy(home, `${id}.mcp-entry.json`, `MCP server ${id} from ${configFile}`, `${JSON.stringify(server, null, 2)}\n`);
                  report.actions = [...(report.actions ?? []), { kind: "collision-moved", target: at, result: "ok", detail: `an MCP entry with settings this installer did not write; a copy of it was kept at ${kept}` }];
                }
                delete map[id]; changed = true; report.removed.push(at);
              }
            } else report.notes.push(`manual: ${id} in ${configFile} does not run ${binary} directly; left in place`);
          }
          if (changed) {
            writeJsonAtomic(configFile, cfg);
            report.message += `; ${jsoncRewriteNote(basename(configFile), raw)}`;
          }
        }
      }
      report.notes.push("Binaries are machine-scoped and shared across CLIs; left in place.");
      body.products = body.products.filter((p) => p !== entry);
      if (!body.products.length) report.notes.push("OpenCode skills.paths is left in place; its addition was not recorded.");
      persist();
      if (options.dryRun) report.message = `${id}: would uninstall from OpenCode`;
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
    console.error("install-opencode.js: `status` is not supported by this script yet; run `wicked-installer status`.");
    if (options.json) console.log(JSON.stringify({ verb: "status", supported: false, reports: [] }));
    process.exitCode = 1;
    return;
  }
  const registry = loadRegistry(options.registryPath);
  // Every positional must be a product id — also with --all, which would otherwise ignore an
  // unknown word (a mistyped or unsupported verb such as `list`) and install every product.
  const unknownIds = options.productIds.filter((id) => !registry.products.some((p) => p.id === id));
  if (unknownIds.length > 0) {
    console.error(`install-opencode.js: unknown product or unsupported command: ${unknownIds.join(", ")} — nothing was installed or changed.`);
    process.exit(1);
  }
  const products = resolveProducts(registry, options.productIds, options.all);

  if (!commandExists("opencode") && !existsSync(options.opencodeHome)) {
    log(options, `OpenCode command/home not detected; creating ${options.opencodeHome} because OpenCode was selected.`);
  }

  ensureOpencodeHome(options);

  const reports: InstallReport[] = [];
  for (const product of products) {
    reports.push(keptSkills.attach(await installOne(product, options)));
  }
  writeInstallMarker(options, reports);

  if (options.json) {
    console.log(JSON.stringify({ opencodeHome: options.opencodeHome, reports }, null, 2));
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
