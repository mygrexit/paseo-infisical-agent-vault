import { timeoutSignal } from "./signal";
import { describeConflict, findConflicts, hostKeys } from "../shared/hosts";
import type { ProjectStatus } from "../shared/rpc";
import { describeLeftOut, entryLabel, expandEntries, isBundleEntry, MAX_SESSION_SERVICES } from "../shared/assignment";
import { assignedServices } from "../shared/settings";
import type { Connection, Vault } from "./connection";
import { SerialQueue, type Lease } from "./host-lock";
import { CONNECTION_REPLACED, InfisicalError, LIST_LIMIT, type CreatedSession, type InfisicalClient } from "./infisical";

export type VaultApi = Pick<InfisicalClient, "createSession" | "revokeSession" | "listOwnActiveSessions"> & {
  /** Called when the connection is replaced: the client then no longer logs in again. */
  retire?(): void;
};

/** A session for a launch, with the connection whose settings the launch uses along with it. */
export interface Granted {
  session: LiveSession;
  connection: Connection;
}

/**
 * A session this plugin holds. The token lives only here, in memory. It records what was fetched,
 * not the assignment it was fetched for: whether a session still fits is decided from the
 * project's assignment and the catalog as they are when the decision is made.
 */
export interface LiveSession {
  id: string;
  token: string;
  projectId: string;
  /** The services asked for (what the assignment reached when it was fetched), sorted. */
  minted: string[];
  /** What the session carries, sorted; Infisical may have given fewer than `minted`. */
  services: string[];
  /** `host:port` keys the session's services cover, sorted. */
  hostKeys: string[];
  createdAt: number;
  /** When the plugin stops using it: Infisical's expiry or the lifetime from the request, the earlier. */
  expiresAt: number | null;
  /** Until when Infisical may accept it: its own expiry, which can be later. Revoking needs a call until then. */
  activeUntil: number | null;
  revoked: boolean;
  /** The connection that created the session; only it can revoke the session. */
  api: VaultApi;
}

interface ProjectState {
  current: LiveSession | null;
  sessions: Map<string, LiveSession>;
  /**
   * Decisions and fetches of this project, one at a time: a launch that needs a session, a
   * renewal, a panel revoke, and the revocations after an assignment or catalog change. Each reads
   * the connection when its turn comes, so a change queues behind everything decided with what it
   * replaces.
   */
  queue: SerialQueue;
  /** A renewal is queued or running. */
  renewing: boolean;
  /**
   * Assignment changes of this project whose turn has not come yet. Until it comes, a launch does
   * not take a session that lacks exactly what the assignment now reaches, as the change may
   * revoke it; it waits for its turn instead.
   */
  changes: number;
  lastError: { message: string; at: number } | null;
  /**
   * What the last fetch found dropped and in conflict, for the panel while the catalog of the
   * connection in use is not known; only for the connection it was found with.
   */
  found: { api: VaultApi; dropped: string[]; conflicts: string[] } | null;
  agents: Map<string, string>;
  terminals: Map<string, number>;
  /**
   * Why each session that ended early ended, for "restart needed", kept while agents or terminals
   * still refer to it. A session that is not here ended by expiring.
   */
  ended: Map<string, string>;
}

export const SESSION_LABEL_MAX = 128;
const METADATA_VALUE_MAX = 1020;
const CATALOG_MAX_AGE_MS = 60_000;
const MINT_TIMEOUT_MS = 15_000;
/** 4xx answers that say a gateway or server stopped waiting, not that Infisical refused. */
const GATEWAY_GAVE_UP = new Set([408, 499]);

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
  /**
   * Called when a session request failed in a way that leaves open whether Infisical created the
   * session (no answer, a server error), so the plugin can look for it later in that vault.
   */
  onUncertainCreate: (vault: Vault) => void = () => {};
  /**
   * Called when queued revocations were handed over: their client was replaced and can no longer
   * log in, so the check for leftovers of the connection in use has to find them.
   */
  onHandOver: (api: VaultApi) => void = () => {};

  constructor(
    readonly hostId: string,
    /** The connection in use now. */
    private readonly connection: () => Connection | null,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** IDs of every session this process created and has not finished revoking. */
  ownSessionIds(): Set<string> {
    const ids = new Set<string>(this.revokeQueue.keys());
    for (const state of this.projects.values()) for (const id of state.sessions.keys()) ids.add(id);
    return ids;
  }

  /**
   * The session a launch in `projectId` should get, with the connection it goes with. Null when
   * the project has no services. A valid session is returned at once; when it is past half its
   * lifetime or the catalog would now give it more, a replacement is fetched in the background
   * for later launches. Otherwise the launch waits for its project's turn and decides then.
   * Throws `VaultUnavailableError` when there is no valid session and none can be fetched.
   *
   * `lease` is the launch's shared hold on the host lock; it ends when the launch runs out of
   * time. The launch's work on project state runs only under `held(lease, …)`, so once the lease
   * has ended the launch decides and changes nothing (it gets `LeaseEndedError`). A fetch it
   * started holds a lease of its own and ends in its turn.
   */
  async acquire(projectId: string, projectName: string | null, lease: Lease): Promise<Granted | null> {
    const quick = held(lease, (own) => this.decide(this.state(projectId), projectId, projectName, own));
    if (quick !== "wait") return quick;
    const state = this.state(projectId);
    return state.queue.run(() =>
      held(lease, async (own) => {
        const turn = this.decide(state, projectId, projectName, own);
        if (turn !== "wait") return turn;
        const connection = this.usable();
        const entries = assignedServices(connection.settings, projectId);
        return { session: await this.mint(connection, state, projectId, projectName, entries), connection };
      }),
    );
  }

  private usable(): Connection & { vault: Vault } {
    const connection = this.connection();
    if (!connection?.vault) throw new VaultUnavailableError("Agent Vault is not configured on this host");
    return connection as Connection & { vault: Vault };
  }

  /**
   * What a launch gets with the connection as it is now: the current session if it fits, null
   * without services, or "wait" when a session must be fetched first. Synchronous, so the
   * connection, its catalog and the session they are checked against are read at one moment.
   */
  private decide(
    state: ProjectState,
    projectId: string,
    projectName: string | null,
    lease: Lease,
  ): Granted | null | "wait" {
    const connection = this.usable();
    if (assignedServices(connection.settings, projectId).length === 0) {
      state.found = null;
      return null;
    }
    const current = state.current;
    const reach = this.reach(connection, projectId);
    if (!current || reach === null || !this.fits(current, connection, reach)) return "wait";
    // Exactly what the assignment reaches, however its entries are written.
    const exact = sameList(current.minted, reach);
    // An assignment change still to come in this project's turn may revoke it.
    if (!exact && state.changes > 0) return "wait";
    // Otherwise only the catalog differs (a whole bundle gained a service): a fetch in the
    // background brings the rest for later launches.
    if (this.needsRenewal(current) || !exact) this.renew(state, projectId, projectName, lease);
    return { session: current, connection };
  }

  /**
   * What the project's assignment reaches with the connection's settings and its catalog as last
   * read, sorted. Null before the catalog was first read: no session of this connection exists then.
   */
  private reach(connection: Connection & { vault: Vault }, projectId: string): string[] | null {
    const snap = connection.vault.catalog.snapshot();
    if (snap.fetchedAt === null) return null;
    return expandEntries(assignedServices(connection.settings, projectId), snap.services).services;
  }

  /**
   * The session can serve a launch with this connection: made by its client, live, and holding
   * nothing the assignment no longer reaches.
   */
  private fits(session: LiveSession, connection: Connection & { vault: Vault }, reach: readonly string[]): boolean {
    return session.api === connection.vault.api && this.isLive(session) && !holdsMore(session, reach);
  }

  /** Fetches a replacement in the background, in the project's turn; the current one carries on. */
  private renew(state: ProjectState, projectId: string, projectName: string | null, lease: Lease): void {
    if (state.renewing) return;
    // The lease first: should it have ended, nothing is marked as under way.
    const own = lease.fork();
    state.renewing = true;
    state.queue
      .run(async () => {
        const connection = this.usable();
        const entries = assignedServices(connection.settings, projectId);
        if (entries.length === 0) return;
        const current = state.current;
        const reach = this.reach(connection, projectId);
        if (
          current &&
          reach !== null &&
          this.fits(current, connection, reach) &&
          !this.needsRenewal(current) &&
          sameList(current.minted, reach)
        ) {
          return;
        }
        await this.mint(connection, state, projectId, projectName, entries);
      })
      .catch(() => undefined) // Recorded in lastError; the current session carries on.
      .finally(() => {
        state.renewing = false;
        own.release();
      });
  }

  /** Fetches a session with `connection`; runs in the project's turn. */
  private async mint(
    connection: Connection & { vault: Vault },
    state: ProjectState,
    projectId: string,
    projectName: string | null,
    entries: string[],
  ): Promise<LiveSession> {
    try {
      const session = await this.create(connection, state, projectId, projectName, entries);
      const missing = session.minted.filter((name) => !session.services.includes(name));
      state.lastError = null;
      if (missing.length > 0) {
        const message = `Infisical left services out of the session: ${missing.join(", ")}`;
        state.lastError = { message, at: this.now() };
        this.log(`${message} (project ${projectId})`);
      }
      return session;
    } catch (error) {
      state.lastError = { message: (error as Error).message, at: this.now() };
      throw error;
    }
  }

  private async create(
    connection: Connection & { vault: Vault },
    state: ProjectState,
    projectId: string,
    projectName: string | null,
    entries: string[],
  ): Promise<LiveSession> {
    const { api, catalog: source } = connection.vault;
    let catalog;
    try {
      catalog = await source.get(CATALOG_MAX_AGE_MS);
    } catch (error) {
      throw new VaultUnavailableError(`Cannot read the service catalog: ${(error as Error).message}`);
    }
    const byName = new Map(catalog.map((s) => [s.name, s]));
    const expanded = expandEntries(entries, catalog);
    const chosen = expanded.services;
    const dropped = expanded.dropped;
    // Only services chosen one by one can still clash; bundle members that would are left out.
    const conflicts = findConflicts(chosen.map((name) => byName.get(name)!));
    state.found = {
      api,
      dropped,
      conflicts: [...conflicts.map(describeConflict), ...expanded.leftOut.map(describeLeftOut)],
    };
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
        `None of the assigned services is granted any more: ${dropped.map(entryLabel).join(", ")}`,
      );
    }
    const settings = connection.settings;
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
      created = await api.createSession(
        { services: chosen, ttl: `${settings.sessionTtlHours}h`, label, metadata },
        timeoutSignal(MINT_TIMEOUT_MS),
      );
    } catch (error) {
      // Infisical refused the request (4xx): no session exists. Otherwise one may, also after a
      // timeout a gateway answers itself (408, 499): the request may have gone through.
      const status = error instanceof InfisicalError ? error.status : null;
      const refused = status !== null && status >= 400 && status < 500 && !GATEWAY_GAVE_UP.has(status);
      if (!refused) this.onUncertainCreate(connection.vault);
      throw new VaultUnavailableError((error as Error).message);
    }
    const ttlMs = settings.sessionTtlHours * 3_600_000;
    const serverExpiry = created.expiresAt ? Date.parse(created.expiresAt) : NaN;
    const services = [...created.services].sort();
    const session: LiveSession = {
      id: created.id,
      token: created.token,
      projectId,
      minted: [...chosen].sort(),
      services,
      hostKeys: [...new Set(services.flatMap((n) => hostKeys(byName.get(n)?.hostPattern)))].sort(),
      createdAt: started,
      expiresAt: Number.isFinite(serverExpiry) ? Math.min(serverExpiry, started + ttlMs) : started + ttlMs,
      activeUntil: Number.isFinite(serverExpiry) ? Math.max(serverExpiry, started + ttlMs) : started + ttlMs,
      revoked: false,
      api,
    };
    // Kept as it is: revocations and assignment or catalog changes that came meanwhile queue
    // behind this turn and take it out of use if it no longer fits.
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
   * Revokes a project's sessions in the project's turn, so a session being fetched for it now is
   * revoked too; other projects are not held up. Running launches with them lose access within
   * about a minute.
   */
  async revokeProject(projectId: string, reason: string): Promise<{ revoked: number; failed: number }> {
    const state = this.projects.get(projectId);
    // No record: nothing was ever fetched for the project, nor is being fetched.
    if (!state) return { revoked: 0, failed: 0 };
    const ids = await state.queue.run(() => this.retire(state, reason, () => true));
    return this.flushRevokeQueue(ids);
  }

  /**
   * After an assignment change: revokes, in each project's turn, the sessions that no longer fit
   * the assignment as it is when that turn comes (a later change may have put back what they fit).
   * In projects the change `touched`, a session must have exactly what the assignment reaches, so
   * the next launch gets the new services; one that has the same services, written another way,
   * stays. In the others, only sessions that hold a service the assignment no longer reaches go.
   */
  async revokeChanged(
    reason: string,
    touched: (projectId: string) => boolean,
  ): Promise<Array<{ projectId: string; revoked: number }>> {
    const marked = new Set<string>();
    for (const [projectId, state] of this.projects) {
      if (!touched(projectId)) continue;
      state.changes++;
      marked.add(projectId);
    }
    return this.inEachTurn(reason, (projectId, state) => {
      const changed = marked.has(projectId);
      if (changed) state.changes--;
      return this.misfits(projectId, changed);
    });
  }

  /**
   * After a catalog read of `vault`: revokes, in each project's turn, the sessions of `vault` that
   * hold a service the assignment no longer reaches with the catalog as last read, such as one
   * taken out of a whole bundle.
   */
  revokeWider(vault: Vault): Promise<Array<{ projectId: string; revoked: number }>> {
    return this.inEachTurn("a service was taken out of the assignment", (projectId) => {
      const misfit = this.misfits(projectId, false);
      return (s) => s.api === vault.api && misfit(s);
    });
  }

  /**
   * Which sessions of the project no longer fit, decided from the connection, its catalog and the
   * project's assignment as they are now; every live session of the project is checked, the
   * current one and older ones agents still use. With `exact`, also those that lack a service the
   * assignment reaches. Sessions of another connection are left to the connection change.
   */
  private misfits(projectId: string, exact: boolean): (s: LiveSession) => boolean {
    const connection = this.connection();
    // Stopping: the stop revokes everything.
    if (!connection?.vault) return () => false;
    const reach = this.reach(connection as Connection & { vault: Vault }, projectId);
    if (reach === null) return () => false;
    const api = connection.vault.api;
    return (s) => s.api === api && (holdsMore(s, reach) || (exact && !sameList(s.minted, reach)));
  }

  /**
   * Takes sessions out of use in each project's turn, then revokes them outside it. `select` is
   * called when the turn comes, so it reads the state of then.
   */
  private async inEachTurn(
    reason: string,
    select: (projectId: string, state: ProjectState) => (s: LiveSession) => boolean,
  ): Promise<Array<{ projectId: string; revoked: number }>> {
    const work = [...this.projects].map(async ([projectId, state]) => {
      const ids = await state.queue.run(() => this.retire(state, reason, select(projectId, state)));
      if (ids.length === 0) return null;
      const r = await this.flushRevokeQueue(ids);
      return { projectId, revoked: r.revoked };
    });
    return (await Promise.all(work)).filter((r): r is { projectId: string; revoked: number } => r !== null);
  }

  async revokeAll(reason: string, signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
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
    for (const id of ids) state.ended.set(id, reason);
    return ids;
  }

  /**
   * Revokes queued sessions in parallel, each through the connection that created it, and
   * counts the given ones (all queued ones when `ids` is omitted). Expired sessions need no call.
   */
  async flushRevokeQueue(ids?: string[], signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
    const queued = [...this.revokeQueue.values()];
    if (queued.length === 0) return { revoked: ids?.length ?? 0, failed: 0 };
    const results = await Promise.all(
      queued.map(async (s) => {
        try {
          if (s.activeUntil === null || s.activeUntil > this.now()) {
            await s.api.revokeSession(s.id, signal ?? timeoutSignal(MINT_TIMEOUT_MS));
          }
          return { id: s.id, error: null };
        } catch (error) {
          return { id: s.id, error: error as Error };
        }
      }),
    );
    const counted = new Set(ids ?? queued.map((s) => s.id));
    let revoked = 0;
    let failed = 0;
    const handedOver = new Set<VaultApi>();
    for (const { id, error } of results) {
      if (!error) {
        this.revokeQueue.delete(id);
        if (counted.has(id)) revoked++;
        continue;
      }
      if (counted.has(id)) failed++;
      const session = queued.find((s) => s.id === id);
      if (session && error instanceof InfisicalError && error.code === CONNECTION_REPLACED) {
        // Its client was replaced and cannot log in again: trying again would fail until the
        // session expires. It leaves the queue, so the check for leftovers of the connection in
        // use, which lists this host's sessions, no longer counts it as known and revokes it.
        this.revokeQueue.delete(id);
        handedOver.add(session.api);
        this.log(
          "could not revoke a session of a replaced Infisical connection: its client can no longer log in. The check " +
            "for leftovers of the connection in use revokes it if that connection uses the same Infisical, project and " +
            "identity; otherwise it may stay active until it expires",
        );
      } else {
        this.log(`could not revoke a session: ${error.message}`);
      }
    }
    for (const api of handedOver) this.onHandOver(api);
    // Sessions already revoked by an earlier flush count as revoked.
    for (const id of counted) if (!queued.some((s) => s.id === id)) revoked++;
    return { revoked, failed };
  }

  /**
   * Revokes active sessions an earlier run of this host left behind (daemon killed, crash).
   * Sessions this process created, including ones fetched while the list was read, are kept.
   */
  async revokeLeftovers(api: VaultApi, signal?: AbortSignal): Promise<{ revoked: number; failed: number }> {
    const found = await api.listOwnActiveSessions({ app: "paseo", "paseo-host": this.hostId }, signal);
    // Fetches under way when the list was read end in their project's turn.
    await Promise.all([...this.projects.values()].map((s) => s.queue.idle()));
    const own = this.ownSessionIds();
    const stale = found.filter((s) => !own.has(s.id));
    const results = await Promise.allSettled(stale.map((s) => api.revokeSession(s.id, signal)));
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) this.log(`could not revoke ${failed} leftover session(s)`);
    // The list stops at its limit; more may be left, so the check counts as not done.
    const more = found.length >= LIST_LIMIT ? 1 : 0;
    return { revoked: stale.length - failed, failed: failed + more };
  }

  status(projectId: string, connection: Connection | null): Omit<ProjectStatus, "untrusted"> {
    const state = this.projects.get(projectId);
    const assigned = connection ? assignedServices(connection.settings, projectId) : [];
    const catalog = connection?.vault?.catalog.snapshot();
    const known = catalog && catalog.fetchedAt !== null;
    const expanded = known ? expandEntries(assigned, catalog.services) : null;
    // Found with another connection, it says nothing about this one.
    const found = state?.found && state.found.api === connection?.vault?.api ? state.found : null;
    const dropped = expanded ? expanded.dropped : (found?.dropped ?? []);
    const usable = expanded
      ? expanded.services
      : assigned.filter((n) => !isBundleEntry(n) && !dropped.includes(n));
    const byName = new Map((catalog?.services ?? []).map((s) => [s.name, s]));
    const conflicts = expanded
      ? [
          ...findConflicts(usable.map((n) => byName.get(n)!).filter(Boolean)).map(describeConflict),
          ...expanded.leftOut.map(describeLeftOut),
        ]
      : (found?.conflicts ?? []);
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
    // Each from the sessions they use, so an older session's end never explains a newer one's.
    const reasons = new Set<string>();
    for (const sessionId of [...state.agents.values(), ...state.terminals.keys()]) {
      if (this.isDead(state, sessionId)) reasons.add(state.ended.get(sessionId) ?? "the session expired");
    }
    return { agents, terminals, reason: [...reasons].join(" and ") };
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

  /**
   * Drops expired sessions from memory once Infisical no longer accepts them either, so they need
   * no call any more.
   */
  prune(): void {
    for (const state of this.projects.values()) {
      for (const id of state.ended.keys()) {
        if (![...state.agents.values()].includes(id) && !state.terminals.has(id)) state.ended.delete(id);
      }
      if (state.current && !this.isLive(state.current)) state.current = null;
      for (const [id, s] of state.sessions) {
        if (s.revoked || s.expiresAt === null || s.expiresAt > this.now()) continue;
        // Keep the record while agents or terminals refer to it, for "restart needed", and while
        // Infisical may still accept it, so a revocation still reaches it.
        const referenced = [...state.agents.values()].includes(id) || state.terminals.has(id);
        if (!referenced && s.activeUntil !== null && s.activeUntil <= this.now()) state.sessions.delete(id);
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
        queue: new SerialQueue(),
        renewing: false,
        changes: 0,
        lastError: null,
        found: null,
        agents: new Map(),
        terminals: new Map(),
        ended: new Map(),
      };
      this.projects.set(projectId, state);
    }
    return state;
  }
}

/**
 * Runs `work` with a lease of its own forked from `lease`, released once `work` is done. Throws
 * `LeaseEndedError` before `work` starts when `lease` has ended: the one point where the work of a
 * launch that ran out of time stops, before it decides or changes anything.
 */
function held<T>(lease: Lease, work: (own: Lease) => T): T {
  const own = lease.fork();
  let result: T;
  try {
    result = work(own);
  } catch (error) {
    own.release();
    throw error;
  }
  if (result instanceof Promise) return result.finally(() => own.release()) as T;
  own.release();
  return result;
}

/** The session holds a service outside `reach`. */
function holdsMore(session: LiveSession, reach: readonly string[]): boolean {
  return session.services.some((name) => !reach.includes(name));
}

export function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}
