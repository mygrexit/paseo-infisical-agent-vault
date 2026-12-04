import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Service names as Infisical accepts them: lowercase letters, digits and hyphens. */
export const serviceNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Not a valid service name");

/**
 * An assignment entry: a service name, or `bundle:<name>` for a whole access bundle. Bundle names
 * follow Infisical's slugs: lowercase letters, digits and hyphens.
 */
export const assignmentEntrySchema = z
  .string()
  .regex(/^(bundle:)?[a-z0-9][a-z0-9-]{0,63}$/, "Not a valid service or bundle name");

/** Most entries one assignment list may hold. */
export const MAX_ENTRIES = 50;

const trimmed = z.string().trim();

/** Workspace metadata key marking a workspace Paseo reported as untrusted. */
export const UNTRUSTED_KEY = "agent-vault.untrusted";

/**
 * The host settings document. It is plain JSON on the daemon and is sent to every connected
 * client, so it holds file paths and choices only, never a secret.
 */
export const settingsSchema = z.object({
  infisicalUrl: trimmed.max(512).default("https://app.infisical.com"),
  projectId: trimmed.max(64).default(""),
  clientIdFile: trimmed.max(1024).default(""),
  clientSecretFile: trimmed.max(1024).default(""),
  proxyUrl: trimmed.max(512).default(""),
  caFile: trimmed.max(1024).default(""),
  sessionTtlHours: z.number().int().min(1).max(24 * 30).default(24),
  gitUrls: z.array(trimmed.max(512)).max(50).default([]),
  generalProxy: z.boolean().default(false),
  includeProjectName: z.boolean().default(true),
  onFailure: z.enum(["start-without", "block"]).default("start-without"),
  /** Entries for projects without their own list: service names and `bundle:<name>`. */
  defaultServices: z.array(assignmentEntrySchema).max(MAX_ENTRIES).default([]),
  /** Paseo project id → entries (service names and `bundle:<name>`). Missing: defaults. Empty: none. */
  assignments: z.record(z.string().min(1).max(128), z.array(assignmentEntrySchema).max(MAX_ENTRIES)).default({}),
});

export type Settings = z.output<typeof settingsSchema>;

export const settingsDefinition = defineSettings({
  id: "agent-vault",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});

/**
 * A project's assignment entries: its own list, else the defaults for new projects. Bundles are
 * resolved against the catalog with `expandEntries`.
 */
export function assignedServices(settings: Settings, projectId: string): string[] {
  const own = settings.assignments[projectId];
  return [...new Set(own ?? settings.defaultServices)].sort();
}

/** What is still missing before the plugin can fetch sessions. Empty when usable. */
export function missingConnectionSettings(settings: Settings): string[] {
  const missing: string[] = [];
  if (!settings.infisicalUrl) missing.push("Infisical URL");
  if (!settings.projectId) missing.push("Agent Vault project ID");
  if (!settings.clientIdFile && !settings.clientSecretFile) missing.push("client ID and secret");
  else if (!settings.clientIdFile) missing.push("client ID file");
  else if (!settings.clientSecretFile) missing.push("client secret file");
  if (!settings.proxyUrl) missing.push("proxy URL");
  return missing;
}

/** Checks a proxy URL: http or https, a host, no credentials, path or query. */
export function proxyUrlProblem(value: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a URL such as http://agent-vault.internal:17323";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Use http:// or https://";
  if (!url.hostname) return "The URL needs a host";
  if (url.username || url.password) return "Leave credentials out; the plugin adds the session";
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    return "Use only scheme, host and port";
  }
  return null;
}

/** Checks an address Git should reach through the proxy, such as https://git.example/. */
export function gitUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a URL such as https://git.example/";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Use https:// or http://";
  if (url.username || url.password || url.search || url.hash) return "Use scheme, host and path only";
  return null;
}

export function infisicalUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a URL such as https://app.infisical.com";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Use https://";
  // The login sends the client secret; in plain HTTP only to this machine.
  if (url.protocol === "http:" && !isLoopback(url.hostname)) return "Use https://; plain http only for localhost";
  if (url.username || url.password || url.search || url.hash) return "Use scheme, host and path only";
  return null;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Which Infisical stored credentials are sent to, for the machine identity form: the plugin logs
 * in with them right away, at the Infisical URL as saved. The address only, never a user or
 * password in it.
 */
export function credentialsUsedWith(infisicalUrl: string): string {
  if (!infisicalUrl.trim()) {
    return "No Infisical URL saved yet. Save it under Infisical first: the plugin logs in there as soon as credentials are stored.";
  }
  let shown = infisicalUrl.trim();
  try {
    shown = new URL(shown).origin;
  } catch {
    // Shown as entered; the settings check names the problem.
  }
  return `Used with ${shown}, the Infisical URL as saved: the plugin logs in there as soon as credentials are stored. Change the URL first when moving to another Infisical.`;
}
