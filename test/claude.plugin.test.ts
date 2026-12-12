import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { probe } from "../server/claude-probe";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createPlugin } from "../server/plugin";
import { forgetRefusedLogins } from "../server/infisical";
import { UNTRUSTED_KEY } from "../shared/settings";
import type { ClaudeSettings } from "../shared/claude-settings";
import { MockInfisical } from "./mock-infisical";
import { createHarness, openRequest, settle } from "./harness";

/*
 * Claude accounts through the plugin: the open hook's variable, the usage checks against a
 * stand-in for the gateway (a local HTTP server, reached with the plugin's real request), the
 * usage cards, and automatic switching after a failed turn. Invariants C1-C6 in docs/invariants.md.
 */

const HOUR = 3_600_000;

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The stand-in gateway: `answers[account]` decides each account's answer; every request is kept. */
class Gateway {
  server!: Server;
  url = "";
  seen: Seen[] = [];
  answers: Record<string, Answer> = {};

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        this.seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
        const account = /^\/account\/([^/]+)\/v1\/messages$/.exec(req.url ?? "")?.[1];
        const answer = (account && this.answers[account]) || { status: 404, body: "claude-gateway: unknown Claude account" };
        res.writeHead(answer.status, answer.headers ?? {});
        res.end(answer.body ?? "");
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** An answer of Claude's API with the usage headers: shares (1 = all) of the two limits. */
function usage(fiveHour: number, week: number, status = 200): Answer {
  const now = Date.now();
  return {
    status,
    headers: {
      "request-id": "req_0123456789",
      "anthropic-ratelimit-unified-5h-utilization": String(fiveHour),
      "anthropic-ratelimit-unified-5h-reset": String(Math.round((now + 2 * HOUR) / 1000)),
      "anthropic-ratelimit-unified-7d-utilization": String(week),
      "anthropic-ratelimit-unified-7d-reset": String(Math.round((now + 72 * HOUR) / 1000)),
      "anthropic-ratelimit-unified-status": status === 429 ? "rejected" : "allowed",
      "content-type": "application/json",
    },
    body: '{"content":[{"type":"text","text":"SECRET-ANSWER-TEXT"}]}',
  };
}

let gateway: Gateway;
let mock: MockInfisical;

before(async () => {
  gateway = await new Gateway().start();
  mock = await new MockInfisical().start();
});
after(async () => {
  await gateway.stop();
  await mock.stop();
});
beforeEach(() => {
  forgetRefusedLogins();
  gateway.seen = [];
  gateway.answers = { a: usage(0.42, 0.61), b: usage(0.2, 0.3) };
  mock.services = [{ name: "test-a", hostPattern: "httpbin.org", bundles: ["bundle-a"] }];
  mock.sessions = [];
  mock.calls = [];
  mock.delays = {};
  mock.failAll = null;
});

/**
 * A plugin with accounts a and b, a active, no checks on a timer. Without `vault`, the Infisical
 * connection is left unset, so launches get no session and only the account.
 */
function start(claude: Partial<ClaudeSettings> = {}, options: { vault?: boolean } = {}) {
  const h = createHarness(
    options.vault ? { infisicalUrl: mock.url, defaultServices: ["test-a"] } : { infisicalUrl: mock.url, projectId: "" },
    {
      gatewayUrl: `${gateway.url}/account/{account}`,
      probe: false,
      accounts: [
        { name: "a", label: "Personal", tokenCreated: "", autoSelect: true },
        { name: "b", label: "Second", tokenCreated: "", autoSelect: true },
      ],
      activeAccount: "a",
      ...claude,
    },
  );
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  h.workspaces.set("ws-b", { id: "ws-b", projectId: "prj-b", projectDisplayName: "Beta" });
  h.workspaces.set("ws-u", { id: "ws-u", projectId: "prj-a", projectDisplayName: "Alpha", metadata: { [UNTRUSTED_KEY]: true } });
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir: join(h.dir, "data"),
    every: () => () => undefined,
  });
  return { h, stop, logs };
}

const claudeOpen = (over: Record<string, unknown> = {}) => openRequest({ provider: "claude", ...over });

function failedTurn(agentId = "agent-1") {
  return {
    agent: { id: agentId, workspaceId: "ws-a", parentAgentId: null, provider: "claude", cwd: "/p", title: null, background: false, metadata: {} },
    turnId: "turn-1",
    outcome: { kind: "failed", error: { message: "Claude AI usage limit reached" } },
  };
}

test("C1: a check goes only to the gateway address, as Claude Code asks, with a placeholder token, and keeps no text", async () => {
  const { h, stop } = start();
  const status = await h.rpc("agent-vault.claude.check", { account: "a" });
  assert.equal(gateway.seen.length, 1);
  const seen = gateway.seen[0]!;
  assert.equal(seen.method, "POST");
  assert.equal(seen.path, "/account/a/v1/messages");
  assert.equal(seen.headers.authorization, "Bearer placeholder");
  assert.equal(seen.headers["anthropic-version"], "2023-06-01");
  assert.equal(seen.headers["anthropic-beta"], "oauth-2025-04-20");
  const body = JSON.parse(seen.body);
  assert.equal(body.max_tokens, 1);
  assert.equal(body.model, "claude-haiku-5-5");
  const reading = status.histories.a.at(-1);
  assert.equal(reading.kind, "ok");
  assert.equal(reading.fiveHour.used, 0.42);
  await stop();
  const record = readFileSync(join(h.dir, "data", "claude-accounts.json"), "utf8");
  assert.doesNotMatch(record, /SECRET-ANSWER-TEXT|req_0123456789|placeholder/);
});

test("checks leave no listener on the plugin's stop signal", async () => {
  const stopping = new AbortController();
  for (let i = 0; i < 15; i++) await probe(`${gateway.url}/account/a/v1/messages`, stopping.signal);
  assert.equal(getEventListeners(stopping.signal, "abort").length, 0);
});

test("C1: no gateway address, no check; a redirect is not followed", async () => {
  const { h, stop } = start({ gatewayUrl: "" });
  await h.rpc("agent-vault.claude.check", {});
  assert.equal(gateway.seen.length, 0);
  h.setClaudeSettings({ gatewayUrl: `${gateway.url}/account/{account}` });
  await settle();
  gateway.answers.a = { status: 307, headers: { location: `${gateway.url}/elsewhere` } };
  const status = await h.rpc("agent-vault.claude.check", { account: "a" });
  assert.deepEqual(
    gateway.seen.map((s) => s.path),
    ["/account/a/v1/messages"],
  );
  assert.equal(status.histories.a.at(-1).error, "gateway");
  await stop();
});

test("C3: the open hook sets the account: the project's own over the active one; nothing for another provider, a history view or an untrusted workspace", async () => {
  const { h, stop } = start({ projectAccounts: { "prj-b": "b" } });
  const a = await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x1", workspaceId: "ws-a" }) });
  assert.equal(a.env.CLAUDE_GATEWAY_ACCOUNT, "a");
  const b = await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x2", workspaceId: "ws-b" }) });
  assert.equal(b.env.CLAUDE_GATEWAY_ACCOUNT, "b");
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ agentId: "x3", provider: "codex" }) }), undefined);
  assert.equal(await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x4", purpose: "history" }) }), undefined);
  assert.equal(await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x5", workspaceId: "ws-u" }) }), undefined);
  assert.equal(await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x6", workspaceId: "ws-gone" }) }), undefined);
  h.setClaudeSettings({ activeAccount: "" });
  await settle();
  assert.equal(await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "x7" }) }), undefined, "no account chosen");
  await stop();
});

test("an agent with a session gets the session's variables and its account", async () => {
  const { h, stop } = start({}, { vault: true });
  const out = await h.runHook("agent.open.before", { request: claudeOpen() });
  assert.ok(out.env.AGENT_VAULT_PROXY, "the session");
  assert.equal(out.env.CLAUDE_GATEWAY_ACCOUNT, "a");
  await stop();
});

test("C5: a failed turn at the limit moves the agent, opens it again and tells it to go on; not again within the cooldown", async () => {
  const { h, stop } = start({ autoSwitch: true });
  await h.rpc("agent-vault.claude.check", {});
  await h.runHook("agent.open.before", { request: claudeOpen() });
  gateway.answers.a = usage(1, 0.7, 429);
  await h.runHook("agent.turn.after", failedTurn());
  assert.deepEqual(h.reloaded, ["agent-1"]);
  assert.deepEqual(h.sent, [{ id: "agent-1", text: "Continue." }]);
  const reopened = await h.runHook("agent.open.before", { request: claudeOpen({ reason: "refresh" }) });
  assert.equal(reopened.env.CLAUDE_GATEWAY_ACCOUNT, "b", "the reload opens it with b");
  const moved = h.notifications.find((n) => /moved to Claude account Second/.test(n.title));
  assert.ok(moved, "the switch is told");
  assert.deepEqual(moved.open, { type: "agent", agentId: "agent-1" });
  const status = await h.rpc("agent-vault.claude.status", {});
  assert.deepEqual(
    status.switches.map((s: any) => [s.agentId, s.from, s.to, s.reason, s.continued, s.projectName]),
    [["agent-1", "a", "b", "limit", true, "Alpha"]],
  );
  gateway.answers.b = usage(1, 0.9, 429);
  await h.rpc("agent-vault.claude.check", { account: "b" });
  await h.runHook("agent.turn.after", failedTurn());
  assert.deepEqual(h.reloaded, ["agent-1"], "no second switch within the cooldown");
  await stop();
});

test("C2: an agent that cannot be opened again or told to go on is listed as not continued; the record holds no text of it", async () => {
  const { h, stop } = start({ autoSwitch: true });
  await h.rpc("agent-vault.claude.check", {});
  await h.runHook("agent.open.before", { request: claudeOpen() });
  gateway.answers.a = usage(1, 0.7, 429);
  h.failingAgents.add("agent-1");
  await h.runHook("agent.turn.after", failedTurn());
  const status = await h.rpc("agent-vault.claude.status", {});
  assert.deepEqual(
    status.switches.map((s: any) => [s.from, s.to, s.continued]),
    [["a", "b", false]],
  );
  assert.deepEqual(h.sent, []);
  await stop();
  const record = readFileSync(join(h.dir, "data", "claude-accounts.json"), "utf8");
  assert.doesNotMatch(record, /usage limit reached|Continue\.|SECRET-ANSWER-TEXT/);
});

test("with automatic switching off, a failed turn at the limit only tells which account has room", async () => {
  const { h, stop } = start();
  await h.rpc("agent-vault.claude.check", {});
  await h.runHook("agent.open.before", { request: claudeOpen() });
  gateway.answers.a = usage(1, 0.7, 429);
  await h.runHook("agent.turn.after", failedTurn());
  assert.deepEqual(h.reloaded, []);
  assert.deepEqual(h.sent, []);
  const hint = h.notifications.find((n) => /Personal is at its limit/.test(n.title));
  assert.ok(hint);
  assert.match(hint.body, /Second has room/);
  await stop();
});

test("a failed turn on an account with room changes nothing", async () => {
  const { h, stop } = start({ autoSwitch: true });
  await h.rpc("agent-vault.claude.check", {});
  await h.runHook("agent.open.before", { request: claudeOpen() });
  await h.runHook("agent.turn.after", failedTurn());
  assert.deepEqual(h.reloaded, []);
  assert.equal(h.notifications.length, 0);
  await stop();
});

test("C4: a flagged account is never switched to; with no account left, nothing moves and the notice says which is free first", async () => {
  const { h, stop } = start({
    autoSwitch: true,
    accounts: [
      { name: "a", label: "Personal", tokenCreated: "", autoSelect: true },
      { name: "b", label: "Work", tokenCreated: "", autoSelect: false },
      { name: "c", label: "Third", tokenCreated: "", autoSelect: true },
    ],
  });
  gateway.answers.c = usage(1, 0.2, 429);
  await h.rpc("agent-vault.claude.check", {});
  await h.runHook("agent.open.before", { request: claudeOpen() });
  gateway.answers.a = usage(1, 0.9, 429);
  await h.runHook("agent.turn.after", failedTurn());
  assert.deepEqual(h.reloaded, []);
  const full = h.notifications.find((n) => /All Claude accounts are at their limit/.test(n.title));
  assert.ok(full);
  assert.match(full.body, /free first/);
  await stop();
});

test("a new agent opening while its account is full gets the one with room, with automatic switching on", async () => {
  const { h, stop } = start({ autoSwitch: true });
  gateway.answers.a = usage(1, 0.7, 429);
  await h.rpc("agent-vault.claude.check", {});
  const out = await h.runHook("agent.open.before", { request: claudeOpen() });
  assert.equal(out.env.CLAUDE_GATEWAY_ACCOUNT, "b");
  const status = await h.rpc("agent-vault.claude.status", {});
  assert.equal(status.switches[0].reason, "open");
  await stop();
});

test("opening an agent whose account failed its last check warns once", async () => {
  const { h, stop } = start();
  gateway.answers.a = { status: 401, headers: { "request-id": "r" } };
  await h.rpc("agent-vault.claude.check", { account: "a" });
  await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "w1" }) });
  await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "w2" }) });
  const warnings = h.notifications.filter((n) => /token no longer works/.test(n.title));
  assert.equal(warnings.length, 1);
  await stop();
});

test("C6: Paseo's usage cards: every account, the agent's own in its popover, numbers with pace, Active and the token's end", async () => {
  const { h, stop } = start({
    accounts: [
      { name: "a", label: "Personal", tokenCreated: "2026-01-02", autoSelect: true },
      { name: "b", label: "Second", tokenCreated: "", autoSelect: true },
    ],
  });
  const source = h.usageSource();
  assert.ok(source, "a usage source is registered");
  assert.equal(source.cacheTtlMs, 600_000);
  const all = await source.discover({ kind: "global" });
  assert.deepEqual(
    all.map((a: any) => [a.key, a.label, a.input]),
    [
      ["claude-account-a", "Personal", { account: "a" }],
      ["claude-account-b", "Second", { account: "b" }],
    ],
  );
  const own = await source.discover({ kind: "session", provider: "claude", env: { CLAUDE_GATEWAY_ACCOUNT: "b" } });
  assert.deepEqual(own.map((a: any) => a.key), ["claude-account-b"]);
  assert.deepEqual(await source.discover({ kind: "session", provider: "codex", env: { CLAUDE_GATEWAY_ACCOUNT: "b" } }), []);
  const report = await source.fetch({ account: "a" });
  assert.equal(report.status, "available");
  assert.equal(report.planLabel, "Active");
  assert.deepEqual(
    report.windows.map((w: any) => [w.id, w.usedPct, w.durationSeconds]),
    [
      ["five_hour", 42, 18000],
      ["weekly", 61, 604800],
    ],
  );
  assert.ok(report.details.some((d: any) => d.id === "token" && d.tone !== "ok"), "a token near its end");
  const before = gateway.seen.length;
  await source.fetch({ account: "a" });
  assert.equal(gateway.seen.length, before, "a second card within ten minutes reads the last check");
  gateway.answers.b = { status: 403, headers: { "x-agent-vault-error": "host_not_allowed" } };
  const missing = await source.fetch({ account: "b" });
  assert.equal(missing.status, "error");
  assert.match(missing.error, /Claude service is missing/);
  await stop();
});

test("reopen: agents still on another account than they would get now are opened again", async () => {
  const { h, stop } = start();
  await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "r1" }) });
  await h.runHook("agent.open.before", { request: claudeOpen({ agentId: "r2", workspaceId: "ws-b" }) });
  h.setClaudeSettings({ projectAccounts: { "prj-b": "b" } });
  await settle();
  const status = await h.rpc("agent-vault.claude.status", {});
  assert.deepEqual(
    status.agents.map((a: any) => [a.id, a.account, a.expected]),
    [
      ["r1", "a", "a"],
      ["r2", "a", "b"],
    ],
  );
  assert.deepEqual(await h.rpc("agent-vault.claude.reopen", {}), { reopened: 1, failed: 0 });
  assert.deepEqual(h.reloaded, ["r2"]);
  await stop();
});

test("a round of checks runs at start when checks are on, one request per account", async () => {
  const { h, stop } = start({ probe: true });
  await settle(200);
  assert.deepEqual(gateway.seen.map((s) => s.path).sort(), ["/account/a/v1/messages", "/account/b/v1/messages"]);
  assert.ok(h);
  await stop();
});
