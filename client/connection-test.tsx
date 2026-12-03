import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow } from "@getpaseo/plugin/client/ui";
import { testConnectionRpc, type ConnectionTestResult } from "../shared/rpc";
import { CATALOG_KEY } from "./keys";

const TEST_KEY = ["agent-vault", "connection-test"];

/** Runs the server's connection test; the last result is shared between screens. */
export function useConnectionTest() {
  const queryClient = useQueryClient();
  const invoke = useRpc(testConnectionRpc);
  const [running, setRunning] = useState(false);
  const last = useQuery<ConnectionTestResult | null>({
    queryKey: TEST_KEY,
    queryFn: () => null,
    staleTime: Infinity,
    enabled: false,
    initialData: null,
  });

  const run = useCallback(async (): Promise<ConnectionTestResult | null> => {
    setRunning(true);
    try {
      const result = await invoke({});
      queryClient.setQueryData(TEST_KEY, result);
      if (result.ok) void queryClient.invalidateQueries({ queryKey: CATALOG_KEY });
      return result;
    } catch (error) {
      const failed: ConnectionTestResult = {
        ok: false,
        ranAt: new Date().toISOString(),
        steps: [{ id: "run", label: "Test", status: "failed", detail: (error as Error).message }],
      };
      queryClient.setQueryData(TEST_KEY, failed);
      return failed;
    } finally {
      setRunning(false);
    }
  }, [invoke, queryClient]);

  return { run, running, result: last.data ?? null };
}

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { timeStyle: "short" });
}

/**
 * The test as rows for the caller's card: the Test button, then one line per step of the last run.
 * Returned as a list, so the card draws its dividers between them.
 */
export function connectionTestRows(test: ReturnType<typeof useConnectionTest>, unsaved = false) {
  const { result, running, run } = test;
  const about = "One login and a test session that is revoked right away";
  return [
    <SettingsAction
      key="test"
      label="Test the connection"
      hint={
        unsaved
          ? "Save or discard your changes first; the test checks the saved settings"
          : running
            ? "Checking the saved settings..."
            : result
              ? `${result.ok ? "Passed" : "Failed"} at ${time(result.ranAt)}. ${about}.`
              : about
      }
      actionLabel={running ? "Testing..." : "Test"}
      disabled={running || unsaved}
      onPress={() => void run()}
    />,
    ...(result && !running
      ? result.steps.map((step) => (
          <SettingsRow
            key={`step-${step.id}`}
            label={`${step.status === "ok" ? "✓" : step.status === "failed" ? "✗" : "–"}  ${step.label}`}
            hint={step.status === "skipped" ? "Not checked" : step.status === "ok" ? (step.detail ?? undefined) : undefined}
            error={step.status === "failed" ? step.detail : null}
          />
        ))
      : []),
  ];
}
