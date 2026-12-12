import type { UsageDetail, UsageReport, UsageWindow } from "@getpaseo/plugin/server/usage";
import {
  accountState,
  DAY,
  HOUR,
  stateFor,
  tokenExpiry,
  usedTone,
  WINDOW_SECONDS,
  type ModelChecks,
  type Reading,
  type WindowReading,
} from "../shared/claude-model";
import type { ClaudeAccount } from "../shared/claude-settings";
import { checkErrorText, LIMIT_REACHED, NOT_CHECKED, tokenText, windowLabel } from "../shared/claude-texts";

/** A further window's length from its key (`7d_oi`: seven days). */
function seconds(key: string): number {
  const [, size, unit] = /^([0-9]+)([hd])/.exec(key) ?? [];
  return (Number(size) * (unit === "h" ? HOUR : DAY)) / 1000;
}

function windowOf(
  id: string,
  label: string,
  shortLabel: string,
  reading: WindowReading | null,
  durationSeconds: number,
  runsOut: number | null,
  summary: boolean,
): UsageWindow | null {
  if (!reading) return null;
  const usedPct = Math.round(reading.used * 1000) / 10;
  const window: UsageWindow = {
    id,
    label,
    shortLabel,
    usedPct,
    remainingPct: Math.max(0, 100 - usedPct),
    resetsAt: new Date(reading.resetsAt).toISOString(),
    durationSeconds,
    runsOutAt: runsOut === null ? null : new Date(runsOut).toISOString(),
    tone: usedTone(usedPct),
  };
  if (summary) window.summary = true;
  return window;
}

/**
 * The card of one account in Paseo's usage list: its limits with the pace of the recent checks
 * (further windows the check named after the two), "Active" for the account new agents get, each
 * model at a limit of its own, and its token's end. Instead of numbers, what went wrong and what
 * to do.
 */
export function usageReport(
  account: ClaudeAccount,
  active: boolean,
  history: readonly Reading[],
  now: number,
  modelChecks: ModelChecks = {},
): UsageReport {
  const latest = history.at(-1);
  if (!latest) return { status: "error", error: NOT_CHECKED };
  const state = accountState(history, now);
  if (latest.kind === "error") {
    if (state.kind === "limited") {
      return { status: "error", error: LIMIT_REACHED, retryAt: new Date(state.until).toISOString() };
    }
    return { status: "error", error: checkErrorText(latest.error, latest.status) };
  }
  const ok = state.kind === "ok" ? state : null;
  const windows = [
    windowOf("five_hour", "5-hour", "5h", latest.fiveHour, WINDOW_SECONDS.fiveHour, ok?.fiveHourRunsOut ?? null, true),
    windowOf("weekly", "Weekly", "wk", latest.week, WINDOW_SECONDS.week, ok?.weekRunsOut ?? null, false),
    ...(latest.others ?? []).map((w) => {
      const name = windowLabel(w.key);
      return windowOf(`window_${w.key}`, name.label, name.short, w, seconds(w.key), null, false);
    }),
  ].filter((w): w is UsageWindow => w !== null);
  const details: UsageDetail[] = [];
  if (state.kind === "limited") {
    for (const w of windows) if ((w.usedPct ?? 0) >= 100) w.tone = "danger";
    details.push({ id: "limit", label: "Limit", value: LIMIT_REACHED, tone: "danger" });
  } else {
    for (const model of Object.keys(modelChecks[account.name] ?? {}).sort()) {
      const own = stateFor({ [account.name]: history }, account.name, now, { model, checks: modelChecks });
      if (own.kind === "limited") details.push({ id: `model_${model}`, label: model, value: LIMIT_REACHED, tone: "danger" });
    }
  }
  const expiry = tokenExpiry(account.tokenCreated, now);
  if (expiry) {
    details.push({ id: "token", label: "Token", value: tokenText(expiry.expiresAt, expiry.daysLeft, now), tone: expiry.tone });
  }
  return {
    status: "available",
    ...(active ? { planLabel: "Active" } : {}),
    observedAt: new Date(latest.at).toISOString(),
    windows,
    ...(details.length ? { details } : {}),
  };
}
