// BC-74 (F-W1-102): resolving the quick-start bundle — and a bare `install wicked-crew` — must pull
// wicked-garden, so the default install never boots a daemon that refuses every launch under the
// `require` base-skill policy. The dependency is `crew.requires: ["wicked-garden"]`; this exercises
// the resolver that walks it (dist/, like product-detection.test.mjs — CI builds before test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const registry = JSON.parse(readFileSync(join(root, "registry.json"), "utf8"));
const { resolve, installOrder, runInstallPlan } = await import(join(root, "dist", "resolver.js"));

const idsOf = (r) => new Set([...r.selected, ...r.added].map((p) => p.id));

test("the quick-start bundle resolves to BOTH wicked-crew and wicked-garden", () => {
  const qs = registry.bundles.find((b) => b.id === "quick-start");
  const r = resolve(qs.products);
  const ids = idsOf(r);
  assert.equal(r.blocked.length, 0, `nothing blocked: ${r.blocked.join(",")}`);
  assert.ok(ids.has("wicked-crew"), "crew is in the quick-start plan");
  assert.ok(ids.has("wicked-garden"), "garden is pulled in (via crew.requires) — the default install grounds the daemon");
});

test("a bare `install wicked-crew` also pulls wicked-garden (the dependency is on crew, not the bundle)", () => {
  const ids = idsOf(resolve(["wicked-crew"]));
  assert.ok(ids.has("wicked-crew") && ids.has("wicked-garden"), "the most common path grounds too");
});

test("first-run B2: quick-start and a bare `install wicked-crew` both pull wicked-estate (adding a repository needs it)", () => {
  const qs = registry.bundles.find((b) => b.id === "quick-start");
  for (const ids of [idsOf(resolve(qs.products)), idsOf(resolve(["wicked-crew"]))]) {
    assert.ok(ids.has("wicked-estate"), "estate is installed with crew");
  }
  // Order: requirements before crew, so crew's readiness sees estate.
  const r = resolve(["wicked-crew"]);
  const order = [...r.added, ...r.selected].map((p) => p.id);
  assert.ok(order.indexOf("wicked-estate") < order.indexOf("wicked-crew"), order.join(","));
});

test("the custom picker's Studio and Crew both stay explicit, whichever is visited first", async () => {
  const { listProducts } = await import("../dist/registry.js");
  const picks = listProducts().map(p => p.id).filter(id => id === "wicked-studio" || id === "wicked-crew");
  assert.equal(picks.length, 2);
  for (const ids of [picks, [...picks].reverse()]) {
    const r = resolve(ids);
    assert.deepEqual(r.selected.map(p => p.id), picks);
    assert.deepEqual(r.added.map(p => p.id).sort(), ["wicked-estate", "wicked-garden", "wicked-vault"]);
    assert.deepEqual([...r.blocked, ...r.refused], []);
  }
});

test("a nested request is explicit once, implicit Crew is retained and refusals still surface", () => {
  const r = resolve(["wicked-studio", "wicked-garden", "wicked-garden", "wicked-testing", "unknown"]);
  assert.deepEqual(r.selected.map(p => p.id).sort(), ["wicked-garden", "wicked-studio"]);
  assert.deepEqual(r.added.map(p => p.id).sort(), ["wicked-crew", "wicked-estate", "wicked-vault"]);
  assert.deepEqual(r.blocked, ["unknown"]);
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0], /wicked-testing is retired/);
});

test("explicit and implicit requirements run before their consumers, without changing the display lists", () => {
  for (const ids of [["wicked-studio", "wicked-crew"], ["wicked-crew", "wicked-studio"],
    ["wicked-vault", "wicked-crew"], ["wicked-studio", "wicked-garden"], ["wicked-core", "wicked-estate"]]) {
    const { added, selected } = resolve(ids);
    const products = [...added, ...selected];
    const plan = installOrder(products);
    assert.deepEqual(products, [...added, ...selected]);
    const seen = new Set();
    for (const product of plan) {
      assert.ok(!seen.has(product.id));
      for (const id of product.requires) assert.ok(seen.has(id), id + " before " + product.id);
      seen.add(product.id);
    }
    assert.deepEqual(seen, new Set(products.map(p => p.id)));
  }
});

test("a failed install holds its direct and transitive dependents but other products continue", async () => {
  const { added, selected } = resolve(["wicked-studio", "wicked-core", "wicked-interactive", "wicked-vault"]);
  const attempted = [];
  const plan = await runInstallPlan([...added, ...selected], async ({ id }) => {
    attempted.push(id);
    return { productId: id, success: id !== "wicked-vault", skipped: false, message: id };
  });
  assert.deepEqual(attempted, ["wicked-estate", "wicked-vault", "wicked-interactive"]);
  assert.deepEqual(plan.successful, ["wicked-estate", "wicked-interactive"]);
  assert.equal(plan.results.filter(r => !r.success).length, 1);
  assert.equal(plan.held.length, 4);
  for (const name of ["Garden", "Crew", "Studio", "Core"]) {
    assert.ok(plan.held.some(line => line.includes("Wicked " + name + " was not installed because wicked-vault failed")));
  }
});

test("manual and planned successes keep the dependent in the plan", async () => {
  const { added, selected } = resolve(["wicked-garden"]);
  for (const flags of [{ skipped: true }, { skipped: false, planned: true }]) {
    const plan = await runInstallPlan([...added, ...selected], async ({ id }) => ({
      productId: id, success: true, message: id, ...flags,
    }));
    assert.deepEqual(plan.successful, ["wicked-vault", "wicked-garden"]);
    assert.deepEqual(plan.held, []);
  }
});
