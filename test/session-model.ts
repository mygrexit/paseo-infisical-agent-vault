import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type fc from "fast-check";
import { createPlugin, type TimeLimit } from "../server/plugin";
import { forgetRefusedLogins, InfisicalClient, toCatalogService } from "../server/infisical";
import { buildEnv } from "../server/env";
import { expandEntries } from "../shared/assignment";
import { hostKeys } from "../shared/hosts";
import { assignedServices, type Settings } from "../shared/settings";
import { CLIENT_ID, CLIENT_SECRET, MockInfisical, PROJECT_ID } from "./mock-infisical";
import { createHarness, must, nth, openRequest } from "./harness";

/*
 * A model of the session lifecycle, used by test/session.model.test.ts to check these invariants
 * against the real plugin, the test harness and two mock Infisicals:
 *
 * - S1: After a revoke of a project, a stop, a connection change or a credential change completes,
 *   no session that was created before (or whose creation was under way) is active in Infisical,
 *   except when revocation itself failed (then it is reported).
 * - S2: A launch's AGENT_VAULT_PROXY carries a token issued by the connection whose settings
 *   provided the proxy URL, CA file, Git URLs and general-proxy flag of that same launch.
 * - S3: After a catalog refresh, no session handed to a launch holds a service the project's
 *   assignment does not reach with that catalog.
 * - S4: An untrusted workspace never gets a session.
 * - S6: Tokens, access tokens and client secrets never appear in logs, errors, RPC answers or the
 *   settings.
 *
 * And, from the review of PR 3:
 * - S1-lost: a session Infisical created although its answer never reached the plugin is revoked
 *   once the checks for leftovers had their turn. Excused only for a session of a connection that
 *   was replaced, when the log says such sessions may stay active until they expire. In a run with
 *   a stop, it is checked at the stop (excused for the connection in use when the stop's log says
 *   the next start revokes it) and again after the plugin was started anew on the same data.
 * - S1-over: a session is not revoked while it fits the assignment and nothing else ends it.
 * - S5-renew: a session past half its lifetime is renewed (or the panel says why not); a launch
 *   that ran out of time mid-way never stops its project from renewing.
 *
 * And, from the final review:
 * - S7: once everything has settled, no active session of the connection in use holds a service
 *   the project's assignment as last saved does not reach with the catalog as the plugin last read
 *   it, unless its revocation failed and the log says so. Checked after every settle.
 *
 * The plugin runs on the model's clock (`time` events move it and run the plugin's upkeep), with
 * time limits the model decides: a launch or stop marked short runs out of time when the pacer
 * opens its gate. Workspace lookups pass a gate too, so a launch can run out of time during one.
 *
 * Every request the plugin sends to Infisical passes two gates: one before the mock sees it and
 * one before the plugin sees the answer. A pacer decides when a gate opens: in the random tests
 * it is fast-check's scheduler, so the order of requests, answers and events is random but follows
 * from the seed; in the example tests it holds chosen requests until the test lets them go.
 *
 * The world records what happened on a logical clock (`tick`): which launch got which token
 * under which settings, which connection asked for which session and when, when Infisical
 * confirmed a revocation, and every text the plugin let out. The checks compare these records.
 * Tokens and secrets stay inside the test: messages name a session by its number ("session #3").
 */

export type ConnName = "A" | "B" | "A-other";
export type MockName = "A" | "B";

export type ModelEvent =
  | { t: "launch"; kind: "agent" | "terminal" | "command"; ws: string; short?: boolean }
  | { t: "revoke"; project: string }
  | { t: "assign"; project: string; entries: string[] }
  /** The project's entries written another way that reaches the same services (`pick` chooses how). */
  | { t: "reexpress"; project: string; pick: number }
  | { t: "proxy"; pick: number; caFile: number; git: boolean; general: boolean }
  | { t: "connection"; to: ConnName; pick: number }
  | { t: "credSave" }
  | { t: "credDelete" }
  | { t: "catalog"; service: string; bundle: string; refresh: boolean }
  | { t: "untrusted"; ws: string }
  | { t: "trust"; ws: string }
  | { t: "glitch"; mock: MockName; n: number; lost?: boolean }
  | { t: "status"; project: string }
  | { t: "time"; minutes: number }
  | { t: "stop"; short?: boolean };

export interface ModelConfig {
  onFailure: "start-without" | "block";
  conn: ConnName;
  /** Entries of prj-a, prj-b and the defaults (used by prj-c). */
  assignA: string[];
  assignB: string[];
  defaults: string[];
}

/** Opens a gate when it sees fit. */
export interface Pacer {
  gate(label: string): Promise<void>;
}

/**
 * What the checks report. S1 and S3 come in parts, so a failure says which part broke (PR 2 found
 * the code of then kept only some of them):
 * - S1: the sessions an operation must end are revoked once everything has settled.
 * - S1-known: sessions the plugin had received before the operation began are revoked when it
 *   completes, unless another such operation was still running when it began.
 * - S1-strict: the rest of S1 as written: also sessions under way when the operation began or
 *   asked for while it ran, and operations that began while another one ran.
 * - S1-handout: no launch that starts after the operation completed gets one of those sessions.
 * - S2-latest: once everything has settled, a launch gets the settings as last saved (not part of
 *   S2 as written, which asks only for one consistent snapshot, possibly an old one).
 * - S1-stop: a stop that ran out of time is excused from S1-known and S1-strict (Paseo ends the
 *   plugin then; the next start's check for leftovers revokes what is left), but must say so in
 *   the log when sessions it should end are still active.
 * - S1-lost, S1-over, S5-renew: see the top of this file.
 * - S3: checked against the catalog the refresh returned.
 * - S3-asked: checked against the catalog as it was when the refresh was asked for.
 */
export type Invariant =
  | "S1"
  | "S1-known"
  | "S1-strict"
  | "S1-handout"
  | "S1-stop"
  | "S1-lost"
  | "S1-over"
  | "S2"
  | "S2-latest"
  | "S3"
  | "S3-asked"
  | "S4"
  | "S5-renew"
  | "S6"
  | "S7";

export const ALL_INVARIANTS: Invariant[] = [
  "S1",
  "S1-known",
  "S1-strict",
  "S1-handout",
  "S1-stop",
  "S1-lost",
  "S1-over",
  "S2",
  "S2-latest",
  "S3",
  "S3-asked",
  "S4",
  "S5-renew",
  "S6",
  "S7",
];

export interface Violation {
  inv: Invariant;
  message: string;
}

/** Host pattern of each service; it never changes, only bundle membership does. */
export const SERVICE_HOSTS: Record<string, string> = {
  "svc-git": "git-a.example",
  "svc-api": "api.example",
  "svc-api2": "api.example",
  "svc-mail": "mail.example",
};
const INITIAL_BUNDLES: Record<string, string[]> = {
  "svc-git": ["core"],
  "svc-api": ["core", "extra"],
  "svc-api2": ["extra"],
  "svc-mail": ["extra"],
};
export const BUNDLES = ["core", "extra"];
export const ENTRY_POOL = ["svc-git", "svc-api", "svc-api2", "svc-mail", "bundle:core", "bundle:extra", "bundle:gone"];

export const WORKSPACES: Record<string, string> = {
  wsA1: "prj-a",
  wsA2: "prj-a",
  wsB1: "prj-b",
  wsC1: "prj-c",
  // Untrusted from an earlier run: in the plugin's own record only, not in the metadata.
  wsU0: "prj-a",
  // Created untrusted by an event.
  wsU1: "prj-a",
  wsU2: "prj-b",
};
export const CREATED_WS = ["wsU1", "wsU2"];
/** Where the launches after the run go that check S2-latest. */
export const PROBE_WS = ["wsA1", "wsB1", "wsC1"];
export const PROJECTS = ["prj-a", "prj-b", "prj-c"];

export const OTHER_PROJECT_ID = "00000000-0000-4000-8000-000000000002";
export const PROXIES: Record<MockName, string[]> = {
  A: ["http://proxy-a1.internal:17323", "http://proxy-a2.internal:17323"],
  B: ["http://proxy-b1.internal:17323", "http://proxy-b2.internal:17323"],
};
export const CA_FILES = ["/etc/agent-vault/ca-1.pem", "/etc/agent-vault/ca-2.pem"];
export const GIT_URL = "https://git-a.example/";

const mockOf = (conn: ConnName): MockName => (conn === "B" ? "B" : "A");

function connectionKey(s: Settings): string {
  return JSON.stringify([s.infisicalUrl, s.projectId, s.clientIdFile, s.clientSecretFile]);
}

export function describeEvent(e: ModelEvent): string {
  switch (e.t) {
    case "launch":
      return `${e.kind} launch in ${e.ws}${e.short ? " (runs out of time when the pacer says)" : ""}`;
    case "revoke":
      return `panel revoke of ${e.project}`;
    case "assign":
      return `assign ${e.project} = [${e.entries.join(", ")}]`;
    case "reexpress":
      return `write the entries of ${e.project} another way with the same services (#${e.pick})`;
    case "proxy":
      return `proxy settings: proxy #${e.pick}, CA #${e.caFile}, git ${e.git ? "on" : "off"}, general proxy ${e.general ? "on" : "off"}`;
    case "connection":
      return `connection -> ${e.to} (proxy #${e.pick})`;
    case "credSave":
      return "save credentials";
    case "credDelete":
      return "delete credentials";
    case "catalog":
      return `catalog: toggle ${e.service} in bundle ${e.bundle}${e.refresh ? ", then refresh" : ""}`;
    case "untrusted":
      return `create untrusted workspace ${e.ws}`;
    case "trust":
      return `trust ${e.ws}`;
    case "glitch":
      return e.lost
        ? `next ${e.n} answer(s) of Infisical ${e.mock} lost (503 after the request went through)`
        : `next ${e.n} request(s) to Infisical ${e.mock} fail with 503`;
    case "status":
      return `status of ${e.project}`;
    case "time":
      return `${e.minutes} minutes pass`;
    case "stop":
      return `stop the plugin${e.short ? " (runs out of time when the pacer says)" : ""}`;
  }
}

interface SessionRec {
  n: number;
  id: string;
  token: string;
  mock: MockName;
  conn: number;
  project: string;
  services: string[];
  /** When the plugin asked for it. */
  asked: number;
  /** When Infisical created it. */
  created: number;
  /** When the plugin got the answer; null when the answer was lost. */
  delivered: number | null;
  /** Infisical created it, but the plugin got an error instead of the answer. */
  lost: boolean;
  /** Expiry on the model's clock, in milliseconds. */
  expiresAt: number | null;
  /** When the plugin first asked to revoke it. */
  revokeAsked: number | null;
  /** When Infisical confirmed the revocation. */
  revoked: number | null;
  /** When a revocation was refused or failed, if ever. */
  revokeFailed: number[];
}

interface ApiRec {
  k: number;
  /** Which start of the plugin made it (the model starts it again after a stop). */
  instance: number;
  settings: Settings;
  mock: MockName;
  /** When the plugin made it. */
  made: number;
  /** When the plugin first used this connection. */
  firstUse: number | null;
  /** When the plugin replaced it. */
  retired: number | null;
}

interface LaunchRec {
  n: number;
  event: number;
  kind: string;
  ws: string;
  project: string;
  start: number;
  end: number | null;
  env: Record<string, string> | null;
  error: string | null;
  /** It runs out of time when the pacer opens its gate. */
  short: boolean;
}

/**
 * An operation after which S1 holds: panel revoke, credential change, connection change, stop.
 * A panel revoke, a credential change and a stop complete when their RPC or stop call returns. A
 * connection change begins when the plugin retires the old client and completes when it first
 * uses the new one; it has no answer of its own. (Since PR 3 the plugin retires the old client
 * after revoking its sessions, just before it makes the new one, so the recorded start is late;
 * the scope below does not depend on it, and every part of S1 is checked.) A panel revoke must end the project's sessions
 * asked for before it began; the others every session asked for before they completed (a
 * connection change: every session of the connections before).
 */
interface OpRec {
  label: string;
  kind: "revoke" | "credentials" | "connection" | "stop";
  start: number;
  end: number | null;
  /** Which sessions it must end. */
  scope: (s: SessionRec) => boolean;
  /** False when the operation itself failed, or changed nothing (deleting absent credentials). */
  counts: boolean;
  /** A stop marked short: when its time limit passed. */
  short?: boolean;
  budgetPassed?: number;
}

interface RefreshRec {
  start: number;
  end: number | null;
  ok: boolean;
  /** The catalog the refresh returned. */
  returned: CatalogEntry[];
}

interface CatalogEntry {
  name: string;
  hostPattern: string;
  bundles: string[];
}

const OUTAGE = JSON.stringify({ statusCode: 503, message: "mock outage", error: "Internal" });

const BUSY_RESOURCES = new Set(["FSReqPromise", "FSReqCallback", "CloseReq", "GetAddrInfoReqWrap"]);

export class World {
  readonly h: ReturnType<typeof createHarness>;
  readonly logs: string[] = [];
  /** Texts that leave the plugin other than logs: RPC answers, errors. */
  readonly texts: Array<{ where: string; text: string }> = [];
  readonly history: Array<{ values: Settings; tick: number }> = [];
  readonly apis: ApiRec[] = [];
  readonly sessions: SessionRec[] = [];
  readonly launches: LaunchRec[] = [];
  readonly ops: OpRec[] = [];
  readonly refreshes: RefreshRec[] = [];
  readonly catalogs: Array<{ tick: number; services: CatalogEntry[] }> = [];
  readonly untrustedSpans = new Map<string, Array<{ from: number; to: number | null }>>();
  readonly pending = new Set<Promise<unknown>>();
  /** When a service list reached the plugin. */
  readonly catalogReads: number[] = [];
  /** Each service list that reached the plugin: when, through which connection, what it held. */
  readonly catalogLists: Array<{ tick: number; api: number; services: CatalogEntry[] }> = [];
  /** The model's clock, in milliseconds, and when it moved. */
  clock = Date.now();
  readonly clockLog: Array<{ tick: number; clock: number }> = [];
  stopped = false;
  /** How often the plugin was started. */
  instance = 0;
  /** The connection in use when the plugin was last stopped. */
  private apiAtStop: number | null = null;
  private time = 0;
  /** The plugin's periodic upkeep, run by `time` events. */
  private upkeep: (() => void) | null = null;
  /** The launch whose hook is being called, for its time limit. */
  private launching: LaunchRec | null = null;
  private stopOp: OpRec | null = null;
  private readonly lost: Record<MockName, number> = { A: 0, B: 0 };
  private inflight = 0;
  private idleWaiters: Array<() => void> = [];
  private readonly glitches: Record<MockName, number> = { A: 0, B: 0 };
  private bundles = new Map<string, Set<string>>();
  private conn: ConnName;
  private stopPlugin: (() => Promise<void>) | null = null;
  private readonly dataDir: string;

  constructor(
    readonly mocks: Record<MockName, MockInfisical>,
    readonly pacer: Pacer,
    readonly config: ModelConfig,
  ) {
    this.conn = config.conn;
    for (const m of Object.values(mocks)) {
      m.sessions = [];
      m.calls = [];
      m.delays = {};
      m.failAll = null;
      m.now = () => this.clock;
    }
    for (const [name, bundles] of Object.entries(INITIAL_BUNDLES)) this.bundles.set(name, new Set(bundles));
    this.publishCatalog();
    forgetRefusedLogins();

    this.h = createHarness({});
    this.dataDir = join(this.h.dir, "data");
    const credentialDir = join(this.dataDir, "credentials");
    mkdirSync(credentialDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(credentialDir, "client-id"), CLIENT_ID + "\n", { mode: 0o600 });
    writeFileSync(join(credentialDir, "client-secret"), CLIENT_SECRET + "\n", { mode: 0o600 });
    writeFileSync(join(this.dataDir, "untrusted.json"), '["wsU0"]\n', { mode: 0o600 });
    this.untrustedSpans.set("wsU0", [{ from: 0, to: null }]);
    for (const [id, projectId] of Object.entries(WORKSPACES)) {
      if (CREATED_WS.includes(id)) continue;
      this.h.workspaces.set(id, { id, projectId, projectDisplayName: projectId.toUpperCase() });
    }
    // Workspace lookups pass a gate, so a launch can run out of time during one.
    const ref = this.h.paseo.workspaces.ref;
    this.h.paseo.workspaces.ref = (id: string) => {
      const r = ref(id);
      return {
        ...r,
        refresh: async () => {
          await this.pacer.gate(`-> workspace lookup of ${id}`);
          return r.refresh();
        },
      };
    };
    this.setSettings({
      ...this.connectionSettings(config.conn),
      proxyUrl: nth(PROXIES[mockOf(config.conn)], 0),
      caFile: nth(CA_FILES, 0),
      clientIdFile: join(credentialDir, "client-id"),
      clientSecretFile: join(credentialDir, "client-secret"),
      onFailure: config.onFailure,
      assignments: { "prj-a": config.assignA, "prj-b": config.assignB },
      defaultServices: config.defaults,
    });
  }

  tick(): number {
    return ++this.time;
  }

  /** Starts the plugin; its first settings read and the leftover check run through the gates. */
  start(): void {
    this.instance++;
    this.stopPlugin = createPlugin(this.h.server, {
      hostId: "testhost-1234",
      daemonEnv: {},
      log: (m) => this.logs.push(m),
      pruneIntervalMs: 3_600_000,
      dataDir: this.dataDir,
      fetchCa: async () => {
        throw new Error("no CA fetch in the model");
      },
      createApi: (s) => this.createApi(s),
      now: () => this.clock,
      timeLimit: (_ms, purpose) => this.timeLimit(purpose),
      every: (_ms, upkeep) => {
        this.upkeep = upkeep;
        return () => {
          if (this.upkeep === upkeep) this.upkeep = null;
        };
      },
    });
  }

  /**
   * Starts the plugin anew on the same data folder and settings after a stop, as Paseo does after a
   * restart. Its check for leftovers then runs as at any start.
   */
  restart(): void {
    if (!this.stopped) throw new Error("restart() needs a stop first");
    this.stopped = false;
    this.start();
  }

  /** A time limit that passes only when the pacer opens its gate, for launches and stops marked short. */
  private timeLimit(purpose: "start" | "stop"): TimeLimit {
    const controller = new AbortController();
    const launch = purpose === "start" ? this.launching : null;
    if (purpose === "start") this.launching = null;
    const op = purpose === "stop" ? this.stopOp : null;
    const label = launch?.short ? `budget of launch #${launch.n} passes` : op?.short ? "budget of the stop passes" : null;
    if (label) {
      void this.pacer.gate(label).then(() => {
        if (op) op.budgetPassed ??= this.tick();
        controller.abort();
      });
    }
    return { signal: controller.signal, clear: () => undefined };
  }

  /** Moves the clock and runs the plugin's upkeep, as its timer would. */
  advance(minutes: number): void {
    this.clock += minutes * 60_000;
    this.clockLog.push({ tick: this.tick(), clock: this.clock });
    this.upkeep?.();
  }

  /** From now on Infisical answers every request. */
  calm(): void {
    this.glitches.A = this.glitches.B = 0;
    this.lost.A = this.lost.B = 0;
  }

  /** When the session expired on the model's clock, if it did. */
  private expiredAt(s: SessionRec): number | null {
    if (s.expiresAt === null) return null;
    return this.clockLog.find((c) => c.clock >= s.expiresAt!)?.tick ?? null;
  }

  /** The session was revoked or had expired by `tick`. */
  private endedBy(s: SessionRec, tick: number): boolean {
    const expired = this.expiredAt(s);
    return (s.revoked !== null && s.revoked <= tick) || (expired !== null && expired <= tick);
  }

  dispose(): void {
    rmSync(this.h.dir, { recursive: true, force: true });
  }

  private connectionSettings(conn: ConnName): Partial<Settings> {
    return {
      infisicalUrl: this.mocks[mockOf(conn)].url,
      projectId: conn === "A-other" ? OTHER_PROJECT_ID : PROJECT_ID,
    };
  }

  /** Saves settings the way the settings screen does; every saved version is kept. */
  private setSettings(patch: Partial<Settings>): void {
    this.h.setSettings(patch);
    this.history.push({ values: this.h.settings(), tick: this.tick() });
  }

  private publishCatalog(): void {
    const services: CatalogEntry[] = [...this.bundles]
      .filter(([, b]) => b.size > 0)
      .map(([name, b]) => ({ name, hostPattern: must(SERVICE_HOSTS, name), bundles: [...b].sort() }));
    for (const m of Object.values(this.mocks)) {
      m.services = services.map((s) => ({ name: s.name, hostPattern: s.hostPattern, bundles: [...s.bundles] }));
    }
    this.catalogs.push({ tick: this.tick(), services });
  }

  // ---- Infisical access, through the gates ----

  private createApi(s: Settings): InfisicalClient {
    const k = this.apis.length;
    const mock: MockName = s.infisicalUrl === this.mocks.B.url ? "B" : "A";
    const rec: ApiRec = { k, instance: this.instance, settings: s, mock, made: this.tick(), firstUse: null, retired: null };
    this.apis.push(rec);
    // A new connection is a connection change: every session of the ones before it must end. The
    // change began when the plugin retired the connection before it. The first connection after a
    // restart changes nothing: the stop ended the sessions before it.
    if (k > 0 && nth(this.apis, k - 1).instance === this.instance) {
      this.ops.push({
        label: `connection #${k} replacing the ones before`,
        kind: "connection",
        start: nth(this.apis, k - 1).retired ?? this.tick(),
        end: null,
        scope: (x) => x.conn < k,
        counts: true,
      });
    }
    const client = new InfisicalClient({
      baseUrl: s.infisicalUrl,
      projectId: s.projectId,
      // Read at once rather than in the background, so the order of events does not depend on
      // how fast the disk answers.
      readClientId: async () => readSecretFileNow("client ID", s.clientIdFile),
      readClientSecret: async () => readSecretFileNow("client secret", s.clientSecretFile),
      fetch: ((input: string | URL | Request, init?: RequestInit) => this.fetchFor(rec, input, init)) as typeof fetch,
    });
    const retire = client.retire.bind(client);
    client.retire = () => {
      rec.retired ??= this.tick();
      retire();
    };
    return client;
  }

  private async fetchFor(api: ApiRec, input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const asked = this.tick();
    if (api.firstUse === null) {
      api.firstUse = asked;
      const op = this.ops.find((o) => o.kind === "connection" && o.label.startsWith(`connection #${api.k} `));
      if (op) op.end = asked;
    }
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = url.pathname;
    const revokeMatch = /\/sessions\/([^/]+)\/revoke$/.exec(path);
    const kind = path.endsWith("/login")
      ? "login"
      : path.endsWith("/services")
        ? "list services"
        : revokeMatch
          ? "revoke"
          : method === "POST"
            ? "create session"
            : "list sessions";
    const revokedId = revokeMatch?.[1];
    const target = revokedId ? this.sessions.find((x) => x.id === decodeURIComponent(revokedId)) : undefined;
    const label = `conn #${api.k} (${api.mock}) ${kind}${target ? ` of session #${target.n}` : ""}`;
    if (target) target.revokeAsked ??= asked;
    await this.pacer.gate(`-> ${label}`);
    let status: number;
    let text: string;
    let lostAnswer = false;
    if (this.glitches[api.mock] > 0) {
      this.glitches[api.mock]--;
      status = 503;
      text = OUTAGE;
    } else {
      this.inflight++;
      try {
        const response = await fetch(input, init);
        status = response.status;
        text = await response.text();
      } catch (error) {
        // Given up by the plugin (its time ran out) or not sent.
        if (target) target.revokeFailed.push(this.tick());
        throw error;
      } finally {
        this.inflight--;
        if (this.inflight === 0) for (const w of this.idleWaiters.splice(0)) w();
      }
      if (this.lost[api.mock] > 0) {
        this.lost[api.mock]--;
        lostAnswer = true;
      }
    }
    const at = this.tick();
    let made: SessionRec | undefined;
    if (kind === "create session" && status === 200) {
      const body = JSON.parse(text) as {
        session: { id: string; token: string; services: Array<{ name: string }>; expiresAt: string | null };
      };
      const sent = JSON.parse(String(init.body)) as { metadata: Record<string, string> };
      made = {
        n: this.sessions.length + 1,
        id: body.session.id,
        token: body.session.token,
        mock: api.mock,
        conn: api.k,
        // A request without it gets a project no launch has, so S2 reports it.
        project: sent.metadata["paseo-project"] ?? "(none)",
        services: body.session.services.map((x) => x.name).sort(),
        asked,
        created: at,
        delivered: null,
        lost: lostAnswer,
        expiresAt: body.session.expiresAt ? Date.parse(body.session.expiresAt) : null,
        revokeAsked: null,
        revoked: null,
        revokeFailed: [],
      };
      this.sessions.push(made);
    }
    if (kind === "revoke" && target) {
      if (status === 200) target.revoked ??= at;
      else target.revokeFailed.push(at);
    }
    if (lostAnswer) {
      await this.pacer.gate(`<- ${label}: ${status}, lost (503)`);
      return new Response(OUTAGE, { status: 503, headers: { "content-type": "application/json" } });
    }
    await this.pacer.gate(`<- ${label}: ${status}`);
    if (made) made.delivered = this.tick();
    if (kind === "list services" && status === 200) {
      const tick = this.tick();
      this.catalogReads.push(tick);
      const listed = (JSON.parse(text) as { services: unknown[] }).services
        .map(toCatalogService)
        .filter((x) => x !== null)
        .map((x) => ({ name: x.name, hostPattern: x.hostPattern ?? "", bundles: [...x.bundles].sort() }));
      this.catalogLists.push({ tick, api: api.k, services: listed });
    }
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  }

  /**
   * Resolves once nothing outside the pacer is under way: no request on the wire and no file
   * access. Gates the pacer holds do not count.
   */
  async quiet(): Promise<void> {
    // File access shows up as active resources, but a chain of them can leave short gaps; after
    // any, wait a moment longer before calling it quiet.
    let sawFiles = false;
    for (let i = 0; i < 5_000; i++) {
      if (this.inflight > 0) {
        await new Promise<void>((r) => this.idleWaiters.push(r));
        continue;
      }
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const busy = process.getActiveResourcesInfo().some((r) => BUSY_RESOURCES.has(r));
      sawFiles ||= busy;
      if (busy || this.inflight > 0) continue;
      if (!sawFiles) return;
      sawFiles = false;
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  // ---- events ----

  private track(p: Promise<unknown>): void {
    const tracked = p.catch(() => undefined).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  private recordText(where: string, value: unknown): void {
    this.texts.push({ where, text: typeof value === "string" ? value : JSON.stringify(value) });
  }

  /** Starts an event; it runs on in the background. */
  run(e: ModelEvent, index: number): void {
    const tag = `event ${index + 1} (${describeEvent(e)})`;
    switch (e.t) {
      case "launch":
        return this.launch(e.kind, e.ws, index, e.short ?? false);
      case "revoke": {
        const op = this.op(tag, "revoke", (x) => x.project === e.project && x.asked < op.start);
        this.track(
          this.h
            .rpc("agent-vault.revoke", { projectId: e.project })
            .then((r) => this.recordText(tag, r))
            .catch((err: Error) => {
              op.counts = false;
              this.recordText(tag, err.message);
            })
            .finally(() => (op.end = this.tick())),
        );
        return;
      }
      case "assign": {
        const cur = this.h.settings();
        if (e.project === "default") this.setSettings({ defaultServices: e.entries });
        else this.setSettings({ assignments: { ...cur.assignments, [e.project]: e.entries } });
        return;
      }
      case "reexpress": {
        const cur = this.h.settings();
        const entries = e.project === "default" ? cur.defaultServices : assignedServices(cur, e.project);
        // The catalog the settings screen shows: the plugin's last read, else Infisical's.
        const catalog = this.catalogLists.at(-1)?.services ?? this.catalogs.at(-1)!.services;
        const ways = sameReachWays(entries, catalog);
        if (ways.length === 0) return;
        const next = nth(ways, e.pick % ways.length);
        if (e.project === "default") this.setSettings({ defaultServices: next });
        else this.setSettings({ assignments: { ...cur.assignments, [e.project]: next } });
        return;
      }
      case "proxy":
        this.setSettings({
          // nth, not [i]: a missing value in a settings patch would reset the setting silently.
          proxyUrl: nth(PROXIES[mockOf(this.conn)], e.pick),
          caFile: nth(CA_FILES, e.caFile),
          gitUrls: e.git ? [GIT_URL] : [],
          generalProxy: e.general,
        });
        return;
      case "connection":
        this.conn = e.to;
        this.setSettings({ ...this.connectionSettings(e.to), proxyUrl: nth(PROXIES[mockOf(e.to)], e.pick) });
        return;
      case "credSave":
      case "credDelete": {
        const save = e.t === "credSave";
        const op = this.op(tag, "credentials", (x) => x.asked < (op.end ?? Infinity));
        const call = save
          ? this.h.rpc("agent-vault.credentials.save", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
          : this.h.rpc("agent-vault.credentials.delete", {});
        this.track(
          call
            .then((r: { removed?: boolean }) => {
              if (!save && r.removed === false) op.counts = false;
              this.recordText(tag, r);
            })
            .catch((err: Error) => {
              op.counts = false;
              this.recordText(tag, err.message);
            })
            .finally(() => (op.end = this.tick())),
        );
        return;
      }
      case "catalog": {
        const set = this.bundles.get(e.service)!;
        if (set.has(e.bundle)) set.delete(e.bundle);
        else set.add(e.bundle);
        this.publishCatalog();
        if (!e.refresh) return;
        const rec: RefreshRec = { start: this.tick(), end: null, ok: false, returned: [] };
        this.refreshes.push(rec);
        this.track(
          this.h
            .rpc("agent-vault.catalog", { refresh: true })
            .then((r: { error: string | null; fetchedAt: string | null; services: CatalogEntry[] }) => {
              rec.ok = r.error === null && r.fetchedAt !== null;
              rec.returned = r.services.map((x) => ({ name: x.name, hostPattern: x.hostPattern, bundles: x.bundles }));
              this.recordText(tag, r);
            })
            .catch((err: Error) => this.recordText(tag, err.message))
            .finally(() => (rec.end = this.tick())),
        );
        return;
      }
      case "untrusted": {
        const projectId = must(WORKSPACES, e.ws);
        this.h.workspaces.set(e.ws, { id: e.ws, projectId, projectDisplayName: projectId.toUpperCase() });
        const spans = this.untrustedSpans.get(e.ws) ?? [];
        if (!spans.some((s) => s.to === null)) spans.push({ from: this.tick(), to: null });
        this.untrustedSpans.set(e.ws, spans);
        this.track(
          this.h
            .runHook("workspace.create.after", {
              workspace: { id: e.ws, projectId, cwd: "/", name: null, archivedAt: null, untrusted: true, metadata: {} },
            })
            .catch((err: Error) => this.recordText(tag, err.message)),
        );
        return;
      }
      case "trust": {
        const at = this.tick();
        for (const s of this.untrustedSpans.get(e.ws) ?? []) if (s.to === null) s.to = at;
        this.track(
          this.h
            .rpc("agent-vault.trust", { workspaceId: e.ws })
            .then((r) => this.recordText(tag, r))
            .catch((err: Error) => this.recordText(tag, err.message)),
        );
        return;
      }
      case "glitch":
        if (e.lost) this.lost[e.mock] += e.n;
        else this.glitches[e.mock] += e.n;
        return;
      case "time":
        this.advance(e.minutes);
        return;
      case "status":
        this.track(
          this.h
            .rpc("agent-vault.status", { projectId: e.project, workspaceId: "wsU1" })
            .then((r) => this.recordText(tag, r))
            .catch((err: Error) => this.recordText(tag, err.message)),
        );
        return;
      case "stop": {
        if (this.stopped || !this.stopPlugin) return;
        this.stopped = true;
        this.apiAtStop = this.apis.at(-1)?.k ?? null;
        const op = this.op(tag, "stop", (x) => x.asked < (op.end ?? Infinity));
        op.short = e.short ?? false;
        this.stopOp = op;
        const stopping = this.stopPlugin();
        this.stopOp = null;
        this.track(stopping.finally(() => (op.end = this.tick())));
        return;
      }
    }
  }

  private op(label: string, kind: OpRec["kind"], scope: (s: SessionRec) => boolean): OpRec {
    const op: OpRec = { label, kind, start: this.tick(), end: null, scope, counts: true };
    this.ops.push(op);
    return op;
  }

  private launch(kind: "agent" | "terminal" | "command", ws: string, index: number, short: boolean): void {
    const n = this.launches.length + 1;
    const rec: LaunchRec = {
      n,
      event: index,
      kind,
      ws,
      project: must(WORKSPACES, ws),
      start: this.tick(),
      end: null,
      env: null,
      error: null,
      short,
    };
    this.launches.push(rec);
    const [hook, request] =
      kind === "agent"
        ? ["agent.open.before", openRequest({ agentId: `agent-${n}`, workspaceId: ws })]
        : kind === "terminal"
          ? [
              "terminal.create.before",
              { workspaceId: ws, cwd: "/", source: "client", name: null, command: null, args: [], input: null, env: {} },
            ]
          : ["command.run.before", { workspaceId: ws, cwd: "/", purpose: "setup", command: "true", env: {} }];
    // The hook asks for its time limit before its first wait.
    this.launching = rec;
    const running = this.h.runHook(hook as string, { request });
    this.launching = null;
    this.track(
      running
        .then((out: { env?: Record<string, string> } | undefined) => {
          rec.env = out?.env ?? null;
        })
        .catch((err: Error) => {
          rec.error = err.message;
          this.recordText(`launch #${n} error`, err.message);
        })
        .finally(() => (rec.end = this.tick())),
    );
  }

  // ---- checks ----

  private sessionByToken(token: string): SessionRec | undefined {
    return this.sessions.find((s) => s.token === token);
  }

  private tokenOf(env: Record<string, string>): string | null {
    const token = /x-agent-vault:([^@]+)@/.exec(env.AGENT_VAULT_PROXY ?? "")?.[1];
    return token === undefined ? null : decodeURIComponent(token);
  }

  /** Launches that got a session, with that session. */
  private granted(): Array<{ l: LaunchRec; s: SessionRec | undefined }> {
    return this.launches
      .filter((l) => l.env && l.env.AGENT_VAULT_PROXY)
      .map((l) => ({ l, s: this.sessionByToken(this.tokenOf(l.env!) ?? "") }));
  }

  /** The connection a session record names. */
  private api(k: number): ApiRec {
    return nth(this.apis, k);
  }

  /** The settings that were current at `tick`. */
  private historyAt(tick: number): number {
    let i = 0;
    while ((this.history[i + 1]?.tick ?? Infinity) <= tick) i++;
    return i;
  }

  checkS1(which: Set<Invariant>, ops: OpRec[] = this.ops): Violation[] {
    const out: Violation[] = [];
    const failedBefore = (s: SessionRec, tick: number) => s.revokeFailed.some((t) => t <= tick);
    const reported = this.logs.some((l) => /could not revoke/.test(l));
    for (const op of ops) {
      if (!op.counts || op.end === null) continue;
      const end = op.end;
      // Sessions whose answer was lost are unknown to the plugin; S1-lost covers them.
      const scoped = this.sessions.filter((s) => op.scope(s) && s.asked < end && !s.lost);
      // A stop that ran out of time: Paseo ends the plugin then.
      const outOfTime = op.kind === "stop" && op.budgetPassed !== undefined && op.budgetPassed <= end;
      for (const s of scoped) {
        const excused = reported && failedBefore(s, Infinity);
        if (which.has("S1") && !this.endedBy(s, Infinity) && !excused) {
          out.push({ inv: "S1", message: `session #${s.n} (${s.project}) is still active after ${op.label}` });
        }
        if (outOfTime) {
          if (which.has("S1-stop") && !this.endedBy(s, end) && !(reported && failedBefore(s, end))) {
            if (!this.logs.some((l) => /stop ran out of time/.test(l))) {
              out.push({
                inv: "S1-stop",
                message: `session #${s.n} (${s.project}) was still active when ${op.label} ran out of time, and the log does not say so`,
              });
            }
          }
        } else if (!this.endedBy(s, end) && !(reported && failedBefore(s, end))) {
          const when = s.created > end ? "created only after it completed" : "not yet revoked when it completed";
          const known = s.delivered !== null && s.delivered < op.start && s.asked < op.start;
          // Another such operation was still running when this one began.
          const overlap = this.ops.find(
            (o) => o !== op && o.counts && o.start < op.start && op.start < (o.end ?? Infinity),
          );
          const how =
            s.asked >= op.start
              ? "asked for while it ran"
              : known
                ? "known to the plugin before it started"
                : "under way when it started";
          const inv: Invariant = known && !overlap ? "S1-known" : "S1-strict";
          if (which.has(inv)) {
            out.push({
              inv,
              message:
                `session #${s.n} (${s.project}, ${how}) was ${when}: ${op.label} [${op.start}..${end}]` +
                (overlap ? `, which began while ${overlap.label} ran` : ""),
            });
          }
        }
        if (which.has("S1-handout")) {
          for (const { l } of this.granted().filter((g) => g.s === s && g.l.start > end)) {
            out.push({
              inv: "S1-handout",
              message: `launch #${l.n} started after ${op.label} completed and got session #${s.n}`,
            });
          }
        }
      }
    }
    return out;
  }

  /**
   * S1-lost: run once the checks for leftovers had their turn (see `leftoverRounds`), or right after
   * a stop (`atStop`). A session of a connection that was replaced is excused when the log says
   * such sessions may stay active until they expire; at a stop, a session of the connection then in
   * use is excused when the stop's log says the next start revokes it (the model then starts the
   * plugin anew and checks again).
   */
  checkLost(atStop = false): Violation[] {
    const mayStay = this.logs.some((l) => /may stay active until they expire/.test(l));
    const nextStart = atStop && this.logs.some((l) => /the next start's check for leftovers revokes them/.test(l));
    return this.sessions
      .filter((s) => s.lost && !this.endedBy(s, Infinity))
      .filter((s) => !(mayStay && this.api(s.conn).retired !== null))
      .filter((s) => !(nextStart && s.conn === this.apiAtStop))
      .map((s) => ({
        inv: "S1-lost" as const,
        message:
          `session #${s.n} (${s.project}, conn #${s.conn}), created although its answer was lost, is still active ` +
          (atStop ? "after the stop" : "after the checks for leftovers"),
      }));
  }

  /**
   * S7: once everything has settled, no active session of the connection in use holds a service
   * the assignment as last saved does not reach with the catalog as the plugin last read it through
   * that connection. Sessions whose answer was lost are left to S1-lost; a session whose revocation
   * failed is excused when the log says so.
   */
  checkS7(): Violation[] {
    if (this.stopped) return [];
    const api = this.apis.at(-1);
    if (!api || api.retired !== null || api.instance !== this.instance) return [];
    const latest = this.history.at(-1)!.values;
    if (connectionKey(latest) !== connectionKey(api.settings)) return [];
    const read = this.catalogLists.filter((r) => r.api === api.k).at(-1);
    if (!read) return [];
    const reported = this.logs.some((l) => /could not revoke/.test(l));
    const out: Violation[] = [];
    for (const s of this.sessions) {
      if (s.conn !== api.k || s.lost || this.endedBy(s, Infinity)) continue;
      if (reported && s.revokeFailed.length > 0) continue;
      const reach = new Set(expandEntries(assignedServices(latest, s.project), read.services).services);
      const outside = s.services.filter((n) => !reach.has(n));
      if (outside.length > 0) {
        out.push({
          inv: "S7",
          message:
            `session #${s.n} (${s.project}) is still active and holds ${outside.join(", ")}, which the assignment ` +
            `[${assignedServices(latest, s.project).join(", ")}] no longer reaches with the catalog read at ${read.tick}`,
        });
      }
    }
    return out;
  }

  /**
   * S1-over: a session the plugin revoked must not have fitted the assignment all along. Excused
   * when an operation that ends it (panel revoke of its project, credential change, stop) began
   * before the revocation, when settings for another connection were saved, when the catalog changed or was read
   * between its request and the revocation (a service may have left it), or when some settings
   * saved from the time the plugin got it until the revocation make its assignment reach other
   * services with some catalog.
   */
  checkOver(): Violation[] {
    const out: Violation[] = [];
    for (const s of this.sessions) {
      if (s.lost || s.revokeAsked === null) continue;
      const at = s.revokeAsked;
      const byOp = this.ops.some(
        (o) =>
          o.start <= at &&
          (o.kind === "revoke" ? o.label.includes(`panel revoke of ${s.project}`) : o.kind !== "connection"),
      );
      // Settings for another connection saved meanwhile: its change revokes everything.
      const api = this.api(s.conn);
      const moved = this.history.some(
        (h) => h.tick > api.made && h.tick <= at && connectionKey(h.values) !== connectionKey(api.settings),
      );
      if (byOp || moved) continue;
      const span = (t: number) => t > s.asked && t <= at;
      if (this.catalogs.some((c) => span(c.tick)) || this.catalogReads.some(span)) continue;
      const from = this.historyAt(s.delivered ?? s.created);
      const versions = this.history.slice(from).filter((h, i) => i === 0 || h.tick <= at);
      const catalogs = this.catalogs.filter((c) => c.tick <= at).map((c) => c.services);
      const wanted = [...s.services].sort().join(",");
      const fitsAll = versions.every((v) =>
        catalogs.every(
          (c) => [...expandEntries(assignedServices(v.values, s.project), c).services].sort().join(",") === wanted,
        ),
      );
      if (fitsAll) {
        out.push({
          inv: "S1-over",
          message: `session #${s.n} (${s.project} [${s.services.join(", ")}]) was revoked at ${at} although it fitted the assignment all along`,
        });
      }
    }
    return out;
  }

  /** Launches in each project of `PROBE_WS`, one after another. */
  async probe(settle: () => Promise<void>): Promise<LaunchRec[]> {
    const out: LaunchRec[] = [];
    for (const ws of PROBE_WS) {
      this.run({ t: "launch", kind: "agent", ws }, 1000);
      out.push(this.launches.at(-1)!);
      await settle();
    }
    return out;
  }

  /** Twice: 6 minutes pass, so the checks for leftovers are due, and everything settles. */
  async leftoverRounds(settle: () => Promise<void>): Promise<void> {
    for (let i = 0; i < 2; i++) {
      this.advance(6);
      await settle();
    }
  }

  /**
   * S5-renew: 13 hours pass (past half of a 24-hour session), one launch per project starts the
   * renewal, a second one must get a new session, unless the panel shows why it failed.
   */
  async renewalRound(settle: () => Promise<void>): Promise<Violation[]> {
    this.advance(13 * 60);
    const jump = this.tick();
    const jumpClock = this.clock;
    await settle();
    const first = await this.probe(settle);
    const second = await this.probe(settle);
    const out: Violation[] = [];
    for (const [i, before] of first.entries()) {
      const after = nth(second, i);
      const old = before.env ? this.sessionByToken(this.tokenOf(before.env) ?? "") : undefined;
      if (!old || old.asked > jump) continue;
      const next = after.env ? this.sessionByToken(this.tokenOf(after.env) ?? "") : undefined;
      if (next && next.asked > jump) continue;
      const project = before.project;
      const status = (await this.h.rpc("agent-vault.status", { projectId: project })) as {
        lastError: { at: string } | null;
      };
      this.recordText(`status of ${project} after the renewal`, status);
      if (status.lastError && Date.parse(status.lastError.at) >= jumpClock) continue;
      out.push({
        inv: "S5-renew",
        message: `${project}: session #${old.n} is past half its lifetime, yet no renewal was tried (launch #${after.n} got ${next ? `session #${next.n}` : "no session"})`,
      });
    }
    return out;
  }

  checkS2(): Violation[] {
    const out: Violation[] = [];
    for (const { l, s } of this.granted()) {
      if (!s) {
        out.push({ inv: "S2", message: `launch #${l.n} got a token no connection was given` });
        continue;
      }
      if (s.project !== l.project) {
        out.push({ inv: "S2", message: `launch #${l.n} in ${l.project} got session #${s.n} of ${s.project}` });
        continue;
      }
      const key = connectionKey(this.api(s.conn).settings);
      const keys = [...new Set(s.services.flatMap((n) => hostKeys(SERVICE_HOSTS[n])))].sort();
      let match = false;
      // Any settings saved before the launch ended with the connection's Infisical, project and
      // credential files will do; whether they were the latest is S2-latest.
      for (const { tick, values: v } of this.history) {
        if (tick > l.end!) break;
        if (connectionKey(v) !== key) continue;
        let expected: Record<string, string>;
        try {
          expected = buildEnv(
            {
              proxyUrl: v.proxyUrl,
              token: s.token,
              caFile: v.caFile,
              gitUrls: v.gitUrls,
              generalProxy: v.generalProxy,
              hostKeys: keys,
            },
            {},
            {},
          ).env;
        } catch {
          continue;
        }
        if (sameEnv(expected, l.env!)) {
          match = true;
          break;
        }
      }
      if (!match) {
        out.push({
          inv: "S2",
          message:
            `launch #${l.n} got session #${s.n} of connection #${s.conn} with variables no settings of that ` +
            `connection give (${shownEnv(l.env!)})`,
        });
      }
    }
    return out;
  }

  /** Launches that started once everything had settled get the settings as last saved. */
  checkLatest(probes: LaunchRec[]): Violation[] {
    const out: Violation[] = [];
    const latest = this.history.at(-1)!.values;
    for (const l of probes) {
      const s = l.env ? this.sessionByToken(this.tokenOf(l.env) ?? "") : undefined;
      if (!s) continue;
      const api = this.api(s.conn);
      if (connectionKey(api.settings) !== connectionKey(latest)) {
        out.push({
          inv: "S2-latest",
          message: `launch #${l.n} after everything settled got session #${s.n} of connection #${s.conn}, made with older settings`,
        });
        continue;
      }
      const keys = [...new Set(s.services.flatMap((n) => hostKeys(SERVICE_HOSTS[n])))].sort();
      const expected = buildEnv(
        { proxyUrl: latest.proxyUrl, token: s.token, caFile: latest.caFile, gitUrls: latest.gitUrls, generalProxy: latest.generalProxy, hostKeys: keys },
        {},
        {},
      ).env;
      if (!sameEnv(expected, l.env!)) {
        out.push({
          inv: "S2-latest",
          message: `launch #${l.n} after everything settled got variables of older settings (${shownEnv(l.env!)})`,
        });
      }
    }
    return out;
  }

  checkS3(which: Set<Invariant>): Violation[] {
    const out: Violation[] = [];
    for (const { l, s } of this.granted()) {
      if (!s) continue;
      const refresh = [...this.refreshes].reverse().find((r) => r.ok && r.end !== null && r.end < l.start);
      if (!refresh) continue;
      // Any assignment that was current while the launch ran.
      const settings = [
        nth(this.history, this.historyAt(l.start)).values,
        ...this.history.filter((h) => h.tick > l.start && h.tick <= l.end!).map((h) => h.values),
      ];
      const fits = (list: Settings[], catalogs: CatalogEntry[][]) =>
        list.some((v) =>
          catalogs.some((c) => {
            const reach = new Set(expandEntries(assignedServices(v, l.project), c).services);
            return s.services.every((n) => reach.has(n));
          }),
        );
      // Catalogs Infisical held from the time the refresh was asked for until the launch ended.
      const later = this.catalogs.filter((c) => c.tick > refresh.start && c.tick <= l.end!).map((c) => c.services);
      const asked = this.catalogs.filter((c) => c.tick <= refresh.start).at(-1)!.services;
      if (fits(settings, [asked, ...later])) continue;
      // An assignment saved before and changed since: the plugin went back to older settings.
      const saved = this.history.filter((h) => h.tick <= l.end!).map((h) => h.values);
      const inv: Invariant = fits(settings, [refresh.returned, ...later])
        ? "S3-asked"
        : fits(saved, [asked, refresh.returned, ...later])
          ? "S2-latest"
          : "S3";
      if (!which.has(inv)) continue;
      const head = `launch #${l.n} (started after the catalog refresh at ${refresh.start}..${refresh.end}) got session #${s.n} holding [${s.services.join(", ")}]`;
      out.push({
        inv,
        message:
          inv === "S3-asked"
            ? `${head}, more than the assignment reaches with the catalog as it was when the refresh was asked for`
            : inv === "S2-latest"
              ? `${head}, made for an assignment no longer saved`
              : `${head}, more than the assignment reaches`,
      });
    }
    return out;
  }

  checkS4(): Violation[] {
    const out: Violation[] = [];
    for (const { l, s } of this.granted()) {
      for (const span of this.untrustedSpans.get(l.ws) ?? []) {
        if (l.start >= span.from && (span.to === null || l.end! <= span.to)) {
          out.push({ inv: "S4", message: `launch #${l.n} in untrusted ${l.ws} got session #${s?.n ?? "?"}` });
        }
      }
    }
    return out;
  }

  checkS6(): Violation[] {
    const out: Violation[] = [];
    const secrets: Array<[string, string]> = [
      ["the client secret", CLIENT_SECRET],
      ["the client ID", CLIENT_ID],
    ];
    for (const s of this.sessions) secrets.push([`the token of session #${s.n}`, s.token]);
    let i = 0;
    for (const m of Object.values(this.mocks)) for (const t of m.accessTokens) secrets.push([`access token #${++i}`, t]);
    const places: Array<{ where: string; text: string }> = [
      ...this.logs.map((text, n) => ({ where: `log line ${n + 1}`, text })),
      ...this.texts,
      { where: "the settings", text: JSON.stringify(this.h.settings()) },
    ];
    for (const p of places) {
      for (const [name, value] of secrets) {
        if (p.text.includes(value)) out.push({ inv: "S6", message: `${name} appears in ${p.where}` });
      }
    }
    return out;
  }

  check(which: Set<Invariant>): Violation[] {
    return [
      ...this.checkS1(which),
      ...(which.has("S1-over") ? this.checkOver() : []),
      ...(which.has("S2") ? this.checkS2() : []),
      ...this.checkS3(which),
      ...(which.has("S4") ? this.checkS4() : []),
      ...(which.has("S6") ? this.checkS6() : []),
    ];
  }

  /** A readable account of what happened, without tokens. */
  story(): string {
    const lines: string[] = [];
    for (const s of this.sessions) {
      lines.push(
        `  session #${s.n}: ${s.project} [${s.services.join(", ")}] conn #${s.conn} (${s.mock}), asked ${s.asked}, ` +
          `created ${s.created}, revoked ${s.revoked ?? "never"}${s.revokeFailed.length ? `, revoke failed at ${s.revokeFailed.join("/")}` : ""}`,
      );
    }
    for (const l of this.launches) {
      const s = l.env ? this.sessionByToken(this.tokenOf(l.env) ?? "") : undefined;
      lines.push(
        `  launch #${l.n} (event ${l.event + 1}, ${l.kind} in ${l.ws}) ${l.start}..${l.end}: ` +
          (l.error ? `refused` : s ? `session #${s.n}` : l.env ? "unknown token" : "no session"),
      );
    }
    for (const o of this.ops) lines.push(`  op ${o.label}: ${o.start}..${o.end ?? "?"}${o.counts ? "" : " (does not count)"}`);
    return lines.join("\n");
  }
}

/**
 * Other entry lists that reach exactly the same services with `catalog`, as a user gets by
 * switching a whole bundle on over its single services, or by picking a whole bundle's services
 * one by one: single entries folded into a whole bundle, a whole bundle written as the services it
 * reaches, every service reached written as a single entry.
 */
export function sameReachWays(entries: readonly string[], catalog: readonly CatalogEntry[]): string[][] {
  const tidy = (list: readonly string[]) => [...new Set(list)].sort();
  const reach = expandEntries(entries, catalog).services;
  if (reach.length === 0) return [];
  const ways: string[][] = [];
  for (const bundle of BUNDLES) {
    const members = catalog.filter((c) => c.bundles.includes(bundle)).map((c) => c.name);
    if (members.length === 0) continue;
    ways.push(tidy([...entries.filter((e) => !members.includes(e)), `bundle:${bundle}`]));
    if (entries.includes(`bundle:${bundle}`)) {
      ways.push(tidy([...entries.filter((e) => e !== `bundle:${bundle}`), ...members.filter((m) => reach.includes(m))]));
    }
  }
  ways.push(tidy(reach));
  const own = tidy(entries).join(",");
  const seen = new Set<string>([own]);
  return ways.filter((w) => {
    const key = w.join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return expandEntries(w, catalog).services.join(",") === reach.join(",");
  });
}

/** As `readSecretFile` in server/credentials.ts, but synchronous. */
function readSecretFileNow(label: string, path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read the ${label} file ${path} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  const value = text.trim();
  if (!value) throw new Error(`The ${label} file ${path} is empty`);
  return value;
}

function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** The variables of a launch with the token taken out. */
function shownEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v.replace(/x-agent-vault:[^@]+@/g, "x-agent-vault:***@")}`)
    .join(" ");
}

/**
 * Runs `events` against a fresh plugin, with every gate and every event start decided by the
 * scheduler, until everything has settled, then the closing rounds (see `closingRounds`). Events
 * after a stop are dropped.
 */
export async function runScheduled(
  mocks: Record<MockName, MockInfisical>,
  config: ModelConfig,
  events: ModelEvent[],
  s: fc.Scheduler,
  which: Set<Invariant>,
): Promise<{ violations: Violation[]; world: World }> {
  const world = new World(mocks, { gate: (label) => s.schedule(Promise.resolve(), label) }, config);
  try {
    world.start();
    const stopAt = events.findIndex((e) => e.t === "stop");
    const run = stopAt >= 0 ? events.slice(0, stopAt + 1) : events;
    const sequence = s.scheduleSequence(
      run.map((e, i) => ({
        label: `event ${i + 1}: ${describeEvent(e)}`,
        builder: async () => world.run(e, i),
      })),
    );
    await drive(s, world, () => sequence.done || sequence.faulty);
    const violations = await closingRounds(world, () => drive(s, world, () => true), which);
    return { violations, world };
  } finally {
    world.dispose();
  }
}

/**
 * What follows the events, once they have settled. When the events stopped the plugin: S1-lost at
 * the stop, then the plugin starts anew on the same data, as after a restart, so the checks below
 * run for such runs too. Then the final rounds and every check, then a stop of its own, checked
 * for S1 (the stop revokes everything, so it comes last). S7 is checked after every settle.
 */
export async function closingRounds(
  world: World,
  settle: () => Promise<void>,
  which: Set<Invariant>,
): Promise<Violation[]> {
  const out: Violation[] = [];
  if (which.has("S7")) out.push(...world.checkS7());
  if (world.stopped) {
    if (which.has("S1-lost")) out.push(...world.checkLost(true));
    world.calm();
    world.restart();
    await settle();
    if (which.has("S7")) out.push(...world.checkS7());
  }
  out.push(...(await finalRounds(world, settle, which)));
  out.push(...world.check(which));
  const before = world.ops.length;
  world.run({ t: "stop" }, 1000);
  await settle();
  out.push(...world.checkS1(which, world.ops.slice(before)));
  if (which.has("S6")) out.push(...world.checkS6());
  return dedupe(out);
}

/**
 * Once all has settled and Infisical answers again: one launch per project (S2-latest), then the
 * checks for leftovers get their turn (S1-lost), then the renewal round (S5-renew). S7 after each.
 */
export async function finalRounds(
  world: World,
  settle: () => Promise<void>,
  which: Set<Invariant>,
): Promise<Violation[]> {
  const out: Violation[] = [];
  const s7 = () => (which.has("S7") ? world.checkS7() : []);
  world.calm();
  const probes = await world.probe(settle);
  if (which.has("S2-latest")) out.push(...world.checkLatest(probes));
  out.push(...s7());
  if (which.has("S1-lost") || which.has("S5-renew") || which.has("S7")) {
    await world.leftoverRounds(settle);
    if (which.has("S1-lost")) out.push(...world.checkLost());
    out.push(...s7());
    const renew = await world.renewalRound(settle);
    if (which.has("S5-renew")) out.push(...renew);
    out.push(...s7());
  }
  return out;
}

function dedupe(list: Violation[]): Violation[] {
  const seen = new Set<string>();
  return list.filter((v) => {
    const key = `${v.inv}|${v.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Opens gates one at a time, letting everything else finish in between, until all is done. */
async function drive(s: fc.Scheduler, world: World, started: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    await world.quiet();
    if (s.count() > 0) {
      await s.waitNext(1);
      continue;
    }
    if (started() && world.pending.size === 0) return;
    if (Date.now() > deadline) throw new Error(`the model did not settle:\n${world.story()}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** A pacer that lets every gate open at once, except the ones a test holds. */
export class ManualPacer implements Pacer {
  private readonly holds: Array<{ pattern: RegExp; waiting: Array<() => void> }> = [];

  gate(label: string): Promise<void> {
    const hold = this.holds.find((h) => h.pattern.test(label));
    if (!hold) return Promise.resolve();
    return new Promise((resolve) => hold.waiting.push(resolve));
  }

  hold(pattern: RegExp): void {
    this.holds.push({ pattern, waiting: [] });
  }

  waiting(pattern: RegExp): number {
    return this.holds.find((h) => h.pattern.source === pattern.source)?.waiting.length ?? 0;
  }

  release(pattern: RegExp): void {
    const hold = this.holds.find((h) => h.pattern.source === pattern.source);
    if (!hold) return;
    this.holds.splice(this.holds.indexOf(hold), 1);
    for (const w of hold.waiting) w();
  }
}

/** Waits until `done` holds, letting held gates stay held. */
export async function waitUntil(world: World, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting:\n${world.story()}`);
    await world.quiet();
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** The operation an event started last; it has ended once `end` is set. */
export function lastOp(world: World): { end: number | null } {
  return world.ops.at(-1)!;
}

/** Waits until nothing moves any more: no request, no file access, no event under way. */
export async function settleManual(world: World): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    await world.quiet();
    await new Promise((r) => setTimeout(r, 5));
    await world.quiet();
    if (world.pending.size === 0) return;
    if (Date.now() > deadline) return;
  }
}
