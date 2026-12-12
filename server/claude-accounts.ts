import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { UsageAccount, UsageScope } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  accountAtOpen,
  accountState,
  CHECK_EVERY_MS,
  classify,
  decideSwitch,
  limitedUntil,
  limitEnded,
  limitModel,
  MINUTE,
  modelOfAgent,
  overrideHolds,
  recommend,
  resumeAccount,
  stateFor,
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
  /** Replaces the usage check's request, for tests; `model` is the general check's when not given. */
  probe?: (url: string, signal?: AbortSignal, model?: string) => Promise<CheckAnswer>;
  /** Runs `round` every `ms`; returns what cancels it. */
  every: (ms: number, round: () => void) => () => void;
  /** Runs `run` once after `ms`; returns what cancels it. */
  later: (ms: number, run: () => void) => () => void;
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

/** How long an agent's open waits at most for Paseo to say which model the agent uses. */
const MODEL_LOOKUP_MS = 2_000;

/** How long a warning or hint about one account and one state is not repeated. */
const NOTICE_QUIET_MS = 30 * MINUTE;

/** How long after a known reset a full account is checked again: the reset has surely happened by then. */
export const AFTER_RESET_MS = 30_000;

/** How long an agent's start waits at most for a fresh check of an account whose limit ended. */
const OPEN_CHECK_WAIT_MS = 5_000;

const usageInput = z.object({ account: z.string().regex(ACCOUNT_NAME) }).strict();

/**
 * Claude accounts: the account each agent gets (`ACCOUNT_ENV`), the usage checks of every account,
 * Paseo's usage cards, and moving agents off an account at its limit while automatic switching is
 * on. Registers its settings, the turn hook, the usage source and its RPCs; the plugin's open hook
 * asks `accountForOpen`.
 */
export function createClaudeAccounts(server: PluginServerContext, deps: ClaudeDeps) {
  const { now, log } = deps;
  const probe = deps.probe ?? ((url: string, signal?: AbortSignal, model?: string) => realProbe(url, signal, fetch, model));
  const store = new ClaudeStore(deps.dataDir, log);
  const handle = server.registerSettings(claudeSettingsDefinition);
  let settings: ClaudeSettings = DEFAULT_CLAUDE_SETTINGS;
  let stopped = false;
  const stopping = new AbortController();
  const inFlight = new Map<string, Promise<Reading | null>>();
  const agents = new Map<string, AgentRecord>();
  /**
   * The model each agent uses, as Paseo last said, for agents whose model has limits of its own to
   * check (`modelOfAgent`). Kept while the agent is closed, as it may wait for an account.
   */
  const agentModels = new Map<string, string>();
  /** Notices sent, by key, with when; so one state of one account is told once in a while. */
  const told = new Map<string, number>();
  let round: Promise<void> | null = null;
  /** The check planned just after each full account's reset: when, and what cancels it. */
  const resetChecks = new Map<string, { at: number; cancel: () => void }>();
  /** Paseo as the latest hook or call handed it in; timers have none of their own. */
  let paseoApi: PaseoApi | null = null;
  let resuming: Promise<void> = Promise.resolve();
  /** Turns started per agent, so a message that comes while a failed turn is handled is noticed. */
  const turns = new Map<string, number>();

  /** Keeps Paseo's handle for work that no hook starts, and goes on with agents that waited for it. */
  function seen(paseo: PaseoApi): void {
    const first = paseoApi === null;
    paseoApi = paseo;
    if (first) resumeWaiting();
  }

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
  // Switching on again may let waiting agents go on with an account that has room already.
  const unsubscribe = handle.subscribe(() => void ready.then(applySaved).then(resumeWaiting).catch(() => undefined));

  const known = (name: string) => settings.accounts.some((a) => a.name === name);
  const label = (name: string) => accountLabel(settings, name);

  /** The checks of `account`: the general ones, or those made with `model`. */
  function historyOf(account: string, model: string | null = null): readonly Reading[] {
    return model ? (store.modelChecks()[account]?.[model] ?? []) : store.history(account);
  }

  /** The models agents use now whose own limits are checked: open agents', and waiting agents'. */
  function modelsInUse(): string[] {
    const ids = new Set([...agents.keys(), ...Object.keys(store.waiting())]);
    return [...new Set([...ids].map((id) => agentModels.get(id)).filter((m): m is string => !!m))];
  }

  /**
   * The newest check of `account`, made now unless one is younger than `maxAgeMs`: the general
   * check, or one with `model` (an agent's, whose own limits only a request for it shows). Checks
   * of one account and model never run side by side. Null when the account or the gateway address
   * is not set.
   */
  function check(account: string, maxAgeMs = CHECK_EVERY_MS, model: string | null = null): Promise<Reading | null> {
    const url = probeUrl(settings.gatewayUrl, account);
    if (!url || !known(account) || stopped) return Promise.resolve(null);
    const latest = historyOf(account, model).at(-1);
    if (latest && now() - latest.at < maxAgeMs) return Promise.resolve(latest);
    const key = model ? `${account} ${model}` : account;
    const running = inFlight.get(key);
    if (running) return running;
    const work = (async () => {
      const answer = await probe(url, stopping.signal, model ?? undefined);
      if (stopped) return null;
      const reading = classify(answer, now());
      if (model) await store.addModelReading(account, model, reading);
      else await store.addReading(account, reading);
      planResetCheck(account, model);
      resumeWaiting();
      return reading;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  }

  /** How old a check may be before a round makes it again: not at all once the limit it found has ended. */
  const roundAge = (account: string, model: string | null, maxAgeMs: number) =>
    limitEnded(historyOf(account, model), now()) ? 0 : maxAgeMs;

  /** One round: every account, one after another, unless its last check is recent. */
  function runRound(maxAgeMs = CHECK_EVERY_MS - MINUTE): Promise<void> {
    if (!round) {
      round = (async () => {
        await ready;
        await store.pruneOverrides(now());
        // Every account, also one at its limit: it may have been reset early, and a refusal costs nothing.
        for (const account of settings.accounts) {
          for (const model of [null, ...modelsInUse()]) {
            if (stopped) break;
            // A limit that ended since the last check: its numbers are from before the reset.
            await check(account.name, roundAge(account.name, model, maxAgeMs), model).catch((error: Error) =>
              log(`could not check Claude account ${account.name}${model ? ` with ${model}` : ""}: ${error.message}`),
            );
          }
        }
      })().finally(() => (round = null));
    }
    return round;
  }

  const stopTimer = deps.every(CHECK_EVERY_MS, () => {
    if (settings.probe && settings.gatewayUrl) void runRound();
  });
  void ready.then(() => {
    for (const account of settings.accounts) {
      planResetCheck(account.name);
      for (const model of Object.keys(store.modelChecks()[account.name] ?? {})) planResetCheck(account.name, model);
    }
    if (settings.probe && settings.gatewayUrl) void runRound();
  });

  /**
   * Plans one check of `account` just after the reset that ends its limit, so it is known to have
   * room again then and not only at the next round. Checks run while the timed checks are on, or
   * while an agent waits for an account.
   */
  function planResetCheck(account: string, model: string | null = null): void {
    const until = limitedUntil(historyOf(account, model).at(-1), now());
    const key = model ? `${account} ${model}` : account;
    const planned = resetChecks.get(key);
    if (planned && planned.at === until) return;
    planned?.cancel();
    resetChecks.delete(key);
    if (until === null || stopped) return;
    const cancel = deps.later(until - now() + AFTER_RESET_MS, () => {
      resetChecks.delete(key);
      if (!settings.probe && Object.keys(store.waiting()).length === 0) return;
      if (model && !modelsInUse().includes(model)) return;
      void check(account, 0, model).catch((error: Error) => log(`could not check Claude account ${account} after its reset: ${error.message}`));
    });
    resetChecks.set(key, { at: until, cancel });
  }

  /**
   * The model to check an agent's account with, as Paseo's snapshot of the agent says (see
   * `modelOfAgent`); the one noted before when Paseo does not answer in time.
   */
  async function learnModel(paseo: PaseoApi, agentId: string): Promise<string | null> {
    let cancel = () => {};
    const snapshot = await Promise.race([
      // Started inside the promise, so a Paseo without `refresh` only leaves the model unknown.
      Promise.resolve()
        .then(() => paseo.agents.ref(agentId).refresh())
        .then((result) => result?.agent ?? null)
        .catch(() => null),
      new Promise<null>((resolve) => (cancel = deps.later(MODEL_LOOKUP_MS, () => resolve(null)))),
    ]);
    cancel();
    if (!snapshot) return agentModels.get(agentId) ?? null;
    const model = modelOfAgent(snapshot);
    if (model) agentModels.set(agentId, model);
    else agentModels.delete(agentId);
    return model;
  }

  /** Opens an agent again, so it starts with its account now, and tells it to go on; the error, if any. */
  async function goOn(paseo: PaseoApi, agentId: string): Promise<Error | null> {
    try {
      await paseo.agents.ref(agentId).reload();
      await paseo.agents.ref(agentId).send(CONTINUE_PROMPT);
      return null;
    } catch (error) {
      return error as Error;
    }
  }

  /**
   * Goes on with the agents that stopped at a limit with no account free: each one whose account
   * at its next open has room by a check is opened again and told to go on. Runs one at a time,
   * while automatic switching is on; needs Paseo's handle, so it waits for the first hook or call
   * after a start.
   */
  function resumeWaiting(): void {
    resuming = resuming.then(async () => {
      await ready;
      if (!paseoApi || stopped || !settings.autoSwitch) return;
      const paseo = paseoApi;
      for (const agentId of Object.keys(store.waiting())) {
        // Read again for each one: opening an earlier one takes a while, and this one may have
        // been written to or archived meanwhile.
        const waiting = store.waiting()[agentId];
        if (!waiting || stopped) continue;
        const at = now();
        const account = resumeAccount({
          waiting,
          chosen: chosenAccount(settings, waiting.projectId),
          override: store.override(agentId),
          autoSwitch: settings.autoSwitch,
          accounts: settings.accounts,
          histories: store.histories(),
          model: agentModels.get(agentId) ?? null,
          modelChecks: store.modelChecks(),
          now: at,
        });
        if (!account) continue;
        // Off the list first, so the turn the message starts is not taken for someone writing.
        await store.setWaiting(agentId, null);
        const failed = await goOn(paseo, agentId);
        if (failed) {
          log(`agent ${agentId} could go on with Claude account ${account} but could not be opened again and told to: ${failed.message}`);
          notify(`resume:${agentId}:${waiting.since}`, notifications.resumeFailed(label(account)), agentId);
          continue;
        }
        log(`agent ${agentId} goes on with Claude account ${account}`);
        notify(`resume:${agentId}:${waiting.since}`, notifications.resumed(label(account)), agentId);
      }
    }).catch((error: Error) => log(`could not go on with waiting agents: ${error.message}`));
  }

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
    const input = {
      accounts: settings.accounts,
      histories: store.histories(),
      model: agentModels.get(agentId) ?? null,
      modelChecks: store.modelChecks(),
      now: now(),
    };
    if (override && overrideHolds(override, input)) return override.account;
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
    seen(paseo);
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
    const chosen = chosenAccount(settings, facts?.projectId ?? null);
    const model = await learnModel(paseo, request.agentId);
    // Checked first, side by side and not for long: an account whose limit ended since its last
    // check, so a start right after the reset gets it rather than another account or a full one;
    // and, for an agent whose model has limits of its own, the accounts it may get, with that model.
    const override = store.override(request.agentId);
    const near = [...new Set([chosen, override?.account, override?.from])].filter((n): n is string => !!n);
    const fresh: Array<[string, number, string | null]> = near
      .filter((name) => limitEnded(store.history(name), now()))
      .map((name) => [name, 0, null]);
    const far = settings.autoSwitch ? settings.accounts.filter((a) => a.autoSelect).map((a) => a.name) : [];
    for (const m of new Set([model, override?.model].filter((x): x is string => !!x))) {
      for (const name of new Set([...near, ...far])) fresh.push([name, roundAge(name, m, CHECK_EVERY_MS - MINUTE), m]);
    }
    if (fresh.length > 0) {
      let cancel = () => {};
      await Promise.race([
        Promise.all(
          fresh.map(([name, maxAge, m]) =>
            check(name, maxAge, m).catch((error: Error) =>
              log(`could not check Claude account ${name}${m ? ` with ${m}` : ""} before agent ${request.agentId} opens: ${error.message}`),
            ),
          ),
        ),
        new Promise<void>((resolve) => (cancel = deps.later(OPEN_CHECK_WAIT_MS, resolve))),
      ]);
      cancel();
    }
    const at = now();
    const { account, newOverride, endOverride } = accountAtOpen({
      chosen,
      override: store.override(request.agentId),
      autoSwitch: settings.autoSwitch,
      accounts: settings.accounts,
      histories: store.histories(),
      model,
      modelChecks: store.modelChecks(),
      now: at,
    });
    if (endOverride && !newOverride) {
      void store.setOverride(request.agentId, null);
      log(`agent ${request.agentId} is back on its usual Claude account: the one it was moved off has room again`);
    }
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
   * to go on; at most once per cooldown. With every account full it waits for one with room.
   * Otherwise a notification says when an account is free. Reads nothing of the turn but whether
   * it failed.
   */
  async function onTurnFailed(agentId: string, background: boolean, paseo: PaseoApi): Promise<void> {
    const record = agents.get(agentId);
    if (!record || background || stopped) return;
    const from = record.account;
    const turn = turns.get(agentId) ?? 0;
    const model = await learnModel(paseo, agentId);
    // A check of its own after the failure, and one with its model, whose own limit the general
    // check does not show; agents that stop at once share them.
    await Promise.all([check(from, 0), model ? check(from, 0, model) : null]);
    // Someone wrote to it meanwhile: the new turn is theirs, and the agent is left alone.
    if ((turns.get(agentId) ?? 0) !== turn) return;
    const at = now();
    const override = store.override(agentId);
    const forModel = { model, modelChecks: store.modelChecks() };
    const decision = decideSwitch({
      from,
      autoSwitch: settings.autoSwitch,
      accounts: settings.accounts,
      histories: store.histories(),
      lastSwitchAt: override?.at ?? null,
      now: at,
      ...forModel,
    });
    switch (decision.kind) {
      case "not-limited":
        return;
      case "off":
      case "cooldown": {
        const view = model ? { model, checks: forModel.modelChecks } : null;
        const state = stateFor(store.histories(), from, at, view);
        if (state.kind !== "limited") return;
        const other = recommend(settings.accounts, store.histories(), at, [from], view);
        notify(
          `hint:${from}:${state.until}`,
          notifications.hint(label(from), state.until, other.kind === "pick" ? label(other.name) : null, at),
          agentId,
        );
        if (decision.kind === "cooldown") log(`agent ${agentId} stopped at the limit of ${from} again; not moved within the cooldown`);
        return;
      }
      case "all-full":
        await store.setWaiting(agentId, { projectId: record.projectId, projectName: record.projectName, from, since: at });
        notify(`full:${agentId}:${decision.limitedUntil}`, notifications.allFull(label(from), decision.firstFree && { name: label(decision.firstFree.name), at: decision.firstFree.at }, at), agentId);
        return;
      case "switch": {
        await store.setOverride(agentId, {
          account: decision.to,
          from,
          until: decision.limitedUntil,
          at,
          ...limitModel(store.histories(), from, at, model),
        });
        const failed = await goOn(paseo, agentId);
        if (failed) log(`agent ${agentId} moved to Claude account ${decision.to} but could not be opened again and told to go on: ${failed.message}`);
        const continued = failed === null;
        await store.addSwitch({ at, agentId, projectName: record.projectName, from, to: decision.to, reason: "limit", continued });
        log(`agent ${agentId} moved from Claude account ${from} to ${decision.to}`);
        notify(`switch:${agentId}:${decision.limitedUntil}`, notifications.switched(label(from), label(decision.to), decision.limitedUntil, at), agentId);
        return;
      }
    }
  }

  function untrack(agentId: string): void {
    agents.delete(agentId);
    turns.delete(agentId);
    void store.setOverride(agentId, null);
  }

  /** An agent archived: it no longer waits either. */
  function forget(agentId: string): void {
    untrack(agentId);
    agentModels.delete(agentId);
    void store.setWaiting(agentId, null);
  }

  function status(): ClaudeStatus {
    const names = settings.accounts.map((a) => a.name);
    const histories = Object.fromEntries(names.map((n) => [n, [...store.history(n)]]));
    const models = Object.fromEntries(
      names.map((n) => [n, Object.fromEntries(Object.entries(store.modelChecks()[n] ?? {}).map(([m, list]) => [m, [...list]]))]),
    );
    return {
      histories,
      models,
      agents: [...agents].map(([id, r]) => ({ id, account: r.account, expected: expectedFor(id, r), projectName: r.projectName })),
      switches: [...store.switches()].reverse().slice(0, 20),
      waiting: Object.entries(store.waiting()).map(([agentId, w]) => ({ agentId, projectName: w.projectName, from: w.from, since: w.since })),
      checking: round !== null || inFlight.size > 0,
      now: now(),
    };
  }

  // Someone wrote to a waiting agent (or another plugin did): it is no longer left to wait.
  const removeTurnStartHook = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    seen(paseo);
    turns.set(agent.id, (turns.get(agent.id) ?? 0) + 1);
    if (!store.waiting()[agent.id]) return;
    await store.setWaiting(agent.id, null);
    log(`agent ${agent.id} got a message; it no longer waits for a Claude account`);
  });

  const removeTurnHook = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    seen(paseo);
    if (outcome.kind !== "failed") return;
    await onTurnFailed(agent.id, agent.background, paseo).catch((error: Error) =>
      log(`could not handle the failed turn of agent ${agent.id}: ${error.message}`),
    );
  });

  server.handle(claudeStatusRpc, async (_input, { paseo }) => {
    seen(paseo);
    await ready;
    return status();
  });

  server.handle(claudeCheckRpc, async ({ account }, { paseo }) => {
    seen(paseo);
    await ready;
    const names = account ? [account] : settings.accounts.map((a) => a.name);
    const models = [null, ...modelsInUse()];
    await Promise.all(names.flatMap((name) => models.map((model) => check(name, 0, model))));
    await resuming;
    return status();
  });

  server.handle(claudeReopenRpc, async ({ account }, { paseo }) => {
    seen(paseo);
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
      return usageReport(entry, settings.activeAccount === account, store.history(account), now(), store.modelChecks());
    },
  });

  async function stop(): Promise<void> {
    stopped = true;
    stopping.abort();
    stopTimer();
    for (const planned of resetChecks.values()) planned.cancel();
    resetChecks.clear();
    unsubscribe();
    removeTurnHook();
    removeTurnStartHook();
    await resuming;
    await store.idle();
  }

  return { accountForOpen, seen, untrack, forget, stop, idle: () => store.idle(), runRound, status };
}

export type ClaudeAccounts = ReturnType<typeof createClaudeAccounts>;
export { ACCOUNT_ENV };
