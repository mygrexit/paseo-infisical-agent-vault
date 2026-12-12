import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { HISTORY_LENGTH, type Override, type Reading } from "../shared/claude-model";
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
 * `claude-accounts.json` in the plugin's data folder. A record that cannot be read is set aside
 * (the log says why): it holds no decision about access, only checks that the next round makes
 * again, and switches the page shows. Writes run one after another.
 */
export class ClaudeStore {
  readonly path: string;
  private record: Record_ = { version: 1, readings: {}, overrides: {}, switches: [] };
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly log: (message: string) => void,
  ) {
    this.path = join(dir, "claude-accounts.json");
  }

  async load(): Promise<void> {
    try {
      this.record = recordSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log(`could not read ${this.path}; starting without earlier Claude account checks`);
      }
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

  /** Resolves once every write handed in so far has ended. */
  async idle(): Promise<void> {
    await this.chain;
  }

  private save(): Promise<void> {
    const next = this.chain.then(async () => {
      await ensurePrivateDir(this.dir);
      await writeFileAtomic(this.path, JSON.stringify(this.record) + "\n", 0o600);
    });
    this.chain = next.catch((error: Error) => this.log(`could not write ${this.path}: ${error.message}`));
    return this.chain as Promise<void>;
  }
}
