import { createHash } from "node:crypto";
import type { CatalogService } from "../shared/rpc";

/**
 * A small client for the Infisical endpoints this plugin uses. Every call works with the
 * permissions of an Agent Vault project member. Errors never carry a token, the client secret,
 * or a request body.
 */

/** The code of the error a retired client gives once it would have to log in again. */
export const CONNECTION_REPLACED = "ConnectionReplaced";

export class InfisicalError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** Infisical's `error` field, such as `ServiceNotGranted`; null for network errors. */
    readonly code: string | null,
  ) {
    super(message);
    this.name = "InfisicalError";
  }
}

export interface InfisicalOptions {
  baseUrl: string;
  projectId: string;
  readClientId(): Promise<string>;
  readClientSecret(): Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Log in again once when Infisical rejects the access token. Off for the connection test. */
  relogin?: boolean;
}

export interface CreatedSession {
  id: string;
  token: string;
  expiresAt: string | null;
  createdAt: string;
  services: string[];
}

export interface ListedSession {
  id: string;
  status: string;
  expiresAt: string | null;
  metadata: Record<string, string>;
}

/**
 * Infisical locks Universal Auth after a few failed logins (by default 3 within 30 s, for 5
 * minutes). Credentials Infisical refused are not tried again for a minute, by any client in this
 * process: launches, the leftover check and the connection test then share one failure. Keyed by a
 * hash, so the map holds no secret.
 */
const LOGIN_RETRY_MS = 60_000;
const refusedLogins = new Map<string, { at: number; error: InfisicalError }>();

/** For tests. */
export function forgetRefusedLogins(): void {
  refusedLogins.clear();
}

const PAGE = 100;
const MAX_PAGES = 50;
/** The most sessions or services one list call returns. */
export const LIST_LIMIT = PAGE * MAX_PAGES;

export class InfisicalClient {
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  private loginInFlight: Promise<string> | null = null;
  private retired = false;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly base: string;

  constructor(private readonly options: InfisicalOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.base = options.baseUrl.replace(/\/+$/, "");
  }

  /** Drops the cached access token, for example after the credential files changed. */
  forgetLogin(): void {
    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
  }

  /**
   * For a client whose connection was replaced: it keeps its access token for revocations but does
   * not log in again, as the credential files may hold another identity by then, meant for another
   * Infisical.
   */
  retire(): void {
    this.retired = true;
  }

  /** Logs in (or reuses a valid access token) to check the credentials. */
  async checkLogin(signal?: AbortSignal): Promise<void> {
    await this.login(signal);
  }

  async listServices(signal?: AbortSignal): Promise<CatalogService[]> {
    const out: CatalogService[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        projectId: this.options.projectId,
        limit: String(PAGE),
        offset: String(page * PAGE),
      });
      const body = (await this.request("GET", `/api/v1/agent-vault/services?${query}`, undefined, signal)) as {
        services?: unknown[];
        totalCount?: number;
      };
      const items = Array.isArray(body.services) ? body.services : [];
      for (const item of items) {
        const service = toCatalogService(item);
        if (service) out.push(service);
      }
      const total = typeof body.totalCount === "number" ? body.totalCount : 0;
      if (items.length < PAGE || (page + 1) * PAGE >= total) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createSession(
    input: { services: string[]; ttl: string; label: string; metadata: Record<string, string> },
    signal?: AbortSignal,
  ): Promise<CreatedSession> {
    const body = (await this.request(
      "POST",
      "/api/v1/agent-vault/sessions",
      { projectId: this.options.projectId, ...input },
      signal,
    )) as { session?: Record<string, unknown> };
    const session = body.session;
    const token = session?.token;
    if (!session || typeof session.id !== "string" || typeof token !== "string" || !token) {
      throw new InfisicalError("Infisical returned a session without a token", 200, null);
    }
    const services = Array.isArray(session.services)
      ? session.services
          .map((s) => (s && typeof s === "object" ? (s as { name?: unknown }).name : null))
          .filter((n): n is string => typeof n === "string")
      : input.services;
    return {
      id: session.id,
      token,
      expiresAt: typeof session.expiresAt === "string" ? session.expiresAt : null,
      createdAt: typeof session.createdAt === "string" ? session.createdAt : new Date(this.now()).toISOString(),
      services,
    };
  }

  /** The caller's own active sessions whose metadata matches every given pair. */
  async listOwnActiveSessions(
    metadata: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ListedSession[]> {
    const out: ListedSession[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        projectId: this.options.projectId,
        scope: "mine",
        status: "active",
        limit: String(PAGE),
        offset: String(page * PAGE),
      });
      for (const [key, value] of Object.entries(metadata)) query.append("metadata", `${key}=${value}`);
      const body = (await this.request("GET", `/api/v1/agent-vault/sessions?${query}`, undefined, signal)) as {
        sessions?: unknown[];
        totalCount?: number;
      };
      const items = Array.isArray(body.sessions) ? body.sessions : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const s = item as Record<string, unknown>;
        if (typeof s.id !== "string") continue;
        out.push({
          id: s.id,
          status: typeof s.status === "string" ? s.status : "active",
          expiresAt: typeof s.expiresAt === "string" ? s.expiresAt : null,
          metadata: isStringRecord(s.metadata) ? s.metadata : {},
        });
      }
      const total = typeof body.totalCount === "number" ? body.totalCount : 0;
      if (items.length < PAGE || (page + 1) * PAGE >= total) break;
    }
    return out;
  }

  async revokeSession(id: string, signal?: AbortSignal): Promise<void> {
    await this.request("POST", `/api/v1/agent-vault/sessions/${encodeURIComponent(id)}/revoke`, undefined, signal);
  }

  private async login(signal?: AbortSignal): Promise<string> {
    if (this.accessToken && this.now() < this.accessTokenExpiresAt - 60_000) return this.accessToken;
    if (this.retired) {
      throw new InfisicalError(
        "The Infisical connection was replaced; its access token is no longer valid",
        null,
        CONNECTION_REPLACED,
      );
    }
    if (!this.loginInFlight) {
      this.loginInFlight = (async () => {
        const [clientId, clientSecret] = await Promise.all([
          this.options.readClientId(),
          this.options.readClientSecret(),
        ]);
        const key = createHash("sha256").update(`${this.base}\0${clientId}\0${clientSecret}`).digest("hex");
        const refused = refusedLogins.get(key);
        if (refused && this.now() - refused.at < LOGIN_RETRY_MS) throw refused.error;
        const response = await this.send(
          "POST",
          "/api/v1/auth/universal-auth/login",
          { clientId, clientSecret },
          null,
          signal,
        );
        if (!response.ok) {
          // A gateway may echo the request; the secret must not reach logs or the app.
          const error = await toError(response, "Login to Infisical failed", [clientSecret, clientId]);
          // Refused credentials only; a rate limit (429) says nothing about them.
          if (response.status === 400 || response.status === 401 || response.status === 403) {
            for (const [k, v] of refusedLogins) if (this.now() - v.at >= LOGIN_RETRY_MS) refusedLogins.delete(k);
            refusedLogins.set(key, {
              at: this.now(),
              error: new InfisicalError(
                `${error.message}. Not tried again with the same credentials for a minute, to stay clear of Infisical's lockout`,
                error.status,
                error.code,
              ),
            });
          }
          throw error;
        }
        refusedLogins.delete(key);
        const body = (await response.json().catch(() => ({}))) as {
          accessToken?: unknown;
          expiresIn?: unknown;
        };
        if (typeof body.accessToken !== "string" || !body.accessToken) {
          throw new InfisicalError("Infisical login returned no access token", response.status, null);
        }
        const lifetime = typeof body.expiresIn === "number" && body.expiresIn > 0 ? body.expiresIn : 600;
        this.accessToken = body.accessToken;
        this.accessTokenExpiresAt = this.now() + lifetime * 1000;
        return body.accessToken;
      })().finally(() => {
        this.loginInFlight = null;
      });
    }
    // Every caller waits only as long as its own signal allows: a login that hangs (a credential
    // file that does not answer) must not hold up the others for good.
    return untilAborted(this.loginInFlight, signal);
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.login(signal);
      const response = await this.send(method, path, body, token, signal);
      if (response.status === 401 && attempt === 0 && this.options.relogin !== false) {
        this.forgetLogin();
        continue;
      }
      if (!response.ok) throw await toError(response, `Infisical refused ${describe(method, path)}`, [token]);
      return response.json().catch(() => ({}));
    }
    throw new InfisicalError("Infisical rejected the access token twice", 401, null);
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    token: string | null,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    try {
      return await this.fetchImpl(this.base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (signal?.aborted) throw new InfisicalError("Infisical did not answer in time", null, null);
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      throw new InfisicalError(
        `Infisical is not reachable at ${this.base}${cause ? ` (${cause})` : ""}`,
        null,
        null,
      );
    }
  }
}

/** `promise`, or a timeout error once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const timedOut = () => new InfisicalError("Infisical did not answer in time", null, null);
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(timedOut());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(timedOut());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function describe(method: string, path: string): string {
  const clean = path.replace(/\?.*$/s, "").replace(/\/sessions\/[^/]+\/revoke$/, "/sessions/…/revoke");
  return `${method} ${clean}`;
}

/** `text` with every given value, also as escaped in JSON, replaced by `***`. */
function redact(text: string, values: readonly string[]): string {
  for (const value of values) {
    if (!value) continue;
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) text = text.split(form).join("***");
  }
  return text;
}

/** An error from Infisical's answer. `secrets` are taken out before the message is shortened. */
async function toError(response: Response, fallback: string, secrets: readonly string[]): Promise<InfisicalError> {
  let code: string | null = null;
  let message = "";
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string") code = body.error;
    if (typeof body.message === "string") message = body.message;
    else if (Array.isArray(body.message)) {
      message = body.message
        .map((m) => (m && typeof m === "object" ? String((m as { message?: unknown }).message ?? "") : ""))
        .filter(Boolean)
        .join("; ");
    }
  } catch {
    // Not JSON; keep the fallback.
  }
  const text = message ? `${fallback}: ${redact(message, secrets).slice(0, 400)}` : `${fallback} (HTTP ${response.status})`;
  return new InfisicalError(text, response.status, code ? redact(code, secrets) : null);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

function stringArrayOrNull(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
}

/** Keeps `http` and `mcp` services; other kinds are out of scope for this plugin. */
export function toCatalogService(value: unknown): CatalogService | null {
  if (!value || typeof value !== "object") return null;
  const s = value as Record<string, unknown>;
  if (typeof s.name !== "string") return null;
  if (s.type !== "http" && s.type !== "mcp") return null;
  const bundles = Array.isArray(s.accessBundles)
    ? s.accessBundles
        .map((b) => (b && typeof b === "object" ? (b as { name?: unknown }).name : null))
        .filter((n): n is string => typeof n === "string")
    : [];
  return {
    name: s.name,
    type: s.type,
    description: typeof s.description === "string" ? s.description : null,
    hostPattern: typeof s.hostPattern === "string" ? s.hostPattern : null,
    allowedMethods: stringArrayOrNull(s.allowedMethods),
    allowedPathPrefixes: stringArrayOrNull(s.allowedPathPrefixes),
    bundles,
  };
}
