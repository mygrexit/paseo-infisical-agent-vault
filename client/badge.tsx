import { useWorkspace, type PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { entryLabel } from "../shared/assignment";
import { assignedServices, type Settings } from "../shared/settings";
import { useVaultSettings } from "./settings-store";

/**
 * Shows how many entries (whole bundles and single services) the workspace's project is assigned.
 * Reads only the saved settings.
 */
export function VaultBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const projectId = useWorkspace(workspaceId, (w) => w.projectId);
  const settings = useVaultSettings();
  if (!projectId || settings.status !== "ready") return null;
  const services = assignedServices(settings.values as Settings, projectId);
  if (services.length === 0) return null;
  return (
    <WorkspaceRowBadge
      icon="KeyRound"
      label={String(services.length)}
      tone="info"
      accessibilityLabel={`Agent Vault: ${services.map(entryLabel).join(", ")}`}
    />
  );
}
