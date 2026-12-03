import { Children, isValidElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";

export type Tone = "success" | "warning" | "danger" | "muted";

function toneColor(tone: Tone, theme: PluginTheme): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "muted":
      return theme.colors.foregroundMuted;
  }
}

/** A short state word with a dot, on the neutral pill shell Paseo uses for status. */
export function StatusPill({ tone, label, theme }: { tone: Tone; label: string; theme: PluginTheme }) {
  const color = toneColor(tone, theme);
  return (
    <View
      accessible
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        borderRadius: 9999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 8,
        paddingVertical: 3,
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      <Text style={{ color, fontSize: 12 }}>{label}</Text>
    </View>
  );
}

export type Segment = "on" | "off" | "left-out";

/**
 * The bar along a bundle card's top edge, filled from the left like a meter: 2 of 9 services fill
 * 2/9 of it, a whole bundle fills all of it. A service the session leaves out follows in the warning
 * color. With nothing assigned the bar stays empty.
 */
export function CoverageBand({
  segments,
  whole,
  theme,
}: {
  segments: readonly Segment[];
  whole: boolean;
  theme: PluginTheme;
}) {
  const hidden = { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const };
  // The same height in every state, so switching a bundle does not move the card's rows.
  const height = 3;
  const on = segments.filter((s) => s === "on").length;
  const out = segments.filter((s) => s === "left-out").length;
  if (whole && out === 0) return <View {...hidden} style={{ height, backgroundColor: theme.colors.accent }} />;
  return (
    <View {...hidden} style={{ height, flexDirection: "row" }}>
      <View style={{ flex: on, backgroundColor: theme.colors.accent }} />
      <View style={{ flex: out, backgroundColor: theme.colors.statusWarning }} />
      <View style={{ flex: Math.max(segments.length - on - out, 0) }} />
    </View>
  );
}

/** "1 service", "9 services". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * A settings card outlined in the danger color, for state that is lost unless the user acts, such
 * as unsaved changes. Rows inside get the same dividers as in a settings card.
 */
export function AttentionCard({
  theme,
  tone = "danger",
  children,
}: {
  theme: PluginTheme;
  /** "neutral" draws it like a settings card, so a card that switches tone keeps its size. */
  tone?: "danger" | "neutral";
  children: ReactNode;
}) {
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: tone === "danger" ? theme.colors.statusDanger : theme.colors.border,
        borderRadius: 8,
        overflow: "hidden",
        backgroundColor: theme.colors.surface1,
      }}
    >
      {Children.toArray(children).map((child, index) => (
        <View
          key={isValidElement(child) && child.key !== null ? child.key : index}
          style={index ? { borderTopWidth: 1, borderTopColor: theme.colors.border } : undefined}
        >
          {child}
        </View>
      ))}
    </View>
  );
}
