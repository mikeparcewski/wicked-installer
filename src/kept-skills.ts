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
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";

export interface KeptAction {
  kind: "collision-moved";
  target: string;
  result: "ok";
  detail: string;
}

/** The kind of entry at `abs`, never following a link; undefined when nothing is there. */
function entryKind(abs: string): "dir" | "file" | "link" | "other" | undefined {
  try {
    const st = lstatSync(abs);
    return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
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
 * wicked-installer#117: keep a copy of a config entry a person customized (an MCP server's env, timeouts, other keys
 * the installer never writes) before a host CLI or this installer removes or rewrites it. Written exclusive-create (a
 * planted file or link at the name is never written through) with mode 0600, since an env can hold a secret, into the
 * same no-follow kept-skills dir. The kept path is printed on stderr at once and returned.
 */
export function keepCopy(home: string, name: string, what: string, text: string, now: Date = new Date()): string {
  const dir = keptSkillsDir(home);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  // One path segment inside kept-skills, whatever the entry's key holds (a separator, a leading dot, a Windows ':').
  const safe = name.replace(/[/\\:\0]/g, "_").replace(/^\./, "_");
  for (let n = 0; ; n++) {
    const kept = join(dir, n === 0 ? `${safe}-${stamp}` : `${safe}-${stamp}-${n}`);
    try {
      writeFileSync(kept, text, { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    console.error(`kept a copy of ${what} at ${kept}`);
    return kept;
  }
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

/** The marker entry fields this module reads: the skill dir names a product owns, their digests, and asset digests. */
export interface SkillRecord {
  skills?: unknown;
  skillDigests?: unknown;
  assetDigests?: unknown;
  [key: string]: unknown; // any marker entry shape is accepted; only these keys are read
}

/** What a marker entry says about one installed path: whether it records it, and the digest it had when written. */
interface Owned {
  recorded: boolean;
  digest: unknown;
}

/** A skill dir: recorded by name in `skills`, its digest in `skillDigests` (#100). */
function skillOwned(prior: SkillRecord | undefined, dest: string): Owned {
  const name = basename(dest);
  return {
    recorded: Array.isArray(prior?.skills) && prior.skills.includes(name),
    digest: (prior?.skillDigests as Record<string, unknown> | undefined)?.[name],
  };
}

/** The key an asset is recorded under: its path relative to the host home, with `/` separators. */
function assetKey(home: string, abs: string): string {
  return relative(home, abs).split(sep).join("/");
}

/** Any other installed file or dir (a hook adapter, wicked-installer#115): its digest in `assetDigests`. */
function assetOwned(prior: SkillRecord | undefined, home: string, dest: string): Owned {
  const digest = (prior?.assetDigests as Record<string, unknown> | undefined)?.[assetKey(home, dest)];
  return { recorded: digest !== undefined, digest };
}

/** A file's digest is the sha256 of its bytes; a dir's is dirDigest. Throws when it cannot be read. */
export function pathDigest(abs: string): string {
  const kind = entryKind(abs);
  if (kind === "dir") return dirDigest(abs);
  if (kind === "file") return createHash("sha256").update(readFileSync(abs)).digest("hex");
  throw new Error(`${abs}: not a regular file or directory`);
}

/** True only for a real file or dir whose record carries a digest it still has. */
function provablyOwn(dest: string, owned: Owned): boolean {
  if (!owned.recorded || typeof owned.digest !== "string") return false;
  try {
    return pathDigest(dest) === owned.digest;
  } catch {
    return false; // an unreadable or odd entry is not proof
  }
}

export type Retired =
  | { kind: "removed" }
  | { kind: "kept"; kept: string; action: KeptAction }
  | { kind: "planned"; note: string };

/**
 * Uninstall (wicked-installer#113, #115): a recorded path is deleted only while it is provably this product's unchanged
 * copy (the same provablyOwn check install uses). Anything else (edited since, or recorded without a digest) is moved
 * to kept-skills, printed on stderr at once, and returned as a `collision-moved` action. --dry-run changes nothing.
 * The caller has already checked `path` is a plain file or dir the marker records.
 */
function retire(home: string, path: string, owned: Owned, dryRun: boolean): Retired {
  const own = provablyOwn(path, owned);
  if (dryRun) return { kind: "planned", note: own ? `would remove ${path}` : `would move ${path} to wicked-installer/kept-skills/ (changed since installed, or recorded without a digest)` };
  if (own) {
    rmSync(path, { recursive: true });
    return { kind: "removed" };
  }
  const kept = keepAside(home, path);
  console.error(`kept ${path} at ${kept}`);
  return { kind: "kept", kept, action: { kind: "collision-moved", target: path, result: "ok", detail: `changed since installed, or recorded without a digest; moved to ${kept} instead of removed` } };
}

/** Uninstall of a recorded skill dir (#113). */
export function retireSkillDir(home: string, path: string, prior: SkillRecord | undefined, dryRun: boolean): Retired {
  return retire(home, path, skillOwned(prior, path), dryRun);
}

/** Uninstall of a recorded asset, a hook adapter file or dir (#115). */
export function retireAsset(home: string, path: string, prior: SkillRecord | undefined, dryRun: boolean): Retired {
  return retire(home, path, assetOwned(prior, home, path), dryRun);
}

/** One run's moves and written digests, per product. */
export class KeptSkills {
  private readonly moved = new Map<string, KeptAction[]>();
  private readonly written = new Map<string, Map<string, string>>();
  private readonly writtenAssets = new Map<string, Map<string, string>>();

  /**
   * Before something is written to `dest`: when an entry is there and it is not provably this product's unchanged copy
   * (see provablyOwn), move it aside and record the action. --dry-run moves nothing.
   */
  private keep(productId: string, home: string, dest: string, owned: Owned, noun: string, dryRun: boolean): void {
    if (dryRun || entryKind(dest) === undefined || provablyOwn(dest, owned)) return;
    const kept = keepAside(home, dest);
    // stdout stays pure for --json.
    console.error(`kept ${dest} at ${kept}`);
    const why = owned.recorded ? `a ${noun} this installer wrote that changed since (or was recorded without a digest)` : `a ${noun} this installer did not write`;
    const action: KeptAction = { kind: "collision-moved", target: dest, result: "ok", detail: `${why}; moved to ${kept} before the install` };
    this.moved.set(productId, [...(this.moved.get(productId) ?? []), action]);
  }

  /** A skill dir about to be copied to `dest`. `prior` is the product's marker entry (undefined: none or unreadable). */
  keepUnlessOwn(productId: string, home: string, dest: string, prior: SkillRecord | undefined, dryRun: boolean): void {
    this.keep(productId, home, dest, skillOwned(prior, dest), "skill dir", dryRun);
  }

  /** A hook adapter file or dir about to be written at `dest` (#115). */
  keepAssetUnlessOwn(productId: string, home: string, dest: string, prior: SkillRecord | undefined, dryRun: boolean): void {
    this.keep(productId, home, dest, assetOwned(prior, home, dest), "hook adapter", dryRun);
  }

  /** After a skill dir is written (and its SKILL.md name rewritten): remember its digest for the marker. */
  wrote(productId: string, dest: string, dryRun: boolean): void {
    if (dryRun) return;
    const map = this.written.get(productId) ?? new Map<string, string>();
    map.set(basename(dest), dirDigest(dest));
    this.written.set(productId, map);
  }

  /** After a hook adapter file or dir is written: remember its digest for the marker's `assetDigests` (#115). */
  wroteAsset(productId: string, home: string, dest: string, dryRun: boolean): void {
    if (dryRun) return;
    const map = this.writtenAssets.get(productId) ?? new Map<string, string>();
    map.set(assetKey(home, dest), pathDigest(dest));
    this.writtenAssets.set(productId, map);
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

  /** The marker's `assetDigests` spread: the adapters this run wrote, or nothing when it wrote none. */
  assetDigestsFor(productId: string): { assetDigests?: Record<string, string> } {
    const now = this.writtenAssets.get(productId);
    return now && now.size > 0 ? { assetDigests: Object.fromEntries(now) } : {};
  }

  /** Add this product's moves to its report, whatever the report's outcome. */
  attach<R extends { productId: string; actions?: unknown[] }>(report: R): R {
    const moved = this.moved.get(report.productId) ?? [];
    if (moved.length > 0) report.actions = [...(report.actions ?? []), ...moved];
    return report;
  }
}
