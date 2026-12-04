import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlugin } from "../server/plugin";
import { timeoutSignal } from "../server/signal";
import { InfisicalClient, InfisicalError, forgetRefusedLogins } from "../server/infisical";
import { CLIENT_ID, CLIENT_SECRET, MockInfisical, PROJECT_ID } from "./mock-infisical";
import { createHarness, nth, openRequest, settle } from "./harness";

let mock: MockInfisical;

before(async () => {
  mock = await new MockInfisical().start();
});
after(async () => {
  await mock.stop();
});
beforeEach(() => {
  forgetRefusedLogins();
  mock.services = [
    { name: "test-a", hostPattern: "httpbin.org", bundles: ["bundle-a"] },
    { name: "test-a2", hostPattern: "httpbin.org", bundles: ["bundle-b"] },
    { name: "test-b", hostPattern: "postman-echo.com", bundles: ["bundle-b"] },
  ];
  mock.sessions = [];
  mock.calls = [];
  mock.delays = {};
  mock.failAll = null;
  mock.loginEcho = false;
  mock.now = Date.now;
});

function start(settings: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const h = createHarness({ infisicalUrl: mock.url, ...settings });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  h.workspaces.set("ws-a2", { id: "ws-a2", projectId: "prj-a", projectDisplayName: "Alpha" });
  h.workspaces.set("ws-b", { id: "ws-b", projectId: "prj-b", projectDisplayName: "Beta" });
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir: join(h.dir, "data"),
    ...extra,
  });
  return { h, stop, logs };
}

function tokenOf(env: Record<string, string>): string {
  const token = /x-agent-vault:([^@]+)@/.exec(env.AGENT_VAULT_PROXY ?? "")?.[1];
  assert.ok(token, "AGENT_VAULT_PROXY carries a token");
  return token;
}

test("client: pagination, relogin on 401, errors carry Infisical's code but no secret", async () => {
  mock.services = Array.from({ length: 230 }, (_, i) => ({ name: `svc-${String(i).padStart(3, "0")}`, hostPattern: `h${i}.example` }));
  const client = new InfisicalClient({
    baseUrl: mock.url,
    projectId: PROJECT_ID,
    readClientId: async () => CLIENT_ID,
    readClientSecret: async () => CLIENT_SECRET,
  });
  const all = await client.listServices();
  assert.equal(all.length, 230);
  assert.equal(mock.loginCount > 0, true);
  const logins = mock.loginCount;
  mock.expireAccessTokens();
  await client.listServices();
  assert.equal(mock.loginCount, logins + 1);
  const err = await client
    .createSession({ services: ["nope"], ttl: "1h", label: "x", metadata: {} })
    .catch((e) => e);
  assert.ok(err instanceof InfisicalError);
  assert.equal(err.code, "ServiceNotGranted");
  const bad = new InfisicalClient({
    baseUrl: mock.url,
    projectId: PROJECT_ID,
    readClientId: async () => CLIENT_ID,
    readClientSecret: async () => "wrong-" + CLIENT_SECRET,
  });
  const loginErr = await bad.listServices().catch((e) => e);
  assert.match(loginErr.message, /Invalid credentials/);
  assert.ok(!loginErr.message.includes(CLIENT_SECRET));
});

test("client: unreachable Infisical gives a readable error", async () => {
  const client = new InfisicalClient({
    baseUrl: "http://127.0.0.1:1",
    projectId: PROJECT_ID,
    readClientId: async () => CLIENT_ID,
    readClientSecret: async () => CLIENT_SECRET,
  });
  const err = await client.listServices().catch((e) => e);
  assert.match(err.message, /not reachable/);
});

test("agent open gets a session for exactly the project's services; reuse gives identical env", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["test-a", "test-b"], "prj-b": [] } });
  await settle();
  const out = await h.runHook("agent.open.before", { request: openRequest({ env: { OTHER: "1" } }) });
  assert.ok(out, "hook returned a request");
  assert.equal(out.env.OTHER, "1");
  assert.match(out.env.AGENT_VAULT_PROXY, /^http:\/\/x-agent-vault:agv_[^@]+@vault\.internal:17323$/);
  assert.equal(out.env.AGENT_VAULT_CA_FILE, "/etc/agent-vault/ca.pem");
  assert.equal(mock.sessions.length, 1);
  const s = nth(mock.sessions, 0);
  assert.deepEqual(s.services.sort(), ["test-a", "test-b"]);
  assert.equal(s.metadata.app, "paseo");
  assert.equal(s.metadata["paseo-host"], "testhost-1234");
  assert.equal(s.metadata["paseo-project"], "prj-a");
  assert.equal(s.metadata["paseo-project-name"], "Alpha");
  assert.equal(s.label, "paseo Alpha");
  assert.equal(tokenOf(out.env), s.token);

  const again = await h.runHook("agent.open.before", { request: openRequest({ agentId: "agent-2", workspaceId: "ws-a2", env: { OTHER: "1" } }) });
  assert.deepEqual(again.env, out.env, "same session, same variables");
  const term = await h.runHook("terminal.create.before", { request: { workspaceId: "ws-a", cwd: "/", source: "client", name: null, command: null, args: [], input: null, env: {} } });
  assert.equal(tokenOf(term.env), s.token);
  const cmd = await h.runHook("command.run.before", { request: { workspaceId: "ws-a", cwd: "/", purpose: "setup", command: "true", env: { PASEO_BRANCH_NAME: "x" } } });
  assert.equal(cmd.env.PASEO_BRANCH_NAME, "x");
  assert.equal(mock.sessions.length, 1, "one session per project");

  const none = await h.runHook("agent.open.before", { request: openRequest({ agentId: "agent-b", workspaceId: "ws-b" }) });
  assert.equal(none, undefined, "empty assignment: nothing added");
  await stop();
});

test("no workspace, history opens and untrusted workspaces get nothing", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ workspaceId: null }) }), undefined);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ purpose: "history" }) }), undefined);
  assert.equal(await h.runHook("command.run.before", { request: { workspaceId: null, cwd: "/", purpose: "teardown", command: "x", env: {} } }), undefined);
  h.workspaces.set("ws-fork", { id: "ws-fork", projectId: "prj-a", projectDisplayName: "Alpha" });
  await h.runHook("workspace.create.after", { workspace: { id: "ws-fork", projectId: "prj-a", cwd: "/", name: null, archivedAt: null, untrusted: true, metadata: {} } });
  assert.deepEqual(h.metadataWrites, [{ id: "ws-fork", patch: { "agent-vault.untrusted": true } }]);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), undefined);
  assert.equal(mock.sessions.length, 0);
  await stop();
});

test("untrusted marker survives a plugin restart through workspace metadata", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle();
  h.workspaces.set("ws-fork", { id: "ws-fork", projectId: "prj-a", projectDisplayName: "Alpha", metadata: { "agent-vault.untrusted": true } });
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), undefined);
  await stop();
});

test("dropped services are filtered and reported; conflicts are refused", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["gone", "test-b"], "prj-b": ["test-a", "test-a2"] } });
  await settle();
  const out = await h.runHook("agent.open.before", { request: openRequest() });
  assert.deepEqual(nth(mock.sessions, 0).services, ["test-b"]);
  assert.ok(out.env.AGENT_VAULT_PROXY);
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.deepEqual(status.dropped, ["gone"]);
  assert.deepEqual(status.usable, ["test-b"]);
  assert.ok(status.session.expiresAt);

  const conflicted = await h.runHook("agent.open.before", { request: openRequest({ agentId: "b1", workspaceId: "ws-b" }) });
  assert.equal(conflicted, undefined, "start without services");
  const sb = await h.rpc("agent-vault.status", { projectId: "prj-b" });
  assert.equal(sb.conflicts.length, 1);
  assert.match(sb.lastError.message, /both cover httpbin\.org:443/);
  assert.equal(mock.sessions.length, 1);
  await stop();
});

test("block mode refuses the launch with a clear message", async () => {
  const { h, stop } = start({ onFailure: "block", defaultServices: ["test-b"] });
  await settle();
  mock.failAll = 503;
  await assert.rejects(h.runHook("agent.open.before", { request: openRequest() }), /^Error: Agent Vault: Cannot read the service catalog/);
  mock.failAll = null;
  await stop();
});

test("slow Infisical: hook gives up after its budget, later starts reuse the late session", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] }, { hookBudgetMs: 300 });
  await settle();
  mock.delays = { "/api/v1/agent-vault/sessions": 600 };
  const t0 = Date.now();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.ok(Date.now() - t0 < 550);
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.match(status.lastError.message, /did not answer/);
  await settle(500);
  mock.delays = {};
  const out = await h.runHook("agent.open.before", { request: openRequest() });
  assert.ok(out);
  assert.equal(mock.sessions.length, 1, "the late session was kept and reused");
  await stop();
});

test("concurrent starts in one project share one fetch", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle();
  mock.delays = { "/api/v1/agent-vault/sessions": 100 };
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => h.runHook("agent.open.before", { request: openRequest({ agentId: `a${i}` }) })),
  );
  assert.equal(mock.sessions.length, 1);
  assert.ok(results.every((r) => r.env.AGENT_VAULT_PROXY === results[0].env.AGENT_VAULT_PROXY));
  await stop();
});

test("renewal after half the lifetime; old session stays until it expires", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ defaultServices: ["test-b"], sessionTtlHours: 24 }, { now: () => now });
  await settle();
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  now += 11 * 3_600_000;
  const same = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  assert.deepEqual(same.env, first.env);
  now += 2 * 3_600_000;
  const stillOld = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a3" }) });
  assert.deepEqual(stillOld.env, first.env, "the valid session serves while the renewal runs");
  await settle(100);
  const renewed = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a4" }) });
  assert.notEqual(tokenOf(renewed.env), tokenOf(first.env));
  assert.equal(mock.sessions.length, 2);
  assert.equal(nth(mock.sessions, 0).revokedAt, null, "the older session is not revoked");
  let status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(status.restartNeeded, null);
  now += 12 * 3_600_000; // the first session has expired by now
  status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.deepEqual(status.restartNeeded && status.restartNeeded.agents, 3);
  await stop();
});

test("changing the assignment revokes, flags restart, and the next start gets the new services", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["test-a"], "prj-b": ["test-b"] } });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a1" }) });
  await h.runHook("terminal.create.before", { request: { workspaceId: "ws-a", cwd: "/", source: "client", name: null, command: null, args: [], input: null, env: {} } });
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "b1", workspaceId: "ws-b" }) });
  assert.equal(mock.activeSessions().length, 2);

  h.setSettings({ assignments: { "prj-a": ["test-a", "test-b"], "prj-b": ["test-b"] } });
  await settle(150);
  const sa = mock.sessions.find((s) => s.metadata["paseo-project"] === "prj-a")!;
  const sb = mock.sessions.find((s) => s.metadata["paseo-project"] === "prj-b")!;
  assert.ok(sa.revokedAt, "project A's session revoked");
  assert.equal(sb.revokedAt, null, "project B untouched");
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.deepEqual(status.restartNeeded, { agents: 1, terminals: 1, reason: "the assigned services changed" });

  const restart = await h.rpc("agent-vault.restart", { projectId: "prj-a" });
  assert.deepEqual(restart, { reloaded: 1, failed: 0 });
  assert.deepEqual(h.reloaded, ["a1"]);
  // Paseo reruns the open hook on reload:
  const reopened = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a1", reason: "refresh" }) });
  const latest = nth(mock.sessions, -1);
  assert.deepEqual(latest.services.sort(), ["test-a", "test-b"]);
  assert.equal(tokenOf(reopened.env), latest.token);
  const after = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(after.restartNeeded, null);
  await stop();
});

test("default services apply to projects without an entry; changing defaults revokes them", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"], assignments: { "prj-b": ["test-b"] } });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "b", workspaceId: "ws-b" }) });
  h.setSettings({ defaultServices: ["test-a"] });
  await settle(150);
  assert.ok(mock.sessions.find((s) => s.metadata["paseo-project"] === "prj-a")!.revokedAt);
  assert.equal(mock.sessions.find((s) => s.metadata["paseo-project"] === "prj-b")!.revokedAt, null);
  await stop();
});

test("revoke button, stop and leftover cleanup", async () => {
  // A session left by an earlier, hard-killed run of this host, and one from another host.
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  await client.createSession({ services: ["test-b"], ttl: "24h", label: "old", metadata: { app: "paseo", "paseo-host": "testhost-1234" } });
  await client.createSession({ services: ["test-b"], ttl: "24h", label: "other", metadata: { app: "paseo", "paseo-host": "otherhost" } });
  const { h, stop, logs } = start({ defaultServices: ["test-b"] });
  await settle(200);
  assert.ok(nth(mock.sessions, 0).revokedAt, "own leftover revoked");
  assert.equal(nth(mock.sessions, 1).revokedAt, null, "other host's session kept");
  assert.ok(logs.some((l) => /left over/.test(l)));

  await h.runHook("agent.open.before", { request: openRequest() });
  const r = await h.rpc("agent-vault.revoke", { projectId: "prj-a" });
  assert.deepEqual(r, { revoked: 1, failed: 0 });
  assert.ok(nth(mock.sessions, 2).revokedAt);
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "x" }) });
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "y", workspaceId: "ws-b" }) });
  assert.equal(mock.activeSessions().length, 3);
  await stop();
  assert.equal(mock.activeSessions().length, 1, "only the other host's session is left");
  assert.equal(h.hookCount("agent.open.before"), 0);
});

test("changing the connection revokes everything with the old one", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  h.setSettings({ projectId: "11111111-0000-4000-8000-000000000000" });
  await settle(150);
  assert.ok(nth(mock.sessions, 0).revokedAt);
  await stop();
});

test("unconfigured plugin stays out of the way", async () => {
  const { h, stop } = start({ projectId: "" , defaultServices: ["test-b"] });
  await settle();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  const cat = await h.rpc("agent-vault.catalog", {});
  assert.ok(cat.configProblems.some((p: string) => /project ID/.test(p)));
  await stop();
});

test("catalog rpc lists only http and mcp services", async () => {
  mock.services.push({ name: "db", type: "postgres", hostPattern: "" }, { name: "tools", type: "mcp", hostPattern: "mcp.example" });
  const { h, stop } = start();
  await settle();
  const cat = await h.rpc("agent-vault.catalog", { refresh: true });
  assert.deepEqual(cat.services.map((s: { name: string }) => s.name), ["test-a", "test-a2", "test-b", "tools"]);
  assert.equal(cat.error, null);
  assert.deepEqual(cat.configProblems, []);
  assert.equal(cat.hostId, "testhost-1234");
  await stop();
});

test("no token in logs, status or settings", async () => {
  const { h, stop, logs } = start({ defaultServices: ["test-b"] });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  mock.failAll = 500;
  await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) });
  mock.failAll = null;
  const token = nth(mock.sessions, 0).token;
  const status = JSON.stringify(await h.rpc("agent-vault.status", { projectId: "prj-a" }));
  const catalog = JSON.stringify(await h.rpc("agent-vault.catalog", {}));
  for (const text of [logs.join("\n"), status, catalog, JSON.stringify(h.settings())]) {
    assert.ok(!text.includes(token), "token leaked");
    assert.ok(!text.includes(CLIENT_SECRET), "client secret leaked");
  }
  await stop();
});

test("source never logs request or response objects whole", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) files.push(p);
    }
  };
  for (const dir of ["server", "shared", "client"]) walk(join(import.meta.dirname, "..", dir));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/console\.(log|error|warn|info)\([^)]*\b(request|response|session|body|env)\b/.test(text), file);
  }
});

test("a hook right after start waits for the settings instead of skipping the session", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  const out = await h.runHook("agent.open.before", { request: openRequest({ reason: "refresh" }) });
  assert.ok(out && out.env.AGENT_VAULT_PROXY, "env set on the first call");
  await stop();
});

test("review: a session fetched while leftovers are listed is not revoked", async () => {
  mock.delays = { "/api/v1/agent-vault/sessions": 150 };
  const { h, stop } = start({ defaultServices: ["test-b"] });
  // The list (GET) and the create (POST) share the delayed prefix; the hook runs during the list.
  const out = await h.runHook("agent.open.before", { request: openRequest() });
  await settle(400);
  const ours = mock.sessions.find((s) => out.env.AGENT_VAULT_PROXY.includes(encodeURIComponent(s.token)))!;
  assert.equal(ours.revokedAt, null);
  await stop();
});

test("review: renewal does not hold up a launch while the current session is valid", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ defaultServices: ["test-b"] }, { now: () => now, hookBudgetMs: 300 });
  await settle();
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  now += 13 * 3_600_000;
  mock.delays = { "/api/v1/agent-vault/sessions": 1000 };
  const t0 = Date.now();
  const second = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  assert.ok(Date.now() - t0 < 250, "returned without waiting for the renewal");
  assert.deepEqual(second.env, first.env);
  await settle(1200);
  mock.delays = {};
  const third = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a3" }) });
  assert.notEqual(third.env.AGENT_VAULT_PROXY, first.env.AGENT_VAULT_PROXY, "the renewed session is used next");
  await stop();
});

test("review: a missing proxy URL does not block projects without services", async () => {
  const { h, stop } = start({ proxyUrl: "", onFailure: "block", assignments: { "prj-b": ["test-b"] } });
  await settle();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  await assert.rejects(
    h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) }),
    /proxy URL/,
  );
  await stop();
});

test("review: a service granted again joins the next session", async () => {
  const { h, stop } = start({ defaultServices: ["test-b", "test-c"] });
  await settle();
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  assert.deepEqual(nth(mock.sessions, 0).services, ["test-b"]);
  mock.services.push({ name: "test-c", hostPattern: "example.org" });
  await h.rpc("agent-vault.catalog", { refresh: true });
  const second = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  assert.deepEqual(second.env, first.env, "the current session serves this launch");
  await settle(100);
  const third = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a3" }) });
  assert.notDeepEqual(third.env, first.env);
  assert.deepEqual(nth(mock.sessions, 1).services.sort(), ["test-b", "test-c"]);
  await stop();
});

test("review: project names are cleaned before they reach Infisical", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  h.workspaces.set("ws-emoji", { id: "ws-emoji", projectId: "prj-e", projectDisplayName: "👩‍💻\tTools " });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-emoji" }) });
  const s = nth(mock.sessions, 0);
  assert.equal(s.metadata["paseo-project-name"], "👩 💻 Tools");
  assert.equal(s.label, "paseo 👩 💻 Tools");
  await stop();
});

test("review: Git goes through the proxy only for hosts in the session", async () => {
  const { h, stop } = start({
    gitUrls: ["https://httpbin.org/", "https://postman-echo.com/org/"],
    assignments: { "prj-a": ["test-a"], "prj-b": ["test-b"] },
  });
  await settle();
  const a = await h.runHook("agent.open.before", { request: openRequest() });
  assert.equal(a.env.GIT_CONFIG_COUNT, "3");
  assert.equal(a.env.GIT_CONFIG_KEY_0, "http.https://httpbin.org/.proxy");
  const b = await h.runHook("agent.open.before", { request: openRequest({ agentId: "b", workspaceId: "ws-b" }) });
  assert.equal(b.env.GIT_CONFIG_KEY_0, "http.https://postman-echo.com/org/.proxy");
  await stop();
});

test("review: an untrusted workspace can be allowed from the panel", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle();
  h.workspaces.set("ws-fork", { id: "ws-fork", projectId: "prj-a", projectDisplayName: "Alpha" });
  await h.runHook("workspace.create.after", { workspace: { id: "ws-fork", projectId: "prj-a", cwd: "/", name: null, archivedAt: null, untrusted: true, metadata: {} } });
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), undefined);
  await h.rpc("agent-vault.trust", { workspaceId: "ws-fork" });
  assert.equal(h.workspaces.get("ws-fork")!.metadata!["agent-vault.untrusted"], null);
  const out = await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) });
  assert.ok(out.env.AGENT_VAULT_PROXY);
  await stop();
});

test("review: revoke count covers only the project's own sessions", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["test-b"], "prj-b": ["test-b"] } });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "b", workspaceId: "ws-b" }) });
  mock.failAll = 500;
  const failed = await h.rpc("agent-vault.revoke", { projectId: "prj-b" });
  assert.deepEqual(failed, { revoked: 0, failed: 1 });
  mock.failAll = null;
  const ok = await h.rpc("agent-vault.revoke", { projectId: "prj-a" });
  assert.deepEqual(ok, { revoked: 1, failed: 0 });
  await stop();
});

test("bundles: a whole bundle gets its services and follows the bundle", async () => {
  const { h, stop } = start({ assignments: { "prj-b": ["bundle:bundle-b"] } });
  const open = async () => (await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) })).env;
  await open();
  assert.deepEqual(nth(mock.activeSessions(), 0).services.sort(), ["test-a2", "test-b"]);

  // The bundle gains a service in Infisical: the next start after a catalog read gets it.
  mock.services.push({ name: "test-c", hostPattern: "example.org", bundles: ["bundle-b"] });
  await h.rpc("agent-vault.catalog", { refresh: true });
  await open();
  await settle(100);
  const env = await open();
  const token = tokenOf(env);
  const session = mock.sessions.find((s) => s.token === token)!;
  assert.deepEqual(session.services.sort(), ["test-a2", "test-b", "test-c"]);
  await stop();
});

test("bundles: a bundle no longer granted is reported as dropped", async () => {
  const { h, stop } = start({ assignments: { "prj-b": ["bundle:gone", "test-b"] } });
  await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) });
  const status = await h.rpc("agent-vault.status", { projectId: "prj-b" });
  assert.deepEqual(status.dropped, ["bundle:gone"]);
  assert.deepEqual(status.usable, ["test-b"]);
  assert.deepEqual(nth(mock.activeSessions(), 0).services, ["test-b"]);
  await stop();
});

test("review: a service added to a whole bundle that clashes does not block the project", async () => {
  const { h, stop } = start({ assignments: { "prj-b": ["bundle:bundle-a", "test-b"] } });
  const open = async () => (await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) })).env;
  await open();
  mock.services.push({ name: "test-b2", hostPattern: "postman-echo.com", bundles: ["bundle-a"] });
  await h.rpc("agent-vault.catalog", { refresh: true });
  await open();
  await settle(100);
  const env = await open();
  const session = mock.sessions.find((s) => s.token === tokenOf(env))!;
  assert.deepEqual(session.services.sort(), ["test-a", "test-b"]);
  const status = await h.rpc("agent-vault.status", { projectId: "prj-b" });
  assert.equal(status.lastError, null);
  assert.match(status.conflicts.join(" "), /test-b2 \(bundle bundle-a\) is left out/);
  await stop();
});

test("review: writing the same services as a whole bundle keeps the session", async () => {
  const { h, stop } = start({ assignments: { "prj-b": ["test-a2", "test-b"] } });
  const open = async () => (await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-b" }) })).env;
  const first = await open();
  await h.rpc("agent-vault.catalog", {});
  h.setSettings({ assignments: { "prj-b": ["bundle:bundle-b"] } });
  await settle(100);
  assert.equal(mock.activeSessions().length, 1, "not revoked");
  const second = await open();
  assert.deepEqual(second, first, "same session, same variables");
  const status = await h.rpc("agent-vault.status", { projectId: "prj-b" });
  assert.equal(status.restartNeeded, null);
  await stop();
});

test("hardening: an untrusted workspace stays blocked after a restart even when the metadata write failed", async () => {
  const first = start({ defaultServices: ["test-b"] });
  await settle();
  const ref = first.h.paseo.workspaces.ref;
  first.h.paseo.workspaces.ref = (id: string) => ({ ...ref(id), setMetadata: async () => { throw new Error("no metadata"); } });
  first.h.workspaces.set("ws-fork", { id: "ws-fork", projectId: "prj-a", projectDisplayName: "Alpha" });
  await first.h.runHook("workspace.create.after", { workspace: { id: "ws-fork", projectId: "prj-a", cwd: "/", name: null, archivedAt: null, untrusted: true, metadata: {} } });
  await first.stop();
  first.h.paseo.workspaces.ref = ref;

  // A new run with the same data folder and no metadata on the workspace.
  const again = createPlugin(first.h.server, { hostId: "testhost-1234", daemonEnv: {}, log: () => {}, pruneIntervalMs: 60_000, dataDir: join(first.h.dir, "data") });
  await settle();
  assert.equal(await first.h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), undefined);
  assert.equal(mock.activeSessions().length, 0);
  await first.h.rpc("agent-vault.trust", { workspaceId: "ws-fork" });
  assert.ok(await first.h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), "allowed again");
  await again();
});

test("hardening: a proxy change during a start: that start keeps one snapshot, the next gets the new proxy", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle(200);
  mock.delays = { "/api/v1/agent-vault/sessions": 150 };
  const pending = h.runHook("agent.open.before", { request: openRequest() });
  await settle(30);
  h.setSettings({ proxyUrl: "http://other-proxy.internal:17323" });
  const out = await pending;
  // Token and proxy come from the settings the session was fetched with.
  assert.match(out.env.AGENT_VAULT_PROXY, /@vault\.internal:17323$/);
  const next = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  assert.match(next.env.AGENT_VAULT_PROXY, /@other-proxy\.internal:17323$/);
  assert.equal(tokenOf(next.env), tokenOf(out.env), "same session");
  await stop();
});

test("hardening: a revoke waits for a session being fetched and revokes it too", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle(200);
  mock.delays = { "/api/v1/agent-vault/sessions": 150 };
  const pending = h.runHook("agent.open.before", { request: openRequest() });
  await settle(30);
  const r = await h.rpc("agent-vault.revoke", { projectId: "prj-a" });
  assert.deepEqual(r, { revoked: 1, failed: 0 });
  assert.equal(mock.activeSessions().length, 0, "revoked by the time the revoke answers");
  assert.ok(await pending, "the start that was under way finished first");
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(status.restartNeeded?.agents, 1, "and its agent needs a restart");
  mock.delays = {};
  assert.ok(await h.runHook("agent.open.before", { request: openRequest({ agentId: "later" }) }));
  await stop();
});

test("hardening: a session fetched while the plugin stops is revoked", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle(200);
  mock.delays = { "/api/v1/agent-vault/sessions": 150 };
  const pending = h.runHook("agent.open.before", { request: openRequest() });
  await settle(30);
  await stop();
  await pending;
  await settle(300);
  assert.equal(mock.activeSessions().length, 0);
});

test("hardening: a session holding a service taken out of the bundle is not handed out again", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["bundle:bundle-b"] } });
  await settle(200);
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  assert.deepEqual(nth(mock.sessions, 0).services.sort(), ["test-a2", "test-b"]);
  // test-b leaves bundle-b but stays granted through bundle-a.
  mock.services = mock.services.map((s) => (s.name === "test-b" ? { ...s, bundles: ["bundle-a"] } : s));
  await h.rpc("agent-vault.catalog", { refresh: true });
  const next = await h.runHook("agent.open.before", { request: openRequest({ agentId: "agent-2" }) });
  assert.notEqual(tokenOf(next.env), tokenOf(first.env));
  await settle(100);
  assert.ok(nth(mock.sessions, 0).revokedAt, "the wider session was revoked");
  assert.deepEqual(nth(mock.sessions, 1).services, ["test-a2"]);
  await stop();
});

test("hardening: leftovers are looked for again after Infisical was down at start", async () => {
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  await client.createSession({ services: ["test-b"], ttl: "24h", label: "old", metadata: { app: "paseo", "paseo-host": "testhost-1234" } });
  mock.failAll = 503;
  let clock = Date.now();
  const { stop, logs } = start({ defaultServices: ["test-b"] }, { now: () => clock, pruneIntervalMs: 20 });
  await settle(150);
  assert.ok(logs.some((l) => /could not check for leftover/.test(l)));
  assert.equal(nth(mock.sessions, 0).revokedAt, null);
  mock.failAll = null;
  clock += 6 * 60_000;
  await settle(200);
  assert.ok(nth(mock.sessions, 0).revokedAt, "revoked on the retry");
  await stop();
});

test("hardening: a login error that repeats the request does not carry the secret", async () => {
  mock.loginEcho = true;
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  await assert.rejects(client.checkLogin(), (error: Error) => {
    assert.ok(!error.message.includes(CLIENT_SECRET));
    assert.match(error.message, /\*\*\*/);
    return true;
  });
});

test("review 2: a start during a connection change waits and gets a session of the new connection", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle(200);
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  // Revoking is slow, fetching a session quick.
  mock.delays = { "/api/v1/agent-vault/sessions/": 300, "/api/v1/agent-vault/sessions": 20 };
  // The same file under another path: a connection change.
  h.setSettings({ clientSecretFile: `${h.dir}/./client-secret` });
  await settle(30);
  const during = await h.runHook("agent.open.before", { request: openRequest({ agentId: "during" }) });
  assert.notEqual(tokenOf(during.env), tokenOf(first.env));
  const old = mock.sessions.find((s) => s.token === tokenOf(first.env))!;
  const made = mock.sessions.find((s) => s.token === tokenOf(during.env))!;
  assert.ok(old.revokedAt, "the old connection's session was revoked before the start went on");
  assert.ok(Date.parse(made.createdAt) >= Date.parse(old.revokedAt!), "the new session came after");
  mock.delays = {};
  assert.deepEqual(mock.activeSessions().map((s) => s.id), [made.id]);
  await stop();
});

test("review 2: a replaced client does not log in again", async () => {
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  client.retire();
  await assert.rejects(client.revokeSession("x"), /replaced/);
  assert.equal(mock.calls.filter((c) => c.path.includes("login")).length, 0);
});

test("review 2: a wider older session is revoked too, not only the current one", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ assignments: { "prj-a": ["bundle:bundle-b"] }, sessionTtlHours: 24 }, { now: () => now });
  await settle(200);
  await h.runHook("agent.open.before", { request: openRequest() });
  now += 13 * 3_600_000;
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  await settle(100);
  assert.equal(mock.activeSessions().length, 2, "renewed; the older session still runs");
  mock.services = mock.services.map((s) => (s.name === "test-b" ? { ...s, bundles: ["bundle-a"] } : s));
  await h.rpc("agent-vault.catalog", { refresh: true });
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a3" }) });
  await settle(100);
  assert.deepEqual(mock.activeSessions().map((s) => s.services), [["test-a2"]]);
  await stop();
});

test("review 2: a session fetched while the catalog takes a service out is revoked and not handed out again", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["bundle:bundle-b"] } });
  await settle(200);
  await h.rpc("agent-vault.catalog", {});
  mock.delays = { "/api/v1/agent-vault/sessions": 150 };
  const pending = h.runHook("agent.open.before", { request: openRequest() });
  await settle(30);
  mock.services = mock.services.map((s) => (s.name === "test-b" ? { ...s, bundles: ["bundle-a"] } : s));
  await h.rpc("agent-vault.catalog", { refresh: true });
  // The start began before the refresh and finishes with what it fetched.
  const first = await pending;
  await settle(300);
  assert.equal(mock.activeSessions().length, 0, "the wider session was revoked after the read");
  mock.delays = {};
  const next = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  assert.notEqual(tokenOf(next.env), tokenOf(first.env));
  assert.deepEqual(mock.activeSessions().map((s) => s.services), [["test-a2"]]);
  await stop();
});

test("review 2: an unreadable list of untrusted workspaces blocks sessions until it can be read", async () => {
  const { h, stop } = start({ defaultServices: ["test-b"] });
  await settle(200);
  const file = join(h.dir, "data", "untrusted.json");
  mkdirSync(join(h.dir, "data"), { recursive: true });
  writeFileSync(file, "{broken");
  const again = createPlugin(h.server, { hostId: "testhost-1234", daemonEnv: {}, log: () => {}, pruneIntervalMs: 60_000, dataDir: join(h.dir, "data") });
  await stop();
  await settle(100);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.equal(mock.activeSessions().length, 0);
  writeFileSync(file, '["ws-fork"]\n');
  assert.ok(await h.runHook("agent.open.before", { request: openRequest() }), "readable again");
  h.workspaces.set("ws-fork", { id: "ws-fork", projectId: "prj-a", projectDisplayName: "Alpha" });
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ workspaceId: "ws-fork" }) }), undefined);
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a", workspaceId: "ws-fork" });
  assert.equal(status.untrusted, true, "the panel learns of the block");
  await again();
});

test("review 2: a change during the first settings read is not undone by that read", async () => {
  const h = createHarness({ infisicalUrl: mock.url, defaultServices: ["test-b"] });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  const register = h.server.registerSettings.bind(h.server);
  (h.server as any).registerSettings = (definition: any) => {
    const handle = register(definition);
    return { ...handle, read: async () => { const s = await handle.read(); await settle(100); return s; } };
  };
  const stop = createPlugin(h.server, { hostId: "testhost-1234", daemonEnv: {}, log: () => {}, pruneIntervalMs: 60_000, dataDir: join(h.dir, "data") });
  await settle(20);
  h.setSettings({ defaultServices: [] });
  await settle(250);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.equal(mock.sessions.length, 0);
  await stop();
});

test("review 2: a session request without an answer is looked for later", async () => {
  let clock = Date.now();
  const { h, stop } = start({ defaultServices: ["test-b"] }, { now: () => clock, pruneIntervalMs: 20 });
  await settle(200);
  // The session Infisical created although the answer was lost.
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  await client.createSession({ services: ["test-b"], ttl: "24h", label: "lost", metadata: { app: "paseo", "paseo-host": "testhost-1234" } });
  await h.rpc("agent-vault.catalog", {});
  mock.failAll = 503;
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  mock.failAll = null;
  await settle(100);
  assert.equal(nth(mock.sessions, 0).revokedAt, null, "not at once");
  clock += 6 * 60_000;
  await settle(200);
  assert.ok(nth(mock.sessions, 0).revokedAt, "revoked by the later check");
  await stop();
});

test("review 2: a long echoed secret does not leak in part", async () => {
  mock.loginEcho = true;
  const secret = Array.from({ length: 60 }, (_, i) => `s${i}x`.padEnd(10, "q")).join("");
  const client = new InfisicalClient({ baseUrl: mock.url, projectId: PROJECT_ID, readClientId: async () => CLIENT_ID, readClientSecret: async () => secret });
  await assert.rejects(client.checkLogin(), (error: Error) => {
    assert.ok(!error.message.includes(secret.slice(0, 20)), error.message);
    return true;
  });
});

test("review 3: waiting for the first settings load counts toward the start's time limit", async () => {
  const h = createHarness({ infisicalUrl: mock.url, defaultServices: ["test-b"] });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  // The first settings read and the workspace lookup take 300 ms each; the limit is 400 ms.
  const register = h.server.registerSettings.bind(h.server);
  (h.server as any).registerSettings = (definition: any) => {
    const handle = register(definition);
    let first = true;
    return {
      ...handle,
      read: async () => {
        if (first) {
          first = false;
          await settle(300);
        }
        return handle.read();
      },
    };
  };
  const ref = h.paseo.workspaces.ref;
  (h.paseo.workspaces as any).ref = (id: string) => {
    const r = ref(id);
    return { ...r, refresh: async () => (await settle(300), r.refresh()) };
  };
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir: join(h.dir, "data"),
    hookBudgetMs: 400,
  });
  const t0 = Date.now();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.ok(Date.now() - t0 < 550, `took ${Date.now() - t0} ms`);
  assert.ok(logs.some((l) => /did not answer within/.test(l)));
  await settle(300);
  await stop();
});

test("review 3: a start that runs out of time during its workspace lookup does not stop renewals", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ defaultServices: ["test-b"], sessionTtlHours: 24 }, { now: () => now, hookBudgetMs: 200 });
  h.workspaces.set("ws-slow", { id: "ws-slow", projectId: "prj-a", projectDisplayName: "Alpha" });
  const ref = h.paseo.workspaces.ref;
  (h.paseo.workspaces as any).ref = (id: string) => {
    const r = ref(id);
    return id === "ws-slow" ? { ...r, refresh: async () => (await settle(400), r.refresh()) } : r;
  };
  await settle();
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  now += 13 * 3_600_000; // past half of the lifetime
  // Runs out of time while its workspace is looked up; the lookup ends later.
  assert.equal(await h.runHook("agent.open.before", { request: openRequest({ agentId: "slow", workspaceId: "ws-slow" }) }), undefined);
  await settle(400);
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  await settle(150);
  const renewed = await h.runHook("agent.open.before", { request: openRequest({ agentId: "a3" }) });
  assert.notEqual(tokenOf(renewed.env), tokenOf(first.env), "renewed");
  assert.equal(mock.sessions.length, 2);
  await stop();
});

test("review 3: a session Infisical gives fewer services is reported, not fetched again at every start", async () => {
  class Short extends InfisicalClient {
    override async createSession(input: Parameters<InfisicalClient["createSession"]>[0], signal?: AbortSignal) {
      const created = await super.createSession(input, signal);
      return { ...created, services: created.services.filter((n) => n !== "test-a") };
    }
  }
  const { h, stop, logs } = start(
    { assignments: { "prj-a": ["test-a", "test-b"] } },
    {
      createApi: (s: any) =>
        new Short({ baseUrl: s.infisicalUrl, projectId: s.projectId, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET }),
    },
  );
  await settle();
  const first = await h.runHook("agent.open.before", { request: openRequest() });
  for (const agentId of ["a2", "a3"]) {
    const next = await h.runHook("agent.open.before", { request: openRequest({ agentId }) });
    await settle(50);
    assert.equal(tokenOf(next.env), tokenOf(first.env));
  }
  assert.equal(mock.sessions.length, 1, "no new session for each start");
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.match(status.lastError.message, /left services out of the session: test-a/);
  assert.ok(logs.some((l) => /left services out/.test(l)));
  await stop();
});

test("review 3: an assignment changed and changed back does not revoke the sessions that fit", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ assignments: { "prj-a": ["test-b"] } }, { now: () => now });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a1" }) });
  now += 13 * 3_600_000; // past half: the next start queues a renewal
  mock.delays = { "/api/v1/agent-vault/sessions": 300 }; // the renewal keeps prj-a's turn busy
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) });
  h.setSettings({ assignments: { "prj-a": ["test-a"] } });
  await settle(30);
  h.setSettings({ assignments: { "prj-a": ["test-b"] } });
  await settle(30);
  const late = await h.runHook("agent.open.before", { request: openRequest({ agentId: "late" }) });
  await settle(500);
  mock.delays = {};
  await settle(200);
  const session = mock.sessions.find((s) => s.token === decodeURIComponent(tokenOf(late.env)))!;
  assert.equal(session.revokedAt, null, "the session of the start after the change back stays");
  assert.ok(mock.sessions.every((s) => s.revokedAt === null), "no session was revoked");
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(status.restartNeeded, null);
  await stop();
});

test("review 3: a connection change does not log in at the old Infisical with the credentials as they are now", async () => {
  const other = await new MockInfisical().start();
  try {
    other.services = mock.services;
    const loginsAtOld: string[] = [];
    const { h, stop, logs } = start(
      { defaultServices: ["test-b"] },
      {
        createApi: (s: any) =>
          new InfisicalClient({
            baseUrl: s.infisicalUrl,
            projectId: s.projectId,
            readClientId: async () => readFileSync(s.clientIdFile, "utf8").trim(),
            readClientSecret: async () => readFileSync(s.clientSecretFile, "utf8").trim(),
            fetch: (async (input: string, init: RequestInit) => {
              if (input.startsWith(mock.url) && input.endsWith("/universal-auth/login")) {
                loginsAtOld.push(JSON.parse(String(init.body)).clientId);
              }
              return fetch(input, init);
            }) as typeof fetch,
          }),
      },
    );
    await settle();
    await h.runHook("agent.open.before", { request: openRequest() });
    assert.equal(loginsAtOld.length, 1);
    mock.expireAccessTokens(); // the old client's access token is no longer accepted
    // The identity for the other Infisical goes into the files, then the settings point there.
    const NEW_ID = "99999999-8888-7777-6666-555555555555";
    writeFileSync(h.settings().clientIdFile, NEW_ID + "\n");
    writeFileSync(h.settings().clientSecretFile, "secret-for-the-other-infisical-xxxxxxxx\n");
    h.setSettings({ infisicalUrl: other.url });
    await settle(300);
    assert.deepEqual(loginsAtOld.slice(1), [], "no login at the old Infisical");
    assert.ok(logs.some((l) => /1 session\(s\) of the previous connection could not be revoked/.test(l)));
    await stop();
  } finally {
    await other.stop();
  }
});

test("review 3: a stop that runs out of time says so", async () => {
  const { h, stop, logs } = start(
    { defaultServices: ["test-b"] },
    {
      // The stop has 200 ms here instead of 1.8 s.
      timeLimit: (ms: number, purpose: string) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), purpose === "stop" ? 200 : ms);
        return { signal: controller.signal, clear: () => clearTimeout(timer) };
      },
    },
  );
  await settle();
  await h.rpc("agent-vault.catalog", { refresh: false });
  mock.delays = { "/api/v1/agent-vault/sessions": 500 };
  const launch = h.runHook("agent.open.before", { request: openRequest() });
  await settle(50);
  const t0 = Date.now();
  await stop();
  assert.ok(Date.now() - t0 < 400);
  assert.ok(logs.some((l) => /stop ran out of time before every session was revoked/.test(l)));
  await launch;
  await settle(100);
});

/** A client whose session requests reach Infisical but whose answers are lost when `lossy` says so. */
function lossyApi(s: any, options: { lossy: () => boolean; listDelayMs?: number }) {
  const real = new InfisicalClient({ baseUrl: s.infisicalUrl, projectId: s.projectId, readClientId: async () => CLIENT_ID, readClientSecret: async () => CLIENT_SECRET });
  return {
    listServices: (signal?: AbortSignal) => real.listServices(signal),
    revokeSession: (id: string, signal?: AbortSignal) => real.revokeSession(id, signal),
    retire: () => real.retire(),
    listOwnActiveSessions: async (metadata: Record<string, string>, signal?: AbortSignal) => {
      const list = await real.listOwnActiveSessions(metadata, signal);
      await settle(options.listDelayMs ?? 0);
      return list;
    },
    createSession: async (input: any, signal?: AbortSignal) => {
      const created = await real.createSession(input, signal);
      if (options.lossy()) throw new InfisicalError("Infisical did not answer in time", null, null);
      return created;
    },
  };
}

test("review 3: a session request without an answer during a check for leftovers is looked for later", async () => {
  let clock = Date.now();
  // The check for leftovers at start reads its list at once and gets the answer 300 ms later.
  const { h, stop } = start(
    { defaultServices: ["test-b"] },
    { now: () => clock, pruneIntervalMs: 20, createApi: (s: any) => lossyApi(s, { lossy: () => true, listDelayMs: 300 }) },
  );
  await settle(20);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.equal(mock.activeSessions().length, 1, "Infisical created the session");
  await settle(400); // the check ends
  clock += 6 * 60_000;
  await settle(500);
  clock += 6 * 60_000;
  await settle(500);
  assert.equal(mock.activeSessions().length, 0, "the later check revoked it");
  await stop();
});

test("review 3: a session request without an answer is looked for after a connection change", async () => {
  const other = await new MockInfisical().start();
  try {
    other.services = mock.services;
    let clock = Date.now();
    const { h, stop, logs } = start(
      { defaultServices: ["test-b"] },
      { now: () => clock, pruneIntervalMs: 20, createApi: (s: any) => lossyApi(s, { lossy: () => s.infisicalUrl === mock.url }) },
    );
    await settle(200);
    assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
    assert.equal(mock.activeSessions().length, 1, "Infisical created the session");
    h.setSettings({ infisicalUrl: other.url });
    await settle(200);
    for (let i = 0; i < 3; i++) {
      clock += 6 * 60_000;
      await settle(200);
    }
    assert.equal(mock.activeSessions().length, 0, "the old connection's client looked and revoked it");
    assert.ok(logs.some((l) => /revoked 1 session\(s\) left over/.test(l)));
    await stop();
  } finally {
    await other.stop();
  }
});

test("review 3: an old connection's check for leftovers that cannot log in says the sessions may stay", async () => {
  const other = await new MockInfisical().start();
  try {
    other.services = mock.services;
    let clock = Date.now();
    const { h, stop, logs } = start(
      { defaultServices: ["test-b"] },
      { now: () => clock, pruneIntervalMs: 20, createApi: (s: any) => lossyApi(s, { lossy: () => s.infisicalUrl === mock.url }) },
    );
    await settle(200);
    await h.runHook("agent.open.before", { request: openRequest() });
    h.setSettings({ infisicalUrl: other.url });
    await settle(200);
    mock.expireAccessTokens(); // the retired client's access token is no longer accepted
    clock += 6 * 60_000;
    await settle(200);
    assert.ok(logs.some((l) => /previous Infisical connection may have left active; they may stay active until they expire/.test(l)));
    const attempts = mock.calls.filter((c) => c.path.endsWith("/sessions") && c.path.includes("agent-vault")).length;
    clock += 6 * 60_000;
    await settle(200);
    assert.equal(mock.calls.filter((c) => c.path.endsWith("/sessions") && c.path.includes("agent-vault")).length, attempts, "not tried again");
    await stop();
  } finally {
    await other.stop();
  }
});

test("review 3: a panel revoke does not hold up starts in other projects", async () => {
  const { h, stop, logs } = start({ defaultServices: ["test-b"] }, { hookBudgetMs: 400 });
  await settle();
  assert.ok(await h.runHook("agent.open.before", { request: openRequest({ agentId: "b1", workspaceId: "ws-b" }) }));
  mock.delays = { "/api/v1/agent-vault/sessions": 1000 }; // Infisical hangs on prj-a's session request
  const a1 = h.runHook("agent.open.before", { request: openRequest({ agentId: "a1" }) });
  await settle(50);
  const t0 = Date.now();
  const revoke = h.rpc("agent-vault.revoke", { projectId: "prj-a" }).then((r: unknown) => ({ r, ms: Date.now() - t0 }));
  await settle(50);
  // prj-b has a valid session; it needs no Infisical call.
  const b2 = await h.runHook("agent.open.before", { request: openRequest({ agentId: "b2", workspaceId: "ws-b" }) });
  assert.ok(b2, `prj-b got no session: ${logs.filter((l) => l.includes("ws-b")).join("; ")}`);
  assert.equal(await a1, undefined, "prj-a's start ran out of time");
  const { r, ms } = await revoke;
  assert.ok(ms >= 800, "the revoke waited for prj-a's session request");
  assert.deepEqual(r, { revoked: 1, failed: 0 });
  mock.delays = {};
  assert.equal(mock.activeSessions().length, 1, "only prj-b's session is left");
  await stop();
});

test("review 3: a session Infisical still accepts is revoked although the plugin no longer uses it", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ defaultServices: ["test-b"], sessionTtlHours: 24 }, { now: () => now });
  await settle();
  await h.rpc("agent-vault.catalog", { refresh: false });
  // Infisical takes its time: it creates the session an hour after the plugin asked (on the mock's
  // clock), so its expiry is an hour later than the plugin's own count.
  mock.delays = { "/api/v1/agent-vault/sessions": 100 };
  const launch = h.runHook("agent.open.before", { request: openRequest() });
  await settle(50);
  now += 3_600_000;
  assert.ok(await launch);
  mock.delays = {};
  now += 24 * 3_600_000 - 30 * 60_000; // past the plugin's count, before Infisical's expiry
  await h.rpc("agent-vault.status", { projectId: "prj-a" }); // prunes
  assert.equal(mock.activeSessions().length, 1);
  await stop();
  assert.equal(mock.activeSessions().length, 0, "revoked at stop");
});

test("review 3: a stop held up past its time still revokes once the starts under way end", async () => {
  const { h, stop } = start(
    { defaultServices: ["test-b"] },
    {
      timeLimit: (ms: number, purpose: string) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), purpose === "stop" ? 200 : ms);
        return { signal: controller.signal, clear: () => clearTimeout(timer) };
      },
    },
  );
  await settle();
  await h.rpc("agent-vault.catalog", { refresh: false });
  mock.delays = { "/api/v1/agent-vault/sessions": 400 };
  const launch = h.runHook("agent.open.before", { request: openRequest() });
  await settle(50);
  await stop();
  mock.delays = {};
  assert.ok(await launch);
  await settle(200);
  assert.equal(mock.activeSessions().length, 0, "revoked once the start ended");
});

test("final review: a session kept for entries written another way is revoked when a service leaves the bundle", async () => {
  mock.services = [
    { name: "svc-one", hostPattern: "one.example", bundles: ["b"] },
    { name: "svc-two", hostPattern: "two.example", bundles: ["b", "c"] },
  ];
  const { h, stop, logs } = start({ assignments: { "prj-a": ["svc-one", "svc-two"] } });
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  const [first] = mock.activeSessions();
  assert.deepEqual(first?.services, ["svc-one", "svc-two"]);
  // The same services, written as the whole bundle: the session stays.
  h.setSettings({ assignments: { "prj-a": ["bundle:b"] } });
  await settle(150);
  assert.equal(first?.revokedAt, null, "kept: it has what the assignment reaches");
  // svc-two leaves bundle b; the panel reads the list again. No launch in between.
  mock.services = [
    { name: "svc-one", hostPattern: "one.example", bundles: ["b"] },
    { name: "svc-two", hostPattern: "two.example", bundles: ["c"] },
  ];
  await h.rpc("agent-vault.catalog", { refresh: true });
  await settle(150);
  assert.notEqual(first?.revokedAt, null, "the session holding svc-two is revoked");
  assert.ok(logs.some((l) => /a service left the assignment of project prj-a; revoked 1/.test(l)));
  await stop();
});

test("final review: an older session agents still use is checked against the assignment as it is now", async () => {
  let now = Date.now();
  mock.now = () => now;
  mock.services = [
    { name: "svc-one", hostPattern: "one.example", bundles: ["b"] },
    { name: "svc-two", hostPattern: "two.example", bundles: ["b", "c"] },
  ];
  const { h, stop } = start({ assignments: { "prj-a": ["svc-one", "svc-two"] }, sessionTtlHours: 24 }, { now: () => now });
  await settle();
  const older = tokenOf((await h.runHook("agent.open.before", { request: openRequest({ agentId: "old" }) })).env);
  now += 13 * 3_600_000; // past half its lifetime
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "x" }) }); // starts the renewal
  await settle(150);
  const renewed = tokenOf((await h.runHook("agent.open.before", { request: openRequest({ agentId: "new" }) })).env);
  assert.notEqual(renewed, older);
  assert.equal(mock.activeSessions().length, 2, "the older one stays until it expires");
  h.setSettings({ assignments: { "prj-a": ["bundle:b"] } }); // the same services
  await settle(150);
  await h.runHook("agent.open.before", { request: openRequest({ agentId: "y" }) });
  mock.services = [
    { name: "svc-one", hostPattern: "one.example", bundles: ["b"] },
    { name: "svc-two", hostPattern: "two.example", bundles: ["c"] },
  ];
  await h.rpc("agent-vault.catalog", { refresh: true });
  await settle(200);
  const bySecret = (t: string) => mock.sessions.find((s) => s.token === decodeURIComponent(t));
  assert.notEqual(bySecret(renewed)?.revokedAt, null, "the current session is revoked");
  assert.notEqual(bySecret(older)?.revokedAt, null, "the older session is revoked too");
  await stop();
});

test("final review: what one connection found dropped is not shown for the next one", async () => {
  const other = await new MockInfisical().start();
  try {
    other.failAll = 503; // its service list cannot be read
    const { h, stop } = start({ assignments: { "prj-a": ["test-b", "gone"] } });
    await settle();
    await h.runHook("agent.open.before", { request: openRequest() });
    h.setSettings({ infisicalUrl: other.url });
    await settle(200);
    const status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
    assert.deepEqual(status.dropped, [], "the other Infisical may well grant it");
    assert.deepEqual(status.usable, ["gone", "test-b"]);
    await stop();
  } finally {
    await other.stop();
  }
});

test("final review: a session request without an answer just before a stop is looked for at the stop", async () => {
  const { h, stop, logs } = start(
    { defaultServices: ["test-b"] },
    { createApi: (s: any) => lossyApi(s, { lossy: () => true }) },
  );
  await settle();
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.equal(mock.activeSessions().length, 1, "Infisical created the session");
  await stop();
  assert.equal(mock.activeSessions().length, 0, "the stop looked for it and revoked it");
  assert.ok(logs.some((l) => /revoked 1 session\(s\) left over/.test(l)));
});

test("final review: a stop that cannot look for such a session says the next start revokes it", async () => {
  let lists = 0;
  const { h, stop, logs } = start(
    { defaultServices: ["test-b"] },
    {
      createApi: (s: any) => {
        const api = lossyApi(s, { lossy: () => true });
        return {
          ...api,
          listOwnActiveSessions: async (metadata: Record<string, string>, signal?: AbortSignal) => {
            // The start's own check works; the stop's finds Infisical down.
            if (++lists > 1) throw new InfisicalError("Infisical is not reachable", null, null);
            return api.listOwnActiveSessions(metadata, signal);
          },
        };
      },
    },
  );
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  await stop();
  assert.equal(mock.activeSessions().length, 1);
  assert.ok(logs.some((l) => /looked for before the stop; the next start's check for leftovers revokes them/.test(l)));
});

test("final review: a revocation the replaced client cannot make is handed to the current connection's check", async () => {
  let clock = Date.now();
  let tick: () => void = () => {};
  const { h, stop, logs } = start(
    { defaultServices: ["test-b"] },
    {
      now: () => clock,
      every: (_ms: number, upkeep: () => void) => {
        tick = upkeep;
        return () => {};
      },
    },
  );
  await settle();
  await h.runHook("agent.open.before", { request: openRequest() });
  // Infisical is down while the connection changes (another path to the same credentials).
  mock.failAll = 503;
  const copy = join(h.dir, "client-secret-copy");
  writeFileSync(copy, readFileSync(h.settings().clientSecretFile));
  h.setSettings({ clientSecretFile: copy });
  await settle(300);
  mock.failAll = null;
  mock.expireAccessTokens(); // the replaced client's access token is no longer accepted
  const before = logs.length;
  for (let i = 0; i < 5; i++) {
    tick();
    await settle(80);
  }
  const lines = logs.slice(before).filter((l) => /could not revoke/.test(l));
  assert.equal(lines.length, 1, `tried once, not at every tick: ${lines.join(" | ")}`);
  assert.match(nth(lines, 0), /replaced Infisical connection.*check for leftovers of the connection in use/);
  clock += 6 * 60_000;
  tick();
  await settle(300);
  assert.equal(mock.activeSessions().length, 0, "the current connection's check revoked it");
  await stop();
});

test("final review: a login that hangs does not hold up callers past their own time", async () => {
  const client = new InfisicalClient({
    baseUrl: mock.url,
    projectId: PROJECT_ID,
    readClientId: () => new Promise<string>(() => {}), // a credential file that never answers
    readClientSecret: async () => CLIENT_SECRET,
  });
  const first = client.listServices(timeoutSignal(50));
  const second = client.revokeSession("s-1", timeoutSignal(80));
  const outcome = (p: Promise<unknown>) =>
    Promise.race([p.then(() => "done", (e: Error) => e.message), settle(1000).then(() => "still waiting")]);
  assert.equal(await outcome(first), "Infisical did not answer in time");
  assert.equal(await outcome(second), "Infisical did not answer in time", "a caller joining the login gives up too");
});

test("final review: a gateway timeout to a session request is looked for later", async () => {
  let clock = Date.now();
  const { h, stop } = start(
    { defaultServices: ["test-b"] },
    {
      now: () => clock,
      pruneIntervalMs: 20,
      createApi: (s: any) => {
        const api = lossyApi(s, { lossy: () => false });
        return {
          ...api,
          // The request reached Infisical; the gateway gave up waiting and answered 408 itself.
          createSession: async (input: any, signal?: AbortSignal) => {
            await api.createSession(input, signal);
            throw new InfisicalError("Infisical refused POST /api/v1/agent-vault/sessions (HTTP 408)", 408, null);
          },
        };
      },
    },
  );
  await settle(200);
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  assert.equal(mock.activeSessions().length, 1, "Infisical created the session");
  for (let i = 0; i < 2; i++) {
    clock += 6 * 60_000;
    await settle(200);
  }
  assert.equal(mock.activeSessions().length, 0, "the check a few minutes later revoked it");
  await stop();
});

test("review 4: restart needed gives the reason of the session the agent uses, not an older one", async () => {
  let now = Date.now();
  mock.now = () => now;
  const { h, stop } = start({ assignments: { "prj-a": ["test-b"] }, sessionTtlHours: 1 }, { now: () => now });
  assert.ok(await h.runHook("agent.open.before", { request: openRequest() }));
  assert.equal((await h.rpc("agent-vault.revoke", { projectId: "prj-a" })).revoked, 1);
  let status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(status.restartNeeded?.reason, "revoked from the panel");
  assert.ok(await h.runHook("agent.open.before", { request: openRequest() }));
  now += 3_600_001;
  status = await h.rpc("agent-vault.status", { projectId: "prj-a" });
  assert.equal(status.restartNeeded?.agents, 1);
  assert.equal(status.restartNeeded?.reason, "the session expired");
  await stop();
});

test("review 4: status reports a workspace blocked by its metadata alone as untrusted", async () => {
  const { h, stop } = start({ assignments: { "prj-a": ["test-b"] } });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha", metadata: { "agent-vault.untrusted": true } });
  assert.equal(await h.runHook("agent.open.before", { request: openRequest() }), undefined);
  const status = await h.rpc("agent-vault.status", { projectId: "prj-a", workspaceId: "ws-a" });
  assert.equal(status.untrusted, true);
  assert.equal(
    (await h.rpc("agent-vault.status", { projectId: "prj-a", workspaceId: "ws-a2" })).untrusted,
    false,
  );
  await stop();
});
