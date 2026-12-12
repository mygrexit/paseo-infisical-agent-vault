import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { settingsSchema, type Settings } from "../shared/settings";
import { claudeSettingsSchema, type ClaudeSettings } from "../shared/claude-settings";
import { CLIENT_ID, CLIENT_SECRET, PROJECT_ID } from "./mock-infisical";

type Handler = (payload: any, context: any) => Promise<any>;

/** `items[i]` (counted from the end when negative); fails the test when there is no such item. */
export function nth<T>(items: readonly T[], i: number): T {
  const item = items.at(i);
  assert.ok(item !== undefined, `expected an item at ${i}, there are ${items.length}`);
  return item;
}

/** `record[key]`; fails the test when the key is missing. */
export function must<T>(record: Readonly<Record<string, T>>, key: string): T {
  const value = record[key];
  assert.ok(value !== undefined, `no entry for ${key}`);
  return value;
}

export interface FakeWorkspace {
  id: string;
  projectId: string;
  projectDisplayName: string;
  metadata?: Record<string, unknown>;
}

/** A stand-in for Paseo's plugin server context and SDK, enough to drive the plugin. */
export function createHarness(initial: Partial<Settings>, claudeInitial: Partial<ClaudeSettings> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "av-test-"));
  writeFileSync(join(dir, "client-id"), CLIENT_ID + "\n", { mode: 0o600 });
  writeFileSync(join(dir, "client-secret"), CLIENT_SECRET + "\n", { mode: 0o600 });

  const hooks = new Map<string, Handler[]>();
  const rpcs = new Map<string, Handler>();
  const listeners = new Set<(state: any) => void>();
  let revision = 1;
  let state: any = {
    status: "ready",
    values: settingsSchema.parse({
      projectId: PROJECT_ID,
      clientIdFile: join(dir, "client-id"),
      clientSecretFile: join(dir, "client-secret"),
      proxyUrl: "http://vault.internal:17323",
      caFile: "/etc/agent-vault/ca.pem",
      ...initial,
    }),
    revision: String(revision),
  };

  const claudeListeners = new Set<(state: any) => void>();
  let claudeRevision = 1;
  let claudeState: any = { status: "ready", values: claudeSettingsSchema.parse(claudeInitial), revision: "1" };
  const notifications: Array<{ title: string; body: string; key?: string; open?: unknown }> = [];
  const sent: Array<{ id: string; text: string }> = [];
  /** Agents whose reload or send fails. */
  const failingAgents = new Set<string>();
  /** The model each agent runs with, as Paseo's snapshot of the agent reports it; none when not set. */
  const agentModels = new Map<string, string | null>();
  let usageSource: any = null;

  const workspaces = new Map<string, FakeWorkspace>();
  const reloaded: string[] = [];
  const metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          const ws = workspaces.get(id);
          return ws ? { ...ws, metadata: ws.metadata ?? {} } : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          metadataWrites.push({ id, patch });
          const ws = workspaces.get(id);
          if (ws) ws.metadata = { ...(ws.metadata ?? {}), ...patch };
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, model: agentModels.get(id) ?? null }, project: null }),
        reload: async () => {
          if (failingAgents.has(id)) throw new Error(`agent ${id} could not be reloaded`);
          reloaded.push(id);
          return null;
        },
        send: async (text: string) => {
          if (failingAgents.has(id)) throw new Error(`agent ${id} did not take the message`);
          sent.push({ id, text });
        },
      }),
    },
  };

  const server = {
    registerSettings: (definition: { id: string }) =>
      definition.id === "claude-accounts"
        ? {
            read: async () => claudeState,
            subscribe: (listener: (s: any) => void) => {
              claudeListeners.add(listener);
              return () => claudeListeners.delete(listener);
            },
          }
        : {
            read: async () => state,
            subscribe: (listener: (s: any) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
    notifications: {
      send: async (input: { title: string; body: string; key?: string; open?: unknown }) => {
        notifications.push(input);
        return { status: "sent", notificationId: String(notifications.length) };
      },
    },
    registerUsageSource: (source: any) => {
      usageSource = source;
    },
    addHook: (name: string, handler: Handler) => {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    handle: (contract: { name: string }, handler: Handler) => {
      rpcs.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;

  return {
    dir,
    server,
    paseo,
    workspaces,
    reloaded,
    sent,
    failingAgents,
    agentModels,
    notifications,
    usageSource: () => usageSource,
    metadataWrites,
    claudeSettings: () => claudeState.values as ClaudeSettings,
    setClaudeSettings(patch: Partial<ClaudeSettings>) {
      claudeRevision++;
      claudeState = {
        status: "ready",
        values: claudeSettingsSchema.parse({ ...claudeState.values, ...patch }),
        revision: String(claudeRevision),
      };
      for (const l of claudeListeners) l(claudeState);
    },
    settings: () => state.values as Settings,
    setSettings(patch: Partial<Settings>) {
      revision++;
      state = { status: "ready", values: settingsSchema.parse({ ...state.values, ...patch }), revision: String(revision) };
      for (const l of listeners) l(state);
    },
    hookCount: (name: string) => hooks.get(name)?.length ?? 0,
    async runHook(name: string, payload: any): Promise<any> {
      let result: any = undefined;
      for (const handler of hooks.get(name) ?? []) {
        const out = await handler(payload, { paseo, signal: new AbortController().signal });
        if (out !== undefined && payload.request) {
          payload = { ...payload, request: out };
          result = out;
        }
      }
      return result;
    },
    async rpc(name: string, input: any): Promise<any> {
      const handler = rpcs.get(name);
      if (!handler) throw new Error(`no rpc ${name}`);
      return handler(input, { paseo });
    },
  };
}

export const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

export function openRequest(over: Record<string, unknown> = {}) {
  return {
    agentId: "agent-1",
    workspaceId: "ws-a",
    provider: "codex",
    cwd: "/projects/a",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...over,
  };
}
