import {
  accountState,
  recommend,
  stateFor,
  tokenExpiry,
  usedTone,
  type AccountState,
  type Histories,
  type WindowReading,
} from "../shared/claude-model";
import type { ClaudeStatus, SwitchEvent } from "../shared/claude-rpc";
import { accountLabel, gatewayUrlProblem, type ClaudeAccount, type ClaudeSettings } from "../shared/claude-settings";
import {
  checkErrorShort,
  checkErrorText,
  GOES_ON_BY_ITSELF,
  LIMIT_REACHED,
  NO_GATEWAY,
  NOT_CHECKED,
  tokenText,
  windowLabel,
} from "../shared/claude-texts";
import { clock } from "./clock";
import type { Tone } from "./colors";

/**
 * What the Claude accounts tab and the overview show, worked out from the settings and the
 * server's status without React, so the tests read it as the owner does. Texts come from
 * shared/claude-texts.ts where the usage cards and notifications say the same.
 */

export interface MeterView {
  label: string;
  percent: number;
  line: string;
  tone: "ok" | "warning" | "danger" | "default";
}

export interface AccountView {
  name: string;
  /** The display name, or the name when there is none. */
  title: string;
  /** The name under the display name; null when the title is the name. */
  sub: string | null;
  active: boolean;
  standing: Standing;
  pill: { tone: Tone; word: string };
  meters: MeterView[];
  /** A line for each model at a limit of its own on this account, while the account has room for others. */
  models: string[];
  /** What went wrong and what to do, or why there are no numbers. */
  notice: { text: string; tone: "warning" | "danger" } | null;
  token: { text: string; tone: "ok" | "warning" | "danger" };
  /** When it was last checked, and how long it lasts at the recent pace. */
  line: string;
  /** Agents that still run with this account although they would get another one now. */
  behind: number;
  /** Projects that use this account instead of the active one. */
  projects: number;
}

function meter(label: string, reading: WindowReading | null, runsOut: number | null, now: number): MeterView | null {
  if (!reading) return null;
  const percent = Math.round(reading.used * 100);
  const reset = `Resets at ${clock(reading.resetsAt, now)}`;
  const pace = runsOut === null ? "" : `. At this pace it runs out at ${clock(runsOut, now)}`;
  return { label, percent, line: `${reset}${pace}`, tone: usedTone(percent) };
}

/** An account with room: below 70 percent of both limits, and lasting until their resets at the recent pace. */
function hasRoom(state: AccountState): boolean {
  if (state.kind !== "ok") return false;
  const used = Math.max(state.reading.fiveHour?.used ?? 0, state.reading.week?.used ?? 0);
  return usedTone(used * 100) === "ok" && state.lastsUntil === null;
}

/** An account's state as the page tells it, in one word on its pill. */
export type Standing = "unchecked" | "problem" | "limited" | "low" | "room";

const PILLS: Record<Standing, { tone: Tone; word: string }> = {
  unchecked: { tone: "muted", word: "Not checked" },
  problem: { tone: "danger", word: "Problem" },
  limited: { tone: "danger", word: "At limit" },
  low: { tone: "warning", word: "Running low" },
  room: { tone: "success", word: "Has room" },
};

function standingOf(state: AccountState, gateway: boolean): Standing {
  if (!gateway) return "unchecked";
  switch (state.kind) {
    case "unknown":
      return "unchecked";
    case "error":
      return "problem";
    case "limited":
      return "limited";
    case "ok":
      return hasRoom(state) ? "room" : "low";
  }
}

function lineOf(state: AccountState, now: number, history: Histories[string] | undefined): string {
  const latest = history?.at(-1);
  const checked = latest ? `Checked at ${clock(latest.at, now)}` : "Not checked yet";
  if (state.kind !== "ok") return checked;
  if (state.lastsUntil === null) return `${checked}. Lasts until its limits reset.`;
  return `${checked}. At this pace it lasts until ${clock(state.lastsUntil, now)}.`;
}

/** One card per listed account, in the list's order. */
export function accountViews(settings: ClaudeSettings, status: ClaudeStatus | null, now: number): AccountView[] {
  const gateway = settings.gatewayUrl !== "" && gatewayUrlProblem(settings.gatewayUrl) === null;
  return settings.accounts.map((account) => {
    const history = status?.histories[account.name] ?? [];
    const state = accountState(history, now);
    const ok = state.kind === "ok" ? state : null;
    const latest = history.at(-1);
    const numbers = latest?.kind === "ok" ? latest : null;
    const meters = [
      meter("5-hour limit", numbers?.fiveHour ?? null, ok?.fiveHourRunsOut ?? null, now),
      meter("Weekly limit", numbers?.week ?? null, ok?.weekRunsOut ?? null, now),
      ...(numbers?.others ?? []).map((w) => meter(windowLabel(w.key).label, w, null, now)),
    ].filter((m): m is MeterView => m !== null);
    const checks = status?.models ?? {};
    const models = state.kind === "limited" ? [] : Object.keys(checks[account.name] ?? {}).sort().flatMap((model) => {
      const own = stateFor(status?.histories ?? {}, account.name, now, { model, checks });
      return own.kind === "limited"
        ? [`${model}: at its limit here, free again at ${clock(own.until, now)}. Agents with other models still have room.`]
        : [];
    });
    if (state.kind === "limited") for (const m of meters) if (m.percent >= 100) m.tone = "danger";
    const notice = !gateway
      ? { text: NO_GATEWAY, tone: "warning" as const }
      : state.kind === "limited"
        ? { text: `${LIMIT_REACHED}, free again at ${clock(state.until, now)}.`, tone: "danger" as const }
        : state.kind === "error"
          ? { text: checkErrorText(state.error, state.status), tone: "danger" as const }
          : state.kind === "unknown"
            ? { text: NOT_CHECKED, tone: "warning" as const }
            : null;
    const expiry = tokenExpiry(account.tokenCreated, now);
    const label = account.label.trim();
    const standing = standingOf(state, gateway);
    return {
      name: account.name,
      title: label || account.name,
      sub: label ? account.name : null,
      active: settings.activeAccount === account.name,
      standing,
      pill: PILLS[standing],
      meters,
      models,
      notice,
      token: expiry
        ? { text: `Token ${tokenText(expiry.expiresAt, expiry.daysLeft, now)}`, tone: expiry.tone }
        : { text: "Token date not set: add it to see when the token ends", tone: "ok" },
      line: lineOf(state, now, history),
      behind: (status?.agents ?? []).filter((a) => a.account === account.name && a.expected !== null && a.expected !== a.account).length,
      projects: Object.values(settings.projectAccounts).filter((name) => name === account.name).length,
    };
  });
}

export type RecommendationView =
  | { kind: "none" }
  | { kind: "use"; name: string; title: string; text: string }
  | { kind: "fine"; text: string }
  | { kind: "full"; text: string };

/**
 * The account new agents had best get now (the one that lasts longest), with one click to choose
 * it, but only while the active account has no room (running low, at its limit or failing);
 * nothing while fewer than two accounts can be chosen or nothing is checked yet.
 */
export function recommendationView(settings: ClaudeSettings, status: ClaudeStatus | null, now: number): RecommendationView {
  if (!status || settings.accounts.filter((a) => a.autoSelect).length < 2) return { kind: "none" };
  const pick = recommend(settings.accounts, status.histories, now);
  if (pick.kind === "none") {
    if (!pick.firstFree) return { kind: "none" };
    return {
      kind: "full",
      text: `Every account that can be chosen is at its limit. ${accountLabel(settings, pick.firstFree.name)} is free first, at ${clock(pick.firstFree.at, now)}.`,
    };
  }
  const active = settings.accounts.find((a) => a.name === settings.activeAccount);
  if (active && active.name !== pick.name) {
    // While the active account has room, a switch gains nothing now.
    if (hasRoom(accountState(status.histories[active.name] ?? [], now))) {
      return { kind: "fine", text: `The active account ${accountLabel(settings, active.name)} lasts until its limits reset.` };
    }
  }
  const lasts = pick.lastsUntil === null ? "lasts until its limits reset" : `lasts until ${clock(pick.lastsUntil, now)} at this pace`;
  const title = accountLabel(settings, pick.name);
  if (pick.name === settings.activeAccount) return { kind: "fine", text: `The active account ${title} has the most room: it ${lasts}.` };
  return { kind: "use", name: pick.name, title, text: `${title} has the most room now: it ${lasts}.` };
}

/** A line of the switch log: when, which agent, from and to. No text of the agent. */
export function switchLine(settings: ClaudeSettings, event: SwitchEvent, now: number): string {
  const agent = event.projectName ? `An agent in ${event.projectName}` : `Agent ${event.agentId.slice(0, 8)}`;
  const from = accountLabel(settings, event.from);
  const to = accountLabel(settings, event.to);
  if (event.reason === "open") return `${clock(event.at, now)}: ${agent} opened with ${to}, as ${from} was at its limit.`;
  const went = event.continued === false ? " It could not be told to go on: open it and send a message." : " It went on.";
  return `${clock(event.at, now)}: ${agent} moved from ${from} to ${to} at the limit.${went}`;
}

export type WaitingAgent = ClaudeStatus["waiting"][number];

/** A line about an agent that waits for an account with room. No text of the agent. */
export function waitingLine(settings: ClaudeSettings, waiting: WaitingAgent, now: number): string {
  const agent = waiting.projectName ? `An agent in ${waiting.projectName}` : `Agent ${waiting.agentId.slice(0, 8)}`;
  return `${agent} has waited since ${clock(waiting.since, now)}, when ${accountLabel(settings, waiting.from)} was at its limit and every other account too. It ${GOES_ON_BY_ITSELF}`;
}

export interface OverviewTileView {
  id: "vault" | "claude" | "switching";
  title: string;
  line: string;
  tone: Tone;
  pill: string;
}

/** The overview's tiles for the Claude accounts: their state, and automatic switching. */
export function claudeTiles(settings: ClaudeSettings, status: ClaudeStatus | null, now: number): OverviewTileView[] {
  const views = accountViews(settings, status, now);
  const active = views.find((v) => v.active);
  let claude: OverviewTileView;
  if (views.length === 0) {
    claude = { id: "claude", title: "Claude accounts", line: "Add the accounts your gateway knows, then choose one for new agents.", tone: "muted", pill: "Not set up" };
  } else {
    const problems = views.filter((v) => v.standing === "problem");
    const room = views.filter((v) => v.standing === "room" || v.standing === "low").length;
    const head = active ? `New agents get ${active.title}` : "New agents get no account from the plugin";
    const line = `${head}. ${room} of ${views.length} ${views.length === 1 ? "account has" : "accounts have"} room.`;
    if (problems.length > 0) {
      const first = status?.histories[problems[0]!.name]?.at(-1);
      const what = first?.kind === "error" ? `: ${checkErrorShort(first.error)}` : "";
      claude = { id: "claude", title: "Claude accounts", line: `${problems[0]!.title}${what}. ${line}`, tone: "danger", pill: "Problem" };
    } else if (active && active.standing === "limited") {
      claude = { id: "claude", title: "Claude accounts", line, tone: "warning", pill: "At limit" };
    } else if (views.every((v) => v.standing === "unchecked")) {
      claude = { id: "claude", title: "Claude accounts", line, tone: "muted", pill: "Not checked" };
    } else {
      claude = { id: "claude", title: "Claude accounts", line, tone: "success", pill: "Working" };
    }
  }
  const last = status?.switches.at(-1);
  const waiting = status?.waiting.length ?? 0;
  const switching: OverviewTileView = waiting > 0
    ? {
        id: "switching",
        title: "Automatic switching",
        line: waiting === 1
          ? `1 agent waits for an account with room. It ${GOES_ON_BY_ITSELF}`
          : `${waiting} agents wait for an account with room. Each ${GOES_ON_BY_ITSELF}`,
        tone: "pending",
        pill: "Waiting",
      }
    : settings.autoSwitch
    ? {
        id: "switching",
        title: "Automatic switching",
        line: last ? `Last: ${switchLine(settings, last, now)}` : "Moves an agent to another account when its account is at the limit.",
        tone: "active",
        pill: "On",
      }
    : {
        id: "switching",
        title: "Automatic switching",
        line: "Off: at the limit you get a notice and choose another account yourself.",
        tone: "muted",
        pill: "Off",
      };
  return views.length === 0 ? [claude] : [claude, switching];
}

/** Account names for a list to choose from: the display name with the name after it. */
export function accountOptions(accounts: readonly ClaudeAccount[]): { label: string; value: string }[] {
  return accounts.map((a) => ({ label: a.label.trim() ? `${a.label.trim()} (${a.name})` : a.name, value: a.name }));
}
