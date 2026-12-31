// journey-builder.test.mjs: the clean-install journey keeps the user's docker builder (the buildx plugin, nothing else
// of their docker config) and proves BuildKit in the child's own environment. Every docker here is a fake shell
// script in a private temp home that imitates docker's plugin lookup; no real docker, cluster or network is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const J = await import("../scripts/clean-install-journey.mjs");
const skip = process.platform === "win32" ? "fake executables are POSIX shell scripts" : false;
const SECRETS = ["auths", "credsStore", "credHelpers", "c2VjcmV0", "osxkeychain", "secret-token", "currentContext"];

function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wi-jb-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const realCfg = join(home, ".docker");
  const bin = join(root, "bin");
  const log = join(root, "docker.log");
  for (const d of [home, realCfg, bin]) mkdirSync(d, { recursive: true });
  // A fake docker: like the real CLI, `docker buildx` runs <DOCKER_CONFIG>/cli-plugins/docker-buildx (or a system
  // plugin dir), otherwise "not a docker command". It logs what config dir it saw and what is in it.
  const systemPlugins = join(root, "system-cli-plugins");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
cfg="\${DOCKER_CONFIG:-$HOME/.docker}"
{ printf 'argv=%s\\n' "$*"; printf 'cfg=%s\\n' "$cfg"; printf 'buildkit=%s\\n' "\${DOCKER_BUILDKIT-unset}"; ls -A "$cfg" 2>/dev/null | sed 's/^/entry=/'; [ -f "$cfg/config.json" ] && sed 's/^/config=/' "$cfg/config.json"; env | sed 's/^/env=/'; } >> "${log}"
if [ "$1" = buildx ]; then
  for d in "$cfg/cli-plugins" "${systemPlugins}"; do
    [ -x "$d/docker-buildx" ] && exec "$d/docker-buildx" "$@"
  done
  echo "docker: 'buildx' is not a docker command." >&2
  exit 1
fi
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  const plugin = (dir) => { mkdirSync(dir, { recursive: true }); const p = join(dir, "docker-buildx"); writeFileSync(p, "#!/bin/sh\necho 'github.com/docker/buildx v0.19.3 fake'\n"); chmodSync(p, 0o755); return p; };
  // The operator's real config holds credentials that must never reach the child.
  const credentials = (extra = {}) => writeFileSync(join(realCfg, "config.json"), JSON.stringify({ auths: { "registry.example": { auth: "c2VjcmV0" } }, credsStore: "osxkeychain", credHelpers: { "gcr.io": "gcloud" }, currentContext: "rancher-desktop", ...extra }));
  const scratch = join(root, "scratch");
  const scratchCfg = join(scratch, "docker-config");
  mkdirSync(scratchCfg, { recursive: true });
  const childEnv = (inherit = {}) => J.childEnv({ scratch, home: join(scratch, "home"), prefix: join(scratch, "prefix"), tools: bin, tag: "latest", port: 7791, kubeconfig: join(scratch, "kube", "config"), kubectl: null, dockerConfig: scratchCfg, inherit });
  const logText = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { root, home, realCfg, bin, log, plugin, credentials, scratchCfg, childEnv, logText, systemPlugins, docker: join(bin, "docker") };
}

/** Every path under dir (symlinks not followed) and the text of every regular file. */
function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = lstatSync(p);
    out.push({ p, link: st.isSymbolicLink() ? readlinkSync(p) : null, text: st.isFile() ? readFileSync(p, "utf8") : "" });
    if (st.isDirectory()) out.push(...walk(p));
  }
  return out;
}

function assertNoCredentials(w, env) {
  const tree = walk(w.scratchCfg);
  assert.ok(!tree.some((f) => f.p.endsWith("config.json")), "no config.json in the child's docker config");
  for (const f of tree) for (const s of SECRETS) assert.ok(!f.text.includes(s), `${s} in ${f.p}`);
  for (const [k, v] of Object.entries(env)) for (const s of SECRETS) assert.ok(!String(v).includes(s), `${s} in env ${k}`);
  assert.equal(env.DOCKER_AUTH_CONFIG, undefined);
  const seen = w.logText();
  assert.doesNotMatch(seen, /^config=/m, "the child's docker read no config.json");
  for (const s of SECRETS) assert.ok(!seen.includes(s), `${s} seen by the child's docker`);
  assert.ok(!seen.includes(`cfg=${w.realCfg}`), "the child's docker never used the operator's config dir");
}

test("buildx present in the operator's cli-plugins: only the plugin is linked and BuildKit is proven in the child env", { skip }, (t) => {
  const w = world(t);
  w.credentials();
  const plugin = w.plugin(join(w.realCfg, "cli-plugins"));
  assert.equal(J.linkBuildxPlugin(w.realCfg, w.scratchCfg, "linux"), realpathSync(plugin));
  const tree = walk(w.scratchCfg);
  assert.deepEqual(tree.map((f) => f.p.slice(w.scratchCfg.length)), ["/cli-plugins", "/cli-plugins/docker-buildx"]);
  assert.equal(tree[1].link, realpathSync(plugin));
  const env = w.childEnv({ DOCKER_AUTH_CONFIG: '{"auths":{}}', DOCKER_CONFIG: w.realCfg, DOCKER_BUILDKIT: "0", HOME: w.home });
  const r = J.childBuilder(w.docker, env, spawnSync);
  assert.equal(r.status, "pass", r.detail);
  assert.match(r.detail, /buildx v0\.19\.3/);
  assert.match(w.logText(), new RegExp(`cfg=${w.scratchCfg}\\n`));
  assert.match(w.logText(), /buildkit=unset/, "the operator's DOCKER_BUILDKIT=0 is not inherited");
  assertNoCredentials(w, env);
});

test("buildx from cliPluginsExtraDirs (Homebrew style): linked by that one key, credentials stay behind", { skip }, (t) => {
  const w = world(t);
  const brew = join(w.root, "brew", "lib", "docker", "cli-plugins");
  const plugin = w.plugin(brew);
  w.credentials({ cliPluginsExtraDirs: ["relative/ignored", brew] });
  assert.equal(J.linkBuildxPlugin(w.realCfg, w.scratchCfg, "linux"), realpathSync(plugin));
  const env = w.childEnv();
  assert.equal(J.childBuilder(w.docker, env, spawnSync).status, "pass");
  assertNoCredentials(w, env);
});

test("buildx missing: nothing is linked and the builder step fails with the fix, before any install", { skip }, (t) => {
  const w = world(t);
  w.credentials();
  // A non-executable file and a directory named like the plugin are not plugins.
  mkdirSync(join(w.realCfg, "cli-plugins"), { recursive: true });
  writeFileSync(join(w.realCfg, "cli-plugins", "docker-buildx"), "not executable");
  assert.equal(J.linkBuildxPlugin(w.realCfg, w.scratchCfg, "linux"), null);
  assert.deepEqual(readdirSync(w.scratchCfg), []);
  const env = w.childEnv();
  const r = J.childBuilder(w.docker, env, spawnSync);
  assert.equal(r.status, "fail");
  assert.match(r.detail, /docker buildx version failed in the child's environment \(exit 1\)/);
  assert.match(r.hint, /install the buildx plugin/);
  assertNoCredentials(w, env);
});

test("a system plugin dir still serves the child: no link needed (Ubuntu docker-buildx, Docker's apt plugin)", { skip }, (t) => {
  const w = world(t);
  w.plugin(w.systemPlugins);
  assert.equal(J.linkBuildxPlugin(w.realCfg, w.scratchCfg, "linux"), null);
  assert.equal(J.childBuilder(w.docker, w.childEnv(), spawnSync).status, "pass");
});

test("DOCKER_BUILDKIT=0 in the child's environment fails the builder step without running docker", { skip }, (t) => {
  const w = world(t);
  w.plugin(join(w.realCfg, "cli-plugins"));
  J.linkBuildxPlugin(w.realCfg, w.scratchCfg, "linux");
  for (const off of ["0", "false", "FALSE", " f "]) {
    const r = J.childBuilder(w.docker, { ...w.childEnv(), DOCKER_BUILDKIT: off }, spawnSync);
    assert.equal(r.status, "fail", off);
    assert.match(r.detail, /DOCKER_BUILDKIT turns BuildKit off/);
  }
  assert.equal(w.logText(), "", "docker was not run");
  assert.equal(J.childBuilder(w.docker, { ...w.childEnv(), DOCKER_BUILDKIT: "1" }, spawnSync).status, "pass");
});

for (const present of [true, false]) test(`runJourney (buildx ${present ? "present" : "missing"}): the builder step runs the linked fake docker in the child env${present ? "" : " and stops before the install"}`, { skip }, async (t) => {
  const w = world(t);
  w.credentials();
  if (present) w.plugin(join(w.realCfg, "cli-plugins"));
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_CONFIG: process.env.DOCKER_CONFIG, DOCKER_BUILDKIT: process.env.DOCKER_BUILDKIT };
  process.env.PATH = w.bin; process.env.HOME = w.home; delete process.env.DOCKER_CONFIG; process.env.DOCKER_BUILDKIT = "0";
  const calls = [];
  let installEnv = null;
  const sp = (cmd, a, o) => {
    calls.push(cmd);
    if (a[0] === "config") return { status: 0, stdout: "apiVersion: v1\n", stderr: "" };
    if (cmd === "npx") { installEnv = o.env; return { status: 1, stdout: "", stderr: "stop here\n" }; }
    if (cmd.endsWith("/docker")) return spawnSync(cmd, a, o); // the fake docker, really run
    return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  try {
    const scratch = join(w.root, "journey");
    const r = await J.runJourney(J.parseArgs(["--scratch", scratch]), { noSignals: true, keepScratch: true, spawnSync: sp });
    const step = r.steps.find((s) => s.step === "builder");
    assert.equal(step.status, present ? "pass" : "fail", step.detail);
    const dockerCfg = join(scratch, "docker-config");
    assert.match(w.logText(), new RegExp(`cfg=${dockerCfg}\\n`));
    assert.match(w.logText(), /buildkit=unset/);
    assert.equal(existsSync(join(dockerCfg, "config.json")), false);
    for (const s of SECRETS) assert.ok(!w.logText().includes(s), s);
    if (present) {
      assert.ok(calls.includes("npx"), "the install ran after the builder passed");
      for (const s of SECRETS) assert.ok(!JSON.stringify(installEnv).includes(s), s);
      assert.equal(installEnv.DOCKER_BUILDKIT, undefined);
    } else {
      assert.ok(!calls.includes("npx"), "no install without a builder");
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
