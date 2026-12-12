import { timeoutSignal } from "./signal";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
type PaseoApi = PluginHookContext["paseo"];
import {
  catalogRpc,
  credentialsRpc,
  deleteCredentialsRpc,
  proxyCaRpc,
  saveCredentialsRpc,
  restartRpc,
  revokeRpc,
  statusRpc,
  testConnectionRpc,
  trustRpc,
  type ConnectionTestResult,
} from "../shared/rpc";
import {
  assignedServices,
  gitUrlProblem,
  infisicalUrlProblem,
  missingConnectionSettings,
  proxyUrlProblem,
  settingsDefinition,
  type Settings,
} from "../shared/settings";
import { UNTRUSTED_KEY } from "../shared/settings";
import { Catalog } from "./catalog";
import { connectionKey, makeConnection, type Connection, type Vault } from "./connection";
import { runConnectionTest, type ConnectionTestDeps } from "./connection-test";
import { CredentialStore } from "./credential-store";
import { readSecretFile } from "./credentials";
import { defaultDataDir } from "./data-dir";
import { buildEnv } from "./env";
import { InfisicalClient } from "./infisical";
import { LeftoverChecks } from "./leftovers";
import { HostLock, SerialQueue } from "./host-lock";
import { fetchProxyCa, ProxyCaStore, type FetchedCa } from "./proxy-ca";
import { sameList, SessionManager, VaultUnavailableError, type LiveSession, type VaultApi } from "./sessions";
import { UntrustedStore } from "./untrusted-store";
import { ACCOUNT_ENV, createClaudeAccounts } from "./claude-accounts";
import type { CheckAnswer } from "../shared/claude-model";

const HOOK_BUDGET_MS = 10_000;
const STOP_BUDGET_MS = 1_800;
/** How long a launch waits for a CA fetch that is under way. */
const CA_WAIT_MS = 2_000;
/** How often the check for sessions an earlier run left behind is tried again after it failed. */
const LEFTOVER_RETRY_MS = 5 * 60_000;


export interface PluginDeps {
  /** Replaces the Infisical client, for tests. */
  createApi?: (settings: Settings) => VaultApi & Pick<InfisicalClient, "listServices">;
  hostId?: string;
  now?: () => number;
  daemonEnv?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  pruneIntervalMs?: number;
  hookBudgetMs?: number;
  /** Replaces parts of the connection test, for tests. */
  connectionTest?: Partial<ConnectionTestDeps>;
  /** The plugin's own folder; defaults to `$PASEO_HOME/plugin-data/agent-vault`. */
  dataDir?: string;
  fetchCa?: (proxyUrl: string, signal?: AbortSignal) => Promise<FetchedCa>;
  /** Makes the time limit of a start or a stop; replaceable for tests. Defaults to a timer. */
  timeLimit?: (ms: number, purpose: "start" | "stop") => TimeLimit;
  /** Runs `upkeep` every `ms` and returns what cancels it; replaceable for tests. */
  every?: (ms: number, upkeep: () => void) => () => void;
  /** Runs `run` once after `ms` and returns what cancels it; replaceable for tests. */
  later?: (ms: number, run: () => void) => () => void;
  /** Replaces the request of the Claude account usage check, for tests. */
  claudeProbe?: (url: string, signal?: AbortSignal) => Promise<CheckAnswer>;
}

/** A time limit as a signal, for work that should stop waiting once it has passed. */
export interface TimeLimit {
  signal: AbortSignal;
  clear(): void;
}

/** A stable name for this daemon: machine name plus a short hash of its Paseo home. */
export function computeHostId(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.PASEO_HOME || join(homedir(), ".paseo");
  let resolved = home;
  try {
    resolved = realpathSync(home);
  } catch {
    // Keep the configured path.
  }
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 8);
  const name = hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60) || "host";
  return `${name}-${hash}`;
}

/** An address for a message, without any user name or password in it. */
function shownUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return "An address";
  }
}

function connectionProblems(s: Settings): string[] {
  const problems = missingConnectionSettings(s).map((m) => `Set the ${m}`);
  const checks = [
    s.infisicalUrl ? infisicalUrlProblem(s.infisicalUrl) : null,
    proxyUrlProblem(s.proxyUrl),
    ...s.gitUrls.map((u) => {
      const p = gitUrlProblem(u);
      return p ? `${shownUrl(u)}: ${p}` : null;
    }),
  ];
  for (const c of checks) if (c) problems.push(c);
  return problems;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VaultUnavailableError(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function budget(ms: number): TimeLimit {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function later(ms: number, run: () => void): () => void {
  // Timers longer than about 24.8 days overflow; a week's reset is within that.
  const timer = setTimeout(run, Math.min(Math.max(0, ms), 2 ** 31 - 1));
  timer.unref?.();
  return () => clearTimeout(timer);
}

function every(ms: number, upkeep: () => void): () => void {
  const timer = setInterval(upkeep, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** `promise`, or a `VaultUnavailableError` with `message` once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  promise.catch(() => undefined);
  if (signal.aborted) return Promise.reject(new VaultUnavailableError(message));
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new VaultUnavailableError(message));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

interface WorkspaceInfo {
  projectId: string;
  projectName: string | null;
  untrusted: boolean;
  at: number;
}

export function createPlugin(server: PluginServerContext, deps: PluginDeps = {}): () => Promise<void> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[agent-vault] ${m}`));
  const daemonEnv = deps.daemonEnv ?? process.env;
  const hookBudget = deps.hookBudgetMs ?? HOOK_BUDGET_MS;
  const timeLimit = deps.timeLimit ?? budget;
  /** The settings as applied and the Infisical connection made from them; replaced, never changed. */
  let connection: Connection | null = null;
  let stopped = false;
  /** The connection launches decide with: none once the plugin is stopping. */
  const forLaunches = (): Connection | null => (stopped ? null : connection);
  const lock = new HostLock();
  const manager = new SessionManager(deps.hostId ?? computeHostId(daemonEnv), forLaunches, now, log);
  const settingsHandle = server.registerSettings(settingsDefinition);
  const dataDir = deps.dataDir ?? defaultDataDir(daemonEnv);
  const proxyCa = new ProxyCaStore(
    dataDir,
    deps.fetchCa ?? fetchProxyCa,
    now,
    log,
    () => (connection && !connection.settings.caFile ? connection.settings.proxyUrl : null),
  );
  const credentials = new CredentialStore(dataDir);
  let credentialGeneration = 0;
  const untrusted = new UntrustedStore(dataDir);
  const workspaces = new Map<string, WorkspaceInfo>();
  const claude = createClaudeAccounts(server, {
    now,
    log,
    dataDir,
    every: deps.every ?? every,
    later: deps.later ?? later,
    probe: deps.claudeProbe,
    // Answered the way launches answer it; a workspace that cannot be told gets no account.
    workspace: async (paseo, workspaceId) => {
      try {
        const ws = await withTimeout(resolveWorkspace(paseo, workspaceId), 5_000, "timeout");
        return { projectId: ws.projectId, projectName: ws.projectName, untrusted: ws.untrusted };
      } catch {
        return null;
      }
    },
  });

  const createApi =
    deps.createApi ??
    ((s: Settings) =>
      new InfisicalClient({
        baseUrl: s.infisicalUrl,
        projectId: s.projectId,
        readClientId: () => readSecretFile("client ID", s.clientIdFile),
        readClientSecret: () => readSecretFile("client secret", s.clientSecretFile),
      }));

  /** Fetches the proxy's CA when launches need it and none is stored or the stored one is old. */
  function refreshCaIfDue(s: Settings | null): void {
    if (!s || s.caFile || !s.proxyUrl || proxyUrlProblem(s.proxyUrl) || !proxyCa.due(s.proxyUrl)) return;
    void proxyCa.refresh(s.proxyUrl).catch((error: Error) => log(`could not fetch the proxy's CA: ${error.message}`));
  }

  /**
   * Applies `next`. An ordinary change (assignment, proxy) puts a new connection object with the
   * same vault in place at once and does not hold up launches. A change of the connection itself
   * takes the host lock exclusively.
   */
  async function apply(next: Settings): Promise<void> {
    refreshCaIfDue(next);
    if (connectionKey(next, credentialGeneration) === connection?.key) {
      applyOrdinary(next);
      return;
    }
    await lock.exclusive(async () => {
      const latest = await savedOr(next);
      if (connectionKey(latest, credentialGeneration) === connection?.key) applyOrdinary(latest);
      else await replaceConnection(latest);
    });
  }

  /**
   * Same vault, new settings. Sessions that no longer match are revoked in each project's turn,
   * after the decisions made with the settings before; a session fetched for the new assignment
   * in the meantime stays.
   */
  function applyOrdinary(next: Settings): void {
    const before = connection!.settings;
    connection = makeConnection(next, connection!.vault, connection!.key);
    // Projects whose entries this change rewrote; in the others, only a session holding a service
    // the assignment no longer reaches can go.
    const touched = (projectId: string) =>
      !sameList(assignedServices(before, projectId), assignedServices(next, projectId));
    void manager
      .revokeChanged("the assigned services changed", touched)
      .then((list) => {
        for (const r of list) log(`assignment of project ${r.projectId} changed; revoked ${r.revoked} session(s)`);
      })
      .catch((error: Error) => log(`could not revoke after an assignment change: ${error.message}`));
  }

  /** The settings as saved, or `fallback` while the document is invalid. */
  async function savedOr(fallback: Settings): Promise<Settings> {
    const state = await settingsHandle.read();
    return state.status === "ready" ? (state.values as Settings) : fallback;
  }

  /**
   * Puts a connection with a new vault in place. Runs with the host lock held exclusively: no
   * launch runs or starts, so every session of the old vault is known here and none is added.
   * The new connection is made from the settings as saved once the old sessions are revoked, so
   * launches waiting for the lock go on with what was saved meanwhile.
   */
  async function replaceConnection(fallback: Settings): Promise<void> {
    // After a stop there is no connection; the stop revokes what is left.
    if (stopped) return;
    const old = connection?.vault;
    if (old) {
      // Retired first: the old client revokes with the access token it has and never logs in
      // again, as the credential files may hold another identity by now, meant for another
      // Infisical. Revocations that fail are retried with it later.
      old.api.retire?.();
      const r = await manager.revokeAll("the Infisical connection changed");
      if (r.revoked > 0) log(`revoked ${r.revoked} session(s) after a connection change`);
      if (r.failed > 0) {
        log(`${r.failed} session(s) of the previous connection could not be revoked; they stay valid until they expire unless a retry succeeds`);
      }
    }
    const next = await savedOr(fallback);
    // Nothing new after a stop began; the stop revokes what is left.
    if (stopped) return;
    refreshCaIfDue(next);
    const key = connectionKey(next, credentialGeneration);
    const complete =
      missingConnectionSettings(next).filter((m) => m !== "proxy URL").length === 0 &&
      !infisicalUrlProblem(next.infisicalUrl);
    const vault = complete ? createVault(next) : null;
    connection = makeConnection(next, vault, key);
    // Checks still pending for the old vault stay and run with its retired client.
    if (vault) leftovers.note(vault, "now");
  }

  function createVault(s: Settings): Vault {
    const api = createApi(s);
    // After each read, sessions that hold a service the list no longer gives them are revoked.
    const vault: Vault = {
      api,
      catalog: new Catalog((signal) => api.listServices(signal), now, undefined, () => {
        void manager.revokeWider(vault).then((list) => {
          for (const r of list) log(`a service left the assignment of project ${r.projectId}; revoked ${r.revoked} session(s)`);
        });
      }),
    };
    return vault;
  }

  /**
   * Revokes sessions an earlier run of this host left behind, per vault. Tried again every few
   * minutes until the list was read and every leftover revoked, so a short outage at start does
   * not keep them.
   */
  const leftovers = new LeftoverChecks(
    (vault, signal) => manager.revokeLeftovers(vault.api, signal ?? timeoutSignal(20_000)),
    now,
    LEFTOVER_RETRY_MS,
    log,
    (vault) => connection?.vault === vault,
  );
  // A session request without a clear answer may have created a session nobody knows the ID of;
  // a check a few minutes later revokes it, or the stop's.
  manager.onUncertainCreate = (vault) => leftovers.note(vault, "later");
  // Revocations a replaced client can no longer make: the check of the connection in use looks.
  // During a connection change that is the next connection's first check.
  manager.onHandOver = (api) => {
    const vault = connection?.vault;
    if (vault && vault.api !== api) leftovers.note(vault, "now");
  };

  /**
   * Settings changes and credential changes, one after another. A settings change reads the
   * document as saved when its turn comes, so no change puts older settings back in place.
   */
  const changes = new SerialQueue();
  let applyQueued: Promise<void> | null = null;

  /** Applies the settings as saved, in the next turn; calls while that turn waits share it. */
  function applySaved(): Promise<void> {
    if (!applyQueued) {
      const queued: Promise<void> = changes
        .run(async () => {
          if (applyQueued === queued) applyQueued = null;
          if (stopped) return;
          const state = await settingsHandle.read();
          if (state.status !== "ready") {
            log("the settings document is invalid; fix it in the plugin settings");
            return;
          }
          await apply(state.values as Settings);
        })
        .catch((error: Error) => log(`could not apply settings: ${error.message}`));
      applyQueued = queued;
    }
    return applyQueued;
  }

  // The first turn reads what earlier runs stored.
  void changes.run(() => Promise.all([proxyCa.load(), untrusted.load()]));
  // Paseo reruns the open hook of every live agent when the plugin starts. Hooks wait for the
  // first settings load, or they would reopen those agents without a session.
  const initialLoad: Promise<void> = applySaved();
  const unsubscribe = settingsHandle.subscribe(() => void applySaved());

  /**
   * Whether a workspace gets no sessions, answered the way launches answer it (metadata and the
   * plugin's own record). When the workspace cannot be read within 5 s: only the plugin's own
   * record, or untrusted while that record is unreadable too.
   */
  async function isUntrusted(paseo: PaseoApi, workspaceId: string): Promise<boolean> {
    try {
      return (await withTimeout(resolveWorkspace(paseo, workspaceId), 5_000, "timeout")).untrusted;
    } catch {
      return untrusted.ready().then(() => untrusted.has(workspaceId), () => true);
    }
  }

  async function resolveWorkspace(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceInfo> {
    await untrusted.ready();
    const cached = workspaces.get(workspaceId);
    if (cached && now() - cached.at < 60_000) {
      return { ...cached, untrusted: cached.untrusted || untrusted.has(workspaceId) };
    }
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    if (!ws) throw new VaultUnavailableError(`Workspace ${workspaceId} not found`);
    const metadata = (ws.metadata ?? {}) as Record<string, unknown>;
    const info: WorkspaceInfo = {
      projectId: ws.projectId,
      projectName: (ws as { projectDisplayName?: string }).projectDisplayName ?? null,
      untrusted: untrusted.has(workspaceId) || metadata[UNTRUSTED_KEY] === true,
      at: now(),
    };
    workspaces.set(workspaceId, info);
    return info;
  }

  /** The CA path launches get: the setting, else the CA fetched from the proxy, if any. */
  async function caFileFor(s: Settings): Promise<string> {
    if (s.caFile) return s.caFile;
    // The first fetch after a start or a proxy change may still run; a launch waits for it
    // (within the hook budget) rather than starting without the CA.
    if (!proxyCa.pathFor(s.proxyUrl)) {
      // Briefly: a hanging proxy must not cost the launch its session.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        proxyCa.settled(s.proxyUrl),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, CA_WAIT_MS))),
      ]).finally(() => clearTimeout(timer));
    }
    return proxyCa.pathFor(s.proxyUrl);
  }

  interface Granted {
    env: Record<string, string>;
    session: LiveSession;
    projectId: string;
  }

  /**
   * The variables a launch in `workspaceId` gets, or null to leave it unchanged. Throws only when
   * the host is set to refuse launches without a session. Everything counts toward one hook
   * budget: waiting for the first settings load and for the host lock included.
   */
  async function grant(
    paseo: PaseoApi,
    workspaceId: string | null,
    incoming: Record<string, string>,
  ): Promise<Granted | null> {
    if (!workspaceId) return null;
    const limit = timeLimit(hookBudget, "start");
    let projectId: string | null = null;
    // Set once the settings are loaded; decides what a failure does.
    let entry: Connection | null = null;
    try {
      await untilAborted(initialLoad, limit.signal, "settings not loaded").catch(() => undefined);
      entry = forLaunches();
      if (!entry) return null;
      const work = (async () => {
        const lease = await lock.shared(limit.signal);
        // Past the budget the launch gives up and its lease ends, so from then on it changes no
        // session state (see `SessionManager.acquire`); a fetch it started keeps a lease of its own.
        limit.signal.addEventListener("abort", () => lease.release(), { once: true });
        try {
          const ws = await resolveWorkspace(paseo, workspaceId);
          projectId = ws.projectId;
          if (ws.untrusted) return null;
          // Not configured: the plugin stays out of the way. The vault cannot change while the
          // lease is held.
          if (!forLaunches()?.vault) return null;
          const granted = await manager.acquire(ws.projectId, ws.projectName, lease);
          if (!granted) return null;
          // From here on, one connection: the one the session goes with.
          const { session, connection: used } = granted;
          const settings = used.settings;
          if (!settings.proxyUrl || proxyUrlProblem(settings.proxyUrl)) {
            throw new VaultUnavailableError("Set a valid proxy URL in the Agent Vault settings");
          }
          const caFile = await caFileFor(settings);
          return { session, projectId: ws.projectId, settings, caFile };
        } finally {
          lease.release();
        }
      })();
      const result = await untilAborted(
        work,
        limit.signal,
        `Agent Vault did not answer within ${Math.round(hookBudget / 1000)} s`,
      );
      if (!result) return null;
      const built = buildEnv(
        {
          proxyUrl: result.settings.proxyUrl,
          token: result.session.token,
          caFile: result.caFile,
          gitUrls: result.settings.gitUrls,
          generalProxy: result.settings.generalProxy,
          hostKeys: result.session.hostKeys,
        },
        incoming,
        daemonEnv,
      );
      if (built.warning) manager.recordError(result.projectId, built.warning);
      return { env: built.env, session: result.session, projectId: result.projectId };
    } catch (error) {
      const message = (error as Error).message;
      if (projectId) manager.recordError(projectId, message);
      log(`no session for workspace ${workspaceId}: ${message}`);
      if (entry?.settings.onFailure === "block") throw new Error(`Agent Vault: ${message}`);
      return null;
    } finally {
      limit.clear();
    }
  }

  const removers = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (request.purpose === "history") return undefined;
      // The Claude account and the session are decided side by side; neither waits for the other.
      const [account, granted] = await Promise.all([
        claude.accountForOpen(paseo, request).catch((error: Error) => {
          log(`no Claude account for agent ${request.agentId}: ${error.message}`);
          return null;
        }),
        grant(paseo, request.workspaceId, request.env),
      ]);
      if (granted) manager.trackAgent(granted.projectId, request.agentId, granted.session.id);
      else manager.untrackAgent(request.agentId);
      if (!granted && !account) return undefined;
      const env = { ...(granted?.env ?? request.env), ...(account ? { [ACCOUNT_ENV]: account } : {}) };
      return { ...request, env };
    }),
    // Every hook hands Paseo's handle to the accounts, so agents that wait across a restart can go
    // on before the next agent hook.
    server.addHook("terminal.create.before", async ({ request }, { paseo }) => {
      claude.seen(paseo);
      const granted = await grant(paseo, request.workspaceId, request.env);
      if (!granted) return undefined;
      manager.trackTerminal(granted.projectId, granted.session.id);
      return { ...request, env: granted.env };
    }),
    server.addHook("command.run.before", async ({ request }, { paseo }) => {
      claude.seen(paseo);
      const granted = await grant(paseo, request.workspaceId, request.env);
      if (!granted) return undefined;
      return { ...request, env: granted.env };
    }),
    server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
      claude.seen(paseo);
      if ((workspace as { untrusted?: boolean }).untrusted !== true) return;
      // Remember it across restarts in two places; Paseo tells plugins only at creation.
      const [file, metadata] = await Promise.allSettled([
        untrusted.add(workspace.id),
        paseo.workspaces.ref(workspace.id).setMetadata({ [UNTRUSTED_KEY]: true }),
      ]);
      if (file.status === "rejected" && metadata.status === "rejected") {
        log(
          `could not record workspace ${workspace.id} as untrusted; it gets no session until the plugin restarts: ` +
            `${(file.reason as Error).message}`,
        );
      }
    }),
    server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
      claude.seen(paseo);
      manager.untrackAgent(agent.id);
      claude.untrack(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      claude.seen(paseo);
      manager.untrackAgent(agent.id);
      claude.forget(agent.id);
    }),
  ];

  server.handle(catalogRpc, async ({ refresh }) => {
    const vault = connection?.vault;
    if (vault) {
      try {
        await withTimeout(
          refresh ? vault.catalog.refresh() : vault.catalog.get(60_000),
          hookBudget,
          "Infisical did not answer within 10 s",
        );
      } catch {
        // The snapshot carries the error.
      }
    }
    // The connection as it is now: it may have changed during the read.
    const current = connection;
    const problems = current ? connectionProblems(current.settings) : ["The settings are not loaded yet"];
    const snap = current?.vault?.catalog.snapshot();
    return {
      services: snap?.services ?? [],
      fetchedAt: snap?.fetchedAt ? new Date(snap.fetchedAt).toISOString() : null,
      error: snap?.error ?? null,
      configProblems: problems,
      hostId: manager.hostId,
    };
  });

  server.handle(statusRpc, async ({ projectId, workspaceId }, { paseo }) => {
    const vault = connection?.vault;
    if (vault) await withTimeout(vault.catalog.get(60_000), 5_000, "timeout").catch(() => undefined);
    manager.prune();
    return { ...manager.status(projectId, connection), untrusted: workspaceId ? await isUntrusted(paseo, workspaceId) : false };
  });

  server.handle(revokeRpc, async ({ projectId }) => {
    // In the project's turn: sessions of the project being fetched now are revoked too, and
    // launches of other projects go on.
    const r = await manager.revokeProject(projectId, "revoked from the panel");
    log(`revoked ${r.revoked} session(s) of project ${projectId} on request`);
    return r;
  });

  server.handle(restartRpc, async ({ projectId }, { paseo }) => {
    const agents = manager.staleAgents(projectId);
    const failures = await Promise.all(
      agents.map(async (id) => {
        try {
          await paseo.agents.ref(id).reload();
          return null;
        } catch (reason) {
          return { id, reason };
        }
      }),
    );
    let failed = 0;
    for (const f of failures) {
      if (!f) continue;
      failed++;
      // Keep agents that failed for a passing reason, so the card stays.
      if (/not found|unknown agent|archived/i.test((f.reason as Error)?.message ?? "")) manager.untrackAgent(f.id);
    }
    manager.clearStaleTerminals(projectId);
    return { reloaded: agents.length - failed, failed };
  });

  server.handle(trustRpc, async ({ workspaceId }, { paseo }) => {
    await paseo.workspaces.ref(workspaceId).setMetadata({ [UNTRUSTED_KEY]: null });
    await untrusted.delete(workspaceId);
    workspaces.delete(workspaceId);
    log(`workspace ${workspaceId} allowed to get sessions`);
    return { ok: true };
  });

  // A second click while a test runs gets the same result, not a second login, unless the settings
  // or the stored credentials changed since that run began.
  let testRun: { key: string; promise: Promise<ConnectionTestResult> } | null = null;
  server.handle(testConnectionRpc, async () => {
    // Read the saved document rather than the applied copy, so a test right after a save checks
    // what was saved.
    const state = await settingsHandle.read();
    const key = JSON.stringify([state.revision, credentialGeneration]);
    if (testRun?.key !== key) {
      const promise: Promise<ConnectionTestResult> = (async () => {
        if (state.status !== "ready") throw new Error("The settings document is invalid; fix or reset it first");
        const values = state.values as Settings;
        const result = await runConnectionTest(values, {
          hostId: manager.hostId,
          now,
          // The CA the test fetched is as good as one fetched in the background.
          onCa: values.caFile ? undefined : (proxyUrl, ca) => proxyCa.store(proxyUrl, ca).catch(() => undefined),
          ...deps.connectionTest,
        });
        const failed = result.steps.find((s) => s.status === "failed");
        log(failed ? `connection test failed at: ${failed.label}` : "connection test passed");
        return result;
      })().finally(() => {
        if (testRun?.promise === promise) testRun = null;
      });
      testRun = { key, promise };
    }
    return testRun.promise;
  });

  server.handle(proxyCaRpc, async ({ refresh, dismissChange }) => {
    const asked = connection?.settings;
    if (!asked) throw new Error("The settings are not loaded yet");
    if (dismissChange) await proxyCa.dismissChange();
    if (refresh && !asked.caFile && asked.proxyUrl && !proxyUrlProblem(asked.proxyUrl)) {
      await proxyCa.refresh(asked.proxyUrl, { fresh: true }).catch(() => undefined);
    }
    // The settings as they are now: they may have changed meanwhile.
    const current = connection?.settings ?? asked;
    return proxyCa.status(current.caFile, current.proxyUrl);
  });

  async function credentialsStatus(s: Settings | null) {
    return {
      storedAt: await credentials.storedAt(),
      dir: credentials.dir,
      clientIdFile: credentials.clientIdFile,
      clientSecretFile: credentials.clientSecretFile,
      inUse: s ? credentials.inUse(s) : false,
      setByHand: s ? credentials.setByHand(s) : false,
    };
  }

  /**
   * Revokes this host's sessions while the old credentials are still on disk: once the files are
   * replaced or gone, the old client could not log in again to revoke them. Then sets that client
   * aside. Only when the settings use the stored files; other files do not change here.
   */
  async function setAsideOldCredentials(): Promise<{ unrevoked: number; setAside: boolean }> {
    const current = connection;
    if (!current?.vault || !credentials.inUse(current.settings)) return { unrevoked: 0, setAside: false };
    const r = await manager.revokeAll("the credentials changed", timeoutSignal(10_000));
    if (r.revoked > 0) log(`revoked ${r.revoked} session(s) before changing the credentials`);
    if (r.failed > 0) log(`${r.failed} session(s) could not be revoked before changing the credentials`);
    current.vault.api.retire?.();
    return { unrevoked: r.failed, setAside: true };
  }

  /**
   * After new or deleted credentials: a new vault, from the settings as saved, not as applied
   * last. An invalid document leaves the settings as applied, as for any change.
   */
  async function reconnect(): Promise<void> {
    credentialGeneration++;
    if (connection) await replaceConnection(connection.settings);
  }

  /**
   * A credential change: in the turn of settings changes and with the host lock held exclusively,
   * so it runs alone, after every launch under way, and connects anew before any launch goes on.
   */
  function credentialChange<T>(work: () => Promise<T>): Promise<T> {
    return changes.run(() => lock.exclusive(work));
  }

  server.handle(credentialsRpc, async () => {
    const state = await settingsHandle.read();
    return credentialsStatus(state.status === "ready" ? (state.values as Settings) : null);
  });

  server.handle(saveCredentialsRpc, ({ clientId, clientSecret }) =>
    credentialChange(async () => {
      const state = await settingsHandle.read();
      if (state.status === "ready" && credentials.setByHand(state.values as Settings)) {
        throw new Error(
          "The credential files are set by hand under Advanced. Clear both paths there to store the credentials here.",
        );
      }
      // Refused values change nothing: checked before the old client is set aside.
      credentials.check(clientId, clientSecret);
      const { unrevoked, setAside } = await setAsideOldCredentials();
      let saved = false;
      try {
        const stored = await credentials.save(clientId, clientSecret);
        saved = true;
        log(`stored new client credentials in ${credentials.dir}`);
        return { ...stored, unrevoked };
      } finally {
        // Also after a failed write when the old client was set aside.
        if (saved || setAside) await reconnect();
      }
    }),
  );

  server.handle(deleteCredentialsRpc, () =>
    credentialChange(async () => {
      const { unrevoked, setAside } = await setAsideOldCredentials();
      let removed = false;
      try {
        removed = await credentials.remove();
        if (removed) log(`deleted the stored client credentials in ${credentials.dir}`);
        return { removed, unrevoked };
      } finally {
        if (removed || setAside) await reconnect();
      }
    }),
  );

  const stopUpkeep = (deps.every ?? every)(deps.pruneIntervalMs ?? 30_000, () => {
    manager.prune();
    refreshCaIfDue(connection?.settings ?? null);
    void manager.flushRevokeQueue().catch(() => undefined);
    leftovers.tick();
  });

  return async () => {
    // From now on no launch decides on a session (see `forLaunches`); fetches under way end in
    // their project's turn, and changes waiting for the lock still see the connection they change.
    stopped = true;
    stopUpkeep();
    unsubscribe();
    for (const remove of removers) remove();
    // Exclusively: sessions being fetched now are revoked too, and no launch waiting for the lock
    // gets a session afterwards. Paseo sends SIGTERM 2 s after asking the plugin to stop; revoke
    // what fits in that time. Should launches hold the lock longer, this still runs once they end.
    const limit = timeLimit(STOP_BUDGET_MS, "stop");
    let last: Vault | null = null;
    const stopping = lock.exclusive(async () => {
      last = connection?.vault ?? null;
      connection = null;
      // Its own time from when it can run: when launches held it up past the stop's time and the
      // process still runs, the revocations still get their chance.
      const signal = limit.signal.aborted ? timeoutSignal(STOP_BUDGET_MS) : limit.signal;
      // The checks still noted (a session request without an answer, the start's own) run now too.
      const [r] = await Promise.all([manager.revokeAll("the plugin stopped", signal), leftovers.finish(signal, last)]);
      return r;
    });
    const r = await untilAborted(stopping, limit.signal, "timeout").catch(() => null);
    // Writes under way (the proxy CA, untrusted workspaces, Claude account checks) end before the
    // stop does, so the next start reads them.
    await untilAborted(Promise.all([proxyCa.idle(), untrusted.idle(), claude.stop()]), limit.signal, "timeout").catch(
      () => undefined,
    );
    limit.clear();
    if (!r) {
      log(
        "the stop ran out of time before every session was revoked; starts under way may still get a session, " +
          "which the next start's check for leftovers revokes",
      );
      leftovers.report(connection?.vault ?? last);
    } else if (r.revoked > 0) {
      log(`revoked ${r.revoked} session(s) on stop`);
    }
  };
}
