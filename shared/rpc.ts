import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const catalogServiceSchema = z.object({
  name: z.string(),
  type: z.enum(["http", "mcp"]),
  description: z.string().nullable(),
  hostPattern: z.string().nullable(),
  allowedMethods: z.array(z.string()).nullable(),
  allowedPathPrefixes: z.array(z.string()).nullable(),
  bundles: z.array(z.string()),
});
export type CatalogService = z.output<typeof catalogServiceSchema>;

export const catalogRpc = defineRpc({
  name: "agent-vault.catalog",
  input: z.object({ refresh: z.boolean().optional() }),
  output: z.object({
    services: z.array(catalogServiceSchema),
    fetchedAt: z.string().nullable(),
    error: z.string().nullable(),
    configProblems: z.array(z.string()),
    hostId: z.string(),
  }),
});
export type CatalogResult = z.output<typeof catalogRpc.output>;

const restartSchema = z.object({
  agents: z.number().int(),
  terminals: z.number().int(),
  reason: z.string(),
});

export const projectStatusSchema = z.object({
  projectId: z.string(),
  assigned: z.array(z.string()),
  /** Assigned and still in the catalog: what a new session gets. */
  usable: z.array(z.string()),
  /** Assigned but no longer granted to the plugin's identity. */
  dropped: z.array(z.string()),
  conflicts: z.array(z.string()),
  session: z
    .object({ expiresAt: z.string().nullable(), createdAt: z.string(), services: z.array(z.string()) })
    .nullable(),
  liveSessions: z.number().int(),
  lastError: z.object({ message: z.string(), at: z.string() }).nullable(),
  restartNeeded: restartSchema.nullable(),
  /** The workspace asked about gets no session until someone allows it. */
  untrusted: z.boolean(),
});
export type ProjectStatus = z.output<typeof projectStatusSchema>;

export const statusRpc = defineRpc({
  name: "agent-vault.status",
  input: z.object({ projectId: z.string().min(1), workspaceId: z.string().min(1).optional() }),
  output: projectStatusSchema,
});

export const revokeRpc = defineRpc({
  name: "agent-vault.revoke",
  input: z.object({ projectId: z.string().min(1) }),
  output: z.object({ revoked: z.number().int(), failed: z.number().int() }),
});

export const restartRpc = defineRpc({
  name: "agent-vault.restart",
  input: z.object({ projectId: z.string().min(1) }),
  output: z.object({ reloaded: z.number().int(), failed: z.number().int() }),
});

/** Lets a workspace Paseo marked untrusted (a fork's change request) get sessions again. */
export const trustRpc = defineRpc({
  name: "agent-vault.trust",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

export const testStepSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(["ok", "failed", "skipped"]),
  detail: z.string().nullable(),
});
export type TestStep = z.output<typeof testStepSchema>;

export const connectionTestResultSchema = z.object({
  ok: z.boolean(),
  steps: z.array(testStepSchema),
  ranAt: z.string(),
});
export type ConnectionTestResult = z.output<typeof connectionTestResultSchema>;

/** Checks the saved setup step by step, with one login and a test session revoked right away. */
export const testConnectionRpc = defineRpc({
  name: "agent-vault.test-connection",
  input: z.object({}),
  output: connectionTestResultSchema,
});

export const proxyCaStatusSchema = z.object({
  /** configured: the CA path setting is used as is. fetched: from the proxy. missing: none yet. */
  mode: z.enum(["configured", "fetched", "missing"]),
  path: z.string().nullable(),
  fingerprint: z.string().nullable(),
  validTo: z.string().nullable(),
  fetchedAt: z.string().nullable(),
  changed: z.object({ at: z.string(), previous: z.string() }).nullable(),
  error: z.string().nullable(),
  plainHttp: z.boolean(),
});
export type ProxyCaStatus = z.output<typeof proxyCaStatusSchema>;

/** The proxy CA the plugin hands to launches; can fetch it again or hide the change notice. */
export const proxyCaRpc = defineRpc({
  name: "agent-vault.proxy-ca",
  input: z.object({ refresh: z.boolean().optional(), dismissChange: z.boolean().optional() }),
  output: proxyCaStatusSchema,
});

export const credentialsStatusSchema = z.object({
  /** When the credentials entered in the app were stored; null when none are. */
  storedAt: z.string().nullable(),
  /** Where they are stored. */
  dir: z.string(),
  clientIdFile: z.string(),
  clientSecretFile: z.string(),
  /** The settings point at the stored files. */
  inUse: z.boolean(),
  /** The settings name other files; the form then writes nothing. */
  setByHand: z.boolean(),
});
export type CredentialsStatus = z.output<typeof credentialsStatusSchema>;

export const credentialsRpc = defineRpc({
  name: "agent-vault.credentials",
  input: z.object({}),
  output: credentialsStatusSchema,
});

/**
 * Stores the identity's client ID and secret as files on the daemon host. They travel in this
 * call only, never in the settings document, and are never sent back.
 */
export const saveCredentialsRpc = defineRpc({
  name: "agent-vault.credentials.save",
  input: z.object({ clientId: z.string().max(1024), clientSecret: z.string().max(4096) }),
  output: z.object({
    clientIdFile: z.string(),
    clientSecretFile: z.string(),
    storedAt: z.string(),
    /** Sessions of the old credentials that could not be revoked; they stay valid until they expire. */
    unrevoked: z.number().int().nonnegative().default(0),
  }),
});

export const deleteCredentialsRpc = defineRpc({
  name: "agent-vault.credentials.delete",
  input: z.object({}),
  output: z.object({ removed: z.boolean(), unrevoked: z.number().int().nonnegative().default(0) }),
});
