// installer#87: the direct path (`install wicked-crew ...`) gives every detected host the skills of a product
// whose package ships them for all hosts (registry install.hostSkills: wicked-bus).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { hostSkillsStep, cliScriptArgs, shellQuote, HOST_SKILLS_HOSTS, renderSummary } = await import("../dist/index.js");
const FLAGS = { dryRun: false, force: false, interactive: false, claudeHomes: [] };
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
// The published report contract (schemas/install-report.schema.json), checked on real reports. The same small
// validator as tests/mcp-verb.test.mjs.
const SCHEMA = JSON.parse(readFileSync(join(ROOT, "schemas", "install-report.schema.json"), "utf8"));
function validate(schema, value, root = SCHEMA, at = "$") {
  if (schema.$ref) return validate(schema.$ref.split("/").slice(1).reduce((o, k) => o[k], root), value, root, at);
  const types = schema.type === undefined ? [] : [].concat(schema.type);
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  if (types.length && !types.some((t) => t === typeOf(value) || (t === "number" && typeof value === "number"))) return `${at}: type ${typeOf(value)} not in ${types}`;
  if (schema.enum && !schema.enum.includes(value)) return `${at}: ${JSON.stringify(value)} not in enum`;
  if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern).test(value)) return `${at}: does not match ${schema.pattern}`;
  if (typeOf(value) === "object") {
    for (const r of schema.required ?? []) if (!(r in value)) return `${at}: missing ${r}`;
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) { const e = validate(schema.properties[k], v, root, `${at}.${k}`); if (e) return e; }
      else if (schema.additionalProperties === false) return `${at}: unexpected ${k}`;
    }
  }
  if (typeOf(value) === "array" && schema.items) for (let i = 0; i < value.length; i += 1) { const e = validate(schema.items, value[i], root, `${at}[${i}]`); if (e) return e; }
  return undefined;
}
const quiet = (fn) => { const o = console.log; console.log = () => {}; try { return fn(); } finally { console.log = o; } };

const host = (cli, displayName) => ({ cli, displayName, scriptPath: `/x/install-${cli}.js`, detected: true, binOnPath: true, homeDetected: true });
const okRun = (calls) => (cli, ids) => { calls.push([cli.cli, ...ids]); return { cli: cli.cli, displayName: cli.displayName, status: 0, present: true, parsed: true, entries: ids.map((productId) => ({ productId, success: true, skipped: false })), rawTail: "" }; };

test("the registry marks wicked-bus (and only npm-global products) for every host's skills", () => {
  const reg = JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8"));
  const marked = reg.products.filter((p) => p.install.hostSkills === true);
  assert.deepEqual(marked.map((p) => p.id), ["wicked-bus"]);
  assert.ok(marked.every((p) => p.install.type === "npm-global"));
});

test("bus in the set: every host's script runs once with just the bus, binaries skipped (#92, #100)", () => {
  assert.deepEqual([...HOST_SKILLS_HOSTS].sort(), ["antigravity", "claude", "codex", "opencode", "pi"]);
  const calls = [];
  const hosts = [host("claude", "Claude Code"), host("codex", "Codex"), host("opencode", "OpenCode"), host("pi", "Pi"), host("antigravity", "Antigravity")];
  const lines = quiet(() => hostSkillsStep(["wicked-estate", "wicked-bus", "wicked-crew"], FLAGS, { hosts: () => hosts, run: okRun(calls) }));
  assert.deepEqual(calls, ["claude", "codex", "opencode", "pi", "antigravity"].map((c) => [c, "wicked-bus"]));
  assert.deepEqual(lines, hosts.map((h) => `Wicked Bus skills added to ${h.displayName}`));
  // A host script this set does not name (none today) is named and not run.
  const other = quiet(() => hostSkillsStep(["wicked-bus"], FLAGS, { hosts: () => [host("future", "Future")], run: () => assert.fail("an unlisted host is not run") }));
  assert.equal(other.length, 1);
  assert.match(other[0], /^Wicked Bus skills are not added to Future by this path yet/);
});

test("no hostSkills product in the set: nothing runs and nothing prints", () => {
  const lines = quiet(() => hostSkillsStep(["wicked-crew", "wicked-garden"], FLAGS, { hosts: () => assert.fail("not asked"), run: () => assert.fail("not run") }));
  assert.deepEqual(lines, []);
});

test("--dry-run spawns nothing and prints the plan per host", () => {
  const lines = quiet(() => hostSkillsStep(["wicked-bus"], { ...FLAGS, dryRun: true }, { hosts: () => [host("claude", "Claude Code"), host("codex", "Codex"), host("pi", "Pi")], run: () => assert.fail("dry-run") }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^dry-run: would add the skills of Wicked Bus to Claude Code, Codex, Pi \(/);
});

test("a host that fails is a warning naming its command; no host detected is named once", () => {
  const run = (cli) => ({ cli: cli.cli, displayName: cli.displayName, status: 1, present: true, parsed: true, entries: [{ productId: "wicked-bus", success: false, skipped: false, message: "EACCES on the skills dir" }], rawTail: "" });
  const lines = quiet(() => hostSkillsStep(["wicked-bus"], FLAGS, { hosts: () => [host("claude", "Claude Code")], run }));
  assert.match(lines[0], /^warning: Wicked Bus skills were not added to Claude Code \(EACCES on the skills dir\); run `node \/x\/install-claude\.js wicked-bus --json --skip-binaries`/);
  const none = quiet(() => hostSkillsStep(["wicked-bus"], FLAGS, { hosts: () => [], run: () => assert.fail("no host") }));
  assert.match(none[0], /no supported host detected/);
});

// The real route: the bundled host scripts deliver the bus package's nested skills/wicked-bus/<x>/SKILL.md layout.
for (const [cli, homeFlag, homeRel, skillsRel] of [
  ["pi", "--pi-home", join(".pi", "agent"), "skills"],
  ["opencode", "--opencode-home", join(".config", "opencode"), "skills"],
]) {
  test(`install-${cli}.js wicked-bus --skip-binaries copies the bus skills (real package layout)`, { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const r = spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, join(home, homeRel), "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const dir = join(home, homeRel, skillsRel);
      const got = existsSync(dir) ? readdirSync(dir).filter((d) => /emit|status/.test(d)).sort() : [];
      assert.equal(got.length, 2, `skills in ${dir}: ${existsSync(dir) ? readdirSync(dir).join(", ") : "none"}\n${r.stdout}`);
      for (const d of got) {
        const body = readFileSync(join(dir, d, "SKILL.md"), "utf8");
        assert.match(body, /^---\nname: \S+/, `${d}/SKILL.md has frontmatter`);
        assert.match(body, d.includes("emit") ? /Emit events to the wicked-bus/ : /^description: /m, `${d}/SKILL.md is the bus skill`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("the retry line is the same invocation (target and source kept), and a zero-skill report is a warning", () => {
  const flags = { ...FLAGS, force: true, sourceRoot: "/src/my checkout", claudeHomes: ["/work/claude"] };
  const run = (cli) => ({ cli: cli.cli, displayName: cli.displayName, status: 0, present: true, parsed: true, entries: [{ productId: "wicked-bus", success: true, skipped: false, assets: { skills: 0 } }], rawTail: "" });
  const lines = quiet(() => hostSkillsStep(["wicked-bus"], flags, { hosts: () => [host("claude", "Claude Code")], run }));
  assert.match(lines[0], /copied no skills/);
  assert.ok(lines[0].includes("--force --source-root '/src/my checkout' --claude-home /work/claude"), lines[0]);
  assert.doesNotMatch(lines[0], /--dry-run/);
  // The run and the retry share one builder: --json and --skip-binaries always, --claude-home only for Claude.
  assert.deepEqual(cliScriptArgs(host("codex", "Codex"), ["wicked-bus"], flags, true), ["/x/install-codex.js", "wicked-bus", "--json", "--skip-binaries", "--force", "--source-root", "/src/my checkout"]);
});

test("the retry line survives a POSIX shell: a path with $, a quote or a space reaches the script unchanged", { skip: process.platform === "win32" ? "POSIX sh" : false }, () => {
  const odd = "/tmp/claude$cash it's";
  const flags = { ...FLAGS, sourceRoot: "/src/a&b", claudeHomes: [odd] };
  const bad = (cli) => ({ cli: cli.cli, displayName: cli.displayName, status: 1, present: true, parsed: false, entries: [], rawTail: "" });
  const [line] = quiet(() => hostSkillsStep(["wicked-bus"], flags, { hosts: () => [host("claude", "Claude Code")], run: bad, platform: "linux" }));
  const cmd = line.match(/run `node (.*)`$/)[1];
  // Echo each argument the shell hands over, one per line, in place of running the script.
  const r = spawnSync("/bin/sh", ["-c", `printf '%s\\n' ${cmd}`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", cash: "EXPANDED" } });
  const argv = r.stdout.split("\n").slice(0, -1);
  assert.deepEqual(argv, cliScriptArgs(host("claude", "Claude Code"), ["wicked-bus"], flags, true));
  assert.equal(shellQuote('C:\\Users\\a b\\"x"', "win32"), '"C:\\Users\\a b\\""x"""');
});

// installer#96: cmd.exe expands %NAME% (and !NAME!) inside double quotes too, so no line can carry such a path.
test("the retry line on Windows lists the arguments when a path holds % or !, and stays a line otherwise", () => {
  const bad = (cli) => ({ cli: cli.cli, displayName: cli.displayName, status: 1, present: true, parsed: false, entries: [], rawTail: "" });
  const retry = (claudeHome, platform) => quiet(() => hostSkillsStep(["wicked-bus"], { ...FLAGS, claudeHomes: [claudeHome] }, { hosts: () => [host("claude", "Claude Code")], run: bad, platform }))[0];
  for (const odd of ["C:\\100%USERNAME%\\claude", "C:\\wow!PATH!\\claude"]) {
    const line = retry(odd, "win32");
    assert.doesNotMatch(line, /`node /, line);
    const listed = JSON.parse(line.match(/node with the arguments (\[.*\]) \(/)[1]);
    assert.deepEqual(listed, cliScriptArgs(host("claude", "Claude Code"), ["wicked-bus"], { ...FLAGS, claudeHomes: [odd] }, true));
    assert.match(retry(odd, "linux"), /run `node .*`$/, "POSIX single quotes keep both characters");
  }
  assert.ok(retry("C:\\a b\\claude", "win32").endsWith('--claude-home "C:\\a b\\claude"`'));
});

// installer#87, DES B (approved 2026-11-27): one rule on all five hosts. A same-named skill dir this installer's marker
// does not record is MOVED to <host home>/wicked-installer/kept-skills/ (content intact), then the skill installs.
test("Claude's real script moves a foreign same-named skill dir aside, and the step says where it went", { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
  const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
  try {
    const src = join(home, "src");
    cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
    const claudeHome = join(home, ".claude");
    // A skill dir with the bus's install name that this installer never wrote (no marker, no signature).
    mkdirSync(join(claudeHome, "skills", "wicked-bus-emit"), { recursive: true });
    writeFileSync(join(claudeHome, "skills", "wicked-bus-emit", "SKILL.md"), "---\nname: someone-elses\n---\nmine\n");
    const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
    const run = (cli, ids) => {
      const r = spawnSync(process.execPath, [join(ROOT, "dist", "install-claude.js"), ...ids, "--skip-binaries", "--source-root", src, "--claude-home", claudeHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      const report = JSON.parse(r.stdout);
      return { cli: cli.cli, displayName: cli.displayName, status: r.status, present: true, parsed: true, entries: report.reports, rawTail: "" };
    };
    const lines = quiet(() => hostSkillsStep(["wicked-bus"], FLAGS, { hosts: () => [host("claude", "Claude Code")], run, platform: "linux" })).map(strip);
    const keptDir = join(claudeHome, "wicked-installer", "kept-skills");
    const kept = readdirSync(keptDir).filter((d) => d.startsWith("wicked-bus-emit-"));
    assert.equal(kept.length, 1, readdirSync(keptDir).join(", "));
    assert.equal(readFileSync(join(keptDir, kept[0], "SKILL.md"), "utf8"), "---\nname: someone-elses\n---\nmine\n", "the person's dir is kept intact");
    assert.deepEqual(lines, [
      "Wicked Bus skills added to Claude Code",
      `Claude Code: skills/wicked-bus-emit was not written by the installer; moved to ${join(keptDir, kept[0])} before the install`,
    ]);
    assert.doesNotMatch(readFileSync(join(claudeHome, "skills", "wicked-bus-emit", "SKILL.md"), "utf8"), /someone-elses/, "the bus skill is installed in its place");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// codex-check on 0025669 and b7d57d1 (W20): a person's own same-named skill dir was overwritten (four hosts) or adopted
// and deleted (Claude). Each host's real script, run as the direct path runs it.
// wicked-installer#100: the other four hosts share one move (src/kept-skills.ts); Claude's own path is unchanged.
const HOSTS = [
  ["claude", "--claude-home", ".claude", "skills", () => "skills/wicked-bus-emit", "Claude Code"],
  ["pi", "--pi-home", join(".pi", "agent"), "skills", (abs) => abs, "Pi"],
  ["opencode", "--opencode-home", join(".config", "opencode"), "skills", (abs) => abs, "OpenCode"],
  ["codex", "--codex-home", ".codex", "skills", (abs) => abs, "Codex"],
  ["antigravity", "--gemini-home", ".gemini", join("config", "skills"), (abs) => abs, "Antigravity"],
];
const reEsc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
for (const [cli, homeFlag, homeRel, skillsRel, targetOf] of HOSTS) {
  test(`install-${cli}.js moves an unrecorded same-named skill dir to kept-skills, content intact, then installs; its own recorded copy is replaced in place; --dry-run moves nothing`, { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const hostHome = join(home, homeRel);
      const skills = join(hostHome, skillsRel);
      const mine = join(skills, "wicked-bus-emit");
      const MINE = "---\nname: wicked-bus-emit\n---\nLOCAL CUSTOM CONTENT\n";
      mkdirSync(mine, { recursive: true });
      // The person's own skill under the bus's install name, even naming itself as the bus skill does: the marker decides.
      writeFileSync(join(mine, "SKILL.md"), MINE);
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const run = (...extra) => spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json", ...extra], { encoding: "utf8", env, timeout: 60_000 });
      const keptDir = join(hostHome, "wicked-installer", "kept-skills");

      const dry = run("--dry-run");
      assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.equal(readFileSync(join(mine, "SKILL.md"), "utf8"), MINE, "--dry-run leaves the dir in place");
      assert.equal(existsSync(keptDir), false, "--dry-run moves nothing");

      const r = run();
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const kept = readdirSync(keptDir).filter((d) => d.startsWith("wicked-bus-emit-"));
      assert.equal(kept.length, 1, readdirSync(keptDir).join(", "));
      assert.equal(readFileSync(join(keptDir, kept[0], "SKILL.md"), "utf8"), MINE, "the person's dir is kept intact");
      assert.doesNotMatch(readFileSync(join(mine, "SKILL.md"), "utf8"), /LOCAL CUSTOM CONTENT/, "the bus skill is installed in its place");
      assert.equal(validate(SCHEMA, JSON.parse(r.stdout)), undefined, "the report with the move meets the published schema");
      const entry = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus");
      const moved = (entry.actions ?? []).filter((a) => a.kind === "collision-moved");
      assert.deepEqual(moved.map((a) => [a.target, a.result]), [[targetOf(mine), "ok"]], JSON.stringify(entry.actions));
      assert.match(moved[0].detail, new RegExp(`moved to ${join(keptDir, kept[0]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} before the install`));
      assert.equal(readdirSync(skills).filter((d) => /status/.test(d)).length, 1, readdirSync(skills).join(", "));

      // The installer's own copy is recorded in its marker: a second run replaces it in place (new upstream content
      // lands) and moves nothing.
      const srcEmit = join(src, "wicked-bus", "skills", "wicked-bus", "emit", "SKILL.md");
      writeFileSync(srcEmit, `${readFileSync(srcEmit, "utf8")}\nUPSTREAM CHANGE 2\n`);
      const again = run();
      assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
      const entry2 = JSON.parse(again.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.deepEqual((entry2.actions ?? []).filter((a) => a.kind === "collision-moved" || a.kind === "collision-skipped"), [], JSON.stringify(entry2.actions));
      assert.equal(readdirSync(keptDir).length, 1, "nothing more was moved");
      assert.match(readFileSync(join(mine, "SKILL.md"), "utf8"), /UPSTREAM CHANGE 2/, "the recorded copy was replaced with the new source");

      // codex r1 P1: the person then edits the installer's recorded copy. The name is recorded, but the dir no longer has
      // the digest it was written with, so a reinstall keeps it aside with the edit intact.
      writeFileSync(join(mine, "SKILL.md"), `${readFileSync(join(mine, "SKILL.md"), "utf8")}\nMY OWN EDIT\n`);
      const third = run();
      assert.equal(third.status, 0, `${third.stdout}\n${third.stderr}`);
      const moved3 = JSON.parse(third.stdout).reports.find((e) => e.productId === "wicked-bus").actions.filter((a) => a.kind === "collision-moved");
      assert.deepEqual(moved3.map((a) => a.target), [targetOf(mine)], JSON.stringify(moved3));
      assert.match(moved3[0].detail, /changed since/, moved3[0].detail);
      const edited = readdirSync(keptDir).filter((d) => d.startsWith("wicked-bus-emit-") && d !== kept[0]);
      assert.equal(edited.length, 1, readdirSync(keptDir).join(", "));
      assert.match(readFileSync(join(keptDir, edited[0], "SKILL.md"), "utf8"), /MY OWN EDIT/, "the edited copy is kept intact");
      assert.doesNotMatch(readFileSync(join(mine, "SKILL.md"), "utf8"), /MY OWN EDIT/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

// wicked-installer#100 (the W12 that held #92's four hosts): the copy fails AFTER the person's dir was moved. The failed
// report still carries the collision-moved action naming the kept path, and both summaries (the direct path's step and
// the interactive grid) say where the dir went.
for (const [cli, homeFlag, homeRel, skillsRel, targetOf, displayName] of HOSTS) {
  test(`install-${cli}.js: a copy that fails after the move still names the kept path in its failed report and the summaries`, { skip: process.platform === "win32" ? "POSIX modes" : process.getuid?.() === 0 ? "root ignores the mode" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    const unreadable = join(home, "src", "wicked-bus", "skills", "wicked-bus", "emit", "unreadable.md");
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      // A source file the copy cannot read: cpSync throws EACCES after the destination was cleared for it.
      writeFileSync(unreadable, "x\n");
      chmodSync(unreadable, 0o000);
      const hostHome = join(home, homeRel);
      const mine = join(hostHome, skillsRel, "wicked-bus-emit");
      const MINE = "---\nname: wicked-bus-emit\n---\nLOCAL CUSTOM CONTENT\n";
      mkdirSync(mine, { recursive: true });
      writeFileSync(join(mine, "SKILL.md"), MINE);
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const r = spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.notEqual(r.status, 0, `the copy must fail: ${r.stdout}\n${r.stderr}`);
      const keptDir = join(hostHome, "wicked-installer", "kept-skills");
      const kept = existsSync(keptDir) ? readdirSync(keptDir).filter((d) => d.startsWith("wicked-bus-emit-")) : [];
      assert.equal(kept.length, 1, `kept-skills: ${kept.join(", ")}\n${r.stdout}\n${r.stderr}`);
      const keptAbs = join(keptDir, kept[0]);
      assert.equal(readFileSync(join(keptAbs, "SKILL.md"), "utf8"), MINE, "the person's dir is intact where the report says");
      const report = JSON.parse(r.stdout);
      assert.equal(validate(SCHEMA, report), undefined, "the failed report with the move meets the published schema");
      const entry = report.reports.find((e) => e.productId === "wicked-bus");
      assert.equal(entry.success, false, JSON.stringify(entry));
      const moved = (entry.actions ?? []).filter((a) => a.kind === "collision-moved");
      assert.deepEqual(moved.map((a) => a.target), [targetOf(mine)], JSON.stringify(entry));
      assert.match(moved[0].detail, new RegExp(`moved to ${reEsc(keptAbs)}`), moved[0].detail);
      assert.match(r.stderr, new RegExp(`kept \\S*wicked-bus-emit at ${reEsc(keptAbs)}`), "the kept path is on stderr at move time");

      // The direct path's step, fed this real report.
      const result = { cli, displayName, status: r.status, present: true, parsed: true, entries: report.reports, rawTail: "" };
      const lines = quiet(() => hostSkillsStep(["wicked-bus"], FLAGS, { hosts: () => [host(cli, displayName)], run: () => result, platform: "linux" })).map(strip);
      assert.match(lines[0], new RegExp(`^warning: Wicked Bus skills were not added to ${displayName} `), lines.join("\n"));
      assert.ok(lines.some((l) => l.startsWith(`${displayName}: `) && l.includes(keptAbs)), lines.join("\n"));
      // The interactive path's grid, fed the same report.
      const out = [];
      const o = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try { renderSummary([result], ["wicked-bus"]); } finally { console.log = o; }
      assert.ok(out.map(strip).some((l) => l.includes(displayName) && l.includes(keptAbs)), out.map(strip).join("\n"));
    } finally {
      if (existsSync(unreadable)) chmodSync(unreadable, 0o644);
      rmSync(home, { recursive: true, force: true });
    }
  });
}

const FOUR = HOSTS.filter(([cli]) => cli !== "claude");
const MARKER = { pi: "pi-install.json", opencode: "opencode-install.json", codex: "codex-install.json", antigravity: "antigravity-install.json" };

// codex r1 P1: a marker written before #100 records the names but no digests. Nothing proves the dir is unchanged, so
// the first run after the upgrade keeps it aside once; the run after that replaces in place.
for (const [cli, homeFlag, homeRel, skillsRel] of FOUR) {
  test(`install-${cli}.js: a recorded skill dir without a digest (a pre-#100 marker) is kept aside once, then replaced in place`, { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const hostHome = join(home, homeRel);
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const run = () => spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.equal(run().status, 0);
      const markerFile = join(hostHome, "wicked-installer", MARKER[cli]);
      const marker = JSON.parse(readFileSync(markerFile, "utf8"));
      const bus = marker.products.find((p) => p.id === "wicked-bus");
      assert.deepEqual(Object.keys(bus.skillDigests ?? {}).sort(), [...bus.skills].sort(), JSON.stringify(bus));
      delete bus.skillDigests;
      writeFileSync(markerFile, JSON.stringify(marker));
      const r = run();
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const moved = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus").actions.filter((a) => a.kind === "collision-moved");
      assert.equal(moved.length, 2, JSON.stringify(moved));
      for (const a of moved) assert.match(a.detail, /recorded without a digest/, a.detail);
      const again = JSON.parse(run().stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.deepEqual((again.actions ?? []).filter((a) => a.kind === "collision-moved"), []);
      assert.ok(existsSync(join(hostHome, skillsRel, "wicked-bus-emit", "SKILL.md")));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

// codex r1 P3: installer#101's rule, through the shared move. A planted link at `kept-skills` or at `wicked-installer`
// is refused: the person's dir stays in place, nothing lands at the link's target, and the failed report says why.
for (const [cli, homeFlag, homeRel, skillsRel] of FOUR) {
  for (const at of ["kept-skills", "wicked-installer"]) {
    test(`install-${cli}.js refuses to move a skill dir through a planted ${at} link`, { skip: process.platform === "win32" ? "POSIX symlinks" : false }, () => {
      const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
      try {
        const src = join(home, "src");
        cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
        const hostHome = join(home, homeRel);
        const mine = join(hostHome, skillsRel, "wicked-bus-emit");
        const MINE = "---\nname: wicked-bus-emit\n---\nLOCAL CUSTOM CONTENT\n";
        mkdirSync(mine, { recursive: true });
        writeFileSync(join(mine, "SKILL.md"), MINE);
        const outside = join(home, "outside");
        mkdirSync(outside);
        if (at === "kept-skills") {
          mkdirSync(join(hostHome, "wicked-installer"), { recursive: true });
          symlinkSync(outside, join(hostHome, "wicked-installer", "kept-skills"));
        } else {
          symlinkSync(outside, join(hostHome, "wicked-installer"));
        }
        const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
        const r = spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
        assert.equal(readFileSync(join(mine, "SKILL.md"), "utf8"), MINE, "the person's dir stays in place, untouched");
        assert.deepEqual(readdirSync(outside).filter((n) => n !== "kept-skills" && !n.endsWith(".json")), [], "nothing was moved through the link");
        assert.equal(existsSync(join(outside, "kept-skills")), false, "no kept-skills dir was made through the link");
        assert.notEqual(r.status, 0);
        const entry = JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))).reports.find((e) => e.productId === "wicked-bus");
        assert.equal(entry.success, false, JSON.stringify(entry));
        assert.match(entry.message, /is a symlink; the skill dir was left where it is/, entry.message);
        assert.deepEqual((entry.actions ?? []).filter((a) => a.kind === "collision-moved"), [], "nothing was moved, so no move is reported");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
}

// wicked-installer#113: uninstall on the four hosts uses the same digest check as install (#100). An edited recorded dir
// is kept aside with the kept path in the report, never deleted; an unedited one is removed; a pre-digest record is kept.
for (const [cli, homeFlag, homeRel, skillsRel] of FOUR) {
  test(`install-${cli}.js uninstall: an edited recorded skill dir is kept in kept-skills, an unedited one is removed, a pre-digest record is kept; --dry-run changes nothing`, { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const hostHome = join(home, homeRel);
      const skills = join(hostHome, skillsRel);
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const script = join(ROOT, "dist", `install-${cli}.js`);
      const install = () => spawnSync(process.execPath, [script, "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      const uninstall = (...extra) => spawnSync(process.execPath, [script, "uninstall", "wicked-bus", homeFlag, hostHome, "--json", ...extra], { encoding: "utf8", env, timeout: 60_000 });
      const keptDir = join(hostHome, "wicked-installer", "kept-skills");
      const keptNow = () => (existsSync(keptDir) ? readdirSync(keptDir) : []);

      assert.equal(install().status, 0);
      const emit = join(skills, "wicked-bus-emit");
      const status = readdirSync(skills).find((d) => /status/.test(d));
      // The person edits the body of the installed emit skill and keeps its name.
      writeFileSync(join(emit, "SKILL.md"), `${readFileSync(join(emit, "SKILL.md"), "utf8")}\nMY OWN EDIT\n`);

      const dry = uninstall("--dry-run");
      assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.match(readFileSync(join(emit, "SKILL.md"), "utf8"), /MY OWN EDIT/);
      assert.ok(existsSync(join(skills, status)), "--dry-run removes nothing");
      assert.deepEqual(keptNow(), [], "--dry-run moves nothing");
      assert.match(dry.stdout, /would move .*wicked-bus-emit.* to wicked-installer\/kept-skills\//, dry.stdout);

      const r = uninstall();
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const kept = keptNow().filter((d) => d.startsWith("wicked-bus-emit-"));
      assert.equal(kept.length, 1, `${keptNow().join(", ")}\n${r.stdout}`);
      assert.match(readFileSync(join(keptDir, kept[0], "SKILL.md"), "utf8"), /MY OWN EDIT/, "the edited dir is kept intact");
      assert.equal(existsSync(emit), false);
      assert.equal(existsSync(join(skills, status)), false, "the unedited recorded dir is removed");
      const rep = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.ok(rep.removed.includes(join(skills, status)), JSON.stringify(rep));
      assert.ok(!rep.removed.includes(emit), JSON.stringify(rep));
      const moved = (rep.actions ?? []).filter((a) => a.kind === "collision-moved");
      assert.deepEqual(moved.map((a) => a.target), [emit], JSON.stringify(rep));
      assert.ok(moved[0].detail.includes(join(keptDir, kept[0])), moved[0].detail);
      assert.ok(r.stderr.includes(join(keptDir, kept[0])), "the kept path is on stderr at move time");

      // A record from before #100 (no skillDigests): nothing proves the dirs unchanged, so both are kept, none deleted.
      assert.equal(install().status, 0);
      const markerFile = join(hostHome, "wicked-installer", MARKER[cli]);
      const marker = JSON.parse(readFileSync(markerFile, "utf8"));
      delete marker.products.find((p) => p.id === "wicked-bus").skillDigests;
      writeFileSync(markerFile, JSON.stringify(marker));
      const legacy = uninstall();
      assert.equal(legacy.status, 0, `${legacy.stdout}\n${legacy.stderr}`);
      const rep2 = JSON.parse(legacy.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.deepEqual(rep2.removed, [], JSON.stringify(rep2));
      assert.equal((rep2.actions ?? []).filter((a) => a.kind === "collision-moved").length, 2, JSON.stringify(rep2));
      assert.equal(keptNow().length, 3, keptNow().join(", "));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test(`install-${cli}.js uninstall refuses to move an edited skill dir through a planted kept-skills link`, { skip: process.platform === "win32" ? "POSIX symlinks" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const hostHome = join(home, homeRel);
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const script = join(ROOT, "dist", `install-${cli}.js`);
      assert.equal(spawnSync(process.execPath, [script, "wicked-bus", "--skip-binaries", "--source-root", src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 }).status, 0);
      const emit = join(hostHome, skillsRel, "wicked-bus-emit");
      writeFileSync(join(emit, "SKILL.md"), `${readFileSync(join(emit, "SKILL.md"), "utf8")}\nMY OWN EDIT\n`);
      const outside = join(home, "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(hostHome, "wicked-installer", "kept-skills"));
      const r = spawnSync(process.execPath, [script, "uninstall", "wicked-bus", homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(readFileSync(join(emit, "SKILL.md"), "utf8"), /MY OWN EDIT/, "the edited dir stays in place");
      assert.deepEqual(readdirSync(outside), [], "nothing was moved through the link");
      const rep = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.equal(rep.success, false, JSON.stringify(rep));
      assert.match(rep.message, /is a symlink; the skill dir was left where it is/, rep.message);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("the four host scripts share one kept-skills move: each imports ./kept-skills.js, which imports node: builtins only (INTERFACE.md §15)", () => {
  for (const cli of ["codex", "opencode", "pi", "antigravity"]) {
    const src = readFileSync(join(ROOT, "src", `install-${cli}.ts`), "utf8");
    const imports = [...src.matchAll(/^import[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
    for (const spec of imports) assert.match(spec, /^(node:|\.\/types\.js$|\.\/release-binary\.js$|\.\/kept-skills\.js$)/, `install-${cli}.ts imports ${spec}`);
    assert.ok(imports.includes("./kept-skills.js"), `install-${cli}.ts uses the shared move`);
    assert.doesNotMatch(src, /function keepAside\b|renameSync\([^)]*kept/, `install-${cli}.ts has no move of its own`);
  }
  const helper = readFileSync(join(ROOT, "src", "kept-skills.ts"), "utf8");
  for (const m of helper.matchAll(/^import[^;]*?from\s+"([^"]+)";/gm)) assert.match(m[1], /^node:/, `src/kept-skills.ts imports ${m[1]}`);
});

// installer#101: the kept-skills move never goes through a link. A planted `kept-skills` link (to a dir outside the
// config dir, or dangling) is refused: the person's dir stays in place, nothing lands at the link's target, and the
// product's report names the link.
for (const variant of ["outside", "dangling"]) {
  test(`install-claude.js refuses to move a skill dir through a planted kept-skills link (${variant})`, { skip: process.platform === "win32" ? "POSIX symlinks" : false }, () => {
    const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
    try {
      const src = join(home, "src");
      cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
      const claudeHome = join(home, ".claude");
      const mine = join(claudeHome, "skills", "wicked-bus-status");
      const MINE = "---\nname: wicked-bus-status\n---\nLOCAL CUSTOM CONTENT\n";
      mkdirSync(mine, { recursive: true });
      writeFileSync(join(mine, "SKILL.md"), MINE);
      const outside = join(home, "outside");
      if (variant === "outside") mkdirSync(outside);
      mkdirSync(join(claudeHome, "wicked-installer"), { recursive: true });
      symlinkSync(outside, join(claudeHome, "wicked-installer", "kept-skills"));
      const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const r = spawnSync(process.execPath, [join(ROOT, "dist", "install-claude.js"), "wicked-bus", "--skip-binaries", "--source-root", src, "--claude-home", claudeHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.equal(readFileSync(join(mine, "SKILL.md"), "utf8"), MINE, "the person's dir stays in place, untouched");
      assert.equal(existsSync(outside) ? readdirSync(outside).length : 0, 0, "nothing was moved through the link");
      const entry = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.equal(entry.success, false, JSON.stringify(entry));
      assert.match(entry.message, /kept-skills: is a symlink/, entry.message);
      assert.notEqual(r.status, 0);
      // PARTIAL FAILURE / IDENTITY REUSE: skills the failed run already copied are journaled in the marker, so with the
      // link gone a re-run recognizes them as its own and moves only the person's dir.
      const copiedBefore = existsSync(join(claudeHome, "skills", "wicked-bus-emit"));
      process.stdout.write(`# ${variant}: the failed run had ${copiedBefore ? "already copied" : "not yet copied"} wicked-bus-emit\n`);
      unlinkSync(join(claudeHome, "wicked-installer", "kept-skills"));
      const again = spawnSync(process.execPath, [join(ROOT, "dist", "install-claude.js"), "wicked-bus", "--skip-binaries", "--source-root", src, "--claude-home", claudeHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
      const moved = JSON.parse(again.stdout).reports.find((e) => e.productId === "wicked-bus").actions.filter((a) => a.kind === "collision-moved");
      assert.deepEqual(moved.map((a) => a.target), ["skills/wicked-bus-status"], JSON.stringify(moved));
      const kept = readdirSync(join(claudeHome, "wicked-installer", "kept-skills"));
      assert.equal(kept.length, 1, kept.join(", "));
      assert.equal(readFileSync(join(claudeHome, "wicked-installer", "kept-skills", kept[0], "SKILL.md"), "utf8"), MINE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("install-claude.js says when a moved dir holds relative links that point outside it (installer#101)", { skip: process.platform === "win32" ? "POSIX symlinks" : process.getuid?.() === 0 ? "root ignores the mode" : false }, () => {
  const home = mkdtempSync(join(tmpdir(), "wicked-host-skills-"));
  try {
    const src = join(home, "src");
    cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
    const claudeHome = join(home, ".claude");
    const mine = join(claudeHome, "skills", "wicked-bus-emit");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), "---\nname: wicked-bus-emit\n---\nmine\n");
    writeFileSync(join(claudeHome, "skills", "notes.md"), "shared\n");
    symlinkSync("../notes.md", join(mine, "notes.md")); // leaves the dir: dangles after the move
    symlinkSync("SKILL.md", join(mine, "self.md")); // stays inside: still resolves
    symlinkSync(".", join(mine, "here")); // the dir itself: still resolves
    mkdirSync(join(mine, "locked")); // an unreadable subdir never stops the move (codex r1 W12)
    chmodSync(join(mine, "locked"), 0o000);
    const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
    const r = spawnSync(process.execPath, [join(ROOT, "dist", "install-claude.js"), "wicked-bus", "--skip-binaries", "--source-root", src, "--claude-home", claudeHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
    const kept = readdirSync(join(claudeHome, "wicked-installer", "kept-skills"));
    for (const name of kept) chmodSync(join(claudeHome, "wicked-installer", "kept-skills", name, "locked"), 0o755);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const moved = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus").actions.filter((a) => a.kind === "collision-moved");
    assert.equal(moved.length, 1, JSON.stringify(moved));
    assert.match(moved[0].detail, /; 1 relative link\(s\) inside point outside it and may dangle or point elsewhere now$/, moved[0].detail);
    assert.equal(readFileSync(join(claudeHome, "skills", "notes.md"), "utf8"), "shared\n", "the link's target is untouched");
  } finally {
    const stuck = join(home, ".claude", "skills", "wicked-bus-emit", "locked");
    if (existsSync(stuck)) chmodSync(stuck, 0o755);
    rmSync(home, { recursive: true, force: true });
  }
});
