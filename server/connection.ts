import type { Settings } from "../shared/settings";
import type { Catalog } from "./catalog";
import type { VaultApi } from "./sessions";

/** One Infisical client and its catalog. Made for one connection key and never changed. */
export interface Vault {
  readonly api: VaultApi;
  readonly catalog: Catalog;
}

/**
 * What launches and changes work with: the settings as applied and the Infisical connection made
 * from them. Immutable; a settings change puts a new one in place. An ordinary change (assignment,
 * proxy) keeps the vault; a connection or credential change makes a new vault, only while the host
 * lock is held exclusively.
 */
export interface Connection {
  readonly settings: Readonly<Settings>;
  /** Null while the settings lack what a session needs. */
  readonly vault: Vault | null;
  /** Identifies the vault: Infisical URL, project, credential files and credential generation. */
  readonly key: string;
}

/** `generation` counts credential writes, which change the identity behind the same paths. */
export function connectionKey(s: Settings, generation: number): string {
  return JSON.stringify([s.infisicalUrl, s.projectId, s.clientIdFile, s.clientSecretFile, generation]);
}

export function makeConnection(settings: Settings, vault: Vault | null, key: string): Connection {
  return Object.freeze({ settings: deepFreeze(structuredClone(settings)), vault, key });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}
