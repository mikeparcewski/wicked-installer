#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import chalk from "chalk";
import boxen from "boxen";
import { confirm } from "@inquirer/prompts";
import { detectClis, discoverCliScripts, detectCli } from "./detector.js";
import { installProduct } from "./installer.js";
import type { InstallOptions } from "./installer.js";
import { promptSelectionMode, promptBundle, promptCustom, promptConfirm, promptClis } from "./ui.js";
import type { CliOption, UserSelection } from "./ui.js";
import { runInstallPlan } from "./resolver.js";
import { listProducts, getProduct } from "./registry.js";
import type { CapabilityNeed, InstallResult, Product } from "./types.js";
import { LEGACY_CLEANUP_ISSUE, cacheRoot, claudePluginSpec, describeOrigin, describeVerdict, detectLegacyCopies, expandHome, readRegistration, registrationVerdict, resolveClaudeConfigDirs, resolveMarketplaceSource } from "./claude-plugin.js";
import type { RegistrationState } from "./claude-plugin.js";
import { crewRuntimeIssue, preflight, probePython, versionAtLeast } from "./readiness.js";
import { NON_CLAUDE_HOSTS, hostProductStatus } from "./host-status.js";
import type { HostProductStatus } from "./host-status.js";
import type { CapabilityReadiness, PreflightOptions } from "./readiness.js";
import { ensureUv, findUv, runUvPythonInstaller, UV_PYTHON } from "./uv.js";
import { ensureClusterForCrew } from "./kubernetes.js";
import { crewEnv, ensureGardenForCrew } from "./crew-garden.js";
import { gardenPairing } from "./garden-pairing.js";

/**
 * Everything a claude-plugin product needs resolved is checked BEFORE anything is installed,
 * dependencies included, so a bad input cannot leave a partial install (say, wicked-vault
 * without wicked-garden) behind: the Claude config dirs (a set-but-empty CLAUDE_CONFIG_DIR is
 * an error) and, with an explicit --source-root, a marketplace manifest for every such
 * product. Throws with the resolver's message.
 */
function validatePluginInputs(products: Product[], flags: DispatchFlags): void {
  const plugins = products.filter((p) => p.type === "claude-plugin");
  if (plugins.length === 0) return;
  resolveClaudeConfigDirs({ homeFlags: flags.claudeHomes });
  if (!flags.sourceRoot) return;
  for (const p of plugins) resolveMarketplaceSource(claudePluginSpec(p), flags.sourceRoot);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const { version: VERSION } = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string };

interface DispatchFlags {
  dryRun: boolean;
  force: boolean;
  sourceRoot?: string;    // --source-root <dir>: local checkout root (the shared per-CLI flag, INTERFACE.md §3.2)
  claudeHomes: string[];  // --claude-home <dir> (repeatable): explicit Claude config dir(s)
  offline?: boolean;      // --offline skips npm fallback and GitHub sign-in requests in readiness.
  interactive?: boolean;  // the picker asks before running Astral's installer; `install <ids>` already authorizes it
}

/**
 * garden#1600, before the first product: a garden is never paired with a crew older than its core-ts floor.
 * True when refused (printed in red); a note or a dry-run plan is printed dim.
 */
export function pairingRefused(productIds: string[], flags: Pick<DispatchFlags, "dryRun" | "sourceRoot">, check: typeof gardenPairing = gardenPairing): boolean {
  const r = check({ productIds, dryRun: flags.dryRun, ...(flags.sourceRoot ? { sourceRoot: flags.sourceRoot } : {}) });
  if (r.action === "refused") console.log(chalk.red(`\n${r.message}`));
  else if (r.message) console.log(chalk.dim(`\n${r.message}`));
  return r.action === "refused";
}

/** Gate the whole resolved set before its first product: installing deps first could leave a partial crew setup. */
async function prepareProducts(productIds: string[], flags: DispatchFlags): Promise<boolean> {
  const crew = productIds.includes("wicked-crew");
  const issue = crewRuntimeIssue(crew ? getProduct("wicked-crew") : undefined, flags.dryRun);
  if (issue) {
    console.error(chalk.red(issue));
    return false;
  }
  if (pairingRefused(productIds, flags)) return false;
  const result = await ensureUv({
    needed: crew,
    dryRun: flags.dryRun,
    offline: flags.offline === true,
    log: (line) => console.log(chalk.cyan(`\n${line}`)),
    ...(flags.interactive ? { confirm: () => confirm({ message: "wicked-crew needs uv, which is not installed. Install it now with astral's official installer?", default: true }) } : {}),
  });
  if (!result.ok) console.error(chalk.red(result.message));
  else if (result.action !== "not-needed") console.log(chalk.dim(result.message));
  return result.ok;
}

interface PythonOfferOptions extends Pick<PreflightOptions, "env" | "platform" | "spawn"> {
  confirm?: (options: { message: string; default: boolean }) => Promise<boolean>;
  run?: (uv: string, env: NodeJS.ProcessEnv) => { status: number | null; error?: string };
  log?: (line: string) => void;
}

/** Only the picker may offer to change the default Python that Claude Code's hooks invoke. */
export async function prepareClaudePython(products: Product[], hosts: string[], flags: DispatchFlags, opts: PythonOfferOptions = {}): Promise<void> {
  if (!flags.interactive || flags.dryRun || flags.offline || !hosts.includes("claude")) return;
  const needs = products.flatMap((p) => (p.capabilities ?? [])
    .filter((c) => !c.hosts || c.hosts.includes("claude"))
    .flatMap((c) => c.needs))
    .filter((n): n is Extract<CapabilityNeed, { kind: "python" }> => n.kind === "python" && !n.launcher);
  if (needs.length === 0) return;
  const min = needs.reduce((floor, n) => versionAtLeast(n.min, floor) ? n.min : floor, needs[0].min);
  const env = opts.env ?? process.env;
  const uv = findUv({ env, platform: opts.platform });
  if (!uv) return;
  const python = probePython(min, { ...opts, gardenHooks: products.some((p) => p.id === "wicked-garden") });
  if (python.met) return;
  const command = `${uv.path} python install ${UV_PYTHON} --default --preview`;
  const ask = opts.confirm ?? confirm;
  const log = opts.log ?? ((line: string) => console.log(chalk.dim(line)));
  if (!await ask({ message: `Claude Code tries python3, python and py -3 for Garden hooks. ${python.detail}. Install Python ${UV_PYTHON} with uv now (\`${command}\`)?`, default: true })) {
    log("Skipped Python installation; readiness will keep its remedy.");
    return;
  }
  try {
    const result = (opts.run ?? runUvPythonInstaller)(uv.path, env);
    log(result.status === 0 && !result.error
      ? `Installed Python ${UV_PYTHON} with uv. Readiness will check Python on PATH.`
      : `Python installation failed (${result.error ?? `exit ${result.status ?? "?"}`}); continuing to readiness for the remedy.`);
  } catch (err) {
    log(`Python installation failed (${err instanceof Error ? err.message : String(err)}); continuing to readiness for the remedy.`);
  }
}

// ---------------------------------------------------------------------------
// Report parsing (INTERFACE.md §9). Each per-CLI script prints exactly one
// pretty-printed JSON report to stdout with --json, but on a real install the
// acquisition child processes' stdout can precede it, so we parse the LAST
// balanced JSON object (the report is always the trailing object).
// ---------------------------------------------------------------------------

interface ScriptReportEntry {
  productId: string;
  displayName?: string;
  success: boolean;
  skipped: boolean;
  message?: string;
  /** What was delivered (EXP-01): registered | copied | acquired | manual. Absent from older scripts. */
  delivery?: string;
  /** Asset counts (`hooks` > 0 ⇒ the script installed the product's own hook adapter). */
  assets?: { hooks?: number; skills?: number };
  /** The script's own action log; the Claude script records a skill it left alone as `collision-skipped`. */
  actions?: Array<{ kind?: string; target?: string; result?: string; detail?: string }>;
}

interface ScriptReport {
  reports?: ScriptReportEntry[];
  [key: string]: unknown; // <cli>Home + v1.1 additive keys
}

/**
 * From `start` (which must point at "{"), return the index just past the
 * matching "}", or -1 if the object never closes. String- and escape-aware so
 * braces inside string values are ignored.
 */
function matchBalancedObject(raw: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Extract the last parseable top-level JSON object from possibly-noisy stdout.
 * On a real install the acquisition child processes interleave output before the
 * report, so we walk every "{", greedily match a balanced object, and keep the
 * last one that parses. Robust to arbitrary (even unbalanced) leading noise.
 */
export function parseTailJson(raw: string): ScriptReport | undefined {
  let last: ScriptReport | undefined;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== "{") {
      i += 1;
      continue;
    }
    const end = matchBalancedObject(raw, i);
    if (end === -1) {
      i += 1; // this "{" never closes (stray noise) — skip it and retry
      continue;
    }
    try {
      const parsed = JSON.parse(raw.slice(i, end)) as unknown;
      if (parsed && typeof parsed === "object") last = parsed as ScriptReport;
    } catch {
      /* not valid JSON from here; fall through */
    }
    i = end; // consume the matched object whether or not it parsed
  }
  return last;
}

function homeFromReport(report: ScriptReport | undefined): string | undefined {
  if (!report) return undefined;
  for (const key of Object.keys(report)) {
    if (/Home$/.test(key) && typeof report[key] === "string") return report[key] as string;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Dispatch (INTERFACE.md §14)
// ---------------------------------------------------------------------------

interface CliRunResult {
  cli: string;
  displayName: string;
  status: number | null;
  present: boolean;     // false only when the script exits 2 ("CLI not present")
  parsed: boolean;
  home?: string;
  entries: ScriptReportEntry[];
  rawTail: string;
}

/**
 * One argument of a command a person pastes: POSIX shells get single quotes (nothing expands inside), cmd.exe
 * gets double quotes with `"` doubled. A plain argument is left as it is.
 */
export function shellQuote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_\/.:=@+,-]+$/.test(arg)) return arg;
  return platform === "win32" ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * The command that repeats a host script, as a warning names it. cmd.exe expands `%NAME%` of a set
 * variable inside double quotes too (and `!NAME!` with delayed expansion on), with no escape there, so an argument that
 * holds `%` or `!` gets no line to paste: the arguments are listed instead
 * (installer#96; `renderClaudeCommand` does the same).
 */
export function retryCommand(args: string[], platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32" && args.some((a) => /[%!]/.test(a))) {
    return `node with the arguments ${JSON.stringify(args)} (not shown as a line to paste: cmd.exe could change the % or ! in it)`;
  }
  return `\`node ${args.map((a) => shellQuote(a, platform)).join(" ")}\``;
}

/** A host script's arguments (after `node`), shared by the run and the retry line a person is shown. */
export function cliScriptArgs(cli: Pick<CliOption, "cli" | "scriptPath">, productIds: string[], flags: Pick<DispatchFlags, "dryRun" | "force" | "sourceRoot" | "claudeHomes">, skipBinaries: boolean, pluginPackages = false): string[] {
  const args = [cli.scriptPath, ...productIds, "--json"];
  if (skipBinaries) args.push("--skip-binaries");
  if (pluginPackages) args.push("--plugin-packages");
  if (flags.dryRun) args.push("--dry-run");
  if (flags.force) args.push("--force");
  // --source-root is part of the shared flag surface (§3.2); --claude-home is the Claude script's own.
  if (flags.sourceRoot) args.push("--source-root", flags.sourceRoot);
  if (cli.cli === "claude") for (const home of flags.claudeHomes ?? []) args.push("--claude-home", home);
  return args;
}

function runCliScript(
  cli: CliOption,
  productIds: string[],
  flags: DispatchFlags,
  skipBinaries: boolean,
  pluginPackages = false,
): CliRunResult {
  const args = cliScriptArgs(cli, productIds, flags, skipBinaries, pluginPackages);

  // Never rely on the script's shebang (Windows): always launch via node.
  const res = spawnSync(process.execPath, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

  const stdout = res.stdout ?? "";
  const status = res.status;
  const present = status !== 2; // §3.3: exit 2 means the CLI isn't present
  const report = parseTailJson(stdout);
  const parsed = report !== undefined;

  return {
    cli: cli.cli,
    displayName: cli.displayName,
    status,
    present,
    parsed,
    home: homeFromReport(report),
    entries: Array.isArray(report?.reports) ? (report!.reports as ScriptReportEntry[]) : [],
    rawTail: stdout.slice(-600).trim(),
  };
}

/** A per-CLI result for a script that was not run (nothing left for it once plugins were split off). */
function presentWithoutScript(cli: CliOption, flags: DispatchFlags): CliRunResult {
  return {
    cli: cli.cli,
    displayName: cli.displayName,
    status: 0,
    present: true,
    parsed: true,
    home: cli.cli === "claude" ? resolveClaudeConfigDirs({ homeFlags: flags.claudeHomes }).dirs[0] : undefined,
    entries: [],
    rawTail: "",
  };
}

/**
 * Claude Code PLUGINS (wicked-garden) are REGISTERED through Claude Code's plugin CLI by the
 * shared mechanism (installer.ts → claude-plugin.ts) — never copied by install-claude.js, which
 * stays self-contained (INTERFACE.md §15) and is handed the product list WITHOUT them. Runs
 * after the script, so required binaries are already acquired. Legacy copies left by earlier
 * installers are detected and reported, never removed (LEGACY_CLEANUP_ISSUE).
 */
async function registerPluginViaClaude(id: string, flags: DispatchFlags, preDetectedLegacy: string[]): Promise<ScriptReportEntry> {
  const product = getProduct(id);
  if (!product) return { productId: id, success: false, skipped: false, message: `${id}: unknown product` };
  console.log(`\n${chalk.cyan("→")} ${chalk.bold(product.displayName)} — registered Claude Code plugin${flags.dryRun ? chalk.dim(" [dry-run]") : ""}`);
  // Claude Code is the chosen target here: no `claude` CLI ⇒ a manual step, never the bare copy.
  const result = await installProduct(product, { ...installOptionsFrom(flags), noFallback: true, preDetectedLegacy });
  return { productId: id, displayName: product.displayName, success: result.success, skipped: result.skipped, message: result.message, delivery: deliveryOf(result) };
}

/**
 * Report legacy (unregistered) copies of each plugin BEFORE the Claude script runs: the script
 * upgrades a v1 marker to v2 as its first act, and reporting afterwards would read the upgraded
 * file. Nothing is removed (LEGACY_CLEANUP_ISSUE). Returns the paths per plugin id so the
 * registration step can carry the count into its result without re-detecting.
 */
function reportLegacyCopies(pluginIds: string[], flags: DispatchFlags): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  const dirs = [...new Set([...resolveClaudeConfigDirs({ homeFlags: flags.claudeHomes }).dirs, join(homedir(), ".claude")])];
  for (const id of pluginIds) {
    const product = getProduct(id);
    if (!product) continue;
    const spec = claudePluginSpec(product);
    found[id] = [...new Set(dirs.flatMap((dir) => detectLegacyCopies(dir, spec)))];
    for (const path of found[id]) {
      console.log(chalk.dim(`  legacy ${id} copy detected at ${path} — left in place; remove it with 'wicked-installer cleanup-legacy' (see ${LEGACY_CLEANUP_ISSUE})`));
    }
  }
  return found;
}

/** Only the first script acquires machine binaries. Later hosts can report a
 * successful asset copy even when the upgrade failed and PATH still has an old Crew. */
export function confirmedSetupIds(productIds: string[], first: CliRunResult | undefined): string[] {
  if (!first?.present || !first.parsed || first.status === null) return [];
  if (first.status !== 0 && !first.entries.some((entry) => entry.success === false)) return [];
  const confirmed = new Set<string>();
  for (const id of productIds) {
    const entries = first.entries.filter((entry) => entry.productId === id);
    if (entries.length !== 1 || entries[0].success !== true) continue;
    // A Claude config directory can outlive its CLI. A manual registration
    // leaves host hooks off, but Crew can still verify or acquire its own
    // Garden copy in gardenStep. Failed or ambiguous reports never qualify.
    const manualGarden = id === "wicked-garden" && first.cli === "claude" &&
      productIds.includes("wicked-crew") && entries[0].skipped === true && entries[0].delivery === "manual";
    if (entries[0].skipped === false || manualGarden) {
      confirmed.add(id);
    }
  }
  // The picker includes the full dependency set, in display order. A failed or
  // missing prerequisite must hold dependents even if reported after them.
  let previousSize;
  do {
    previousSize = confirmed.size;
    for (const id of confirmed) {
      if (!getProduct(id)?.requires.every((dep) => confirmed.has(dep))) confirmed.delete(id);
    }
  } while (confirmed.size !== previousSize);
  return [...confirmed];
}

export async function dispatchToClis(
  clis: CliOption[],
  productIds: string[],
  flags: DispatchFlags,
): Promise<number> {
  const results: CliRunResult[] = [];
  const pluginIds = productIds.filter((id) => getProduct(id)?.type === "claude-plugin");

  // Before any script runs or any binary is acquired — but only when Claude Code is among the
  // selected targets: without it, plugin products go to the other CLIs' scripts as ordinary
  // assets, and the Claude config dirs / marketplace inputs are simply not in play.
  if (clis.some((c) => c.cli === "claude")) {
    try {
      validatePluginInputs(productIds.map((id) => getProduct(id)).filter((p): p is Product => p !== undefined), flags);
    } catch (err) {
      console.log(chalk.red(`\n${err instanceof Error ? err.message : String(err)}`));
      return 1;
    }
  }

  if (!await prepareProducts(productIds, flags)) return 1;
  await prepareClaudePython(productIds.map((id) => getProduct(id)).filter((p): p is Product => p !== undefined), clis.map((c) => c.cli), flags);

  for (const [index, cli] of clis.entries()) {
    // Binaries are machine-scoped: acquire once (first script), skip thereafter. A Codex-plugin
    // product's npm package is the exception (it IS that plugin's marketplace and no other CLI's
    // script installs it): Codex gets --plugin-packages for exactly that, nothing else.
    const skipBinaries = index > 0;
    const pluginPackages = cli.cli === "codex" && skipBinaries && productIds.some((id) => getProduct(id)?.install.codexPlugin === true);
    const suffix = skipBinaries ? chalk.dim(" (separate host setup)") : "";
    console.log(`\n${chalk.cyan("→")} Installing into ${chalk.bold(cli.displayName)}${suffix}${flags.dryRun ? chalk.dim(" [dry-run]") : ""}...`);
    // The Claude script never receives plugin products — they are registered below. Other
    // CLIs have no plugin registry, so they still receive them (as skills).
    const forScript = cli.cli === "claude" ? productIds.filter((id) => !pluginIds.includes(id)) : productIds;
    // Legacy-copy detection must see the marker as it is NOW, before the script may upgrade it.
    const legacy = cli.cli === "claude" && pluginIds.length > 0 ? reportLegacyCopies(pluginIds, flags) : {};
    const result = forScript.length > 0 ? runCliScript(cli, forScript, flags, skipBinaries, pluginPackages) : presentWithoutScript(cli, flags);
    if (cli.cli === "claude") {
      result.entries = result.entries.filter((entry) => !pluginIds.includes(entry.productId));
      for (const id of pluginIds) result.entries.push(await registerPluginViaClaude(id, flags, legacy[id] ?? []));
    }
    results.push(result);
  }

  const hadFailure = renderSummary(results, productIds);
  const hookAdapter = (host: string, productId: string): boolean =>
    results.some((r) => r.cli === host && r.entries.some((e) => e.productId === productId && typeof e.assets?.hooks === "number" && e.assets.hooks > 0));
  // Per product: only the hosts it was actually delivered to. A failed Claude Code registration
  // leaves no "ready … (Claude Code)" row (first-run C5).
  const hostsFor = (productId: string): string[] =>
    results.filter((r) => r.present && r.entries.some((e) => e.productId === productId && e.success && !e.skipped)).map((r) => r.cli);
  const confirmed = confirmedSetupIds(productIds, results[0]);
  const crewHeld = productIds.includes("wicked-crew") && !confirmed.includes("wicked-crew");
  if (crewHeld) {
    console.log(chalk.red("Crew setup skipped. The first installer did not confirm Crew and its dependencies. Check the summary and retry the installation."));
  }
  const crewRun = crewSteps(confirmed, flags);
  const rows = readinessFor(confirmed, results.filter((r) => r.present).map((r) => r.cli), flags, hookAdapter, hostsFor);
  const pending = renderReadiness(
    rows,
    flags.dryRun ? "Readiness preflight (PATH probes only under --dry-run — nothing was installed):" : "Readiness (checked after install):",
  );
  return finishRun("scripts", { flags, failures: hadFailure || crewHeld ? 1 : 0, crew: crewRun, pending, crewState: crewStateOf(confirmed, rows) });
}

/** The detected hosts whose install script ships beside this one (the interactive path's offer rule). */
function detectedHosts(): CliOption[] {
  return discoverCliScripts(__dirname).map((script) => {
    const presence = detectCli(script.cli);
    return { cli: script.cli, displayName: presence.displayName, scriptPath: script.scriptPath, detected: presence.detected, binOnPath: presence.binOnPath, homeDetected: presence.homeDetected };
  }).filter((o) => o.detected);
}

/**
 * The hosts the direct path gives hostSkills products' skills (installer#92, wicked-installer#100): each one's script
 * moves a person's own same-named skill dir to kept-skills and reports the move on every outcome. A host script added
 * later joins once it does the same.
 */
export const HOST_SKILLS_HOSTS: ReadonlySet<string> = new Set(["claude", "codex", "opencode", "pi", "antigravity"]);

/**
 * (installer#87) The direct path installs npm-global products machine-wide and runs no host script, so a product
 * whose package ships skills for every host (registry `install.hostSkills`, wicked-bus) reached none. Each detected
 * host's own script now delivers them (binaries already acquired), at the path that script uses for every product.
 * Under --dry-run nothing is spawned: the plan is printed. A host that fails is a warning naming its command: the
 * product itself works without the skills. Returns the lines printed.
 */
export function hostSkillsStep(
  productIds: string[],
  flags: DispatchFlags,
  deps: { hosts?: () => CliOption[]; run?: (cli: CliOption, ids: string[]) => CliRunResult; platform?: NodeJS.Platform } = {},
): string[] {
  const ids = productIds.filter((id) => getProduct(id)?.install.hostSkills === true);
  if (ids.length === 0) return [];
  const detected = (deps.hosts ?? detectedHosts)();
  const hosts = detected.filter((h) => HOST_SKILLS_HOSTS.has(h.cli));
  const held = detected.filter((h) => !HOST_SKILLS_HOSTS.has(h.cli));
  const names = ids.map((id) => getProduct(id)?.displayName ?? id).join(", ");
  const lines: string[] = [];
  if (detected.length === 0) {
    lines.push(`${names}: no supported host detected, so no host gets its skills; install one, then run \`npx wicked-installer install ${ids.join(" ")}\``);
  } else if (flags.dryRun) {
    if (hosts.length > 0) lines.push(`dry-run: would add the skills of ${names} to ${hosts.map((h) => h.displayName).join(", ")} (each host's own install script, binaries already acquired)`);
  } else {
    const run = deps.run ?? ((cli: CliOption, list: string[]) => runCliScript(cli, list, flags, true));
    for (const host of hosts) {
      const r = run(host, ids);
      const mine = r.entries.filter((e) => ids.includes(e.productId));
      const bad = mine.filter((e) => !e.success);
      const missing = ids.filter((id) => !mine.some((e) => e.productId === id));
      // A script that reports its skill count must have copied some (Claude skips a foreign same-named dir and still succeeds).
      const empty = mine.filter((e) => e.success && typeof e.assets?.skills === "number" && e.assets.skills === 0);
      const why = !r.present ? "the host is not present"
        : bad[0]?.message ?? (!r.parsed ? "its script gave no report"
        : r.status !== 0 ? `its script exited ${r.status ?? "?"}`
        : missing.length > 0 ? `its script did not report ${missing.join(", ")}`
        : empty.length > 0 ? "its script copied no skills"
        : undefined);
      // A skill the script left alone (a same-named dir it does not own) is named even when others were copied.
      const leftAlone = mine.flatMap((e) => e.actions ?? []).filter((a) => a.kind === "collision-skipped" && a.result !== "ok");
      const retry = retryCommand(cliScriptArgs(host, ids, { ...flags, dryRun: false }, true), deps.platform);
      if (why === undefined && leftAlone.length === 0) {
        lines.push(`${names} skills added to ${host.displayName}`);
      } else if (why === undefined) {
        const which = leftAlone.map((a) => `${a.target ?? "?"} (${a.detail ?? a.result ?? "skipped"})`).join("; ");
        lines.push(`warning: ${names} skills were added to ${host.displayName}, but ${leftAlone.length} ${leftAlone.length === 1 ? "was" : "were"} left alone: ${which}; then run ${retry}`);
      } else {
        lines.push(`warning: ${names} skills were not added to ${host.displayName} (${why}); run ${retry}`);
      }
      // installer#87 (DES B): a same-named skill dir the installer did not write was moved aside, never lost: say where.
      for (const a of mine.flatMap((e) => e.actions ?? []).filter((x) => x.kind === "collision-moved")) {
        lines.push(`${host.displayName}: ${a.target ?? "?"} was not written by the installer; ${a.detail?.replace(/^a skill dir this installer did not write; /, "") ?? "moved aside"}`);
      }
    }
  }
  if (held.length > 0) {
    lines.push(`${names} skills are not added to ${held.map((h) => h.displayName).join(", ")} by this path yet: their scripts do not yet keep a same-named skill dir you made`);
  }
  console.log("");
  for (const line of lines) console.log(line.startsWith("warning:") ? chalk.yellow(line) : chalk.dim(line));
  return lines;
}

/**
 * crew's garden step, printed: true when it failed (installer#90: a garden crew cannot use, or an npm copy left
 * behind the train, fails the run instead of ending in "Done!"). Warning lines of the summary print in yellow.
 */
export function gardenStep(productIds: string[], flags: Pick<DispatchFlags, "dryRun" | "sourceRoot">, ensure: typeof ensureGardenForCrew = ensureGardenForCrew): boolean {
  const r = ensure({ productIds, dryRun: flags.dryRun, ...(flags.sourceRoot ? { sourceRoot: flags.sourceRoot } : {}) });
  if (r.action === "failed") {
    console.log(chalk.red(`\n${r.message}`));
    return true;
  }
  if (r.message) {
    console.log("");
    for (const line of r.message.split("\n")) console.log(line.startsWith("warning:") ? chalk.yellow(line) : chalk.dim(line));
  }
  return false;
}

/**
 * What crew's own steps did after the products were placed: the garden step (B3) and crew's part of the local
 * cluster. `clusterFailed` = the engine ran and refused or timed out (never a skip: no kubectl, a guessed
 * context, a cluster that is not ready, a dry run). `clusterRequested` = the operator named the cluster
 * (WICKED_K8S_ADMIN_CONTEXT) for a real install of crew, so a failure there is the run's failure.
 */
export interface CrewSteps { gardenFailed: boolean; clusterFailed: boolean; clusterRequested: boolean }

/** The line that says what a failed cluster step leaves undone and what to do (the summary above says what was installed). */
export const CLUSTER_PARTIAL_LINE = "Crew's part of the local Kubernetes cluster was NOT installed, so Wicked Crew can't run governed jobs yet. " +
  "Fix the reason above, then run `npx wicked-installer install wicked-crew` again.";

/** The closing line when crew's part of the cluster failed on a cluster the installer picked: never "Done!". */
export const CLUSTER_NOT_DONE_LINE = "\nNot done: crew's part of the local Kubernetes cluster was not installed (see above). " +
  "Wicked Crew can't run governed jobs until it is.";

/** After the products are in place, before readiness: crew's garden (B3), then crew's part of the local cluster. */
export function crewSteps(
  productIds: string[],
  flags: Pick<DispatchFlags, "dryRun" | "sourceRoot">,
  deps: { garden?: typeof gardenStep; cluster?: typeof ensureClusterForCrew; env?: NodeJS.ProcessEnv } = {},
): CrewSteps {
  const env = deps.env ?? process.env;
  const gardenFailed = (deps.garden ?? gardenStep)(productIds, flags);
  if (gardenFailed) {
    console.log(chalk.yellow("Crew cluster setup skipped. Resolve the Garden prerequisite and retry."));
    return { gardenFailed, clusterFailed: false, clusterRequested: false };
  }
  // Crew's governed seats run in pods on a local cluster: install crew's part of it when the cluster can
  // hold seats (the engine's install proves the pod process limit and NetworkPolicy enforcement).
  // Judged and run in crew's own environment (its PATH), as readiness judges crew's needs.
  const k = (deps.cluster ?? ensureClusterForCrew)({ productIds, dryRun: flags.dryRun, env: crewEnv(env, process.platform), warn: (line) => console.log(chalk.yellow(`\n${line}`)) });
  const clusterFailed = k.action === "failed";
  if (clusterFailed) console.log(`${chalk.red(`\n${k.message}`)}\n${chalk.yellow(CLUSTER_PARTIAL_LINE)}`);
  else if (k.action === "skipped") console.log(chalk.yellow(`\n${k.message}`));
  else if (k.message) console.log(chalk.dim(`\n${k.message}`));
  // Requested = the operator named the cluster AND the installer actually ran crew's part of it (a failed or completed
  // `wicked-core cluster install`); a skip, a guessed context or a dry run never counts.
  const attempted = k.action === "failed" || k.action === "installed";
  const clusterRequested = attempted && !flags.dryRun && productIds.includes("wicked-crew") && (env.WICKED_K8S_ADMIN_CONTEXT ?? "").trim() !== "";
  return { gardenFailed, clusterFailed, clusterRequested };
}

/** True when crew's steps fail the run: a failed garden step, or a failed cluster step the operator asked for. */
export function crewStepsFailed(c: CrewSteps): boolean {
  return c.gardenFailed || (c.clusterFailed && c.clusterRequested);
}

/** The red closing line for a failed crew step (the garden first: it was the first to run). */
export function crewStepsFailureLine(c: CrewSteps): string {
  return c.gardenFailed
    ? "\nThe wicked-garden step for crew failed. See above."
    : "\nCrew's part of the cluster you named (WICKED_K8S_ADMIN_CONTEXT) was not installed. See above.";
}

/**
 * The end of a run, one rule for the three install paths (scripts, legacy direct, direct `install <ids>`): exit 1 on a
 * failed installation or a failed crew step; otherwise the done line (pending stays exit 0). Returns the exit code.
 */
export function finishRun(
  mode: "scripts" | "legacy" | "direct",
  o: { flags: Pick<DispatchFlags, "dryRun">; failures: number; crew: CrewSteps; pending: number; crewState: CrewState },
): number {
  const crewFailed = crewStepsFailed(o.crew);
  if (o.flags.dryRun && mode === "direct" && (o.failures > 0 || crewFailed)) {
    console.log(chalk.red(`\nDry run finished with ${o.failures + (crewFailed ? 1 : 0)} problem(s); nothing was written.`));
    return 1;
  }
  if (o.failures > 0 || crewFailed) {
    const head = o.failures === 0
      ? crewStepsFailureLine(o.crew)
      : mode === "scripts" ? "\nOne or more installations failed. See the summary above."
      // The direct path counted its failed garden step as one more failed installation (kept).
      : `\n${o.failures + (mode === "direct" && crewFailed ? 1 : 0)} installation(s) failed. Check output above for details.`;
    console.log(chalk.red(head));
    // A failed host (say, Claude Code's plugin registration) need not stop Studio: say so when crew is ready.
    if (mode === "scripts" && !o.flags.dryRun && o.crewState === "ready" && !crewFailed && !o.crew.clusterFailed) console.log(`${chalk.green("Crew's prerequisite checks passed. Start Wicked Studio:")}\n${startStudioLines()}`);
    return 1;
  }
  // A failed cluster step the operator did not name stays exit 0, but the run is not done, whatever readiness says.
  if (o.crew.clusterFailed && !o.flags.dryRun) {
    console.log(chalk.yellow(CLUSTER_NOT_DONE_LINE));
    return 0;
  }
  console.log(doneLine(o.flags, o.pending, o.crewState));
  return 0;
}

/** A plugin's registration outcome in the same vocabulary the scripts report. */
function deliveryOf(result: InstallResult): string | undefined {
  switch (result.registration) {
    case "registered": return "registered";
    case "fallback": return "copied";
    case "manual": return "manual";
    case "planned": return "planned";
    default: return undefined;
  }
}

/**
 * The readiness check (src/readiness.ts) for what was just delivered, rendered as one line per
 * capability: `ready`, or `pending` with each unmet need's reason and remedy. Returns how many
 * REQUIRED capabilities are pending or unchecked. An unmet need never fails the install — the copy/registration
 * happened — but it is never reported as done either (EXP-01).
 */
export function renderReadiness(rows: CapabilityReadiness[], heading: string): number {
  if (rows.length === 0) return 0;
  console.log(chalk.bold(`\n${heading}`));
  for (const r of rows) {
    const tag = r.state === "ready" ? chalk.green("ready    ") : r.state === "unchecked" ? chalk.cyan("unchecked") : r.state === "n/a" ? chalk.dim("n/a      ") : chalk.yellow("pending  ");
    console.log(`  ${tag}  ${chalk.bold(r.productId)} — ${r.label}${r.neededFor ? chalk.dim(` (${r.neededFor})`) : r.optional && r.state !== "n/a" ? chalk.dim(" (optional)") : ""}`);
    for (const n of r.needs) {
      const mark = !n.met ? chalk.yellow("✗") : n.verified === false ? chalk.cyan("?") : chalk.green("✓");
      console.log(`             ${mark} ${n.need}: ${chalk.dim(n.detail)}`);
      if (!n.met && n.remedy) console.log(`               ${chalk.cyan("→")} ${n.remedy}`);
    }
  }
  return rows.filter((r) => !r.optional && (r.state === "pending" || r.state === "unchecked")).length;
}

/** Script slugs → registry `hosts`; `undefined` ⇒ every capability applies. */
function readinessFor(productIds: string[], hosts: string[] | undefined, flags: DispatchFlags, hookAdapter?: (host: string, productId: string) => boolean, hostsFor?: (productId: string) => string[]): CapabilityReadiness[] {
  const products = productIds.map((id) => getProduct(id)).filter((p): p is Product => p !== undefined);
  return preflight(products, { hosts, offline: flags.offline === true, probeOnly: flags.dryRun, hookAdapter, ...(hostsFor ? { hostsFor } : {}) });
}

interface Cell {
  plain: string;
  colored: string;
}

function cell(plain: string, color: (s: string) => string): Cell {
  return { plain, colored: color(plain) };
}

function statusCell(result: CliRunResult, productId: string): Cell {
  if (!result.present) return cell("n/a", chalk.dim);
  if (!result.parsed) return cell("error", chalk.red);
  const entry = result.entries.find((e) => e.productId === productId);
  if (!entry) return cell("-", chalk.dim);
  if (!entry.success) return cell("failed", chalk.red);
  if (entry.skipped) return cell("manual", chalk.yellow);
  // What was DELIVERED — registered with the host, or only copied. Readiness is reported below.
  if (entry.delivery === "registered") return cell("registered", chalk.green);
  if (entry.delivery === "copied") return cell("skills added", chalk.cyan);
  if (entry.delivery === "acquired") return cell("acquired", chalk.green);
  if (entry.delivery === "planned") return cell("planned", chalk.cyan);
  if (entry.delivery === "manual") return cell("manual", chalk.yellow);
  return cell("ok", chalk.green);
}

/**
 * What each grid word means (first-run P11: "copied" under every CLI read as if the product itself
 * had been copied into each agent). The tools themselves are installed once for the machine.
 */
export const GRID_LEGEND = "registered = the agent loads it as a plugin or MCP server · skills added = its skills were added to that agent · acquired = installed for the machine; the command-line tools are installed once, for every agent";

/** Render the product × CLI grid. Returns true when any run failed. */
export function renderSummary(results: CliRunResult[], productIds: string[]): boolean {
  const displayNameFor = (id: string): string => {
    for (const r of results) {
      const e = r.entries.find((x) => x.productId === id);
      if (e?.displayName) return e.displayName;
    }
    return getProduct(id)?.displayName ?? id;
  };

  const header: Cell[] = [cell("Product", chalk.bold), ...results.map((r) => cell(r.displayName, chalk.bold))];
  const rows: Cell[][] = [header];

  for (const id of productIds) {
    const row: Cell[] = [cell(displayNameFor(id), (s) => s)];
    for (const r of results) row.push(statusCell(r, id));
    rows.push(row);
  }

  const colCount = header.length;
  const widths: number[] = [];
  for (let c = 0; c < colCount; c += 1) {
    widths[c] = Math.max(...rows.map((row) => row[c].plain.length));
  }

  console.log(chalk.bold("\nSummary:"));
  for (const row of rows) {
    const line = row
      .map((c, i) => c.colored + " ".repeat(widths[i] - c.plain.length))
      .join("   ");
    console.log(`  ${line}`);
  }
  console.log(chalk.dim(`  ${GRID_LEGEND}`));

  // Per-CLI homes + failure diagnostics.
  const notes: string[] = [];
  for (const r of results) {
    if (!r.present) {
      notes.push(`${chalk.dim(r.displayName + ":")} not present (skipped)`);
    } else if (r.status !== 0 && !r.parsed) {
      notes.push(`${chalk.red(r.displayName + ":")} produced no parseable report (exit ${r.status ?? "?"})` + (r.rawTail ? `\n${chalk.dim("    " + r.rawTail.replace(/\n/g, "\n    "))}` : ""));
    } else if (!r.parsed) {
      notes.push(`${chalk.red(r.displayName + ":")} could not parse report output` + (r.rawTail ? `\n${chalk.dim("    " + r.rawTail.replace(/\n/g, "\n    "))}` : ""));
    } else if (r.home) {
      notes.push(`${chalk.dim(r.displayName + " home:")} ${r.home}`);
    }
    // A registered plugin's outcome is a sentence, not a copy count — surface it. A failure's
    // reason (and its fix) is surfaced too: the grid alone only says "failed".
    for (const e of r.entries) {
      // wicked-installer#100: a same-named skill dir moved aside is named with where it went, whatever the outcome.
      for (const a of (e.actions ?? []).filter((x) => x.kind === "collision-moved")) {
        notes.push(`${chalk.yellow(r.displayName + ":")} ${a.target ?? "?"}: ${a.detail ?? "moved to wicked-installer/kept-skills/"}`);
      }
      if (!e.success && e.message) {
        notes.push(`${chalk.red(`${e.displayName ?? e.productId} (${r.displayName}) failed:`)} ${e.message}`);
      } else if (getProduct(e.productId)?.type === "claude-plugin" && e.message) {
        // Script messages already start with "<display name>: "; do not say it twice.
        const name = e.displayName ?? e.productId;
        notes.push(`${chalk.dim(name + ":")} ${e.message.startsWith(`${name}: `) ? e.message.slice(name.length + 2) : e.message}`);
      }
    }
  }
  if (notes.length > 0) {
    console.log();
    for (const n of notes) console.log(`  ${n}`);
  }

  return results.some((r) => {
    if (!r.present) return false;      // exit 2 → CLI not present, not a failure
    if (r.status !== 0) return true;   // any nonzero exit is a failure
    if (!r.parsed) return true;        // no report ⇒ treat as failure
    return r.entries.some((e) => !e.success);
  });
}

function productIdsFromSelection(selection: UserSelection): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const p of [...selection.addedDeps, ...selection.products]) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      ids.push(p.id);
    }
  }
  return ids;
}

/** Where Studio opens on a default `wicked-crew serve` (crew's DEFAULT_DAEMON_PORT). */
export const STUDIO_URL = "http://127.0.0.1:7701";

/** Did the declared Crew prerequisite checks pass? Startup itself is not exercised. */
export type CrewState = "absent" | "ready" | "pending";

export function crewStateOf(productIds: string[], rows: CapabilityReadiness[]): CrewState {
  if (!productIds.includes("wicked-crew")) return "absent";
  return rows.some((r) => r.productId === "wicked-crew" && !r.optional && r.state !== "ready" && r.state !== "n/a") ? "pending" : "ready";
}

/** How to open Studio and what the first start still needs to verify. */
export function startStudioLines(): string {
  return `  ${chalk.bold("wicked-crew serve")}   ${chalk.dim("(or: npx wicked-crew serve)")}\n  If Crew is already running, let active jobs finish, then restart the service and verify its version.\n  Before committing or opening a pull request, check the matching Readiness rows.\n  First start may download Garden's Python packages. Check Crew's output for sync errors.\n  When Crew starts, open ${chalk.bold(STUDIO_URL)}`;
}

/**
 * The last thing the user reads (first-run C5). With crew installed it says exactly how to start
 * Studio, and never "Done!" while crew's own needs (uv, estate, a garden it can load) are pending.
 */
export function doneLine(flags: Pick<DispatchFlags, "dryRun">, pending: number, crew: CrewState = "absent"): string {
  if (flags.dryRun) return chalk.green("\nDry run complete — nothing was installed or written.");
  if (crew === "pending") {
    return chalk.yellow("\nInstalled. Some Crew requirements are pending or unchecked. See Readiness for the affected work. Once the startup requirements are met, start Wicked Studio:\n") + startStudioLines();
  }
  if (pending > 0) {
    const more = chalk.yellow(`\nInstalled. ${pending} required ${pending === 1 ? "capability is" : "capabilities are"} pending or unchecked. See Readiness above.`);
    return crew === "ready" ? `${more}\n${chalk.green("Crew's prerequisite checks passed. Start Wicked Studio:")}\n${startStudioLines()}` : more;
  }
  if (crew === "ready") return `${chalk.green("\nDone! Start Wicked Studio:")}\n${startStudioLines()}`;
  return chalk.green("\nDone! Start your coding agent to activate the installed tools.");
}

// ---------------------------------------------------------------------------
// Direct install (the `install <ids>` command, and the interactive path when
// the user selects zero CLIs). Honours --dry-run for every product: the plan
// is printed and nothing runs.
// ---------------------------------------------------------------------------

function installOptionsFrom(flags: DispatchFlags): InstallOptions {
  return {
    dryRun: flags.dryRun,
    sourceRoot: flags.sourceRoot,
    claudeHomes: flags.claudeHomes,
    log: (line) => console.log(chalk.dim(line)),
  };
}

async function installDirectly(products: Product[], flags: DispatchFlags) {
  const options = installOptionsFrom(flags);
  return runInstallPlan(products, async (product) => {
    console.log(`${chalk.cyan("→")} ${chalk.bold(product.displayName)}${flags.dryRun ? chalk.dim(" [dry-run]") : ""}`);
    const result = await installProduct(product, options);
    if (!result.success) {
      console.log(chalk.red(`  failed — ${result.message}`));
    } else if (result.planned) {
      // The plan lines were already printed through `log`.
    } else if (result.skipped) {
      console.log(chalk.yellow("  manual steps required"));
      if (product.install.instructions) console.log(chalk.dim(`  ${product.install.instructions}`));
    } else {
      console.log(chalk.green(`  done — ${result.message}`));
    }
    return result;
  });
}

/**
 * The direct path's only host is Claude Code, and only a plugin it REGISTERED (or plans to) is
 * delivered there: a failed registration or the unregistered bare-copy fallback is not (first-run C5).
 */
export function directHostsFor(results: Array<Pick<InstallResult, "productId" | "success" | "skipped" | "registration">>): (productId: string) => string[] {
  return (productId) => {
    if (getProduct(productId)?.type !== "claude-plugin") return ["claude"];
    const r = results.find((x) => x.productId === productId);
    return r && r.success && !r.skipped && (r.registration === "registered" || r.registration === "planned") ? ["claude"] : [];
  };
}

async function legacyInstall(selection: UserSelection, flags: DispatchFlags): Promise<void> {
  const all = [...selection.addedDeps, ...selection.products];
  try {
    validatePluginInputs(all, flags); // before the first dependency is installed
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
  if (!await prepareProducts(all.map((p) => p.id), flags)) process.exit(1);
  await prepareClaudePython(all, ["claude"], flags);
  console.log(chalk.bold(flags.dryRun
    ? "\nDry run (direct) — printing the plan; nothing will be installed or written.\n"
    : "\nInstalling (direct)...\n"));
  const { results, held, successful } = await installDirectly(all, flags);

  console.log(chalk.bold("\nSummary:"));
  for (const r of results) {
    const icon = r.skipped ? chalk.yellow("?") : !r.success ? chalk.red("✗") : r.planned ? chalk.cyan("·") : chalk.green("✓");
    console.log(`  ${icon} ${r.message}`);
  }

  for (const message of held) console.log(chalk.red(`  ✗ ${message}`));
  const failures = results.filter((r) => !r.success && !r.skipped);
  const manuals = results.filter((r) => r.skipped);

  if (manuals.length > 0) {
    console.log(chalk.yellow("\nManual installation required:"));
    for (const r of manuals) {
      const p = getProduct(r.productId);
      if (p?.install.instructions) {
        console.log(chalk.dim(`\n  ${p.displayName}:`));
        console.log(chalk.dim(`  ${p.install.instructions}`));
      }
    }
  }

  // The direct path registers plugins with Claude Code; every other product is machine-wide.
  const crewRun = crewSteps(successful, flags);
  const rows = readinessFor(successful, ["claude"], flags, undefined, directHostsFor(results));
  const pending = renderReadiness(rows, flags.dryRun ? "Readiness preflight (PATH probes only under --dry-run — nothing was installed):" : "Readiness (checked after install):");
  if (finishRun("legacy", { flags, failures: failures.length, crew: crewRun, pending, crewState: crewStateOf(successful, rows) }) !== 0) process.exit(1);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runInteractive(flags: DispatchFlags): Promise<void> {
  console.log(
    boxen(
      `${chalk.bold.cyan("wicked-*")} installer  ${chalk.dim(`v${VERSION}`)}\n` +
      chalk.dim("Registry-driven installer for the wicked-* AI developer ecosystem"),
      { padding: 1, borderColor: "cyan", borderStyle: "round" }
    )
  );

  // Registered CLIs = the install scripts shipped next to this one (§14 offer rule).
  const cliOptions: CliOption[] = discoverCliScripts(__dirname).map((script) => {
    const presence = detectCli(script.cli);
    return {
      cli: script.cli,
      displayName: presence.displayName,
      scriptPath: script.scriptPath,
      detected: presence.detected,
      binOnPath: presence.binOnPath,
      homeDetected: presence.homeDetected,
    };
  });

  const detected = cliOptions.filter((o) => o.detected);
  if (detected.length > 0) {
    console.log(chalk.dim(`\nDetected CLIs: ${detected.map((o) => chalk.white(o.displayName)).join(", ")}`));
  } else if (cliOptions.length > 0) {
    console.log(chalk.yellow("\nNo CLIs detected — you can still install (their homes will be created)."));
  } else {
    console.log(chalk.yellow("\nNo per-CLI install scripts found; will use the direct-install path."));
  }
  console.log();

  try {
    const mode = await promptSelectionMode();
    const selection = mode === "bundle" ? await promptBundle() : await promptCustom();
    const confirmed = await promptConfirm(selection);

    if (!confirmed) {
      console.log(chalk.dim("\nInstallation cancelled."));
      process.exit(0);
    }

    let selectedClis: CliOption[] = [];
    if (cliOptions.length > 0) {
      selectedClis = await promptClis(cliOptions);
    }

    if (selectedClis.length === 0) {
      // Zero CLIs selected (or none available) → legacy behavior.
      await legacyInstall(selection, { ...flags, interactive: true });
      return;
    }

    const productIds = productIdsFromSelection(selection);
    const code = await dispatchToClis(selectedClis, productIds, { ...flags, interactive: true });
    if (code !== 0) process.exit(code);
  } catch (err) {
    // Inquirer throws on Ctrl+C
    if (err instanceof Error && err.message.includes("force closed")) {
      console.log(chalk.dim("\nCancelled."));
      process.exit(0);
    }
    throw err;
  }
}

async function runList(): Promise<void> {
  const products = listProducts(true);
  console.log(chalk.bold("Available wicked-* products:\n"));
  for (const p of products) {
    const badge = (p.status === "design" || p.status === "retired") ? chalk.gray(` [${p.status}]`) :
                  p.status === "preview" ? chalk.yellow(` [${p.status}]`) :
                  p.status === "active" ? chalk.cyan(` [${p.status}]`) :
                  chalk.green(` [${p.status}]`);
    console.log(`  ${chalk.bold(p.id)}${badge}`);
    console.log(`  ${chalk.dim(p.description)}`);
    if (p.requires.length > 0) console.log(`  ${chalk.dim("requires:")} ${p.requires.join(", ")}`);
    console.log();
  }
}

async function runInstallDirect(productIds: string[], flags: DispatchFlags): Promise<void> {
  const { resolve } = await import("./resolver.js");
  const { selected, added, blocked, refused } = resolve(productIds);

  if (blocked.length > 0) {
    console.error(chalk.red(`Unknown products: ${blocked.join(", ")}`));
    process.exit(1);
  }
  if (refused.length > 0) {
    // A retired product is never installed; the message names what replaced it.
    for (const why of refused) console.error(chalk.red(why));
    process.exit(1);
  }
  try {
    validatePluginInputs([...added, ...selected], flags); // before the first dependency is installed
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }

  if (!await prepareProducts([...added, ...selected].map((p) => p.id), flags)) process.exit(1);

  if (added.length > 0) {
    console.log(chalk.cyan(`Adding required dependencies: ${added.map(p => p.displayName).join(", ")}\n`));
  }
  if (flags.dryRun) {
    console.log(chalk.cyan("Dry run — printing the plan; nothing will be installed or written.\n"));
  }

  const { results, held, successful } = await installDirectly([...added, ...selected], flags);
  for (const message of held) console.log(chalk.red(`  ✗ ${message}`));
  const failures = results.filter((r) => !r.success && !r.skipped);
  hostSkillsStep(results.filter((r) => r.success && !r.skipped).map((r) => r.productId), flags);
  const crewRun = crewSteps(successful, flags);
  const rows = readinessFor(successful, ["claude"], flags, undefined, directHostsFor(results));
  const pending = renderReadiness(
    rows,
    flags.dryRun ? "Readiness preflight (PATH probes only under --dry-run — nothing was installed):" : "Readiness (checked after install):",
  );

  if (finishRun("direct", { flags, failures: failures.length, crew: crewRun, pending, crewState: crewStateOf(successful, rows) }) !== 0) process.exit(1);
}

/** Worst-first: the aggregate across config dirs is the lowest-ranked state. */
const STATE_RANK: Record<RegistrationState, number> = { unreadable: 0, absent: 1, "copy-only": 2, partial: 3, registered: 4 };
const STATE_LABEL: Record<RegistrationState, string> = {
  registered: "registered",
  partial: "partially registered",
  "copy-only": "copy only (unregistered)",
  absent: "not installed",
  unreadable: "unreadable",
};

/**
 * Per active Claude config dir: is wicked-garden REGISTERED with Claude Code (marketplace entry
 * + install record + matching cache payload — registrationVerdict), partially registered, or
 * merely copied? Read from disk only: even `claude plugin list` writes <configDir>/.claude.json,
 * so status runs no `claude plugin` command. (CLI detection above runs `claude --version`, a
 * read-only probe verified to write nothing.) Returns the WORST state across the active dirs
 * (unreadable > absent > copy-only > partial > registered); the caller exits non-zero unless it
 * is `registered` — i.e. unless every active dir is registered.
 */
function renderPluginRegistration(flags: DispatchFlags): { worst: RegistrationState; anyBroken: boolean } | undefined {
  const garden = getProduct("wicked-garden");
  if (!garden || garden.type !== "claude-plugin") return undefined;
  const spec = claudePluginSpec(garden);
  const { dirs, origin } = resolveClaudeConfigDirs({ homeFlags: flags.claudeHomes });
  let worst: RegistrationState = "registered";
  // Broken in ANY dir (partial / unreadable) — tracked on its own: an absent dir ranks below a
  // partial one, so the worst-state label alone would hide the broken dir.
  let anyBroken = false;

  console.log(chalk.bold(`\nClaude Code plugin registration (${spec.pluginId}):`));
  console.log(chalk.dim(`  config dir(s) from ${describeOrigin(origin)}; registration read from disk — no \`claude plugin\` command is run`));

  for (const dir of dirs) {
    const reg = readRegistration(dir, spec);
    const verdict = registrationVerdict(reg);
    if (STATE_RANK[verdict.state] < STATE_RANK[worst]) worst = verdict.state;
    if (verdict.state === "partial" || verdict.state === "unreadable") anyBroken = true;
    console.log(`  ${chalk.bold(dir)}${existsSync(dir) ? "" : chalk.dim("  (does not exist)")}`);
    console.log(`    marketplace: ${reg.marketplace ? chalk.green(`${spec.marketplaceName} ← ${reg.marketplace.source}`) : chalk.dim("not registered")}`);
    console.log(`    installed:   ${reg.installed.length > 0 ? chalk.green(reg.installed.map((i) => `${i.version || "(no version)"} (${i.scope})`).join(", ")) : chalk.dim("not installed")}`);
    console.log(`    cache:       ${reg.cacheVersions.length > 0 ? reg.cacheVersions.join(", ") : chalk.dim("none")}  ${chalk.dim(cacheRoot(dir, spec))}`);
    if (reg.enabled !== undefined) console.log(`    enabled:     ${reg.enabled ? chalk.green("yes") : chalk.yellow("no")}  ${chalk.dim("settings.json enabledPlugins")}`);
    if (reg.bareCopy) {
      console.log(`    bare copy:   ${chalk.yellow(`${reg.bareCopy.path}${reg.bareCopy.version ? ` (v${reg.bareCopy.version})` : ""} — copy only (unregistered); Claude Code does not load it; left in place — 'wicked-installer cleanup-legacy' removes it (${LEGACY_CLEANUP_ISSUE})`)}`);
    }
    const state = verdict.state === "registered"
      ? chalk.green(`✓ ${describeVerdict(verdict)}`)
      : verdict.state === "partial"
        ? chalk.red(`✗ ${describeVerdict(verdict)}`)
        : verdict.state === "copy-only"
          ? chalk.yellow(`~ ${describeVerdict(verdict)}`)
          : verdict.state === "unreadable"
            ? chalk.red(`! ${describeVerdict(verdict)}`)
            : chalk.dim(`  ${describeVerdict(verdict)}`);
    console.log(`    state:       ${state}`);
  }

  // The pre-registration installer always copied into ~/.claude, which need not be an active
  // config dir at all — surface that copy so nobody mistakes it for an install.
  const defaultHome = join(homedir(), ".claude");
  if (!dirs.includes(defaultHome)) {
    const reg = readRegistration(defaultHome, spec);
    if (reg.bareCopy) {
      console.log(chalk.yellow(`  ${defaultHome} is not an active config dir but holds a bare copy at ${reg.bareCopy.path}${reg.bareCopy.version ? ` (v${reg.bareCopy.version})` : ""} — copy only (unregistered); Claude Code does not load it; left in place — 'wicked-installer cleanup-legacy' removes it (${LEGACY_CLEANUP_ISSUE})`));
    }
  }

  const label = STATE_LABEL[worst];
  const colored = worst === "registered" ? chalk.green(label) : worst === "copy-only" ? chalk.yellow(label) : chalk.red(label);
  console.log(`  overall:     ${colored} across ${dirs.length} config dir(s)${worst === "registered" ? "" : chalk.dim("  (Claude Code is registered only when every active config dir is)")}`);
  return { worst, anyBroken };
}

/**
 * wicked-garden on every NON-Claude host whose script is bundled and whose CLI is detected or
 * that holds an install marker (host-status.ts — read from disk, nothing spawned).
 */
function gardenOnOtherHosts(): HostProductStatus[] {
  const bundled = new Set(discoverCliScripts(__dirname).map((s) => s.cli));
  const out: HostProductStatus[] = [];
  for (const host of Object.keys(NON_CLAUDE_HOSTS)) {
    if (!bundled.has(host)) continue;
    const st = hostProductStatus("wicked-garden", host);
    if (!st) continue;
    if (!detectCli(host).detected && !existsSync(st.marker)) continue;
    out.push(st);
  }
  return out;
}

function renderOtherHosts(rows: HostProductStatus[]): void {
  if (rows.length === 0) return;
  console.log(chalk.bold("\nwicked-garden on other hosts (from each host's install marker + the files it names):"));
  const width = Math.max(...rows.map((r) => r.displayName.length));
  for (const r of rows) {
    const tag = r.state === "installed" ? chalk.green("✓ installed    ")
      : r.state === "broken" ? chalk.red("✗ broken       ")
      : r.state === "unreadable" ? chalk.red("! unreadable   ")
      : chalk.dim("  not installed");
    console.log(`  ${r.displayName.padEnd(width)}  ${tag}  ${chalk.dim(`${r.detail}  (${r.home})`)}`);
  }
}

async function runStatus(flags: DispatchFlags): Promise<void> {
  const { productInstallState } = await import("./detector.js");
  const products = listProducts(true);
  // wicked-garden is installed per HOST: a Claude Code plugin registration, or a Codex plugin /
  // copied skills recorded by that host's install script. One host is enough to be installed.
  const otherHosts = gardenOnOtherHosts();
  const gardenElsewhere = otherHosts.filter((h) => h.state === "installed").map((h) => h.displayName);

  const clis = detectClis();
  console.log(chalk.bold("Detected CLIs:"));
  console.log(chalk.dim("  The installer adds skills and MCP servers to these; Wicked Crew picks its own helpers, listed in Studio under Helpers."));
  if (clis.length === 0) {
    console.log(chalk.dim("  none detected"));
  } else {
    for (const c of clis) {
      if (c.unverified) {
        console.log(`  ${chalk.yellow("?")} ${c.displayName}${chalk.dim(` (could not verify: ${c.unverified})`)}`);
      } else {
        console.log(`  ${chalk.green("✓")} ${c.displayName}${c.version ? chalk.dim(` (${c.version})`) : ""}`);
      }
    }
  }

  console.log(chalk.bold("\nwicked-* products:"));
  const installedIds = new Set<string>();
  // Where garden really is (Claude Code registration + each other host's marker): its host-scoped
  // capabilities are checked only there, never for a host it is merely detectable on.
  const gardenHostSlugs: string[] = otherHosts.filter((h) => h.state === "installed").map((h) => h.host);
  for (const p of products) {
    // Same --claude-home target set as the registration section below, so the two agree.
    let state = productInstallState(p.id, new Set(), flags.claudeHomes);
    // garden: the Claude registration above, OR an install on another host.
    if (p.id === "wicked-garden" && state === "installed") gardenHostSlugs.push("claude");
    const onHosts = p.id === "wicked-garden" ? [...(state === "installed" ? ["Claude Code"] : []), ...gardenElsewhere] : [];
    if (onHosts.length > 0) state = "installed";
    const installed = state === "installed";
    if (installed) installedIds.add(p.id);
    // A `manual` product is not installed DIRECTLY — it arrives inside something else
    // (wicked-studio ships in wicked-crew). Both facts matter and neither replaces the other:
    // "is it here?" and "how would I get it?" are different questions, and until detection was
    // fixed this line could only ever answer the second, because `isProductInstalled` returned
    // false for every product it had not been taught about.
    const manual = p.install.type === "manual";
    // `unknown` = a PATH probe could not check. It is not a negative and must not read as one (#28).
    const statusIcon = installed
      ? chalk.green("✓ installed") + (manual ? chalk.dim(" (bundled)") : "")
      : state === "unknown"
        ? chalk.yellow("? could not verify")
      : manual
        ? chalk.yellow("~ manual")
        : chalk.dim("  not installed");
    const statusBadge = (p.status === "design" || p.status === "retired") ? chalk.gray(` [${p.status}]`) : "";
    console.log(`  ${statusIcon}  ${chalk.bold(p.id)}${statusBadge}${onHosts.length > 0 ? chalk.dim(`  (${onHosts.join(", ")})`) : ""}`);
  }

  // Capability readiness, for the hosts actually present: "installed"/"registered" above says
  // what is on disk; this says whether each capability can run here (EXP-01). Informational —
  // it never changes the exit code, which stays the registration verdict below.
  // Hosts = the install scripts whose CLI the picker would pre-check (binary on PATH or a home
  // with an identity marker, §11.2) — the same signal the interactive install uses.
  const hosts = discoverCliScripts(__dirname).filter((s) => detectCli(s.cli).detected).map((s) => s.cli);
  // Only what is installed: a capability of a product that is not here is not "ready" just
  // because its other needs (say, Python) are (first-run C5: "ready wicked-garden" before install).
  const notInstalled = listProducts(false).filter((p) => !installedIds.has(p.id) && Array.isArray(p.capabilities) && p.capabilities.length > 0);
  if (notInstalled.length > 0) console.log(chalk.dim(`\nCapabilities not checked (product not installed): ${notInstalled.map((p) => p.id).join(", ")}`));
  renderReadiness(
    preflight(listProducts(false).filter((p) => installedIds.has(p.id)), {
      hosts,
      offline: flags.offline === true,
      probeOnly: flags.dryRun,
      hostsFor: (productId) => (productId === "wicked-garden" ? gardenHostSlugs.filter((h) => hosts.includes(h)) : hosts),
      // Hook adapters a host's script recorded installing (Pi / OpenCode), read from its marker.
      hookAdapter: (host, productId) => (hostProductStatus(productId, host)?.hooks ?? 0) > 0,
    }),
    `Capability readiness (for detected CLIs: ${hosts.length > 0 ? hosts.join(", ") : "none"}):`,
  );

  const claude = renderPluginRegistration(flags);
  renderOtherHosts(otherHosts);
  if (claude === undefined) return;
  const aggregate = claude.worst;
  // Exit 1 when garden is installed on NO host, or when any host's install is broken (a
  // partial / unreadable Claude registration, or a host marker whose files are gone). A host it
  // was simply never installed on is not a failure.
  const claudeBroken = claude.anyBroken;
  const otherBroken = otherHosts.filter((h) => h.state === "broken" || h.state === "unreadable");
  const installedOn = [...(aggregate === "registered" ? ["Claude Code"] : []), ...gardenElsewhere];
  const verdict = installedOn.length === 0
    ? chalk.red("not installed on any host")
    : `${chalk.green(`installed on ${installedOn.join(", ")}`)}${claudeBroken || otherBroken.length > 0 ? chalk.red(`; broken on ${[...(claudeBroken ? ["Claude Code"] : []), ...otherBroken.map((h) => h.displayName)].join(", ")}`) : ""}`;
  console.log(`\n${chalk.bold("wicked-garden:")} ${verdict}${chalk.dim("  (status exits 1 when it is installed on no host, or broken on any)")}`);
  if (installedOn.length === 0 || claudeBroken || otherBroken.length > 0) process.exitCode = 1;
}

function printHelp(): void {
  console.log([
    `wicked-installer v${VERSION}`,
    "",
    "Usage:",
    "  wicked-installer                 Interactive install (pick products, then CLIs)",
    "  wicked-installer list            List available products",
    "  wicked-installer install <ids>   Install specific products (space-separated, direct)",
    "  wicked-installer pack <verb>     Third-party skill packs (add/remove/list/check)",
    "  wicked-installer mcp upsert|remove <key>  Write/remove one MCP server in your CLIs' MCP configs (`mcp --help`)",
    "  wicked-installer cleanup-legacy  Remove legacy unregistered wicked-garden copies whose ownership is proven",
    "  wicked-installer uninstall <ids...> | --all  Remove host integrations (--cli, --dry-run, --json, --<cli>-home)",
    "  wicked-installer status          Show detected CLIs, installed products, readiness, and where wicked-garden is installed (per host)",
    "  wicked-installer --version       Show version",
    "",
    "Flags:",
    "  --dry-run                        Print the exact plan (target dirs, commands); run nothing that writes",
    "  --claude-home <dir>              Claude Code config dir to register wicked-garden into (repeatable;",
    "                                   default: $CLAUDE_CONFIG_DIR, else ~/.claude)",
    "  --source-root <dir>              Register wicked-garden from the local checkout <dir>/wicked-garden instead of GitHub",
    "  --force                          Pass --force through to per-CLI install scripts (interactive path)",
    "  --offline                        Skip npm fallback and GitHub sign-in checks in readiness. Installation can still use the network.",
  ].join("\n"));
}

interface ParsedArgs {
  flags: DispatchFlags;
  positional: string[];
  error?: string;
}

/**
 * Flags with values (`--source-root <dir>`, `--claude-home <dir>`) must not leak their value
 * into the positional product ids; both `--flag value` and `--flag=value` are accepted.
 * Unknown flags are tolerated here (`pack` has its own parser and gets the raw argv tail).
 */
function parseArgs(argv: string[]): ParsedArgs {
  const flags: DispatchFlags = { dryRun: false, force: false, claudeHomes: [] };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const valueFor = (name: string): string | undefined => {
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1) || undefined;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) return undefined;
      i += 1;
      return next;
    };

    if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if (arg === "--offline") {
      flags.offline = true;
    } else if (arg === "--force") {
      flags.force = true;
    } else if (arg === "--source-root" || arg.startsWith("--source-root=")) {
      const value = valueFor("--source-root");
      if (!value) return { flags, positional, error: "--source-root requires a directory" };
      flags.sourceRoot = expandHome(value); // the same leading-~ expansion --claude-home gets
    } else if (arg === "--claude-home" || arg.startsWith("--claude-home=")) {
      const value = valueFor("--claude-home");
      if (!value) return { flags, positional, error: "--claude-home requires a directory" };
      flags.claudeHomes.push(value);
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  // `mcp` has its own grammar (repeatable --arg values may look like flags) and its own --help:
  // routed before the shared parser (INTERFACE.md §12.5).
  if (argv[0] === "mcp") {
    const { runMcpVerb } = await import("./mcp-verb.js");
    process.exit(await runMcpVerb(argv.slice(1)));
  }
  if (argv[0] === "uninstall") {
    const { runUninstallVerb } = await import("./uninstall-verb.js");
    process.exit(await runUninstallVerb(argv.slice(1)));
  }
  if (argv[0] === "cleanup-legacy") {
    const { runCleanupLegacy } = await import("./legacy-cleanup.js");
    process.exit(await runCleanupLegacy(argv.slice(1)));
  }

  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(VERSION);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const { flags, positional, error } = parseArgs(argv);
  if (error) {
    console.error(chalk.red(error));
    process.exit(1);
  }
  const cmd = positional[0];
  const rest = positional.slice(1);

  switch (cmd) {
    case "list":
      await runList();
      break;
    case "status":
      await runStatus(flags);
      break;
    case "install":
      if (rest.length === 0) {
        console.error(chalk.red("Specify at least one product id. Use 'list' to see options."));
        process.exit(1);
      }
      await runInstallDirect(rest, flags);
      break;
    case "pack": {
      // Third-party skill packs (the extension contract). Pass the RAW argv
      // tail (flags included) — pack has its own parser.
      const { runPack } = await import("./pack.js");
      const packIdx = argv.indexOf("pack");
      process.exit(await runPack(argv.slice(packIdx + 1)));
      break;
    }
    case undefined:
      await runInteractive(flags);
      break;
    default:
      // An unknown command never opens the install picker: the arguments it carried would be ignored.
      console.error(chalk.red(`Unknown command: ${cmd}`));
      printHelp();
      process.exit(1);
  }
}

/** True when this file is the process entrypoint (not imported for testing). */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch(err => {
    console.error(chalk.red("Error:"), err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
