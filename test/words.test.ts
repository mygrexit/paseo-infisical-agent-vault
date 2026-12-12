// The words of the Claude accounts texts (docs/claude-accounts.md, "Words"): every string the page, the usage
// cards and the notifications show is read from its file and checked. Identifiers such as the setting `probe` are
// no strings and stay as they are. This file names the avoided words on purpose and is not read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const FILES = ["shared/claude-texts.ts", "client/claude-view.ts", "client/claude-screen.tsx", "client/overview.tsx"];

const AVOID: { say: string; pattern: RegExp }[] = [
  { say: "account", pattern: /\b(?:profiles?|seats?)\b/i },
  { say: "limit", pattern: /\b(?:quotas?|rate[- ]?limit(?:s|ed)?|throttl\w*)\b/i },
  { say: "check", pattern: /\b(?:prob(?:e|es|ed|ing)|ping(?:s|ed)?|poll(?:s|ed|ing)?)\b/i },
  { say: "share used", pattern: /\butili[sz]ation\b/i },
  { say: "move, switch", pattern: /\b(?:failover|overrid(?:e|es|den))\b/i },
  { say: "free again", pattern: /\b(?:reset window|cooldown)\b/i },
];

/** The string literals and template texts of a file, with the line each starts on. */
function strings(file: string): { line: number; text: string }[] {
  const source = readFileSync(join(ROOT, file), "utf8");
  const found: { line: number; text: string }[] = [];
  for (const match of source.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)) {
    const line = source.slice(0, match.index).split("\n").length;
    found.push({ line, text: match[0] });
  }
  return found;
}

test("the files hold the texts this test reads", () => {
  for (const file of FILES) assert.ok(strings(file).length > 10, file);
});

for (const { say, pattern } of AVOID) {
  test(`the Claude accounts texts say "${say}"`, () => {
    const uses = FILES.flatMap((file) => strings(file).filter((s) => pattern.test(s.text)).map((s) => `${file}:${s.line}: ${s.text}`));
    assert.deepEqual(uses, []);
  });
}
