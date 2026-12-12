import { CHECK_EVERY_MS, MINUTE, type CheckError } from "./claude-model";

/** How often the plugin checks each account, in words: "10 minutes". */
export const CHECK_EVERY = `${CHECK_EVERY_MS / MINUTE} minutes`;

/**
 * The texts the owner reads about Claude accounts, on the settings page, in Paseo's usage cards
 * and in notifications: everyday words and the next step. One place for all of them, so the page,
 * the cards and the notifications say the same. Status codes only where `detail` asks for them.
 * The words to use and to avoid are in docs/claude-accounts.md ("Words").
 */

/** A clock time in the reader's zone, such as "17:40", with the weekday when it is not today. */
export function clock(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? time : `${date.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}

/** A day such as "2 Nov 2027". */
export function day(at: number): string {
  return new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Why an account shows no numbers, and what to do about it. */
export function checkErrorText(error: CheckError, status: number | null): string {
  switch (error) {
    case "unreachable":
    case "timeout":
      return "Can't reach the Claude gateway. Check the gateway address under Advanced, and whether the gateway runs.";
    case "unknown-account":
      return "The gateway doesn't know this account. The name has to match the gateway's list of accounts.";
    case "route-broken":
      return "The way to this account is interrupted: its Agent Vault session is no longer valid, or the Agent Vault proxy behind the gateway is off.";
    case "session-invalid":
      return "This account's Agent Vault session is no longer valid. Create a new session for the gateway.";
    case "service-missing":
      return "The Claude service is missing from this account's access bundle in Infisical.";
    case "token-rejected":
      return "Claude no longer accepts this account's token. Run claude setup-token and store the new token in Agent Vault.";
    case "limited":
      return "This account is at its limit.";
    case "anthropic":
      return `Claude answered with an error${status ? ` (${status})` : ""}. The plugin checks again in ${CHECK_EVERY}.`;
    case "gateway":
      return `The gateway answered with an error${status ? ` (${status})` : ""}. The plugin checks again in ${CHECK_EVERY}.`;
  }
}

/** A short state for a notification's title or a pill's line. */
export function checkErrorShort(error: CheckError): string {
  switch (error) {
    case "unreachable":
    case "timeout":
      return "gateway not reachable";
    case "unknown-account":
      return "unknown to the gateway";
    case "route-broken":
      return "way to the account interrupted";
    case "session-invalid":
      return "session no longer valid";
    case "service-missing":
      return "Claude service missing";
    case "token-rejected":
      return "token no longer works";
    case "limited":
      return "at its limit";
    case "anthropic":
      return "Claude answered with an error";
    case "gateway":
      return "gateway answered with an error";
  }
}

export const LIMIT_REACHED = (until: number, now: number) => `Limit reached, free again at ${clock(until, now)}`;

export const NOT_CHECKED = `Not checked yet. The plugin checks every account every ${CHECK_EVERY}.`;

export const NO_GATEWAY = "Set the gateway address under Settings, Claude accounts, Advanced, so the plugin can check this account.";

export function tokenText(expiresAt: number, daysLeft: number, now: number): string {
  if (expiresAt <= now) return `ended on ${day(expiresAt)}: run claude setup-token`;
  return `valid until ${day(expiresAt)} (${daysLeft === 1 ? "1 day" : `${daysLeft} days`})`;
}

/** The message an agent gets after it was moved to another account, so it goes on where it stopped. */
export const CONTINUE_PROMPT = "Continue.";

export const notifications = {
  switched: (from: string, to: string, until: number, now: number) => ({
    title: `Agent moved to Claude account ${to}`,
    body: `${from} is at its limit until ${clock(until, now)}. The agent goes on with ${to}.`,
  }),
  allFull: (from: string, firstFree: { name: string; at: number } | null, now: number) => ({
    title: "All Claude accounts are at their limit",
    body: firstFree
      ? `${from} is at its limit. ${firstFree.name} is free first, at ${clock(firstFree.at, now)}.`
      : `${from} is at its limit, and no other account can be chosen.`,
  }),
  hint: (from: string, until: number, other: string | null, now: number) => ({
    title: `Claude account ${from} is at its limit`,
    body: other
      ? `Free again at ${clock(until, now)}. ${other} has room: choose it under Settings, Claude accounts.`
      : `Free again at ${clock(until, now)}. No other account has room right now.`,
  }),
  openWarning: (account: string, error: CheckError) => ({
    title: `Claude account ${account}: ${checkErrorShort(error)}`,
    body: `The last check of ${account} failed, so this agent may not get answers. See Settings, Claude accounts.`,
  }),
};
