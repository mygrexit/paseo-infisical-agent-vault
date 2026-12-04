import { conflictsWith } from "./hosts";
import type { CatalogService } from "./rpc";

/**
 * A project's assignment is a list of entries: a service name, or `bundle:<name>` for a whole
 * access bundle. A whole bundle follows the bundle: services added to it later are included.
 */
export const BUNDLE_PREFIX = "bundle:";

export function isBundleEntry(entry: string): boolean {
  return entry.startsWith(BUNDLE_PREFIX);
}

export function bundleEntry(bundle: string): string {
  return BUNDLE_PREFIX + bundle;
}

export function bundleOf(entry: string): string {
  return entry.slice(BUNDLE_PREFIX.length);
}

type Listed = Pick<CatalogService, "name" | "bundles" | "hostPattern">;

/** Infisical allows at most this many named services in one session. */
export const MAX_SESSION_SERVICES = 50;

export interface LeftOut {
  service: string;
  bundle: string;
  /** The service it shares a host with. */
  with: string;
  keys: string[];
}

/**
 * The services an assignment reaches with the given catalog, and the entries that reach nothing
 * any more: a service no longer granted, or a bundle with none of its services granted.
 *
 * Services chosen one by one come first. A service a whole bundle brings in is left out when it
 * shares a host with one already chosen, since one session cannot hold both; this keeps a bundle
 * that gains such a service later from blocking the project's sessions.
 */
export function expandEntries(entries: readonly string[], catalog: readonly Listed[]): {
  services: string[];
  dropped: string[];
  leftOut: LeftOut[];
} {
  const chosen: Listed[] = [];
  const dropped: string[] = [];
  const leftOut: LeftOut[] = [];
  const has = (name: string) => chosen.some((s) => s.name === name);
  for (const entry of [...entries].sort()) {
    if (isBundleEntry(entry)) continue;
    const service = catalog.find((s) => s.name === entry);
    if (!service) dropped.push(entry);
    else if (!has(service.name)) chosen.push(service);
  }
  for (const entry of [...entries].sort()) {
    if (!isBundleEntry(entry)) continue;
    const bundle = bundleOf(entry);
    const members = membersOf(catalog, bundle);
    if (members.length === 0) dropped.push(entry);
    for (const member of members) {
      if (has(member.name)) continue;
      const [clash] = conflictsWith(member, chosen);
      if (clash) leftOut.push({ service: member.name, bundle, with: clash.b, keys: clash.keys });
      else chosen.push(member);
    }
  }
  return { services: chosen.map((s) => s.name).sort(), dropped, leftOut };
}

/** A bundle's services in the order `expandEntries` takes them. */
function membersOf<T extends Listed>(catalog: readonly T[], bundle: string): T[] {
  return catalog.filter((s) => s.bundles.includes(bundle)).sort((a, b) => a.name.localeCompare(b.name));
}

export function describeLeftOut(l: LeftOut): string {
  return `${l.service} (bundle ${l.bundle}) is left out: it shares ${l.keys.join(", ")} with ${l.with}.`;
}

export interface BundleGroup {
  /** Null for services that reach the identity without a named bundle. */
  bundle: string | null;
  services: CatalogService[];
}

/** The catalog grouped by bundle; a service in two bundles shows up in both. */
export function bundleGroups(catalog: readonly CatalogService[]): BundleGroup[] {
  const names = [...new Set(catalog.flatMap((s) => s.bundles))].sort();
  const groups: BundleGroup[] = names.map((bundle) => ({
    bundle,
    services: catalog.filter((s) => s.bundles.includes(bundle)),
  }));
  const loose = catalog.filter((s) => s.bundles.length === 0);
  if (loose.length > 0) groups.push({ bundle: null, services: loose });
  return groups;
}

/** How much of a bundle an assignment reaches. */
export function bundleState(
  group: BundleGroup,
  entries: readonly string[],
  reached: ReadonlySet<string>,
): { whole: boolean; on: string[]; total: number } {
  const whole = group.bundle !== null && entries.includes(bundleEntry(group.bundle));
  const on = group.services.filter((s) => reached.has(s.name)).map((s) => s.name);
  return { whole, on, total: group.services.length };
}

/**
 * A one-line summary that also shows single services, so a collapsed view never reads as
 * "nothing assigned" when some services are.
 */
export function describeAssignment(entries: readonly string[], catalog: readonly CatalogService[]): string {
  if (entries.length === 0) return "No services";
  const { services, dropped, leftOut } = expandEntries(entries, catalog);
  const reached = new Set(services);
  const parts: string[] = [];
  for (const group of bundleGroups(catalog)) {
    const { whole, on, total } = bundleState(group, entries, reached);
    if (whole) parts.push(`${group.bundle} (whole bundle)`);
    else if (on.length > 0) {
      parts.push(`${group.bundle ?? "other"}: ${on.length} of ${total} (${on.join(", ")})`);
    }
  }
  if (dropped.length > 0) parts.push(`not granted any more: ${dropped.map(entryLabel).join(", ")}`);
  const out = new Set(leftOut.map((l) => l.service)).size;
  if (out > 0) parts.push(`${out} ${out === 1 ? "service" : "services"} left out`);
  return parts.length > 0 ? parts.join(" · ") : "No services";
}

export function entryLabel(entry: string): string {
  return isBundleEntry(entry) ? `bundle ${bundleOf(entry)}` : entry;
}

function tidy(entries: Iterable<string>): string[] {
  return [...new Set(entries)].sort();
}

/**
 * Switches a whole bundle on or off. On replaces single entries of its own services with the
 * bundle; off removes the bundle and those single entries.
 */
export function setWholeBundle(
  entries: readonly string[],
  bundle: string,
  on: boolean,
  catalog: readonly Listed[],
): string[] {
  // Single entries of services that only this bundle holds are folded into it; a service that is
  // also in another bundle keeps its entry, so that bundle stays as the user set it.
  const own = new Set(
    catalog.filter((s) => s.bundles.includes(bundle) && s.bundles.every((b) => b === bundle)).map((s) => s.name),
  );
  const rest = entries.filter((e) => e !== bundleEntry(bundle) && !own.has(e));
  return tidy(on ? [...rest, bundleEntry(bundle)] : rest);
}

/** Why a service cannot be switched on in a list: it shares a host with a service the list uses. */
export interface SwitchOnClash {
  service: string;
  /** The used services it shares a host with. */
  with: string[];
  keys: string[];
  /** It is a member of a whole bundle that leaves it out, so "Use … instead" can take it. */
  leftOut: boolean;
}

/**
 * Whether switching `name` on in `entries` would clash with a service the list uses; null when it
 * can be switched on (or is used already).
 */
export function switchOnClash(entries: readonly string[], name: string, catalog: readonly Listed[]): SwitchOnClash | null {
  const service = catalog.find((s) => s.name === name);
  if (!service) return null;
  const { services, leftOut } = expandEntries(entries, catalog);
  if (services.includes(name)) return null;
  const clashes = conflictsWith(
    service,
    catalog.filter((s) => services.includes(s.name)),
  );
  if (clashes.length === 0) return null;
  return {
    service: name,
    with: clashes.map((c) => c.b),
    keys: [...new Set(clashes.flatMap((c) => c.keys))],
    leftOut: leftOut.some((l) => l.service === name),
  };
}

export function describeSwitchOnClash(c: SwitchOnClash): string {
  return (
    `${c.service} was not switched on: it shares ${c.keys.join(", ")} with ${c.with.join(", ")}, which this list ` +
    `now uses. ${c.leftOut ? `Use “Use ${c.service} instead” to take it.` : `Switch ${c.with.join(", ")} off first.`}`
  );
}

/**
 * Switches one service on or off. On adds it as a single entry, unless it would clash with a
 * service the list uses (see `switchOnClash`): the list then stays as it is, so a change decided
 * on an older view of the list never makes two single entries on one host. Off also turns every
 * whole bundle that holds it into single entries for its other services, so the rest of that
 * bundle stays assigned. Members the bundle used stay. Members it left out come in, in the
 * bundle's order, where they clash with nothing the new list reaches, for example when they only
 * shared a host with the service switched off; the others are not taken over, since as single
 * entries they would clash for real.
 */
export function setSingleService(
  entries: readonly string[],
  name: string,
  on: boolean,
  catalog: readonly Listed[],
): string[] {
  if (on) return switchOnClash(entries, name, catalog) ? tidy(entries) : tidy([...entries, name]);
  const used = new Set(expandEntries(entries, catalog).services);
  const split = entries
    .filter((e) => isBundleEntry(e) && membersOf(catalog, bundleOf(e)).some((s) => s.name === name))
    .sort();
  const out = entries.filter((e) => e !== name && !split.includes(e));
  const waiting: Listed[] = [];
  for (const entry of split) {
    for (const member of membersOf(catalog, bundleOf(entry))) {
      if (member.name === name) continue;
      if (used.has(member.name)) out.push(member.name);
      else waiting.push(member);
    }
  }
  // Each one taken clashes with nothing reached, so it only adds itself to what the list reaches.
  for (const member of waiting) {
    if (out.includes(member.name)) continue;
    const reached = new Set(expandEntries(out, catalog).services);
    if (conflictsWith(member, catalog.filter((s) => reached.has(s.name))).length === 0) out.push(member.name);
  }
  return tidy(out);
}

/**
 * Takes a service a bundle leaves out as a single service, so it wins its host. Single entries it
 * clashes with are removed; services from other bundles that clash with it are then left out instead.
 */
export function preferService(entries: readonly string[], name: string, catalog: readonly Listed[]): string[] {
  const service = catalog.find((s) => s.name === name);
  if (!service) return tidy(entries);
  const rivals = new Set(
    conflictsWith(
      service,
      catalog.filter((s) => entries.includes(s.name)),
    ).map((c) => c.b),
  );
  return tidy([...entries.filter((e) => !rivals.has(e)), name]);
}
