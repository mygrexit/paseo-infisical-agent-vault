import { Children, isValidElement, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { meterColor, pillColors, type Tone } from "./colors";

export type { Tone };

/**
 * The plugin's own pieces of a settings page, drawn like the Switchboard plugin's (spacing, type
 * scale, pills) so the two read as one. Paseo's type scale and row padding are not part of
 * `PluginTheme`.
 */
const ROW_PADDING = 16;
const NOTICE_PADDING = 12;
const SMALL = 12;
const BASE = 14;
const SMALL_LINE = 18;
const BASE_LINE = 20;

/**
 * A short state word with an icon on a pill, coloured as Paseo's status badges. The word and the
 * icon carry the state, so colour is never the only signal.
 */
export function StatusPill({ tone, label, theme }: { tone: Tone; label: string; theme: PluginTheme }) {
  const colors = pillColors(tone, theme.colors);
  return (
    <View
      accessible
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        borderRadius: 9999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.fill,
        paddingHorizontal: 8,
        paddingVertical: 3,
      }}
    >
      <Icon name={colors.icon} size={SMALL} color={colors.text} />
      <Text style={{ color: colors.text, fontSize: SMALL }}>{label}</Text>
    </View>
  );
}

/**
 * A line inside a card that asks or warns, with an icon before it: in the warning colour, or the
 * danger colour for something that stops agents from working.
 */
export function Notice({ text, theme, tone = "warning" }: { text: string; theme: PluginTheme; tone?: "warning" | "danger" }) {
  const { text: color, icon } = pillColors(tone, theme.colors);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: ROW_PADDING, paddingVertical: NOTICE_PADDING }}>
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={BASE} color={color} />
      </View>
      <Text style={{ flex: 1, color, fontSize: SMALL, lineHeight: SMALL_LINE }}>{text}</Text>
    </View>
  );
}

/**
 * Sentences inside a card, padded as a settings row. Without a title they are the card's main
 * text; with one, the title reads as a row title and the sentences as muted text under it.
 */
export function Prose({ title, lines, theme, children }: { title?: string; lines: readonly string[]; theme: PluginTheme; children?: ReactNode }) {
  const body = { color: title === undefined ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: BASE, lineHeight: BASE_LINE };
  return (
    <View style={{ padding: ROW_PADDING, gap: 8 }}>
      {title === undefined ? null : <Text style={{ color: theme.colors.foreground, fontSize: BASE, fontWeight: "600" }}>{title}</Text>}
      {lines.map((line, index) => (
        <Text key={index} style={body}>
          {line}
        </Text>
      ))}
      {children}
    </View>
  );
}

/** More explanation behind a button, folded by default. */
export function LearnMore({
  theme,
  more = "Learn more",
  less = "Show less",
  children,
}: {
  theme: PluginTheme;
  more?: string;
  less?: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        onPress={() => setShown(!shown)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: ROW_PADDING,
          paddingVertical: NOTICE_PADDING,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <Icon name={shown ? "ChevronUp" : "ChevronDown"} size={BASE} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: SMALL, fontWeight: "600" }}>{shown ? less : more}</Text>
      </Pressable>
      {shown
        ? Children.toArray(children).map((child, index) => (
            <View
              key={isValidElement(child) && child.key !== null ? child.key : index}
              style={{ borderTopWidth: 1, borderTopColor: theme.colors.border }}
            >
              {child}
            </View>
          ))
        : null}
    </View>
  );
}

/**
 * One task on the overview as a card that can be pressed: its icon and title, one short line, a
 * status pill and a chevron, since pressing it opens the tab where it is set.
 */
export function Tile({
  theme,
  icon,
  title,
  line,
  tone,
  pill,
  hint,
  onPress,
}: {
  theme: PluginTheme;
  icon: string;
  title: string;
  line: string;
  tone: Tone;
  pill: string;
  hint: string;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}: ${pill}. ${line}`}
      accessibilityHint={hint}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        padding: ROW_PADDING,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
      })}
    >
      <Icon name={icon} size={20} color={theme.colors.foreground} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: BASE, fontWeight: "600" }}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: SMALL, lineHeight: SMALL_LINE }}>{line}</Text>
      </View>
      <StatusPill tone={tone} label={pill} theme={theme} />
      <Icon name="ChevronRight" size={BASE} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/**
 * A limit as a row: its name, a bar filled to the share used, and a line under it (reset, how
 * long it lasts). The percent and the line say it in words, so the bar is never the only signal.
 */
export function Meter({
  label,
  percent,
  line,
  tone,
  theme,
}: {
  label: string;
  percent: number;
  line: string;
  tone: "ok" | "warning" | "danger" | "default";
  theme: PluginTheme;
}) {
  const shown = Math.max(0, Math.min(100, percent));
  return (
    <View
      accessible
      accessibilityLabel={`${label}: ${Math.round(percent)} percent used. ${line}`}
      style={{ paddingHorizontal: ROW_PADDING, paddingVertical: 10, gap: 6 }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: BASE }}>{label}</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: BASE, fontWeight: "600" }}>{Math.round(percent)} %</Text>
      </View>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
        <View style={{ width: `${shown}%`, height: 6, backgroundColor: meterColor(tone, theme.colors) }} />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: SMALL, lineHeight: SMALL_LINE }}>{line}</Text>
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
 * as unsaved changes, or in the warning color for something that needs a look. Rows inside get the
 * same dividers as in a settings card.
 */
export function AttentionCard({
  theme,
  tone = "danger",
  children,
}: {
  theme: PluginTheme;
  /** "neutral" draws it like a settings card, so a card that switches tone keeps its size. */
  tone?: "danger" | "warning" | "neutral";
  children: ReactNode;
}) {
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: tone === "danger" ? theme.colors.statusDanger : tone === "warning" ? theme.colors.statusWarning : theme.colors.border,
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
