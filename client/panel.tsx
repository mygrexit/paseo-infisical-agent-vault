import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRpc,
  useWorkspace,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { catalogRpc, restartRpc, revokeRpc, statusRpc, trustRpc, type ProjectStatus } from "../shared/rpc";
import { entryLabel } from "../shared/assignment";
import { UNTRUSTED_KEY, type Settings } from "../shared/settings";
import { CATALOG_KEY, statusKey } from "./keys";
import { ProjectServicesEditor } from "./project-services";
import { useSettingsUpdater, useVaultSettings } from "./settings-store";
import { StatusPill, type Tone } from "./visuals";

function formatTime(iso: string | null): string {
  if (!iso) return "no expiry";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function sessionLine(status: ProjectStatus | undefined): string {
  if (!status) return "Loading...";
  if (status.assigned.length === 0) return "No services assigned, so launches get no session";
  if (status.session) return `Valid until ${formatTime(status.session.expiresAt)} for ${status.session.services.join(", ")}`;
  return "The next agent or terminal start fetches one";
}

function sessionPill(status: ProjectStatus | undefined, untrusted: boolean): { tone: Tone; label: string } {
  if (untrusted) return { tone: "warning", label: "Blocked" };
  if (!status) return { tone: "muted", label: "Checking" };
  if (status.assigned.length === 0) return { tone: "muted", label: "No services" };
  // A failed renewal leaves the current session running; that is a warning, not a failure.
  if (status.session) return status.lastError ? { tone: "warning", label: "Active" } : { tone: "success", label: "Active" };
  if (status.lastError) return { tone: "danger", label: "Error" };
  return { tone: "muted", label: "Not started" };
}

export function VaultPanel({ workspaceId, theme, layout, openSettings }: PluginWorkspacePanelProps & { openSettings(): void }) {
  const project = useWorkspace(workspaceId, (w) => ({
    id: w.projectId,
    name: w.projectDisplayName,
    untrusted: w.metadata[UNTRUSTED_KEY] === true,
  }));
  const settings = useVaultSettings();
  const update = useSettingsUpdater(settings);
  const toast = useToast();
  const queryClient = useQueryClient();
  const getCatalog = useRpc(catalogRpc);
  const getStatus = useRpc(statusRpc);
  const revoke = useRpc(revokeRpc);
  const restart = useRpc(restartRpc);
  const trust = useRpc(trustRpc);
  const [busy, setBusy] = useState(false);

  const catalog = useQuery({ queryKey: CATALOG_KEY, queryFn: () => getCatalog({}), refetchInterval: 60_000 });
  const projectId = project?.id ?? "";
  const status = useQuery({
    queryKey: [...statusKey(projectId), workspaceId],
    queryFn: () => getStatus({ projectId, workspaceId }),
    enabled: !!projectId,
    refetchInterval: 15_000,
  });

  const values = settings.status === "ready" ? (settings.values as Settings) : null;

  const refreshStatus = useCallback(
    () => queryClient.invalidateQueries({ queryKey: statusKey(projectId) }),
    [queryClient, projectId],
  );

  const doTrust = useCallback(async () => {
    setBusy(true);
    try {
      await trust({ workspaceId });
      toast.show("This workspace can get sessions again", { variant: "success" });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
      void refreshStatus();
    }
  }, [trust, workspaceId, toast, refreshStatus]);

  const doRevoke = useCallback(async () => {
    setBusy(true);
    try {
      const r = await revoke({ projectId });
      toast.show(r.failed ? `Revoked ${r.revoked}, ${r.failed} failed` : `Revoked ${r.revoked} session(s)`, {
        variant: r.failed ? "warning" : "success",
      });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
      void refreshStatus();
    }
  }, [revoke, projectId, toast, refreshStatus]);

  const doRestart = useCallback(async () => {
    setBusy(true);
    try {
      const r = await restart({ projectId });
      toast.show(r.failed ? `Reopened ${r.reloaded} agent(s), ${r.failed} failed` : `Reopened ${r.reloaded} agent(s)`, {
        variant: r.failed ? "warning" : "success",
      });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
      void refreshStatus();
    }
  }, [restart, projectId, toast, refreshStatus]);

  if (!project) return <Loading />;
  if (settings.status === "loading") return <Loading />;

  const s = status.data;
  // The metadata, or the plugin's own record when the metadata write failed.
  const untrusted = project.untrusted || s?.untrusted === true;
  const problems = catalog.data?.configProblems ?? [];
  const padding = layout.compact ? 16 : 24;

  return (
    <ScrollView contentContainerStyle={{ padding, gap: 16 }}>
      <SettingsSection title={project.name}>
        {problems.length > 0 ? (
          <SettingsCard>
            <SettingsAction
              label="Not set up on this host"
              hint={problems.join(" · ")}
              actionLabel="Open settings"
              onPress={openSettings}
            />
          </SettingsCard>
        ) : null}
        {untrusted ? (
          <SettingsCard>
            <SettingsAction
              label="Untrusted workspace"
              hint="Paseo created this workspace from a fork's change request, so its agents and terminals get no session. Allow it only after you checked the code."
              actionLabel="Allow sessions"
              disabled={busy}
              onPress={doTrust}
            />
          </SettingsCard>
        ) : null}
        <SettingsCard>
          <SettingsRow label="Session" hint={sessionLine(s)}>
            <StatusPill {...sessionPill(s, untrusted)} theme={theme} />
          </SettingsRow>
          {s && s.liveSessions > 1 ? (
            <SettingsRow
              label="Older sessions"
              hint={`${s.liveSessions - 1} older session(s) stay valid until they expire. Revoking ends all of them.`}
            />
          ) : null}
          {s?.lastError ? (
            <SettingsRow label="Last error" error={s.lastError.message} hint={formatTime(s.lastError.at)} />
          ) : null}
          {s && s.dropped.length > 0 ? (
            <SettingsRow
              label="Not granted any more"
              error={s.dropped.map(entryLabel).join(", ")}
              hint="These assigned services are left out of new sessions."
            />
          ) : null}
          {s && s.conflicts.length > 0 ? (
            <SettingsRow label="Conflict" error={s.conflicts.join(" ")} />
          ) : null}
        </SettingsCard>
        {s?.restartNeeded ? (
          <SettingsCard>
            <SettingsAction
              label="Restart needed"
              hint={`Since ${s.restartNeeded.reason}, ${s.restartNeeded.agents} agent(s) of this project have no access. ${s.restartNeeded.terminals > 0 ? `${s.restartNeeded.terminals} terminal(s) were started with an ended session; reopen any that are still open. ` : ""}Reopening an agent interrupts a running step.`}
              actionLabel={s.restartNeeded.agents > 0 ? "Reopen agents" : "Dismiss"}
              disabled={busy}
              onPress={doRestart}
            />
          </SettingsCard>
        ) : null}
      </SettingsSection>

      {!values ? (
        <SettingsSection title="Assignment">
          <SettingsCard>
            <SettingsAction
              label="The settings cannot be read"
              hint={"error" in settings ? String(settings.error) : "Fix or reset them in the plugin settings"}
              error={settings.status === "invalid" ? "Invalid settings" : "Not available"}
              actionLabel="Open settings"
              onPress={openSettings}
            />
          </SettingsCard>
        </SettingsSection>
      ) : catalog.isLoading ? (
        <Loading />
      ) : (
        <ProjectServicesEditor
          projectId={projectId}
          values={values}
          update={update}
          services={catalog.data?.services ?? []}
          catalogError={
            catalog.data?.error ??
            (catalog.isError
              ? (catalog.error as Error).message
              : catalog.data && !catalog.data.fetchedAt
                ? "The service list has not been read yet; refresh it below"
                : null)
          }
          theme={theme}
          disabled={busy}
          onBusyChange={setBusy}
        />
      )}

      <SettingsSection title="Sessions">
        <SettingsCard>
          <SettingsAction
            label="Revoke all sessions of this project"
            hint="Ends access for running agents and terminals of this project"
            actionLabel="Revoke"
            disabled={busy || !s || s.liveSessions === 0}
            onPress={doRevoke}
          />
          <SettingsAction
            label="Service list"
            hint={catalog.data?.fetchedAt ? `Read ${formatTime(catalog.data.fetchedAt)}` : undefined}
            actionLabel="Refresh"
            disabled={busy}
            onPress={() =>
              void getCatalog({ refresh: true }).then((data) => queryClient.setQueryData(CATALOG_KEY, data))
            }
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
