import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * An offline stand-in for the Infisical endpoints the plugin uses, following the shapes and
 * errors observed against Infisical Cloud (EU) for an Agent Vault project member.
 */

export interface MockService {
  name: string;
  type?: string;
  hostPattern: string;
  bundles?: string[];
}

export interface MockSession {
  id: string;
  token: string;
  services: string[];
  label: string | null;
  metadata: Record<string, string>;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  owner: string;
}

export const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
export const CLIENT_SECRET = "s3cr3t-client-secret-value-for-tests-only-0123456789abcdef";
export const PROJECT_ID = "00000000-0000-4000-8000-000000000001";

export class MockInfisical {
  services: MockService[] = [];
  sessions: MockSession[] = [];
  calls: Array<{ method: string; path: string }> = [];
  accessTokens = new Set<string>();
  /** Milliseconds to wait before answering, per path prefix. */
  delays: Record<string, number> = {};
  /** Answer every request with this status, for outage tests. */
  failAll: number | null = null;
  loginCount = 0;
  /** Login attempts, successful or not. */
  loginAttempts = 0;
  /** Answer logins the way Infisical does after too many failures. */
  lockedOut = false;
  /** Answer logins with this status, such as 429 for a rate limit. */
  loginStatus: number | null = null;
  /** Answer logins like a gateway that repeats the request body in its error. */
  loginEcho = false;
  /** The CA this server hands out as an Agent Vault proxy at /_agent-vault/ca; null answers 404. */
  caPem: string | null = null;
  /** The mock's clock, replaceable for tests that move time forward. */
  now: () => number = Date.now;
  private server: Server | null = null;
  url = "";

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  /** Simulates an expired access token. */
  expireAccessTokens(): void {
    this.accessTokens.clear();
  }

  activeSessions(): MockSession[] {
    const now = this.now();
    return this.sessions.filter((s) => !s.revokedAt && (!s.expiresAt || Date.parse(s.expiresAt) > now));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    this.calls.push({ method: req.method ?? "", path: url.pathname });
    const delay = Object.entries(this.delays).find(([prefix]) => url.pathname.startsWith(prefix))?.[1];
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const send = (status: number, payload: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const fail = (status: number, error: string, message: string) =>
      send(status, { reqId: "req-mock", statusCode: status, message, error });

    if (this.failAll) return fail(this.failAll, "Internal", "mock outage");

    if (req.method === "GET" && url.pathname === "/_agent-vault/ca") {
      if (!this.caPem) return fail(404, "NotFound", "Not found");
      return send(200, { certificate: this.caPem, fingerprint: "SHA256:00", name: "mock", proxyId: "p1" });
    }

    if (req.method === "POST" && url.pathname === "/api/v1/auth/universal-auth/login") {
      this.loginAttempts++;
      if (this.loginStatus) return fail(this.loginStatus, "RateLimitExceeded", "Rate limit exceeded");
      if (this.loginEcho) return fail(400, "BadRequest", `Rejected body ${JSON.stringify(body)}`);
      if (this.lockedOut) {
        return fail(401, "UnauthorizedError", "This identity auth method is temporarily locked, please try again later");
      }
      if (body.clientId !== CLIENT_ID || body.clientSecret !== CLIENT_SECRET) {
        return fail(401, "UnauthorizedError", "Invalid credentials");
      }
      this.loginCount++;
      const token = "at_" + randomBytes(12).toString("hex");
      this.accessTokens.add(token);
      return send(200, { accessToken: token, expiresIn: 2592000, accessTokenMaxTTL: 2592000, tokenType: "Bearer" });
    }

    const auth = req.headers.authorization?.replace(/^Bearer /, "");
    if (!auth || !this.accessTokens.has(auth)) {
      return fail(401, "UnauthorizedError", "Token missing or expired");
    }
    const projectId = url.searchParams.get("projectId") ?? body.projectId;

    if (url.pathname.startsWith("/api/v1/agent-vault/") && !url.pathname.includes("/revoke") && projectId !== PROJECT_ID) {
      return fail(403, "ProjectMembershipNotFound", `You are not a member of this project with ID ${projectId}.`);
    }

    if (req.method === "GET" && url.pathname === "/api/v1/agent-vault/services") {
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (limit > 100) return fail(422, "ValidationFailure", "limit too large");
      const all = this.services.map((s) => ({
        id: randomUUID(),
        name: s.name,
        description: null,
        type: s.type ?? "http",
        hostPattern: s.hostPattern,
        allowedMethods: null,
        allowedPathPrefixes: null,
        accessBundles: (s.bundles ?? ["bundle"]).map((b) => ({ id: randomUUID(), name: b })),
        credential: { type: "bearer", headerName: "Authorization", headerPrefix: "Bearer", memberProvidedFields: [] },
      }));
      return send(200, { services: all.slice(offset, offset + limit), totalCount: all.length });
    }

    if (req.method === "POST" && url.pathname === "/api/v1/agent-vault/sessions") {
      const names: string[] = body.services ?? [];
      for (const name of names) {
        if (!this.services.some((s) => s.name === name)) {
          return fail(
            400,
            "ServiceNotGranted",
            `You can't use a service called '${name}'. Check the name, or ask an Agent Vault admin to grant you an access bundle that holds it.`,
          );
        }
      }
      const chosen = names.map((n) => this.services.find((s) => s.name === n)!);
      for (let i = 0; i < chosen.length; i++) {
        for (let j = i + 1; j < chosen.length; j++) {
          const a = chosen[i].hostPattern.split(",").map((h) => h.trim().toLowerCase());
          const b = chosen[j].hostPattern.split(",").map((h) => h.trim().toLowerCase());
          const shared = a.filter((h) => b.includes(h));
          if (shared.length) {
            return fail(
              400,
              "ServiceHostConflict",
              `The services '${chosen[i].name}' and '${chosen[j].name}' both cover ${shared.join(", ")}:443, so one session can't carry both. Leave one of them out.`,
            );
          }
        }
      }
      const ttl = String(body.ttl ?? "7d");
      const m = /^(\d+)([mhd])$/.exec(ttl);
      const ms = m ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"] : 0;
      const now = new Date(this.now());
      const session: MockSession = {
        id: randomUUID(),
        token: "agv_" + randomBytes(32).toString("base64url"),
        services: names,
        label: body.label ?? null,
        metadata: body.metadata ?? {},
        createdAt: now.toISOString(),
        expiresAt: ms ? new Date(now.getTime() + ms).toISOString() : null,
        revokedAt: null,
        owner: auth,
      };
      this.sessions.push(session);
      return send(200, {
        session: {
          id: session.id,
          projectId,
          label: session.label,
          metadata: session.metadata,
          token: session.token,
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
          accessBundle: null,
          services: chosen.map((s) => ({ id: randomUUID(), name: s.name, type: "http", description: null, hostPattern: s.hostPattern, isInline: false })),
          skills: [],
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/agent-vault/sessions") {
      if (url.searchParams.get("scope") === "all") {
        return fail(403, "PermissionDenied", "You are not allowed to read-any on agent-vault-sessions");
      }
      const filters: Array<[string, string]> = [];
      for (const raw of url.searchParams.getAll("metadata")) {
        const i = raw.indexOf("=");
        if (i <= 0) return fail(422, "ValidationFailure", "Filter metadata as key=value, such as metadata=runId=8812");
        filters.push([raw.slice(0, i), raw.slice(i + 1)]);
      }
      const status = url.searchParams.get("status");
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const list = (status === "active" ? this.activeSessions() : this.sessions).filter((s) =>
        filters.every(([k, v]) => s.metadata[k] === v),
      );
      return send(200, {
        sessions: list.slice(offset, offset + limit).map((s) => ({
          id: s.id,
          label: s.label,
          metadata: s.metadata,
          status: s.revokedAt ? "revoked" : "active",
          expiresAt: s.expiresAt,
          revokedAt: s.revokedAt,
          createdAt: s.createdAt,
        })),
        totalCount: list.length,
      });
    }

    const revoke = /^\/api\/v1\/agent-vault\/sessions\/([^/]+)\/revoke$/.exec(url.pathname);
    if (req.method === "POST" && revoke) {
      const session = this.sessions.find((s) => s.id === revoke[1]);
      if (!session) return fail(404, "NotFound", `Session with ID '${revoke[1]}' not found`);
      session.revokedAt ??= new Date().toISOString();
      return send(200, { session: { id: session.id, status: "revoked", revokedAt: session.revokedAt } });
    }

    return fail(404, "NotFound", `Route ${req.method}:${url.pathname} not found`);
  }
}
