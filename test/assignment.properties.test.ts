import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  bundleEntry,
  bundleOf,
  describeAssignment,
  describeSwitchOnClash,
  expandEntries,
  isBundleEntry,
  preferService,
  setSingleService,
  setWholeBundle,
  switchOnClash,
} from "../shared/assignment";
import { conflictsWith, findConflicts, hostKeys } from "../shared/hosts";
import type { CatalogService } from "../shared/rpc";
import { nth } from "./harness";

/*
 * Invariants A1-A7 of the assignment logic, checked over generated catalogs and entry lists. Pools
 * are small so that services often share a host and bundles often overlap. The seed is fixed so a
 * run is reproducible; set FC_SEED and FC_RUNS to explore further.
 *
 * Single entries are never left out, so two of them on one host clash in the session. The picker
 * does not let that happen: A1 and A4 start from lists without such a pair, and A4 switches a
 * service on only when the picker would. A4-stale applies a change the picker decided on the list
 * it shows to another list, as saved meanwhile elsewhere.
 */

const params = {
  seed: Number(process.env.FC_SEED ?? 20261203),
  numRuns: Number(process.env.FC_RUNS ?? 400),
};

const SERVICE_POOL = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"];
const BUNDLE_POOL = ["b0", "b1", "b2"];
// Spellings that hostKeys treats as one key ("a.example" = "A.example." = "a.example:443"), and one
// that only looks alike (another port).
const HOST_POOL = [
  "a.example",
  "A.example.",
  "a.example:443",
  "a.example:8443",
  "b.example",
  "b.example:443",
  "c.example",
  "d.example",
  "e.example:8080",
];

const serviceArb = (name: string) =>
  fc.record({
    name: fc.constant(name),
    type: fc.constantFrom("http" as const, "mcp" as const),
    description: fc.constant(null),
    hostPattern: fc.uniqueArray(fc.constantFrom(...HOST_POOL), { minLength: 1, maxLength: 3 }).map((h) => h.join(", ")),
    allowedMethods: fc.constant(null),
    allowedPathPrefixes: fc.constant(null),
    bundles: fc.uniqueArray(fc.constantFrom(...BUNDLE_POOL), { maxLength: 2 }),
  });

/** A catalog of 1-6 services from the pool; pool names it leaves out are names that do not exist. */
const catalogArb: fc.Arbitrary<CatalogService[]> = fc
  .shuffledSubarray(SERVICE_POOL.slice(0, 6), { minLength: 1 })
  .chain((names) => fc.tuple(...names.map(serviceArb)));

/** Single services and bundle entries, mixed with names the catalog does not hold. */
const entriesArb = (catalog: readonly CatalogService[]) => {
  const names = catalog.map((s) => s.name);
  const missing = ["gone", bundleEntry("gone"), ...SERVICE_POOL.filter((n) => !names.includes(n))];
  return fc.uniqueArray(
    fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom(...names) },
      { weight: 3, arbitrary: fc.constantFrom(...BUNDLE_POOL.map(bundleEntry)) },
      { weight: 1, arbitrary: fc.constantFrom(...missing) },
    ),
    { maxLength: 7 },
  );
};

const caseArb = catalogArb.chain((catalog) => fc.record({ catalog: fc.constant(catalog), entries: entriesArb(catalog) }));

const singles = (entries: readonly string[]) => entries.filter((e) => !isBundleEntry(e));
const wholeBundles = (entries: readonly string[]) => entries.filter(isBundleEntry).map(bundleOf);
const byName = (catalog: readonly CatalogService[], name: string) => catalog.find((s) => s.name === name);
const membersOf = (catalog: readonly CatalogService[], bundle: string) =>
  catalog.filter((s) => s.bundles.includes(bundle)).map((s) => s.name);
const servicesOf = (catalog: readonly CatalogService[], names: readonly string[]) =>
  names.map((n) => byName(catalog, n)).filter((s): s is CatalogService => s !== undefined);

/** Clashes between single entries: those the user chose one by one, which a session cannot hold. */
const singleClashes = (entries: readonly string[], catalog: readonly CatalogService[]) =>
  findConflicts(servicesOf(catalog, singles(entries)));

/** The entries without single entries that clash with an earlier one: a list the UI can produce. */
function valid(entries: readonly string[], catalog: readonly CatalogService[]): string[] {
  const kept: string[] = [];
  for (const entry of [...entries].sort()) {
    const service = isBundleEntry(entry) ? undefined : byName(catalog, entry);
    if (service && conflictsWith(service, servicesOf(catalog, singles(kept))).length > 0) continue;
    kept.push(entry);
  }
  return kept;
}

const validCaseArb = caseArb.map(({ catalog, entries }) => ({ catalog, entries: valid(entries, catalog) }));

const label = (entries: readonly string[], catalog: readonly CatalogService[]) =>
  JSON.stringify({ entries, catalog: catalog.map((s) => ({ n: s.name, h: s.hostPattern, b: s.bundles })) });

test("A1: the services of an assignment never share a host:port key", () => {
  fc.assert(
    fc.property(validCaseArb, ({ catalog, entries }) => {
      const { services } = expandEntries(entries, catalog);
      assert.deepEqual(findConflicts(servicesOf(catalog, services)), [], label(entries, catalog));
    }),
    params,
  );
  // With any entries, the only clashes left are between services chosen one by one.
  fc.assert(
    fc.property(caseArb, ({ catalog, entries }) => {
      const { services } = expandEntries(entries, catalog);
      const chosen = new Set(singles(entries));
      for (const c of findConflicts(servicesOf(catalog, services))) {
        assert.ok(chosen.has(c.a) && chosen.has(c.b), `${c.a}/${c.b} in ${label(entries, catalog)}`);
      }
    }),
    params,
  );
});

test("A2: services come from the catalog, entries that reach nothing are dropped", () => {
  fc.assert(
    fc.property(caseArb, ({ catalog, entries }) => {
      const { services, dropped } = expandEntries(entries, catalog);
      const names = new Set(catalog.map((s) => s.name));
      for (const s of services) assert.ok(names.has(s), s);
      assert.equal(new Set(services).size, services.length, "no service twice");
      // Every service is reached by a single entry or a whole bundle.
      for (const s of services) {
        const service = byName(catalog, s)!;
        assert.ok(entries.includes(s) || service.bundles.some((b) => entries.includes(bundleEntry(b))), s);
      }
      // Dropped are exactly the entries with nothing behind them in the catalog.
      const expected = entries.filter((e) =>
        isBundleEntry(e) ? membersOf(catalog, bundleOf(e)).length === 0 : !names.has(e),
      );
      assert.deepEqual([...dropped].sort(), [...expected].sort(), label(entries, catalog));
    }),
    params,
  );
});

test("A2: the order of the entries does not matter", () => {
  fc.assert(
    fc.property(
      caseArb.chain(({ catalog, entries }) =>
        fc.record({ catalog: fc.constant(catalog), entries: fc.constant(entries), shuffled: fc.shuffledSubarray(entries, { minLength: entries.length }) }),
      ),
      ({ catalog, entries, shuffled }) => {
        const a = expandEntries(entries, catalog);
        const b = expandEntries(shuffled, catalog);
        assert.deepEqual(b.services, a.services);
        assert.deepEqual([...b.dropped].sort(), [...a.dropped].sort());
        assert.deepEqual(b.leftOut, a.leftOut);
      },
    ),
    params,
  );
});

test("A3: single entries win; a clashing bundle member is left out, not used", () => {
  fc.assert(
    fc.property(caseArb, ({ catalog, entries }) => {
      const { services, leftOut } = expandEntries(entries, catalog);
      const reached = new Set(services);
      const at = label(entries, catalog);
      for (const s of singles(entries)) if (byName(catalog, s)) assert.ok(reached.has(s), `single ${s} kept: ${at}`);
      for (const l of leftOut) {
        assert.ok(!reached.has(l.service), `${l.service} is left out and used: ${at}`);
        assert.ok(entries.includes(bundleEntry(l.bundle)), `left out from a bundle that is not whole: ${at}`);
        assert.ok(byName(catalog, l.service)!.bundles.includes(l.bundle), at);
        assert.ok(reached.has(l.with), `${l.service} is left out for ${l.with}, which is not used: ${at}`);
        const shared = hostKeys(byName(catalog, l.with)!.hostPattern);
        assert.ok(l.keys.length > 0, at);
        for (const k of l.keys) {
          assert.ok(hostKeys(byName(catalog, l.service)!.hostPattern).includes(k) && shared.includes(k), at);
        }
      }
      // A service used only through a bundle clashes with no other used service.
      for (const s of services) {
        if (entries.includes(s)) continue;
        const clash = conflictsWith(byName(catalog, s)!, servicesOf(catalog, services));
        assert.deepEqual(clash, [], `bundle member ${s} used despite a clash: ${at}`);
      }
      // Every member of a whole bundle is either used or left out from that bundle.
      for (const bundle of wholeBundles(entries)) {
        for (const m of membersOf(catalog, bundle)) {
          const out = leftOut.some((l) => l.service === m && l.bundle === bundle);
          assert.ok(reached.has(m) !== out, `${m} of ${bundle}: used=${reached.has(m)} leftOut=${out}: ${at}`);
        }
      }
    }),
    params,
  );
});

type Step =
  | { kind: "whole"; bundle: string; on: boolean }
  | { kind: "single"; name: string }
  | { kind: "prefer"; name: string };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("whole" as const), bundle: fc.constantFrom(...BUNDLE_POOL), on: fc.boolean() }),
  fc.record({ kind: fc.constant("single" as const), name: fc.constantFrom(...SERVICE_POOL) }),
  fc.record({ kind: fc.constant("prefer" as const), name: fc.constantFrom(...SERVICE_POOL) }),
);

/**
 * One change as the bundle picker offers it: a service switch flips whether the service is used
 * and cannot be switched on while it clashes with a used one; "Use … instead" only exists for a
 * left-out service. Null when the picker does not offer the step.
 */
function apply(entries: readonly string[], step: Step, catalog: readonly CatalogService[]): string[] | null {
  const { services, leftOut } = expandEntries(entries, catalog);
  if (step.kind === "whole") {
    if (membersOf(catalog, step.bundle).length === 0) return null;
    return setWholeBundle(entries, step.bundle, step.on, catalog);
  }
  const service = byName(catalog, step.name);
  if (!service) return null;
  if (step.kind === "prefer") {
    return leftOut.some((l) => l.service === step.name) ? preferService(entries, step.name, catalog) : null;
  }
  if (services.includes(step.name)) return setSingleService(entries, step.name, false, catalog);
  if (conflictsWith(service, servicesOf(catalog, services)).length > 0) return null;
  return setSingleService(entries, step.name, true, catalog);
}

test("A4: no change the picker offers ends in two single entries on one host", () => {
  // From any list the picker can produce, one step.
  fc.assert(
    fc.property(validCaseArb, stepArb, ({ catalog, entries }, step) => {
      const after = apply(entries, step, catalog);
      if (after === null) return;
      assert.deepEqual(singleClashes(after, catalog), [], `${JSON.stringify(step)} on ${label(entries, catalog)}`);
    }),
    params,
  );
  // From an empty list, many steps; the services stay usable in one session throughout.
  fc.assert(
    fc.property(catalogArb, fc.array(stepArb, { maxLength: 25 }), (catalog, steps) => {
      let entries: string[] = [];
      for (const step of steps) {
        entries = apply(entries, step, catalog) ?? entries;
        assert.deepEqual(singleClashes(entries, catalog), [], `${JSON.stringify(step)} -> ${label(entries, catalog)}`);
        assert.deepEqual(findConflicts(servicesOf(catalog, expandEntries(entries, catalog).services)), []);
      }
    }),
    { ...params, numRuns: Math.ceil(params.numRuns / 2) },
  );
});

test("A4: the switches without a pick from the picker", () => {
  // Switching a whole bundle on or off, or any service on or off, adds no single entry that clashes.
  fc.assert(
    fc.property(validCaseArb, fc.constantFrom(...BUNDLE_POOL), fc.boolean(), ({ catalog, entries }, bundle, on) => {
      assert.deepEqual(singleClashes(setWholeBundle(entries, bundle, on, catalog), catalog), []);
    }),
    params,
  );
  fc.assert(
    fc.property(validCaseArb, fc.constantFrom(...SERVICE_POOL), ({ catalog, entries }, name) => {
      assert.deepEqual(singleClashes(setSingleService(entries, name, false, catalog), catalog), []);
      // Switched on whatever it clashes with: the list stays as it is then.
      assert.deepEqual(singleClashes(setSingleService(entries, name, true, catalog), catalog), []);
      if (byName(catalog, name)) assert.deepEqual(singleClashes(preferService(entries, name, catalog), catalog), []);
    }),
    params,
  );
});

/**
 * A step as the picker decides it on the list it shows (`view`) and applies it to the list as saved
 * by then (`latest`), which another window may have changed: whether a switch goes on or off, and
 * whether it is offered at all, comes from `view`; the change runs on `latest`, as in
 * `client/bundle-picker.tsx`. Null when the picker does not offer the step on `view`.
 */
function applyStale(
  view: readonly string[],
  latest: readonly string[],
  step: Step,
  catalog: readonly CatalogService[],
): string[] | null {
  const { services, leftOut } = expandEntries(view, catalog);
  if (step.kind === "whole") {
    if (membersOf(catalog, step.bundle).length === 0) return null;
    return setWholeBundle(latest, step.bundle, step.on, catalog);
  }
  const service = byName(catalog, step.name);
  if (!service) return null;
  if (step.kind === "prefer") {
    if (!leftOut.some((l) => l.service === step.name)) return null;
    // Taken only while it is still left out in the saved list.
    return expandEntries(latest, catalog).leftOut.some((l) => l.service === step.name)
      ? preferService(latest, step.name, catalog)
      : [...latest];
  }
  const on = !services.includes(step.name);
  if (on && conflictsWith(service, servicesOf(catalog, services)).length > 0) return null;
  return setSingleService(latest, step.name, on, catalog);
}

/** A list the picker shows, and the list as saved by then: another one, or the same plus an entry. */
const staleCaseArb = catalogArb.chain((catalog) =>
  fc.record({
    catalog: fc.constant(catalog),
    view: entriesArb(catalog).map((e) => valid(e, catalog)),
    other: entriesArb(catalog),
    same: fc.boolean(),
  }).map(({ catalog, view, other, same }) => ({
    catalog,
    view,
    latest: valid(same ? [...new Set([...view, ...other.slice(0, 1)])] : other, catalog),
  })),
);

test("A4-stale: a change decided on the list shown and applied to the list saved by then adds no clash", () => {
  fc.assert(
    fc.property(staleCaseArb, stepArb, ({ catalog, view, latest }, step) => {
      const after = applyStale(view, latest, step, catalog);
      if (after === null) return;
      assert.deepEqual(
        singleClashes(after, catalog),
        [],
        `${JSON.stringify(step)} decided on ${JSON.stringify(view)}, applied to ${label(latest, catalog)}`,
      );
    }),
    params,
  );
});

/** A list and a service to switch off: mostly one the list uses. */
const switchOffArb = caseArb.chain(({ catalog, entries }) => {
  const { services } = expandEntries(entries, catalog);
  return fc.record({
    catalog: fc.constant(catalog),
    entries: fc.constant(entries),
    name: services.length > 0 ? fc.constantFrom(...services) : fc.constantFrom(...SERVICE_POOL),
  });
});

test("A5: switching a service off removes it and keeps the rest of its bundles", () => {
  fc.assert(
    fc.property(
      switchOffArb,
      ({ catalog, entries, name }) => {
        const before = expandEntries(entries, catalog);
        const after = expandEntries(setSingleService(entries, name, false, catalog), catalog);
        const at = `${name} off in ${label(entries, catalog)}`;
        assert.ok(!after.services.includes(name), at);
        const split = wholeBundles(entries).filter((b) => membersOf(catalog, b).includes(name));
        for (const bundle of split) {
          for (const m of membersOf(catalog, bundle)) {
            if (m !== name && before.services.includes(m)) assert.ok(after.services.includes(m), `${m} kept: ${at}`);
          }
        }
        for (const s of singles(entries)) {
          if (s !== name && byName(catalog, s)) assert.ok(after.services.includes(s), `${s} kept: ${at}`);
        }
      },
    ),
    params,
  );
});

test("A5b: switching a service off brings in the members of its bundles that clash with nothing", () => {
  fc.assert(
    fc.property(switchOffArb, ({ catalog, entries, name }) => {
      const after = expandEntries(setSingleService(entries, name, false, catalog), catalog);
      const used = servicesOf(catalog, after.services);
      const at = `${name} off in ${label(entries, catalog)}`;
      for (const bundle of wholeBundles(entries).filter((b) => membersOf(catalog, b).includes(name))) {
        for (const m of membersOf(catalog, bundle)) {
          if (m === name || conflictsWith(byName(catalog, m)!, used).length > 0) continue;
          assert.ok(after.services.includes(m), `${m} of ${bundle} clashes with nothing and is not used: ${at}`);
        }
      }
    }),
    params,
  );
});

const svc = (name: string, bundles: string[], hostPattern: string): CatalogService => ({
  name,
  type: "http",
  description: null,
  hostPattern,
  allowedMethods: null,
  allowedPathPrefixes: null,
  bundles,
});

test("a member left out only for the service switched off comes in", () => {
  const catalog = [svc("api-read", ["b"], "api.example"), svc("api-write", ["b"], "api.example"), svc("docs", ["b"], "docs.example")];
  assert.deepEqual(expandEntries(["bundle:b"], catalog).leftOut.map((l) => l.service), ["api-write"]);
  const after = setSingleService(["bundle:b"], "api-read", false, catalog);
  assert.deepEqual(after, ["api-write", "docs"]);
  assert.deepEqual(expandEntries(after, catalog), { services: ["api-write", "docs"], dropped: [], leftOut: [] });
});

test("switching off keeps the members used before over what another bundle could now bring", () => {
  // x leaves p out; m shares a host with p. Without x, m stays and p stays left out.
  const catalog = [svc("x", ["a0", "b"], "h1.example"), svc("p", ["a1"], "h1.example, h2.example"), svc("m", ["b"], "h2.example")];
  const entries = ["bundle:a0", "bundle:a1", "bundle:b"];
  assert.deepEqual(expandEntries(entries, catalog).services, ["m", "x"]);
  const after = setSingleService(entries, "x", false, catalog);
  assert.deepEqual(after, ["bundle:a1", "m"]);
  const r = expandEntries(after, catalog);
  assert.deepEqual(r.services, ["m"]);
  assert.deepEqual(r.leftOut.map((l) => `${l.service}/${l.with}`), ["p/m"]);
});

test("A6: taking a left-out service makes it used", () => {
  fc.assert(
    fc.property(
      caseArb.chain(({ catalog, entries }) => {
        const out = expandEntries(entries, catalog).leftOut.map((l) => l.service);
        return fc.record({
          catalog: fc.constant(catalog),
          entries: fc.constant(entries),
          name: out.length > 0 ? fc.constantFrom(...out) : fc.constant(null),
        });
      }),
      ({ catalog, entries, name }) => {
        if (name === null) return;
        const after = expandEntries(preferService(entries, name, catalog), catalog);
        assert.ok(after.services.includes(name), `${name} in ${label(entries, catalog)}`);
        assert.ok(!after.leftOut.some((l) => l.service === name));
      },
    ),
    params,
  );
});

test("A7: the summary mentions left-out services exactly when there are some", () => {
  fc.assert(
    fc.property(caseArb, ({ catalog, entries }) => {
      const { leftOut } = expandEntries(entries, catalog);
      const summary = describeAssignment(entries, catalog);
      const out = new Set(leftOut.map((l) => l.service)).size;
      assert.equal(/left out/.test(summary), leftOut.length > 0, `${summary}: ${label(entries, catalog)}`);
      if (out > 0) assert.match(summary, new RegExp(`(^| · )${out} services? left out$`));
    }),
    params,
  );
});

test("final review: switching on a service that clashes with one saved meanwhile leaves the list as it is", () => {
  // The picker showed an empty list, so svc-api2's switch was on offer; meanwhile another window
  // saved svc-api, on the same host. Before the fix both ended up as single entries, and every
  // launch of the project failed with "Conflicting services".
  const catalog = [svc("svc-api", ["core"], "api.example"), svc("svc-api2", ["extra"], "api.example")];
  assert.equal(conflictsWith(nth(catalog, 1), servicesOf(catalog, expandEntries([], catalog).services)).length, 0);
  const latest = ["svc-api"];
  assert.deepEqual(setSingleService(latest, "svc-api2", true, catalog), ["svc-api"]);
  const clash = switchOnClash(latest, "svc-api2", catalog);
  assert.deepEqual(clash, { service: "svc-api2", with: ["svc-api"], keys: ["api.example:443"], leftOut: false });
  assert.match(describeSwitchOnClash(clash!), /svc-api2 was not switched on: it shares api.example:443 with svc-api.*Switch svc-api off first/);
  // A member a whole bundle leaves out can be taken with "Use … instead".
  const whole = ["bundle:extra", "svc-api"];
  assert.equal(switchOnClash(whole, "svc-api2", catalog)?.leftOut, true);
  assert.match(describeSwitchOnClash(switchOnClash(whole, "svc-api2", catalog)!), /Use “Use svc-api2 instead”/);
  // Without a clash it is switched on as before.
  assert.deepEqual(setSingleService([], "svc-api2", true, catalog), ["svc-api2"]);
});
