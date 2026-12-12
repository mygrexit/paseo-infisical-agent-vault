import { useCallback, useState } from "react";
import { View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useProject, useProjects, useRpc, useSettings, type PluginSurfaceProps, type ProjectRef } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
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
import { CHECK_EVERY } from "../shared/claude-texts";
import { claudeCheckRpc, claudeReopenRpc, claudeStatusRpc, type ClaudeStatus } from "../shared/claude-rpc";
import {
  accountNameSchema,
  claudeAccountSchema,
  claudeSettingsDefinition,
  gatewayUrlProblem,
  MAX_ACCOUNTS,
  ACCOUNT_ENV,
  type ClaudeAccount,
  type ClaudeSettings,
} from "../shared/claude-settings";
import { accountOptions, accountViews, recommendationView, switchLine, waitingLine, type AccountView } from "./claude-view";
import { CLAUDE_STATUS_KEY } from "./keys";
import { useSettingsUpdater } from "./settings-store";
import { AttentionCard, LearnMore, Meter, Notice, Prose, StatusPill } from "./visuals";

/** The server's view of the accounts, read again every minute while the tab is open. */
export function useClaudeStatus() {
  const getStatus = useRpc(claudeStatusRpc);
  return useQuery({ queryKey: CLAUDE_STATUS_KEY, queryFn: () => getStatus({}), refetchInterval: 60_000 });
}

export function ClaudeScreen(props: PluginSurfaceProps) {
  return <ClaudeAccounts key={props.host.id} {...props} />;
}

function ClaudeAccounts({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(claudeSettingsDefinition);
  const update = useSettingsUpdater<ClaudeSettings>(settings);
  const toast = useToast();
  const status = useClaudeStatus();
  const queryClient = useQueryClient();
  const check = useRpc(claudeCheckRpc);
  const [checking, setChecking] = useState(false);

  const save = useCallback(
    async (change: (values: ClaudeSettings) => ClaudeSettings, failed = "Could not save the settings") => {
      const ok = await update(change);
      if (!ok) toast.error(failed);
      return ok;
    },
    [update, toast],
  );

  const checkNow = useCallback(
    async (account?: string) => {
      setChecking(true);
      try {
        queryClient.setQueryData(CLAUDE_STATUS_KEY, await check(account ? { account } : {}));
      } catch (error) {
        toast.error(`The check failed: ${(error as Error).message}`);
      } finally {
        setChecking(false);
      }
    },
    [check, queryClient, toast],
  );

  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready" || !settings.values) {
    return (
      <SettingsSection title="Claude accounts">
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
              hint="Clears the list of Claude accounts on this host; the Agent Vault settings stay"
              actionLabel="Reset"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const data = status.data ?? null;
  const now = data?.now ?? Date.now();
  const views = accountViews(values, data, now);
  const shared = { values, save, theme, checking, checkNow };

  return (
    <>
      <Intro theme={theme} />
      <Recommendation {...shared} status={data} now={now} />
      <SettingsSection
        title="Accounts"
        info="Each account is a Claude subscription your gateway knows by name. New agents get the active one; a running agent keeps its account until it is opened again."
      >
        {status.isError ? (
          <SettingsCard>
            <SettingsRow label="Cannot ask the plugin for the usage" error={(status.error as Error).message} />
          </SettingsCard>
        ) : null}
        {views.map((view) => (
          <AccountCard key={view.name} view={view} account={values.accounts.find((a) => a.name === view.name)!} {...shared} />
        ))}
        <AddAccount {...shared} />
      </SettingsSection>
      {values.accounts.length > 0 ? <Switching {...shared} status={data} now={now} /> : null}
      {values.accounts.length > 0 ? <ProjectAccounts hostId={host.id} {...shared} /> : null}
      <Advanced {...shared} />
    </>
  );
}

interface Shared {
  values: ClaudeSettings;
  save(change: (values: ClaudeSettings) => ClaudeSettings, failed?: string): Promise<boolean>;
  theme: PluginTheme;
  checking: boolean;
  checkNow(account?: string): Promise<void>;
}

function Intro({ theme }: { theme: PluginTheme }) {
  return (
    <SettingsSection title="How it works">
      <SettingsCard>
        <Prose
          lines={[
            "Your agents reach Claude through a gateway that holds the login of each account. This page chooses which account an agent uses, and shows how much of each account's limits is used.",
          ]}
          theme={theme}
        />
        <LearnMore theme={theme}>
          <Prose
            title="Which account an agent gets"
            lines={[
              "When an agent opens, it gets its project's account if the project has one, otherwise the active account.",
              `The plugin hands the account's name to the agent's start as ${ACCOUNT_ENV}; your launcher maps it to the account's way through the gateway.`,
              "A running agent keeps its account. A new choice applies when the agent is opened again.",
            ]}
            theme={theme}
          />
          <Prose
            title="How the usage is checked"
            lines={[
              `Every ${CHECK_EVERY} the plugin sends each account the smallest possible question through the gateway and reads only the limits from the answer: the share used and when it resets.`,
              "It keeps these numbers, never a question or an answer, and never a token. The plugin holds no token at all.",
            ]}
            theme={theme}
          />
        </LearnMore>
      </SettingsCard>
    </SettingsSection>
  );
}

function Recommendation({ values, save, theme, status, now }: Shared & { status: ClaudeStatus | null; now: number }) {
  const view = recommendationView(values, status, now);
  if (view.kind === "none") return null;
  return (
    <SettingsSection title="Recommendation">
      {view.kind === "use" ? (
        <AttentionCard theme={theme} tone="warning">
          <Prose lines={[view.text]} theme={theme} />
          <SettingsAction
            label={`Use ${view.title} for new agents`}
            hint="Running agents keep their account until they are opened again"
            actionLabel="Use"
            onPress={() => void save((v) => ({ ...v, activeAccount: view.name }))}
          />
        </AttentionCard>
      ) : view.kind === "full" ? (
        <AttentionCard theme={theme} tone="danger">
          <Notice text={view.text} theme={theme} tone="danger" />
        </AttentionCard>
      ) : (
        <SettingsCard>
          <Prose lines={[view.text]} theme={theme} />
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

function AccountCard({ view, account, values, save, theme, checking, checkNow }: Shared & { view: AccountView; account: ClaudeAccount }) {
  const toast = useToast();
  const reopen = useRpc(claudeReopenRpc);
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const hint = [view.sub, view.active ? "New agents get this account" : null, view.projects ? `${view.projects === 1 ? "1 project uses" : `${view.projects} projects use`} it` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <AttentionCard theme={theme} tone={view.pill.tone === "danger" ? "danger" : "neutral"}>
      <SettingsRow label={view.title} hint={hint || undefined}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {view.active ? <StatusPill tone="active" label="Active" theme={theme} /> : null}
          <StatusPill tone={view.pill.tone} label={view.pill.word} theme={theme} />
        </View>
      </SettingsRow>
      {view.meters.map((m) => (
        <Meter key={m.label} label={m.label} percent={m.percent} line={m.line} tone={m.tone} theme={theme} />
      ))}
      {view.models.map((line) => (
        <Notice key={line} text={line} tone="warning" theme={theme} />
      ))}
      {view.notice ? <Notice text={view.notice.text} tone={view.notice.tone} theme={theme} /> : null}
      {view.token.tone === "ok" ? (
        <SettingsRow label={view.token.text} hint={view.line} />
      ) : (
        <Notice text={`${view.token.text}.`} tone={view.token.tone} theme={theme} />
      )}
      {view.behind > 0 ? (
        <SettingsAction
          label={`${view.behind === 1 ? "1 agent still uses" : `${view.behind} agents still use`} ${view.title}`}
          hint="Until it is opened again. Opening it again ends its current answer; the conversation stays."
          actionLabel={reopening ? "Opening..." : "Reopen now"}
          disabled={reopening}
          onPress={() => {
            setReopening(true);
            void reopen({ account: view.name })
              .then(({ reopened, failed }) => {
                if (failed > 0) toast.error(`${failed} of ${reopened + failed} agents could not be opened again`);
                void queryClient.invalidateQueries({ queryKey: CLAUDE_STATUS_KEY });
              })
              .catch((error: Error) => toast.error(error.message))
              .finally(() => setReopening(false));
          }}
        />
      ) : null}
      {view.active ? null : (
        <SettingsAction
          label="Use for new agents"
          hint="Running agents keep their account until they are opened again"
          actionLabel="Use"
          onPress={() => void save((v) => ({ ...v, activeAccount: view.name }))}
        />
      )}
      <SettingsAction
        label="Check now"
        hint={view.token.tone === "ok" ? undefined : view.line}
        actionLabel={checking ? "Checking..." : "Check"}
        disabled={checking || !values.gatewayUrl}
        onPress={() => void checkNow(view.name)}
      />
      {editing ? (
        <AccountEditor account={account} save={save} onDone={() => setEditing(false)} />
      ) : (
        <SettingsAction label="Display name, token date, automatic choice" actionLabel="Edit" onPress={() => setEditing(true)} />
      )}
    </AttentionCard>
  );
}

/** The schema's own message for a token date that is not one; null when it is fine or empty. */
const dateProblem = (value: string) => claudeAccountSchema.shape.tokenCreated.safeParse(value).error?.issues[0]?.message ?? null;

function AccountEditor({ account, save, onDone }: { account: ClaudeAccount; save: Shared["save"]; onDone(): void }) {
  const [label, setLabel] = useState(account.label);
  const [tokenCreated, setTokenCreated] = useState(account.tokenCreated);
  const problem = dateProblem(tokenCreated.trim());
  const replace = (change: (a: ClaudeAccount) => ClaudeAccount | null) =>
    save((v) => {
      const accounts = v.accounts.flatMap((a) => (a.name === account.name ? [change(a)].filter((x): x is ClaudeAccount => x !== null) : [a]));
      return { ...v, accounts };
    });
  return (
    <>
      <SettingsInput label="Display name" hint="Shown instead of the name, such as Work or Private" initialValue={label} onChangeText={setLabel} />
      <SettingsInput
        label="Token made on"
        hint="The day claude setup-token made this account's token; it works for one year"
        placeholder="2026-11-02"
        initialValue={tokenCreated}
        onChangeText={setTokenCreated}
        error={problem}
      />
      <SettingsSwitch
        label="Can be chosen automatically"
        hint="Off: never recommended, and automatic switching never moves an agent to it"
        value={account.autoSelect}
        onValueChange={(autoSelect) => void replace((a) => ({ ...a, autoSelect }))}
      />
      <SettingsAction
        label="Save the name and date"
        actionLabel="Save"
        disabled={problem !== null}
        onPress={() =>
          void replace((a) => ({ ...a, label: label.trim().slice(0, 64), tokenCreated: tokenCreated.trim() })).then((ok) => ok && onDone())
        }
      />
      <SettingsAction label="Close without saving" actionLabel="Close" onPress={onDone} />
      <SettingsAction
        label="Remove this account"
        hint="Agents that use it keep it until they are opened again; projects that use it fall back to the active account"
        actionLabel="Remove"
        onPress={() =>
          void save((v) => {
            const projectAccounts = Object.fromEntries(Object.entries(v.projectAccounts).filter(([, name]) => name !== account.name));
            return {
              ...v,
              accounts: v.accounts.filter((a) => a.name !== account.name),
              activeAccount: v.activeAccount === account.name ? "" : v.activeAccount,
              projectAccounts,
            };
          })
        }
      />
    </>
  );
}

function AddAccount({ values, save }: Shared) {
  const [name, setName] = useState("");
  const [formKey, setFormKey] = useState(0);
  const trimmed = name.trim();
  const problem =
    trimmed === ""
      ? null
      : !accountNameSchema.safeParse(trimmed).success
        ? (accountNameSchema.safeParse(trimmed).error?.issues[0]?.message ?? null)
        : values.accounts.some((a) => a.name === trimmed)
          ? "This account is already in the list"
          : null;
  const full = values.accounts.length >= MAX_ACCOUNTS;
  return (
    <SettingsCard key={formKey}>
      <SettingsInput
        label="Add an account"
        hint="Its name as the gateway knows it. Add the display name and token date after with Edit."
        placeholder="work"
        initialValue=""
        onChangeText={setName}
        error={full ? `At most ${MAX_ACCOUNTS} accounts` : problem}
      />
      <SettingsAction
        label={values.accounts.length === 0 ? "The first account becomes the active one" : "Added to the end of the list"}
        actionLabel="Add"
        disabled={trimmed === "" || problem !== null || full}
        onPress={() =>
          void save((v) => ({
            ...v,
            accounts: [...v.accounts, claudeAccountSchema.parse({ name: trimmed })],
            activeAccount: v.activeAccount || trimmed,
          })).then((ok) => {
            if (!ok) return;
            setName("");
            setFormKey((k) => k + 1);
          })
        }
      />
    </SettingsCard>
  );
}

function Switching({ values, save, theme, status, now }: Shared & { status: ClaudeStatus | null; now: number }) {
  const recent = (status?.switches ?? []).slice(-5).reverse();
  return (
    <SettingsSection title="Automatic switching">
      <SettingsCard>
        <SettingsSwitch
          label="Move agents off an account at its limit"
          hint="Off: you get a notice at the limit and choose yourself"
          value={values.autoSwitch}
          onValueChange={(autoSwitch) => void save((v) => ({ ...v, autoSwitch }))}
        />
        <LearnMore theme={theme}>
          <Prose
            title="What happens when it is on"
            lines={[
              "When an agent stops because its account is at the limit, the plugin moves it to the account that lasts longest, opens it again and tells it to go on. The conversation stays; the first answer after the move takes a little longer.",
              "An agent that opens while its account is at the limit gets the account that lasts longest instead.",
              "Each agent is moved at most once in 30 minutes. When every account is at its limit, nothing moves, and you get a notice saying when the first one is free. The agent waits and goes on by itself once an account has room; writing to it or archiving it ends the wait.",
              "Accounts with Can be chosen automatically off are never chosen. Every move is listed here and sent as a notification.",
            ]}
            theme={theme}
          />
        </LearnMore>
      </SettingsCard>
      {(status?.waiting.length ?? 0) > 0 ? (
        <SettingsCard>
          <Prose title="Waiting for an account with room" lines={status!.waiting.map((w) => waitingLine(values, w, now))} theme={theme} />
        </SettingsCard>
      ) : null}
      {recent.length > 0 ? (
        <SettingsCard>
          <Prose title="Recent switches" lines={recent.map((event) => switchLine(values, event, now))} theme={theme} />
        </SettingsCard>
      ) : null}
    </SettingsSection>
  );
}

const ACTIVE = "__active__";

function ProjectRow({ projectRef, values, save }: Pick<Shared, "values" | "save"> & { projectRef: ProjectRef }) {
  const name = useProject(projectRef, (p) => p.displayName);
  const current = values.projectAccounts[projectRef.id] ?? ACTIVE;
  return (
    <SettingsSelect
      label={name ?? projectRef.id}
      value={current}
      options={[{ label: "The active account", value: ACTIVE }, ...accountOptions(values.accounts)]}
      onValueChange={(value) =>
        void save((v) => {
          const projectAccounts = { ...v.projectAccounts };
          if (value === ACTIVE) delete projectAccounts[projectRef.id];
          else projectAccounts[projectRef.id] = value;
          return { ...v, projectAccounts };
        })
      }
    />
  );
}

function ProjectAccounts({ hostId, values, save }: Shared & { hostId: string }) {
  const refs = useProjects({ hosts: [hostId], orderBy: "displayName" });
  return (
    <SettingsSection title="Projects" info="A project can keep its own account, such as a work account for work projects. The others follow the active account.">
      <SettingsCard>
        {refs.length === 0 ? <SettingsRow label="No projects on this host yet" /> : null}
        {refs.map((ref) => (
          <ProjectRow key={ref.id} projectRef={ref} values={values} save={save} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function Advanced({ values, save, checking, checkNow }: Shared) {
  const [gateway, setGateway] = useState(values.gatewayUrl);
  const [providers, setProviders] = useState(values.providers.join(", "));
  const trimmed = gateway.trim();
  const problem = trimmed === "" ? null : gatewayUrlProblem(trimmed);
  const providerList = providers
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const changed = trimmed !== values.gatewayUrl || providerList.join(",") !== values.providers.join(",");
  return (
    <SettingsSection title="Advanced" info="Where the plugin checks the usage, and which agents get an account">
      <SettingsCard>
        <SettingsInput
          label="Gateway address"
          hint="The address of one account's way through the gateway, with {account} where its name goes. The plugin sends its checks only here."
          placeholder="http://gateway.example.com:8080/account/{account}"
          initialValue={values.gatewayUrl}
          onChangeText={setGateway}
          error={problem}
        />
        <SettingsInput
          label="Agent providers"
          hint="Agents of these providers get an account, separated by commas"
          initialValue={values.providers.join(", ")}
          onChangeText={setProviders}
          error={providerList.length === 0 ? "At least one provider" : null}
        />
        <SettingsAction
          label={changed ? "Not saved yet" : "Saved"}
          actionLabel="Save"
          disabled={!changed || problem !== null || providerList.length === 0}
          onPress={() => void save((v) => ({ ...v, gatewayUrl: trimmed, providers: providerList }))}
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsSwitch
          label={`Check the usage every ${CHECK_EVERY}`}
          hint="Each check is one tiny question per account, which also starts an idle account's 5-hour window"
          value={values.probe}
          onValueChange={(probe) => void save((v) => ({ ...v, probe }))}
        />
        <SettingsAction
          label="Check every account now"
          actionLabel={checking ? "Checking..." : "Check"}
          disabled={checking || !values.gatewayUrl || values.accounts.length === 0}
          onPress={() => void checkNow()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
