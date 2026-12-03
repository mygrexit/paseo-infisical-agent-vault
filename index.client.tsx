import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { VaultBadge } from "./client/badge";
import { VaultPanel } from "./client/panel";
import { SettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSettingsScreen({ id: "settings", title: "Agent Vault", icon: "KeyRound", Component: SettingsScreen }),
    client.addWorkspacePanel({
      id: "services",
      title: "Agent Vault",
      icon: "KeyRound",
      locations: ["workspace", "explorer"],
      Component: (props: PluginWorkspacePanelProps) => (
        <VaultPanel {...props} openSettings={() => client.openSettings("settings")} />
      ),
    }),
  ];
  // Apps older than this API have no row badges.
  if (client.addWorkspaceRowBadgeItem) {
    removers.push(
      client.addWorkspaceRowBadgeItem({ id: "services", title: "Agent Vault services", icon: "KeyRound", Component: VaultBadge }),
    );
  }
  return () => {
    for (const remove of removers) remove();
  };
}
