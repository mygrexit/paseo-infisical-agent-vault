import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createPlugin } from "../server/plugin";
import { InfisicalClient, forgetRefusedLogins } from "../server/infisical";
import { fetchProxyCa } from "../server/proxy-ca";
import { CLIENT_SECRET, MockInfisical } from "./mock-infisical";
import { createHarness, nth, settle } from "./harness";

const CA_A = readFileSync(join(import.meta.dirname, "fixtures/ca-a.pem"), "utf8");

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
    { name: "test-a", hostPattern: "httpbin.org" },
    { name: "test-b", hostPattern: "postman-echo.com" },
  ];
  mock.sessions = [];
  mock.calls = [];
  mock.loginAttempts = 0;
  mock.lockedOut = false;
  mock.caPem = CA_A;
  mock.failAll = null;
});

function start(settings: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const h = createHarness({ infisicalUrl: mock.url, proxyUrl: mock.url, caFile: "", ...settings });
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir: join(h.dir, "data"),
    ...extra,
  });
  const test = () => h.rpc("agent-vault.test-connection", {});
  return { h, stop, logs, test };
}

/** Waits until the plugin's start-up cleanup has listed its leftovers, or gave up. */
async function startedUp(): Promise<void> {
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    if (mock.calls.some((c) => c.method === "GET" && c.path === "/api/v1/agent-vault/sessions")) break;
    await settle(10);
  }
  await settle(20);
}

function stepsOf(result: any): Record<string, string> {
  return Object.fromEntries(result.steps.map((s: any) => [s.id, s.status]));
}

function failed(result: any): any {
  return result.steps.find((s: any) => s.status === "failed");
}

test("connection test: all steps pass, one login, the test session is revoked", async () => {
  const { stop, test } = start();
  await startedUp();
  mock.loginAttempts = 0;
  mock.calls = [];
  const result = await test();
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.ok(Object.values(stepsOf(result)).every((s) => s === "ok"));
  assert.equal(mock.loginAttempts, 1);
  const probe = mock.sessions.find((s) => s.metadata["paseo-probe"]);
  assert.ok(probe, "a probe session was fetched");
  assert.equal(probe!.label, "paseo connection test");
  assert.equal(probe!.metadata["paseo-host"], "testhost-1234");
  assert.ok(Date.parse(probe!.expiresAt!) - Date.parse(probe!.createdAt) <= 60_000);
  assert.ok(probe!.revokedAt, "the probe session is revoked");
  assert.equal(mock.activeSessions().length, 0);
  await stop();
});

test("connection test: missing settings stop before any request", async () => {
  const { stop, test } = start({ projectId: "", clientSecretFile: "" });
  await settle();
  mock.calls = [];
  const result = await test();
  assert.equal(result.ok, false);
  assert.equal(failed(result).id, "settings");
  assert.match(failed(result).detail, /project ID/);
  assert.match(failed(result).detail, /client secret file/);
  assert.equal(stepsOf(result).login, "skipped");
  assert.equal(mock.calls.length, 0);
  await stop();
});

test("connection test: unreadable or empty credential files name the file, never a value", async () => {
  const { h, stop, test } = start({ clientSecretFile: "/nonexistent/client-secret" });
  await settle();
  mock.loginAttempts = 0;
  let result = await test();
  assert.equal(failed(result).id, "credentials");
  assert.match(failed(result).detail, /\/nonexistent\/client-secret \(ENOENT\)/);
  assert.equal(mock.loginAttempts, 0);

  const empty = join(h.dir, "empty");
  writeFileSync(empty, "\n");
  h.setSettings({ clientSecretFile: empty });
  result = await test();
  assert.match(failed(result).detail, /is empty/);
  assert.equal(mock.loginAttempts, 0);
  await stop();
});

test("connection test: a wrong secret fails the login once, with a hint", async () => {
  const { h, stop, test } = start();
  await startedUp();
  writeFileSync(join(h.dir, "client-secret"), "wrong-secret\n");
  mock.loginAttempts = 0;
  const result = await test();
  assert.equal(failed(result).id, "login");
  assert.match(failed(result).detail, /client ID and secret/);
  assert.doesNotMatch(JSON.stringify(result), /wrong-secret/);
  assert.equal(mock.loginAttempts, 1, "never more than one login per run");
  await stop();
});

test("connection test: refused credentials are not tried again within a minute", async () => {
  const { h, stop, test } = start();
  await startedUp();
  writeFileSync(join(h.dir, "client-secret"), "wrong-secret\n");
  mock.loginAttempts = 0;
  await test();
  const again = await test();
  assert.equal(mock.loginAttempts, 1, "the second run does not log in");
  assert.match(failed(again).detail, /Not tried again .* for a minute/);
  writeFileSync(join(h.dir, "client-secret"), CLIENT_SECRET + "\n");
  assert.equal((await test()).ok, true, "other credentials are tried right away");
  await stop();
});

test("connection test: a locked identity says to wait", async () => {
  const { stop, test } = start();
  await startedUp();
  mock.lockedOut = true;
  mock.loginAttempts = 0;
  const result = await test();
  assert.equal(failed(result).id, "login");
  assert.match(failed(result).detail, /wait a few minutes/);
  assert.equal(mock.loginAttempts, 1);
  await stop();
});

test("connection test: a project the identity is no member of", async () => {
  const { stop, test } = start({ projectId: "00000000-0000-0000-0000-000000000000" });
  await settle();
  const result = await test();
  assert.equal(failed(result).id, "catalog");
  assert.match(failed(result).detail, /role Member/);
  await stop();
});

test("connection test: no granted services", async () => {
  const { stop, test } = start();
  await startedUp();
  mock.services = [];
  const result = await test();
  assert.equal(failed(result).id, "services");
  assert.match(failed(result).detail, /access bundle/);
  await stop();
});

test("connection test: proxy not reachable or not an Agent Vault proxy; no session fetched", async () => {
  const port = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const { h, stop, test } = start({ proxyUrl: `http://127.0.0.1:${port}` });
  await settle();
  let result = await test();
  assert.equal(failed(result).id, "proxy");
  assert.match(failed(result).detail, /not reachable at http:\/\/127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
  assert.equal(stepsOf(result).session, "skipped");

  h.setSettings({ proxyUrl: mock.url });
  mock.caPem = null;
  result = await test();
  assert.match(failed(result).detail, /HTTP 404.*Agent Vault proxy/);
  assert.equal(mock.sessions.length, 0);
  await stop();
});

test("connection test: a test session whose answer got lost is found by its marker and revoked", async () => {
  let createCalls = 0;
  const { stop, test } = start(
    {},
    {
      connectionTest: {
        createApi: (s: any, id: string, secret: string) => {
          const real = new InfisicalClient({
            baseUrl: s.infisicalUrl,
            projectId: s.projectId,
            readClientId: async () => id,
            readClientSecret: async () => secret,
            relogin: false,
          });
          return Object.assign(Object.create(real), {
            createSession: async (input: any, signal?: AbortSignal) => {
              createCalls++;
              await real.createSession(input, signal);
              throw new Error("the answer got lost");
            },
          });
        },
      },
    },
  );
  await settle();
  const result = await test();
  assert.equal(createCalls, 1);
  assert.equal(failed(result).id, "session");
  assert.match(failed(result).detail, /answer got lost/);
  assert.equal(mock.sessions.length, 1);
  assert.equal(mock.activeSessions().length, 0, "the lost session is revoked");
  await stop();
});

test("connection test: two clicks at once share one run", async () => {
  const { stop, test } = start();
  await startedUp();
  mock.loginAttempts = 0;
  const [a, b] = await Promise.all([test(), test()]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(mock.loginAttempts, 1);
  await stop();
});

test("connection test: nothing secret in the result or the log", async () => {
  const { stop, test, logs } = start();
  await startedUp();
  const result = await test();
  const token = nth(mock.sessions, 0).token;
  const text = JSON.stringify(result) + logs.join("\n");
  assert.ok(!text.includes(token));
  assert.ok(!text.includes(CLIENT_SECRET));
  assert.ok(!text.includes("BEGIN CERTIFICATE"));
  await stop();
});

test("proxy CA: fingerprint computed locally, bad answers refused", async () => {
  const ca = await fetchProxyCa(mock.url);
  assert.match(ca.fingerprint, /^SHA256:29:C7:93:22:/);
  assert.equal(ca.isCa, true);
  assert.equal(ca.validTo.slice(0, 4), "2126");
  mock.caPem = "-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n";
  await assert.rejects(fetchProxyCa(mock.url), /cannot be read/);
});
