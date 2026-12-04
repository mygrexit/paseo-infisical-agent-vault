import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "../shared/settings";
import { ensurePrivateDir, prepareFile } from "./data-dir";

/** Printable ASCII without spaces: what Infisical hands out as client ID and secret. */
const VALUE = /^[\x21-\x7e]+$/;

export interface StoredCredentials {
  clientIdFile: string;
  clientSecretFile: string;
  storedAt: string;
}

/**
 * Keeps the identity's client ID and secret that were entered in the app, as two files only the
 * daemon user can read. Values go in and never come back out; callers get paths and a date.
 */
export class CredentialStore {
  readonly dir: string;
  readonly clientIdFile: string;
  readonly clientSecretFile: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "credentials");
    this.clientIdFile = join(this.dir, "client-id");
    this.clientSecretFile = join(this.dir, "client-secret");
  }

  /** The settings point at these files. */
  inUse(settings: Settings): boolean {
    return settings.clientIdFile === this.clientIdFile && settings.clientSecretFile === this.clientSecretFile;
  }

  /** Credential paths were set by hand; the form then stays out of it. */
  setByHand(settings: Settings): boolean {
    return (!!settings.clientIdFile || !!settings.clientSecretFile) && !this.inUse(settings);
  }

  /** When both files were last written, or null when one is missing. */
  async storedAt(): Promise<string | null> {
    try {
      const [a, b] = await Promise.all([stat(this.clientIdFile), stat(this.clientSecretFile)]);
      return new Date(Math.max(a.mtimeMs, b.mtimeMs)).toISOString();
    } catch {
      return null;
    }
  }

  /**
   * The values as they would be stored, trimmed; throws when one looks wrong. Run before anything
   * is changed, so a refused save changes nothing.
   */
  check(clientId: string, clientSecret: string): { id: string; secret: string } {
    const id = clientId.trim();
    const secret = clientSecret.trim();
    // Messages never repeat what was entered.
    if (!id || id.length > 256 || !VALUE.test(id)) throw new Error("The client ID looks wrong: paste it without spaces or line breaks");
    if (!secret || secret.length > 1024 || !VALUE.test(secret)) {
      throw new Error("The client secret looks wrong: paste it without spaces or line breaks");
    }
    return { id, secret };
  }

  async save(clientId: string, clientSecret: string): Promise<StoredCredentials> {
    const { id, secret } = this.check(clientId, clientSecret);
    await ensurePrivateDir(join(this.dir, ".."));
    await ensurePrivateDir(this.dir);
    // Both files are written first and then moved into place right after one another, so a login
    // that reads them in between is as unlikely as can be to pair a new ID with an old secret.
    const idFile = await prepareFile(this.clientIdFile, id + "\n", 0o600);
    const secretFile = await prepareFile(this.clientSecretFile, secret + "\n", 0o600).catch(async (error) => {
      await idFile.discard();
      throw error;
    });
    try {
      await secretFile.commit();
    } catch (error) {
      await idFile.discard();
      throw error;
    }
    await idFile.commit();
    return {
      clientIdFile: this.clientIdFile,
      clientSecretFile: this.clientSecretFile,
      storedAt: (await this.storedAt()) ?? new Date().toISOString(),
    };
  }

  /** Deletes both files. Returns whether there was anything to delete. */
  async remove(): Promise<boolean> {
    const had = (await this.storedAt()) !== null;
    await rm(this.clientSecretFile, { force: true });
    await rm(this.clientIdFile, { force: true });
    return had;
  }
}
