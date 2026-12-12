import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { HISTORY_LENGTH, type Override, type Reading, type Waiting } from "../shared/claude-model";
import { accountNameSchema } from "../shared/claude-settings";
import { readingSchema, switchEventSchema, type SwitchEvent } from "../shared/claude-rpc";
import { ensurePrivateDir, writeFileAtomic } from "./data-dir";

export type { SwitchEvent };

/** At most this many automatic switches are kept for the settings page. */
export const SWITCH_LOG_LENGTH = 100;

const name = accountNameSchema;
const overrideSchema = z.object({ account: name, from: name, until: z.number(), at: z.number() });

/**
 * The record kept on disk: the checks of each account, the agents moved to another account and
 * the automatic switches. Numbers, account names, agent IDs and project names only; `.strict()`
 * drops a record that holds anything else, so no text of an answer or a prompt is ever kept.
 */
const recordSchema = z
  .object({
    version: z.literal(1),
    readings: z.record(name, z.array(readingSchema).max(HISTORY_LENGTH)),
    overrides: z.record(z.string().max(128), overrideSchema),
    switches: z.array(switchEventSchema).max(SWITCH_LOG_LENGTH),
  })
  .strict();
type Record_ = z.output<typeof recordSchema>;

/**
 * The agents waiting for an account with room, in a file of their own (`claude-waiting.json`), so
 * an earlier plugin version still reads `claude-accounts.json` after going back.
 */
const waitingSchema = z.record(
  z.string().max(128),
  z
    .object({
      projectId: z.string().max(128).nullable(),
      projectName: z.string().max(200).nullable(),
      from: name,
      since: z.number(),
    })
    .strict(),
);

/**
 * `claude-accounts.json` in the plugin's data folder. A record that cannot be read is set aside
 * (the log says why): it holds no decision about access, only checks that the next round makes
 * again, and switches the page shows. Writes run one after another.
 */
export class ClaudeStore {
  readonly path: string;
  readonly waitingPath: string;
  private record: Record_ = { version: 1, readings: {}, overrides: {}, switches: [] };
  private waitingAgents: Record<string, Waiting> = {};
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly log: (message: string) => void,
  ) {
    this.path = join(dir, "claude-accounts.json");
    this.waitingPath = join(dir, "claude-waiting.json");
  }

  async load(): Promise<void> {
    this.record = (await this.read(this.path, recordSchema, "earlier Claude account checks")) ?? this.record;
    this.waitingAgents = (await this.read(this.waitingPath, waitingSchema, "agents waiting for a Claude account")) ?? {};
  }

  private async read<T>(path: string, schema: z.ZodType<T>, what: string): Promise<T | null> {
    try {
      return schema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log(`could not read ${path}; starting without ${what}`);
      return null;
    }
  }

  histories(): Readonly<Record<string, readonly Reading[]>> {
    return this.record.readings;
  }

  history(account: string): readonly Reading[] {
    return this.record.readings[account] ?? [];
  }

  addReading(account: string, reading: Reading): Promise<void> {
    const list = [...this.history(account), reading].slice(-HISTORY_LENGTH);
    this.record = { ...this.record, readings: { ...this.record.readings, [account]: list } };
    return this.save();
  }

  /** Drops the checks of accounts no longer listed. */
  keepAccounts(names: readonly string[]): Promise<void> {
    const kept = Object.fromEntries(Object.entries(this.record.readings).filter(([n]) => names.includes(n)));
    if (Object.keys(kept).length === Object.keys(this.record.readings).length) return Promise.resolve();
    this.record = { ...this.record, readings: kept };
    return this.save();
  }

  override(agentId: string): Override | null {
    return this.record.overrides[agentId] ?? null;
  }

  setOverride(agentId: string, override: Override | null): Promise<void> {
    const overrides = { ...this.record.overrides };
    if (override) overrides[agentId] = override;
    else if (!(agentId in overrides)) return Promise.resolve();
    else delete overrides[agentId];
    this.record = { ...this.record, overrides };
    return this.save();
  }

  /** Drops overrides whose account left is free again. */
  pruneOverrides(now: number): Promise<void> {
    const kept = Object.fromEntries(Object.entries(this.record.overrides).filter(([, o]) => o.until > now));
    if (Object.keys(kept).length === Object.keys(this.record.overrides).length) return Promise.resolve();
    this.record = { ...this.record, overrides: kept };
    return this.save();
  }

  switches(): readonly SwitchEvent[] {
    return this.record.switches;
  }

  addSwitch(event: SwitchEvent): Promise<void> {
    this.record = { ...this.record, switches: [...this.record.switches, event].slice(-SWITCH_LOG_LENGTH) };
    return this.save();
  }

  waiting(): Readonly<Record<string, Waiting>> {
    return this.waitingAgents;
  }

  setWaiting(agentId: string, waiting: Waiting | null): Promise<void> {
    const next = { ...this.waitingAgents };
    if (waiting) next[agentId] = waiting;
    else if (!(agentId in next)) return Promise.resolve();
    else delete next[agentId];
    this.waitingAgents = next;
    return this.write(this.waitingPath, () => this.waitingAgents);
  }

  /** Resolves once every write handed in so far has ended. */
  async idle(): Promise<void> {
    await this.chain;
  }

  private save(): Promise<void> {
    return this.write(this.path, () => this.record);
  }

  /** Writes `content()` as it is when the write's turn comes; writes run one after another. */
  private write(path: string, content: () => unknown): Promise<void> {
    const next = this.chain.then(async () => {
      await ensurePrivateDir(this.dir);
      await writeFileAtomic(path, JSON.stringify(content()) + "\n", 0o600);
    });
    this.chain = next.catch((error: Error) => this.log(`could not write ${path}: ${error.message}`));
    return this.chain as Promise<void>;
  }
}
