import type { PluginTheme } from "@getpaseo/plugin";

/**
 * The colours of status pills and meters, from Paseo's theme only, as Paseo's own status badges
 * are drawn; the same as the Switchboard plugin's, so the two read alike. Pure, for the tests.
 */

/**
 * A pill's colour family: `success`, `warning` and `danger` in their status colour on a tint of it;
 * `muted` (off, waiting, unknown), `pending` (begun, not finished) and `active` (at work) on the
 * raised surface with a border.
 */
export type Tone = "success" | "warning" | "danger" | "muted" | "pending" | "active";

export type Colors = PluginTheme["colors"];

const TONE_ICONS: Record<Tone, string> = {
  success: "CircleCheck",
  warning: "CircleAlert",
  danger: "CircleX",
  muted: "CircleDashed",
  pending: "CircleDotDashed",
  active: "Activity",
};

const HEX = /^#[0-9a-fA-F]{6}$/;

function rgb(hex: string): number[] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

/** Relative luminance (WCAG) of a six-digit hex colour. */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** Whether the theme is dark, told by its base surface; a colour that is no hex counts as light. */
export function darkTheme(colors: Colors): boolean {
  return HEX.test(colors.surface0) && luminance(colors.surface0) < 0.2;
}

/** The colours and icon of a pill of `tone`. */
export function pillColors(tone: Tone, colors: Colors): { text: string; fill: string; border: string; icon: string } {
  const icon = TONE_ICONS[tone];
  const shell = { fill: colors.surface2, border: colors.border, icon };
  if (tone === "muted") return { text: colors.foregroundMuted, ...shell };
  // Paseo's accent is too dark for text in its dark theme, and plugins get no brighter one.
  if (tone === "active") return { text: colors.foreground, ...shell };
  if (tone === "pending") return { text: colors.statusWarning, ...shell };
  const text = { success: colors.statusSuccess, warning: colors.statusWarning, danger: colors.statusDanger }[tone];
  if (!HEX.test(text)) return { text, ...shell };
  return { text, fill: `${text}${darkTheme(colors) ? "29" : "1f"}`, border: "transparent", icon };
}

/** The fill of a meter whose share has `tone`: the status colour, or the muted text colour while unknown. */
export function meterColor(tone: "ok" | "warning" | "danger" | "default", colors: Colors): string {
  if (tone === "ok") return colors.statusSuccess;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "danger") return colors.statusDanger;
  return colors.foregroundMuted;
}
