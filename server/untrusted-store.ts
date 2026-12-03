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

  constructor(private readonly dir: string) {
    this.path = join(dir, "untrusted.json");
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      if (Array.isArray(raw)) for (const id of raw) if (typeof id === "string") this.ids.add(id);
    } catch {
      // No record yet.
    }
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): Promise<void> {
    this.ids.add(id);
    return this.save();
  }

  delete(id: string): Promise<void> {
    if (!this.ids.delete(id)) return Promise.resolve();
    return this.save();
  }

  private save(): Promise<void> {
    const next = this.chain.then(async () => {
      await ensurePrivateDir(this.dir);
      await writeFileAtomic(this.path, JSON.stringify([...this.ids].sort()) + "\n", 0o600);
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}
