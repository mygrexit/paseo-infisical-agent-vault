/**
 * Infisical refuses one session holding two services that share a host pattern entry
 * (`ServiceHostConflict`). An entry is `host` or `host:port` (port 443 when omitted), the pattern
 * a comma-separated list. Only identical `host:port` keys conflict; a wildcard covering a host is
 * not a conflict.
 */

const DEFAULT_PORT = "443";

export function hostKeys(hostPattern: string | null | undefined): string[] {
  if (!hostPattern) return [];
  const keys = new Set<string>();
  for (const raw of hostPattern.split(",")) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    let host: string;
    let port = DEFAULT_PORT;
    if (entry.startsWith("[")) {
      const end = entry.indexOf("]");
      if (end < 0) continue;
      host = entry.slice(0, end + 1);
      const rest = entry.slice(end + 1);
      if (rest.startsWith(":") && rest.length > 1) port = rest.slice(1);
    } else {
      const colon = entry.lastIndexOf(":");
      if (colon > 0 && entry.indexOf(":") === colon) {
        port = entry.slice(colon + 1) || DEFAULT_PORT;
        entry = entry.slice(0, colon);
      }
      host = entry.replace(/\.$/, "");
    }
    keys.add(`${host}:${port}`);
  }
  return [...keys];
}

export interface HostConflict {
  a: string;
  b: string;
  keys: string[];
}

/** Every pair of the given services that cannot share a session. */
export function findConflicts(
  services: ReadonlyArray<{ name: string; hostPattern: string | null }>,
): HostConflict[] {
  const conflicts: HostConflict[] = [];
  const keyed = services.map((s) => ({ name: s.name, keys: new Set(hostKeys(s.hostPattern)) }));
  for (let i = 0; i < keyed.length; i++) {
    for (let j = i + 1; j < keyed.length; j++) {
      const shared = [...keyed[i].keys].filter((k) => keyed[j].keys.has(k));
      if (shared.length > 0) conflicts.push({ a: keyed[i].name, b: keyed[j].name, keys: shared });
    }
  }
  return conflicts;
}

/** Services that conflict with `candidate` when added to `chosen`. */
export function conflictsWith(
  candidate: { name: string; hostPattern: string | null },
  chosen: ReadonlyArray<{ name: string; hostPattern: string | null }>,
): HostConflict[] {
  return findConflicts([candidate, ...chosen.filter((s) => s.name !== candidate.name)]).filter(
    (c) => c.a === candidate.name,
  );
}

export function describeConflict(conflict: HostConflict): string {
  return `${conflict.a} and ${conflict.b} both cover ${conflict.keys.join(", ")}; one session cannot hold both.`;
}

/** The `host:port` key of a URL: port 443 for https and 80 for http when omitted. */
export function urlHostKey(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const port = url.port || (url.protocol === "http:" ? "80" : "443");
  return `${url.hostname.toLowerCase().replace(/\.$/, "")}:${port}`;
}

/** Whether one of the keys covers `key`; `*.example.com` covers every subdomain of example.com. */
export function keyCovered(key: string, keys: readonly string[]): boolean {
  if (keys.includes(key)) return true;
  const colon = key.lastIndexOf(":");
  const host = key.slice(0, colon);
  const port = key.slice(colon + 1);
  return keys.some((k) => {
    if (!k.startsWith("*.")) return false;
    const c = k.lastIndexOf(":");
    if (k.slice(c + 1) !== port) return false;
    const suffix = k.slice(1, c); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  });
}
