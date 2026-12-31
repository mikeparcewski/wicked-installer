export type ProductStatus = "stable" | "active" | "preview" | "design" | "retired";
export type ProductType = "npm-cli" | "npm-lib" | "mcp-binary" | "claude-plugin" | "desktop-binary";
export type InstallType = "npm-global" | "npm-run" | "binary" | "manual" | "github-binary" | "git-plugin" | "cargo";

export interface InstallAction {
  type: InstallType;
  package?: string;
  command?: string;
  args?: string[];
  instructions?: string;
  githubRepo?: string;       // owner/repo — for github-binary
  assetPattern?: string;     // regex to match release asset filename
  mcpInstructions?: string;  // shown after install
  repo?: string;             // full git URL — for git-plugin
  dest?: string;             // install destination relative to home
  postInstallCmd?: string;   // command to run after main install step
  crate?: string;            // crates.io crate name — for cargo; when `crates` is present, names the product's primary (MCP) binary
  crates?: string[];         // for cargo products that ship >1 crate (e.g. wicked-estate + wicked-estate-mcp); wins over `crate` for acquisition
  version?: string;          // exact version to pin — for cargo (omit for latest)
  /** cargo products with prebuilt GitHub release archives: installed from the release (sha256-verified, ~/.local/bin); cargo only when there is no archive for the platform (src/release-binary.ts). */
  release?: { githubRepo: string; binaries: string[]; assetPrefix?: string; checksums?: string };
  marketplace?: string;      // claude-plugin: what `claude plugin marketplace add` receives (GitHub owner/repo, URL, or path); default mikeparcewski/<id>
  pluginId?: string;         // claude-plugin: `<plugin>@<marketplace>` for `claude plugin install|update`; default <id>@<id>
  codexPlugin?: boolean;     // npm-run: the package ships .codex-plugin/ — install-codex may `npm install -g` it and register it as a Codex plugin
  hostSkills?: boolean;      // npm-global: the package ships skills/ that every detected host gets (installer#87), also on the direct path
}

export interface Product {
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
  /** Retired products only: the products that absorbed it, named when one is requested. */
  successors?: string[];
  /** What each capability needs at runtime, checked read-only after install (src/readiness.ts). */
  capabilities?: Capability[];
  /** Ships hook assets (wired only on hosts with hook events — readiness.ts HOOK_HOSTS); readiness reports `n/a` on the rest. */
  shipsHooks?: boolean;
}

/**
 * One runtime capability a product delivers and what it needs to actually run. "Copied" or
 * "registered" says what the installer did; whether the capability is READY is a separate
 * question answered by checking these needs (EXP-01).
 */
export interface Capability {
  id: string;
  label: string;
  /** CLI slugs this capability is delivered to (absent ⇒ every target). */
  hosts?: string[];
  /** Pending here is reported, never a blocker for the rest of the product. */
  optional?: boolean;
  /** What it is needed for, shown behind the label instead of "optional". */
  neededFor?: string;
  needs: CapabilityNeed[];
}

export type CapabilityNeed =
  /** An executable on PATH. `npx` names the package an `npx` fallback would fetch (and `npm i -g` installs); `product` is the registry id whose install provides it when there is no npm package; `doctor` is a read-only self-check subcommand that prints `{ "ok": bool }` JSON. */
  | { kind: "launcher" | "backend"; bin: string; npx?: string; doctor?: string[]; product?: string }
  /**
   * A Python 3 interpreter (python3 → python → py -3) at or above `min`. `launcher`: the scripts run
   * through wicked-garden's launcher, whose ladder takes `uv run` (a uv-managed Python at the
   * project's floor) before python3, so uv on PATH meets the need.
   */
  | { kind: "python"; min: string; launcher?: boolean }
  /** Crew's job skills environment is built with uv; its standalone installer may place it off PATH. */
  | { kind: "uv" }
  /** Minimum runtime for the selected product. The installer itself can run on older Node. */
  | { kind: "node"; min: string }
  /** Git version thresholds for optional merge-tree support and Wicked Apps. */
  | { kind: "git"; mergeTree: string; apps: string }
  /** A name and email git can put on a commit. Declared after `git`, whose result it reuses. */
  | { kind: "git-identity" }
  /** The GitHub CLI, signed in to github.com (pull requests only). */
  | { kind: "gh" }
  /** A wicked-garden plugin root where wicked-crew's daemon looks for it (src/crew-garden.ts mirrors crew's order). */
  | { kind: "crew-garden" }
  /** The local Kubernetes cluster crew's governed seats run in (src/kubernetes.ts): kubectl, a local
   *  context that answers, a kubelet pod process limit, and crew's part installed (`wicked-core cluster install`). */
  | { kind: "kubernetes" };

export interface Bundle {
  id: string;
  displayName: string;
  description: string;
  products: string[];
}

export interface Registry {
  version: string;
  products: Product[];
  bundles: Bundle[];
}

export interface InstallResult {
  productId: string;
  success: boolean;
  skipped: boolean;
  message: string;
  planned?: boolean;         // --dry-run: the plan was printed and nothing ran
  // claude-plugin products: how the install ended — registered with Claude Code, planned (dry-run,
  // Claude Code present), or the bare-copy fallback (no Claude Code CLI). Absent for other products.
  registration?: "registered" | "planned" | "fallback" | "manual";
}

export interface DetectedCli {
  id: string;
  displayName: string;
  version?: string;
  /** Set when the PATH probe could not check (an fs error, not "absent") — shown, never dropped (#28). */
  unverified?: string;
}

/**
 * May this product be installed?
 *
 * `design` is unbuilt; `retired` is gone — wicked-testing and wicked-brain are both
 * npm-DEPRECATED, so installing one hands the operator a package whose own registry entry
 * tells them to use something else instead.
 *
 * Lives here, beside {@link ProductStatus}, because it is a fact about the status and has no
 * dependencies. It was previously written out THREE times and one copy drifted: the two `--all`
 * paths filtered only `design`, so `--all` installed both retired products. The duplication was
 * the bug; one definition is the fix.
 */
export function isInstallable(p: { status: ProductStatus }): boolean {
  return p.status !== "design" && p.status !== "retired";
}

/**
 * Why a product that was asked for BY NAME (or pulled in through `requires`) is refused, or
 * `undefined` when it may be installed. Only `retired` is refused: a retired product is gone, so
 * the answer names what replaced it rather than installing a deprecated package. `design` stays
 * the explicit-id escape hatch INTERFACE.md §4 documents (those rows are `manual`).
 *
 * This file imports nothing, so every install script imports it (INTERFACE.md §15) — the same
 * predicate decides `--all`, the defaults and explicit ids on every CLI path.
 */
export function retiredRefusal(
  p: { id: string; status: ProductStatus; successors?: string[]; description?: string },
  requiredBy?: string,
): string | undefined {
  if (p.status !== "retired") return undefined;
  const via = requiredBy ? ` (required by ${requiredBy})` : "";
  // The description says where the capabilities went; its "RETIRED (date)." lead-in is noise here.
  const where = (p.description ?? "").replace(/^RETIRED\s*(\([^)]*\))?\.?\s*/i, "");
  const successors = Array.isArray(p.successors) && p.successors.length > 0
    ? ` Successors: ${p.successors.join(", ")}.`
    : "";
  return `${p.id} is retired and is not installed${via}.${where ? ` ${where}` : ""}${successors}`;
}
