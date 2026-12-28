// cluster-step-exit.test.mjs — a refused cluster step is no longer dropped (hosted T9, run 52403029805).
//
// ensureClusterForCrew answered `failed` (wicked-core refused crew's part of the k3s cluster), the installer printed
// it in yellow, kept only the garden step's boolean and ended with exit 0. crewSteps now returns both results;
// finishRun applies one rule for the three install paths (scripts, legacy direct, direct `install <ids>`):
//   - a failed cluster step the operator asked for (WICKED_K8S_ADMIN_CONTEXT, real install of crew) exits 1;
//   - an advisory failure (cluster picked by the installer) prints what was and was not installed, exit 0;
//   - a skipped step (no kubectl, guessed context, not ready) and a dry run never exit 1;
//   - pending readiness stays exit 0; a failed garden step still exits 1.
// Requires `npm run build` first. Nothing is spawned: the garden and cluster steps are injected.
import { test } from "node:test";
import assert from "node:assert/strict";

const { crewSteps, crewStepsFailed, finishRun, CLUSTER_PARTIAL_LINE } = await import("../dist/index.js");

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    const r = fn();
    return { r, out: strip(lines.join("\n")) };
  } finally {
    console.log = orig;
  }
}

const REFUSED = { action: "failed", message: "wicked-core cluster install refused the default cluster: image_unavailable: k3s image loader was not found" };
const TIMEOUT = { action: "failed", message: "wicked-core cluster install did not finish within 10 min; the installer stopped waiting" };
const SKIPPED = { action: "skipped", message: "Kubernetes for crew is not ready: the default cluster does not answer." };
const INSTALLED = { action: "installed", message: "Installed crew's part of the default cluster (pod process limit and NetworkPolicy enforcement proven by wicked-core)." };
const PLANNED = { action: "skipped", message: "Would install crew's part of the local Kubernetes cluster (wicked-core cluster install) [dry-run]." };

const NAMED = { PATH: "/nowhere", HOME: "/nowhere", WICKED_K8S_ADMIN_CONTEXT: "default" };
const UNNAMED = { PATH: "/nowhere", HOME: "/nowhere" };

function steps(cluster, { env = NAMED, dryRun = false, gardenFailed = false, ids = ["wicked-crew"] } = {}) {
  const seen = [];
  const { r, out } = captureLog(() => crewSteps(ids, { dryRun }, {
    env,
    garden: () => gardenFailed,
    cluster: (input) => { seen.push(input); return cluster; },
  }));
  return { r, out, seen };
}

test("crewSteps keeps the cluster result: a refusal is clusterFailed, printed with what was and was not installed", () => {
  const { r, out, seen } = steps(REFUSED);
  assert.deepEqual(r, { gardenFailed: false, clusterFailed: true, clusterRequested: true });
  assert.equal(seen.length, 1);
  assert.match(out, /refused the default cluster: image_unavailable/);
  assert.ok(out.includes(CLUSTER_PARTIAL_LINE), out);
  assert.match(CLUSTER_PARTIAL_LINE, /NOT installed/);
  assert.match(CLUSTER_PARTIAL_LINE, /products above were installed/);
  assert.match(CLUSTER_PARTIAL_LINE, /npx wicked-installer install wicked-crew/);
  assert.equal(crewStepsFailed(r), true);
});

test("crewSteps: a timeout is a failure too; skips, installs and dry runs are not", () => {
  assert.equal(steps(TIMEOUT).r.clusterFailed, true);
  for (const k of [SKIPPED, INSTALLED, PLANNED, { action: "already", message: "Kubernetes for crew: ready." }, { action: "not-needed", message: "" }]) {
    const { r, out } = steps(k);
    assert.equal(r.clusterFailed, false, k.action);
    assert.equal(crewStepsFailed(r), false, k.action);
    assert.ok(!out.includes(CLUSTER_PARTIAL_LINE), k.action);
  }
});

test("crewSteps: the cluster is requested only when named, for crew, outside a dry run", () => {
  assert.equal(steps(REFUSED, { env: UNNAMED }).r.clusterRequested, false);
  assert.equal(steps(REFUSED, { env: { ...UNNAMED, WICKED_K8S_ADMIN_CONTEXT: "  " } }).r.clusterRequested, false);
  assert.equal(steps(PLANNED, { dryRun: true }).r.clusterRequested, false);
  assert.equal(steps({ action: "not-needed", message: "" }, { ids: ["wicked-garden"] }).r.clusterRequested, false);
  const advisory = steps(REFUSED, { env: UNNAMED }).r;
  assert.equal(crewStepsFailed(advisory), false, "a cluster the installer picked itself stays advisory");
});

for (const mode of ["scripts", "legacy", "direct"]) {
  test(`finishRun(${mode}): a requested cluster that failed exits 1 with its own line`, () => {
    const crew = steps(REFUSED).r;
    const { r, out } = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew, pending: 1, crewState: "pending" }));
    assert.equal(r, 1);
    assert.match(out, /cluster you named \(WICKED_K8S_ADMIN_CONTEXT\) was not installed/);
    assert.doesNotMatch(out, /Done!|Start Wicked Studio/);
  });

  test(`finishRun(${mode}): an advisory cluster failure stays exit 0 and never says Done`, () => {
    const crew = steps(REFUSED, { env: UNNAMED }).r;
    const { r, out } = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew, pending: 1, crewState: "pending" }));
    assert.equal(r, 0);
    assert.match(out, /Installed, but Wicked Crew can't run jobs yet/);
    assert.doesNotMatch(out, /Done!/);
  });

  test(`finishRun(${mode}): a skipped cluster step and pending readiness stay exit 0`, () => {
    const crew = steps(SKIPPED).r;
    const { r } = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew, pending: 2, crewState: "pending" }));
    assert.equal(r, 0);
  });

  test(`finishRun(${mode}): a dry run with the cluster named plans it and exits 0`, () => {
    const crew = steps(PLANNED, { dryRun: true }).r;
    const { r, out } = captureLog(() => finishRun(mode, { flags: { dryRun: true }, failures: 0, crew, pending: 0, crewState: "absent" }));
    assert.equal(r, 0);
    assert.match(out, /Dry run complete/);
  });

  test(`finishRun(${mode}): a failed garden step still exits 1 (unchanged)`, () => {
    const crew = steps(INSTALLED, { gardenFailed: true }).r;
    const { r, out } = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew, pending: 0, crewState: "pending" }));
    assert.equal(r, 1);
    assert.match(out, /wicked-garden step for crew failed/);
  });

  test(`finishRun(${mode}): a failed installation exits 1 (unchanged), and a clean run says Done`, () => {
    const ok = steps(INSTALLED).r;
    assert.equal(captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 1, crew: ok, pending: 0, crewState: "ready" })).r, 1);
    const done = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew: ok, pending: 0, crewState: "ready" }));
    assert.equal(done.r, 0);
    assert.match(done.out, /Done! Start Wicked Studio/);
  });
}

test("finishRun(scripts): a failed host with crew ready still says Studio can start; a failed requested cluster does not", () => {
  const ok = steps(INSTALLED).r;
  assert.match(captureLog(() => finishRun("scripts", { flags: { dryRun: false }, failures: 1, crew: ok, pending: 0, crewState: "ready" })).out, /ready all the same/);
  const refused = steps(REFUSED).r;
  assert.doesNotMatch(captureLog(() => finishRun("scripts", { flags: { dryRun: false }, failures: 1, crew: refused, pending: 0, crewState: "ready" })).out, /ready all the same/);
});

test("finishRun(direct): a dry run with a problem exits 1 and counts the crew step (unchanged rule)", () => {
  const garden = steps(PLANNED, { dryRun: true, gardenFailed: true }).r;
  const { r, out } = captureLog(() => finishRun("direct", { flags: { dryRun: true }, failures: 0, crew: garden, pending: 0, crewState: "absent" }));
  assert.equal(r, 1);
  assert.match(out, /Dry run finished with 1 problem\(s\); nothing was written/);
});
