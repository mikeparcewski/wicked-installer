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

const { crewSteps, crewStepsFailed, finishRun, CLUSTER_PARTIAL_LINE, CLUSTER_NOT_DONE_LINE } = await import("../dist/index.js");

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

test("crewSteps leaves even a named cluster untouched when Garden fails", () => {
  for (const dryRun of [true, false]) {
    const { r, out, seen } = steps(INSTALLED, { gardenFailed: true, dryRun });
    assert.deepEqual(seen, []);
    assert.deepEqual(r, { gardenFailed: true, clusterFailed: false, clusterRequested: false });
    assert.match(out, /cluster setup skipped/);
  }
});

test("crewSteps keeps the cluster result: a refusal is clusterFailed, printed with what was and was not installed", () => {
  const { r, out, seen } = steps(REFUSED);
  assert.deepEqual(r, { gardenFailed: false, clusterFailed: true, clusterRequested: true });
  assert.equal(seen.length, 1);
  assert.match(out, /refused the default cluster: image_unavailable/);
  assert.ok(out.includes(CLUSTER_PARTIAL_LINE), out);
  assert.match(CLUSTER_PARTIAL_LINE, /NOT installed/);
  assert.doesNotMatch(CLUSTER_PARTIAL_LINE, /were installed|products above/, "the summary says what was installed, never this line");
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
  // Named, but nothing was attempted (a skip): not requested.
  assert.equal(steps(SKIPPED).r.clusterRequested, false);
  assert.equal(steps({ action: "skipped", message: "Kubernetes for crew: the installer chose the x context by its name" }).r.clusterRequested, false);
  // Named and attempted: requested, whether it failed or succeeded.
  assert.equal(steps(INSTALLED).r.clusterRequested, true);
  assert.equal(steps(TIMEOUT).r.clusterRequested, true);
});

// Forced contradictory inputs: whatever readiness claims, a failed cluster step never ends with "Done!".
test("finishRun: no false Done! for contradictory inputs, in every path", () => {
  const advisory = steps(REFUSED, { env: UNNAMED }).r;
  const ok = steps(INSTALLED).r;
  for (const mode of ["scripts", "legacy", "direct"]) {
    // clusterFailed (advisory) with crew "ready" and nothing pending: not done, no Studio start line.
    const a = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew: advisory, pending: 0, crewState: "ready" }));
    assert.equal(a.r, 0, mode);
    assert.doesNotMatch(a.out, /Done!|Start Wicked Studio|ready all the same|prerequisite checks passed/, mode);
    assert.ok(a.out.includes(CLUSTER_NOT_DONE_LINE.trim()), mode);
    // clusterFailed with crew "absent" and nothing pending: still not done.
    const b = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew: advisory, pending: 0, crewState: "absent" }));
    assert.doesNotMatch(b.out, /Done!/, mode);
    // No cluster failure, but pending > 0 with crew "ready": no Done!.
    const c = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew: ok, pending: 2, crewState: "ready" }));
    assert.equal(c.r, 0, mode);
    assert.doesNotMatch(c.out, /Done!/, mode);
    assert.match(c.out, /2 required capabilities are pending or unchecked/, mode);
    // No cluster failure, crew "pending" but a pending count of 0: no Done!.
    const d = captureLog(() => finishRun(mode, { flags: { dryRun: false }, failures: 0, crew: ok, pending: 0, crewState: "pending" }));
    assert.doesNotMatch(d.out, /Done!/, mode);
  }
  // A failed host plus an advisory cluster failure must never offer to start Studio.
  const e = captureLog(() => finishRun("scripts", { flags: { dryRun: false }, failures: 1, crew: advisory, pending: 0, crewState: "ready" }));
  assert.equal(e.r, 1);
  assert.doesNotMatch(e.out, /ready all the same|prerequisite checks passed|Start Wicked Studio|Done!/);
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
    assert.match(out, /Not done: crew's part of the local Kubernetes cluster was not installed/);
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
  const hostFailure = captureLog(() => finishRun("scripts", { flags: { dryRun: false }, failures: 1, crew: ok, pending: 0, crewState: "ready" }));
  assert.equal(hostFailure.r, 1);
  assert.match(hostFailure.out, /Crew's prerequisite checks passed\. Start Wicked Studio:/);
  assert.doesNotMatch(hostFailure.out, /ready all the same|Done!/);
  const refused = steps(REFUSED).r;
  const bothFailed = captureLog(() => finishRun("scripts", { flags: { dryRun: false }, failures: 1, crew: refused, pending: 0, crewState: "ready" }));
  assert.equal(bothFailed.r, 1);
  assert.doesNotMatch(bothFailed.out, /ready all the same|prerequisite checks passed|Start Wicked Studio|Done!/);
});

test("finishRun(direct): a dry run with a problem exits 1 and counts the crew step (unchanged rule)", () => {
  const garden = steps(PLANNED, { dryRun: true, gardenFailed: true }).r;
  const { r, out } = captureLog(() => finishRun("direct", { flags: { dryRun: true }, failures: 0, crew: garden, pending: 0, crewState: "absent" }));
  assert.equal(r, 1);
  assert.match(out, /Dry run finished with 1 problem\(s\); nothing was written/);
});
