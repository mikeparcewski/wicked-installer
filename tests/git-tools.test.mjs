// git-tools.test.mjs — git, git's name and email, and gh as three separate readiness levels.
//
// Fake executables on a PATH that holds nothing else, a throwaway HOME, no network. The tests never
// read this machine's git or gh settings. Requires `npm run build` first (CI builds before test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const { preflight, probePython } = await import("../dist/readiness.js");
const { crewStateOf, doneLine, renderReadiness } = await import("../dist/index.js");
const registry = JSON.parse(readFileSync(new URL("../registry.json", import.meta.url), "utf8"));
const registered = registry.products.find((p) => p.id === "wicked-crew");
const CREW = { ...registered, capabilities: registered.capabilities.filter((c) => c.id !== "daemon") };
const skip = process.platform === "win32" ? "fake executables are POSIX sh scripts" : false;

const UNKNOWN = "Author identity unknown\n\nfatal: no";
const NONE = `case "$*" in *user.email=*) echo '${UNKNOWN} name was given and auto-detection is disabled' >&2;; *) echo '${UNKNOWN} email was given and auto-detection is disabled' >&2;; esac; exit 128`;
const NO_NAME = `case "$*" in *user.name=*) echo 'x <secret@person.example> 1 +0000';; *) echo '${UNKNOWN} name was given and auto-detection is disabled' >&2; exit 128;; esac`;
const NO_EMAIL = `case "$*" in *user.email=*) echo 'Secret Person <x> 1 +0000';; *) echo '${UNKNOWN} email was given and auto-detection is disabled' >&2; exit 128;; esac`;
const BOTH = "echo 'Secret Person <secret@person.example> 1 +0000'";

function sandbox(t, dir = "bin") {
  const tmp = mkdtempSync(join(tmpdir(), "wicked-git-tools-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, dir);
  const home = join(tmp, "home dir");
  const log = join(tmp, "spawn.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home);
  const exe = (name, body, at = bin) => {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`, { mode: 0o755 });
    return join(at, name);
  };
  const git = (version, identity = BOTH, rules = "exit 1", at = bin) =>
    exe("git", `case "$*" in --version) echo "git version ${version}";; *--get-regexp*) ${rules};; *" var "*) ${identity};; *) exit 9;; esac`, at);
  const env = { PATH: bin, HOME: home };
  const check = (opts = {}) => {
    const rows = preflight([CREW], { env, platform: "linux", ...opts });
    const all = JSON.stringify(rows);
    assert.doesNotMatch(all, /[Ss]ecret|person\.example|octo-/, "no name, email or account reaches the result");
    const row = Object.fromEntries(rows.map((r) => [r.capability, { state: r.state, ...r.needs[0] }]));
    return { rows, git: row.repositories, id: row.commits, gh: row["pull-requests"] };
  };
  return { tmp, bin, home, env, exe, git, check, spawned: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

test("git missing: pending with the install command for each system; the identity check starts nothing", { skip }, (t) => {
  const sb = sandbox(t);
  const missing = (platform) => sb.check({ platform }).git;
  assert.equal(missing("linux").state, "pending");
  assert.match(missing("linux").remedy, /distribution's package manager/);
  assert.match(missing("darwin").remedy, /^xcode-select --install/);
  sb.exe("brew", "exit 9");
  assert.equal(missing("darwin").remedy, "brew install git");
  sb.exe("apt-get", "exit 9");
  assert.equal(missing("linux").remedy, "sudo apt-get update && sudo apt-get install git");
  const { id } = sb.check();
  assert.equal(id.state, "pending");
  assert.match(id.detail, /git itself is not usable/);
  assert.equal(sb.spawned(), "");
});

test("Apple's placeholder is never started and never ready; with the developer tools it is", { skip: skip || !existsSync("/usr/bin/git") }, (t) => {
  const sb = sandbox(t);
  sb.env.PATH = "/usr/bin";
  const tools = join(sb.tmp, "Developer Tools");
  let answer = { status: 2, stdout: "", stderr: "" };
  let run = [];
  const spawn = (bin, args) => {
    run.push([bin, ...args].join(" "));
    if (bin === "/usr/bin/xcode-select") return answer;
    if (bin === "/usr/bin/git") return { status: 0, stdout: args[0] === "--version" ? "git version 2.50.1 (Apple Git-155)\n" : "x <x> 1 +0000", stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
  const mac = () => { run = []; return sb.check({ platform: "darwin", spawn }); };
  const neverStarted = (r) => {
    assert.equal(r.git.state, "pending");
    assert.match(r.git.detail, /only Apple's placeholder/);
    assert.match(r.git.remedy, /^xcode-select --install/);
    assert.equal(r.id.state, "pending");
    assert.ok(!run.some((c) => c.startsWith("/usr/bin/git")), run.join("\n"));
  };
  neverStarted(mac());
  answer = { status: 0, stdout: `${tools}\n`, stderr: "" }; // a folder is selected, but git is not in it
  neverStarted(mac());
  const link = join(sb.tmp, "links");
  mkdirSync(link);
  symlinkSync("/usr/bin/git", join(link, "git"));
  sb.env.PATH = link;
  if (realpathSync("/usr/bin/git") === "/usr/bin/git") neverStarted(mac()); // reached through a link
  sb.env.PATH = "/usr/bin";
  sb.exe("git", "exit 9", join(tools, "usr", "bin"));
  assert.equal(mac().git.state, "ready");
  const app = join(sb.tmp, "Example.app");
  answer = { status: 0, stdout: app, stderr: "" };
  sb.exe("git", "exit 9", join(app, "Contents", "Developer", "usr", "bin"));
  assert.equal(mac().git.state, "ready");
  assert.equal(sb.check({ platform: "darwin", spawn, probeOnly: true }).git.state, "unchecked");
});

test("an unaccepted Xcode license is named", { skip }, (t) => {
  const sb = sandbox(t);
  sb.exe("git", "echo 'You have not agreed to the Xcode license agreements.' >&2; exit 69");
  const { git } = sb.check({ platform: "darwin" });
  assert.equal(git.state, "pending");
  assert.match(git.remedy, /review its license/);
  assert.doesNotMatch(git.remedy, /-license accept/);
});

test("Git version notes, vendor suffixes and broken commands", { skip }, (t) => {
  const sb = sandbox(t);
  const at = (version) => { sb.git(version); return sb.check().git; };
  for (const v of ["2.34.1", "2.37.9", "1.9.5"]) {
    assert.equal(at(v).state, "ready", v);
    assert.match(at(v).detail, /changed base branch.*2\.38\.0.*continue without that merge/);
  }
  assert.match(at("2.34.1").detail, /newer Git on PATH/);
  assert.equal(sb.check().id.state, "ready", "an old Git can still check identity");
  sb.exe("add-apt-repository", "exit 9");
  assert.doesNotMatch(at("2.34.1").detail, /ppa:|add-apt-repository/);
  assert.equal(at("2.38.0").state, "ready");
  assert.doesNotMatch(at("2.38.0").detail, /changed base branch/);
  assert.match(at("2.43.0").detail, /Wicked Apps need 2\.45\.1/);
  for (const v of ["2.45.1", "2.50.1 (Apple Git-155)", "2.51.0.windows.1", "3.0"]) {
    assert.equal(at(v).state, "ready", v);
    assert.doesNotMatch(at(v).detail, /Apps/, v);
  }
  for (const body of ["echo nonsense", "echo git version unknown", "echo git version 2.38.0-rc1", "echo git version 2.45.1.unknown"]) {
    sb.exe("git", body);
    assert.equal(sb.check().git.state, "unchecked", body);
  }
  for (const body of ["exit 127", "exit 126"]) {
    sb.exe("git", body);
    const { git, id } = sb.check();
    assert.equal(git.state, "pending", body);
    assert.match(git.detail, /does not run/);
    assert.equal(id.state, "pending");
  }
  chmodSync(join(sb.bin, "git"), 0o644);
  assert.match(sb.check().git.detail, /not found/, "a file that cannot be executed is no git");
});

test("git's name and email: which one is missing, without printing the other", { skip }, (t) => {
  const sb = sandbox(t);
  const id = (identity, rules) => { sb.git("2.50.1", identity, rules); return sb.check().id; };
  assert.equal(id(BOTH).state, "ready");
  sb.env.GIT_DIR = "/private/project";
  assert.equal(id(BOTH).state, "unchecked");
  delete sb.env.GIT_DIR;
  sb.env.GIT_CONFIG_GLOBAL = "/private/terminal-only";
  assert.match(id(BOTH).detail, /login service/);
  delete sb.env.GIT_CONFIG_GLOBAL;
  const none = id(NONE);
  assert.equal(none.state, "pending");
  assert.match(none.detail, /name and email are not set/);
  assert.match(none.remedy, /user\.name .* && .*user\.email/);
  assert.match(id(NO_NAME).detail, /the name is not set/);
  assert.doesNotMatch(id(NO_NAME).remedy, /user\.email/);
  assert.match(id(NO_EMAIL).detail, /the email is not set/);
  assert.doesNotMatch(id(NO_EMAIL).remedy, /user\.name/);
  const rules = id(NONE, "echo 'includeif.gitdir:/secret/folder/.path'");
  assert.equal(rules.state, "unchecked", "an identity for certain folders is neither ready nor missing");
  assert.match(rules.detail, /rules for certain folders/);
  const broken = id("echo 'fatal: bad config line 1 in file /secret/.gitconfig' >&2; exit 128");
  assert.equal(broken.state, "unchecked");
  assert.doesNotMatch(sb.spawned(), /config (--global|user|--add|--unset)/, "git's settings are only read");
});

test("a real git agrees, from the home folder and with an isolated configuration", { skip }, (t) => {
  const real = (process.env.PATH ?? "").split(":").map((d) => join(d, "git")).find((p) => p !== "/usr/bin/git" && existsSync(p)) ?? (process.platform === "darwin" ? undefined : "/usr/bin/git");
  if (!real || !existsSync(real)) return t.skip("no git besides a possible Apple placeholder");
  const sb = sandbox(t);
  symlinkSync(real, join(sb.bin, "git"));
  sb.env.GIT_CONFIG_NOSYSTEM = "1";
  if (sb.check().git.state !== "ready") return t.skip("git here is older than crew needs");
  const config = (text) => { writeFileSync(join(sb.home, ".gitconfig"), text); const before = readFileSync(join(sb.home, ".gitconfig"), "utf8"); const r = sb.check().id; assert.equal(readFileSync(join(sb.home, ".gitconfig"), "utf8"), before); return r; };
  assert.match(sb.check().id.detail, /name and email are not set/);
  assert.match(config("[user]\n\tname = Secret Person\n").detail, /the email is not set/);
  assert.match(config("[user]\n\temail = secret@person.example\n").detail, /the name is not set/);
  assert.equal(config("[user]\n\tname = Secret Person\n\temail = secret@person.example\n").state, "ready");
  writeFileSync(join(sb.home, "work.inc"), "[user]\n\tname = Secret Person\n\temail = secret@person.example\n");
  assert.equal(config('[includeIf "gitdir:~/work/"]\n\tpath = work.inc\n').state, "unchecked");
  assert.equal(config("[include]\n\tpath = work.inc\n").state, "ready", "a plain include counts");
  config("[user\n");
  assert.equal(sb.check().git.state, "pending", "git does not run at all with a damaged settings file");
  assert.match(sb.check().git.remedy, /names the file and line/);
  // An identity that only the current repository has must not count.
  const repo = join(sb.tmp, "repo");
  const git = (...a) => spawnSync(real, a, { env: { ...sb.env, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  rmSync(join(sb.home, ".gitconfig"));
  assert.equal(git("init", "-q", repo).status, 0);
  git("-C", repo, "config", "user.name", "Secret Person");
  git("-C", repo, "config", "user.email", "secret@person.example");
  const cwd = process.cwd();
  try { process.chdir(repo); assert.equal(sb.check().id.state, "pending"); } finally { process.chdir(cwd); }
});

const ONE = "github.com\n  - Logged in to github.com account octo-one (keyring)\n  - Token: gho_secret";
const TWO = `${ONE}\n  - Active account: true\n\n  - Logged in to github.com account octo-two (keyring)`;

test("gh: missing, signed out, signed in, two accounts, expired, unreachable", { skip }, (t) => {
  const sb = sandbox(t);
  sb.git("2.50.1");
  assert.equal(sb.check().gh.state, "pending");
  assert.match(sb.check().gh.remedy, /https:\/\/cli\.github\.com, then gh auth login/);
  sb.exe("brew", "exit 9");
  assert.equal(sb.check({ platform: "darwin" }).gh.remedy, "brew install gh, then gh auth login");
  const gh = (text, code = 0) => {
    // Keep a literal EOF diagnostic in the reply and avoid consulting the host shell for cat.
    const quoted = "'" + text.replaceAll("'", "'\\''") + "'";
    sb.exe("gh", "printf '%s\\n' " + quoted + "\nexit " + code);
    return sb.check().gh;
  };
  assert.equal(gh("You are not logged into any GitHub hosts. To log in, run: gh auth login", 1).state, "pending");
  assert.match(sb.check().gh.detail, /nobody is signed in/);
  assert.equal(gh(ONE).state, "ready");
  assert.equal(gh(ONE.replace("octo-one", "proxy-example")).state, "ready", "account names are not transport errors");
  assert.equal(gh(TWO).state, "ready");
  sb.env.GH_ACCOUNT = "Octo-Two";
  assert.equal(gh(TWO).state, "ready");
  assert.equal(gh(ONE).state, "pending");
  assert.match(sb.check().gh.detail, /not the one in GH_ACCOUNT/);
  delete sb.env.GH_ACCOUNT;
  const refused = "github.com\n  X Failed to log in to github.com account octo-two (keyring)\n  - The token in keyring is invalid.";
  assert.equal(gh(`${ONE}\n${refused}`, 1).state, "pending");
  assert.equal(gh(`${refused}\n  - Error: Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host`, 1).state, "unchecked", "gh says invalid when it only has no network");
  assert.equal(gh(refused + "\n  - Error: HTTP 401", 1).state, "pending");
  for (const error of ["HTTP 503", "rate limit exceeded", "error connecting", "proxy authentication required", "TLS handshake", "EOF", "Error: unknown error"]) {
    assert.equal(gh(refused + "\n" + error, 1).state, "unchecked");
  }
  assert.equal(gh("something new", 4).state, "unchecked");
  assert.equal(gh("unrecognized success", 0).state, "unchecked");
  sb.env.GH_ACCOUNT = "Octo-One";
  assert.equal(gh(ONE + "\nconnection refused", 1).state, "unchecked");
  assert.equal(gh("unrecognized success", 0).state, "unchecked");
  sb.env.GH_TOKEN = "secret-token";
  assert.equal(gh(TWO).state, "unchecked", "a token and two listed accounts cannot establish a selected login");
  delete sb.env.GH_TOKEN;
  delete sb.env.GH_ACCOUNT;
  sb.env.GH_TOKEN = "secret-token";
  assert.match(gh(ONE).detail, /through GH_TOKEN in this terminal.*login service may use different credentials/);
});

test("--dry-run starts nothing; --offline never starts gh", { skip }, (t) => {
  const sb = sandbox(t);
  sb.git("1.0.0", NONE);
  sb.exe("gh", "exit 1");
  const plan = sb.check({ probeOnly: true, offline: true });
  assert.deepEqual([plan.git.state, plan.id.state, plan.gh.state], ["unchecked", "unchecked", "unchecked"]);
  assert.equal(sb.spawned(), "");
  sb.git("2.50.1");
  const off = sb.check({ offline: true });
  assert.deepEqual([off.git.state, off.id.state, off.gh.state], ["ready", "ready", "unchecked"]);
  assert.match(off.gh.detail, /--offline/);
  assert.doesNotMatch(sb.spawned(), /^gh /m);
});

test("paths with spaces, and the PATH a login service was given", { skip }, (t) => {
  const sb = sandbox(t, join("my tools", "bin"));
  sb.git("2.50.1");
  assert.equal(sb.check().git.state, "ready");
  assert.equal(sb.check().id.state, "ready");
  // The service's PATH has no such folder: the same computer, judged for that PATH.
  sb.env.PATH = join(sb.tmp, "service-bin");
  mkdirSync(sb.env.PATH);
  assert.equal(sb.check().git.state, "pending");
});

test("only git changes whether crew counts as ready, and the three levels are printed", { skip }, (t) => {
  const sb = sandbox(t);
  sb.git("2.50.1", NONE);
  const lines = [];
  const orig = console.log;
  const show = (rows) => { lines.length = 0; console.log = (s) => lines.push(s); try { return renderReadiness(rows, "Readiness"); } finally { console.log = orig; } };
  const { rows } = sb.check();
  assert.equal(show(rows), 0, "a missing name, email or gh is not a required gap");
  assert.equal(crewStateOf(["wicked-crew"], rows), "ready");
  assert.match(doneLine({ dryRun: false }, 0, "ready"), /Done!/);
  const text = lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  for (const level of ["repositories (needed to add and work on a repository)", "commits (needed when a job commits)", "GitHub pull requests (only needed for pull requests)"]) assert.ok(text.includes(level), text);
  assert.doesNotMatch(text, /\(optional\)/);
  rmSync(join(sb.bin, "git"));
  const none = sb.check().rows;
  assert.equal(show(none), 1);
  assert.equal(crewStateOf(["wicked-crew"], none), "pending");
});

test("Git identity asks for both roles in English and gh cannot prompt", { skip }, (t) => {
  const sb = sandbox(t);
  sb.git("2.34.1");
  sb.exe("gh", "exit 9");
  const roles = [];
  let githubCalls = 0;
  const { git, id, gh } = sb.check({ spawn: (bin, args, env) => {
    if (bin.endsWith("/gh")) {
      githubCalls++;
      assert.equal(env.GH_PROMPT_DISABLED, "1");
      assert.deepEqual(args, ["auth", "status", "--hostname", "github.com"]);
      return { status: 0, stdout: ONE, stderr: "" };
    }
    assert.equal(env.LC_ALL, "C");
    if (args[0] === "--version") return { status: 0, stdout: "git version 2.34.1", stderr: "" };
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.deepEqual(args.slice(0, -1), ["-C", sb.home, "-c", "user.useConfigOnly=true", "var"]);
    roles.push(args.at(-1));
    return { status: 0, stdout: "Secret Person <secret@person.example> 1 +0000", stderr: "" };
  } });
  assert.deepEqual(roles.sort(), ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]);
  assert.equal(githubCalls, 1);
  assert.deepEqual([git.state, id.state, gh.state], ["ready", "ready", "ready"]);
});

test("Git printing a version cannot hide a failure or timeout", { skip }, (t) => {
  const sb = sandbox(t);
  sb.git("2.45.1");
  for (const failure of [{ status: 1 }, { status: null, error: "timeout" }, { status: 0, error: "timeout" }]) {
    const calls = [];
    const rows = sb.check({ spawn: (_bin, args) => {
      calls.push(args);
      return { ...failure, stdout: "git version 2.45.1", stderr: "private-marker" };
    } });
    assert.deepEqual(calls, [["--version"]]);
    assert.equal(rows.git.state, "pending");
    assert.doesNotMatch(JSON.stringify(rows), /private-marker/);
  }
});

test("Apple Python launcher is skipped without developer tools, including via a link", { skip: skip || !existsSync("/usr/bin/python3") }, (t) => {
  if (realpathSync("/usr/bin/python3") !== "/usr/bin/python3") return t.skip("different system Python");
  const sb = sandbox(t);
  symlinkSync("/usr/bin/python3", join(sb.bin, "python3"));
  const calls = [];
  const spawn = (bin, args) => {
    calls.push([bin, ...args]);
    return { status: 1, stdout: "", stderr: "" };
  };
  const options = { env: sb.env, platform: "darwin", spawn };
  assert.equal(probePython("3.10", { ...options, probeOnly: true }).verified, false);
  assert.deepEqual(calls, []);
  assert.equal(probePython("3.10", options).met, false);
  assert.deepEqual(calls, [["/usr/bin/xcode-select", "-p"]]);
});
