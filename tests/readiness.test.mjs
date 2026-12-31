// readiness.test.mjs — "copied" / "registered" is not "ready" (EXP-01).
//
// The readiness check (dist/readiness.js) answers, per capability, whether what was delivered can
// RUN here: the launcher on PATH and its self-check, a Python 3 at the floor, the backend binary.
// An `npx` fallback is never counted as ready — it resolves at first use and fails offline.
// Every case runs against fake executables on a PATH that holds nothing else, with HOME set to
// a throwaway directory. Requires `npm run build` first (CI builds before test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { preflight, versionAtLeast } = await import("../dist/readiness.js");

const POSIX = process.platform !== "win32";
const skip = POSIX ? false : "fake executables are POSIX sh scripts";

/** A product shaped like the registry's wicked-garden entry. */
const GARDEN = {
  id: "wicked-garden",
  status: "active",
  capabilities: [
    {
      id: "skill-scripts",
      label: "script-backed skills",
      hosts: ["codex", "opencode", "pi", "antigravity"],
      needs: [
        { kind: "launcher", bin: "wicked-garden", npx: "wicked-garden", doctor: ["doctor"] },
        { kind: "python", min: "3.10" },
      ],
    },
    { id: "plugin-scripts", label: "plugin scripts", hosts: ["claude"], needs: [{ kind: "python", min: "3.10" }] },
    { id: "evidence-gate", label: "evidence gate", needs: [{ kind: "backend", bin: "wicked-vault", npx: "wicked-vault" }] },
    { id: "mem-search", label: "mem/search", optional: true, needs: [{ kind: "backend", bin: "wicked-estate-mcp" }] },
  ],
};

function sandbox() {
  const tmp = mkdtempSync(join(tmpdir(), "wicked-readiness-"));
  const bin = join(tmp, "bin");
  const home = join(tmp, "home");
  mkdirSync(bin);
  mkdirSync(home);
  const log = join(tmp, "spawn.log");
  const env = { PATH: bin, HOME: home, USERPROFILE: home };
  /** A fake executable: logs its argv, prints `out`, exits `code`. */
  const fake = (name, out, code = 0) =>
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nprintf '%s\\n' '${out.replace(/'/g, "'\\''")}'\nexit ${code}\n`, { mode: 0o755 });
  const spawned = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { tmp, bin, env, fake, spawned, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

const by = (rows, id) => rows.find((r) => r.capability === id);

test("versionAtLeast compares numerically", () => {
  assert.ok(versionAtLeast("Python 3.12.1", "3.10"));
  assert.ok(versionAtLeast("Python 3.10.0", "3.10"));
  assert.ok(!versionAtLeast("Python 3.9.18", "3.10"));
  assert.ok(!versionAtLeast("no version", "3.10"));
});

test("clean machine, online: copied skills are PENDING — the npx fallback is reachable but not ready", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("npm", "12.48.0");
    sb.fake("python3", "Python 3.12.1");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    assert.deepEqual(rows.map((r) => r.capability), ["skill-scripts", "evidence-gate", "mem-search"], "hosts filter: no Claude-only capability for a Codex target");
    const skills = by(rows, "skill-scripts");
    assert.equal(skills.state, "pending");
    const launcher = skills.needs.find((n) => n.need === "launcher wicked-garden");
    assert.equal(launcher.met, false);
    assert.match(launcher.detail, /only the `npx wicked-garden` fallback is available — npm registry answers \(wicked-garden@12\.48\.0\), but it fetches at first use and fails offline/);
    assert.match(launcher.remedy, /npm i -g wicked-garden/);
    assert.equal(skills.needs.find((n) => n.need === "python >= 3.10").met, true);
    assert.equal(by(rows, "evidence-gate").state, "pending");
    assert.equal(by(rows, "mem-search").optional, true);
    assert.match(sb.spawned(), /npm view wicked-garden version/);
    assert.match(sb.spawned(), /npm view wicked-vault version/);
  } finally {
    sb.cleanup();
  }
});

test("clean machine, offline (registry unreachable): pending, and the fallback is reported as unable to resolve", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("npm", "npm ERR! code ENOTFOUND", 1);
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    const launcher = by(rows, "skill-scripts").needs[0];
    assert.equal(launcher.met, false);
    assert.match(launcher.detail, /not on PATH, and the `npx wicked-garden` fallback cannot resolve it: npm registry unreachable/);
    const python = by(rows, "skill-scripts").needs[1];
    assert.equal(python.met, false);
    assert.match(python.detail, /no python3 \/ python on PATH/);
  } finally {
    sb.cleanup();
  }
});

test("--offline: no network lookup at all; the fallback is reported as not checked", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("npm", "12.48.0");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux", offline: true });
    assert.match(by(rows, "skill-scripts").needs[0].detail, /fallback was not checked \(--offline\)/);
    assert.doesNotMatch(sb.spawned(), /npm/, "npm was never spawned");
  } finally {
    sb.cleanup();
  }
});

test("launcher installed and its self-check passes, python at the floor, backend present: READY", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("wicked-garden", JSON.stringify({ ok: true, python: { kind: "python3", version: "Python 3.12.1" } }));
    sb.fake("python3", "Python 3.12.1");
    sb.fake("wicked-vault", "");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    assert.equal(by(rows, "skill-scripts").state, "ready");
    assert.match(by(rows, "skill-scripts").needs[0].detail, /`wicked-garden doctor` ok, python Python 3\.12\.1/);
    assert.equal(by(rows, "evidence-gate").state, "ready");
    assert.equal(by(rows, "mem-search").state, "pending", "optional backend absent stays pending");
    assert.match(sb.spawned(), /wicked-garden doctor/);
    assert.doesNotMatch(sb.spawned(), /wicked-vault/, "a backend without a doctor is a PATH probe, never run");
  } finally {
    sb.cleanup();
  }
});

test("launcher on PATH but its self-check fails, or Python below the floor: pending with the reason", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("wicked-garden", JSON.stringify({ ok: false, python: { kind: null, reason: "no Python 3 found (.venv / uv / python3 / python / py)" } }), 1);
    sb.fake("python3", "Python 3.9.18");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    const [launcher, python] = by(rows, "skill-scripts").needs;
    assert.equal(launcher.met, false);
    assert.match(launcher.detail, /self-check failed: no Python 3 found/);
    assert.equal(python.met, false);
    assert.match(python.detail, /no interpreter at or above 3\.10 \(python3: Python 3\.9\.18\)/);
  } finally {
    sb.cleanup();
  }
});

// installer#84: a readiness check must never fetch. garden's doctor runs `uv run --project <root>
// --frozen --no-dev python --version`, which downloads a Python runtime and wheels (~28 MiB) when the
// launcher's uv environment is not built yet. The check runs the doctor with UV_OFFLINE=1, and reads
// the shape garden's doctorReport (wicked-garden scripts/wicked-garden.mjs, doctorReport) writes
// when uv could not run python offline: ok true, python.kind "uv", python.version null.
/** A fake launcher that logs UV_OFFLINE as it saw it, then prints `out`. */
function fakeDoctor(sb, out) {
  const log = join(sb.tmp, "doctor-env.log");
  writeFileSync(join(sb.tmp, "bin", "wicked-garden"), `#!/bin/sh\necho "UV_OFFLINE=\${UV_OFFLINE-unset}" >> '${log}'\nprintf '%s\\n' '${out.replace(/'/g, "'\\''")}'\n`, { mode: 0o755 });
  return () => (existsSync(log) ? readFileSync(log, "utf8") : "");
}

const UV_ARGV = ["/opt/uv/bin/uv", "run", "--project", "/g", "--frozen", "--no-dev", "python"];

test("the launcher's self-check runs with UV_OFFLINE=1, so it cannot download (installer#84)", { skip }, () => {
  const sb = sandbox();
  try {
    const seen = fakeDoctor(sb, JSON.stringify({ ok: true, python: { kind: "python3", argv: ["/usr/bin/python3"], env: {}, version: "Python 3.12.1" } }));
    sb.fake("python3", "Python 3.12.1");
    preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    assert.equal(seen().trim(), "UV_OFFLINE=1");
  } finally {
    sb.cleanup();
  }
});

test("a uv environment that is not built yet is PENDING, not ready, and says what first use fetches (installer#84)", { skip }, () => {
  const sb = sandbox();
  try {
    fakeDoctor(sb, JSON.stringify({ ok: true, python: { kind: "uv", argv: UV_ARGV, env: { UV_PROJECT_ENVIRONMENT: "/c/venvs/x" }, version: null } }));
    sb.fake("python3", "Python 3.12.1");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    const skills = by(rows, "skill-scripts");
    assert.equal(skills.state, "pending");
    const launcher = skills.needs[0];
    assert.equal(launcher.met, false);
    assert.match(launcher.detail, /Python environment is not built yet/);
    assert.match(launcher.detail, /downloads/);
    assert.match(launcher.remedy, /`wicked-garden doctor` once while online/);
  } finally {
    sb.cleanup();
  }
});

test("a built uv environment answers offline and is READY (installer#84)", { skip }, () => {
  const sb = sandbox();
  try {
    fakeDoctor(sb, JSON.stringify({ ok: true, python: { kind: "uv", argv: UV_ARGV, env: { UV_PROJECT_ENVIRONMENT: "/c/venvs/x" }, version: "Python 3.14.8" } }));
    sb.fake("python3", "Python 3.12.1");
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    assert.equal(by(rows, "skill-scripts").state, "ready");
    assert.match(by(rows, "skill-scripts").needs[0].detail, /`wicked-garden doctor` ok, python Python 3\.14\.8/);
  } finally {
    sb.cleanup();
  }
});

test("a self-check that prints ok but exits nonzero is not trusted", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("wicked-garden", JSON.stringify({ ok: true }), 3);
    const rows = preflight([GARDEN], { hosts: ["codex"], env: sb.env, platform: "linux" });
    const launcher = by(rows, "skill-scripts").needs[0];
    assert.equal(launcher.met, false);
    assert.match(launcher.detail, /self-check failed: self-check exited 3/);
  } finally {
    sb.cleanup();
  }
});

test("--dry-run (probeOnly): nothing is spawned — PATH probes only", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("wicked-garden", "{}");
    sb.fake("python3", "Python 3.12.1");
    sb.fake("npm", "1.0.0");
    const rows = preflight([GARDEN], { hosts: ["codex", "claude"], env: sb.env, platform: "linux", probeOnly: true });
    assert.equal(sb.spawned(), "", "no executable ran");
    assert.match(by(rows, "skill-scripts").needs[0].detail, /not run under --dry-run/);
    assert.match(by(rows, "evidence-gate").needs[0].detail, /fallback was not checked \(--dry-run\)/);
    assert.ok(by(rows, "plugin-scripts"), "a Claude target brings the Claude capability");
    // Found on PATH but never run: not "ready" — a python3 below the floor would look the same.
    assert.equal(by(rows, "plugin-scripts").state, "unchecked");
    assert.equal(by(rows, "skill-scripts").state, "unchecked");
    assert.equal(by(rows, "plugin-scripts").needs[0].verified, false);
  } finally {
    sb.cleanup();
  }
});

test("the registry declares garden's runtime needs — launcher, python, vault backend", () => {
  const reg = JSON.parse(readFileSync(new URL("../registry.json", import.meta.url), "utf8"));
  const garden = reg.products.find((p) => p.id === "wicked-garden");
  const needs = garden.capabilities.flatMap((c) => c.needs.map((n) => `${n.kind}:${n.bin ?? n.min}`));
  for (const n of ["launcher:wicked-garden", "python:3.10", "backend:wicked-vault"]) assert.ok(needs.includes(n), n);
  for (const p of reg.products) {
    for (const c of p.capabilities ?? []) {
      assert.ok(typeof c.id === "string" && typeof c.label === "string" && Array.isArray(c.needs) && c.needs.length > 0, `${p.id}/${c.id} shape`);
      for (const n of c.needs) assert.ok(["launcher", "backend", "python", "node", "uv", "crew-garden", "kubernetes", "git", "git-identity", "gh"].includes(n.kind), `${p.id}/${c.id} need kind ${n.kind}`);
    }
  }
});

test("Crew checks the uv in HOME/.local/bin and the active Node version, unless planning", { skip }, () => {
  const sb = sandbox();
  try {
    const reg = JSON.parse(readFileSync(new URL("../registry.json", import.meta.url), "utf8"));
    const registered = reg.products.find((p) => p.id === "wicked-crew");
    // This case is about uv; the local-Kubernetes need has its own tests (kubernetes.test.mjs).
    const crew = { ...registered, capabilities: registered.capabilities.map((c) => ({ ...c, needs: c.needs.filter((n) => n.kind !== "kubernetes") })) };
    sb.fake("wicked-crew", "must not run");
    // Make the installed Crew floor readable so only uv/Node determine this case.
    mkdirSync(join(sb.bin, "dist", "skills"), { recursive: true });
    writeFileSync(join(sb.bin, "package.json"), JSON.stringify({ name: "wicked-crew", version: "0.19.0" }));
    writeFileSync(join(sb.bin, "dist", "skills", "plugin-source.js"), 'export const REQUIRED_GARDEN_VERSION = "12.66.0";');
    const opts = { env: sb.env, platform: "linux", probeOnly: true };
    const missing = by(preflight([crew], opts), "daemon");
    assert.equal(missing.state, "pending");
    const need = missing.needs.find((n) => n.need === "uv");
    assert.equal(need.met, false);
    assert.equal(need.remedy, "curl -LsSf https://astral.sh/uv/install.sh | sh");

    const bin = join(sb.env.HOME, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const uv = join(bin, "uv");
    writeFileSync(uv, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // crew's other needs (first-run B2/B3): estate where the installer puts it, a garden crew loads.
    writeFileSync(join(bin, "wicked-estate"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const garden = join(sb.env.HOME, ".codex", "plugins", "cache", "wicked-garden", "wicked-garden", "12.66.0", ".claude-plugin");
    mkdirSync(garden, { recursive: true });
    writeFileSync(join(garden, "plugin.json"), JSON.stringify({ version: "12.66.0" }));
    sb.fake("node", "v22.12.0");
    const plan = by(preflight([crew], opts), "daemon");
    assert.equal(plan.state, "unchecked");
    assert.ok(plan.needs.find((n) => n.need === "uv").detail.includes(uv));
    assert.equal(plan.needs.find((n) => n.need === "uv").verified, false);
    assert.equal(sb.spawned(), "", "dry runs execute neither Crew nor its prerequisites");
    const check = () => by(preflight([crew], { ...opts, offline: true, probeOnly: false }), "daemon");
    const failed = check();
    assert.equal(failed.state, "pending", "an executable that exits with an error cannot establish readiness");
    assert.equal(failed.needs.find((n) => n.need === "uv").met, false);
    writeFileSync(uv, "#!/bin/sh\n[ \"$UV_OFFLINE\" = 1 ] || exit 2\ncase \"$*\" in\n --version) echo 'uv 0.13.14 (sample build)' ;;\n 'sync --help') echo ' --frozen --no-dev ' ;;\n *) exit 3 ;;\nesac\n");
    const ready = check();
    assert.equal(ready.state, "ready", JSON.stringify(ready.needs));
    const found = ready.needs.find((n) => n.need === "uv");
    assert.ok(found.met && found.detail.includes(uv));
    assert.match(found.detail, /sync --no-dev --frozen/);
    assert.doesNotMatch(sb.spawned(), /wicked-crew/);
    sb.fake("node", "v20.20.2");
    const tooOld = check();
    assert.equal(tooOld.state, "pending");
    const node = tooOld.needs.find((n) => n.need === "Node.js 22.12.0+");
    assert.match(node.detail, /20\.20\.2/);
    assert.match(node.remedy, /22\.12\.0/);
  } finally {
    sb.cleanup();
  }
});

test("Crew runtime checks refuse unusable sync support and malformed version output without running jobs", { skip }, () => {
  const sb = sandbox();
  try {
    for (const tool of ["node", "uv"]) sb.fake(tool, "not executed");
    const crew = { id: "wicked-crew", capabilities: [{ id: "daemon", label: "Crew", needs: [{ kind: "node", min: "22.12.0" }, { kind: "uv" }] }] };
    const verify = ({ node = "v26.15.0", uv = "uv 0.13.14", help = "--no-dev --frozen", fault }) => {
      const cmds = [];
      const row = by(preflight([crew], { env: sb.env, platform: "linux", offline: true, spawn: (bin, args, extraEnv) => {
        const tool = bin.split("/").at(-1);
        const key = tool + " " + args.join(" ");
        cmds.push(key);
        if (tool === "uv") assert.equal(extraEnv.UV_OFFLINE, "1");
        const stdout = { "node --version": node, "uv --version": uv, "uv sync --help": help }[key];
        assert.equal(typeof stdout, "string");
        return { status: fault === key ? null : 0, stdout, stderr: "must stay private", ...(fault === key ? { error: "timeout" } : {}) };
      } }), "daemon");
      assert.ok(cmds.length >= 2 && cmds.length <= 3);
      assert.doesNotMatch(JSON.stringify(row), /must stay private/);
      return row.state;
    };
    for (const node of ["v22.11.9", "v20.20.2", "v22.12.0-rc.1", "node is missing, try v24.0.1", ""]) assert.equal(verify({ node }), "pending");
    for (const uv of ["anything 1.2.3", "uv failed", "uv 0.13.14\nwrong", ""]) assert.equal(verify({ uv }), "pending");
    for (const help of ["--no-dev", "--frozen", "--frozen-only --no-dev", "--no-dev-tools --frozen", ""]) assert.equal(verify({ help }), "pending");
    for (const fault of ["node --version", "uv --version", "uv sync --help"]) assert.equal(verify({ fault }), "pending");
    for (const node of ["v22.12.0", "v24.12.0", "v26.15.0"]) assert.equal(verify({ node }), "ready");
  } finally {
    sb.cleanup();
  }
});

// first-run-2 N2: a stock Mac (python3 3.9.6) read "install Python 3.10+" with no command, though uv
// was just installed. Garden's launcher runs scripts with a uv-managed Python when uv is on PATH.
const LAUNCHED = {
  ...GARDEN,
  capabilities: GARDEN.capabilities.map((c) =>
    c.id === "skill-scripts" ? { ...c, needs: c.needs.map((n) => (n.kind === "python" ? { ...n, launcher: true } : n)) } : c),
};
const pyNeed = (rows, id) => by(rows, id).needs.find((n) => n.need === "python >= 3.10");

test("N2: python3 3.9 + uv on PATH: launcher-run skills are met by uv; Claude's hooks get `uv python install`", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("python3", "Python 3.9.6");
    sb.fake("uv", "uv 0.13.7");
    const rows = preflight([LAUNCHED], { hosts: ["codex", "claude"], env: sb.env, platform: "darwin", offline: true });
    const skills = pyNeed(rows, "skill-scripts");
    assert.equal(skills.met, true);
    assert.match(skills.detail, /uv 0\.13\.7 at .*uv is on PATH and garden's launcher runs scripts with it/);
    const hooks = pyNeed(rows, "plugin-scripts");
    assert.equal(hooks.met, false);
    assert.match(hooks.remedy, /^run `uv python install 3\.12 --default --preview` \(it puts python3 in uv's bin directory/);
  } finally {
    sb.cleanup();
  }
});

test("N2: python3 3.9 + uv installed off PATH (~/.local/bin): the remedy is the PATH line, not 'install Python'", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("python3", "Python 3.9.6");
    const local = join(sb.env.HOME, ".local", "bin");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "uv"), "#!/bin/sh\necho uv 0.13.7\n", { mode: 0o755 });
    const rows = preflight([LAUNCHED], { hosts: ["codex", "claude"], env: sb.env, platform: "darwin", offline: true });
    const skills = pyNeed(rows, "skill-scripts");
    assert.equal(skills.met, false);
    assert.match(skills.detail, /no interpreter at or above 3\.10 \(python3: Python 3\.9\.6\)/);
    assert.match(skills.remedy, /uv is installed at .*\.local\/bin\/uv but not on PATH; put it first on PATH \(run once, the line for your shell; [^)]*\): zsh: for f in "\$\{ZDOTDIR:-\$HOME\}\/\.zprofile" "\$\{ZDOTDIR:-\$HOME\}\/\.zshrc"; do grep -qsxF 'export PATH="\$HOME\/\.local\/bin:\$PATH"' "\$f" \|\| printf '\\n%s\\n' /);
    assert.match(skills.remedy, /check: command -v uv && uv --version/);
    const hooks = pyNeed(rows, "plugin-scripts");
    assert.match(hooks.remedy, /^run `.*\.local\/bin\/uv python install 3\.12 --default --preview`, then put it first on PATH/);
    for (const n of [skills, hooks]) assert.doesNotMatch(n.remedy, /^install Python/);
  } finally {
    sb.cleanup();
  }
});

test("N2: no uv at all: the remedy names astral's install command", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("python3", "Python 3.9.6");
    sb.fake("curl", "");
    const rows = preflight([LAUNCHED], { hosts: ["codex", "claude"], env: sb.env, platform: "darwin", offline: true });
    assert.match(pyNeed(rows, "skill-scripts").remedy, /^install uv \(curl -LsSf https:\/\/astral\.sh\/uv\/install\.sh \| sh\), then open a new terminal/);
    assert.match(pyNeed(rows, "plugin-scripts").remedy, /open a new terminal, then run `uv python install 3\.12 --default --preview`$/);
  } finally {
    sb.cleanup();
  }
});

test("N2: the registry marks garden's launcher-run python need (and only that one) as launcher", () => {
  const reg = JSON.parse(readFileSync(new URL("../registry.json", import.meta.url), "utf8"));
  const garden = JSON.stringify(reg).includes('"launcher":true');
  assert.ok(garden, "registry.json carries launcher: true on a python need");
  const needs = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { if (v.kind === "python") needs.push(v); Object.values(v).forEach(walk); } };
  walk(reg);
  assert.deepEqual(needs.map((n) => Boolean(n.launcher)).sort(), [false, true]);
  const caps = reg.products.find((p) => p.id === "wicked-garden").capabilities;
  const flag = (id) => caps.find((c) => c.id === id).needs.find((n) => n.kind === "python").launcher === true;
  assert.equal(flag("skill-scripts"), true, "the launcher-run skills carry it");
  assert.equal(flag("plugin-scripts"), false, "Claude's hooks invoke Python without Garden's launcher");
});

test("N2 review: an old uv on PATH does not meet the launcher need; the remedy updates it", { skip }, () => {
  const sb = sandbox();
  try {
    sb.fake("python3", "Python 3.9.6");
    sb.fake("uv", "uv 0.2.3");
    const rows = preflight([LAUNCHED], { hosts: ["codex"], env: sb.env, platform: "linux", offline: true });
    const skills = pyNeed(rows, "skill-scripts");
    assert.equal(skills.met, false);
    assert.match(skills.detail, /is uv 0\.2\.3, older than 0\.5\.0/);
    assert.match(skills.remedy, /update uv through the package manager.*or reinstall uv/);
    assert.doesNotMatch(skills.remedy, /uv self update/);
  } finally {
    sb.cleanup();
  }
});

for (const probeOnly of [false, true]) test(`#64: uv-managed Python success leads with what is met (probeOnly=${probeOnly})`, { skip }, () => {
  const sb = sandbox();
  try {
    if (!probeOnly) sb.fake("python3", "Python 3.9.6");
    sb.fake("uv", "uv 0.13.7");
    const need = pyNeed(preflight([LAUNCHED], { hosts: ["codex"], env: sb.env, platform: "darwin", offline: true, probeOnly }), "skill-scripts");
    assert.equal(need.met, true);
    assert.match(need.detail, /^uv-managed Python 3\.10\+ for garden's scripts:/);
    assert.doesNotMatch(need.detail, /no interpreter/);
    if (probeOnly) assert.equal(need.verified, false);
    else assert.match(need.detail, /python3 on PATH is Python 3\.9\.6/);
  } finally { sb.cleanup(); }
});
