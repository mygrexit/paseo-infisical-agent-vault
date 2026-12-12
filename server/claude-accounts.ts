import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { UsageAccount, UsageScope } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  accountAtOpen,
  accountState,
  CHECK_EVERY_MS,
  classify,
  decideSwitch,
  MINUTE,
  recommend,
  type CheckAnswer,
  type Reading,
} from "../shared/claude-model";
import { claudeCheckRpc, claudeReopenRpc, claudeStatusRpc, type ClaudeStatus } from "../shared/claude-rpc";
import {
  ACCOUNT_ENV,
  ACCOUNT_NAME,
  accountLabel,
  chosenAccount,
  claudeSettingsDefinition,
  DEFAULT_CLAUDE_SETTINGS,
  probeUrl,
  type ClaudeSettings,
} from "../shared/claude-settings";
import { CONTINUE_PROMPT, NO_GATEWAY, notifications } from "../shared/claude-texts";
import { probe as realProbe } from "./claude-probe";
import { ClaudeStore } from "./claude-store";
import { usageReport } from "./claude-usage";

type PaseoApi = PluginHookContext["paseo"];

/** What the plugin knows about the workspace an agent opens in. */
export interface WorkspaceFacts {
  projectId: string;
  projectName: string | null;
  untrusted: boolean;
}

export interface ClaudeDeps {
  now: () => number;
  log: (message: string) => void;
  dataDir: string;
  /** The workspace's project and trust, or null when it cannot be told. */
  workspace: (paseo: PaseoApi, workspaceId: string) => Promise<WorkspaceFacts | null>;
  /** Replaces the usage check's request, for tests. */
  probe?: (url: string, signal?: AbortSignal) => Promise<CheckAnswer>;
  /** Runs `round` every `ms`; returns what cancels it. */
  every: (ms: number, round: () => void) => () => void;
}

/** The parts of an agent's open request this module reads. */
export interface OpenFacts {
  agentId: string;
  workspaceId: string | null;
  provider: string;
  purpose: string;
}

interface AgentRecord {
  account: string;
  projectId: string | null;
  projectName: string | null;
}

/** How long a warning or hint about one account and one state is not repeated. */
const NOTICE_QUIET_MS = 30 * MINUTE;

const usageInput = z.object({ account: z.string().regex(ACCOUNT_NAME) }).strict();

/**
 * Claude accounts: the account each agent gets (`ACCOUNT_ENV`), the usage checks of every account,
 * Paseo's usage cards, and moving agents off an account at its limit while automatic switching is
 * on. Registers its settings, the turn hook, the usage source and its RPCs; the plugin's open hook
 * asks `accountForOpen`.
 */
export function createClaudeAccounts(server: PluginServerContext, deps: ClaudeDeps) {
  const { now, log } = deps;
  const probe = deps.probe ?? realProbe;
  const store = new ClaudeStore(deps.dataDir, log);
  const handle = server.registerSettings(claudeSettingsDefinition);
  let settings: ClaudeSettings = DEFAULT_CLAUDE_SETTINGS;
  let stopped = false;
  const stopping = new AbortController();
  const inFlight = new Map<string, Promise<Reading | null>>();
  const agents = new Map<string, AgentRecord>();
  /** Notices sent, by key, with when; so one state of one account is told once in a while. */
  const told = new Map<string, number>();
  let round: Promise<void> | null = null;

  async function applySaved(): Promise<void> {
    const state = await handle.read();
    if (state.status !== "ready") {
      log("the Claude accounts settings are invalid; fix them in the plugin settings");
      return;
    }
    settings = state.values as ClaudeSettings;
    await store.keepAccounts(settings.accounts.map((a) => a.name));
  }
  const ready: Promise<void> = store
    .load()
    .then(applySaved)
    .catch((error: Error) => log(`could not load the Claude accounts settings: ${error.message}`));
  const unsubscribe = handle.subscribe(() => void ready.then(applySaved).catch(() => undefined));

  const known = (name: string) => settings.accounts.some((a) => a.name === name);
  const label = (name: string) => accountLabel(settings, name);

  /**
   * The newest check of `account`, made now unless one is younger than `maxAgeMs`. Checks of
   * one account never run side by side. Null when the account or the gateway address is not set.
   */
  function check(account: string, maxAgeMs = CHECK_EVERY_MS): Promise<Reading | null> {
    const url = probeUrl(settings.gatewayUrl, account);
    if (!url || !known(account) || stopped) return Promise.resolve(null);
    const latest = store.history(account).at(-1);
    if (latest && now() - latest.at < maxAgeMs) return Promise.resolve(latest);
    const running = inFlight.get(account);
    if (running) return running;
    const work = (async () => {
      const answer = await probe(url, stopping.signal);
      if (stopped) return null;
      const reading = classify(answer, now());
      await store.addReading(account, reading);
      return reading;
    })().finally(() => inFlight.delete(account));
    inFlight.set(account, work);
    return work;
  }

  /** One round: every account, one after another, unless its last check is recent. */
  function runRound(maxAgeMs = CHECK_EVERY_MS - MINUTE): Promise<void> {
    if (!round) {
      round = (async () => {
        await ready;
        await store.pruneOverrides(now());
        for (const account of settings.accounts) {
          if (stopped) break;
          await check(account.name, maxAgeMs).catch((error: Error) =>
            log(`could not check Claude account ${account.name}: ${error.message}`),
          );
        }
      })().finally(() => (round = null));
    }
    return round;
  }

  const stopTimer = deps.every(CHECK_EVERY_MS, () => {
    if (settings.probe && settings.gatewayUrl) void runRound();
  });
  void ready.then(() => {
    if (settings.probe && settings.gatewayUrl) void runRound();
  });

  function notify(key: string, text: { title: string; body: string }, agentId?: string): void {
    // Keys name agents and limit times, so the map would only grow: drop what is quiet no more.
    for (const [old, at] of told) if (now() - at >= NOTICE_QUIET_MS) told.delete(old);
    const at = told.get(key);
    if (at !== undefined) return;
    told.set(key, now());
    void Promise.resolve(
      server.notifications?.send({ ...text, key, ...(agentId ? { open: { type: "agent" as const, agentId } } : {}) }),
    ).catch((error: Error) => log(`could not send a notification: ${error.message}`));
  }

  /** The account an agent would get if it opened now, without any switch: for "reopen to change". */
  function expectedFor(agentId: string, record: AgentRecord): string | null {
    const override = store.override(agentId);
    if (override && override.until > now() && known(override.account)) return override.account;
    return chosenAccount(settings, record.projectId);
  }

  /**
   * The account an agent gets as it opens, or null to leave its variables as they are (no
   * account set, another provider, a history view, an untrusted workspace, or a workspace that
   * cannot be told). Opening while the chosen account is at its limit, with automatic switching
   * on, gives it the account that lasts longest instead.
   */
  async function accountForOpen(paseo: PaseoApi, request: OpenFacts): Promise<string | null> {
    if (request.purpose === "history") return null;
    await ready;
    if (stopped || !settings.providers.includes(request.provider) || settings.accounts.length === 0) {
      agents.delete(request.agentId);
      return null;
    }
    let facts: WorkspaceFacts | null = null;
    if (request.workspaceId) {
      facts = await deps.workspace(paseo, request.workspaceId);
      if (!facts || facts.untrusted) {
        agents.delete(request.agentId);
        return null;
      }
    }
    const at = now();
    const chosen = chosenAccount(settings, facts?.projectId ?? null);
    const { account, newOverride } = accountAtOpen({
      chosen,
      override: store.override(request.agentId),
      autoSwitch: settings.autoSwitch,
      accounts: settings.accounts,
      histories: store.histories(),
      now: at,
    });
    if (!account) {
      agents.delete(request.agentId);
      return null;
    }
    agents.set(request.agentId, { account, projectId: facts?.projectId ?? null, projectName: facts?.projectName ?? null });
    if (newOverride && chosen) {
      void store.setOverride(request.agentId, newOverride);
      void store.addSwitch({
        at,
        agentId: request.agentId,
        projectName: facts?.projectName ?? null,
        from: chosen,
        to: account,
        reason: "open",
        continued: null,
      });
      log(`agent ${request.agentId} opens with Claude account ${account}: ${chosen} is at its limit`);
      notify(
        `open:${request.agentId}:${newOverride.until}`,
        notifications.switched(label(chosen), label(account), newOverride.until, at),
        request.agentId,
      );
    }
    const state = accountState(store.history(account), at);
    if (state.kind === "error") {
      notify(`warn:${account}:${state.error}`, notifications.openWarning(label(account), state.error), request.agentId);
    }
    return account;
  }

  /**
   * After a turn that failed: checks the agent's account now. At its limit, with automatic
   * switching on, the agent gets the account that lasts longest, is opened again with it and told
   * to go on; at most once per cooldown. Otherwise a notification says when an account is free.
   * Reads nothing of the turn but whether it failed.
   */
  async function onTurnFailed(agentId: string, background: boolean, paseo: PaseoApi): Promise<void> {
    const record = agents.get(agentId);
    if (!record || background || stopped) return;
    const from = record.account;
    // A check of its own after the failure; agents that stop at once share it.
    await check(from, 0);
    const at = now();
    const override = store.override(agentId);
    const decision = decideSwitch({
      from,
      autoSwitch: settings.autoSwitch,
      accounts: settings.accounts,
      histories: store.histories(),
      lastSwitchAt: override?.at ?? null,
      now: at,
    });
    switch (decision.kind) {
      case "not-limited":
        return;
      case "off":
      case "cooldown": {
        const state = accountState(store.history(from), at);
        if (state.kind !== "limited") return;
        const other = recommend(settings.accounts, store.histories(), at, [from]);
        notify(
          `hint:${from}:${state.until}`,
          notifications.hint(label(from), state.until, other.kind === "pick" ? label(other.name) : null, at),
          agentId,
        );
        if (decision.kind === "cooldown") log(`agent ${agentId} stopped at the limit of ${from} again; not moved within the cooldown`);
        return;
      }
      case "all-full":
        notify(`full:${agentId}:${decision.limitedUntil}`, notifications.allFull(label(from), decision.firstFree && { name: label(decision.firstFree.name), at: decision.firstFree.at }, at), agentId);
        return;
      case "switch": {
        await store.setOverride(agentId, { account: decision.to, from, until: decision.limitedUntil, at });
        let continued = false;
        try {
          await paseo.agents.ref(agentId).reload();
          await paseo.agents.ref(agentId).send(CONTINUE_PROMPT);
          continued = true;
        } catch (error) {
          log(`agent ${agentId} moved to Claude account ${decision.to} but could not be opened again and told to go on: ${(error as Error).message}`);
        }
        await store.addSwitch({ at, agentId, projectName: record.projectName, from, to: decision.to, reason: "limit", continued });
        log(`agent ${agentId} moved from Claude account ${from} to ${decision.to}`);
        notify(`switch:${agentId}:${decision.limitedUntil}`, notifications.switched(label(from), label(decision.to), decision.limitedUntil, at), agentId);
        return;
      }
    }
  }

  function untrack(agentId: string): void {
    agents.delete(agentId);
    void store.setOverride(agentId, null);
  }

  function status(): ClaudeStatus {
    const names = settings.accounts.map((a) => a.name);
    const histories = Object.fromEntries(names.map((n) => [n, [...store.history(n)]]));
    return {
      histories,
      agents: [...agents].map(([id, r]) => ({ id, account: r.account, expected: expectedFor(id, r), projectName: r.projectName })),
      switches: [...store.switches()].reverse().slice(0, 20),
      checking: round !== null || inFlight.size > 0,
      now: now(),
    };
  }

  const removeTurnHook = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (outcome.kind !== "failed") return;
    await onTurnFailed(agent.id, agent.background, paseo).catch((error: Error) =>
      log(`could not handle the failed turn of agent ${agent.id}: ${error.message}`),
    );
  });

  server.handle(claudeStatusRpc, async () => {
    await ready;
    return status();
  });

  server.handle(claudeCheckRpc, async ({ account }) => {
    await ready;
    if (account) await check(account, 0);
    else await Promise.all(settings.accounts.map((a) => check(a.name, 0)));
    return status();
  });

  server.handle(claudeReopenRpc, async ({ account }, { paseo }) => {
    await ready;
    const ids = [...agents]
      .filter(([id, r]) => r.account !== expectedFor(id, r) && (!account || r.account === account))
      .map(([id]) => id);
    let failed = 0;
    await Promise.all(
      ids.map((id) =>
        paseo.agents
          .ref(id)
          .reload()
          .catch(() => failed++),
      ),
    );
    return { reopened: ids.length - failed, failed };
  });

  server.registerUsageSource?.({
    id: "claude-accounts",
    label: "Claude account",
    providers: ["claude"],
    input: usageInput,
    cacheTtlMs: CHECK_EVERY_MS,
    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      await ready;
      const entry = (name: string): UsageAccount => ({
        key: `claude-account-${name}`,
        label: label(name),
        input: { account: name },
      });
      if (scope.kind === "global") return settings.accounts.map((a) => entry(a.name));
      const name = scope.env[ACCOUNT_ENV];
      if (!settings.providers.includes(scope.provider) || !name || !known(name)) return [];
      return [entry(name)];
    },
    async fetch(input: unknown) {
      await ready;
      const { account } = usageInput.parse(input);
      const entry = settings.accounts.find((a) => a.name === account);
      if (!entry) throw new Error(`Claude account ${account} is no longer listed`);
      if (!probeUrl(settings.gatewayUrl, account)) return { status: "error" as const, error: NO_GATEWAY };
      await check(account);
      return usageReport(entry, settings.activeAccount === account, store.history(account), now());
    },
  });

  async function stop(): Promise<void> {
    stopped = true;
    stopping.abort();
    stopTimer();
    unsubscribe();
    removeTurnHook();
    await store.idle();
  }

  return { accountForOpen, untrack, stop, idle: () => store.idle(), runRound, status };
}

export type ClaudeAccounts = ReturnType<typeof createClaudeAccounts>;
export { ACCOUNT_ENV };
