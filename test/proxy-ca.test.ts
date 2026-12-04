import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { X509Certificate } from "node:crypto";
import { ProxyCaStore, type FetchedCa } from "../server/proxy-ca";
import { fetchProxyCa } from "../server/proxy-ca";
import { join } from "node:path";
import { createPlugin } from "../server/plugin";
import { forgetRefusedLogins } from "../server/infisical";
import { MockInfisical } from "./mock-infisical";
import { createHarness, nth, openRequest, settle } from "./harness";

const CA_A = readFileSync(join(import.meta.dirname, "fixtures/ca-a.pem"), "utf8");
const CA_B = readFileSync(join(import.meta.dirname, "fixtures/ca-b.pem"), "utf8");
const LEAF = readFileSync(join(import.meta.dirname, "fixtures/leaf.pem"), "utf8");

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
  mock.delays = {};
  mock.caPem = CA_A;
});

function start(settings: Record<string, unknown> = {}, dataDir?: string) {
  const h = createHarness({
    infisicalUrl: mock.url,
    proxyUrl: mock.url,
    caFile: "",
    defaultServices: ["test-b"],
    ...settings,
  });
  h.workspaces.set("ws-a", { id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" });
  const dir = dataDir ?? join(h.dir, "data");
  const logs: string[] = [];
  const stop = createPlugin(h.server, {
    hostId: "testhost-1234",
    daemonEnv: {},
    log: (m) => logs.push(m),
    pruneIntervalMs: 60_000,
    dataDir: dir,
  });
  const open = async () => (await h.runHook("agent.open.before", { request: openRequest() })).env;
  const ca = (input: Record<string, unknown> = {}) => h.rpc("agent-vault.proxy-ca", input);
  return { h, stop, logs, dir, open, ca };
}

const caCalls = () => mock.calls.filter((c) => c.path === "/_agent-vault/ca").length;

test("empty CA setting: the proxy's CA is fetched, stored privately and handed to launches", async () => {
  const { stop, dir, open, ca } = start();
  const env = await open();
  const path = join(dir, "proxy-ca.pem");
  assert.equal(env.AGENT_VAULT_CA_FILE, path);
  assert.equal(readFileSync(path, "utf8").trim(), CA_A.trim());
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o644);
  const status = await ca();
  assert.equal(status.mode, "fetched");
  assert.match(status.fingerprint, /^SHA256:29:C7:93:22:/);
  assert.equal(status.validTo.slice(0, 4), "2126");
  assert.equal(status.changed, null);
  assert.equal(status.plainHttp, true);
  await stop();
});

test("a configured CA path is used unchanged and nothing is fetched", async () => {
  const { stop, dir, open, ca } = start({ caFile: "/etc/agent-vault/ca.pem" });
  const env = await open();
  await settle();
  assert.equal(env.AGENT_VAULT_CA_FILE, "/etc/agent-vault/ca.pem");
  assert.equal(caCalls(), 0);
  const status = await ca({ refresh: true });
  assert.equal(status.mode, "configured");
  assert.equal(caCalls(), 0);
  assert.throws(() => statSync(join(dir, "proxy-ca.pem")));
  await stop();
});

test("a changed CA is renewed under the same path and flagged until dismissed", async () => {
  const { stop, dir, open, ca } = start();
  const first = await open();
  mock.caPem = CA_B;
  const status = await ca({ refresh: true });
  assert.ok(status.changed, "change notice");
  assert.match(status.changed.previous, /^SHA256:29:C7:93:22:/);
  assert.notEqual(status.fingerprint, status.changed.previous);
  assert.equal(readFileSync(join(dir, "proxy-ca.pem"), "utf8").trim(), CA_B.trim());
  const second = await open();
  assert.deepEqual(second, first, "launches keep identical variables");
  assert.equal((await ca({ dismissChange: true })).changed, null);
  await stop();
});

test("after a restart the stored CA is used right away, also while the proxy is down", async () => {
  const one = start();
  await one.open();
  await one.stop();
  mock.caPem = null;
  const two = start({}, one.dir);
  const env = await two.open();
  assert.equal(env.AGENT_VAULT_CA_FILE, join(one.dir, "proxy-ca.pem"));
  const status = await two.ca();
  assert.equal(status.mode, "fetched");
  await two.stop();
});

test("a launch right after start waits for the first CA fetch", async () => {
  mock.delays = { "/_agent-vault/ca": 300 };
  const { stop, dir, open } = start();
  const env = await open();
  assert.equal(env.AGENT_VAULT_CA_FILE, join(dir, "proxy-ca.pem"));
  await stop();
});

test("a proxy without a CA endpoint: launches get no CA variable, the status says why", async () => {
  mock.caPem = null;
  const { stop, open, ca } = start();
  const env = await open();
  assert.equal(env.AGENT_VAULT_CA_FILE, undefined);
  assert.ok(env.AGENT_VAULT_PROXY);
  const status = await ca();
  assert.equal(status.mode, "missing");
  assert.match(status.error, /HTTP 404/);
  await stop();
});

test("the connection test keeps the CA it fetched", async () => {
  mock.caPem = null;
  const { stop, dir, ca, h } = start();
  await settle();
  mock.caPem = CA_A;
  const result = await h.rpc("agent-vault.test-connection", {});
  assert.equal(result.ok, true);
  assert.equal((await ca()).mode, "fetched");
  assert.equal(readFileSync(join(dir, "proxy-ca.pem"), "utf8").trim(), CA_A.trim());
  await stop();
});

test("review: a CA from a proxy that is no longer configured is dropped", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "av-ca-")), "store");
  let current = "http://a:1";
  const releases: Array<() => void> = [];
  const store = new ProxyCaStore(
    dir,
    async (url) => {
      await new Promise<void>((r) => releases.push(r));
      return fetchProxyCa(mock.url).then((ca) => ({ ...ca, fingerprint: `${ca.fingerprint}-${url}` }) as FetchedCa);
    },
    Date.now,
    () => {},
    () => current,
  );
  const a = store.refresh("http://a:1");
  current = "http://b:1";
  const b = store.refresh("http://b:1");
  nth(releases, 1)();
  await b;
  nth(releases, 0)();
  await a;
  assert.equal(store.pathFor("http://b:1"), join(dir, "proxy-ca.pem"));
  assert.equal(store.pathFor("http://a:1"), "");
});

test("final review: a CA whose write waits while the proxy changes is dropped", async () => {
  // The proxy is still a when its CA arrives, but the write waits behind another one; the proxy
  // changes to b meanwhile. Before the fix, the check ran when the CA arrived, and a's CA was
  // stored after the change.
  const dir = join(mkdtempSync(join(tmpdir(), "av-ca-")), "store");
  let current = "http://a:1";
  const ca = await fetchProxyCa(mock.url);
  let arrived!: () => void;
  const fetched = new Promise<void>((r) => (arrived = r));
  const store = new ProxyCaStore(
    dir,
    async () => {
      arrived();
      return ca;
    },
    Date.now,
    () => {},
    () => current,
  );
  const earlier = store.store("http://z:1", ca); // keeps the write queue busy with file access
  const a = store.refresh("http://a:1");
  await fetched;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  current = "http://b:1";
  await earlier;
  await a;
  assert.equal(store.pathFor("http://a:1"), "", "not stored for a proxy no longer in use");
  assert.equal(store.pathFor("http://z:1"), join(dir, "proxy-ca.pem"));
});

test("review: switching back to a proxy fetches its CA at once; a failure waits", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "av-ca-")), "store");
  let fail = false;
  let calls = 0;
  const store = new ProxyCaStore(dir, async () => {
    calls++;
    if (fail) throw new Error("down");
    return fetchProxyCa(mock.url);
  });
  await store.refresh("http://a:1");
  await store.refresh("http://b:1");
  assert.equal(store.due("http://a:1"), true, "replaced, not failed");
  fail = true;
  await store.refresh("http://a:1").catch(() => undefined);
  assert.equal(store.due("http://a:1"), false, "failed just now");
  assert.equal(store.due("http://b:1"), false, "an error of another URL does not make b due");
  assert.equal(calls, 3);
});

test("review: a deleted CA file is written again on the next fetch", async () => {
  const { stop, dir, open, ca } = start();
  await open();
  rmSync(join(dir, "proxy-ca.pem"));
  await ca({ refresh: true });
  assert.equal(readFileSync(join(dir, "proxy-ca.pem"), "utf8").trim(), CA_A.trim());
  await stop();
});

test("review: a certificate that is not a CA is refused", async () => {
  mock.caPem = LEAF;
  await assert.rejects(fetchProxyCa(mock.url), /not a CA certificate/);
});

test("review: a hanging CA fetch does not cost a launch its session", async () => {
  mock.delays = { "/_agent-vault/ca": 4000 };
  const { stop, open } = start();
  const started = Date.now();
  const env = await open();
  assert.ok(env.AGENT_VAULT_PROXY, "the launch still gets its session");
  assert.equal(env.AGENT_VAULT_CA_FILE, undefined);
  assert.ok(Date.now() - started < 3500);
  await stop();
});

test("review 2: a proxy change while a start waits for the CA: that start keeps one snapshot, the next gets the new proxy", async () => {
  mock.delays = { "/_agent-vault/ca": 300 };
  const { h, stop } = start();
  const pending = h.runHook("agent.open.before", { request: openRequest() });
  await settle(100);
  const other = mock.url.replace("127.0.0.1", "localhost");
  h.setSettings({ proxyUrl: other });
  const out = (await pending).env;
  assert.ok(out.AGENT_VAULT_PROXY.endsWith(`@${new URL(mock.url).host}`), "the proxy of its own settings");
  assert.equal(out.AGENT_VAULT_CA_FILE, undefined, "the old proxy's CA, fetched after the change, is not kept");
  await settle(400);
  const next = (await h.runHook("agent.open.before", { request: openRequest({ agentId: "a2" }) })).env;
  assert.ok(next.AGENT_VAULT_PROXY.endsWith(`@${new URL(other).host}`));
  await stop();
});

test("ci: launches get the CA path only once its record is written, so a restart finds it", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "av-ca-")), "store");
  const store = new ProxyCaStore(dir, () => fetchProxyCa(mock.url));
  let done = false;
  const refresh = store.refresh("http://a:1").finally(() => (done = true));
  let early = false;
  while (!done) {
    if (store.pathFor("http://a:1") && !existsSync(join(dir, "proxy-ca.json"))) early = true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  await refresh;
  assert.equal(early, false, "the path was handed out before the record was written");
  const again = new ProxyCaStore(dir, async () => {
    throw new Error("down");
  });
  await again.load();
  assert.equal(again.pathFor("http://a:1"), join(dir, "proxy-ca.pem"));
});

test("ci: a stop waits for a CA write under way", async () => {
  const one = start();
  await one.open();
  mock.caPem = CA_B;
  const refreshing = one.ca({ refresh: true });
  await settle(5);
  await one.stop();
  await refreshing.catch(() => undefined);
  const pem = readFileSync(join(one.dir, "proxy-ca.pem"), "utf8");
  const record = JSON.parse(readFileSync(join(one.dir, "proxy-ca.json"), "utf8")) as { fingerprint: string };
  assert.equal(record.fingerprint, `SHA256:${new X509Certificate(pem).fingerprint256}`, "file and record match");
  mock.caPem = null;
  const two = start({}, one.dir);
  const env = await two.open();
  assert.equal(env.AGENT_VAULT_CA_FILE, join(one.dir, "proxy-ca.pem"));
  await two.stop();
});
