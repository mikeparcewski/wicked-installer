// wicked-installer#118: Claude install purges prior-era agents/ and commands/ artifacts of a product (by the prior marker,
// or by the product's name prefix). Those were never recorded with a digest, so nothing proves one is still the
// installer's copy: each is moved to wicked-installer/kept-skills/ and reported, never deleted. Real route: the built
// install-claude.js in a scratch HOME with the wicked-bus fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const skip = process.platform === "win32" ? "POSIX fixture paths" : false;

function world() {
  const home = mkdtempSync(join(tmpdir(), "wicked-kept-entries-"));
  const src = join(home, "src");
  cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
  const cfg = join(home, ".claude");
  return { home, src, cfg, marker: join(cfg, "wicked-installer", "claude-install.json"), kept: join(cfg, "wicked-installer", "kept-skills") };
}
function install(w, ...extra) {
  const r = spawnSync(process.execPath, [join(ROOT, "dist", "install-claude.js"), "wicked-bus", "--skip-binaries", "--source-root", w.src, "--claude-home", w.cfg, "--json", ...extra], { encoding: "utf8", env: { HOME: w.home, USERPROFILE: w.home, PATH: "/usr/bin:/bin", NO_COLOR: "1" }, timeout: 60_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return { report: JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus"), stderr: r.stderr };
}
const keptNames = (w) => (existsSync(w.kept) ? readdirSync(w.kept) : []);

test("Claude install keeps a product-prefixed agents/ file and commands/ dir aside instead of deleting them; --dry-run moves nothing", { skip }, () => {
  const w = world();
  try {
    mkdirSync(join(w.cfg, "agents"), { recursive: true });
    writeFileSync(join(w.cfg, "agents", "wicked-bus-custom.md"), "MY OWN AGENT\n");
    mkdirSync(join(w.cfg, "commands", "wicked-bus"), { recursive: true });
    writeFileSync(join(w.cfg, "commands", "wicked-bus", "mine.md"), "MY OWN COMMAND\n");

    const dry = install(w, "--dry-run");
    assert.ok(existsSync(join(w.cfg, "agents", "wicked-bus-custom.md")), "--dry-run moves nothing");
    assert.deepEqual(keptNames(w), []);
    assert.ok(dry.report.actions.some((a) => a.target === "agents/wicked-bus-custom.md" && a.result === "planned"), JSON.stringify(dry.report.actions));

    const { report, stderr } = install(w);
    assert.equal(existsSync(join(w.cfg, "agents", "wicked-bus-custom.md")), false, "out of Claude's agents/ dir");
    const agent = keptNames(w).filter((n) => n.startsWith("wicked-bus-custom.md-"));
    const command = keptNames(w).filter((n) => /^wicked-bus-\d/.test(n));
    assert.equal(agent.length, 1, `the person's agent was deleted, not kept: ${keptNames(w).join(", ")}`);
    assert.equal(command.length, 1, `the person's command dir was deleted, not kept: ${keptNames(w).join(", ")}`);
    assert.equal(readFileSync(join(w.kept, agent[0]), "utf8"), "MY OWN AGENT\n");
    assert.equal(readFileSync(join(w.kept, command[0], "mine.md"), "utf8"), "MY OWN COMMAND\n");
    const moved = report.actions.filter((a) => a.kind === "collision-moved").map((a) => a.target).sort();
    assert.deepEqual(moved, ["agents/wicked-bus-custom.md", "commands/wicked-bus"], JSON.stringify(report.actions));
    assert.ok(stderr.includes(join(w.kept, agent[0])), "the kept path is on stderr at move time");
  } finally {
    rmSync(w.home, { recursive: true, force: true });
  }
});

test("Claude install keeps a prior marker's agents/ record aside too (the marker pass), and a re-install moves nothing more", { skip }, () => {
  const w = world();
  try {
    install(w);
    // A prior-era record, in the shape the marker's files[] carries (kind + config-relative path, no digest).
    const body = JSON.parse(readFileSync(w.marker, "utf8"));
    const rec = body.products["wicked-bus"].files.find((f) => f.kind === "dir");
    assert.ok(rec && !rec.path.startsWith("/"), JSON.stringify(rec));
    body.products["wicked-bus"].files.push({ kind: "file", path: "agents/bus-helper.md" });
    writeFileSync(w.marker, JSON.stringify(body, null, 2));
    mkdirSync(join(w.cfg, "agents"), { recursive: true });
    writeFileSync(join(w.cfg, "agents", "bus-helper.md"), "EDITED AFTER THE OLD INSTALL\n");

    const { report } = install(w);
    const kept = keptNames(w).filter((n) => n.startsWith("bus-helper.md-"));
    assert.equal(kept.length, 1, `deleted, not kept: ${JSON.stringify(report.actions)}`);
    assert.equal(readFileSync(join(w.kept, kept[0]), "utf8"), "EDITED AFTER THE OLD INSTALL\n");
    assert.equal(existsSync(join(w.cfg, "agents", "bus-helper.md")), false);

    const again = install(w);
    assert.equal(again.report.actions.filter((a) => a.kind === "collision-moved").length, 0, JSON.stringify(again.report.actions));
    assert.equal(keptNames(w).length, 1);
  } finally {
    rmSync(w.home, { recursive: true, force: true });
  }
});

test("keepCopy (#117): a name with separators or a leading dot stays one file inside kept-skills, mode 0600", { skip }, async () => {
  const { keepCopy } = await import("../dist/kept-skills.js");
  const home = mkdtempSync(join(tmpdir(), "wicked-keep-copy-"));
  try {
    const kept = keepCopy(home, "../../outside/x.mcp-entry.toml", "a test entry", "text\n");
    assert.equal(dirname(kept), join(home, "wicked-installer", "kept-skills"));
    assert.equal(readFileSync(kept, "utf8"), "text\n");
    assert.equal(statSync(kept).mode & 0o777, 0o600);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
