import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { catalogRpc } from "../shared/rpc";
import { claudeSettingsDefinition, DEFAULT_CLAUDE_SETTINGS } from "../shared/claude-settings";
import { claudeTiles, type OverviewTileView } from "./claude-view";
import { useClaudeStatus } from "./claude-screen";
import { CATALOG_KEY, CLAUDE_STATUS_KEY } from "./keys";
import { deviceSettings, SETTINGS_TABS, useNav, type TabId } from "./nav";
import { headline } from "./settings-screen";
import { Prose, Tile } from "./visuals";

const ICONS: Record<OverviewTileView["id"], string> = {
  vault: "KeyRound",
  claude: "Users",
  switching: "ArrowLeftRight",
};

const TARGETS: Record<OverviewTileView["id"], TabId> = {
  vault: "vault",
  claude: "claude",
  switching: "claude",
};

/** The welcome, once per device until hidden. */
function Intro({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const device = useSettings(deviceSettings);
  if (device.status !== "ready" || !device.values || device.values.introDone) return null;
  const values = device.values;
  return (
    <SettingsCard>
      <Prose
        title="Welcome"
        lines={[
          "This plugin gives your agents what they need to work without seeing any secret: sessions for the services of Agent Vault, and the Claude account each agent uses.",
          "The tiles below show how each part is doing. Press one to open where it is set.",
        ]}
        theme={theme}
      />
      <SettingsAction
        label="Shown once on this device"
        actionLabel="Got it"
        disabled={device.saving}
        onPress={() => void device.save({ ...values, introDone: true }, device.revision!)}
      />
    </SettingsCard>
  );
}

/** The overview tab: the welcome, then one tile per part, each a pill and one short line; and Check again. */
export function Overview({ theme }: PluginSurfaceProps) {
  const nav = useNav();
  const queryClient = useQueryClient();
  const getCatalog = useRpc(catalogRpc);
  const catalog = useQuery({ queryKey: CATALOG_KEY, queryFn: () => getCatalog({}) });
  const claude = useSettings(claudeSettingsDefinition);
  const status = useClaudeStatus();
  const head = headline(catalog.data, catalog.isError ? (catalog.error as Error) : null);
  const vault: OverviewTileView = {
    id: "vault",
    title: "Sessions for agents",
    // The setup hint points at the sections of the Agent Vault tab, which the overview does not show.
    line: head.tone === "warning" ? "Not set up yet. The Agent Vault tab goes through it step by step." : `${head.label}. ${head.hint}`,
    tone: head.tone,
    pill: head.pill,
  };
  const settings = claude.status === "ready" && claude.values ? claude.values : DEFAULT_CLAUDE_SETTINGS;
  const tiles = [vault, ...claudeTiles(settings, status.data ?? null, status.data?.now ?? Date.now())];
  return (
    <>
      <Intro theme={theme} />
      <SettingsSection title="Overview">
        <View style={{ gap: 8 }}>
          {tiles.map((tile) => (
            <Tile
              key={tile.id}
              theme={theme}
              icon={ICONS[tile.id]}
              title={tile.title}
              line={tile.line}
              tone={tile.tone}
              pill={tile.pill}
              hint={`Opens the ${SETTINGS_TABS.find((tab) => tab.id === TARGETS[tile.id])!.title} tab`}
              onPress={() => nav.openTab(TARGETS[tile.id])}
            />
          ))}
        </View>
        <SettingsCard>
          <SettingsAction
            label="Read the state again"
            actionLabel="Check again"
            onPress={() => {
              void queryClient.invalidateQueries({ queryKey: CATALOG_KEY });
              void queryClient.invalidateQueries({ queryKey: CLAUDE_STATUS_KEY });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
