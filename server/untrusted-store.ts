import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, writeFileAtomic } from "./data-dir";

/**
 * Workspaces that get no session until someone allows them, such as ones created from a fork.
 * Paseo reports this only when the workspace is created, so the plugin keeps its own record next
 * to the workspace metadata: if one of the two writes fails, the other still holds after a restart.
 */
export class UntrustedStore {
  private readonly path: string;
  private readonly ids = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  /** Why the record could not be read; null once it was read or found missing. */
  private loadError: string | null = "not read yet";

  constructor(private readonly dir: string) {
    this.path = join(dir, "untrusted.json");
  }

  /** Reads the record. A record that exists but cannot be read is kept as an error, see `ready`. */
  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) throw new Error("not a list of workspace IDs");
      for (const id of raw as string[]) this.ids.add(id);
      this.loadError = null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.loadError = null;
      else this.loadError = (error as Error).message;
    }
  }

  /**
   * Throws while the record cannot be read: a workspace it may list must not get a session. Each
   * call tries to read it again, so a passing error clears by itself.
   */
  async ready(): Promise<void> {
    if (this.loadError !== null) await this.load();
    if (this.loadError !== null) {
      throw new Error(
        `Cannot read the list of untrusted workspaces (${this.path}: ${this.loadError}); no workspace gets a session until it can be read`,
      );
    }
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): Promise<void> {
    this.ids.add(id);
    return this.save();
  }

  async delete(id: string): Promise<void> {
    // Read first, so a later read does not bring the workspace back.
    await this.ready();
    if (!this.ids.delete(id)) return;
    await this.save();
  }

  /** Resolves once every write handed in so far has ended. */
  async idle(): Promise<void> {
    await this.chain;
  }

  private save(): Promise<void> {
    const next = this.chain.then(async () => {
      // Writing before the record was read would drop the workspaces it holds.
      await this.ready();
      await ensurePrivateDir(this.dir);
      await writeFileAtomic(this.path, JSON.stringify([...this.ids].sort()) + "\n", 0o600);
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}
