import type { Settings } from "../shared/settings";

/**
 * The typed fields of the settings screen as text, and the bookkeeping of unsaved edits to them.
 * Pure, so it can be tested without a UI; the screen locks its inputs while a save runs, so a
 * draft never changes between the start and the end of a save.
 */
export type Draft = Pick<
  Settings,
  "infisicalUrl" | "projectId" | "clientIdFile" | "clientSecretFile" | "proxyUrl" | "caFile"
> & { gitUrls: string; sessionTtlHours: string };

export type Field = keyof Draft;

/** In the order the screen lists unsaved changes. */
export const DRAFT_FIELDS: readonly Field[] = [
  "infisicalUrl",
  "projectId",
  "proxyUrl",
  "gitUrls",
  "sessionTtlHours",
  "clientIdFile",
  "clientSecretFile",
  "caFile",
];

/** The edited values and the saved values they started from; a save writes only what differs. */
export interface DraftState {
  draft: Draft;
  base: Draft;
}

/** Unsaved edits kept while the page is closed: only the edited fields and the saved values they started from. */
export interface KeptDraft {
  edits: Partial<Draft>;
  base: Partial<Draft>;
}

export function toDraft(v: Settings): Draft {
  return {
    infisicalUrl: v.infisicalUrl,
    projectId: v.projectId,
    clientIdFile: v.clientIdFile,
    clientSecretFile: v.clientSecretFile,
    proxyUrl: v.proxyUrl,
    caFile: v.caFile,
    gitUrls: v.gitUrls.join(", "),
    sessionTtlHours: String(v.sessionTtlHours),
  };
}

export function parseGitUrls(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** Only fields that differ from what was saved count; typing the old value back is no change. */
export function changedFields(state: DraftState | null): Field[] {
  return state ? DRAFT_FIELDS.filter((k) => state.draft[k] !== state.base[k]) : [];
}

function pick(d: Draft, fields: readonly Field[]): Partial<Draft> {
  return Object.fromEntries(fields.map((k) => [k, d[k]]));
}

/** No draft when nothing differs, so the screen shows the saved values, also ones saved elsewhere. */
function unlessEmpty(state: DraftState): DraftState | null {
  return changedFields(state).length > 0 ? state : null;
}

/** One field typed; `saved` is what is saved now, the start of a new draft. */
export function withEdit(state: DraftState | null, saved: Draft, key: Field, value: string): DraftState | null {
  const from = state ?? { draft: saved, base: saved };
  return unlessEmpty({ draft: { ...from.draft, [key]: value }, base: from.base });
}

/** The settings with the given fields of the draft written in, cleaned up; every other value stays. */
export function applyDraft(v: Settings, draft: Draft, fields: readonly Field[]): Settings {
  const edited = (key: Field) => fields.includes(key);
  return {
    ...v,
    ...(edited("infisicalUrl") ? { infisicalUrl: draft.infisicalUrl.trim().replace(/\/+$/, "") } : {}),
    ...(edited("projectId") ? { projectId: draft.projectId.trim() } : {}),
    ...(edited("clientIdFile") ? { clientIdFile: draft.clientIdFile.trim() } : {}),
    ...(edited("clientSecretFile") ? { clientSecretFile: draft.clientSecretFile.trim() } : {}),
    ...(edited("proxyUrl") ? { proxyUrl: draft.proxyUrl.trim().replace(/\/+$/, "") } : {}),
    ...(edited("caFile") ? { caFile: draft.caFile.trim() } : {}),
    ...(edited("gitUrls") ? { gitUrls: parseGitUrls(draft.gitUrls) } : {}),
    ...(edited("sessionTtlHours") ? { sessionTtlHours: Number(draft.sessionTtlHours) } : {}),
  };
}

/** After the given fields were saved: they count as saved, the other edits stay unsaved. */
export function afterSave(state: DraftState, fields: readonly Field[]): DraftState | null {
  return unlessEmpty({ draft: state.draft, base: { ...state.base, ...pick(state.draft, fields) } });
}

/**
 * Drops the edits to the given fields. They go back to what is saved now, which may be newer than
 * the draft's start; the other edits stay.
 */
export function afterDiscard(state: DraftState, saved: Draft, fields: readonly Field[]): DraftState | null {
  const back = pick(saved, fields);
  return unlessEmpty({ draft: { ...state.draft, ...back }, base: { ...state.base, ...back } });
}

export function keptOf(state: DraftState | null): KeptDraft | null {
  const edited = changedFields(state);
  if (!state || edited.length === 0) return null;
  return { edits: pick(state.draft, edited), base: pick(state.base, edited) };
}

/** Kept edits put back over what is saved now; fields nobody edited show the saved values. */
export function restoreDraft(saved: Draft, kept: KeptDraft): DraftState | null {
  return unlessEmpty({ draft: { ...saved, ...kept.edits }, base: { ...saved, ...kept.base } });
}
