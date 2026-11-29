/**
 * wicked-installer#100 (DES B, from installer#87): the one move the Codex, OpenCode, Pi and Antigravity scripts share.
 * An existing skill dir the installer's marker does not record for the product is never overwritten or deleted: it is
 * moved to `<host home>/wicked-installer/kept-skills/<name>-<stamp>` (one rename on the same volume), then the skill
 * installs. Each move becomes a `collision-moved` action naming the kept path, attached to the product's report
 * whatever its outcome (success, failure or the catch branch), and printed on stderr at once, so a run that dies before
 * any report still says where the dir went.
 *
 * Dependency-free (node: builtins only), so each script stays self-contained (INTERFACE.md §15). Claude Code's script
 * keeps its own copy, which also judges recorded dirs by digest (installer#104).
 */
import { lstatSync, mkdirSync, renameSync } from "node:fs";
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

/** One run's moves, per product. */
export class KeptSkills {
  private readonly moved = new Map<string, KeptAction[]>();

  /**
   * Before a skill is copied to `dest`: when something is there and `recorded` (this product's skill dir names in the
   * host's marker) does not name it, move it aside and record the action. --dry-run moves nothing.
   */
  keepUnrecorded(productId: string, home: string, dest: string, recorded: unknown, dryRun: boolean): void {
    if (dryRun || entryKind(dest) === undefined) return;
    if (Array.isArray(recorded) && recorded.includes(basename(dest))) return;
    const kept = keepAside(home, dest);
    // stdout stays pure for --json.
    console.error(`kept ${dest} at ${kept}`);
    const action: KeptAction = { kind: "collision-moved", target: dest, result: "ok", detail: `a skill dir this installer did not write; moved to ${kept} before the install` };
    this.moved.set(productId, [...(this.moved.get(productId) ?? []), action]);
  }

  /** Add this product's moves to its report, whatever the report's outcome. */
  attach<R extends { productId: string; actions?: unknown[] }>(report: R): R {
    const moved = this.moved.get(report.productId) ?? [];
    if (moved.length > 0) report.actions = [...(report.actions ?? []), ...moved];
    return report;
  }
}
