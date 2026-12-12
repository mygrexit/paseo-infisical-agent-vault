import type { ClaudeAccount } from "./claude-settings";

/**
 * What the plugin knows about Claude accounts, from the answers of its usage checks: shares of
 * the two limits, their resets, and why a check failed. Pure functions, used by the server and
 * the settings page alike. Times are milliseconds since the epoch.
 */

/** One limit window as an answer reported it: the share used (1 = all) and when it starts anew. */
export interface WindowReading {
  used: number;
  resetsAt: number;
}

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
  | { at: number; kind: "ok"; fiveHour: WindowReading | null; week: WindowReading | null; rejected: boolean }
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

function windowFrom(headers: Readonly<Record<string, string>>, key: "5h" | "7d"): WindowReading | null {
  const used = Number(headers[`${UNIFIED}${key}-utilization`]);
  const reset = Number(headers[`${UNIFIED}${key}-reset`]);
  if (!headers[`${UNIFIED}${key}-utilization`] || !Number.isFinite(used) || used < 0) return null;
  if (!headers[`${UNIFIED}${key}-reset`] || !Number.isFinite(reset) || reset <= 0) return null;
  return { used, resetsAt: reset * 1000 };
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
  const rejected = status === 429 || headers[`${UNIFIED}status`] === "rejected";
  if ((status >= 200 && status < 300) || (status === 429 && (fiveHour || week))) {
    return { at, kind: "ok", fiveHour, week, rejected };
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
 * full window ends at its reset (the latest, if both are full); a refusal without a full window at
 * the earliest reset that was still ahead then, or ten minutes after the check when the answer
 * named none.
 */
function limitEnd(reading: Reading): number | null {
  if (reading.kind === "error") return reading.error === "limited" ? (reading.retryAt ?? reading.at + CHECK_EVERY_MS) : null;
  const windows = windowsOf(reading);
  const full = windows.filter((w) => w.used >= 1).map((w) => w.resetsAt);
  if (full.length > 0) return Math.max(...full);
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
): Recommendation {
  const candidates = accounts.filter((a) => a.autoSelect && !exclude.includes(a.name) && tokenFit(a, now));
  const scored: { name: string; lastsUntil: number | null; week: number; fiveHour: number }[] = [];
  let firstFree: { name: string; at: number } | null = null;
  for (const account of candidates) {
    const state = accountState(histories[account.name] ?? [], now);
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
export function decideSwitch(input: {
  from: string;
  autoSwitch: boolean;
  accounts: readonly ClaudeAccount[];
  histories: Histories;
  lastSwitchAt: number | null;
  now: number;
}): SwitchDecision {
  const { from, accounts, histories, now } = input;
  if (!input.autoSwitch) return { kind: "off" };
  const state = accountState(histories[from] ?? [], now);
  if (state.kind !== "limited") return { kind: "not-limited" };
  if (input.lastSwitchAt !== null && now - input.lastSwitchAt < SWITCH_COOLDOWN_MS) {
    return { kind: "cooldown", until: input.lastSwitchAt + SWITCH_COOLDOWN_MS };
  }
  const pick = recommend(accounts, histories, now, [from]);
  if (pick.kind === "pick") return { kind: "switch", to: pick.name, limitedUntil: state.until };
  // The agent's own account counts too: it may be the one free first.
  const own = { name: from, at: state.until };
  const firstFree = pick.firstFree && pick.firstFree.at < own.at ? pick.firstFree : own;
  return { kind: "all-full", limitedUntil: state.until, firstFree };
}

/**
 * The account an agent gets when it opens: its override while the account it left is at its
 * limit, else `chosen` (its project's or the active one). With automatic switching on and that
 * account at its limit (the override's too), the account `recommend` picks instead, which becomes
 * its override.
 */
export function accountAtOpen(input: {
  chosen: string | null;
  override: Override | null;
  autoSwitch: boolean;
  accounts: readonly ClaudeAccount[];
  histories: Histories;
  now: number;
}): { account: string | null; newOverride: Override | null } {
  const { override, accounts, histories, now } = input;
  const live = override && override.until > now && accounts.some((a) => a.name === override.account);
  const current = live ? override.account : input.chosen;
  if (!current || !input.autoSwitch) return { account: current, newOverride: null };
  const state = accountState(histories[current] ?? [], now);
  if (state.kind !== "limited") return { account: current, newOverride: null };
  const pick = recommend(accounts, histories, now, [current]);
  if (pick.kind !== "pick") return { account: current, newOverride: null };
  return { account: pick.name, newOverride: { account: pick.name, from: current, until: state.until, at: now } };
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
export function resumeAccount(input: {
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
  return accountState(input.histories[account] ?? [], input.now).kind === "ok" ? account : null;
}

/** The window lengths, for Paseo's usage cards. */
export const WINDOW_SECONDS = { fiveHour: FIVE_HOUR_MS / 1000, week: WEEK_MS / 1000 } as const;
