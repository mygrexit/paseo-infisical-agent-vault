// What the Claude accounts tab and the overview show (client/claude-view.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountViews, claudeTiles, recommendationView, switchLine, waitingLine } from "../client/claude-view";
import { DAY, HOUR, MINUTE, type Reading } from "../shared/claude-model";
import type { ClaudeStatus } from "../shared/claude-rpc";
import { claudeSettingsSchema, type ClaudeSettings } from "../shared/claude-settings";
import { NO_GATEWAY, NOT_CHECKED } from "../shared/claude-texts";

const NOW = Date.UTC(2026, 11, 11, 12, 0);
const GATEWAY = "http://gateway.example.com/account/{account}";

function settings(patch: Partial<ClaudeSettings> = {}): ClaudeSettings {
  return claudeSettingsSchema.parse({
    gatewayUrl: GATEWAY,
    accounts: [{ name: "work", label: "Work" }, { name: "private" }],
    activeAccount: "work",
    ...patch,
  });
}

const ok = (fiveHour: number, week: number, at = NOW - MINUTE): Reading => ({
  at,
  kind: "ok",
  fiveHour: { used: fiveHour, resetsAt: NOW + 2 * HOUR },
  week: { used: week, resetsAt: NOW + 3 * 24 * HOUR },
  rejected: false,
});

function status(histories: ClaudeStatus["histories"], patch: Partial<ClaudeStatus> = {}): ClaudeStatus {
  return { histories, models: {}, agents: [], switches: [], waiting: [], checking: false, now: NOW, ...patch };
}

test("an account with room: its two limits as meters, the display name with the name under it, Active", () => {
  const [work] = accountViews(settings(), status({ work: [ok(0.42, 0.61)] }), NOW);
  assert.equal(work!.title, "Work");
  assert.equal(work!.sub, "work");
  assert.equal(work!.active, true);
  assert.deepEqual(work!.pill, { tone: "success", word: "Has room" });
  assert.deepEqual(
    work!.meters.map((m) => [m.label, m.percent, m.tone]),
    [
      ["5-hour limit", 42, "ok"],
      ["Weekly limit", 61, "ok"],
    ],
  );
  assert.equal(work!.notice, null);
});

test("an account above 70 percent is running low; above 90 its meter turns to danger", () => {
  const [work] = accountViews(settings(), status({ work: [ok(0.95, 0.2)] }), NOW);
  assert.deepEqual(work!.pill, { tone: "warning", word: "Running low" });
  assert.equal(work!.meters[0]!.tone, "danger");
});

test("without a gateway address the card says where to set it, and nothing counts as checked", () => {
  const [work] = accountViews(settings({ gatewayUrl: "" }), null, NOW);
  assert.deepEqual(work!.pill, { tone: "muted", word: "Not checked" });
  assert.deepEqual(work!.notice, { text: NO_GATEWAY, tone: "warning" });
});

test("an account not checked yet says when it will be", () => {
  const [, priv] = accountViews(settings(), status({}), NOW);
  assert.deepEqual(priv!.notice, { text: NOT_CHECKED, tone: "warning" });
});

test("a failed check shows the problem and the next step, never numbers", () => {
  const failed: Reading = { at: NOW - MINUTE, kind: "error", error: "route-broken", status: 502, retryAt: null };
  const [work] = accountViews(settings(), status({ work: [failed] }), NOW);
  assert.deepEqual(work!.pill, { tone: "danger", word: "Problem" });
  assert.match(work!.notice!.text, /session is no longer valid, or the Agent Vault proxy behind the gateway is off/);
  assert.deepEqual(work!.meters, []);
});

test("an account at its limit says when it is free again", () => {
  const full: Reading = { ...ok(1, 0.5), rejected: true } as Reading;
  const [work] = accountViews(settings(), status({ work: [full] }), NOW);
  assert.deepEqual(work!.pill, { tone: "danger", word: "At limit" });
  assert.match(work!.notice!.text, /^Limit reached, free again at /);
  assert.equal(work!.meters[0]!.tone, "danger");
});

test("the token line: unknown date, ends soon, ended", () => {
  const dated = (tokenCreated: string) =>
    accountViews(settings({ accounts: [{ name: "work", label: "", tokenCreated, autoSelect: true }] }), null, NOW)[0]!.token;
  assert.equal(dated("").tone, "ok");
  assert.match(dated("").text, /Token date not set/);
  assert.equal(dated("2025-12-31").tone, "warning");
  assert.equal(dated("2025-12-01").tone, "danger");
  assert.match(dated("2025-12-01").text, /run claude setup-token/);
  assert.equal(dated("2026-06-01").tone, "ok");
});

test("agents that still run with an account they would no longer get are counted on that account", () => {
  const agents = [
    { id: "a", account: "work", expected: "private", projectName: null },
    { id: "b", account: "work", expected: "work", projectName: null },
    { id: "c", account: "private", expected: null, projectName: null },
  ];
  const [work, priv] = accountViews(settings(), status({}, { agents }), NOW);
  assert.equal(work!.behind, 1);
  assert.equal(priv!.behind, 0);
});

test("the recommendation: the account with the most room, with one click when it is not the active one", () => {
  const view = recommendationView(settings(), status({ work: [ok(0.9, 0.8)], private: [ok(0.1, 0.1)] }), NOW);
  assert.equal(view.kind, "use");
  assert.equal(view.kind === "use" && view.name, "private");
  const fine = recommendationView(settings(), status({ work: [ok(0.1, 0.1)], private: [ok(0.5, 0.5)] }), NOW);
  assert.equal(fine.kind, "fine");
});

test("no push to switch while the active account has room, even when another has more", () => {
  const view = recommendationView(settings(), status({ work: [ok(0.4, 0.5)], private: [ok(0.1, 0.1)] }), NOW);
  assert.equal(view.kind, "fine");
  assert.match(view.kind === "fine" ? view.text : "", /^The active account Work lasts until its limits reset\.$/);
});

test("no recommendation with fewer than two accounts that can be chosen, or before the status is read", () => {
  assert.equal(recommendationView(settings({ accounts: [{ name: "work", label: "", tokenCreated: "", autoSelect: true }] }), status({}), NOW).kind, "none");
  assert.equal(recommendationView(settings(), null, NOW).kind, "none");
});

test("every account at its limit: the recommendation says which is free first", () => {
  const full = (until: number): Reading => ({ at: NOW - MINUTE, kind: "error", error: "limited", status: 429, retryAt: until });
  const view = recommendationView(settings(), status({ work: [full(NOW + 3 * HOUR)], private: [full(NOW + HOUR)] }), NOW);
  assert.equal(view.kind, "full");
  assert.match(view.kind === "full" ? view.text : "", /private is free first/);
});

test("a switch line names the agent's project and the accounts, and says when the agent could not be told to go on", () => {
  const event = { at: NOW, agentId: "agent-1234567890", projectName: "Demo", from: "work", to: "private", reason: "limit" as const, continued: false };
  const line = switchLine(settings(), event, NOW);
  assert.match(line, /An agent in Demo moved from Work to private at the limit\./);
  assert.match(line, /could not be told to go on/);
  assert.match(switchLine(settings(), { ...event, projectName: null, reason: "open", continued: null }, NOW), /Agent agent-12 opened with private, as Work was at its limit\./);
});

test("the overview: no accounts is one muted tile; a problem shows first; switching shows On or Off", () => {
  assert.deepEqual(
    claudeTiles(settings({ accounts: [], activeAccount: "" }), null, NOW).map((t) => [t.id, t.pill]),
    [["claude", "Not set up"]],
  );
  const failed: Reading = { at: NOW - MINUTE, kind: "error", error: "token-rejected", status: 401, retryAt: null };
  const tiles = claudeTiles(settings({ autoSwitch: true }), status({ work: [ok(0.1, 0.1)], private: [failed] }), NOW);
  assert.deepEqual(
    tiles.map((t) => [t.id, t.tone, t.pill]),
    [
      ["claude", "danger", "Problem"],
      ["switching", "active", "On"],
    ],
  );
  assert.match(tiles[0]!.line, /^private: token no longer works\. New agents get Work\. 1 of 2 accounts have room\.$/);
  const calm = claudeTiles(settings(), status({ work: [ok(0.1, 0.1)], private: [ok(0.2, 0.2)] }), NOW);
  assert.deepEqual(calm.map((t) => t.pill), ["Working", "Off"]);
});

test("waiting agents: each one's line, and the overview says how many wait", () => {
  const waiting = [{ agentId: "agent-1234567890", projectName: "Demo", from: "work", since: NOW - HOUR }];
  assert.match(waitingLine(settings(), waiting[0]!, NOW), /An agent in Demo has waited since .+, when Work was at its limit and every other account too\. It goes on by itself once an account has room\./);
  const tiles = claudeTiles(settings({ autoSwitch: true }), status({ work: [ok(0.1, 0.1)], private: [ok(0.2, 0.2)] }, { waiting }), NOW);
  const switching = tiles.find((t) => t.id === "switching")!;
  assert.equal(switching.pill, "Waiting");
  assert.match(switching.line, /^1 agent waits for an account with room\./);
});


test("C10: further windows show as meters, and a model at its own limit as a line of its own", () => {
  const reading = ok(0.15, 0.54);
  const withOther = reading.kind === "ok" ? { ...reading, others: [{ key: "7d_oi", used: 0.8, resetsAt: NOW + 4 * DAY }] } : reading;
  const refused = {
    ...ok(0.15, 0.54),
    rejected: true,
    others: [{ key: "7d_oi", used: 1, resetsAt: NOW + 4 * DAY, rejected: true as const }],
  };
  const [work] = accountViews(
    settings(),
    status({ work: [withOther] }, { models: { work: { "claude-fable-5-2": [refused], "claude-opus-5-5": [ok(0.15, 0.54)] } } }),
    NOW,
  );
  assert.deepEqual(work!.meters.map((m) => [m.label, m.percent]), [["5-hour limit", 15], ["Weekly limit", 54], ["Weekly limit (oi)", 80]]);
  assert.equal(work!.models.length, 1, "only a model at its limit");
  assert.match(work!.models[0]!, /^claude-fable-5-2: at its limit here, free again at .+\. Agents with other models still have room\.$/);
});
