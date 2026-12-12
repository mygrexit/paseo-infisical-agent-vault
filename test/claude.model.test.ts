import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inTime } from "../shared/claude-texts";
import {
  accountAtOpen,
  accountState,
  classify,
  DAY,
  decideSwitch,
  HOUR,
  limitedUntil,
  limitEnded,
  MINUTE,
  modelOfAgent,
  PROBE_MODEL,
  recommend,
  runsOutAt,
  SWITCH_COOLDOWN_MS,
  stateFor,
  tokenExpiry,
  type ModelChecks,
  type Reading,
} from "../shared/claude-model";
import {
  chosenAccount,
  claudeSettingsSchema,
  gatewayUrlProblem,
  probeUrl,
  type ClaudeAccount,
} from "../shared/claude-settings";

/*
 * The Claude account model: what a check's answer means (C1), the pace and the limit, the token's
 * end, and the choice of an account (C4, C5). See docs/invariants.md. The seed is fixed so a run is
 * reproducible; set FC_SEED and FC_RUNS to explore further.
 */

const params = {
  seed: Number(process.env.FC_SEED ?? 20261211),
  numRuns: Number(process.env.FC_RUNS ?? 400),
};

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const sec = (ms: number) => String(Math.round(ms / 1000));

function rateHeaders(fiveHour: number, week: number, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "request-id": "req_1",
    "anthropic-ratelimit-unified-5h-utilization": String(fiveHour),
    "anthropic-ratelimit-unified-5h-reset": sec(NOW + 2 * HOUR),
    "anthropic-ratelimit-unified-7d-utilization": String(week),
    "anthropic-ratelimit-unified-7d-reset": sec(NOW + 3 * DAY),
    "anthropic-ratelimit-unified-status": "allowed",
    ...extra,
  };
}

function ok(at: number, fiveHour: number, week = 0.2, rejected = false): Reading {
  return {
    at,
    kind: "ok",
    fiveHour: { used: fiveHour, resetsAt: NOW + 2 * HOUR },
    week: { used: week, resetsAt: NOW + 3 * DAY },
    rejected,
  };
}

const account = (name: string, over: Partial<ClaudeAccount> = {}): ClaudeAccount => ({
  name,
  label: "",
  tokenCreated: "",
  autoSelect: true,
  ...over,
});

test("C1: a check's answer: numbers from Anthropic's headers, else the error the answer shows", () => {
  const cases: Array<[string, Parameters<typeof classify>[0], Partial<Reading>]> = [
    ["numbers", { status: 200, headers: rateHeaders(0.42, 0.61) }, { kind: "ok", rejected: false }],
    ["refused with numbers", { status: 429, headers: rateHeaders(1, 0.61) }, { kind: "ok", rejected: true }],
    [
      "status rejected",
      { status: 200, headers: rateHeaders(0.5, 1, { "anthropic-ratelimit-unified-status": "rejected" }) },
      { kind: "ok", rejected: true },
    ],
    ["no answer", { failure: "unreachable" }, { kind: "error", error: "unreachable" }],
    ["too slow", { failure: "timeout" }, { kind: "error", error: "timeout" }],
    ["gateway does not know the account", { status: 404, headers: {} }, { kind: "error", error: "unknown-account" }],
    ["way behind the gateway broken", { status: 502, headers: {} }, { kind: "error", error: "route-broken" }],
    [
      "proxy: session invalid",
      { status: 403, headers: { "x-agent-vault-error": "session_invalid" } },
      { kind: "error", error: "session-invalid" },
    ],
    // Not documented for the proxy, so no guess: a plain gateway error with its status.
    ["407 without a proxy error", { status: 407, headers: {} }, { kind: "error", error: "gateway", status: 407 }],
    [
      "a 404 the proxy passed on is not the gateway's",
      { status: 404, headers: { "x-agent-vault-decision": "blocked" } },
      { kind: "error", error: "gateway", status: 404 },
    ],
    [
      "a 502 the proxy passed on is not the way behind the gateway",
      { status: 502, headers: { "x-agent-vault-decision": "error" } },
      { kind: "error", error: "gateway", status: 502 },
    ],
    [
      "proxy: Claude service missing",
      { status: 403, headers: { "x-agent-vault-error": "host_not_allowed" } },
      { kind: "error", error: "service-missing" },
    ],
    [
      "token no longer accepted",
      { status: 401, headers: { "request-id": "req_2" } },
      { kind: "error", error: "token-rejected" },
    ],
    [
      "limit without numbers",
      { status: 429, headers: { "request-id": "r", "retry-after": "120" } },
      { kind: "error", error: "limited", retryAt: NOW + 120_000 },
    ],
    [
      "Anthropic overloaded",
      { status: 529, headers: { "anthropic-organization-id": "x" } },
      { kind: "error", error: "anthropic", status: 529 },
    ],
    ["other gateway answer", { status: 500, headers: {} }, { kind: "error", error: "gateway", status: 500 }],
    [
      "a 404 from Anthropic is not the gateway's",
      { status: 404, headers: { "request-id": "r" } },
      { kind: "error", error: "anthropic", status: 404 },
    ],
  ];
  for (const [name, answer, expected] of cases) {
    const reading = classify(answer, NOW);
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual((reading as Record<string, unknown>)[key], value, `${name}: ${key}`);
    }
  }
  const numbers = classify({ status: 200, headers: rateHeaders(0.42, 0.61) }, NOW);
  assert.deepEqual(numbers, {
    at: NOW,
    kind: "ok",
    fiveHour: { used: 0.42, resetsAt: NOW + 2 * HOUR },
    week: { used: 0.61, resetsAt: NOW + 3 * DAY },
    rejected: false,
  });
});

test("C1: a reading holds no text of the answer, whatever the headers say", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 599 }),
      fc.dictionary(fc.string({ maxLength: 30 }).map((k) => k.toLowerCase()), fc.string({ maxLength: 40 })),
      (status, headers) => {
        const reading = classify({ status, headers }, NOW);
        const allowed = reading.kind === "ok" ? ["at", "kind", "fiveHour", "week", "rejected"] : ["at", "kind", "error", "status", "retryAt"];
        assert.deepEqual(Object.keys(reading).sort(), [...allowed].sort());
        for (const value of Object.values(reading)) {
          assert.ok(value === null || ["number", "boolean", "object"].includes(typeof value) || value === reading.kind || value === (reading as { error?: string }).error);
        }
      },
    ),
    params,
  );
});

test("the limit: a full window until its reset, a refusal until the earliest reset ahead, else not", () => {
  assert.equal(limitedUntil(ok(NOW, 0.5), NOW), null);
  assert.equal(limitedUntil(ok(NOW, 1), NOW), NOW + 2 * HOUR);
  assert.equal(limitedUntil(ok(NOW, 0.4, 1), NOW), NOW + 3 * DAY, "the week's limit counts until the week's reset");
  assert.equal(limitedUntil(ok(NOW, 0.4, 0.5, true), NOW), NOW + 2 * HOUR);
  assert.equal(limitedUntil(ok(NOW, 1), NOW + 3 * HOUR), null, "free again after the reset");
  assert.equal(
    limitedUntil({ at: NOW, kind: "error", error: "limited", status: 429, retryAt: NOW + 5 * MINUTE }, NOW),
    NOW + 5 * MINUTE,
  );
  assert.equal(limitedUntil({ at: NOW, kind: "error", error: "timeout", status: null, retryAt: null }, NOW), null);
});

test("C8: a refusal ends with the reset that was ahead at the check, not with a later one", () => {
  // Refused with the 5-hour window full: after its reset the week's reset does not keep it limited.
  assert.equal(limitedUntil(ok(NOW, 1, 0.5, true), NOW + 3 * HOUR), null);
  assert.equal(limitedUntil(ok(NOW, 0.4, 0.5, true), NOW + 3 * HOUR), null, "refused without a full window: the earliest reset ahead at the check");
  assert.equal(limitedUntil(ok(NOW, 0.4, 1, true), NOW + 3 * HOUR), NOW + 3 * DAY, "a full week stays full until its reset");
});

test("C8: a limit that ended since the last check is no longer known: the account counts as unchecked until checked again", () => {
  assert.equal(limitEnded([ok(NOW, 1)], NOW + HOUR), false, "still limited");
  assert.equal(limitEnded([ok(NOW, 1)], NOW + 2 * HOUR + MINUTE), true, "the reset passed");
  assert.equal(limitEnded([ok(NOW, 0.5)], NOW + 3 * HOUR), false, "was not limited");
  assert.equal(limitEnded([], NOW), false);
  assert.equal(accountState([ok(NOW, 1)], NOW + 2 * HOUR + MINUTE).kind, "unknown");
  // A check made after the reset it names is no stale one: checking again would only repeat it.
  assert.equal(limitEnded([ok(NOW + 3 * HOUR, 1)], NOW + 3 * HOUR), false);
});

test("the pace: a window that rises runs out before its reset; a flat one lasts", () => {
  const rising = [ok(NOW - 40 * MINUTE, 0.2), ok(NOW - 20 * MINUTE, 0.3), ok(NOW, 0.4)];
  // 0.2 per 40 minutes: the remaining 0.6 last 120 minutes, which is the reset itself, so it lasts.
  assert.equal(runsOutAt(rising, "fiveHour"), null);
  const fast = [ok(NOW - 20 * MINUTE, 0.2), ok(NOW, 0.5)];
  assert.equal(runsOutAt(fast, "fiveHour"), NOW + Math.round((0.5 / 0.3) * 20 * MINUTE));
  assert.equal(runsOutAt([ok(NOW - 30 * MINUTE, 0.5), ok(NOW, 0.5)], "fiveHour"), null, "flat");
  assert.equal(runsOutAt([ok(NOW - 5 * MINUTE, 0.2), ok(NOW, 0.5)], "fiveHour"), null, "too close together");
  assert.equal(runsOutAt([ok(NOW - 2 * HOUR, 0.1), ok(NOW, 0.5)], "fiveHour"), null, "older than the hour looked at");
});

test("the pace never puts the end before the last check or after the reset", () => {
  fc.assert(
    fc.property(
      fc.array(fc.tuple(fc.integer({ min: 0, max: 120 }), fc.double({ min: 0, max: 1.2, noNaN: true })), { minLength: 1, maxLength: 12 }),
      (points) => {
        const history = [...points]
          .sort((a, b) => b[0] - a[0])
          .map(([minutesAgo, used]) => ok(NOW - minutesAgo * MINUTE, used));
        for (const which of ["fiveHour", "week"] as const) {
          const end = runsOutAt(history, which);
          if (end === null) continue;
          const last = history.at(-1)!;
          assert.ok(end >= last.at, "not before the last check");
          assert.ok(end < (last.kind === "ok" ? last[which]!.resetsAt : Infinity), "before the reset");
        }
      },
    ),
    params,
  );
});

test("a token ends a year after it was made: a warning under 30 days, danger once ended", () => {
  assert.equal(tokenExpiry("", NOW), null);
  const fresh = tokenExpiry("2026-11-02", NOW)!;
  assert.equal(fresh.expiresAt, Date.UTC(2027, 10, 2));
  assert.equal(fresh.tone, "ok");
  assert.equal(tokenExpiry("2026-01-01", NOW)!.tone, "warning");
  assert.equal(tokenExpiry("2025-12-01", NOW)!.tone, "danger");
});

test("the gateway address: {account} once in the path, nothing else is ever called", () => {
  assert.equal(gatewayUrlProblem("https://gateway.example/account/{account}"), null);
  assert.equal(gatewayUrlProblem(""), null);
  assert.match(gatewayUrlProblem("https://gateway.example/")!, /\{account\}/);
  assert.match(gatewayUrlProblem("https://{account}.gateway.example/")!, /path/);
  assert.match(gatewayUrlProblem("https://user:pw@gateway.example/{account}")!, /credentials/);
  assert.match(gatewayUrlProblem("https://gateway.example/{account}?x=1")!, /\?/);
  assert.match(gatewayUrlProblem("ftp://gateway.example/{account}")!, /https/);
  assert.equal(probeUrl("https://gateway.example/account/{account}", "a"), "https://gateway.example/account/a/v1/messages");
  assert.equal(probeUrl("https://gateway.example/account/{account}/", "a"), "https://gateway.example/account/a/v1/messages");
  assert.equal(probeUrl("https://gateway.example/account/{account}", "../x"), null, "a name outside the pattern");
  assert.equal(probeUrl("https://gateway.example/", "a"), null, "an address without {account}");
});

test("C3: only names of the pattern go into the settings, the address and the variable", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string({ maxLength: 40 }), fc.stringMatching(/^[a-z0-9-]{1,34}$/)), (name) => {
      const parsed = claudeSettingsSchema.safeParse({ accounts: [{ name }], activeAccount: name });
      // The gateway and the launcher take lowercase letters and digits only.
      const valid = /^[a-z0-9]{1,32}$/.test(name);
      assert.equal(parsed.success, valid);
      const url = probeUrl("https://gateway.example/a/{account}", name);
      assert.equal(url !== null, valid);
      if (url) assert.ok(url.startsWith("https://gateway.example/a/") && url.endsWith("/v1/messages"));
    }),
    params,
  );
  assert.equal(claudeSettingsSchema.safeParse({ accounts: [{ name: "a" }, { name: "a" }] }).success, false, "listed twice");
});

test("a project's own account wins over the active one; an account not listed is none", () => {
  const s = claudeSettingsSchema.parse({
    accounts: [{ name: "a" }, { name: "b" }],
    activeAccount: "a",
    projectAccounts: { p2: "b", p3: "gone" },
  });
  assert.equal(chosenAccount(s, "p1"), "a");
  assert.equal(chosenAccount(s, "p2"), "b");
  assert.equal(chosenAccount(s, "p3"), null);
  assert.equal(chosenAccount(s, null), "a");
});

test("the recommendation: the account that lasts longest, ties to the lower weekly share", () => {
  const accounts = [account("a"), account("b"), account("c")];
  const histories = {
    a: [ok(NOW - 20 * MINUTE, 0.2), ok(NOW, 0.5)],
    b: [ok(NOW, 0.6, 0.5)],
    c: [ok(NOW, 0.1, 0.3)],
  };
  assert.deepEqual(recommend(accounts, histories, NOW), { kind: "pick", name: "c", lastsUntil: null });
  const withoutC = recommend(accounts, histories, NOW, ["c"]);
  assert.equal(withoutC.kind === "pick" ? withoutC.name : null, "b", "a runs out before its reset, b does not");
  const full = { a: [ok(NOW, 1)], b: [ok(NOW, 0.3, 1)] };
  assert.deepEqual(recommend([account("a"), account("b")], full, NOW), {
    kind: "none",
    firstFree: { name: "a", at: NOW + 2 * HOUR },
  });
});

test("C4: the recommendation never picks an account that is flagged, full, failing, unchecked or about to lose its token", () => {
  const state = fc.constantFrom("ok", "full", "error", "stale", "none");
  fc.assert(
    fc.property(
      fc.array(fc.record({ state, autoSelect: fc.boolean(), token: fc.constantFrom("", "2026-12-12", "2025-12-15", "2026-11-01") }), {
        minLength: 1,
        maxLength: 5,
      }),
      (specs) => {
        const accounts = specs.map((s, i) => account(`a${i}`, { autoSelect: s.autoSelect, tokenCreated: s.token }));
        const histories = Object.fromEntries(
          specs.map((s, i) => [
            `a${i}`,
            s.state === "ok"
              ? [ok(NOW, 0.3)]
              : s.state === "full"
                ? [ok(NOW, 1)]
                : s.state === "error"
                  ? [{ at: NOW, kind: "error" as const, error: "timeout" as const, status: null, retryAt: null }]
                  : s.state === "stale"
                    ? [ok(NOW - 2 * HOUR, 0.3)]
                    : [],
          ]),
        );
        const pick = recommend(accounts, histories, NOW);
        if (pick.kind !== "pick") return;
        const spec = specs[Number(pick.name.slice(1))]!;
        assert.equal(spec.state, "ok");
        assert.equal(spec.autoSelect, true);
        const expiry = tokenExpiry(spec.token, NOW);
        assert.ok(!expiry || expiry.daysLeft >= 7);
      },
    ),
    params,
  );
});

test("C5: a switch only with automatic switching on, only off a full account, at most once per cooldown, never to the same account", () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.constantFrom(0.5, 1),
      fc.option(fc.integer({ min: 0, max: 2 * SWITCH_COOLDOWN_MS }), { nil: null }),
      fc.array(fc.constantFrom(0.2, 1), { minLength: 0, maxLength: 3 }),
      (autoSwitch, fromUsed, sinceSwitch, others) => {
        const accounts = [account("from"), ...others.map((_, i) => account(`o${i}`))];
        const histories = { from: [ok(NOW, fromUsed)], ...Object.fromEntries(others.map((u, i) => [`o${i}`, [ok(NOW, u)]])) };
        const decision = decideSwitch({
          from: "from",
          autoSwitch,
          accounts,
          histories,
          lastSwitchAt: sinceSwitch === null ? null : NOW - sinceSwitch,
          now: NOW,
        });
        if (!autoSwitch) return assert.equal(decision.kind, "off");
        if (fromUsed < 1) return assert.equal(decision.kind, "not-limited");
        if (sinceSwitch !== null && sinceSwitch < SWITCH_COOLDOWN_MS) return assert.equal(decision.kind, "cooldown");
        const free = others.map((u, i) => (u < 1 ? `o${i}` : null)).filter(Boolean);
        if (free.length === 0) return assert.equal(decision.kind, "all-full");
        assert.equal(decision.kind, "switch");
        if (decision.kind === "switch") {
          assert.ok(free.includes(decision.to));
          assert.notEqual(decision.to, "from");
          assert.equal(decision.limitedUntil, NOW + 2 * HOUR);
        }
      },
    ),
    params,
  );
});

test("all full: the account free first may be the agent's own", () => {
  const later = (at: number): Reading => ({
    at,
    kind: "ok",
    fiveHour: { used: 1, resetsAt: NOW + 4 * HOUR },
    week: { used: 0.2, resetsAt: NOW + 3 * DAY },
    rejected: true,
  });
  const decision = decideSwitch({
    from: "a",
    autoSwitch: true,
    accounts: [account("a"), account("b")],
    histories: { a: [ok(NOW, 1)], b: [later(NOW)] },
    lastSwitchAt: null,
    now: NOW,
  });
  assert.deepEqual(decision, { kind: "all-full", limitedUntil: NOW + 2 * HOUR, firstFree: { name: "a", at: NOW + 2 * HOUR } });
});

test("opening: the agent's switched account while the one it left is full; with switching on, a full chosen account is passed over", () => {
  const accounts = [account("a"), account("b")];
  const histories = { a: [ok(NOW, 1)], b: [ok(NOW, 0.2)] };
  const base = { chosen: "a", override: null, accounts, histories, now: NOW };
  assert.deepEqual(accountAtOpen({ ...base, autoSwitch: false }), { account: "a", newOverride: null });
  assert.deepEqual(accountAtOpen({ ...base, autoSwitch: true }), {
    account: "b",
    newOverride: { account: "b", from: "a", until: NOW + 2 * HOUR, at: NOW },
  });
  const override = { account: "b", from: "a", until: NOW + HOUR, at: NOW - HOUR };
  assert.deepEqual(accountAtOpen({ ...base, autoSwitch: false, override }), { account: "b", newOverride: null });
  assert.deepEqual(
    accountAtOpen({ ...base, autoSwitch: false, override: { ...override, until: NOW - 1 } }),
    { account: "a", newOverride: null },
    "after the reset the usual account again",
  );
  assert.deepEqual(accountAtOpen({ ...base, chosen: null, autoSwitch: true }), { account: null, newOverride: null });
});

test("opening: a switched account that is full itself is passed over too, with switching on", () => {
  const accounts = [account("a"), account("b"), account("c")];
  const histories = { a: [ok(NOW, 1)], b: [ok(NOW, 1, 0.9)], c: [ok(NOW, 0.1)] };
  const override = { account: "b", from: "a", until: NOW + 2 * HOUR, at: NOW - HOUR };
  const base = { chosen: "a", override, accounts, histories, now: NOW };
  assert.deepEqual(accountAtOpen({ ...base, autoSwitch: true }), {
    account: "c",
    newOverride: { account: "c", from: "b", until: NOW + 2 * HOUR, at: NOW },
  });
  assert.deepEqual(accountAtOpen({ ...base, autoSwitch: false }), { account: "b", newOverride: null }, "off: no choice made");
});

test("a stale check says nothing, except a limit that has not ended", () => {
  assert.equal(accountState([ok(NOW - 2 * HOUR, 0.3)], NOW).kind, "unknown");
  assert.deepEqual(accountState([ok(NOW - HOUR, 1)], NOW).kind, "limited");
  assert.equal(accountState([], NOW).kind, "unknown");
});

test("how long, in words: minutes, hours and minutes, days and hours", () => {
  assert.equal(inTime(20_000), "in 1 min");
  assert.equal(inTime(0), "in less than a minute");
  assert.equal(inTime(2 * HOUR + 3 * MINUTE), "in 2 h 3 min");
  assert.equal(inTime(2 * HOUR), "in 2 h");
  assert.equal(inTime(DAY + 5 * HOUR + 10 * MINUTE), "in 1 day 5 h");
  assert.equal(inTime(-MINUTE), "in less than a minute");
});

test("C9: no clock time is made on the daemon: server/ and shared/ never format one", () => {
  const files = ["server", "shared"].flatMap((dir) =>
    readdirSync(join(import.meta.dirname, "..", dir)).map((f) => join(import.meta.dirname, "..", dir, f)),
  );
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /toLocaleTimeString|getHours|getMinutes|hour12|hourCycle/, file);
  }
});

const FABLE = "claude-fable-5-2";

/** Headers of an answer refused for a model's own weekly window, with the general windows below their limits. */
function modelRefused(at = NOW): Record<string, string> {
  return rateHeaders(0.15, 0.54, {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "seven_day_overage_included",
    "anthropic-ratelimit-unified-overage-status": "rejected",
    "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
    "anthropic-ratelimit-unified-7d_oi-status": "rejected",
    "anthropic-ratelimit-unified-7d_oi-utilization": "1.0",
    "anthropic-ratelimit-unified-7d_oi-reset": sec(at + 4 * DAY),
  });
}

test("C10: every unified window of an answer is read, with whether it refused; only windows have numbers", () => {
  const reading = classify({ status: 429, headers: modelRefused() }, NOW);
  assert.equal(reading.kind, "ok");
  if (reading.kind !== "ok") return;
  assert.deepEqual(reading.fiveHour, { used: 0.15, resetsAt: NOW + 2 * HOUR });
  assert.deepEqual(reading.others, [{ key: "7d_oi", used: 1, resetsAt: NOW + 4 * DAY, rejected: true }]);
  assert.equal(reading.rejected, true);
  // The refusal ends with the window that refused, not with the 5-hour reset.
  assert.equal(limitedUntil(reading, NOW), NOW + 4 * DAY);
  // A window that is full but did not refuse this request belongs to another model: it limits nothing here.
  const other = classify({ status: 200, headers: rateHeaders(0.15, 0.54, {
    "anthropic-ratelimit-unified-7d_oi-utilization": "1.0",
    "anthropic-ratelimit-unified-7d_oi-reset": sec(NOW + 4 * DAY),
  }) }, NOW);
  assert.equal(limitedUntil(other, NOW), null);
  assert.deepEqual(other.kind === "ok" && other.others, [{ key: "7d_oi", used: 1, resetsAt: NOW + 4 * DAY }]);
});

test("C10: an account full for one model is full for that model only", () => {
  const histories = { a: [ok(NOW, 0.15, 0.54)], b: [ok(NOW, 0.3, 0.3)] };
  const fableRefused = classify({ status: 429, headers: modelRefused() }, NOW);
  const models: ModelChecks = { a: { [FABLE]: [fableRefused] } };
  assert.equal(stateFor(histories, "a", NOW).kind, "ok", "without a model: the general check");
  assert.equal(stateFor(histories, "a", NOW, { model: FABLE, checks: models }).kind, "limited");
  assert.equal(stateFor(histories, "a", NOW, { model: "claude-opus-5-5", checks: models }).kind, "ok");
  const accounts = [account("a"), account("b")];
  const fable = { model: FABLE, checks: models };
  // a has more room by the general check, but not for the agent's model.
  const histories2 = { a: [ok(NOW, 0.1, 0.1)], b: [ok(NOW, 0.5, 0.6)] };
  const general = recommend(accounts, histories2, NOW);
  assert.equal(general.kind === "pick" && general.name, "a");
  const pick = recommend(accounts, histories2, NOW, [], fable);
  assert.equal(pick.kind === "pick" && pick.name, "b");
  // Opening on a with that model: moved to b; with another model: stays.
  const base = { chosen: "a", override: null, autoSwitch: true, accounts, histories: histories2, now: NOW };
  assert.equal(accountAtOpen({ ...base, model: FABLE, modelChecks: models }).account, "b");
  assert.equal(accountAtOpen({ ...base, model: "claude-opus-5-5", modelChecks: models }).account, "a");
  // A turn failed on a: for that model it is full, and the agent moves to b.
  const decision = decideSwitch({ from: "a", autoSwitch: true, accounts, histories: histories2, lastSwitchAt: null, now: NOW, model: FABLE, modelChecks: models });
  assert.equal(decision.kind, "switch");
  assert.equal(decision.kind === "switch" && decision.to, "b");
});

test("C10: the model an agent is checked with: its model as Paseo reports it, only a Claude model id", () => {
  assert.equal(modelOfAgent({ model: FABLE }), FABLE);
  assert.equal(modelOfAgent({ model: "claude-opus-5-5", runtimeInfo: { model: `${FABLE}[1m]` } }), FABLE, "the model it runs with wins");
  assert.equal(modelOfAgent({ model: "opus" }), null, "an alias names no model to check with");
  assert.equal(modelOfAgent({ model: null }), null);
  assert.equal(modelOfAgent({ model: PROBE_MODEL }), null, "the general check is made with that model already");
  assert.equal(modelOfAgent({ model: "claude-x\"; rm" }), null);
});

test("C11: a move ends once the account it left has room again by a check, not only at the reset it named", () => {
  const accounts = [account("a"), account("b")];
  const override = { account: "b", from: "a", until: NOW + 2 * HOUR, at: NOW - HOUR };
  const base = { chosen: "a", override, autoSwitch: true, accounts, now: NOW };
  // a is still full: the agent stays on b.
  assert.deepEqual(accountAtOpen({ ...base, histories: { a: [ok(NOW - MINUTE, 1)], b: [ok(NOW, 0.2)] } }), {
    account: "b",
    newOverride: null,
  });
  // a was reset early and a check found room: back to a, and the move is over.
  const freed = { a: [ok(NOW - HOUR, 1), { ...ok(NOW - MINUTE, 0.02), fiveHour: { used: 0.02, resetsAt: NOW + 5 * HOUR } }], b: [ok(NOW, 0.2)] };
  assert.deepEqual(accountAtOpen({ ...base, histories: freed }), { account: "a", newOverride: null, endOverride: true });
  // A move for a model's limit ends when a check with that model finds room.
  const fableOverride = { ...override, model: FABLE };
  const fableFull: ModelChecks = { a: { [FABLE]: [classify({ status: 429, headers: modelRefused() }, NOW - MINUTE)] } };
  const general = { a: [ok(NOW - MINUTE, 0.15, 0.54)], b: [ok(NOW, 0.2)] };
  assert.equal(
    accountAtOpen({ ...base, override: fableOverride, histories: general, model: FABLE, modelChecks: fableFull }).account,
    "b",
  );
  assert.equal(
    accountAtOpen({ ...base, override: fableOverride, histories: general, model: null, modelChecks: fableFull }).account,
    "b",
    "the model of the move counts when the agent's is not known now",
  );
  const fableFree: ModelChecks = { a: { [FABLE]: [ok(NOW - MINUTE, 0.15, 0.54)] } };
  assert.equal(accountAtOpen({ ...base, override: fableOverride, histories: general, model: FABLE, modelChecks: fableFree }).account, "a");
});
