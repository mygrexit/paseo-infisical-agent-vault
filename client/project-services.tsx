import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useProject, useProjects, type ProjectRef } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { describeAssignment, entryLabel } from "../shared/assignment";
import type { CatalogService } from "../shared/rpc";
import { assignedServices, MAX_ENTRIES, type Settings } from "../shared/settings";
import { statusKey } from "./keys";
import { BundlePicker } from "./bundle-picker";

type Update = (change: (values: Settings) => Settings) => Promise<boolean>;

const BUNDLES_INFO =
  "Switch on a bundle to give the whole bundle, including services added to it in Infisical later. " +
  "Under Single services you can pick parts of a bundle instead. The bar on each card's top edge fills with the share of the bundle that is assigned.";

const REVOKE_INFO =
  "Changes apply right away and revoke the project's sessions. Running agents and terminals lose access " +
  "within about a minute and need a restart; new starts get the new services.";

const DEFAULTS_INFO =
  "Changes apply right away and revoke the sessions of every project that follows the defaults. Their running " +
  "agents and terminals lose access within about a minute and need a restart.";

/** The one-line summary; without a readable catalog it lists the entries as they are stored. */
export function summaryText(
  entries: readonly string[],
  services: readonly CatalogService[],
  catalogError: string | null,
): string {
  if (catalogError) return entries.length > 0 ? entries.map(entryLabel).join(", ") : "No services";
  return describeAssignment(entries, services);
}

function Bundles({
  services,
  entries,
  catalogError,
  onChange,
  disabled,
  theme,
}: {
  services: readonly CatalogService[];
  entries: readonly string[];
  catalogError: string | null;
  onChange(change: (entries: readonly string[]) => string[]): Promise<unknown> | void;
  disabled: boolean;
  theme: PluginTheme;
}) {
  return (
    <SettingsSection title="Access bundles" info={BUNDLES_INFO}>
      {catalogError ? (
        <SettingsCard>
          <SettingsRow label="Cannot read the services" error={catalogError} />
        </SettingsCard>
      ) : (
        <BundlePicker services={services} entries={entries} onChange={onChange} disabled={disabled} theme={theme} />
      )}
    </SettingsSection>
  );
}

/**
 * The switches for one project: follow the host defaults, or an own list of bundles and services.
 * Every change is worked out from the latest saved values, so quick clicks do not undo each other.
 */
export function ProjectServicesEditor({
  projectId,
  path,
  values,
  update,
  services,
  theme,
  disabled,
  catalogError,
  onBusyChange,
}: {
  projectId: string;
  /** The project's folder, shown under the summary. */
  path?: string;
  values: Settings;
  update: Update;
  services: readonly CatalogService[];
  theme: PluginTheme;
  disabled?: boolean;
  /** The service list could not be read; the defaults switch still works. */
  catalogError?: string | null;
  /** Lets the surrounding screen hold back other actions while a change is saved. */
  onBusyChange?(busy: boolean): void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusyState] = useState(false);
  const setBusy = useCallback(
    (value: boolean) => {
      setBusyState(value);
      onBusyChange?.(value);
    },
    [onBusyChange],
  );
  const ownEntry = values.assignments[projectId];
  const entries = assignedServices(values, projectId);

  const change = useCallback(
    async (next: (v: Settings) => string[] | null) => {
      setBusy(true);
      let tooMany = false;
      const ok = await update((v) => {
        const list = next(v);
        if (list !== null && list.length > MAX_ENTRIES) {
          tooMany = true;
          return v;
        }
        const assignments = { ...v.assignments };
        if (list === null) delete assignments[projectId];
        else assignments[projectId] = [...new Set(list)].sort();
        return { ...v, assignments };
      });
      setBusy(false);
      if (tooMany) toast.error(`A project holds at most ${MAX_ENTRIES} entries; switch on the whole bundle instead`);
      else if (!ok) toast.error("Could not save the assignment");
      // The server applies the change a moment later; then the status shows the revocation.
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: statusKey(projectId) }), 800);
    },
    [update, projectId, toast, setBusy, queryClient],
  );

  const off = busy || !!disabled;
  const summary = summaryText(entries, services, catalogError ?? null);
  return (
    <>
      <SettingsSection title="Assignment" info={REVOKE_INFO}>
        <SettingsCard>
          <SettingsRow
            label="Assigned"
            hint={[summary, path, "Changes revoke this project's sessions; running agents then need a restart."]
              .filter(Boolean)
              .join("\n")}
          />
          <SettingsSwitch
            label="Use the defaults for new projects"
            hint={
              ownEntry === undefined
                ? "Switch off to give this project its own bundles"
                : "This project has its own list; switch on to follow the defaults again"
            }
            value={ownEntry === undefined}
            disabled={off}
            onValueChange={(defaults) => void change((v) => (defaults ? null : assignedServices(v, projectId)))}
          />
        </SettingsCard>
      </SettingsSection>
      <Bundles
        services={services}
        entries={entries}
        catalogError={catalogError ?? null}
        onChange={(next) => change((v) => next(assignedServices(v, projectId)))}
        disabled={off}
        theme={theme}
      />
    </>
  );
}

/** The bundles every project without its own list gets. */
function DefaultsEditor({
  values,
  update,
  services,
  catalogError,
  theme,
  projectIds,
}: {
  /** The host's current projects; assignments of removed ones do not count. */
  projectIds: ReadonlySet<string>;
  values: Settings;
  update: Update;
  services: readonly CatalogService[];
  catalogError: string | null;
  theme: PluginTheme;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const own = Object.keys(values.assignments).filter((id) => projectIds.has(id)).length;
  return (
    <>
      <SettingsSection title="Assignment" info={DEFAULTS_INFO}>
        <SettingsCard>
          <SettingsRow
            label="Projects without their own list get"
            hint={`${summaryText(values.defaultServices, services, catalogError)}. ${own === 1 ? "1 project has its own list and does" : `${own} projects have their own list and do`} not follow these.`}
          />
        </SettingsCard>
      </SettingsSection>
      <Bundles
        services={services}
        entries={values.defaultServices}
        catalogError={catalogError}
        onChange={(next) => {
          setBusy(true);
          let tooMany = false;
          return update((v) => {
            const list = next(v.defaultServices);
            if (list.length > MAX_ENTRIES) {
              tooMany = true;
              return v;
            }
            return { ...v, defaultServices: list };
          }).then((ok) => {
            setBusy(false);
            if (tooMany) toast.error(`The defaults hold at most ${MAX_ENTRIES} entries; switch on the whole bundle instead`);
            else if (!ok) toast.error("Could not save the defaults");
          });
        }}
        disabled={busy}
        theme={theme}
      />
    </>
  );
}

interface Shared {
  values: Settings;
  update: Update;
  services: readonly CatalogService[];
  catalogError: string | null;
  theme: PluginTheme;
}

function ProjectRow({
  projectRef,
  onEdit,
  ...shared
}: Shared & { projectRef: ProjectRef; onEdit(name: string): void }) {
  const name = useProject(projectRef, (p) => p.displayName);
  const id = projectRef.id;
  const text = summaryText(assignedServices(shared.values, id), shared.services, shared.catalogError);
  return (
    <SettingsAction
      label={name ?? id}
      hint={shared.values.assignments[id] === undefined ? `Defaults: ${text}` : text}
      actionLabel="Edit"
      onPress={() => onEdit(name ?? id)}
    />
  );
}

function ProjectModalContent({ projectRef, ...shared }: Shared & { projectRef: ProjectRef }) {
  const project = useProject(projectRef, (p) => ({ name: p.displayName, path: p.rootPath }));
  return <ProjectServicesEditor projectId={projectRef.id} path={project?.path} {...shared} />;
}

type Editing = { kind: "defaults" } | { kind: "project"; ref: ProjectRef; name: string };

/**
 * Every project of this host in one list, each with what it gets; Edit opens the project's
 * bundles in a dialog, so the list stays short and calm.
 */
export function ProjectsSection({ hostId, ...shared }: Shared & { hostId: string }) {
  const refs = useProjects({ hosts: [hostId], orderBy: "displayName" });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [open, setOpen] = useState(false);
  const edit = (target: Editing) => {
    setEditing(target);
    setOpen(true);
  };
  const defaults = summaryText(shared.values.defaultServices, shared.services, shared.catalogError);
  return (
    <>
      <SettingsCard>
        <SettingsAction
          label="Defaults for new projects"
          hint={`${defaults}. For every project without its own list.`}
          actionLabel="Edit"
          onPress={() => edit({ kind: "defaults" })}
        />
        {refs.length === 0 ? (
          <SettingsRow
            label="No projects on this host yet"
            hint="Open a folder as a project in Paseo; it shows up here."
          />
        ) : null}
        {refs.map((ref) => (
          <ProjectRow
            key={ref.id}
            projectRef={ref}
            onEdit={(name) => edit({ kind: "project", ref, name })}
            {...shared}
          />
        ))}
      </SettingsCard>
      <SettingsCard>
        <SettingsRow
          label="Separation needs isolated agents"
          hint="Projects are only kept apart when their agents cannot read each other, such as in separate containers or as separate users. Otherwise every agent can read the others' sessions, these settings and the credential files."
        />
      </SettingsCard>
      {editing ? (
        <Modal
          title={editing.kind === "defaults" ? "Defaults for new projects" : editing.name}
          icon={<Icon name="KeyRound" size={16} color={shared.theme.colors.foregroundMuted} />}
          open={open}
          onOpenChange={setOpen}
        >
          <Modal.Content>
            {editing.kind === "defaults" ? (
              <DefaultsEditor projectIds={new Set(refs.map((r) => r.id))} {...shared} />
            ) : (
              <ProjectModalContent key={editing.ref.id} projectRef={editing.ref} {...shared} />
            )}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
