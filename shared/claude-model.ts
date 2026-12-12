import type { ClaudeAccount } from "./claude-settings";

/**
 * What the plugin knows about Claude accounts, from the answers of its usage checks: shares of
 * the two limits, their resets, and why a check failed. Pure functions, used by the server and
 * the settings page alike. Times are milliseconds since the epoch.
 */

/**
 * One limit window as an answer reported it: the share used (1 = all), when it starts anew, and
 * whether it refused that request (only set when it did).
 */
export interface WindowReading {
  used: number;
  resetsAt: number;
  rejected?: true;
}

/**
 * A window besides the 5-hour and the weekly one, such as one model's own weekly window (`7d_oi`):
 * its key as the headers name it. Which models it counts for, the answer does not say; only a
 * refusal tells that it counts for the model of that request.
 */
export interface OtherWindow extends WindowReading {
  key: string;
}

/** The model of the general check: the smallest, answering with one token. */
export const PROBE_MODEL = "claude-haiku-5-5";

/** Why a usage check gave no numbers. */
export const CHECK_ERRORS = [
  "unreachable",
  "timeout",
  "unknown-account",
  "route-broken",
  "session-invalid",
  "service-missing",
  "token-rejected",
  "limited",
  "anthropic",
  "gateway",
] as const;
export type CheckError = (typeof CHECK_ERRORS)[number];

/** One usage check: numbers, or why there are none. Never a text of the answer. */
export type Reading =
  | {
      at: number;
      kind: "ok";
      fiveHour: WindowReading | null;
      week: WindowReading | null;
      rejected: boolean;
      /** Any further windows the answer named; left out when there were none. */
      others?: OtherWindow[];
    }
  | { at: number; kind: "error"; error: CheckError; status: number | null; retryAt: number | null };

/** An answer as the check saw it: the status and the headers, names in lower case; or no answer. */
export type CheckAnswer =
  | { status: number; headers: Readonly<Record<string, string>> }
  | { failure: "unreachable" | "timeout" };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** How often each account is checked, and how long a check counts as fresh. */
export const CHECK_EVERY_MS = 10 * MINUTE;
/** A check older than this says nothing about the account any more. */
export const STALE_MS = 30 * MINUTE;
/** After an automatic switch, an agent is not switched again for this long. */
export const SWITCH_COOLDOWN_MS = 30 * MINUTE;
/** A token closer than this to its end is not chosen for new agents. */
export const TOKEN_MARGIN_DAYS = 7;
/** A token this close to its end gets a warning. */
export const TOKEN_WARNING_DAYS = 30;
/** Readings kept per account. */
export const HISTORY_LENGTH = 48;

const FIVE_HOUR_MS = 5 * HOUR;
const WEEK_MS = 7 * DAY;
const UNIFIED = "anthropic-ratelimit-unified-";

/** A window's key in the headers: a length in hours or days, and what it counts for, such as `7d_oi`. */
export const WINDOW_KEY = /^[0-9]{1,3}[hd](?:_[a-z0-9]{1,16})?$/;
/** At most this many further windows are kept of one answer. */
const OTHER_WINDOWS = 8;

function windowFrom(headers: Readonly<Record<string, string>>, key: string): WindowReading | null {
  const used = Number(headers[`${UNIFIED}${key}-utilization`]);
  const reset = Number(headers[`${UNIFIED}${key}-reset`]);
  if (!headers[`${UNIFIED}${key}-utilization`] || !Number.isFinite(used) || used < 0) return null;
  if (!headers[`${UNIFIED}${key}-reset`] || !Number.isFinite(reset) || reset <= 0) return null;
  return { used, resetsAt: reset * 1000, ...(headers[`${UNIFIED}${key}-status`] === "rejected" ? { rejected: true } : {}) };
}

/** The windows of an answer besides the 5-hour and the weekly one, by key. */
function otherWindows(headers: Readonly<Record<string, string>>): OtherWindow[] {
  const keys = Object.keys(headers)
    .map((name) => name.startsWith(UNIFIED) && name.endsWith("-utilization") ? name.slice(UNIFIED.length, -"-utilization".length) : "")
    .filter((key) => WINDOW_KEY.test(key) && key !== "5h" && key !== "7d")
    .sort()
    .slice(0, OTHER_WINDOWS);
  return keys.flatMap((key) => {
    const window = windowFrom(headers, key);
    return window ? [{ key, ...window }] : [];
  });
}

/**
 * Who answered: Claude's API (its `request-id` and `anthropic-*` headers), the Agent Vault proxy
 * (its `x-agent-vault-*` headers, on every answer it gives or passes on), or else the gateway.
 */
function answeredBy(headers: Readonly<Record<string, string>>): "anthropic" | "proxy" | "gateway" {
  const names = Object.keys(headers);
  if (names.some((name) => name === "request-id" || name.startsWith("anthropic-"))) return "anthropic";
  if (names.some((name) => name.startsWith("x-agent-vault-"))) return "proxy";
  return "gateway";
}

/**
 * What one usage check found. Only the status and headers count; the text of the answer is
 * never read. An error the proxy names (`x-agent-vault-error`) wins; an answer with neither
 * Anthropic's nor the proxy's headers comes from the gateway: 404 means it does not know the
 * account, 502 that the way behind it is broken (no session, or the proxy is gone).
 */
export function classify(answer: CheckAnswer, at: number): Reading {
  const error = (e: CheckError, status: number | null = null, retryAt: number | null = null): Reading => ({
    at,
    kind: "error",
    error: e,
    status,
    retryAt,
  });
  if ("failure" in answer) return error(answer.failure);
  const { status, headers } = answer;
  const vaultError = headers["x-agent-vault-error"];
  if (vaultError === "session_invalid") return error("session-invalid", status);
  if (vaultError === "host_not_allowed") return error("service-missing", status);
  if (vaultError) return error("gateway", status);
  const fiveHour = windowFrom(headers, "5h");
  const week = windowFrom(headers, "7d");
  const others = otherWindows(headers);
  const rejected = status === 429 || headers[`${UNIFIED}status`] === "rejected";
  if ((status >= 200 && status < 300) || (status === 429 && (fiveHour || week || others.length > 0))) {
    return { at, kind: "ok", fiveHour, week, rejected, ...(others.length > 0 ? { others } : {}) };
  }
  if (status === 429) {
    const after = Number(headers["retry-after"]);
    return error("limited", status, Number.isFinite(after) && after > 0 ? at + after * 1000 : null);
  }
  const by = answeredBy(headers);
  if (by === "proxy") return error("gateway", status);
  if (by === "gateway") {
    // The gateway's own answers: only these two are known; anything else is not guessed at.
    if (status === 404) return error("unknown-account", status);
    if (status === 502) return error("route-broken", status);
    return error("gateway", status);
  }
  if (status === 401) return error("token-rejected", status);
  return error("anthropic", status);
}

function windowsOf(reading: Reading & { kind: "ok" }): WindowReading[] {
  return [reading.fiveHour, reading.week].filter((w): w is WindowReading => w !== null);
}

/**
 * When the limit a check found ends, judged at the time of the check; null when it found none. A
 * full 5-hour or weekly window ends at its reset (the latest, if both are full). A refusal ends
 * with the windows that refused (any window, such as a model's own); without such a window, at
 * the earliest reset that was still ahead then, or ten minutes after the check when the answer
 * named none. A further window that is full without refusing counts for other models: it limits
 * nothing here.
 */
function limitEnd(reading: Reading): number | null {
  if (reading.kind === "error") return reading.error === "limited" ? (reading.retryAt ?? reading.at + CHECK_EVERY_MS) : null;
  const windows = windowsOf(reading);
  const full = windows.filter((w) => w.used >= 1).map((w) => w.resetsAt);
  const refused = reading.rejected
    ? [...windows, ...(reading.others ?? [])].filter((w) => w.rejected).map((w) => w.resetsAt)
    : [];
  if (full.length + refused.length > 0) return Math.max(...full, ...refused);
  if (!reading.rejected) return null;
  const ahead = windows.map((w) => w.resetsAt).filter((t) => t > reading.at);
  return ahead.length > 0 ? Math.min(...ahead) : reading.at + CHECK_EVERY_MS;
}

/** Until when an account is at its limit, by its newest check, or null when it is not. */
export function limitedUntil(latest: Reading | undefined, now: number): number | null {
  const until = latest ? limitEnd(latest) : null;
  return until !== null && until > now ? until : null;
}

/**
 * Whether the newest check found a limit that has ended since. Its numbers are from before the
 * reset, so they tell nothing now: the account counts as unchecked until it is checked again. A
 * check made after the reset it names is no such check: checking again would only repeat it.
 */
export function limitEnded(history: readonly Reading[], now: number): boolean {
  const latest = history.at(-1);
  const until = latest ? limitEnd(latest) : null;
  return until !== null && latest!.at < until && until <= now;
}

/**
 * When the window runs out at the pace of the recent checks, if that is before its reset: the
 * rise of its share between the first and the last check in the same window over the last hour
 * (five hours) or six hours (week), at least ten minutes apart. Null when it lasts until the reset,
 * or the checks say nothing about the pace.
 */
export function runsOutAt(history: readonly Reading[], which: "fiveHour" | "week"): number | null {
  const ok = history.filter((r): r is Reading & { kind: "ok" } => r.kind === "ok" && r[which] !== null);
  const last = ok.at(-1);
  if (!last) return null;
  const lastWindow = last[which]!;
  const lookback = which === "fiveHour" ? HOUR : 6 * HOUR;
  const same = ok.filter(
    (r) => r.at >= last.at - lookback && Math.abs(r[which]!.resetsAt - lastWindow.resetsAt) <= 5 * MINUTE,
  );
  const first = same[0]!;
  if (last.at - first.at < CHECK_EVERY_MS || lastWindow.used >= 1) return null;
  const slope = (lastWindow.used - first[which]!.used) / (last.at - first.at);
  if (!(slope > 0)) return null;
  const at = last.at + (1 - lastWindow.used) / slope;
  return at < lastWindow.resetsAt ? Math.round(at) : null;
}

/** An account as the checks show it now. */
export type AccountState =
  | { kind: "unknown" }
  | { kind: "error"; error: CheckError; status: number | null; at: number }
  | { kind: "limited"; until: number; reading: Reading }
  | {
      kind: "ok";
      reading: Reading & { kind: "ok" };
      fiveHourRunsOut: number | null;
      weekRunsOut: number | null;
      /** The earliest time a window runs out before its reset; null: it lasts until the resets. */
      lastsUntil: number | null;
    };

export function accountState(history: readonly Reading[], now: number): AccountState {
  const latest = history.at(-1);
  // A limit outlasts the check that found it.
  const until = limitedUntil(latest, now);
  if (until !== null && latest) return { kind: "limited", until, reading: latest };
  if (!latest || now - latest.at > STALE_MS || limitEnded(history, now)) return { kind: "unknown" };
  if (latest.kind === "error") return { kind: "error", error: latest.error, status: latest.status, at: latest.at };
  const fiveHourRunsOut = runsOutAt(history, "fiveHour");
  const weekRunsOut = runsOutAt(history, "week");
  const ends = [fiveHourRunsOut, weekRunsOut].filter((t): t is number => t !== null);
  return { kind: "ok", reading: latest, fiveHourRunsOut, weekRunsOut, lastsUntil: ends.length ? Math.min(...ends) : null };
}

/**
 * The tone of a share of a limit, in percent: Paseo's scale (`toneFromUsedPct` in
 * `@getpaseo/plugin/server/usage`), so the page's meters and Paseo's usage cards agree.
 */
export function usedTone(usedPct: number): "ok" | "warning" | "danger" {
  if (usedPct > 90) return "danger";
  if (usedPct >= 70) return "warning";
  return "ok";
}

/** A token's end: one year after `claude setup-token` made it. Null when the date is not known. */
export function tokenExpiry(
  tokenCreated: string,
  now: number,
): { expiresAt: number; daysLeft: number; tone: "ok" | "warning" | "danger" } | null {
  if (!tokenCreated) return null;
  const created = new Date(`${tokenCreated}T00:00:00Z`);
  if (Number.isNaN(created.getTime())) return null;
  const expires = new Date(created);
  expires.setUTCFullYear(created.getUTCFullYear() + 1);
  const expiresAt = expires.getTime();
  const daysLeft = Math.floor((expiresAt - now) / DAY);
  const tone = expiresAt <= now ? "danger" : daysLeft < TOKEN_WARNING_DAYS ? "warning" : "ok";
  return { expiresAt, daysLeft, tone };
}

/** Whether an account's token lets it be chosen for new agents: not ended, and not about to. */
function tokenFit(account: ClaudeAccount, now: number): boolean {
  const expiry = tokenExpiry(account.tokenCreated, now);
  return !expiry || (expiry.expiresAt > now && expiry.daysLeft >= TOKEN_MARGIN_DAYS);
}

export type Histories = Readonly<Record<string, readonly Reading[]>>;

/** The checks made with the model of an agent, per account and model. */
export type ModelChecks = Readonly<Record<string, Readonly<Record<string, readonly Reading[]>>>>;

/** A model to judge accounts for, with the checks made with it. */
export interface ModelView {
  model: string;
  checks: ModelChecks;
}

/** A Claude model id an account can be checked with; `[1m]` and the like after it are dropped. */
export const MODEL_ID = /^claude-[a-z0-9-]{1,64}$/;

/**
 * The model to check an agent's account with, from Paseo's snapshot of the agent: the model it
 * runs with, else the one it was set to. Null when that is no model id (an alias such as `opus`,
 * or none), or the general check's own model, which the general check covers.
 */
export function modelOfAgent(agent: { model?: string | null; runtimeInfo?: { model?: string | null } | null }): string | null {
  for (const raw of [agent.runtimeInfo?.model, agent.model]) {
    const model = raw?.replace(/\[[^\]]*\]$/, "");
    if (model && MODEL_ID.test(model)) return model === PROBE_MODEL ? null : model;
  }
  return null;
}

/**
 * An account as the checks show it for an agent's model: the general check, unless a check made
 * with that model finds the account at its limit. Without a model, the general check alone.
 */
export function stateFor(histories: Histories, name: string, now: number, view?: ModelView | null): AccountState {
  const general = accountState(histories[name] ?? [], now);
  if (!view || general.kind !== "ok") return general;
  const own = accountState(view.checks[name]?.[view.model] ?? [], now);
  return own.kind === "limited" ? own : general;
}

function viewOf(model: string | null | undefined, checks: ModelChecks | undefined): ModelView | null {
  return model && checks ? { model, checks } : null;
}

/**
 * The model to note on a move off `from`: the agent's, when `from` is at that model's own limit
 * only (the general check finds room), so the move ends once a check with that model finds room.
 */
export function limitModel(histories: Histories, from: string, now: number, model: string | null | undefined): { model?: string } {
  return model && accountState(histories[from] ?? [], now).kind !== "limited" ? { model } : {};
}

export type Recommendation =
  | { kind: "pick"; name: string; lastsUntil: number | null }
  | { kind: "none"; firstFree: { name: string; at: number } | null };

/**
 * The account that lasts longest for new agents. Only accounts that may be chosen automatically,
 * whose newest check is fresh and found no error or limit, and whose token is not about to end.
 * Longest means: no window runs out before its reset, else the latest time one runs out; ties go
 * to the lower weekly share, then the lower five-hour share, then the name. With none left: the
 * account at its limit that is free first.
 */
export function recommend(
  accounts: readonly ClaudeAccount[],
  histories: Histories,
  now: number,
  exclude: readonly string[] = [],
  view: ModelView | null = null,
): Recommendation {
  const candidates = accounts.filter((a) => a.autoSelect && !exclude.includes(a.name) && tokenFit(a, now));
  const scored: { name: string; lastsUntil: number | null; week: number; fiveHour: number }[] = [];
  let firstFree: { name: string; at: number } | null = null;
  for (const account of candidates) {
    const state = stateFor(histories, account.name, now, view);
    if (state.kind === "limited" && (!firstFree || state.until < firstFree.at)) {
      firstFree = { name: account.name, at: state.until };
    }
    if (state.kind !== "ok") continue;
    scored.push({
      name: account.name,
      lastsUntil: state.lastsUntil,
      week: state.reading.week?.used ?? 0,
      fiveHour: state.reading.fiveHour?.used ?? 0,
    });
  }
  const rank = (t: number | null) => (t === null ? Number.POSITIVE_INFINITY : t);
  scored.sort(
    (a, b) =>
      rank(b.lastsUntil) - rank(a.lastsUntil) || a.week - b.week || a.fiveHour - b.fiveHour || a.name.localeCompare(b.name),
  );
  const best = scored[0];
  return best ? { kind: "pick", name: best.name, lastsUntil: best.lastsUntil } : { kind: "none", firstFree };
}

/** The account an agent was moved to automatically, until the one it left is free again. */
export interface Override {
  account: string;
  from: string;
  /** When `from` is free again; after that the agent gets its usual account at its next open. */
  until: number;
  /** When the switch was made. */
  at: number;
  /** The model whose limit `from` was at, when it was that model's own. */
  model?: string;
}

/** Which model an agent is judged for, and the checks made with it; both optional. */
interface ForModel {
  model?: string | null;
  modelChecks?: ModelChecks;
}

export type SwitchDecision =
  | { kind: "off" }
  | { kind: "not-limited" }
  | { kind: "cooldown"; until: number }
  | { kind: "switch"; to: string; limitedUntil: number }
  | { kind: "all-full"; limitedUntil: number; firstFree: { name: string; at: number } | null };

/**
 * Whether an agent on `from` that stopped is moved to another account: only with automatic
 * switching on, only when `from` is at its limit, at most once per cooldown, and only to an account
 * `recommend` picks. Otherwise it says why not, and when an account is free again.
 */
export function decideSwitch(input: ForModel & {
  from: string;
  autoSwitch: boolean;
  accounts: readonly ClaudeAccount[];
  histories: Histories;
  lastSwitchAt: number | null;
  now: number;
}): SwitchDecision {
  const { from, accounts, histories, now } = input;
  if (!input.autoSwitch) return { kind: "off" };
  const view = viewOf(input.model, input.modelChecks);
  const state = stateFor(histories, from, now, view);
  if (state.kind !== "limited") return { kind: "not-limited" };
  if (input.lastSwitchAt !== null && now - input.lastSwitchAt < SWITCH_COOLDOWN_MS) {
    return { kind: "cooldown", until: input.lastSwitchAt + SWITCH_COOLDOWN_MS };
  }
  const pick = recommend(accounts, histories, now, [from], view);
  if (pick.kind === "pick") return { kind: "switch", to: pick.name, limitedUntil: state.until };
  // The agent's own account counts too: it may be the one free first.
  const own = { name: from, at: state.until };
  const firstFree = pick.firstFree && pick.firstFree.at < own.at ? pick.firstFree : own;
  return { kind: "all-full", limitedUntil: state.until, firstFree };
}

/**
 * Whether an agent still keeps the account it was moved to: until the reset the move named, while
 * the account it was moved to is listed, and while the account it left is not found with room by
 * a check (for the model of the move, when that was the limit, else for the agent's).
 */
export function overrideHolds(
  override: Override,
  input: ForModel & { accounts: readonly ClaudeAccount[]; histories: Histories; now: number },
): boolean {
  const { accounts, histories, now } = input;
  if (override.until <= now || !accounts.some((a) => a.name === override.account)) return false;
  const view = viewOf(override.model ?? input.model, input.modelChecks);
  return stateFor(histories, override.from, now, view).kind !== "ok";
}

/**
 * The account an agent gets when it opens: its override while that holds (`overrideHolds`), else
 * `chosen` (its project's or the active one); `endOverride` when an override ended early. With
 * automatic switching on and that account at its limit for the agent's model (the override's
 * too), the account `recommend` picks instead, which becomes its override.
 */
export function accountAtOpen(input: ForModel & {
  chosen: string | null;
  override: Override | null;
  autoSwitch: boolean;
  accounts: readonly ClaudeAccount[];
  histories: Histories;
  now: number;
}): { account: string | null; newOverride: Override | null; endOverride?: true } {
  const { override, accounts, histories, now } = input;
  const holds = override !== null && overrideHolds(override, input);
  // Ended before the reset it named: the account it left has room again.
  const ended = override !== null && !holds && override.until > now ? { endOverride: true as const } : {};
  const current = holds ? override.account : input.chosen;
  if (!current || !input.autoSwitch) return { account: current, newOverride: null, ...ended };
  const view = viewOf(input.model, input.modelChecks);
  const state = stateFor(histories, current, now, view);
  if (state.kind !== "limited") return { account: current, newOverride: null, ...ended };
  const pick = recommend(accounts, histories, now, [current], view);
  if (pick.kind !== "pick") return { account: current, newOverride: null, ...ended };
  const newOverride = { account: pick.name, from: current, until: state.until, at: now, ...limitModel(histories, current, now, view?.model) };
  return { account: pick.name, newOverride };
}

/** An agent that stopped at its account's limit with no other account free, waiting to go on. */
export interface Waiting {
  projectId: string | null;
  projectName: string | null;
  /** The account it stopped on. */
  from: string;
  since: number;
}

/**
 * The account a waiting agent goes on with now, or null while it has to wait: the account it
 * would get as it opens, once that one has room by a check made after the limit (not merely by a
 * reset that passed).
 */
export function resumeAccount(input: ForModel & {
  waiting: Waiting;
  chosen: string | null;
  override: Override | null;
  autoSwitch: boolean;
  accounts: readonly ClaudeAccount[];
  histories: Histories;
  now: number;
}): string | null {
  const { account } = accountAtOpen(input);
  if (!account) return null;
  return stateFor(input.histories, account, input.now, viewOf(input.model, input.modelChecks)).kind === "ok" ? account : null;
}

/** The window lengths, for Paseo's usage cards. */
export const WINDOW_SECONDS = { fiveHour: FIVE_HOUR_MS / 1000, week: WEEK_MS / 1000 } as const;
