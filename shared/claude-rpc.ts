import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CHECK_ERRORS, MODEL_ID, WINDOW_KEY } from "./claude-model";
import { accountNameSchema } from "./claude-settings";

const windowFields = { used: z.number(), resetsAt: z.number(), rejected: z.literal(true).optional() };
const window = z.object(windowFields).nullable();
const otherWindow = z.object({ key: z.string().regex(WINDOW_KEY), ...windowFields });

/** A model an account is checked with. */
export const modelIdSchema = z.string().regex(MODEL_ID);

/** A usage check as the record on disk and the status keep it: numbers and an error kind, no text. */
export const readingSchema = z.discriminatedUnion("kind", [
  z.object({
    at: z.number(),
    kind: z.literal("ok"),
    fiveHour: window,
    week: window,
    rejected: z.boolean(),
    others: z.array(otherWindow).max(8).optional(),
  }),
  z.object({
    at: z.number(),
    kind: z.literal("error"),
    error: z.enum(CHECK_ERRORS),
    status: z.number().int().nullable(),
    retryAt: z.number().nullable(),
  }),
]);

/** An automatic switch: which agent, from which account to which, when and why. No text of the agent. */
export const switchEventSchema = z.object({
  at: z.number(),
  agentId: z.string().max(128),
  projectName: z.string().max(200).nullable(),
  from: accountNameSchema,
  to: accountNameSchema,
  /** `limit`: the agent stopped at the limit and was moved; `open`: it opened while its account was at its limit. */
  reason: z.enum(["limit", "open"]),
  /** For `limit`: whether the agent was told to go on. */
  continued: z.boolean().nullable(),
});
export type SwitchEvent = z.output<typeof switchEventSchema>;

export const claudeStatusSchema = z.object({
  /** The checks of each listed account, oldest first. */
  histories: z.record(z.string(), z.array(readingSchema)),
  /** The checks made with the models agents use, per account and model, oldest first. */
  models: z.record(z.string(), z.record(z.string(), z.array(readingSchema))),
  /** Agents opened since the plugin started that got an account: the one they run with, and the one they would get now. */
  agents: z.array(
    z.object({ id: z.string(), account: z.string(), expected: z.string().nullable(), projectName: z.string().nullable() }),
  ),
  switches: z.array(switchEventSchema),
  /** Agents that stopped at a limit with no account free; they go on once one has room. */
  waiting: z.array(
    z.object({ agentId: z.string(), projectName: z.string().nullable(), from: z.string(), since: z.number() }),
  ),
  /** Whether a round of checks runs now. */
  checking: z.boolean(),
  /** The server's clock, so the page reckons with the same time. */
  now: z.number(),
});
export type ClaudeStatus = z.output<typeof claudeStatusSchema>;

export const claudeStatusRpc = defineRpc({
  name: "agent-vault.claude.status",
  input: z.object({}),
  output: claudeStatusSchema,
});

/** Checks the accounts now (one, or all), and answers with the status afterwards. */
export const claudeCheckRpc = defineRpc({
  name: "agent-vault.claude.check",
  input: z.object({ account: z.string().optional() }),
  output: claudeStatusSchema,
});

/** Opens again the agents that run with another account than they would get now (only those on `account`, if given). */
export const claudeReopenRpc = defineRpc({
  name: "agent-vault.claude.reopen",
  input: z.object({ account: z.string().optional() }),
  output: z.object({ reopened: z.number().int(), failed: z.number().int() }),
});
