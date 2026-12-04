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
  gitUrlProblem,
  infisicalUrlProblem,
  missingConnectionSettings,
  proxyUrlProblem,
  settingsDefinition,
  type Settings,
} from "../shared/settings";
import { UNTRUSTED_KEY } from "../shared/settings";
import { Catalog } from "./catalog";
import { runConnectionTest, type ConnectionTestDeps } from "./connection-test";
import { CredentialStore } from "./credential-store";
import { readSecretFile } from "./credentials";
import { defaultDataDir } from "./data-dir";
import { buildEnv } from "./env";
import { InfisicalClient } from "./infisical";
import { fetchProxyCa, ProxyCaStore, type FetchedCa } from "./proxy-ca";
import { SessionManager, VaultUnavailableError, type LiveSession, type VaultApi } from "./sessions";
import { UntrustedStore } from "./untrusted-store";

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

/** `generation` counts credential writes, which change the identity behind the same paths. */
function connectionKey(s: Settings, generation: number): string {
  return JSON.stringify([s.infisicalUrl, s.projectId, s.clientIdFile, s.clientSecretFile, generation]);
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
  const manager = new SessionManager(deps.hostId ?? computeHostId(daemonEnv), now, log);
  const settingsHandle = server.registerSettings(settingsDefinition);
  const dataDir = deps.dataDir ?? defaultDataDir(daemonEnv);
  const proxyCa = new ProxyCaStore(
    dataDir,
    deps.fetchCa ?? fetchProxyCa,
    now,
    log,
    () => (settings && !settings.caFile ? settings.proxyUrl : null),
  );
  const credentials = new CredentialStore(dataDir);
  let credentialGeneration = 0;
  const untrusted = new UntrustedStore(dataDir);
  const workspaces = new Map<string, WorkspaceInfo>();
  let settings: Settings | null = null;
  let currentKey: string | null = null;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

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

  async function apply(next: Settings): Promise<void> {
    refreshCaIfDue(next);
    const key = connectionKey(next, credentialGeneration);
    if (key !== currentKey) {
      const old = manager.getBackend();
      if (old) {
        // No launch fetches a session with the old connection while its sessions are revoked, and
        // the old client never logs in again: the credential files may soon hold another identity.
        manager.setBackend(null);
        old.api.retire?.();
        const r = await manager.revokeAll("the Infisical connection changed");
        if (r.revoked > 0) log(`revoked ${r.revoked} session(s) after a connection change`);
      }
      currentKey = key;
      settings = next;
      const complete =
        missingConnectionSettings(next).filter((m) => m !== "proxy URL").length === 0 &&
        !infisicalUrlProblem(next.infisicalUrl);
      if (!complete) {
        manager.setBackend(null);
        return;
      }
      const api = createApi(next);
      manager.setBackend({ settings: next, api, catalog: new Catalog((signal) => api.listServices(signal), now) });
      leftovers = { api, lastTry: 0, running: false };
      checkLeftovers();
      return;
    }
    settings = next;
    const backend = manager.getBackend();
    if (!backend) return;
    manager.setBackend({ ...backend, settings: next });
    // Only sessions that no longer match are revoked, so a session fetched for the new
    // assignment in the meantime stays.
    for (const r of await manager.revokeChanged(next, "the assigned services changed")) {
      log(`assignment of project ${r.projectId} changed; revoked ${r.revoked} session(s)`);
    }
  }

  /**
   * Revokes sessions an earlier run of this host left behind. Tried again every few minutes until
   * the list was read and every leftover revoked, so a short outage at start does not keep them.
   */
  let leftovers: { api: VaultApi; lastTry: number; running: boolean } | null = null;
  // A session request without a clear answer may have created a session nobody knows the ID of;
  // the next check, a few minutes later, revokes it.
  manager.onUncertainCreate = () => {
    const api = manager.getBackend()?.api;
    if (api && leftovers?.api !== api) leftovers = { api, lastTry: now(), running: false };
  };
  function checkLeftovers(): void {
    const pending = leftovers;
    if (!pending || pending.running || pending.api !== manager.getBackend()?.api) return;
    pending.running = true;
    pending.lastTry = now();
    void manager
      .revokeLeftovers(timeoutSignal(20_000))
      .then((r) => {
        if (r.revoked > 0) log(`revoked ${r.revoked} session(s) left over from an earlier run`);
        if (r.failed === 0 && leftovers === pending) leftovers = null;
      })
      .catch((error: Error) => log(`could not check for leftover sessions: ${error.message}`))
      .finally(() => {
        pending.running = false;
      });
  }

  function enqueue(next: Settings): void {
    queue = queue.then(() => (stopped ? undefined : apply(next))).catch((error: Error) => {
      log(`could not apply settings: ${error.message}`);
    });
  }

  // Paseo reruns the open hook of every live agent when the plugin starts. Hooks wait for the
  // first settings load, or they would reopen those agents without a session.
  // A change that arrives while the first read is under way is newer than what that read returns.
  let changed = false;
  const initialLoad: Promise<void> = Promise.all([settingsHandle.read(), proxyCa.load(), untrusted.load()])
    .then(([state]) => {
      if (changed) return queue;
      if (state.status === "ready") enqueue(state.values as Settings);
      else log("the settings document is invalid; fix it in the plugin settings");
      return queue;
    })
    .catch((error: Error) => log(`could not read the settings: ${error.message}`));
  const unsubscribe = settingsHandle.subscribe((state) => {
    changed = true;
    if (state.status === "ready") enqueue(state.values as Settings);
  });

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
   * the host is set to refuse launches without a session.
   */
  async function grant(
    paseo: PaseoApi,
    workspaceId: string | null,
    incoming: Record<string, string>,
  ): Promise<Granted | null> {
    if (!workspaceId) return null;
    await withTimeout(initialLoad, hookBudget, "settings not loaded").catch(() => undefined);
    if (!settings) return null;
    const current = settings;
    let projectId: string | null = null;
    try {
      const work = (async () => {
        const ws = await resolveWorkspace(paseo, workspaceId);
        projectId = ws.projectId;
        if (ws.untrusted) return null;
        if (!manager.getBackend()) {
          if (connectionProblems(current).length === 0) {
            throw new VaultUnavailableError("Agent Vault is not ready yet");
          }
          return null; // Not configured: the plugin stays out of the way.
        }
        const session = await manager.acquire(ws.projectId, ws.projectName);
        if (!session) return null;
        // The settings may have changed while the session was fetched: the token only goes to the
        // proxy of the connection that issued it, as configured now.
        const live = manager.getBackend();
        if (!live || live.api !== session.api) {
          throw new VaultUnavailableError("The Infisical connection changed during the start; start again");
        }
        const used = live.settings;
        if (!used.proxyUrl || proxyUrlProblem(used.proxyUrl)) {
          throw new VaultUnavailableError("Set a valid proxy URL in the Agent Vault settings");
        }
        const caFile = await caFileFor(used);
        // And again after waiting for the CA.
        const after = manager.getBackend();
        if (after?.api !== session.api || after.settings.proxyUrl !== used.proxyUrl || !manager.isLive(session)) {
          throw new VaultUnavailableError("The Agent Vault settings changed during the start; start again");
        }
        return { session, projectId: ws.projectId, settings: after.settings, caFile };
      })();
      const result = await withTimeout(
        work,
        hookBudget,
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
      if (current.onFailure === "block") throw new Error(`Agent Vault: ${message}`);
      return null;
    }
  }

  const removers = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      if (request.purpose === "history") return undefined;
      const granted = await grant(paseo, request.workspaceId, request.env);
      if (!granted) {
        manager.untrackAgent(request.agentId);
        return undefined;
      }
      manager.trackAgent(granted.projectId, request.agentId, granted.session.id);
      return { ...request, env: granted.env };
    }),
    server.addHook("terminal.create.before", async ({ request }, { paseo }) => {
      const granted = await grant(paseo, request.workspaceId, request.env);
      if (!granted) return undefined;
      manager.trackTerminal(granted.projectId, granted.session.id);
      return { ...request, env: granted.env };
    }),
    server.addHook("command.run.before", async ({ request }, { paseo }) => {
      const granted = await grant(paseo, request.workspaceId, request.env);
      if (!granted) return undefined;
      return { ...request, env: granted.env };
    }),
    server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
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
    server.addHook("agent.close.after", async ({ agent }) => {
      manager.untrackAgent(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      manager.untrackAgent(agent.id);
    }),
  ];

  server.handle(catalogRpc, async ({ refresh }) => {
    const backend = manager.getBackend();
    const problems = settings ? connectionProblems(settings) : ["The settings are not loaded yet"];
    if (backend) {
      try {
        await withTimeout(
          refresh ? backend.catalog.refresh() : backend.catalog.get(60_000),
          hookBudget,
          "Infisical did not answer within 10 s",
        );
      } catch {
        // The snapshot carries the error.
      }
    }
    const snap = backend?.catalog.snapshot();
    return {
      services: snap?.services ?? [],
      fetchedAt: snap?.fetchedAt ? new Date(snap.fetchedAt).toISOString() : null,
      error: snap?.error ?? null,
      configProblems: problems,
      hostId: manager.hostId,
    };
  });

  server.handle(statusRpc, async ({ projectId, workspaceId }) => {
    const backend = manager.getBackend();
    if (backend) {
      await withTimeout(backend.catalog.get(60_000), 5_000, "timeout").catch(() => undefined);
    }
    manager.prune();
    // The plugin's own record counts too: it may hold a workspace whose metadata write failed.
    return { ...manager.status(projectId, settings), untrusted: !!workspaceId && untrusted.has(workspaceId) };
  });

  server.handle(revokeRpc, async ({ projectId }) => {
    const r = await manager.revokeProject(projectId, "revoked from the panel");
    log(`revoked ${r.revoked} session(s) of project ${projectId} on request`);
    return r;
  });

  server.handle(restartRpc, async ({ projectId }, { paseo }) => {
    const agents = manager.staleAgents(projectId);
    const results = await Promise.allSettled(agents.map((id) => paseo.agents.ref(id).reload()));
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        failed++;
        // Keep agents that failed for a passing reason, so the card stays.
        if (/not found|unknown agent|archived/i.test((r.reason as Error)?.message ?? "")) {
          manager.untrackAgent(agents[i]);
        }
      }
    });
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
    const current = settings;
    if (!current) throw new Error("The settings are not loaded yet");
    if (dismissChange) await proxyCa.dismissChange();
    if (refresh && !current.caFile && current.proxyUrl && !proxyUrlProblem(current.proxyUrl)) {
      await proxyCa.refresh(current.proxyUrl, { fresh: true }).catch(() => undefined);
    }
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
   * replaced or gone, the old client could not log in again to revoke them.
   */
  async function revokeBeforeCredentialChange(): Promise<number> {
    if (!settings || !credentials.inUse(settings) || !manager.getBackend()) return 0;
    const r = await manager.revokeAll("the credentials changed", timeoutSignal(10_000));
    if (r.revoked > 0) log(`revoked ${r.revoked} session(s) before changing the credentials`);
    if (r.failed > 0) log(`${r.failed} session(s) could not be revoked before changing the credentials`);
    return r.failed;
  }

  /** New or deleted credentials: drop sessions and the login of the old ones, as on a connection change. */
  function credentialsChanged(): void {
    credentialGeneration++;
    if (settings) enqueue(settings);
  }

  server.handle(credentialsRpc, async () => {
    const state = await settingsHandle.read();
    return credentialsStatus(state.status === "ready" ? (state.values as Settings) : null);
  });

  /** One credential change at a time, so two saves cannot mix one's ID with the other's secret. */
  let credentialChain: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = credentialChain.then(work);
    credentialChain = next.catch(() => undefined);
    return next;
  }

  server.handle(saveCredentialsRpc, ({ clientId, clientSecret }) => oneAtATime(async () => {
    const state = await settingsHandle.read();
    if (state.status === "ready" && credentials.setByHand(state.values as Settings)) {
      throw new Error(
        "The credential files are set by hand under Advanced. Clear both paths there to store the credentials here.",
      );
    }
    const unrevoked = await revokeBeforeCredentialChange();
    const stored = await credentials.save(clientId, clientSecret);
    log(`stored new client credentials in ${credentials.dir}`);
    credentialsChanged();
    return { ...stored, unrevoked };
  }));

  server.handle(deleteCredentialsRpc, () => oneAtATime(async () => {
    const unrevoked = await revokeBeforeCredentialChange();
    const removed = await credentials.remove();
    if (removed) {
      log(`deleted the stored client credentials in ${credentials.dir}`);
      credentialsChanged();
    }
    return { removed, unrevoked };
  }));

  const pruneTimer = setInterval(() => {
    manager.prune();
    refreshCaIfDue(settings);
    void manager.flushRevokeQueue().catch(() => undefined);
    if (leftovers && now() - leftovers.lastTry >= LEFTOVER_RETRY_MS) checkLeftovers();
  }, deps.pruneIntervalMs ?? 30_000);
  pruneTimer.unref?.();

  return async () => {
    stopped = true;
    clearInterval(pruneTimer);
    unsubscribe();
    for (const remove of removers) remove();
    // Paseo sends SIGTERM 2 s after asking the plugin to stop; revoke what fits in that time.
    const r = await withTimeout(
      manager.revokeAll("the plugin stopped", timeoutSignal(STOP_BUDGET_MS)),
      STOP_BUDGET_MS + 100,
      "timeout",
    ).catch(() => null);
    if (r && r.revoked > 0) log(`revoked ${r.revoked} session(s) on stop`);
  };
}
