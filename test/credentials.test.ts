import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createPlugin } from "../server/plugin";
import { forgetRefusedLogins, InfisicalClient } from "../server/infisical";
import { CLIENT_ID, CLIENT_SECRET, MockInfisical } from "./mock-infisical";
import { createHarness, openRequest, settle } from "./harness";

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
  mock.services = [{ name: "test-b", hostPattern: "postman-echo.com" }];
  mock.sessions = [];
  mock.calls = [];
  mock.caPem = CA_A;
  mock.delays = {};
  mock.loginStatus = null;
});

/** A host where nothing is set up yet but the addresses: the credential paths are empty. */
function start(settings: Record<string, unknown> = {}) {
  const h = createHarness({
    infisicalUrl: mock.url,
    proxyUrl: mock.url,
    caFile: "",
    clientIdFile: "",
    clientSecretFile: "",
    defaultServices: ["test-b"],
    ...settings,
  });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  const dataDir = join(h.dir, "data");
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir,
  });
  const open = async () => (await h.runHook("agent.open.before", { request: openRequest() }))?.env;
  return { h, stop, logs, dataDir, open };
}

test("stored credentials land in private files and only their paths come back", async () => {
  const { h, stop, dataDir, logs } = start();
  assert.equal((await h.rpc("agent-vault.credentials", {})).storedAt, null);
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: ` ${CLIENT_ID} `, clientSecret: CLIENT_SECRET + "\n" });
  const dir = join(dataDir, "credentials");
  assert.deepEqual(Object.keys(stored).sort(), ["clientIdFile", "clientSecretFile", "storedAt", "unrevoked"]);
  assert.equal(stored.clientIdFile, join(dir, "client-id"));
  assert.equal(readFileSync(stored.clientIdFile, "utf8"), CLIENT_ID + "\n");
  assert.equal(readFileSync(stored.clientSecretFile, "utf8"), CLIENT_SECRET + "\n");
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(stored.clientIdFile).mode & 0o777, 0o600);
  assert.equal(statSync(stored.clientSecretFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ["client-id", "client-secret"], "no temporary files left");

  const status = await h.rpc("agent-vault.credentials", {});
  assert.ok(status.storedAt);
  assert.equal(status.inUse, false);
  const text = JSON.stringify(stored) + JSON.stringify(status) + logs.join("\n");
  assert.ok(!text.includes(CLIENT_SECRET));
  assert.ok(!text.includes(CLIENT_ID));
  await stop();
});

test("from an empty host: store, point the settings at the files, test, launch", async () => {
  const { h, stop, open } = start();
  assert.equal(await open(), undefined, "nothing set up: launches are left alone");
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  assert.equal((await h.rpc("agent-vault.credentials", {})).inUse, true);
  const result = await h.rpc("agent-vault.test-connection", {});
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  const env = await open();
  assert.ok(env.AGENT_VAULT_PROXY);
  assert.ok(env.AGENT_VAULT_CA_FILE);
  assert.ok(!JSON.stringify(h.settings()).includes(CLIENT_SECRET));
  await stop();
});

test("hand-set credential paths: the form stores nothing", async () => {
  const { h, stop, dataDir } = start({ clientIdFile: "/etc/paseo/id", clientSecretFile: "" });
  await assert.rejects(
    h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
    /set by hand/,
  );
  assert.equal(existsSync(join(dataDir, "credentials")), false);
  assert.equal((await h.rpc("agent-vault.credentials", {})).setByHand, true);
  await stop();
});

test("replacing or deleting the credentials revokes this host's sessions", async () => {
  const { h, stop, open } = start();
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  await open();
  assert.equal(mock.activeSessions().length, 1);

  await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  await settle(100);
  assert.equal(mock.activeSessions().length, 0, "replace revokes");
  const again = await open();
  assert.ok(again.AGENT_VAULT_PROXY, "the new credentials work");
  assert.equal(mock.activeSessions().length, 1);

  assert.deepEqual(await h.rpc("agent-vault.credentials.delete", {}), { removed: true, unrevoked: 0 });
  await settle(100);
  assert.equal(mock.activeSessions().length, 0, "delete revokes");
  assert.equal(existsSync(stored.clientSecretFile), false);
  assert.equal((await h.rpc("agent-vault.credentials", {})).storedAt, null);
  assert.deepEqual(await h.rpc("agent-vault.credentials.delete", {}), { removed: false, unrevoked: 0 });
  await stop();
});

test("malformed values are refused without repeating them", async () => {
  const { h, stop } = start();
  await assert.rejects(
    h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: "two words" }),
    (error: Error) => /client secret looks wrong/.test(error.message) && !error.message.includes("two words"),
  );
  await assert.rejects(h.rpc("agent-vault.credentials.save", { clientId: "", clientSecret: CLIENT_SECRET }), /client ID/);
  await stop();
});

test("review: deleting revokes even when the access token has expired meanwhile", async () => {
  const { h, stop, open } = start();
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  await open();
  assert.equal(mock.activeSessions().length, 1);
  mock.expireAccessTokens();
  await h.rpc("agent-vault.credentials.delete", {});
  assert.equal(mock.activeSessions().length, 0, "revoked while the files were still there");
  await stop();
});

test("review: a rate-limited login is not remembered as refused credentials", async () => {
  const client = () =>
    new InfisicalClient({
      baseUrl: mock.url,
      projectId: "p",
      readClientId: async () => CLIENT_ID,
      readClientSecret: async () => CLIENT_SECRET,
    });
  mock.loginStatus = 429;
  await assert.rejects(client().checkLogin(), /Rate limit/);
  mock.loginStatus = null;
  await client().checkLogin();
});

test("review: a test asked for after a change does not join a run that started before it", async () => {
  const { h, stop } = start();
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  await settle();
  mock.delays = { "/api/v1/agent-vault/services": 300 };
  mock.loginAttempts = 0;
  const first = h.rpc("agent-vault.test-connection", {});
  await settle(50);
  const joined = h.rpc("agent-vault.test-connection", {});
  await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const fresh = h.rpc("agent-vault.test-connection", {});
  const [a, b, c] = await Promise.all([first, joined, fresh]);
  assert.equal(a, b, "same settings: same run");
  assert.notEqual(a, c, "new credentials: a run of its own");
  assert.equal(c.ok, true);
  await stop();
});

test("hardening: deleting while Infisical is down reports the sessions it could not revoke", async () => {
  const { h, stop, open } = start();
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  await open();
  mock.failAll = 503;
  const r = await h.rpc("agent-vault.credentials.delete", {});
  mock.failAll = null;
  assert.deepEqual(r, { removed: true, unrevoked: 1 });
  await stop();
});

test("final review: a refused save changes nothing, and revokes nothing", async () => {
  const { h, stop, logs, open } = start();
  const stored = await h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  h.setSettings({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
  await settle(200);
  assert.ok((await open())?.AGENT_VAULT_PROXY);
  assert.equal(mock.activeSessions().length, 1);
  // A space inside the secret: the app's form lets it through, the daemon refuses it.
  await assert.rejects(
    h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: "pasted with a space" }),
    /client secret looks wrong/,
  );
  await settle(200);
  assert.equal(mock.activeSessions().length, 1, "the session in use stays");
  assert.equal(readFileSync(stored.clientSecretFile, "utf8").trim(), CLIENT_SECRET);
  assert.equal((await h.rpc("agent-vault.status", { projectId: "prj-a" })).restartNeeded, null);
  assert.ok(!logs.some((l) => /before changing the credentials/.test(l)));
  assert.ok((await open())?.AGENT_VAULT_PROXY, "and launches go on with it");
  assert.equal(mock.activeSessions().length, 1);
  await stop();
});
