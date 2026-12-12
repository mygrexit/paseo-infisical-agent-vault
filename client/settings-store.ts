import { useCallback, useEffect, useRef } from "react";
import { useSettings, type SettingsState } from "@getpaseo/plugin/client";
import { settingsDefinition, type Settings } from "../shared/settings";

export type SettingsHandle = SettingsState<typeof settingsDefinition.schema>;

export function useVaultSettings(): SettingsHandle {
  return useSettings(settingsDefinition);
}

/** The parts of a settings document's state an update needs; any document. */
interface Updatable<Values> {
  status: string;
  values?: Values;
  revision?: string;
  save(values: Values, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

/**
 * Applies a change to a whole settings document. The document is written as a whole with a
 * revision; when another client saved first, this reloads and applies the change again.
 */
export function useSettingsUpdater<Values = Settings>(settings: Updatable<Values> | SettingsHandle) {
  const latest = useRef(settings);
  useEffect(() => {
    latest.current = settings;
  }, [settings]);

  return useCallback(async (change: (values: Values) => Values): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = latest.current as Updatable<Values>;
      if (current.status !== "ready" || current.revision === undefined) return false;
      const revision = current.revision;
      if (await current.save(change(current.values as Values), revision)) return true;
      await current.reload();
      // Wait until the reload shows up in a render.
      const started = Date.now();
      while (Date.now() - started < 2000) {
        const next = latest.current as Updatable<Values>;
        if (next.status === "ready" && next.revision !== revision) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return false;
  }, []);
}
