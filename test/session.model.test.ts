import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { MockInfisical } from "./mock-infisical";
import {
  ALL_INVARIANTS,
  BUNDLES,
  CREATED_WS,
  ENTRY_POOL,
  ManualPacer,
  PROJECTS,
  SERVICE_HOSTS,
  WORKSPACES,
  World,
  describeEvent,
  lastOp,
  runScheduled,
  settleManual,
  waitUntil,
  type Invariant,
  type MockName,
  type ModelConfig,
  type ModelEvent,
  type Violation,
} from "./session-model";

/*
 * The session invariants (listed in test/session-model.ts) over random sequences of events, run
 * against the real plugin and two mock Infisicals. Which event starts when, and when each request
 * reaches Infisical and each answer reaches the plugin, comes from fast-check's scheduler, so a
 * run follows from its seed. A failure prints the seed, the path, the events and what happened.
 * Set FC_SEED and FC_RUNS to explore further. Runs repeat exactly when this file runs alone
 * (node --import tsx --test test/session.model.test.ts); next to other busy processes, file access
 * can end at another point and change the interleaving.
 *
 * All invariants are checked in full, including the parts PR 2 found the code did not keep yet
 * (S1-strict, S2-latest, S3-asked); the examples at the end are the smallest cases it found.
 */

const params = {
  seed: Number(process.env.FC_SEED ?? 20261203),
  numRuns: Number(process.env.FC_RUNS ?? 400),
};

const mocks = {} as Record<MockName, MockInfisical>;
before(async () => {
  mocks.A = await new MockInfisical().start();
  mocks.B = await new MockInfisical().start();
});
after(async () => {
  await mocks.A.stop();
  await mocks.B.stop();
});

/** Assignment entries; whole bundles are likelier, so catalog changes matter more often. */
const entriesArb = (minLength: number) =>
  fc.uniqueArray(
    fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom("bundle:core", "bundle:extra") },
      { weight: 2, arbitrary: fc.constantFrom(...ENTRY_POOL.filter((e) => !e.startsWith("bundle:") || e === "bundle:gone")) },
    ),
    { minLength, maxLength: 3 },
  );
/** Most launches go to the two workspaces of prj-a, so they often meet. */
const workspaceArb = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom("wsA1", "wsA2") },
  { weight: 2, arbitrary: fc.constantFrom("wsB1", "wsC1") },
  { weight: 1, arbitrary: fc.constantFrom("wsU0", ...CREATED_WS) },
);

const configArb: fc.Arbitrary<ModelConfig> = fc.record({
  onFailure: fc.constantFrom("start-without" as const, "block" as const),
  conn: fc.constantFrom("A" as const, "B" as const),
  assignA: entriesArb(1),
  assignB: entriesArb(1),
  defaults: entriesArb(1),
});

const eventArb: fc.Arbitrary<ModelEvent> = fc.oneof(
  {
    weight: 14,
    arbitrary: fc.record({
      t: fc.constant("launch" as const),
      kind: fc.constantFrom("agent" as const, "terminal" as const, "command" as const),
      ws: workspaceArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("revoke" as const), project: fc.constantFrom(...PROJECTS) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("assign" as const),
      project: fc.constantFrom("prj-a", "prj-b", "default"),
      entries: fc.oneof({ weight: 4, arbitrary: entriesArb(1) }, { weight: 1, arbitrary: fc.constant<string[]>([]) }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("proxy" as const),
      pick: fc.integer({ min: 0, max: 1 }),
      caFile: fc.integer({ min: 0, max: 1 }),
      git: fc.boolean(),
      general: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("connection" as const),
      to: fc.constantFrom("A" as const, "B" as const, "A-other" as const),
      pick: fc.integer({ min: 0, max: 1 }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ t: "credSave" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "credDelete" as const }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("catalog" as const),
      service: fc.constantFrom(...Object.keys(SERVICE_HOSTS)),
      bundle: fc.constantFrom(...BUNDLES),
      refresh: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("untrusted" as const), ws: fc.constantFrom(...CREATED_WS) }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("trust" as const), ws: fc.constantFrom("wsU0", ...CREATED_WS) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("glitch" as const),
      mock: fc.constantFrom("A" as const, "B" as const),
      n: fc.integer({ min: 1, max: 3 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("status" as const), project: fc.constantFrom(...PROJECTS) }) },
  { weight: 1, arbitrary: fc.constant({ t: "stop" as const }) },
);

const eventsArb = fc.array(eventArb, { minLength: 1, maxLength: 24, size: "max" });

async function property(which: Set<Invariant>, options: Partial<fc.Parameters<unknown>> = {}) {
  await fc.assert(
    fc.asyncProperty(configArb, eventsArb, fc.scheduler(), async (config, events, s) => {
      const { violations, world } = await runScheduled(mocks, config, events, s, which);
      if (violations.length > 0) {
        throw new Error(
          [
            "Violations:",
            ...violations.map((v) => `  ${v.inv}: ${v.message}`),
            "Events:",
            ...events.map((e, i) => `  ${i + 1}. ${describeEvent(e)}`),
            "What happened:",
            world.story(),
          ].join("\n"),
        );
      }
    }),
    { ...params, ...options },
  );
}

test("session model: S1, S2, S3, S4 and S6 hold in full over random event sequences", async () => {
  await property(new Set(ALL_INVARIANTS));
});

// ---- The smallest cases found, as fixed examples ----

const EXAMPLE_CONFIG: ModelConfig = {
  onFailure: "start-without",
  conn: "A",
  assignA: ["bundle:core"],
  assignB: ["svc-git"],
  defaults: ["svc-git"],
};

/**
 * Starts the plugin, runs `steps`, lets everything settle, launches once more in prj-a and
 * returns what the checks found for `which`. Gates open at once unless a step holds them.
 */
async function example(
  which: Invariant[],
  steps: (w: World, pacer: ManualPacer) => Promise<void>,
): Promise<Violation[]> {
  const pacer = new ManualPacer();
  const w = new World(mocks, pacer, EXAMPLE_CONFIG);
  try {
    w.start();
    await settleManual(w);
    await steps(w, pacer);
    await settleManual(w);
    const from = w.launches.length;
    if (!w.stopped) {
      w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 99);
      await settleManual(w);
    }
    const set = new Set(which);
    const found = [...w.check(set), ...(set.has("S2-latest") ? w.checkLatest(w.launches.slice(from)) : [])];
    if (!w.stopped) {
      w.run({ t: "stop" }, 100);
      await settleManual(w);
    }
    return found;
  } finally {
    w.dispose();
  }
}

const CREATE_ANSWER = /^<- .* create session/;
const REVOKE_REQUEST = /^-> .* revoke/;
const CATALOG_ANSWER = /^<- .* list services/;

/** A launch whose session Infisical has created but whose answer the plugin has not yet had. */
async function launchUnderWay(w: World, pacer: ManualPacer): Promise<void> {
  pacer.hold(CREATE_ANSWER);
  w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 0);
  await waitUntil(w, () => pacer.waiting(CREATE_ANSWER) > 0);
}

/**
 * An operation started while `held` is held waits for it: it has not completed once everything
 * else has gone quiet. Then `held` goes through and the operation completes. The wait is short,
 * well within the time a stop has (Paseo ends a plugin 2 s after asking it to stop).
 */
async function waitsFor(w: World, pacer: ManualPacer, held: RegExp, done: () => boolean): Promise<void> {
  await w.quiet();
  await new Promise((r) => setTimeout(r, 100));
  await w.quiet();
  assert.equal(done(), false, "the operation completed while what it must wait for was held");
  pacer.release(held);
  await waitUntil(w, done);
}

/*
 * The examples below are the cases PR 2 found. There, each operation completed while Infisical's
 * answer to a request under way was held, and the late session was revoked only afterwards. Now
 * an operation waits for what is under way, so it cannot complete while that answer is held: each
 * example checks that it waits, lets the answer through, and then checks the invariant.
 */

test("example: a panel revoke waits for a session of the project that is being created", async () => {
  // Launch in wsA1, hold Infisical's answer to the session request, panel revoke of prj-a.
  const found = await example(["S1-strict"], async (w, pacer) => {
    await launchUnderWay(w, pacer);
    w.run({ t: "revoke", project: "prj-a" }, 1);
    const op = lastOp(w);
    await waitsFor(w, pacer, CREATE_ANSWER, () => op.end !== null);
  });
  assert.deepEqual(found, []);
});

test("example: a stop waits for a session that is being created", async () => {
  const found = await example(["S1-strict"], async (w, pacer) => {
    await launchUnderWay(w, pacer);
    w.run({ t: "stop" }, 1);
    const op = lastOp(w);
    await waitsFor(w, pacer, CREATE_ANSWER, () => op.end !== null);
  });
  assert.deepEqual(found, []);
});

test("example: a connection change waits for a session that is being created", async () => {
  // The change to Infisical B completes when the plugin first uses the new client.
  const found = await example(["S1-strict"], async (w, pacer) => {
    await launchUnderWay(w, pacer);
    w.run({ t: "connection", to: "B", pick: 0 }, 1);
    await waitsFor(w, pacer, CREATE_ANSWER, () => w.ops.some((o) => o.kind === "connection" && o.end !== null));
  });
  assert.deepEqual(found, []);
});

test("example: a credential change waits for a session that is being created", async () => {
  const found = await example(["S1-strict"], async (w, pacer) => {
    await launchUnderWay(w, pacer);
    w.run({ t: "credSave" }, 1);
    const op = lastOp(w);
    await waitsFor(w, pacer, CREATE_ANSWER, () => op.end !== null);
  });
  assert.deepEqual(found, []);
});

/** A session in use, then a connection change whose revocation hangs, then a credential save. */
async function credentialsDuringConnectionChange(w: World, pacer: ManualPacer): Promise<void> {
  w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 0);
  await settleManual(w);
  pacer.hold(REVOKE_REQUEST);
  w.run({ t: "connection", to: "B", pick: 0 }, 1);
  await waitUntil(w, () => pacer.waiting(REVOKE_REQUEST) > 0);
  w.run({ t: "credSave" }, 2);
  const op = lastOp(w);
  await waitsFor(w, pacer, REVOKE_REQUEST, () => op.end !== null);
}

test("example: a credential change during a connection change runs after it", async () => {
  // Launch in wsA1, hold revocations, change the connection to Infisical B, save credentials.
  // PR 2 found that the save revoked nothing and answered unrevoked: 0 while the old session was
  // still active.
  const found = await example(["S1-strict"], credentialsDuringConnectionChange);
  assert.deepEqual(found, []);
});

test("example: a credential change during a connection change keeps the settings as saved", async () => {
  // Same sequence. PR 2 found that the credential change applied the settings applied last
  // (Infisical A), so the plugin ended up on A while the settings said B.
  const found = await example(["S2-latest"], credentialsDuringConnectionChange);
  assert.deepEqual(found, []);
});

test("example: a stop during a credential change", async () => {
  // Found at FC_RUNS=2000 during PR 3: catalog refresh, launch in wsA1 with the answer to the
  // session request held, save credentials, a new assignment and another launch, stop. The save must still revoke the session of the old credentials, and
  // no launch may decide on a session once the stop began.
  const found = await example(["S1-strict", "S1-handout", "S2", "S2-latest", "S3"], async (w, pacer) => {
    // A refresh first, so S3 compares later launches with the assignment as saved.
    w.run({ t: "catalog", service: "svc-mail", bundle: "extra", refresh: true }, 0);
    await settleManual(w);
    await launchUnderWay(w, pacer);
    // Each one in turn reaches the host lock before the next begins.
    w.run({ t: "credSave" }, 1);
    const save = lastOp(w);
    await w.quiet();
    w.run({ t: "assign", project: "prj-a", entries: ["svc-api2"] }, 2);
    w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 3);
    await w.quiet();
    w.run({ t: "stop" }, 4);
    await waitsFor(w, pacer, CREATE_ANSWER, () => save.end !== null);
  });
  assert.deepEqual(found, []);
});

test("example: an assignment saved while a connection change revokes reaches the launches waiting for it", async () => {
  // Found at FC_RUNS=2000 during PR 3: catalog refresh, launch in wsA1, hold revocations, change
  // the connection to Infisical B, save a new assignment of prj-a, launch in wsA1, let the
  // revocations through. The launch waits for the change and must get the new assignment.
  const found = await example(["S2", "S2-latest", "S3"], async (w, pacer) => {
    w.run({ t: "catalog", service: "svc-mail", bundle: "extra", refresh: true }, 0);
    await settleManual(w);
    w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 1);
    await settleManual(w);
    pacer.hold(REVOKE_REQUEST);
    w.run({ t: "connection", to: "B", pick: 0 }, 2);
    await waitUntil(w, () => pacer.waiting(REVOKE_REQUEST) > 0);
    w.run({ t: "assign", project: "prj-a", entries: ["svc-api2"] }, 3);
    w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 4);
    await w.quiet();
    pacer.release(REVOKE_REQUEST);
  });
  assert.deepEqual(found, []);
});

test(
  "example: a catalog refresh does not join a read that began before it was asked for",
  // Hold Infisical's answer to the catalog read; svc-mail joins bundle core and the panel
  // refreshes; svc-api leaves bundle core and the panel refreshes again; let the answer through;
  // launch in wsA1 (prj-a = [bundle:core]). The second refresh reads again after the first.
  async () => {
    const found = await example(["S3", "S3-asked"], async (w, pacer) => {
      pacer.hold(CATALOG_ANSWER);
      w.run({ t: "catalog", service: "svc-mail", bundle: "core", refresh: true }, 0);
      await waitUntil(w, () => pacer.waiting(CATALOG_ANSWER) > 0);
      w.run({ t: "catalog", service: "svc-api", bundle: "core", refresh: true }, 1);
      await w.quiet();
      pacer.release(CATALOG_ANSWER);
    });
    assert.deepEqual(found, []);
  },
);
