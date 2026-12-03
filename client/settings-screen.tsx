import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useProjects, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { catalogRpc, type CatalogResult } from "../shared/rpc";
import { bundleGroups, entryLabel } from "../shared/assignment";
import { gitUrlProblem, infisicalUrlProblem, proxyUrlProblem, type Settings } from "../shared/settings";
import { connectionTestRows, useConnectionTest } from "./connection-test";
import { CredentialsCard, useCredentialStatus } from "./credentials";
import { CATALOG_KEY } from "./keys";
import { ProjectsSection } from "./project-services";
import { useProxyCaRows } from "./proxy-ca";
import { useSettingsUpdater, useVaultSettings } from "./settings-store";
import { AttentionCard, count, StatusPill, type Tone } from "./visuals";

const GUIDE = "https://github.com/mygrexit/paseo-infisical-agent-vault#set-up";

type Draft = Pick<
  Settings,
  "infisicalUrl" | "projectId" | "clientIdFile" | "clientSecretFile" | "proxyUrl" | "caFile"
> & { gitUrls: string; sessionTtlHours: string };

function toDraft(v: Settings): Draft {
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

const FIELD_LABELS: Record<keyof Draft, string> = {
  infisicalUrl: "Infisical URL",
  projectId: "project ID",
  proxyUrl: "proxy URL",
  gitUrls: "Git addresses",
  sessionTtlHours: "session lifetime",
  clientIdFile: "client ID file",
  clientSecretFile: "client secret file",
  caFile: "proxy CA file",
};
const ALL_FIELDS = Object.keys(FIELD_LABELS) as Array<keyof Draft>;

/** Fields of the Infisical connection; saving one revokes every session of the host. */
const CONNECTION_FIELDS: Array<keyof Draft> = ["infisicalUrl", "projectId", "clientIdFile", "clientSecretFile"];

const SECTION_FIELDS: Record<"infisical" | "proxy" | "advanced", Array<keyof Draft>> = {
  infisical: ["infisicalUrl", "projectId"],
  proxy: ["proxyUrl", "gitUrls", "sessionTtlHours"],
  advanced: ["clientIdFile", "clientSecretFile", "caFile"],
};

const PROJECTS_INFO =
  "Each project's agents, terminals and setup commands get a session for exactly its bundles. " +
  "This only separates projects whose agents cannot read each other, such as separate containers or users; " +
  "otherwise every agent can read the others' environment, these settings and the credential files.";

function parseGitUrls(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function draftProblems(d: Draft): Record<string, string | null> {
  const ttl = Number(d.sessionTtlHours);
  const git = parseGitUrls(d.gitUrls)
    .map((u) => {
      const p = gitUrlProblem(u);
      return p ? `${u}: ${p}` : null;
    })
    .filter(Boolean);
  return {
    infisicalUrl: d.infisicalUrl ? infisicalUrlProblem(d.infisicalUrl) : "Required",
    proxyUrl: proxyUrlProblem(d.proxyUrl),
    sessionTtlHours: Number.isInteger(ttl) && ttl >= 1 && ttl <= 720 ? null : "Whole hours from 1 to 720",
    gitUrls: git.length > 0 ? git.join("; ") : null,
  };
}

/**
 * Unsaved edits per host, kept while the plugin is loaded: only the edited fields and the saved
 * values they started from, so fields nobody edited show what is saved when the page opens again.
 */
const keptDrafts = new Map<string, { edits: Partial<Draft>; base: Partial<Draft> }>();

function keepDraft(hostId: string, draft: Draft | null, base: Draft | null): void {
  const edited = draft && base ? ALL_FIELDS.filter((k) => draft[k] !== base[k]) : [];
  if (!draft || !base || edited.length === 0) {
    keptDrafts.delete(hostId);
    return;
  }
  keptDrafts.set(hostId, {
    edits: Object.fromEntries(edited.map((k) => [k, draft[k]])),
    base: Object.fromEntries(edited.map((k) => [k, base[k]])),
  });
}

const EMPTY_PATHS = { clientIdFile: "", clientSecretFile: "" } as Settings;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url || "not set";
  }
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { timeStyle: "short" });
}

/** The page's headline: one word on the pill, the reason or the reach under it. */
function headline(
  cat: CatalogResult | undefined,
  failed: Error | null,
): { label: string; hint: string; tone: Tone; pill: string } {
  if (failed) return { label: "Cannot ask the plugin", hint: failed.message, tone: "danger", pill: "Error" };
  if (!cat)
    return { label: "Checking the connection", hint: "Reading the service list...", tone: "muted", pill: "Checking" };
  if (cat.configProblems.length > 0) {
    return {
      label: "Not set up yet",
      hint: `${cat.configProblems.join(". ")}. The sections below go in order.`,
      tone: "warning",
      pill: "Setup needed",
    };
  }
  if (cat.error) return { label: "Cannot read the services", hint: cat.error, tone: "danger", pill: "Error" };
  if (!cat.fetchedAt) {
    return {
      label: "Checking the connection",
      hint: "Infisical has not answered yet. Refresh the service list in a moment.",
      tone: "muted",
      pill: "Checking",
    };
  }
  const bundles = bundleGroups(cat.services).filter((g) => g.bundle !== null).length;
  const read = cat.fetchedAt ? `, read at ${clock(cat.fetchedAt)}` : "";
  return {
    label: "Connected",
    hint: `${count(cat.services.length, "service")} in ${count(bundles, "bundle")} granted to this host${read}`,
    tone: "success",
    pill: "Ready",
  };
}

export function SettingsScreen(props: PluginSurfaceProps) {
  // One instance per host, so a kept draft never moves to another host's page.
  return <HostSettings key={props.host.id} {...props} />;
}

function HostSettings({ theme, host }: PluginSurfaceProps) {
  const settings = useVaultSettings();
  const update = useSettingsUpdater(settings);
  const toast = useToast();
  const queryClient = useQueryClient();
  const getCatalog = useRpc(catalogRpc);
  const catalog = useQuery({ queryKey: CATALOG_KEY, queryFn: () => getCatalog({}) });
  const projectRefs = useProjects({ hosts: [host.id] }) as ReadonlyArray<{ id: string }>;
  const connectionTest = useConnectionTest();
  const [draft, setDraft] = useState<Draft | null>(null);
  // The saved values the draft started from: a save writes only the fields edited since, so it
  // does not undo what the credentials form or another client saved in the meantime.
  const [draftBase, setDraftBase] = useState<Draft | null>(null);
  // The latest draft, for a save that finishes after the user typed on.
  const draftRef = useRef<Draft | null>(null);
  draftRef.current = draft;
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // Once connected, the setup sections fold away behind one row; they stay open while not ready.
  const [showSetup, setShowSetup] = useState(false);
  // Inputs keep their own text; a new key resets them after save or discard.
  const [formKey, setFormKey] = useState(0);

  const values = settings.status === "ready" ? (settings.values as Settings) : null;
  // Settings screens get no "leave anyway?" prompt from Paseo, so unsaved edits are kept when the
  // page closes and put back over the current saved values when it opens again.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !values) return;
    restored.current = true;
    const kept = keptDrafts.get(host.id);
    if (!kept) return;
    const now = toDraft(values);
    setDraft({ ...now, ...kept.edits });
    setDraftBase({ ...now, ...kept.base });
    setShowSetup(true);
    setFormKey((k) => k + 1);
  }, [values, host.id]);
  useEffect(() => {
    if (restored.current) keepDraft(host.id, draft, draftBase);
  }, [draft, draftBase, host.id]);
  const caRows = useProxyCaRows(values?.proxyUrl ?? "", values?.caFile ?? "");
  const credentials = useCredentialStatus(values ?? EMPTY_PATHS);
  const current = draft ?? (values ? toDraft(values) : null);
  // Only fields that differ from what was saved count; typing the old value back is no change.
  const changed = draft && draftBase ? ALL_FIELDS.filter((k) => draft[k] !== draftBase[k]) : [];
  const unsaved = changed.length > 0;
  // A draft with nothing changed is dropped, so saved values from elsewhere show up again. Not while
  // saving: typing the old value back then is a change against what is being saved.
  useEffect(() => {
    if (draft && !unsaved && !saving) {
      setDraft(null);
      setDraftBase(null);
    }
  }, [draft, unsaved, saving]);
  // The identity form writes the credential paths; show them in Advanced unless the user is editing.
  const credentialPaths = values ? `${values.clientIdFile}\n${values.clientSecretFile}` : "";
  useEffect(() => {
    if (!draft) setFormKey((k) => k + 1);
  }, [credentialPaths]);
  const edit = useCallback(
    (key: keyof Draft) => (value: string) => {
      setShowSetup(true);
      setDraftBase((b) => b ?? toDraft(values!));
      setDraft((d) => ({ ...(d ?? toDraft(values!)), [key]: value }));
    },
    [values],
  );

  const refreshCatalog = useCallback(async () => {
    setRefreshing(true);
    try {
      queryClient.setQueryData(CATALOG_KEY, await getCatalog({ refresh: true }));
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, [getCatalog, queryClient, toast]);

  /** Saves the given edited fields, or all of them; other edits stay in the draft. */
  const save = useCallback(
    async (only?: Array<keyof Draft>) => {
      if (!draft) return;
      const base = draftBase ?? draft;
      const fields = (only ?? ALL_FIELDS).filter((k) => draft[k] !== base[k]);
      if (fields.length === 0) return;
      const problems = draftProblems(draft) as Partial<Record<keyof Draft, string | null>>;
      if (fields.some((k) => problems[k])) {
        toast.error("Fix the marked fields first");
        return;
      }
      setSaving(true);
      const edited = (key: keyof Draft) => fields.includes(key);
      const ok = await update((v) => ({
        ...v,
        ...(edited("infisicalUrl") ? { infisicalUrl: draft.infisicalUrl.trim().replace(/\/+$/, "") } : {}),
        ...(edited("projectId") ? { projectId: draft.projectId.trim() } : {}),
        ...(edited("clientIdFile") ? { clientIdFile: draft.clientIdFile.trim() } : {}),
        ...(edited("clientSecretFile") ? { clientSecretFile: draft.clientSecretFile.trim() } : {}),
        ...(edited("proxyUrl") ? { proxyUrl: draft.proxyUrl.trim().replace(/\/+$/, "") } : {}),
        ...(edited("caFile") ? { caFile: draft.caFile.trim() } : {}),
        ...(edited("gitUrls") ? { gitUrls: parseGitUrls(draft.gitUrls) } : {}),
        ...(edited("sessionTtlHours") ? { sessionTtlHours: Number(draft.sessionTtlHours) } : {}),
      }));
      setSaving(false);
      if (ok) {
        // Typing may have gone on while the save ran: compare the latest draft with what was saved.
        const latest = draftRef.current ?? draft;
        const newBase = { ...base, ...Object.fromEntries(fields.map((k) => [k, draft[k]])) };
        const rest = ALL_FIELDS.filter((k) => latest[k] !== newBase[k]);
        // The page may be closed by now; the kept draft must not bring saved edits back.
        keepDraft(host.id, rest.length === 0 ? null : latest, newBase);
        if (rest.length === 0) {
          setDraft(null);
          setDraftBase(null);
          setFormKey((k) => k + 1);
        } else {
          // The saved fields now match; the rest stays unsaved.
          setDraftBase(newBase);
        }
        toast.show("Saved", { variant: "success" });
        setTimeout(() => void refreshCatalog(), 500);
      } else toast.error("Could not save the settings");
    },
    [draft, draftBase, update, toast, refreshCatalog, host.id],
  );

  /** Drops the edits to the given fields; the inputs show the saved values again. */
  const discard = useCallback(
    (only: Array<keyof Draft>) => {
      if (!draft || !draftBase || !values) return;
      const rest = ALL_FIELDS.filter((k) => !only.includes(k) && draft[k] !== draftBase[k]);
      if (rest.length === 0) {
        // Nothing else is edited: drop the draft, so the inputs show what is saved now.
        setDraft(null);
        setDraftBase(null);
      } else {
        // The discarded fields go back to what is saved now, which may be newer than the draft's start.
        const saved = Object.fromEntries(only.map((k) => [k, toDraft(values)[k]]));
        setDraft({ ...draft, ...saved });
        setDraftBase({ ...draftBase, ...saved });
      }
      setFormKey((k) => k + 1);
    },
    [draft, draftBase, values],
  );

  const set = useCallback(
    (change: Partial<Settings>) => {
      void update((v) => ({ ...v, ...change })).then((ok) => {
        if (!ok) toast.error("Could not save the settings");
      });
    },
    [update, toast],
  );

  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready" || !values || !current) {
    return (
      <SettingsSection title="Status">
        <SettingsCard>
          <SettingsRow
            label="The settings cannot be read"
            error={"error" in settings ? String(settings.error) : "Settings unavailable"}
          >
            <StatusPill tone="danger" label="Error" theme={theme} />
          </SettingsRow>
          <SettingsAction label="Read them again" actionLabel="Reload" onPress={() => void settings.reload()} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Restore the default settings"
              hint="Clears every value of this plugin on this host"
              actionLabel="Reset"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const problems = draftProblems(current);
  const labels = (fields: Array<keyof Draft>) => fields.map((k) => FIELD_LABELS[k]).join(", ");
  const revokes = (fields: Array<keyof Draft>) => fields.some((k) => CONNECTION_FIELDS.includes(k));
  const saveLabel = saving ? "Saving..." : "Save";
  /** Save and discard under a section with unsaved changes; they act on that section's fields only. */
  const sectionSave = (section: keyof typeof SECTION_FIELDS) => {
    const fields = changed.filter((k) => SECTION_FIELDS[section].includes(k));
    if (fields.length === 0) return null;
    return (
      <AttentionCard theme={theme}>
        <SettingsAction
          key="save"
          label="Not saved yet"
          error={labels(fields)}
          hint={revokes(fields) ? "Saving revokes every session of this host" : undefined}
          actionLabel={saveLabel}
          disabled={saving}
          onPress={() => void save(fields)}
        />
        <SettingsAction
          key="discard"
          label="Go back to the saved values"
          actionLabel="Discard"
          disabled={saving}
          onPress={() => discard(fields)}
        />
      </AttentionCard>
    );
  };
  const knownProjects = new Set(projectRefs.map((r) => r.id));
  const stale = projectRefs.length > 0 ? Object.keys(values.assignments).filter((id) => !knownProjects.has(id)) : [];
  const cat = catalog.data;
  const head = headline(cat, catalog.isError ? (catalog.error as Error) : null);
  // Projects can be listed while the service list fails or is not read yet; the dialog then says why.
  const ready = !!cat && cat.configProblems.length === 0;
  const catalogProblem = cat
    ? (cat.error ?? (cat.fetchedAt ? null : "The service list has not been read yet; refresh it under Status"))
    : null;
  const proxyIsPlain = current.proxyUrl.startsWith("http://");
  const connected = head.tone === "success";
  const setupOpen = !connected || showSetup || unsaved;
  const formPaths = credentials.data?.inUse === true && !credentials.data.setByHand;

  return (
    <>
      <SettingsSection title="Status">
        <SettingsCard>
          <SettingsRow label={head.label} hint={head.hint}>
            <StatusPill tone={head.tone} label={head.pill} theme={theme} />
          </SettingsRow>
          {connectionTestRows(connectionTest, unsaved)}
          <SettingsAction
            label="Service list"
            hint="Read again after you granted or changed bundles in Infisical"
            actionLabel={refreshing ? "Refreshing..." : "Refresh"}
            disabled={refreshing}
            onPress={() => void refreshCatalog()}
          />
        </SettingsCard>
        {/* Always in place, so typing further down does not push the page around. */}
        <AttentionCard theme={theme} tone={unsaved ? "danger" : "neutral"}>
          <SettingsAction
            label={unsaved ? `You have ${count(changed.length, "unsaved change")}` : "All changes saved"}
            hint={
              unsaved
                ? `${labels(changed)}. Kept while Paseo stays open.${revokes(changed) ? " Saving revokes every session of this host." : ""}`
                : "Typed values apply when you save; switches apply right away"
            }
            actionLabel={saveLabel}
            disabled={!unsaved || saving}
            onPress={() => void save()}
          />
        </AttentionCard>
      </SettingsSection>

      <SettingsSection title="Projects" info={PROJECTS_INFO}>
        {ready ? (
          // Cached data stays while a refetch fails, so an open dialog is not torn down.
          <ProjectsSection
            hostId={host.id}
            values={values}
            update={update}
            services={cat.services}
            catalogError={catalogProblem}
            theme={theme}
          />
        ) : (
          <SettingsCard>
            {cat ? (
              <SettingsRow
                label="Set up the connection first"
                hint="Projects get their bundles here once Status says Connected"
              />
            ) : catalog.isError ? (
              <SettingsRow label="Cannot ask the plugin" error={(catalog.error as Error).message} />
            ) : (
              <SettingsRow label="Loading..." />
            )}
          </SettingsCard>
        )}
      </SettingsSection>

      {stale.length > 0 ? (
        <SettingsSection
          title="Removed projects"
          info="Projects that no longer exist on this host but still have services assigned"
        >
          <SettingsCard>
            {stale.map((id) => (
              <SettingsAction
                key={id}
                label={id}
                hint={values.assignments[id].length ? values.assignments[id].map(entryLabel).join(", ") : "No services"}
                actionLabel={removing === id ? "Removing..." : "Remove"}
                disabled={removing !== null}
                onPress={() => {
                  setRemoving(id);
                  void update((v) => {
                    const assignments = { ...v.assignments };
                    delete assignments[id];
                    return { ...v, assignments };
                  }).then((ok) => {
                    setRemoving(null);
                    if (!ok) toast.error("Could not remove the assignment");
                  });
                }}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {connected ? (
        <SettingsSection title="Setup">
          <SettingsCard>
            <SettingsAction
              label="Connection settings"
              hint={
                showSetup && unsaved
                  ? "Save or discard your changes before you hide them"
                  : `${hostOf(values.infisicalUrl)} · proxy ${hostOf(values.proxyUrl)} · Infisical, machine identity, proxy, behavior and advanced`
              }
              actionLabel={setupOpen ? "Hide" : "Show"}
              disabled={setupOpen && unsaved}
              onPress={() => setShowSetup(!setupOpen)}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {setupOpen ? (
        <>
          <SettingsSection title="Infisical" info="Where the Agent Vault project lives">
            <SettingsCard key={`infisical-${formKey}`}>
              <SettingsInput
                label="Infisical URL"
                hint="app.infisical.com, eu.infisical.com or your own instance"
                initialValue={current.infisicalUrl}
                placeholder="https://app.infisical.com"
                onChangeText={edit("infisicalUrl")}
                error={problems.infisicalUrl}
              />
              <SettingsInput
                label="Agent Vault project ID"
                hint="Project settings in Infisical"
                initialValue={current.projectId}
                placeholder="00000000-0000-0000-0000-000000000000"
                onChangeText={edit("projectId")}
              />
            </SettingsCard>
            {sectionSave("infisical")}
          </SettingsSection>

          <SettingsSection
            title="Machine identity"
            info="An Infisical machine identity with Universal Auth, added to the Agent Vault project as Member, with the bundles this host may hand out granted to it"
          >
            <CredentialsCard
              theme={theme}
              values={values}
              update={update}
              afterStore={() => {
                setShowSetup(true);
                void connectionTest.run();
              }}
            />
            <SettingsCard>
              <SettingsRow label="Setup guide" hint="Where to click in Infisical, step by step">
                <ExternalLink href={GUIDE}>README</ExternalLink>
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="Proxy">
            <SettingsCard key={`proxy-${formKey}`}>
              <SettingsInput
                label="Proxy URL"
                hint={
                  proxyIsPlain
                    ? "Without TLS the session token crosses the network in clear text. Use this only in a private network."
                    : "Scheme, host and port"
                }
                initialValue={current.proxyUrl}
                placeholder="http://agent-vault.internal:17323"
                onChangeText={edit("proxyUrl")}
                error={problems.proxyUrl}
              />
              {caRows}
              <SettingsInput
                label="Git addresses through the proxy"
                hint="Separate several with commas, such as https://github.com/acme/, https://git.example.com/. Other addresses connect directly. Needs Git 2.31 or later."
                initialValue={current.gitUrls}
                onChangeText={edit("gitUrls")}
                error={problems.gitUrls}
              />
              <SettingsInput
                label="Session lifetime in hours"
                hint="A session is reused until less than half of it is left"
                initialValue={current.sessionTtlHours}
                onChangeText={edit("sessionTtlHours")}
                error={problems.sessionTtlHours}
              />
            </SettingsCard>
            {sectionSave("proxy")}
          </SettingsSection>

          <SettingsSection title="Behavior">
            <SettingsCard>
              <SettingsSelect
                label="When no session can be fetched"
                value={values.onFailure}
                options={[
                  { label: "Start without services", value: "start-without" },
                  { label: "Refuse the start", value: "block" },
                ]}
                onValueChange={(onFailure) => set({ onFailure })}
                hint="Starting without services is the safe default: no access, and the panel shows the error"
              />
              <SettingsSwitch
                label="Also set as general proxy"
                hint="Adds HTTPS_PROXY, HTTP_PROXY and CA variables. If the proxy only lets service hosts through, agents can no longer reach their own model."
                value={values.generalProxy}
                onValueChange={(generalProxy) => set({ generalProxy })}
              />
              <SettingsSwitch
                label="Project name in Infisical"
                hint="Writes the Paseo project name into the session label and metadata, which stay in Infisical's logs"
                value={values.includeProjectName}
                onValueChange={(includeProjectName) => set({ includeProjectName })}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="Advanced"
            info="Only needed when you manage the credential files yourself, or agents see the CA at another path"
          >
            <SettingsCard key={`advanced-${formKey}`}>
              <SettingsInput
                label="Client ID file"
                hint={
                  formPaths
                    ? "Written by the Machine identity form; delete the credentials there to set your own file"
                    : "A file you manage, such as one from systemd LoadCredential ($CREDENTIALS_DIRECTORY works). With paths here, the identity form stores nothing."
                }
                initialValue={current.clientIdFile}
                placeholder="$CREDENTIALS_DIRECTORY/agent-vault-client-id"
                onChangeText={edit("clientIdFile")}
              />
              <SettingsInput
                label="Client secret file"
                hint={
                  formPaths
                    ? "Written by the Machine identity form. The settings hold the path only, never the secret."
                    : "The settings hold the path only, never the secret"
                }
                initialValue={current.clientSecretFile}
                placeholder="$CREDENTIALS_DIRECTORY/agent-vault-client-secret"
                onChangeText={edit("clientSecretFile")}
              />
              <SettingsInput
                label="Proxy CA file, as agents see it"
                hint="Empty: fetched from the proxy. Set a path when agents see the CA elsewhere, such as inside a container; the plugin does not check it."
                initialValue={current.caFile}
                placeholder="Fetched from the proxy"
                onChangeText={edit("caFile")}
              />
              <SettingsRow
                label="Host ID"
                hint={`${cat?.hostId ?? "..."}. Stored in each session's metadata, to find this host's leftover sessions after a crash.`}
              />
            </SettingsCard>
            {sectionSave("advanced")}
          </SettingsSection>
        </>
      ) : null}
    </>
  );
}
