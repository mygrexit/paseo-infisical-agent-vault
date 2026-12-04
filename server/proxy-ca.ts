import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProxyCaStatus } from "../shared/rpc";
import { ensurePrivateDir, writeFileAtomic } from "./data-dir";
import { SharedRead } from "./shared-read";
import { timeoutSignal } from "./signal";

/** The proxy's CA as `GET <proxy>/_agent-vault/ca` hands it out, checked and described. */
export interface FetchedCa {
  pem: string;
  /** SHA-256 of the certificate, as `SHA256:AA:BB:…`. Computed here, not taken from the answer. */
  fingerprint: string;
  validTo: string;
  isCa: boolean;
}

const MAX_BYTES = 64 * 1024;

export class ProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyError";
  }
}

const TLS_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Fetches the proxy's CA certificate. Needs no session, so it also shows whether an Agent Vault
 * proxy answers at the configured address. Errors are short and name the address only.
 */
export async function fetchProxyCa(
  proxyUrl: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedCa> {
  const base = proxyUrl.replace(/\/+$/, "");
  let response: Response;
  try {
    response = await fetchImpl(`${base}/_agent-vault/ca`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new ProxyError(`The proxy at ${base} did not answer in time`);
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code && TLS_CODES.has(code)) {
      throw new ProxyError(
        `The daemon host does not trust the TLS certificate of the proxy at ${base} (${code}). ` +
          "Give the proxy a certificate the host trusts, or start the daemon with NODE_EXTRA_CA_CERTS.",
      );
    }
    throw new ProxyError(`The proxy is not reachable at ${base}${code ? ` (${code})` : ""}`);
  }
  if (!response.ok) {
    throw new ProxyError(
      `The proxy at ${base} answered HTTP ${response.status} for /_agent-vault/ca; is this the Agent Vault proxy's address?`,
    );
  }
  const text = await readLimited(response);
  let pem: unknown;
  try {
    pem = (JSON.parse(text) as { certificate?: unknown }).certificate;
  } catch {
    pem = null;
  }
  if (typeof pem !== "string" || !pem.includes("BEGIN CERTIFICATE")) {
    throw new ProxyError(`The answer of ${base}/_agent-vault/ca holds no certificate; is this the Agent Vault proxy?`);
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new ProxyError(`The certificate from ${base}/_agent-vault/ca cannot be read`);
  }
  if (!cert.ca) {
    throw new ProxyError(`The certificate from ${base}/_agent-vault/ca is not a CA certificate; is this the Agent Vault proxy?`);
  }
  return {
    pem: cert.toString().trim() + "\n",
    fingerprint: `SHA256:${cert.fingerprint256}`,
    validTo: new Date(cert.validTo).toISOString(),
    isCa: cert.ca,
  };
}

/** Reads the body, giving up as soon as it grows past MAX_BYTES. */
async function readLimited(response: Response): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_BYTES) throw new ProxyError("The proxy's CA answer is too large");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ProxyError("The proxy's CA answer is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface StoredCa {
  proxyUrl: string;
  fingerprint: string;
  validTo: string;
  fetchedAt: string;
  /** Set when the proxy handed out a different CA than before, until dismissed. */
  changedAt: string | null;
  previousFingerprint: string | null;
}

const REFETCH_MS = 6 * 3_600_000;
const RETRY_MS = 5 * 60_000;

function normalize(proxyUrl: string): string {
  return proxyUrl.trim().replace(/\/+$/, "");
}

/**
 * Keeps the proxy's CA in the plugin's data folder for launches whose CA path setting is empty.
 * The file path never changes, so launches keep identical variables when the CA is renewed.
 */
export class ProxyCaStore {
  readonly pemPath: string;
  private readonly statePath: string;
  private state: StoredCa | null = null;
  private error: { proxyUrl: string; message: string } | null = null;
  /** When the last fetch from a URL failed; a failed URL is retried after RETRY_MS. */
  private failedAt = new Map<string, number>();
  /** Fetches per proxy URL: one at a time for each. */
  private readonly fetches = new Map<string, SharedRead<void>>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly fetchCa: (proxyUrl: string, signal?: AbortSignal) => Promise<FetchedCa> = fetchProxyCa,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
    /** The proxy URL launches use now; a fetch that ends after a change is dropped. */
    private readonly currentProxy: () => string | null = () => null,
  ) {
    this.pemPath = join(dir, "proxy-ca.pem");
    this.statePath = join(dir, "proxy-ca.json");
  }

  /** Reads what an earlier run stored. A missing or damaged record means: fetch again. */
  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<StoredCa>;
      const pem = await readFile(this.pemPath, "utf8");
      const cert = new X509Certificate(pem);
      if (typeof raw.proxyUrl !== "string" || `SHA256:${cert.fingerprint256}` !== raw.fingerprint) return;
      this.state = {
        proxyUrl: raw.proxyUrl,
        fingerprint: raw.fingerprint,
        validTo: typeof raw.validTo === "string" ? raw.validTo : new Date(cert.validTo).toISOString(),
        fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : new Date(0).toISOString(),
        changedAt: typeof raw.changedAt === "string" ? raw.changedAt : null,
        previousFingerprint: typeof raw.previousFingerprint === "string" ? raw.previousFingerprint : null,
      };
    } catch {
      this.state = null;
    }
  }

  /** The stored CA file for this proxy, or "" while none was fetched from it. */
  pathFor(proxyUrl: string): string {
    return this.state && this.state.proxyUrl === normalize(proxyUrl) ? this.pemPath : "";
  }

  /** Whether a fetch is due: none stored yet (retried every few minutes), or the last is old. */
  due(proxyUrl: string): boolean {
    const url = normalize(proxyUrl);
    if (this.fetches.get(url)?.busy) return false;
    const failed = this.failedAt.get(url);
    if (failed !== undefined && this.now() - failed <= RETRY_MS) return false;
    if (this.state?.proxyUrl === url && failed === undefined) {
      return this.now() - Date.parse(this.state.fetchedAt) > REFETCH_MS;
    }
    return true;
  }

  /**
   * Fetches and stores the CA. Callers asking for the same proxy at once share one fetch; with
   * `fresh`, the fetch begins after the call (one under way is not joined).
   */
  refresh(proxyUrl: string, options: { fresh?: boolean } = {}): Promise<void> {
    const url = normalize(proxyUrl);
    let fetches = this.fetches.get(url);
    if (!fetches) {
      fetches = new SharedRead(() =>
        this.fetchCa(url, timeoutSignal(10_000))
          .then((ca) => this.store(url, ca, { onlyCurrent: true }))
          .catch((error: Error) => {
            this.error = { proxyUrl: url, message: error.message };
            this.failedAt.set(url, this.now());
            throw error;
          }),
      );
      this.fetches.set(url, fetches);
    }
    return options.fresh ? fetches.latest() : fetches.any();
  }

  /** Waits for a fetch from this proxy that is under way, if any. */
  async settled(proxyUrl: string): Promise<void> {
    await this.fetches.get(normalize(proxyUrl))?.settled();
  }

  /**
   * Keeps a CA fetched from `proxyUrl`, for example by the connection test. With `onlyCurrent`,
   * only while `proxyUrl` is the proxy launches use, checked when the write's turn comes: the store
   * keeps one CA, and one from a proxy replaced meanwhile must not take its place.
   */
  store(proxyUrl: string, ca: FetchedCa, options: { onlyCurrent?: boolean } = {}): Promise<void> {
    const url = normalize(proxyUrl);
    // Writes run one after another, so the file and the record always match.
    const next = this.chain.then(async () => {
      const current = options.onlyCurrent ? this.currentProxy() : null;
      if (current !== null && normalize(current) !== url) return;
      const previous = this.state;
      const fetchedAt = new Date(this.now()).toISOString();
      // Written every time, so a file deleted in the meantime comes back.
      await ensurePrivateDir(this.dir);
      await writeFileAtomic(this.pemPath, ca.pem, 0o644);
      let record: StoredCa;
      let message: string | null = null;
      if (previous && previous.proxyUrl === url && previous.fingerprint === ca.fingerprint) {
        record = { ...previous, validTo: ca.validTo, fetchedAt };
      } else {
        const changed = previous !== null && previous.proxyUrl === url;
        record = {
          proxyUrl: url,
          fingerprint: ca.fingerprint,
          validTo: ca.validTo,
          fetchedAt,
          changedAt: changed ? fetchedAt : null,
          previousFingerprint: changed ? previous!.fingerprint : null,
        };
        message = changed
          ? `the proxy's CA changed from ${previous!.fingerprint} to ${ca.fingerprint}`
          : `stored the CA of the proxy at ${url} (${ca.fingerprint})`;
      }
      // Launches get the path only once the record is written, so a restart finds what they use.
      await this.save(record);
      this.state = record;
      if (message) this.log(message);
      if (this.error?.proxyUrl === url) this.error = null;
      this.failedAt.delete(url);
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Hides the notice about a changed CA. */
  dismissChange(): Promise<void> {
    const next = this.chain.then(async () => {
      if (!this.state?.changedAt) return;
      const record = { ...this.state, changedAt: null, previousFingerprint: null };
      await this.save(record);
      this.state = record;
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  status(caFile: string, proxyUrl: string): ProxyCaStatus {
    const url = normalize(proxyUrl);
    const plainHttp = url.startsWith("http://");
    if (caFile) {
      return { mode: "configured", path: caFile, fingerprint: null, validTo: null, fetchedAt: null, changed: null, error: null, plainHttp };
    }
    const own = this.state && this.state.proxyUrl === url ? this.state : null;
    return {
      mode: own ? "fetched" : "missing",
      path: own ? this.pemPath : null,
      fingerprint: own?.fingerprint ?? null,
      validTo: own?.validTo ?? null,
      fetchedAt: own?.fetchedAt ?? null,
      changed: own?.changedAt ? { at: own.changedAt, previous: own.previousFingerprint ?? "" } : null,
      error: this.error?.proxyUrl === url ? this.error.message : null,
      plainHttp,
    };
  }

  private async save(state: StoredCa): Promise<void> {
    await ensurePrivateDir(this.dir);
    await writeFileAtomic(this.statePath, JSON.stringify(state, null, 2) + "\n", 0o600);
  }

  /** Resolves once every write handed in so far has ended. */
  async idle(): Promise<void> {
    await this.chain;
  }
}
