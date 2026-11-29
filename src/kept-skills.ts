/**
 * wicked-installer#100 (DES B, from installer#87): the one move the Codex, OpenCode, Pi and Antigravity scripts share.
 * An existing skill dir is never overwritten or deleted unless it is provably the installer's own, unchanged copy: the
 * product's marker records its name AND the digest it had when written (`skillDigests`, as Claude's installer#104
 * check). Anything else (a person's own dir, the installer's copy edited since, or a record from before digests) is
 * moved to `<host home>/wicked-installer/kept-skills/<name>-<stamp>` (one rename on the same volume), then the skill
 * installs. Each move becomes a `collision-moved` action naming the kept path, attached to the product's report
 * whatever its outcome (success, failure or the catch branch), and printed on stderr at once, so a run that dies before
 * any report still says where the dir went.
 *
 * Dependency-free (node: builtins only), so each script stays self-contained (INTERFACE.md §15). Claude Code's script
 * keeps its own move (it also covers --force ownership transfer) but uses this module's digest (installer#104).
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

export interface KeptAction {
  kind: "collision-moved";
  target: string;
  result: "ok";
  detail: string;
}

/** The kind of entry at `abs`, never following a link; undefined when nothing is there. */
function entryKind(abs: string): "dir" | "link" | "other" | undefined {
  try {
    const st = lstatSync(abs);
    return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Each segment of `<home>/wicked-installer/kept-skills` must be a real directory (created when absent): a planted link
 * there is refused, so a person's dir never moves through it (installer#101).
 */
function keptSkillsDir(home: string): string {
  let at = home;
  for (const seg of ["wicked-installer", "kept-skills"]) {
    at = join(at, seg);
    let kind = entryKind(at);
    if (kind === undefined) {
      mkdirSync(at);
      kind = entryKind(at);
    }
    if (kind !== "dir") throw new Error(`cannot keep a skill dir aside: ${at} is ${kind === "link" ? "a symlink" : "not a directory"}; the skill dir was left where it is`);
  }
  return at;
}

/** Move `dest` into kept-skills under a fresh name and return where it went. */
export function keepAside(home: string, dest: string, now: Date = new Date()): string {
  const dir = keptSkillsDir(home);
  // No ':' or '.' in the name: Windows refuses ':' in a path segment.
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let kept = join(dir, `${basename(dest)}-${stamp}`);
  for (let n = 1; entryKind(kept) !== undefined; n++) kept = join(dir, `${basename(dest)}-${stamp}-${n}`);
  renameSync(dest, kept);
  return kept;
}

/**
 * installer#104's digest of a skill dir as it is on disk, shared by every host script (Claude's dirDigest wraps it):
 * sorted relative paths, each file's bytes, and any link (its target) or other entry, walked no-follow. Throws when
 * the dir cannot be read.
 */
export function dirDigest(abs: string): string {
  const hash = createHash("sha256");
  const walk = (at: string, rel: string): void => {
    const entries = readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(at, entry.name);
      const r = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) hash.update(`l\0${r}\0${readlinkSync(full)}\0`);
      else if (entry.isDirectory()) {
        hash.update(`d\0${r}\0`);
        walk(full, r);
      } else if (entry.isFile()) hash.update(`f\0${r}\0${createHash("sha256").update(readFileSync(full)).digest("hex")}\0`);
      else hash.update(`o\0${r}\0`);
    }
  };
  walk(abs, "");
  return hash.digest("hex");
}

/** The marker entry fields this module reads: the skill dir names a product owns and their digests as written. */
export interface SkillRecord {
  skills?: unknown;
  skillDigests?: unknown;
  [key: string]: unknown; // any marker entry shape is accepted; only these two keys are read
}

/** True only for a real dir whose name `prior` records and whose digest still matches the recorded one. */
function provablyOwn(dest: string, prior: SkillRecord | undefined): boolean {
  const name = basename(dest);
  if (!Array.isArray(prior?.skills) || !prior.skills.includes(name)) return false;
  const want = (prior.skillDigests as Record<string, unknown> | undefined)?.[name];
  if (typeof want !== "string" || entryKind(dest) !== "dir") return false;
  try {
    return dirDigest(dest) === want;
  } catch {
    return false; // an unreadable dir is not proof
  }
}

export type Retired =
  | { kind: "removed" }
  | { kind: "kept"; kept: string; action: KeptAction }
  | { kind: "planned"; note: string };

/**
 * wicked-installer#113, uninstall: a recorded skill dir is deleted only while it is provably this product's unchanged
 * copy (the same provablyOwn check install uses). Anything else (edited since, or recorded without a digest) is moved
 * to kept-skills, printed on stderr at once, and returned as a `collision-moved` action. --dry-run changes nothing.
 * The caller has already checked `path` is a plain recorded dir under the host's skills dir.
 */
export function retireSkillDir(home: string, path: string, prior: SkillRecord | undefined, dryRun: boolean): Retired {
  const own = provablyOwn(path, prior);
  if (dryRun) return { kind: "planned", note: own ? `would remove ${path}` : `would move ${path} to wicked-installer/kept-skills/ (changed since installed, or recorded without a digest)` };
  if (own) {
    rmSync(path, { recursive: true });
    return { kind: "removed" };
  }
  const kept = keepAside(home, path);
  console.error(`kept ${path} at ${kept}`);
  return { kind: "kept", kept, action: { kind: "collision-moved", target: path, result: "ok", detail: `changed since installed, or recorded without a digest; moved to ${kept} instead of removed` } };
}

/** One run's moves and written digests, per product. */
export class KeptSkills {
  private readonly moved = new Map<string, KeptAction[]>();
  private readonly written = new Map<string, Map<string, string>>();

  /**
   * Before a skill is copied to `dest`: when something is there and it is not provably this product's unchanged copy
   * (see provablyOwn), move it aside and record the action. `prior` is the product's entry in the host's marker
   * (undefined when there is none or it is unreadable). --dry-run moves nothing.
   */
  keepUnlessOwn(productId: string, home: string, dest: string, prior: SkillRecord | undefined, dryRun: boolean): void {
    if (dryRun || entryKind(dest) === undefined || provablyOwn(dest, prior)) return;
    const recorded = Array.isArray(prior?.skills) && prior.skills.includes(basename(dest));
    const kept = keepAside(home, dest);
    // stdout stays pure for --json.
    console.error(`kept ${dest} at ${kept}`);
    const why = recorded ? "a skill dir this installer wrote that changed since (or was recorded without a digest)" : "a skill dir this installer did not write";
    const action: KeptAction = { kind: "collision-moved", target: dest, result: "ok", detail: `${why}; moved to ${kept} before the install` };
    this.moved.set(productId, [...(this.moved.get(productId) ?? []), action]);
  }

  /** After a skill dir is written (and its SKILL.md name rewritten): remember its digest for the marker. */
  wrote(productId: string, dest: string, dryRun: boolean): void {
    if (dryRun) return;
    const map = this.written.get(productId) ?? new Map<string, string>();
    map.set(basename(dest), dirDigest(dest));
    this.written.set(productId, map);
  }

  /**
   * The marker's `skillDigests` for the skill dir `names` a product's entry records: this run's digest where it wrote
   * the dir, else the prior entry's (a dir it still owns but did not rewrite). A name with neither gets none, so the
   * next run keeps that dir aside rather than replace it.
   */
  digestsFor(productId: string, names: readonly string[], prior?: SkillRecord): Record<string, string> {
    const now = this.written.get(productId);
    const before = (prior?.skillDigests ?? {}) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const name of names) {
      const d = now?.get(name) ?? before[name];
      if (typeof d === "string") out[name] = d;
    }
    return out;
  }

  /** Add this product's moves to its report, whatever the report's outcome. */
  attach<R extends { productId: string; actions?: unknown[] }>(report: R): R {
    const moved = this.moved.get(report.productId) ?? [];
    if (moved.length > 0) report.actions = [...(report.actions ?? []), ...moved];
    return report;
  }
}
