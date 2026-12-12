import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Claude accounts: which account agents use, where the plugin checks each account's usage, and
 * whether it moves agents off an account at its limit. A settings document of its own, so an
 * older plugin version neither reads nor rewrites it. Plain JSON sent to every client: names,
 * dates and an address, never a token.
 */

/** An account's name as the gateway knows it; also the value of `ACCOUNT_ENV`. */
export const ACCOUNT_NAME = /^[a-z0-9-]{1,32}$/;
export const accountNameSchema = z.string().regex(ACCOUNT_NAME, "Lowercase letters, digits and hyphens, at most 32");

/** The environment variable the plugin sets for the agent start; your launcher maps it to a gateway route. */
export const ACCOUNT_ENV = "CLAUDE_GATEWAY_ACCOUNT";

/** Where the account's name goes in the gateway address. */
export const ACCOUNT_PLACEHOLDER = "{account}";

/** Most accounts the list holds. */
export const MAX_ACCOUNTS = 20;

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "A date such as 2026-11-02")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Not a date");

export const claudeAccountSchema = z.object({
  name: accountNameSchema,
  label: z.string().trim().max(64).default(""),
  /** When `claude setup-token` made the account's token; it is valid for one year. Empty: unknown. */
  tokenCreated: z.union([dateSchema, z.literal("")]).default(""),
  /** False: never chosen automatically, neither recommended nor switched to. */
  autoSelect: z.boolean().default(true),
});
export type ClaudeAccount = z.output<typeof claudeAccountSchema>;

export const claudeSettingsSchema = z
  .object({
    /** The gateway address of one account, with `{account}` where its name goes. Empty: no checks. */
    gatewayUrl: z.string().trim().max(512).default(""),
    /** Check every account's usage every ten minutes. */
    probe: z.boolean().default(true),
    accounts: z.array(claudeAccountSchema).max(MAX_ACCOUNTS).default([]),
    /** The account new agents get; empty: none is set, and the launcher's default applies. */
    activeAccount: z.union([accountNameSchema, z.literal("")]).default(""),
    /** Paseo project ID → account name, for projects that use another account than the active one. */
    projectAccounts: z.record(z.string().min(1).max(128), accountNameSchema).default({}),
    /** Move an agent off an account at its limit, and give new agents another account then. */
    autoSwitch: z.boolean().default(false),
    /** Providers whose agents get an account. */
    providers: z.array(z.string().trim().min(1).max(64)).max(20).default(["claude"]),
  })
  .superRefine((value, ctx) => {
    const names = value.accounts.map((a) => a.name);
    names.forEach((name, i) => {
      if (names.indexOf(name) !== i) {
        ctx.addIssue({ code: "custom", path: ["accounts", i, "name"], message: `${name} is listed twice` });
      }
    });
  });

export type ClaudeSettings = z.output<typeof claudeSettingsSchema>;

export const claudeSettingsDefinition = defineSettings({
  id: "claude-accounts",
  scope: "host",
  version: 1,
  schema: claudeSettingsSchema,
});

export const DEFAULT_CLAUDE_SETTINGS: ClaudeSettings = claudeSettingsSchema.parse({});

/** Checks the gateway address: http or https, `{account}` once in its path, no credentials, query or fragment. */
export function gatewayUrlProblem(value: string): string | null {
  if (!value) return null;
  if (value.split(ACCOUNT_PLACEHOLDER).length !== 2) return `Put ${ACCOUNT_PLACEHOLDER} once where the account's name goes`;
  let url: URL;
  try {
    url = new URL(value.replace(ACCOUNT_PLACEHOLDER, "name"));
  } catch {
    return `Enter an address such as https://gateway.example/account/${ACCOUNT_PLACEHOLDER}`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Use https:// or http://";
  if (url.username || url.password) return "Leave credentials out";
  if (url.search || url.hash || value.includes("?") || value.includes("#")) return "Leave out ? and #";
  if (!url.pathname.includes("/name")) return `Put ${ACCOUNT_PLACEHOLDER} in the path`;
  return null;
}

/**
 * The address the usage check of `account` goes to: the gateway address with the name in place
 * and `/v1/messages` after it. Null when the address or the name is not valid, so nothing else is
 * ever called.
 */
export function probeUrl(gatewayUrl: string, account: string): string | null {
  if (!gatewayUrl || gatewayUrlProblem(gatewayUrl) || !ACCOUNT_NAME.test(account)) return null;
  return `${gatewayUrl.replace(ACCOUNT_PLACEHOLDER, account).replace(/\/+$/, "")}/v1/messages`;
}

/** The account a project's agents get: its own, else the active one; null when that is not in the list. */
export function chosenAccount(settings: ClaudeSettings, projectId: string | null): string | null {
  const name = (projectId ? settings.projectAccounts[projectId] : undefined) ?? settings.activeAccount;
  return name && settings.accounts.some((a) => a.name === name) ? name : null;
}

/** The account's display name: its label, else its name. */
export function accountLabel(settings: ClaudeSettings, name: string): string {
  return settings.accounts.find((a) => a.name === name)?.label || name;
}
