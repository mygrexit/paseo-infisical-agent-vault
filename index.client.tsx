import type { PluginClientContext, PluginSurfaceProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { VaultBadge } from "./client/badge";
import { ClaudeScreen } from "./client/claude-screen";
import { NavProvider, SETTINGS_TABS, type Nav, type TabId } from "./client/nav";
import { Overview } from "./client/overview";
import { VaultPanel } from "./client/panel";
import { SettingsScreen } from "./client/settings-screen";

const TAB_SCREENS: Record<TabId, (props: PluginSurfaceProps) => React.JSX.Element> = {
  settings: Overview,
  vault: SettingsScreen,
  claude: ClaudeScreen,
};

export default function contribute(client: PluginClientContext) {
  // Paseo gives settings screens no navigation, so the tabs get the client's.
  const nav: Nav = { openTab: (id) => client.openSettings(id) };
  const removers = SETTINGS_TABS.map(({ id, title, icon }) => {
    const Screen = TAB_SCREENS[id];
    return client.addSettingsScreen({
      id,
      title,
      icon,
      Component: (props: PluginSurfaceProps) => (
        <NavProvider value={nav}>
          <Screen {...props} />
        </NavProvider>
      ),
    });
  });
  removers.push(
    client.addWorkspacePanel({
      id: "services",
      title: "Agent Vault",
      icon: "KeyRound",
      locations: ["workspace", "explorer"],
      Component: (props: PluginWorkspacePanelProps) => (
        <VaultPanel {...props} openSettings={() => client.openSettings("vault")} />
      ),
    }),
  );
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
