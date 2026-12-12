// The page's pills and meters (client/colors.ts), drawn as the Switchboard plugin draws them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { darkTheme, luminance, meterColor, pillColors, type Colors, type Tone } from "../client/colors";

const LIGHT: Colors = {
  surface0: "#ffffff",
  surface1: "#f7f7f7",
  surface2: "#eeeeee",
  border: "#dddddd",
  foreground: "#111111",
  foregroundMuted: "#666666",
  accent: "#2f6feb",
  accentForeground: "#ffffff",
  statusSuccess: "#3e704a",
  statusWarning: "#7b5d39",
  statusDanger: "#9d433b",
};

// Paseo's default dark theme (0.18.2 and 0.20.3, `styles/theme.ts`).
const PASEO_DARK: Colors = {
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  border: "#252B2A",
  foreground: "#FAFAFA",
  foregroundMuted: "#A1A5A4",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#6cb17b",
  statusWarning: "#c09664",
  statusDanger: "#d8847b",
};

test("a status pill: its status colour on a tint of it, no visible border, and an icon of its own", () => {
  assert.deepEqual(pillColors("success", LIGHT), { text: "#3e704a", fill: "#3e704a1f", border: "transparent", icon: "CircleCheck" });
  assert.deepEqual(pillColors("warning", LIGHT), { text: "#7b5d39", fill: "#7b5d391f", border: "transparent", icon: "CircleAlert" });
  assert.deepEqual(pillColors("danger", LIGHT), { text: "#9d433b", fill: "#9d433b1f", border: "transparent", icon: "CircleX" });
});

test("in a dark theme the tint is stronger", () => {
  assert.equal(darkTheme(PASEO_DARK), true);
  assert.equal(darkTheme(LIGHT), false);
  assert.deepEqual(pillColors("success", PASEO_DARK), { text: "#6cb17b", fill: "#6cb17b29", border: "transparent", icon: "CircleCheck" });
});

test("muted, pending and active pills sit on the raised surface with a border, each with its own icon", () => {
  assert.deepEqual(pillColors("muted", LIGHT), { text: "#666666", fill: "#eeeeee", border: "#dddddd", icon: "CircleDashed" });
  assert.deepEqual(pillColors("pending", LIGHT), { text: "#7b5d39", fill: "#eeeeee", border: "#dddddd", icon: "CircleDotDashed" });
  assert.deepEqual(pillColors("active", LIGHT), { text: "#111111", fill: "#eeeeee", border: "#dddddd", icon: "Activity" });
});

test("a status colour that is no six-digit hex colour gets no tint", () => {
  assert.deepEqual(pillColors("success", { ...LIGHT, statusSuccess: "rgb(62, 112, 74)" }), {
    text: "rgb(62, 112, 74)",
    fill: "#eeeeee",
    border: "#dddddd",
    icon: "CircleCheck",
  });
});

test("every tone has an icon of its own, so colour is never the only signal", () => {
  const tones: Tone[] = ["success", "warning", "danger", "muted", "pending", "active"];
  const icons = new Set(tones.map((tone) => pillColors(tone, PASEO_DARK).icon));
  assert.equal(icons.size, tones.length);
});

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const over = (fill: string, base: string) => {
  const alpha = fill.length === 9 ? parseInt(fill.slice(7), 16) / 255 : 1;
  const [f, b] = [rgb(fill), rgb(base)];
  const mixed = f.map((c, i) => Math.round(alpha * c + (1 - alpha) * b[i]!));
  return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
};
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const pillContrast = (tone: Tone) => {
  const pill = pillColors(tone, PASEO_DARK);
  return ratio(pill.text, over(pill.fill, PASEO_DARK.surface1));
};

test("in Paseo's dark theme every pill is at least as readable as Paseo's own weakest status badge", () => {
  const floor = Math.min(pillContrast("success"), pillContrast("warning"), pillContrast("danger"));
  for (const tone of ["active", "muted", "pending"] as const) {
    assert.ok(pillContrast(tone) >= floor, `${tone} ${pillContrast(tone).toFixed(2)}:1, floor ${floor.toFixed(2)}:1`);
  }
});

test("in Paseo's dark theme a meter's fill stands out from its track at 3:1 or more (WCAG non-text contrast)", () => {
  for (const tone of ["ok", "warning", "danger", "default"] as const) {
    const contrast = ratio(meterColor(tone, PASEO_DARK), PASEO_DARK.surface2);
    assert.ok(contrast >= 3, `${tone} ${contrast.toFixed(2)}:1`);
  }
});
