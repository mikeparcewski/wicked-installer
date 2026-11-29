// wicked-installer#115: the hook adapters Pi and OpenCode install (extensions/<id>.ts + <id>-hooks/, plugins/<id>.ts +
// <id>-hooks/) are kept like skill dirs (#100, #113): replaced or removed only while they still have the digest the
// install recorded, otherwise moved to wicked-installer/kept-skills/ and reported. Real route: the built scripts in a
// scratch HOME, with a wicked-bus package that ships both adapters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOSTS = [
  // cli, home flag, home (under HOME), adapter dir, adapter source file, marker
  ["pi", "--pi-home", join(".pi", "agent"), "extensions", "pi-extension.ts", "pi-install.json"],
  ["opencode", "--opencode-home", join(".config", "opencode"), "plugins", "opencode-plugin.ts", "opencode-install.json"],
];

function world(adapterFile) {
  const home = mkdtempSync(join(tmpdir(), "wicked-kept-files-"));
  const src = join(home, "src");
  cpSync(join(ROOT, "tests", "fixtures", "wicked-bus-mini"), join(src, "wicked-bus"), { recursive: true });
  const hooks = join(src, "wicked-bus", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, adapterFile), "export default {}; // adapter v1\n");
  writeFileSync(join(hooks, "on-start.sh"), "#!/bin/sh\necho v1\n");
  return { home, src, hooks };
}

for (const [cli, homeFlag, homeRel, adapterRel, adapterFile, markerName] of HOSTS) {
  const skip = process.platform === "win32" ? "POSIX fixture paths" : false;

  test(`install-${cli}.js: an edited hook adapter is kept on re-install, an unedited one is replaced with no move; --dry-run changes nothing`, { skip }, () => {
    const w = world(adapterFile);
    try {
      const hostHome = join(w.home, homeRel);
      const env = { HOME: w.home, USERPROFILE: w.home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const run = (...extra) => spawnSync(process.execPath, [join(ROOT, "dist", `install-${cli}.js`), "wicked-bus", "--skip-binaries", "--source-root", w.src, homeFlag, hostHome, "--json", ...extra], { encoding: "utf8", env, timeout: 60_000 });
      const file = join(hostHome, adapterRel, "wicked-bus.ts");
      const hooksDir = join(hostHome, adapterRel, "wicked-bus-hooks");
      const keptDir = join(hostHome, "wicked-installer", "kept-skills");
      const keptNow = () => (existsSync(keptDir) ? readdirSync(keptDir) : []);

      assert.equal(run().status, 0);
      assert.match(readFileSync(file, "utf8"), /adapter v1/);

      // Unedited: a new release replaces both in place and moves nothing.
      writeFileSync(join(w.hooks, adapterFile), "export default {}; // adapter v2\n");
      writeFileSync(join(w.hooks, "on-start.sh"), "#!/bin/sh\necho v2\n");
      const r2 = run();
      assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
      assert.match(readFileSync(file, "utf8"), /adapter v2/);
      assert.match(readFileSync(join(hooksDir, "on-start.sh"), "utf8"), /v2/);
      assert.deepEqual(keptNow(), []);

      // The person edits the adapter file and a hook script.
      writeFileSync(file, `${readFileSync(file, "utf8")}// MY OWN EDIT\n`);
      writeFileSync(join(hooksDir, "on-start.sh"), "#!/bin/sh\necho MY OWN HOOK\n");
      const dry = run("--dry-run");
      assert.equal(dry.status, 0);
      assert.match(readFileSync(file, "utf8"), /MY OWN EDIT/, "--dry-run changes nothing");
      assert.deepEqual(keptNow(), [], "--dry-run moves nothing");

      const r3 = run();
      assert.equal(r3.status, 0, `${r3.stdout}\n${r3.stderr}`);
      const keptFile = keptNow().filter((n) => n.startsWith("wicked-bus.ts-"));
      const keptHooks = keptNow().filter((n) => n.startsWith("wicked-bus-hooks-"));
      assert.equal(keptFile.length, 1, keptNow().join(", "));
      assert.equal(keptHooks.length, 1, keptNow().join(", "));
      assert.match(readFileSync(join(keptDir, keptFile[0]), "utf8"), /MY OWN EDIT/, "the edited adapter is kept intact");
      assert.match(readFileSync(join(keptDir, keptHooks[0], "on-start.sh"), "utf8"), /MY OWN HOOK/, "the edited hooks dir is kept intact");
      assert.doesNotMatch(readFileSync(file, "utf8"), /MY OWN EDIT/, "the release's adapter is installed in its place");
      const entry = JSON.parse(r3.stdout).reports.find((e) => e.productId === "wicked-bus");
      const moved = (entry.actions ?? []).filter((a) => a.kind === "collision-moved").map((a) => a.target).sort();
      assert.deepEqual(moved, [hooksDir, file].sort(), JSON.stringify(entry));
      assert.ok(r3.stderr.includes(join(keptDir, keptFile[0])), "the kept path is on stderr at move time");
      // The marker records each adapter's digest under its home-relative path.
      const marker = JSON.parse(readFileSync(join(hostHome, "wicked-installer", markerName), "utf8")).products.find((p) => p.id === "wicked-bus");
      assert.deepEqual(Object.keys(marker.assetDigests ?? {}).sort(), [`${adapterRel}/wicked-bus-hooks`, `${adapterRel}/wicked-bus.ts`], JSON.stringify(marker));
    } finally {
      rmSync(w.home, { recursive: true, force: true });
    }
  });

  test(`install-${cli}.js uninstall: an edited hook adapter is kept, an unedited one is removed; a pre-#115 record keeps both`, { skip }, () => {
    const w = world(adapterFile);
    try {
      const hostHome = join(w.home, homeRel);
      const env = { HOME: w.home, USERPROFILE: w.home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
      const script = join(ROOT, "dist", `install-${cli}.js`);
      const install = () => spawnSync(process.execPath, [script, "wicked-bus", "--skip-binaries", "--source-root", w.src, homeFlag, hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
      const uninstall = (...extra) => spawnSync(process.execPath, [script, "uninstall", "wicked-bus", homeFlag, hostHome, "--json", ...extra], { encoding: "utf8", env, timeout: 60_000 });
      const file = join(hostHome, adapterRel, "wicked-bus.ts");
      const hooksDir = join(hostHome, adapterRel, "wicked-bus-hooks");
      const keptDir = join(hostHome, "wicked-installer", "kept-skills");
      const keptNow = () => (existsSync(keptDir) ? readdirSync(keptDir) : []);

      assert.equal(install().status, 0);
      writeFileSync(file, `${readFileSync(file, "utf8")}// MY OWN EDIT\n`);
      const dry = uninstall("--dry-run");
      assert.equal(dry.status, 0);
      assert.ok(existsSync(file) && existsSync(hooksDir), "--dry-run removes nothing");
      assert.deepEqual(keptNow(), []);

      const r = uninstall();
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const rep = JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.equal(existsSync(file), false);
      assert.equal(existsSync(hooksDir), false, "the unedited hooks dir is removed");
      assert.ok(rep.removed.includes(hooksDir), JSON.stringify(rep));
      const keptFile = keptNow().filter((n) => n.startsWith("wicked-bus.ts-"));
      assert.equal(keptFile.length, 1, keptNow().join(", "));
      assert.match(readFileSync(join(keptDir, keptFile[0]), "utf8"), /MY OWN EDIT/);
      assert.deepEqual((rep.actions ?? []).filter((a) => a.kind === "collision-moved").map((a) => a.target), [file], JSON.stringify(rep));

      // A record from before #115 has no assetDigests: nothing proves the adapters unchanged, so both are kept.
      assert.equal(install().status, 0);
      const markerFile = join(hostHome, "wicked-installer", markerName);
      const body = JSON.parse(readFileSync(markerFile, "utf8"));
      delete body.products.find((p) => p.id === "wicked-bus").assetDigests;
      writeFileSync(markerFile, JSON.stringify(body));
      const legacy = uninstall();
      assert.equal(legacy.status, 0, `${legacy.stdout}\n${legacy.stderr}`);
      const rep2 = JSON.parse(legacy.stdout).reports.find((e) => e.productId === "wicked-bus");
      assert.ok(!rep2.removed.includes(file) && !rep2.removed.includes(hooksDir), JSON.stringify(rep2));
      assert.equal(keptNow().filter((n) => n.startsWith("wicked-bus.ts-")).length, 2, keptNow().join(", "));
      assert.equal(keptNow().filter((n) => n.startsWith("wicked-bus-hooks-")).length, 1, keptNow().join(", "));
    } finally {
      rmSync(w.home, { recursive: true, force: true });
    }
  });
}

// Coord ruling on #115 (text only): install says JSONC comments are dropped when it rewrites opencode.jsonc, as
// uninstall already does, and says nothing about comments when the file had none or was not rewritten.
test("install-opencode.js: registering skills.paths in a commented opencode.jsonc says the comments were dropped", { skip: process.platform === "win32" ? "POSIX fixture paths" : false }, () => {
  const w = world("opencode-plugin.ts");
  try {
    const hostHome = join(w.home, ".config", "opencode");
    const env = { HOME: w.home, USERPROFILE: w.home, PATH: "/usr/bin:/bin", NO_COLOR: "1" };
    const run = () => spawnSync(process.execPath, [join(ROOT, "dist", "install-opencode.js"), "wicked-bus", "--skip-binaries", "--source-root", w.src, "--opencode-home", hostHome, "--json"], { encoding: "utf8", env, timeout: 60_000 });
    const cfg = join(hostHome, "opencode.jsonc");
    const message = (r) => JSON.parse(r.stdout).reports.find((e) => e.productId === "wicked-bus").message;
    mkdirSync(hostHome, { recursive: true });
    writeFileSync(cfg, '// my theme notes\n{ "theme": "dark" /* keep */ }\n');
    const r1 = run();
    assert.equal(r1.status, 0, `${r1.stdout}\n${r1.stderr}`);
    assert.doesNotMatch(readFileSync(cfg, "utf8"), /my theme notes/);
    assert.match(message(r1), /opencode\.jsonc rewritten as JSON; JSONC comments dropped/, r1.stdout);
    assert.match(r1.stderr, /opencode\.jsonc rewritten as JSON; JSONC comments dropped/, "said where the central summary shows it");
    // Already registered: not rewritten, nothing said.
    const r2 = run();
    assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
    assert.doesNotMatch(message(r2), /rewritten|comments/);
    // A comment-free config is rewritten but no comment is claimed lost.
    writeFileSync(cfg, '{ "theme": "dark" }\n');
    const r3 = run();
    assert.equal(r3.status, 0, `${r3.stdout}\n${r3.stderr}`);
    assert.doesNotMatch(message(r3), /comments dropped/);
  } finally {
    rmSync(w.home, { recursive: true, force: true });
  }
});
