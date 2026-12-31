import { getProduct, loadRegistry } from "./registry.js";
import type { InstallResult, Product } from "./types.js";
import { retiredRefusal } from "./types.js";

export interface ResolveResult {
  selected: Product[];
  added: Product[];   // deps added automatically
  blocked: string[];  // IDs that couldn't be resolved
  /** Retired products asked for (or required): never installed; each message names the successors. */
  refused: string[];
}

export function resolve(requestedIds: string[]): ResolveResult {
  const registry = loadRegistry();
  const selected: Product[] = [];
  const added: Product[] = [];
  const blocked: string[] = [];
  const refused: string[] = [];
  const seen = new Set<string>();
  // A dependency may be explicitly requested later. Only its first visit will run.
  const requestedSet = new Set(requestedIds);

  function add(id: string, isRequested: boolean, requiredBy?: string): void {
    if (seen.has(id)) return;
    seen.add(id);

    const product = getProduct(id);
    if (!product) {
      blocked.push(id);
      return;
    }
    // The same predicate every install script applies (src/types.ts).
    const refusal = retiredRefusal(product, requiredBy);
    if (refusal) {
      refused.push(refusal);
      return;
    }

    // Resolve required deps first
    for (const reqId of product.requires) {
      if (!seen.has(reqId)) {
        const dep = getProduct(reqId);
        if (dep) {
          add(reqId, requestedSet.has(reqId), id);
          if (!isRequested && !added.find(p => p.id === reqId) && !retiredRefusal(dep)) {
            added.push(dep);
          }
        } else {
          blocked.push(reqId);
        }
      }
    }

    if (isRequested) {
      selected.push(product);
    } else if (!added.find(p => p.id === id)) {
      added.push(product);
    }
  }

  for (const id of requestedIds) {
    add(id, true);
  }

  // Remove from `added` anything the user explicitly requested
  const cleanAdded = added.filter(p => !requestedSet.has(p.id));

  return {
    selected: registry.products.filter(p => selected.find(s => s.id === p.id)),
    added: registry.products.filter(p => cleanAdded.find(a => a.id === p.id)),
    blocked,
    refused,
  };
}

/** Keep the selection and notices in registry order. Install the first ready product each time. */
export function installOrder(products: Product[]): Product[] {
  const pending = [...products];
  const ordered: Product[] = [];
  const ready = new Set<string>();
  while (pending.length) {
    const next = pending.findIndex(p => p.requires.every(id => ready.has(id)));
    if (next < 0) {
      throw new Error(`Missing or circular requirements for ${pending.map(p => p.id).join(", ")}.`);
    }
    const [product] = pending.splice(next, 1);
    ordered.push(product);
    ready.add(product.id);
  }
  return ordered;
}

/** Only failed installs block their dependents. Preserve the original cause across multiple hops. */
export async function runInstallPlan(products: Product[], install: (p: Product) => Promise<InstallResult>) {
  const results: InstallResult[] = [];
  const held: string[] = [];
  const failed = new Map<string, string>();
  for (const product of installOrder(products)) {
    const cause = product.requires.map(id => failed.get(id)).find(Boolean);
    if (cause) {
      failed.set(product.id, cause);
      held.push(`${product.displayName} was not installed because ${cause} failed. Fix ${cause} and retry.`);
      continue;
    }
    const result = await install(product);
    results.push(result);
    if (!result.success && !result.skipped) failed.set(product.id, product.id);
  }
  return { results, held, successful: results.filter(r => r.success).map(r => r.productId) };
}
