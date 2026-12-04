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
 * What the current code does not keep yet is excluded from the random test below and kept as
 * todo tests at the end, with the smallest sequence found:
 * - S1-strict: an operation completes while a session it must end is still being created, or while
 *   another such operation runs. Those sessions are revoked shortly afterwards (S1 holds once all
 *   has settled), but not by the time the operation reports that it is done.
 * - S2-latest: after a credential change during a settings change, the plugin goes back to the
 *   older settings.
 * - S3-asked: a catalog refresh can return a list read before it was asked for.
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

/** What the current code keeps; see the note at the top for what is left out and why. */
const KEPT: Invariant[] = ["S1", "S1-known", "S1-handout", "S2", "S3", "S4", "S6"];

test("session model: S1 (as far as kept), S2, S3, S4 and S6 hold over random event sequences", async () => {
  await property(new Set(KEPT));
});

test(
  "session model: S1, S2 and S3 in full over random event sequences",
  { todo: "S1-strict fails within the first runs; PR 3's host-level lock makes it hold" },
  async () => {
    await property(new Set(ALL_INVARIANTS), { numRuns: 20, endOnFailure: true });
  },
);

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

test(
  "example: a panel revoke completes while a session of the project is being created",
  {
    todo:
      "S1 (strict): launch in wsA1, hold Infisical's answer to the session request, panel revoke of prj-a, " +
      "let the answer through. The revoke answers before the session is revoked; the late session is revoked " +
      "afterwards. Class: operations interleave with launches; PR 3: host-level lock (revoke waits for running launches).",
  },
  async () => {
    const found = await example(["S1-strict"], async (w, pacer) => {
      await launchUnderWay(w, pacer);
      w.run({ t: "revoke", project: "prj-a" }, 1);
      const op = lastOp(w);
      await waitUntil(w, () => op.end !== null);
      pacer.release(CREATE_ANSWER);
    });
    assert.deepEqual(found, []);
  },
);

test(
  "example: the plugin stops while a session is being created",
  {
    todo:
      "S1 (strict): launch in wsA1, hold the answer to the session request, stop, let the answer through. " +
      "Same class as the panel revoke; PR 3: stop takes the lock exclusively and waits for running launches.",
  },
  async () => {
    const found = await example(["S1-strict"], async (w, pacer) => {
      await launchUnderWay(w, pacer);
      w.run({ t: "stop" }, 1);
      const op = lastOp(w);
      await waitUntil(w, () => op.end !== null);
      pacer.release(CREATE_ANSWER);
    });
    assert.deepEqual(found, []);
  },
);

test(
  "example: a connection change completes while a session is being created",
  {
    todo:
      "S1 (strict): launch in wsA1, hold the answer to the session request, change the connection to " +
      "Infisical B, let the answer through. The new connection is in use before the old session is revoked. " +
      "Same class; PR 3: connection change takes the lock exclusively.",
  },
  async () => {
    const found = await example(["S1-strict"], async (w, pacer) => {
      await launchUnderWay(w, pacer);
      w.run({ t: "connection", to: "B", pick: 0 }, 1);
      await waitUntil(w, () => w.ops.some((o) => o.kind === "connection" && o.end !== null));
      pacer.release(CREATE_ANSWER);
    });
    assert.deepEqual(found, []);
  },
);

test(
  "example: a credential change completes while a session is being created",
  {
    todo:
      "S1 (strict): launch in wsA1, hold the answer to the session request, save credentials, let the answer " +
      "through. The save answers before the session made with the old credentials is revoked. Same class; " +
      "PR 3: credential change takes the lock exclusively.",
  },
  async () => {
    const found = await example(["S1-strict"], async (w, pacer) => {
      await launchUnderWay(w, pacer);
      w.run({ t: "credSave" }, 1);
      const op = lastOp(w);
      await waitUntil(w, () => op.end !== null);
      pacer.release(CREATE_ANSWER);
    });
    assert.deepEqual(found, []);
  },
);

/** A session in use, then a connection change whose revocation hangs, then a credential save. */
async function credentialsDuringConnectionChange(w: World, pacer: ManualPacer): Promise<void> {
  w.run({ t: "launch", kind: "agent", ws: "wsA1" }, 0);
  await settleManual(w);
  pacer.hold(REVOKE_REQUEST);
  w.run({ t: "connection", to: "B", pick: 0 }, 1);
  await waitUntil(w, () => pacer.waiting(REVOKE_REQUEST) > 0);
  w.run({ t: "credSave" }, 2);
  const op = lastOp(w);
  await waitUntil(w, () => op.end !== null);
  pacer.release(REVOKE_REQUEST);
}

test(
  "example: a credential change during a connection change revokes nothing and reports nothing",
  {
    todo:
      "S1 (strict): launch in wsA1, hold revocations, change the connection to Infisical B, save credentials, " +
      "let the revocations through. The save sees no connection (the change has set it aside), revokes " +
      "nothing and answers unrevoked: 0 while the old session is still active. Same class; PR 3: changes " +
      "take the lock exclusively, one after another.",
  },
  async () => {
    const found = await example(["S1-strict"], credentialsDuringConnectionChange);
    assert.deepEqual(
      found.filter((v) => v.message.includes("save credentials")),
      [],
    );
  },
);

test(
  "example: a credential change during a connection change brings back the older settings",
  {
    todo:
      "S2-latest: same sequence as above. The credential change applies the settings the plugin had applied " +
      "last (Infisical A), queued after the change to B, so the plugin ends up on A while the settings say B, " +
      "until the next settings change. Class: state read at one point used later; PR 3: a credential change " +
      "must rebuild the connection from the settings as saved, not from the copy applied last.",
  },
  async () => {
    const found = await example(["S2-latest"], credentialsDuringConnectionChange);
    assert.deepEqual(found, []);
  },
);

test(
  "example: a catalog refresh joins a read that began before it was asked for",
  {
    todo:
      "S3 (against the catalog when the refresh was asked for): hold Infisical's answer to the catalog read; " +
      "svc-mail joins bundle core and the panel refreshes; svc-api leaves bundle core and the panel refreshes " +
      "again; let the answer through; launch in wsA1 (prj-a = [bundle:core]). The second refresh shares the " +
      "first read, reports success, and the session holds svc-api. Class: state read at one point used later; " +
      "not covered by PR 3 as planned: a refresh should start its own read.",
  },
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
