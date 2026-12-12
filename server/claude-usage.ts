import type { UsageDetail, UsageReport, UsageWindow } from "@getpaseo/plugin/server/usage";
import { accountState, tokenExpiry, usedTone, WINDOW_SECONDS, type Reading, type WindowReading } from "../shared/claude-model";
import type { ClaudeAccount } from "../shared/claude-settings";
import { checkErrorText, LIMIT_REACHED, NOT_CHECKED, tokenText } from "../shared/claude-texts";

function windowOf(
  id: "five_hour" | "weekly",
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
 * The card of one account in Paseo's usage list: its two limits with the pace of the recent
 * checks, "Active" for the account new agents get, and its token's end. Instead of numbers, what
 * went wrong and what to do.
 */
export function usageReport(
  account: ClaudeAccount,
  active: boolean,
  history: readonly Reading[],
  now: number,
): UsageReport {
  const latest = history.at(-1);
  if (!latest) return { status: "error", error: NOT_CHECKED };
  const state = accountState(history, now);
  if (latest.kind === "error") {
    if (state.kind === "limited") {
      return { status: "error", error: LIMIT_REACHED(state.until, now), retryAt: new Date(state.until).toISOString() };
    }
    return { status: "error", error: checkErrorText(latest.error, latest.status) };
  }
  const ok = state.kind === "ok" ? state : null;
  const windows = [
    windowOf("five_hour", "5-hour", "5h", latest.fiveHour, WINDOW_SECONDS.fiveHour, ok?.fiveHourRunsOut ?? null, true),
    windowOf("weekly", "Weekly", "wk", latest.week, WINDOW_SECONDS.week, ok?.weekRunsOut ?? null, false),
  ].filter((w): w is UsageWindow => w !== null);
  const details: UsageDetail[] = [];
  if (state.kind === "limited") {
    for (const w of windows) if ((w.usedPct ?? 0) >= 100) w.tone = "danger";
    details.push({ id: "limit", label: "Limit", value: LIMIT_REACHED(state.until, now), tone: "danger" });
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
