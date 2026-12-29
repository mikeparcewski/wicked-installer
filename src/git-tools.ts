/**
 * The tools a job needs around its repository, as three separate readiness needs: git (any repository),
 * git's name and email (a job that commits) and the GitHub CLI (pull requests only).
 *
 * Read-only: `git --version`, `git var` and `git config --get-regexp` write nothing and use no network.
 * `gh auth status` asks GitHub, so it does not run under --offline. Nothing at all runs under --dry-run.
 * No name, email, account, token or path from a tool's own output reaches a message.
 */
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { probeOnPath } from "./claude-plugin.js";
import { semverCompare } from "./crew-garden.js";
import type { NeedResult, PreflightOptions } from "./readiness.js";
import type { CapabilityNeed } from "./types.js";

export type GitToolNeed = Extract<CapabilityNeed, { kind: "git" | "git-identity" | "gh" }>;

export interface GitToolCtx {
  /** Crew's own PATH: the daemon and its engine start these tools by name. */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  offline: boolean;
  probeOnly: boolean;
  spawn: NonNullable<PreflightOptions["spawn"]>;
}

const NAME = 'git config --global user.name "Your Name"';
const EMAIL = 'git config --global user.email "you@example.com"';
/** git's words for an identity that is not configured (LC_ALL=C), as wicked-crew reads them. */
const IDENT_UNSET = /identity unknown|empty ident|auto-detection is disabled|unable to auto-detect|disallowed characters/i;

const has = (bin: string, ctx: GitToolCtx): boolean => probeOnPath(bin, ctx.env, ctx.platform).state === "found";

function installGit(ctx: GitToolCtx): string {
  if (ctx.platform === "darwin") return has("brew", ctx) ? "brew install git" : "xcode-select --install (and confirm the window that opens)";
  if (ctx.platform === "linux") return has("apt-get", ctx) ? "sudo apt-get update && sudo apt-get install git" : "install git with your distribution's package manager";
  return "install git from https://git-scm.com/downloads";
}

function updateGit(ctx: GitToolCtx): string {
  if (ctx.platform === "darwin" && has("brew", ctx)) return "check `command -v git` and `git --version`. Put the newer Git first on PATH or update it with Homebrew";
  return "select a newer Git on PATH using a trusted package source, then check `git --version`";
}

/** Avoid probing Apple's Git and Python launchers without their developer tools, including via symlinks. */
export function applePlaceholder(path: string, ctx: Pick<GitToolCtx, "platform" | "spawn">): boolean {
  if (ctx.platform !== "darwin") return false;
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    // The visible entry may have moved. Do not start an unresolved executable.
    return true;
  }
  const apple = [path, real].find((p) => p === "/usr/bin/git" || p === "/usr/bin/python3");
  if (!apple) return false;
  const tools = ctx.spawn("/usr/bin/xcode-select", ["-p"]);
  const dir = tools.stdout.trim();
  if (tools.status !== 0 || tools.error || !dir.startsWith("/") || /[\r\n]/.test(dir)) return true;
  try {
    const root = dir.endsWith(".app") ? join(dir, "Contents", "Developer") : dir;
    const binary = join(root, "usr", "bin", apple.endsWith("/git") ? "git" : "python3");
    if (!statSync(binary).isFile()) return true;
    accessSync(binary, fsConstants.X_OK);
    return false;
  } catch {
    return true;
  }
}

function checkGit(need: Extract<GitToolNeed, { kind: "git" }>, ctx: GitToolCtx): NeedResult & { command?: string } {
  const label = "git";
  const fail = (detail: string, remedy = installGit(ctx)): NeedResult => ({ need: label, met: false, detail, remedy });
  const git = probeOnPath("git", ctx.env, ctx.platform);
  if (git.state === "unknown") return { need: label, met: true, verified: false, detail: "Git lookup was inconclusive. Check PATH permissions" };
  if (git.state !== "found") return fail("not found on crew's PATH");
  if (ctx.probeOnly) return { need: label, met: true, verified: false, command: git.path, detail: "found on PATH, version unchecked under --dry-run" };
  if (applePlaceholder(git.path, ctx)) return fail(`${git.path} may be only Apple's placeholder. Could not verify developer tools`);
  const res = ctx.spawn(git.path, ["--version"], { LC_ALL: "C" });
  const found = /^git version (\d+\.\d+(?:\.\d+)?)(?:\.windows\.\d+)?(?: \(Apple Git-\d+\))?$/.exec(res.stdout.trim())?.[1];
  if (res.status === 0 && !res.error && !found) return { need: label, met: true, verified: false, detail: "could not confirm the Git version. Check `git --version` in this terminal" };
  if (res.status !== 0 || res.error || !found) {
    if (/bad .*config/i.test(res.stderr)) return fail("git stops at a mistake in one of its settings files", "run `git --version`; it names the file and line to correct");
    return ctx.platform === "darwin" && /license/i.test(res.stderr)
      ? fail(`git at ${git.path} does not run until Apple's Xcode license is accepted`, "open Xcode and review its license terms, or ask your administrator")
      : fail(`git at ${git.path} does not run`, "run `git --version` to see why, then reinstall git");
  }
  const version = /\.\d+\./.test(found) ? found : `${found}.0`;
  const notes: string[] = [];
  if ((semverCompare(version, need.mergeTree) ?? -1) < 0) notes.push(`merging a changed base branch can require Git ${need.mergeTree} or later. Crew can continue without that merge`);
  if ((semverCompare(version, need.apps) ?? -1) < 0) notes.push(`Wicked Apps need ${need.apps} or later`);
  if (notes.length) notes.push(updateGit(ctx));
  return { command: git.path, need: label, met: true, detail: [`git ${version} at ${git.path}`, ...notes].join(". ") };
}

function checkIdentity(bin: string | undefined, ctx: GitToolCtx): NeedResult {
  const label = "git name and email";
  if (!bin) return { need: label, met: false, detail: "not checked, because git itself is not usable yet", remedy: "fix git first (above), then run `npx wicked-installer status`" };
  if (ctx.probeOnly) return { need: label, met: true, verified: false, detail: "not read under --dry-run" };
  if (!ctx.home || ctx.env.GIT_DIR || ctx.env.GIT_WORK_TREE || existsSync(join(ctx.home, ".git"))) {
    return { need: label, met: true, verified: false, detail: "repository settings may be active. Check the commit identity in the intended repository" };
  }
  // From the home folder, as wicked-crew asks: a repository's own identity here says nothing about the next one.
  const ask = (args: string[]): ReturnType<GitToolCtx["spawn"]> => ctx.spawn(bin, ["-C", ctx.home, ...args], { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" });
  /** true = set, false = git says it is not, undefined = git could not answer. */
  const set = (which: string, extra: string[] = []): boolean | undefined => {
    const r = ask(["-c", "user.useConfigOnly=true", ...extra, "var", which]);
    if (r.status === 0 && !r.error) {
      // Match Crew's Git identity shape. Do not retain or print either field.
      const line = r.stdout.replace(/[\r\n]+$/, "");
      const end = line.lastIndexOf(">");
      const start = line.lastIndexOf("<", end);
      if (end < 0 || start < 0 || !line.slice(0, start).trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(line.slice(0, end))) return undefined;
      return true;
    }
    return !r.error && IDENT_UNSET.test(r.stderr) ? false : undefined;
  };
  const roles = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"];
  const states = roles.map((r) => set(r));
  if (states.every((s) => s === true)) {
    const transient = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "EMAIL"].some((key) => ctx.env[key] !== undefined);
    return { need: label, met: true, detail: transient
      ? "available in this terminal. A login service may use a different Git identity"
      : "both are set in the checked environment" };
  }
  if (states.includes(undefined)) return { need: label, met: true, verified: false, detail: "git could not read its settings; check the Git settings privately in the intended repository" };
  const rules = ask(["config", "--name-only", "--get-regexp", "^includeif\\."]);
  if (rules.error || (rules.status !== 0 && rules.status !== 1)) {
    return { need: label, met: true, verified: false, detail: "could not check for Git identity rules. Check your settings in the intended repository" };
  }
  if (rules.status === 0 && rules.stdout.trim() !== "") {
    return { need: label, met: true, verified: false, detail: "not set for every folder, but your git settings have rules for certain folders; check the identity privately in the intended repository" };
  }
  // Fill in one half to see whether the other is missing too.
  const names = roles.map((r) => set(r, ["-c", "user.email=check@example.invalid"]));
  const emails = roles.map((r) => set(r, ["-c", "user.name=check"]));
  if ([...names, ...emails].includes(undefined)) return { need: label, met: true, verified: false, detail: "could not verify the Git identity. Check the intended repository" };
  const name = names.includes(false);
  const email = emails.includes(false);
  if (!name && !email) return { need: label, met: true, verified: false, detail: "could not determine which Git identity setting is missing. Check the intended repository" };
  const both = name && email;
  return {
    need: label,
    met: false,
    detail: `${both ? "name and email are" : name ? "the name is" : "the email is"} not set, so a job stops when it commits`,
    remedy: `choose a commit identity for the intended repository. To set it for all your repositories, replace the examples in ${both ? `${NAME} && ${EMAIL}` : name ? NAME : EMAIL}`,
  };
}

function checkGh(ctx: GitToolCtx): NeedResult {
  const label = "GitHub CLI (gh), signed in";
  const gh = probeOnPath("gh", ctx.env, ctx.platform);
  if (gh.state === "unknown") return { need: label, met: true, verified: false, detail: "GitHub CLI lookup was inconclusive. Check PATH permissions" };
  if (gh.state !== "found") {
    const install = has("brew", ctx) ? "brew install gh" : ctx.platform === "linux" && has("apt-get", ctx) ? "sudo apt-get update && sudo apt-get install gh" : "install it from https://cli.github.com";
    return { need: label, met: false, detail: "gh was not found on crew's PATH; jobs can still keep their work on a local branch", remedy: `${install}, then gh auth login` };
  }
  if (ctx.offline || ctx.probeOnly) return { need: label, met: true, verified: false, detail: `found at ${gh.path}; the sign-in was not checked (${ctx.probeOnly ? "--dry-run" : "--offline"})` };
  const res = ctx.spawn(gh.path, ["auth", "status", "--hostname", "github.com"], { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "0", NO_COLOR: "1" });
  // Read here and dropped: it names accounts and scopes.
  const said = `${res.stdout}\n${res.stderr}`;
  const out = (detail: string, remedy = "gh auth login"): NeedResult => ({ need: label, met: false, detail, remedy });
  const token = ["GH_TOKEN", "GITHUB_TOKEN"].find((n) => (ctx.env[n] ?? "").trim() !== "");
  const wanted = (ctx.env.GH_ACCOUNT ?? "").trim();
  const unknown = (): NeedResult => ({ need: label, met: true, verified: false, detail: "GitHub sign-in could not be confirmed. Check `gh auth status` privately when online" });
  // Transport errors and unrecognized replies cannot establish an account or invalidate a token.
  if (res.error || res.status === null) return unknown();
  if (res.status !== 0 && /dial tcp|no such host|timeout|timed out|connection (?:refused|reset)|network is unreachable|proxy|x509|certificate|TLS|error connecting|HTTP (?!401)\d{3}|service unavailable|bad gateway|rate limit|\bEOF\b/i.test(said)) return unknown();
  if (/not logged in/i.test(said)) return out("nobody is signed in to github.com");
  if (res.status !== 0) {
    const errors = said.split(/\r?\n/).filter((line) => /\berror\b/i.test(line));
    if (errors.some((line) => !/\b401\b/.test(line))) return unknown();
    if (/\b401\b|is invalid/i.test(said)) return out("gh reports a problem with a saved sign-in", "review `gh auth status` privately, then sign in again if necessary");
    return unknown();
  }
  const names = [...said.matchAll(/Logged in to github\.com (?:account|as) (\S+)/g)].map((m) => m[1].toLowerCase());
  if (!names.length || /is invalid|Failed to log in/i.test(said)) return unknown();
  if (wanted !== "") {
    // A selected account and an overriding token can disagree. Do not infer the push identity.
    if (token && (names.length !== 1 || !names.includes(wanted.toLowerCase()))) return unknown();
    if (!names.includes(wanted.toLowerCase())) return out("another account is signed in, not the one in GH_ACCOUNT");
    if (!token) return { need: label, met: true, detail: "the selected GH_ACCOUNT is signed in here" };
  }
  return { need: label, met: true, detail: token ? `signed in through ${token} in this terminal. A login service may use different credentials` : "signed in to github.com in this environment" };
}

/** One check per preflight and product: the identity check reuses the git result, so a placeholder is never started. */
export function gitTools(ctx: GitToolCtx): (need: GitToolNeed) => NeedResult {
  let git: string | undefined;
  let uncertain = false;
  return (need) => {
    if (need.kind === "git") {
      const { command, ...result } = checkGit(need, ctx);
      git = command;
      uncertain = !command && result.verified === false;
      return result;
    }
    if (need.kind === "git-identity") {
      if (uncertain) return { need: "git name and email", met: true, verified: false, detail: "check Git first, then verify the commit identity" };
      return checkIdentity(git, ctx);
    }
    return checkGh(ctx);
  };
}
