import { timeoutSignal } from "./signal";
import { describeConflict, findConflicts, hostKeys } from "../shared/hosts";
import type { ProjectStatus } from "../shared/rpc";
import { describeLeftOut, entryLabel, expandEntries, isBundleEntry, MAX_SESSION_SERVICES } from "../shared/assignment";
import { assignedServices, type Settings } from "../shared/settings";
import type { Catalog } from "./catalog";
import { InfisicalError, LIST_LIMIT, type CreatedSession, type InfisicalClient } from "./infisical";

export type VaultApi = Pick<InfisicalClient, "createSession" | "revokeSession" | "listOwnActiveSessions"> & {
  /** Called when the connection is replaced: the client then no longer logs in again. */
  retire?(): void;
};

export interface Backend {
  settings: Settings;
  api: VaultApi;
  catalog: Catalog;
}

/** A session this plugin holds. The token lives only here, in memory. */
export interface LiveSession {
  id: string;
  token: string;
  projectId: string;
  /** What was asked for (the assignment at the time), sorted. */
  requested: string[];
  /** What the session carries, sorted. */
  services: string[];
  /** `host:port` keys the session's services cover, sorted. */
  hostKeys: string[];
  createdAt: number;
  expiresAt: number | null;
  revoked: boolean;
  /** The connection that created the session; only it can revoke the session. */
  api: VaultApi;
}

interface ProjectState {
  current: LiveSession | null;
  sessions: Map<string, LiveSession>;
  inFlight: Promise<LiveSession> | null;
  lastError: { message: string; at: number } | null;
  dropped: string[];
  conflicts: string[];
  agents: Map<string, string>;
  terminals: Map<string, number>;
  /** Why sessions of this project last ended early, shown with "restart needed". */
  endReason: string | null;
  /** Counts revocations of the whole project, so a fetch that was under way is not kept. */
  epoch: number;
}

export const SESSION_LABEL_MAX = 128;
const METADATA_VALUE_MAX = 1020;
const CATALOG_MAX_AGE_MS = 60_000;
const MINT_TIMEOUT_MS = 15_000;

export class VaultUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultUnavailableError";
  }
}

/**
 * Makes text acceptable for an Infisical label or metadata value: no control, format, private-use
 * or line/paragraph separator characters, no lone surrogates, trimmed, cut at whole code points.
 */
export function cleanText(text: string, max: number): string {
  const cleaned = Array.from(text)
    .map((ch) => (/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u.test(ch) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, max).join("").trim();
}

export class SessionManager {
  private readonly projects = new Map<string, ProjectState>();
  /** Sessions whose revocation failed; retried on the next revocation, by the prune timer and at stop. */
  private readonly revokeQueue = new Map<string, LiveSession>();
  private backend: Backend | null = null;
  /** Counts revocations of every session, as on stop or a connection change. */
  private epoch = 0;
  /**
   * Called when a session request failed in a way that leaves open whether Infisical created the
   * session (no answer, a server error), so the plugin can look for it later.
   */
  onUncertainCreate: () => void = () => {};

  constructor(
    readonly hostId: string,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
  ) {}

  setBackend(backend: Backend | null): void {
    this.backend = backend;
  }

  getBackend(): Backend | null {
    return this.backend;
  }

  /** IDs of every session this process created and has not finished revoking. */
  ownSessionIds(): Set<string> {
    const ids = new Set<string>(this.revokeQueue.keys());
    for (const state of this.projects.values()) for (const id of state.sessions.keys()) ids.add(id);
    return ids;
  }

  /**
   * The session a launch in `projectId` should get. Null when the project has no services.
   * A valid session is returned at once; when it is past half its lifetime or no longer matches
   * what the catalog allows, a replacement is fetched in the background for later launches.
   * Throws `VaultUnavailableError` when there is no valid session and none can be fetched.
   */
  async acquire(projectId: string, projectName: string | null): Promise<LiveSession | null> {
    const backend = this.backend;
    if (!backend) throw new VaultUnavailableError("Agent Vault is not configured on this host");
    const state = this.state(projectId);
    const requested = assignedServices(backend.settings, projectId);
    if (requested.length === 0) {
      state.dropped = [];
      state.conflicts = [];
      return null;
    }
    // Sessions that hold a service their assignment no longer reaches, such as one taken out of a
    // whole bundle, are revoked: the current one and older ones agents still run with.
    const wider = this.retire(state, "a service was taken out of the assignment", (s) => this.holdsMore(s, backend));
    if (wider.length > 0) void this.flushRevokeQueue(wider).catch(() => undefined);
    const current = state.current;
    const usable =
      current !== null &&
      this.isLive(current) &&
      current.api === backend.api &&
      (sameList(current.requested, requested) || this.sameReach(current, requested, backend));
    // Another way of writing the same services, such as a whole bundle instead of its members.
    if (usable && !sameList(current!.requested, requested)) current!.requested = requested;
    if (usable && !this.needsRenewal(current!) && this.matchesCatalog(current!, backend)) return current;
    const fetching = this.fetch(backend, state, projectId, projectName, requested);
    if (usable && current) {
      fetching.catch(() => undefined); // Recorded in lastError; the current session carries on.
      return current;
    }
    return fetching;
  }

  /** One fetch per project at a time; later callers share it. */
  private fetch(
    backend: Backend,
    state: ProjectState,
    projectId: string,
    projectName: string | null,
    requested: string[],
  ): Promise<LiveSession> {
    if (!state.inFlight) {
      state.inFlight = this.mint(backend, state, projectId, projectName, requested)
        .then((session) => {
          state.lastError = null;
          return session;
        })
        .catch((error: unknown) => {
          state.lastError = { message: (error as Error).message, at: this.now() };
          throw error;
        })
        .finally(() => {
          state.inFlight = null;
        });
    }
    return state.inFlight;
  }

  /** True when `entries` reach exactly the session's services with the catalog as last read. */
  private sameReach(session: LiveSession, entries: readonly string[], backend: Backend): boolean {
    const snap = backend.catalog.snapshot();
    if (snap.fetchedAt === null) return false;
    return sameList(expandEntries(entries, snap.services).services, session.services);
  }

  /**
   * False when the catalog, as last read, would give the session a different set of services: a
   * service granted or withdrawn, or a whole bundle that gained or lost one.
   */
  private holdsMore(session: LiveSession, backend: Backend): boolean {
    const snap = backend.catalog.snapshot();
    if (snap.fetchedAt === null) return false;
    const reached = new Set(expandEntries(session.requested, snap.services).services);
    return session.services.some((name) => !reached.has(name));
  }

  private matchesCatalog(session: LiveSession, backend: Backend): boolean {
    const snap = backend.catalog.snapshot();
    if (snap.fetchedAt === null) return true;
    return sameList(expandEntries(session.requested, snap.services).services, session.services);
  }

  private async mint(
    backend: Backend,
    state: ProjectState,
    projectId: string,
    projectName: string | null,
    requested: string[],
  ): Promise<LiveSession> {
    const epoch = this.epoch;
    const projectEpoch = state.epoch;
    let catalog;
    try {
      catalog = await backend.catalog.get(CATALOG_MAX_AGE_MS);
    } catch (error) {
      throw new VaultUnavailableError(`Cannot read the service catalog: ${(error as Error).message}`);
    }
    const byName = new Map(catalog.map((s) => [s.name, s]));
    const expanded = expandEntries(requested, catalog);
    const chosen = expanded.services;
    state.dropped = expanded.dropped;
    // Only services chosen one by one can still clash; bundle members that would are left out.
    const conflicts = findConflicts(chosen.map((name) => byName.get(name)!));
    state.conflicts = [...conflicts.map(describeConflict), ...expanded.leftOut.map(describeLeftOut)];
    if (conflicts.length > 0) {
      throw new VaultUnavailableError(`Conflicting services: ${conflicts.map(describeConflict).join(" ")}`);
    }
    if (chosen.length > MAX_SESSION_SERVICES) {
      throw new VaultUnavailableError(
        `The assignment reaches ${chosen.length} services; a session holds at most ${MAX_SESSION_SERVICES}`,
      );
    }
    if (chosen.length === 0) {
      throw new VaultUnavailableError(
        `None of the assigned services is granted any more: ${state.dropped.map(entryLabel).join(", ")}`,
      );
    }
    const settings = backend.settings;
    const name = settings.includeProjectName && projectName ? cleanText(projectName, METADATA_VALUE_MAX) : "";
    const metadata: Record<string, string> = {
      app: "paseo",
      "paseo-host": this.hostId,
      "paseo-project": projectId,
    };
    if (name) metadata["paseo-project-name"] = name;
    const label = cleanText(`paseo ${name || projectId}`, SESSION_LABEL_MAX);
    const started = this.now();
    let created: CreatedSession;
    try {
      created = await backend.api.createSession(
        { services: chosen, ttl: `${settings.sessionTtlHours}h`, label, metadata },
        timeoutSignal(MINT_TIMEOUT_MS),
      );
    } catch (error) {
      // Infisical refused the request (4xx): no session exists. Otherwise one may.
      const status = error instanceof InfisicalError ? error.status : null;
      if (status === null || status < 400 || status >= 500) this.onUncertainCreate();
      throw new VaultUnavailableError((error as Error).message);
    }
    const ttlMs = settings.sessionTtlHours * 3_600_000;
    const serverExpiry = created.expiresAt ? Date.parse(created.expiresAt) : NaN;
    const services = [...created.services].sort();
    const session: LiveSession = {
      id: created.id,
      token: created.token,
      projectId,
      requested,
      services,
      hostKeys: [...new Set(services.flatMap((n) => hostKeys(byName.get(n)?.hostPattern)))].sort(),
      createdAt: started,
      expiresAt: Number.isFinite(serverExpiry) ? Math.min(serverExpiry, started + ttlMs) : started + ttlMs,
      revoked: false,
      api: backend.api,
    };
    // The connection or the assignment may have changed, the sessions been revoked, or a newer
    // catalog have taken a service out of what the assignment reaches, while the session was fetched.
    const now = this.backend;
    if (
      now?.api !== backend.api ||
      !sameList(assignedServices(now.settings, projectId), requested) ||
      this.epoch !== epoch ||
      state.epoch !== projectEpoch ||
      this.holdsMore(session, now)
    ) {
      session.revoked = true;
      this.revokeQueue.set(session.id, session);
      void this.flushRevokeQueue([session.id]);
      throw new VaultUnavailableError("The sessions were revoked or the settings changed while fetching one; start again");
    }
    state.sessions.set(session.id, session);
    state.current = session;
    this.log(`fetched a session for project ${projectId} (${session.services.length} services)`);
    return session;
  }

  isLive(session: LiveSession): boolean {
    return !session.revoked && (session.expiresAt === null || session.expiresAt > this.now());
  }

  private needsRenewal(session: LiveSession): boolean {
    if (session.expiresAt === null) return false;
    const lifetime = session.expiresAt - session.createdAt;
    return session.expiresAt - this.now() < lifetime / 2;
  }

  trackAgent(projectId: string, agentId: string, sessionId: string): void {
    for (const [pid, state] of this.projects) if (pid !== projectId) state.agents.delete(agentId);
    this.state(projectId).agents.set(agentId, sessionId);
  }

  /** Records that an agent is gone or runs without a session, so it no longer needs a restart. */
  untrackAgent(agentId: string): void {
    for (const state of this.projects.values()) state.agents.delete(agentId);
  }

  trackTerminal(projectId: string, sessionId: string): void {
    const terminals = this.state(projectId).terminals;
    terminals.set(sessionId, (terminals.get(sessionId) ?? 0) + 1);
  }

  /**
   * Revokes a project's sessions, or only those `which` selects. Running launches with them lose
   * access within about a minute.
   */
  async revokeProject(
    projectId: string,
    reason: string,
    which: (session: LiveSession) => boolean = () => true,
  ): Promise<{ revoked: number; failed: number }> {
    const state = this.projects.get(projectId);
    if (!state) return { revoked: 0, failed: 0 };
    state.epoch++;
    const ids = this.retire(state, reason, which);
    return this.flushRevokeQueue(ids);
  }

  /** Revokes the sessions of every project whose assignment no longer matches `settings`. */
  async revokeChanged(settings: Settings, reason: string): Promise<Array<{ projectId: string; revoked: number }>> {
    const work: Array<Promise<{ projectId: string; revoked: number }>> = [];
    for (const [projectId, state] of this.projects) {
      const assigned = assignedServices(settings, projectId);
      // A session that already has exactly what the new entries reach stays.
      const ids = this.retire(
        state,
        reason,
        (s) => !sameList(s.requested, assigned) && !(this.backend && this.sameReach(s, assigned, this.backend)),
      );
      if (ids.length > 0) {
        work.push(this.flushRevokeQueue(ids).then((r) => ({ projectId, revoked: r.revoked })));
      }
    }
    return Promise.all(work);
  }

  async revokeAll(reason: string, signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
    this.epoch++;
    for (const state of this.projects.values()) this.retire(state, reason, () => true);
    return this.flushRevokeQueue(undefined, signal);
  }

  /** Takes the selected live sessions out of use and queues them for revocation. */
  private retire(state: ProjectState, reason: string, which: (s: LiveSession) => boolean): string[] {
    const ids: string[] = [];
    for (const s of [...state.sessions.values()]) {
      if (s.revoked || !which(s)) continue;
      s.revoked = true;
      state.sessions.delete(s.id);
      this.revokeQueue.set(s.id, s);
      ids.push(s.id);
    }
    if (state.current && !state.sessions.has(state.current.id)) state.current = null;
    if (ids.length > 0) state.endReason = reason;
    return ids;
  }

  /**
   * Revokes queued sessions in parallel, each through the connection that created it, and
   * counts the given ones (all queued ones when `ids` is omitted). Expired sessions need no call.
   */
  async flushRevokeQueue(ids?: string[], signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
    const queued = [...this.revokeQueue.values()];
    if (queued.length === 0) return { revoked: ids?.length ?? 0, failed: 0 };
    const results = await Promise.allSettled(
      queued.map(async (s) => {
        if (s.expiresAt !== null && s.expiresAt <= this.now()) return;
        await s.api.revokeSession(s.id, signal ?? timeoutSignal(MINT_TIMEOUT_MS));
      }),
    );
    const counted = new Set(ids ?? queued.map((s) => s.id));
    let revoked = 0;
    let failed = 0;
    results.forEach((r, i) => {
      const id = queued[i].id;
      if (r.status === "fulfilled") {
        this.revokeQueue.delete(id);
        if (counted.has(id)) revoked++;
      } else {
        if (counted.has(id)) failed++;
        this.log(`could not revoke a session: ${(r.reason as Error).message}`);
      }
    });
    // Sessions already revoked by an earlier flush count as revoked.
    for (const id of counted) if (!queued.some((s) => s.id === id)) revoked++;
    return { revoked, failed };
  }

  /**
   * Revokes active sessions an earlier run of this host left behind (daemon killed, crash).
   * Sessions this process created, including ones fetched while the list was read, are kept.
   */
  async revokeLeftovers(signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
    const backend = this.backend;
    if (!backend) return { revoked: 0, failed: 0 };
    const found = await backend.api.listOwnActiveSessions({ app: "paseo", "paseo-host": this.hostId }, signal);
    await Promise.allSettled([...this.projects.values()].map((s) => s.inFlight).filter(Boolean));
    const own = this.ownSessionIds();
    const stale = found.filter((s) => !own.has(s.id));
    const results = await Promise.allSettled(stale.map((s) => backend.api.revokeSession(s.id, signal)));
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) this.log(`could not revoke ${failed} leftover session(s)`);
    // The list stops at its limit; more may be left, so the check counts as not done.
    const more = found.length >= LIST_LIMIT ? 1 : 0;
    return { revoked: stale.length - failed, failed: failed + more };
  }

  status(projectId: string, settings: Settings | null): Omit<ProjectStatus, "untrusted"> {
    const state = this.projects.get(projectId);
    const assigned = settings ? assignedServices(settings, projectId) : [];
    const catalog = this.backend?.catalog.snapshot();
    const known = catalog && catalog.fetchedAt !== null;
    const expanded = known ? expandEntries(assigned, catalog.services) : null;
    const dropped = expanded ? expanded.dropped : (state?.dropped ?? []);
    const usable = expanded
      ? expanded.services
      : assigned.filter((n) => !isBundleEntry(n) && !dropped.includes(n));
    const byName = new Map((catalog?.services ?? []).map((s) => [s.name, s]));
    const conflicts = expanded
      ? [
          ...findConflicts(usable.map((n) => byName.get(n)!).filter(Boolean)).map(describeConflict),
          ...expanded.leftOut.map(describeLeftOut),
        ]
      : (state?.conflicts ?? []);
    const current = state?.current && this.isLive(state.current) ? state.current : null;
    const live = state ? [...state.sessions.values()].filter((s) => this.isLive(s)) : [];
    return {
      projectId,
      assigned,
      usable,
      dropped,
      conflicts,
      session: current
        ? {
            createdAt: new Date(current.createdAt).toISOString(),
            expiresAt: current.expiresAt === null ? null : new Date(current.expiresAt).toISOString(),
            services: current.services,
          }
        : null,
      liveSessions: live.length,
      lastError: state?.lastError
        ? { message: state.lastError.message, at: new Date(state.lastError.at).toISOString() }
        : null,
      restartNeeded: state ? this.restartNeeded(state) : null,
    };
  }

  private isDead(state: ProjectState, sessionId: string): boolean {
    const s = state.sessions.get(sessionId);
    return !s || !this.isLive(s);
  }

  private restartNeeded(state: ProjectState): ProjectStatus["restartNeeded"] {
    let agents = 0;
    for (const sessionId of state.agents.values()) if (this.isDead(state, sessionId)) agents++;
    let terminals = 0;
    for (const [sessionId, count] of state.terminals) if (this.isDead(state, sessionId)) terminals += count;
    if (agents === 0 && terminals === 0) return null;
    return { agents, terminals, reason: state.endReason ?? "the session expired" };
  }

  /** Agents of a project that run with a revoked or expired session. */
  staleAgents(projectId: string): string[] {
    const state = this.projects.get(projectId);
    if (!state) return [];
    return [...state.agents].filter(([, sessionId]) => this.isDead(state, sessionId)).map(([agentId]) => agentId);
  }

  /** Forgets terminals started with ended sessions; the user reopens them. */
  clearStaleTerminals(projectId: string): void {
    const state = this.projects.get(projectId);
    if (!state) return;
    for (const sessionId of [...state.terminals.keys()]) {
      if (this.isDead(state, sessionId)) state.terminals.delete(sessionId);
    }
  }

  /** Drops expired sessions from memory; Infisical needs no call for them. */
  prune(): void {
    for (const state of this.projects.values()) {
      if (state.current && !this.isLive(state.current)) state.current = null;
      for (const [id, s] of state.sessions) {
        if (s.revoked || s.expiresAt === null || s.expiresAt > this.now()) continue;
        if (state.endReason === null) state.endReason = "the session expired";
        // Keep the record while agents or terminals refer to it, for "restart needed".
        const referenced = [...state.agents.values()].includes(id) || state.terminals.has(id);
        if (!referenced) state.sessions.delete(id);
      }
    }
  }

  recordError(projectId: string, message: string): void {
    this.state(projectId).lastError = { message, at: this.now() };
  }

  private state(projectId: string): ProjectState {
    let state = this.projects.get(projectId);
    if (!state) {
      state = {
        current: null,
        sessions: new Map(),
        inFlight: null,
        lastError: null,
        dropped: [],
        conflicts: [],
        agents: new Map(),
        terminals: new Map(),
        endReason: null,
        epoch: 0,
      };
      this.projects.set(projectId, state);
    }
    return state;
  }
}

export function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}
