import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  afterDiscard,
  afterSave,
  applyDraft,
  changedFields,
  DRAFT_FIELDS,
  keptOf,
  restoreDraft,
  toDraft,
  withEdit,
  type Draft,
  type DraftState,
  type Field,
} from "../client/draft";
import { DEFAULT_SETTINGS } from "../shared/settings";

/*
 * The draft bookkeeping of the settings screen. The screen locks its inputs while a save runs, so a
 * draft only changes through these steps one at a time; they are checked over random sequences.
 * Values come from a small pool so that typing the saved value back happens often.
 */
const RUNS = { numRuns: Number(process.env.FC_RUNS ?? 300), seed: Number(process.env.FC_SEED ?? 42) };

const value = fc.constantFrom("", "a", "b", " a ");
const field = fc.constantFrom(...DRAFT_FIELDS);
const fields = fc.subarray([...DRAFT_FIELDS]);
const draft: fc.Arbitrary<Draft> = fc.record(
  Object.fromEntries(DRAFT_FIELDS.map((k) => [k, value])) as Record<Field, fc.Arbitrary<string>>,
);

type Step =
  | { kind: "edit"; key: Field; value: string }
  | { kind: "save"; fields: Field[] }
  | { kind: "discard"; fields: Field[] }
  | { kind: "elsewhere"; saved: Draft }
  | { kind: "reopen" };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("edit" as const), key: field, value }),
  fc.record({ kind: fc.constant("save" as const), fields }),
  fc.record({ kind: fc.constant("discard" as const), fields }),
  fc.record({ kind: fc.constant("elsewhere" as const), saved: draft }),
  fc.record({ kind: fc.constant("reopen" as const) }),
);

const without = (a: Field[], b: readonly Field[]) => a.filter((k) => !b.includes(k));

test("draft steps keep exactly the unsaved edits", () => {
  fc.assert(
    fc.property(draft, fc.array(step, { maxLength: 30 }), (initial, steps) => {
      let saved = initial;
      let state: DraftState | null = null;
      for (const s of steps) {
        const before = changedFields(state);
        let next: DraftState | null = state;
        if (s.kind === "edit") {
          next = withEdit(state, saved, s.key, s.value);
          const startedFrom: string = state ? state.base[s.key] : saved[s.key];
          // Typing the value it started from back is no change; any other value is one.
          assert.equal(changedFields(next).includes(s.key), s.value !== startedFrom);
          assert.deepEqual(without(changedFields(next), [s.key]), without(before, [s.key]));
        } else if (s.kind === "save" && state) {
          const saving = before.filter((k) => s.fields.includes(k));
          next = afterSave(state, saving);
          for (const k of saving) saved = { ...saved, [k]: state.draft[k] };
          // A section save leaves the other sections' edits unsaved, with their values.
          assert.deepEqual(changedFields(next), without(before, saving));
          for (const k of changedFields(next)) assert.equal(next!.draft[k], state.draft[k]);
        } else if (s.kind === "discard" && state) {
          next = afterDiscard(state, saved, s.fields);
          assert.deepEqual(changedFields(next), without(before, s.fields));
          for (const k of changedFields(next)) assert.equal(next!.draft[k], state.draft[k]);
          if (next) for (const k of s.fields) assert.equal(next.draft[k], saved[k]);
        } else if (s.kind === "elsewhere") {
          saved = s.saved;
        } else if (s.kind === "reopen") {
          // Leaving the page keeps the edits; they go back over what is saved when it opens again.
          const kept = keptOf(state);
          next = kept ? restoreDraft(saved, kept) : null;
          assert.deepEqual(changedFields(next), before);
          for (const k of before) assert.equal(next!.draft[k], state!.draft[k]);
          if (next) for (const k of without([...DRAFT_FIELDS], before)) assert.equal(next.draft[k], saved[k]);
        }
        // A draft without changes is never kept, so the inputs show the saved values.
        assert.ok(next === null || changedFields(next).length > 0);
        state = next;
      }
    }),
    RUNS,
  );
});

test("a save writes only the given fields, cleaned up", () => {
  fc.assert(
    fc.property(draft, fields, (d, only) => {
      const v = { ...DEFAULT_SETTINGS, sessionTtlHours: 5, gitUrls: ["https://x.example/"] };
      const next = applyDraft(v, { ...d, sessionTtlHours: "12" }, only);
      for (const k of Object.keys(v) as Array<keyof typeof v>) {
        if (!only.includes(k as Field)) assert.deepEqual(next[k], v[k], k);
      }
    }),
    RUNS,
  );
  const d = toDraft(DEFAULT_SETTINGS);
  const next = applyDraft(
    DEFAULT_SETTINGS,
    { ...d, infisicalUrl: " https://eu.infisical.com// ", gitUrls: "https://a.example/, https://a.example/ b", sessionTtlHours: "12" },
    ["infisicalUrl", "gitUrls", "sessionTtlHours"],
  );
  assert.equal(next.infisicalUrl, "https://eu.infisical.com");
  assert.deepEqual(next.gitUrls, ["https://a.example/", "b"]);
  assert.equal(next.sessionTtlHours, 12);
});
