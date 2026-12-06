import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudePluginSpec, planClaudePlugin, readRegistration, registerClaudePlugin, registrationVerdict, spawnClaude } from "../dist/claude-plugin.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "claude-2.1.325-registration");
const spec = claudePluginSpec({ id: "wicked-garden", install: { marketplace: "mikeparcewski/wicked-garden" } });
const ok = { status: 0, stdout: "", stderr: "" };
const failed = { status: 1, stdout: "", stderr: "update transport unavailable" };
function seed(dir, scope = "user") {
  mkdirSync(join(dir, "plugins"), { recursive: true });
  for (const name of ["installed_plugins.json", "known_marketplaces.json", "settings.json"]) {
    const data = JSON.parse(readFileSync(join(fixture, name), "utf8"));
    if (name === "installed_plugins.json") {
      data.plugins[spec.pluginId][0].scope = scope;
      data.plugins[spec.pluginId][0].installPath = join(dir, "plugins", "cache", "wicked-garden", "wicked-garden", "12.72.0");
    }
    if (name === "known_marketplaces.json") data[spec.marketplaceName].installLocation = join(dir, "plugins", "marketplaces", "wicked-garden");
    writeFileSync(join(dir, name === "settings.json" ? name : `plugins/${name}`), JSON.stringify(data, null, 2));
  }
  const payload = join(dir, "plugins/cache/wicked-garden/wicked-garden/12.72.0/.claude-plugin");
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, "plugin.json"), readFileSync(join(fixture, "plugin.json")));
  assert.equal(registrationVerdict(readRegistration(dir, spec)).state, "registered", "seed must start healthy");
  return join(payload, "plugin.json");
}
function bytes(dir) {
  return Object.fromEntries(["plugins/installed_plugins.json", "plugins/known_marketplaces.json", "settings.json"].map(p => [p, readFileSync(join(dir, p), "utf8")]));
}
function execute(dirs, action, options = {}) {
  const calls = [], logs = [];
  let error;
  try {
    registerClaudePlugin(spec, {
      configDirs: { dirs, origin: "env" }, source: spec.source,
      env: { WICKED_CLAUDE_BIN: join(here, "claude-stub.mjs"), ...options.env }, platform: options.platform, log: line => logs.push(line),
      spawner: (_bin, args, dir) => {
        if (args[0] === "--version") return { ...ok, stdout: "2.1.325 (Claude Code)" };
        calls.push({ args, dir });
        if (args[1] === "marketplace" && args[2] === "remove") {
          // Native Claude 2.1.325 also removes this marketplace's plugin records and
          // enabled settings. Modeling only known_marketplaces.json hides data loss.
          const removed = JSON.parse(readFileSync(join(fixture, "after-marketplace-remove.json"), "utf8"));
          for (const [path, data] of Object.entries(removed)) writeFileSync(join(dir, path), JSON.stringify(data));
          return ok;
        }
        if (args[1] === "uninstall") {
          writeFileSync(join(dir, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: {} }));
          writeFileSync(join(dir, "settings.json"), JSON.stringify({ enabledPlugins: {} }));
          return ok;
        }
        return action(args, dir);
      },
    });
  } catch (err) { error = err; }
  return { calls, logs: logs.join("\n"), error };
}
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "wicked-update-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
for (const scope of ["user", "project", "managed"]) {
  test(`failed repeat update preserves ${scope === "user" ? "captured native user" : `synthetic ${scope}`} registration and reports failure`, t => {
    const dir = scratch(t); const payload = seed(dir, scope); const before = bytes(dir); const payloadBefore = readFileSync(payload);
    const result = execute([dir], () => failed);
    assert.match(result.error?.message ?? "", /plugin update .* failed \(exit 1\)/);
    assert.deepEqual(bytes(dir), before, "existing registry and enabled setting must survive");
    assert.deepEqual(readFileSync(payload), payloadBefore);
    assert.equal(registrationVerdict(readRegistration(dir, spec)).state, "registered");
    assert.deepEqual(result.calls.map(c => c.args), [["plugin", "update", spec.pluginId, ...(scope === "user" ? [] : ["--scope", scope])]]);
    assert.match(result.error.message, /did not uninstall pre-existing plugin; current registration: registered/);
  });
}
for (const reportedSuccess of [false, true]) {
  test(`a damaged update (${reportedSuccess ? "exit0" : "exit1"}) is not described as healthy or uninstalled`, t => {
    const dir = scratch(t); const payload = seed(dir); const before = bytes(dir);
    const result = execute([dir], () => { rmSync(payload); return reportedSuccess ? ok : failed; });
    assert.ok(result.error, "failure stays a failure even if Claude exited0");
    assert.deepEqual(bytes(dir), before, "do not remove the existing record or enabled setting");
    assert.equal(registrationVerdict(readRegistration(dir, spec)).state, "partial");
    assert.match(result.error.message, /did not uninstall pre-existing plugin; current registration: partially registered/);
    assert.ok(!result.calls.some(c => c.args[1] === "uninstall"));
  });
}
test("unreadable preflight state does not uninstall an existing plugin", t => {
  const dir = scratch(t); seed(dir); writeFileSync(join(dir, "plugins/installed_plugins.json"), "{bad JSON"); const before = bytes(dir);
  const result = execute([dir], () => { throw new Error("no mutation expected"); });
  assert.match(result.error?.message ?? "", /registration state unreadable/);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(bytes(dir), before);
});
test("failed fresh install still uninstalls its partial record and rolls back its marketplace add", t => {
  const dir = scratch(t);
  const result = execute([dir], args => {
    if (args[1] === "install") { rmSync(seed(dir)); return failed; }
    return ok;
  });
  assert.ok(result.error);
  assert.deepEqual(result.calls.map(c => c.args), [
    ["plugin", "marketplace", "add", spec.source], ["plugin", "install", spec.pluginId],
    ["plugin", "uninstall", spec.pluginId], ["plugin", "marketplace", "remove", spec.marketplaceName],
  ]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "plugins/installed_plugins.json"))).plugins, {});
});
test("failed repair still cleans up a prior incomplete record", t => {
  const dir = scratch(t); const payload = seed(dir); rmSync(payload);
  const result = execute([dir], () => failed);
  assert.ok(result.error);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "install", spec.pluginId], ["plugin", "uninstall", spec.pluginId]]);
});
test("a failed marketplace add does not uninstall a plugin before attempting install", t => {
  const dir = scratch(t);
  const result = execute([dir], () => failed);
  assert.ok(result.error);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "marketplace", "add", spec.source]]);
});
test("a failed first config dir keeps its plugin while a later config dir still updates", t => {
  const root = scratch(t), first = join(root, "first"), second = join(root, "second");
  seed(first); seed(second); const before = bytes(first);
  const result = execute([first, second], (_args, dir) => dir === first ? failed : ok);
  assert.ok(result.error);
  assert.deepEqual(bytes(first), before);
  assert.deepEqual(result.calls.map(c => c.dir), [first, second]);
  assert.match(result.error.message, /left registered/);
  assert.equal(registrationVerdict(readRegistration(second, spec)).state, "registered");
});

test("failed repair of an incomplete project record preserves the healthy user scope", t => {
  const dir = scratch(t); seed(dir);
  const installed = JSON.parse(readFileSync(join(dir, "plugins/installed_plugins.json")));
  installed.plugins[spec.pluginId].push({ ...installed.plugins[spec.pluginId][0], scope: "project", version: "12.72.0-project", installPath: join(dir, "plugins/cache/wicked-garden/wicked-garden/12.72.0-project") });
  writeFileSync(join(dir, "plugins/installed_plugins.json"), JSON.stringify(installed));
  const before = bytes(dir), result = execute([dir], () => failed);
  assert.ok(result.error);
  assert.deepEqual(bytes(dir), before);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "install", spec.pluginId]]);
  assert.match(result.logs, /current registration: partially registered/);
});
test("a repair process that never starts must not authorize uninstall", t => {
  const dir = scratch(t); rmSync(seed(dir)); const before = bytes(dir);
  const result = execute([dir], () => ({ status: null, started: false, stdout: "", stderr: "spawn EAGAIN" }));
  assert.match(result.error?.message ?? "", /spawn EAGAIN/);
  assert.deepEqual(bytes(dir), before);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "install", spec.pluginId]]);
});
test("a started repair terminated by signal still cleans its incomplete record", t => {
  const dir = scratch(t); rmSync(seed(dir));
  const result = execute([dir], () => ({ status: null, started: true, stdout: "", stderr: "terminated by signal" }));
  assert.ok(result.error);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "install", spec.pluginId], ["plugin", "uninstall", spec.pluginId]]);
});
test("captured paths are rebased structurally even when the scratch root has replacement tokens", t => {
  const dir = join(scratch(t), "scope-$&-root"); seed(dir);
  assert.equal(registrationVerdict(readRegistration(dir, spec)).state, "registered");
});

test("real spawn reports a launch failure as not started", t => {
  const dir = scratch(t);
  const result = spawnClaude(join(dir, "missing-claude"), ["--version"], dir, "capture");
  assert.equal(result.status, null);
  assert.equal(result.started, false);
});
test("real spawn reports a signal-terminated child as started", { skip: process.platform === "win32" ? "POSIX signal termination probe" : false }, t => {
  const dir = scratch(t);
  const result = spawnClaude(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], dir, "capture");
  assert.equal(result.status, null);
  assert.equal(result.started, true);
});

for (const variant of ["failed update", "unstarted update", "damaged update", "mixed-scope repair"]) {
  test(`missing marketplace ${variant} keeps the prior plugin and the repaired marketplace`, t => {
    const dir = scratch(t); seed(dir); const before = bytes(dir);
    if (variant === "mixed-scope repair") {
      const installed = JSON.parse(before["plugins/installed_plugins.json"]);
      installed.plugins[spec.pluginId].push({ ...installed.plugins[spec.pluginId][0], scope: "project", version: "12.72.0-project", installPath: join(dir, "plugins/cache/wicked-garden/wicked-garden/12.72.0-project") });
      before["plugins/installed_plugins.json"] = JSON.stringify(installed);
      writeFileSync(join(dir, "plugins/installed_plugins.json"), before["plugins/installed_plugins.json"]);
    }
    rmSync(join(dir, "plugins/known_marketplaces.json"));
    const result = execute([dir], args => {
      if (args[1] === "update" || args[1] === "install") {
        if (variant === "damaged update") rmSync(join(dir, "plugins/cache/wicked-garden/wicked-garden/12.72.0/.claude-plugin/plugin.json"));
        return variant === "unstarted update" ? { ...failed, status: null, started: false } : failed;
      }
      if (args[2] === "add") writeFileSync(join(dir, "plugins/known_marketplaces.json"), before["plugins/known_marketplaces.json"]);
      return ok;
    });
    assert.ok(result.error);
    assert.deepEqual(bytes(dir), before, "existing registry/settings survive and the repaired marketplace remains");
    assert.deepEqual(result.calls.map(c => c.args), [["plugin", "marketplace", "add", spec.source], ["plugin", variant === "mixed-scope repair" ? "install" : "update", spec.pluginId]]);
    assert.match(result.error.message, /kept this run's marketplace add to preserve plugin state/);
    const expected = ["damaged update", "mixed-scope repair"].includes(variant) ? "partially registered" : "registered";
    assert.ok(result.error.message.includes(`current registration: ${expected}`));
  });
}
test("dry run keeps a missing marketplace repair on failure when an intact record predates the run", t => {
  const dir = scratch(t); seed(dir); rmSync(join(dir, "plugins/known_marketplaces.json"));
  const outcome = planClaudePlugin(spec, {
    configDirs: { dirs: [dir], origin: "env" }, source: spec.source,
    env: { WICKED_CLAUDE_BIN: join(here, "claude-stub.mjs") },
    spawner: () => ({ ...ok, stdout: "2.1.325 (Claude Code)" }),
  });
  assert.deepEqual(outcome.failures, []);
  assert.match(outcome.lines.join("\n"), /keep this run's marketplace add to preserve the pre-existing plugin/);
  assert.doesNotMatch(outcome.lines.join("\n"), /plugin marketplace remove/);
});
test("failure of the second healthy scope update preserves all prior records", t => {
  const dir = scratch(t); seed(dir);
  const file = join(dir, "plugins/installed_plugins.json"), data = JSON.parse(readFileSync(file));
  data.plugins[spec.pluginId].push({ ...data.plugins[spec.pluginId][0], scope: "project" });
  writeFileSync(file, JSON.stringify(data)); const before = bytes(dir);
  const result = execute([dir], args => args.at(-1) === "project" ? failed : ok);
  assert.ok(result.error); assert.deepEqual(bytes(dir), before);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "update", spec.pluginId, "--scope", "user"], ["plugin", "update", spec.pluginId, "--scope", "project"]]);
  assert.match(result.error.message, /current registration: registered/);
});
test("failed marketplace add preserves pre-existing registry and settings", t => {
  const dir = scratch(t); seed(dir); const before = bytes(dir); rmSync(join(dir, "plugins/known_marketplaces.json"));
  const result = execute([dir], () => failed);
  assert.ok(result.error);
  for (const name of ["plugins/installed_plugins.json", "settings.json"]) assert.equal(readFileSync(join(dir, name), "utf8"), before[name]);
  assert.equal(result.calls.length, 1);
});
test("native corruption during update reports unreadable state without claiming the old plugin remains", t => {
  const dir = scratch(t); seed(dir);
  const result = execute([dir], () => { writeFileSync(join(dir, "plugins/installed_plugins.json"), "{native partial write"); return failed; });
  assert.match(result.error?.message ?? "", /did not uninstall pre-existing plugin; current registration: unreadable/);
  assert.equal(result.calls.length, 1);
  assert.equal(readFileSync(join(dir, "plugins/installed_plugins.json"), "utf8"), "{native partial write");
});
test("unreadable state created by a failed fresh install refuses both destructive rollback commands", t => {
  const dir = scratch(t);
  const result = execute([dir], args => {
    if (args[1] === "install") { seed(dir); writeFileSync(join(dir, "plugins/installed_plugins.json"), "{partial write"); return failed; }
    return ok;
  });
  assert.match(result.error?.message ?? "", /unreadable/);
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "marketplace", "add", spec.source], ["plugin", "install", spec.pluginId]]);
});
test("unsafe Windows launch shape fails before any plugin mutation", t => {
  const dir = scratch(t); seed(dir); const before = bytes(dir), shim = join(dir, "claude%fixture.cmd"); writeFileSync(shim, "");
  const result = execute([dir], () => failed, { env: { WICKED_CLAUDE_BIN: shim }, platform: "win32" });
  assert.match(result.error?.message ?? "", /refusing to route/);
  assert.deepEqual(bytes(dir), before); assert.deepEqual(result.calls, []);
});

test("a failed fresh command that nevertheless creates a healthy registration keeps its marketplace and record", t => {
  const dir = scratch(t);
  const result = execute([dir], args => { if (args[1] === "install") { seed(dir); return failed; } return ok; });
  assert.ok(result.error);
  assert.equal(registrationVerdict(readRegistration(dir, spec)).state, "registered");
  assert.deepEqual(result.calls.map(c => c.args), [["plugin", "marketplace", "add", spec.source], ["plugin", "install", spec.pluginId]]);
  assert.match(result.error.message, /did not uninstall currently registered plugin/);
});
