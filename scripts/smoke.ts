/**
 * Live smoke test against a real Infisical and Agent Vault proxy: login, service list, a session
 * with one whole bundle, a request through the proxy, the host conflict check and revocation.
 *
 *   SMOKE_PROXY_URL=https://proxy.example.com:17324 npm run smoke
 *
 * Settings, all optional except the proxy URL:
 *   SMOKE_INFISICAL_URL      default https://app.infisical.com
 *   SMOKE_CREDENTIALS_DIR    default ~/.config/paseo-agent-vault, holds client-id, client-secret
 *                            and project-id (one value per file)
 *   SMOKE_CLIENT_ID_FILE, SMOKE_CLIENT_SECRET_FILE, SMOKE_PROJECT_ID   override single values
 *   SMOKE_CA_FILE            the proxy's CA; fetched from the proxy when not set
 *   SMOKE_PROXY_CA_FILE      a CA for the TLS certificate of an https:// proxy itself, when the system
 *                            does not trust it. Fetching the proxy's CA then needs it too: set
 *                            SMOKE_CA_FILE, or run with NODE_EXTRA_CA_CERTS pointing at the same file
 *   SMOKE_BUNDLE             the bundle to open a session for; default the first one granted
 *   SMOKE_URL                the address to call through the proxy; default the first service's host
 *   SMOKE_DENIED_URL         an address no service covers; default https://example.com/
 *   SMOKE_SKIP_REVOKE_WAIT=1 skips waiting for the proxy to refuse the revoked session
 *
 * Use a test identity with test bundles. Tokens and secrets are never printed.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { bundleEntry, bundleGroups, expandEntries } from "../shared/assignment";
import { findConflicts, hostKeys } from "../shared/hosts";
import { infisicalUrlProblem } from "../shared/settings";
import type { CatalogService } from "../shared/rpc";
import { expandPath, readSecretFile } from "../server/credentials";
import { proxyWithToken } from "../server/env";
import { InfisicalClient, InfisicalError, type CreatedSession } from "../server/infisical";
import { fetchProxyCa } from "../server/proxy-ca";

const env = process.env;
const dir = env.SMOKE_CREDENTIALS_DIR || "~/.config/paseo-agent-vault";
const infisicalUrl = env.SMOKE_INFISICAL_URL || "https://app.infisical.com";
const proxyUrl = env.SMOKE_PROXY_URL || "";
const deniedUrl = env.SMOKE_DENIED_URL || "https://example.com/";
const proxyCaFile = env.SMOKE_PROXY_CA_FILE ? expandPath(env.SMOKE_PROXY_CA_FILE) : "";
const runId = randomUUID();
const metadata = { app: "paseo-smoke", "paseo-smoke-run": runId };

let failures = 0;
const secrets: string[] = [];
/** Holds a CA fetched from the proxy; removed at the end. */
let tmp: string | null = null;

function scrub(text: string): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("***").split(encodeURIComponent(s)).join("***");
  return out;
}

function pass(step: string, detail = ""): void {
  console.log(`ok    ${step}${detail ? `: ${scrub(detail)}` : ""}`);
}

function fail(step: string, detail: string): void {
  failures++;
  console.log(`FAIL  ${step}: ${scrub(detail)}`);
}

function skip(step: string, why: string): void {
  console.log(`skip  ${step}: ${why}`);
}

interface ProxyAnswer {
  /** The last HTTP status curl saw, from the proxy or the target. */
  status: number | null;
  decision: string | null;
  error: string | null;
  curlError: string | null;
}

/** One GET through the proxy with curl. The proxy URL goes in the child's environment, not its arguments. */
function throughProxy(url: string, token: string, caFile: string): Promise<ProxyAnswer> {
  const proxy = proxyWithToken(proxyUrl, token);
  return new Promise((resolve) => {
    execFile(
      "curl",
      [
        "-sS", "-o", "/dev/null", "-D", "-", "--max-time", "20", "--cacert", caFile,
        ...(proxyCaFile ? ["--proxy-cacert", proxyCaFile] : []),
        url,
      ],
      { env: { PATH: env.PATH ?? "/usr/bin:/bin", https_proxy: proxy, http_proxy: proxy, no_proxy: "" } },
      (error, stdout, stderr) => {
        const statuses = [...stdout.matchAll(/^HTTP\/[\d.]+ (\d{3})/gm)].map((m) => Number(m[1]));
        const header = (name: string) =>
          [...stdout.matchAll(new RegExp(`^${name}:\\s*(.+?)\\s*$`, "gim"))].map((m) => m[1]).pop() ?? null;
        resolve({
          status: statuses.pop() ?? null,
          decision: header("x-agent-vault-decision"),
          error: header("x-agent-vault-error"),
          curlError: error ? stderr.trim().split("\n").pop() || error.message : null,
        });
      },
    );
  });
}

/** The host of an address, for the report; the address as given when it is not a URL. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function targetUrl(services: readonly CatalogService[]): string | null {
  if (env.SMOKE_URL) return env.SMOKE_URL;
  for (const s of services) {
    if (s.type !== "http") continue;
    if (s.allowedMethods && !s.allowedMethods.map((m) => m.toUpperCase()).includes("GET")) continue;
    const key = hostKeys(s.hostPattern).find((k) => !k.includes("*"));
    if (!key) continue;
    const host = key.endsWith(":443") ? key.slice(0, -4) : key;
    const path = s.allowedPathPrefixes?.[0] ?? "/";
    return `https://${host}${path.startsWith("/") ? path : `/${path}`}`;
  }
  return null;
}

async function main(): Promise<void> {
  if (!proxyUrl) {
    console.error("Set SMOKE_PROXY_URL to the Agent Vault proxy, such as https://proxy.example.com:17324");
    process.exit(2);
  }
  for (const [name, value] of [["SMOKE_URL", env.SMOKE_URL], ["SMOKE_DENIED_URL", deniedUrl]] as const) {
    if (value && !/^https?:\/\//.test(value)) {
      console.error(`${name} must be a full address starting with https:// or http://`);
      process.exit(2);
    }
  }
  // The login sends the client secret: the same rule as in the plugin.
  const urlProblem = infisicalUrlProblem(infisicalUrl);
  if (urlProblem) {
    console.error(`SMOKE_INFISICAL_URL: ${urlProblem}`);
    process.exit(2);
  }
  const clientIdFile = env.SMOKE_CLIENT_ID_FILE || `${dir}/client-id`;
  const clientSecretFile = env.SMOKE_CLIENT_SECRET_FILE || `${dir}/client-secret`;
  const projectId = env.SMOKE_PROJECT_ID || (await readSecretFile("project ID", `${dir}/project-id`));
  const client = new InfisicalClient({
    baseUrl: infisicalUrl,
    projectId,
    readClientId: () => readSecretFile("client ID", clientIdFile),
    readClientSecret: async () => {
      const secret = await readSecretFile("client secret", clientSecretFile);
      secrets.push(secret);
      return secret;
    },
  });

  // 1. Login
  try {
    await client.checkLogin();
    pass("login", infisicalUrl);
  } catch (error) {
    fail("login", (error as Error).message);
    return;
  }

  // 2. Service list
  let catalog: CatalogService[];
  try {
    catalog = await client.listServices();
    const bundles = bundleGroups(catalog).filter((g) => g.bundle !== null);
    pass("service list", `${catalog.length} services in ${bundles.length} bundles`);
  } catch (error) {
    fail("service list", (error as Error).message);
    return;
  }

  // 3. Proxy CA
  let caFile = env.SMOKE_CA_FILE ? expandPath(env.SMOKE_CA_FILE) : "";
  if (!caFile) {
    try {
      const ca = await fetchProxyCa(proxyUrl);
      tmp ??= await mkdtemp(join(tmpdir(), "paseo-smoke-"));
      caFile = join(tmp, "ca.pem");
      await writeFile(caFile, ca.pem, { mode: 0o600 });
      pass("proxy CA", `${ca.fingerprint.slice(0, 26)}..., valid until ${ca.validTo}`);
    } catch (error) {
      fail("proxy CA", (error as Error).message);
      return;
    }
  }

  const created: CreatedSession[] = [];
  let brokeredUrl: string | null = null;
  try {
    // 4. Session with a whole bundle
    const bundle = env.SMOKE_BUNDLE || bundleGroups(catalog).find((g) => g.bundle !== null)?.bundle;
    if (!bundle) {
      fail("session", "No bundle is granted to this identity");
      return;
    }
    const { services, leftOut } = expandEntries([bundleEntry(bundle)], catalog);
    if (services.length === 0) {
      fail("session", `Bundle ${bundle} has no services this identity can see`);
      return;
    }
    let session: CreatedSession;
    try {
      session = await client.createSession({ services, ttl: "10m", label: "paseo smoke test", metadata });
      secrets.push(session.token);
      created.push(session);
      const missing = services.filter((s) => !session.services.includes(s));
      const extra = session.services.filter((s) => !services.includes(s));
      if (missing.length > 0) fail("session", `Infisical left out ${missing.join(", ")}`);
      else if (extra.length > 0) fail("session", `Infisical added ${extra.join(", ")}`);
      else pass("session", `bundle ${bundle}: ${services.join(", ")}${leftOut.length ? ` (${leftOut.length} left out)` : ""}`);
    } catch (error) {
      fail("session", (error as Error).message);
      return;
    }

    // 5. A request through the proxy, and one it must refuse
    const sessionServices = catalog.filter((s) => services.includes(s.name));
    const url = targetUrl(sessionServices);
    if (!url) {
      skip("brokered request", "no service with a plain host and GET; set SMOKE_URL");
    } else {
      const answer = await throughProxy(url, session.token, caFile);
      if (answer.decision === "brokered") {
        brokeredUrl = url;
        pass("brokered request", `${hostOf(url)} answered ${answer.status}`);
      }
      else fail("brokered request", `${url}: status ${answer.status}, ${answer.error ?? answer.curlError ?? "not brokered"}`);
    }
    const denied = await throughProxy(deniedUrl, session.token, caFile);
    if (denied.error === "host_not_allowed") pass("refused request", `${hostOf(deniedUrl)}: host_not_allowed`);
    else if (denied.decision === "brokered") fail("refused request", `${deniedUrl} went through`);
    else fail("refused request", `${deniedUrl}: expected host_not_allowed, got ${denied.error ?? denied.curlError ?? `status ${denied.status}`}`);

    // 6. Two services on one host cannot share a session
    const conflict = findConflicts(catalog)[0];
    if (!conflict) {
      skip("host conflict", "no two granted services share a host");
    } else {
      try {
        const both = await client.createSession({
          services: [conflict.a, conflict.b],
          ttl: "10m",
          label: "paseo smoke test",
          metadata,
        });
        secrets.push(both.token);
        created.push(both);
        fail("host conflict", `Infisical accepted ${conflict.a} and ${conflict.b} in one session`);
      } catch (error) {
        const code = error instanceof InfisicalError ? error.code : null;
        if (code === "ServiceHostConflict") pass("host conflict", `${conflict.a} + ${conflict.b} refused (${conflict.keys.join(", ")})`);
        else fail("host conflict", `expected ServiceHostConflict, got ${(error as Error).message}`);
      }
      // The plugin's answer to that: next to a single service, a bundle leaves the clashing member out.
      const bundles = catalog.find((s) => s.name === conflict.b)?.bundles ?? [];
      if (bundles.length === 0) {
        skip("left out", `${conflict.b} is in no bundle`);
      } else {
        const result = expandEntries([conflict.a, bundleEntry(bundles[0])], catalog);
        if (result.leftOut.some((l) => l.service === conflict.b)) {
          pass("left out", `bundle ${bundles[0]} next to ${conflict.a} leaves ${conflict.b} out`);
        } else fail("left out", `bundle ${bundles[0]} next to ${conflict.a} still brings ${conflict.b}`);
      }
    }
  } finally {
    // 7. Revoke everything this run opened
    const results = await Promise.allSettled(created.map((s) => client.revokeSession(s.id)));
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length > 0) fail("revoke", (failed[0] as PromiseRejectedResult).reason?.message ?? "failed");
    else if (created.length > 0) pass("revoke", `${created.length} session(s)`);
    try {
      const left = await client.listOwnActiveSessions(metadata);
      if (left.length > 0) {
        await Promise.allSettled(left.map((s) => client.revokeSession(s.id)));
        fail("cleanup", `${left.length} session(s) were still active; revoked them again`);
      } else pass("cleanup", "no active sessions left from this run");
    } catch (error) {
      fail("cleanup", (error as Error).message);
    }
    const first = created[0];
    if (!first) {
      // Nothing was opened, so there is nothing to check.
    } else if (env.SMOKE_SKIP_REVOKE_WAIT === "1") {
      skip("revoked token", "SMOKE_SKIP_REVOKE_WAIT is set");
    } else if (!brokeredUrl) {
      skip("revoked token", "no request was brokered before, so a refusal would prove nothing");
    } else {
      // Only the proxy's own refusal counts; a network error says nothing about the revocation.
      const until = Date.now() + 120_000;
      let answer = await throughProxy(brokeredUrl, first.token, caFile);
      while (answer.error !== "session_invalid" && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 5000));
        answer = await throughProxy(brokeredUrl, first.token, caFile);
      }
      if (answer.error === "session_invalid") pass("revoked token", "refused by the proxy (session_invalid)");
      else if (answer.decision === "brokered") fail("revoked token", "the proxy still accepts it after 2 minutes");
      else fail("revoked token", `no clear answer after 2 minutes: ${answer.error ?? answer.curlError ?? `status ${answer.status}`}`);
    }
  }
}

main()
  .catch((error) => fail("smoke test", (error as Error).message))
  .finally(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
    console.log(failures === 0 ? "\nAll checks passed" : `\n${failures} check(s) failed`);
    process.exitCode = failures === 0 ? 0 : 1;
  });
