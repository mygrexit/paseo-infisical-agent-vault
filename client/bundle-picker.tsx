import { useMemo, useState } from "react";
import { View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import {
  bundleGroups,
  describeLeftOut,
  bundleOf,
  bundleState,
  describeSwitchOnClash,
  entryLabel,
  expandEntries,
  isBundleEntry,
  preferService,
  setSingleService,
  setWholeBundle,
  switchOnClash,
  type BundleGroup,
  type SwitchOnClash,
} from "../shared/assignment";
import { conflictsWith } from "../shared/hosts";
import { assignmentEntrySchema } from "../shared/settings";
import type { CatalogService } from "../shared/rpc";
import { count, CoverageBand, type Segment } from "./visuals";

function serviceHint(service: CatalogService): string {
  const parts = [service.type === "mcp" ? "MCP" : "HTTP"];
  if (service.hostPattern) parts.push(service.hostPattern);
  if (service.description) parts.push(service.description);
  return parts.join(" · ");
}

function names(list: readonly string[], max = 4): string {
  return list.length > max ? `${list.slice(0, max).join(", ")} and ${list.length - max} more` : list.join(", ");
}

/**
 * Services grouped by access bundle, one card each. The bar on the card's top edge fills with the share
 * of the bundle that is assigned, so a few single services never look like "nothing". The switch takes the whole bundle, which
 * also covers services added to it later; "Single services" opens the bundle to pick one by one.
 */
export function BundlePicker({
  services,
  entries,
  onChange,
  disabled,
  theme,
}: {
  services: readonly CatalogService[];
  entries: readonly string[];
  /**
   * Gets a function from the latest saved entries to the new ones, which may differ from `entries`
   * when another window saved meanwhile; resolves once the change is saved.
   */
  onChange(change: (entries: readonly string[]) => string[]): Promise<unknown> | void;
  disabled?: boolean;
  theme: PluginTheme;
}) {
  const toast = useToast();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => bundleGroups(services), [services]);
  const { services: reachedList, dropped, leftOut } = useMemo(
    () => expandEntries(entries, services),
    [entries, services],
  );
  const reached = useMemo(() => new Set(reachedList), [reachedList]);
  const chosen = useMemo(() => services.filter((s) => reached.has(s.name)), [services, reached]);

  if (services.length === 0 && dropped.length === 0) {
    return (
      <SettingsCard>
        <SettingsRow
          label="No services granted yet"
          hint="Grant this host's machine identity an access bundle in Infisical, then refresh the service list."
        />
      </SettingsCard>
    );
  }

  const toggleOpen = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const serviceSwitch = (key: string, service: CatalogService) => {
    const isOn = reached.has(service.name);
    const conflicts = isOn ? [] : conflictsWith(service, chosen);
    const through = entries.filter((e) => isBundleEntry(e) && service.bundles.includes(bundleOf(e))).map(bundleOf);
    return (
      <SettingsSwitch
        key={`${key}/${service.name}`}
        label={service.name}
        hint={
          conflicts[0]
            ? `Shares ${conflicts[0].keys.join(", ")} with ${conflicts.map((c) => c.b).join(", ")}; one session cannot hold both`
            : through.length > 0
              ? `Comes with the whole bundle ${through.join(", ")}. Switching it off picks the rest of that bundle one by one.`
              : serviceHint(service)
        }
        value={isOn}
        disabled={disabled || conflicts.length > 0}
        onValueChange={(value) => {
          // The switch was offered for the list on screen; the saved list may by now use a service
          // this one clashes with. Then the list stays as it is and the toast says why.
          let clash: SwitchOnClash | null = null;
          void Promise.resolve(
            onChange((latest) => {
              clash = value ? switchOnClash(latest, service.name, services) : null;
              return setSingleService(latest, service.name, value, services);
            }),
          ).then(() => {
            if (clash) toast.error(describeSwitchOnClash(clash));
          });
        }}
      />
    );
  };

  /** What "Use … instead" changes: single entries it removes and services then left out. */
  const preferHint = (name: string) => {
    const after = preferService(entries, name, services);
    const removed = entries.filter((e) => !isBundleEntry(e) && !after.includes(e));
    const before = new Set(leftOut.map((x) => x.service));
    const nowOut = [...new Set(expandEntries(after, services).leftOut.map((x) => x.service))].filter(
      (n) => !before.has(n),
    );
    return [
      `Takes ${name} as a single service`,
      removed.length > 0 ? `removes ${names(removed)} from this list` : "",
      nowOut.length > 0 ? `${names(nowOut)} ${nowOut.length === 1 ? "is" : "are"} then left out` : "",
    ]
      .filter(Boolean)
      .join("; ");
  };

  const card = (group: BundleGroup) => {
    const key = group.bundle ?? "";
    const { whole, on, total } = bundleState(group, entries, reached);
    const groupLeftOut = leftOut.filter((l) => l.bundle === group.bundle);
    const segments: Segment[] = group.services.map((s) =>
      reached.has(s.name) ? "on" : groupLeftOut.some((l) => l.service === s.name) ? "left-out" : "off",
    );

    if (group.bundle === null) {
      return (
        <SettingsCard key={key}>
          <View>
            <CoverageBand segments={segments} whole={false} theme={theme} />
            <SettingsRow
              label="Without a bundle"
              hint={on.length > 0 ? `${on.length} of ${total} assigned` : `${count(total, "service")}, none assigned`}
            />
          </View>
          {group.services.map((service) => serviceSwitch(key, service))}
        </SettingsCard>
      );
    }

    const bundle = group.bundle;
    const isOpen = open.has(key);
    // What the whole bundle would leave out if it were switched on now.
    const preview = whole
      ? []
      : expandEntries(setWholeBundle(entries, bundle, true, services), services).leftOut.filter(
          (l) => l.bundle === bundle,
        );
    const storable = assignmentEntrySchema.safeParse(`bundle:${bundle}`).success;
    const state = whole
      ? on.length < total
        ? `Whole bundle, ${on.length} of ${total} services usable`
        : `Whole bundle, also services added to it later`
      : on.length > 0
        ? `${on.length} of ${total}: ${names(on)}`
        : `Not assigned · ${count(total, "service")}: ${names(group.services.map((s) => s.name))}`;
    return (
      <SettingsCard key={key}>
        <View>
          <CoverageBand segments={segments} whole={whole} theme={theme} />
          <SettingsSwitch
            label={bundle}
            hint={[
              state,
              ...preview.map((l) => `Switching it on: ${describeLeftOut(l)}`),
              storable ? "" : "This bundle name cannot be stored; pick its services one by one.",
            ]
              .filter(Boolean)
              .join(" ")}
            error={groupLeftOut.length > 0 ? groupLeftOut.map(describeLeftOut).join(" ") : null}
            value={whole}
            disabled={disabled || (!whole && !storable)}
            onValueChange={(value) => onChange((latest) => setWholeBundle(latest, bundle, value, services))}
          />
        </View>
        {groupLeftOut.map((l) => (
          <SettingsAction
            key={`use-${l.service}`}
            label={`Use ${l.service} instead`}
            hint={preferHint(l.service)}
            actionLabel="Use"
            disabled={disabled}
            onPress={() =>
              onChange((latest) =>
                // Only while it is still left out in the saved list; another change may have solved it.
                expandEntries(latest, services).leftOut.some((x) => x.service === l.service)
                  ? preferService(latest, l.service, services)
                  : [...latest],
              )
            }
          />
        ))}
        <SettingsAction
          label="Single services"
          hint={isOpen ? undefined : whole ? "See what the bundle brings, or pick parts of it" : "Pick services one by one"}
          actionLabel={isOpen ? "Hide" : "Choose"}
          onPress={() => toggleOpen(key)}
        />
        {isOpen ? group.services.map((service) => serviceSwitch(key, service)) : null}
      </SettingsCard>
    );
  };

  return (
    <>
      {groups.map(card)}
      {dropped.length > 0 ? (
        <SettingsCard>
          {dropped.map((entry) => (
            <SettingsSwitch
              key={`dropped-${entry}`}
              label={entryLabel(entry)}
              hint="No longer granted to this host's identity, or renamed in Infisical. New sessions leave it out."
              error="Not granted any more"
              value
              disabled={disabled}
              onValueChange={(value) => {
                if (!value) onChange((latest) => latest.filter((e) => e !== entry));
              }}
            />
          ))}
        </SettingsCard>
      ) : null}
    </>
  );
}
