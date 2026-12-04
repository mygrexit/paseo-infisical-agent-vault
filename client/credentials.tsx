import { useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { credentialsRpc, deleteCredentialsRpc, saveCredentialsRpc } from "../shared/rpc";
import { credentialsUsedWith, type Settings } from "../shared/settings";
import { StatusPill } from "./visuals";

const CREDENTIALS_KEY = ["agent-vault", "credentials"];

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Whether the form stored credentials and the settings point at them; shared with Advanced. */
export function useCredentialStatus(values: Settings) {
  const getStatus = useRpc(credentialsRpc);
  return useQuery({
    queryKey: [...CREDENTIALS_KEY, values.clientIdFile, values.clientSecretFile],
    queryFn: () => getStatus({}),
  });
}

/**
 * Entering the identity's client ID and secret in the app. Both go to the daemon in a call of
 * their own, which writes them to files only the daemon user can read and puts the paths into
 * the settings. The secret is never shown again.
 */
export function CredentialsCard({
  values,
  update,
  afterStore,
  theme,
}: {
  theme: PluginTheme;
  values: Settings;
  update(change: (values: Settings) => Settings): Promise<boolean>;
  /** Runs after new credentials were stored and put into the settings, such as the connection test. */
  afterStore(): void;
}) {
  const saveCredentials = useRpc(saveCredentialsRpc);
  const deleteCredentials = useRpc(deleteCredentialsRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const status = useCredentialStatus(values);
  const [replacing, setReplacing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formKey, setFormKey] = useState(0);
  // Kept out of React state and dropped right after sending.
  const entered = useRef({ clientId: "", clientSecret: "" });

  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: CREDENTIALS_KEY }), [queryClient]);

  const setPaths = useCallback(
    (paths: { clientIdFile: string; clientSecretFile: string } | null) =>
      update((v) => {
        if (paths === null) {
          // Only clear paths that point at the stored files.
          const s = status.data;
          if (!s || v.clientIdFile !== s.clientIdFile || v.clientSecretFile !== s.clientSecretFile) return v;
          return { ...v, clientIdFile: "", clientSecretFile: "" };
        }
        return { ...v, ...paths };
      }),
    [update, status.data],
  );

  /** Sessions of the old credentials that could not be revoked stay valid; Infisical can still end them. */
  const warnUnrevoked = useCallback(
    (n: number) => {
      if (n > 0) {
        toast.error(
          `${n === 1 ? "1 session" : `${n} sessions`} of the old credentials could not be revoked and stay valid until they expire. Revoke them in the Agent Vault project in Infisical.`,
        );
      }
    },
    [toast],
  );

  const store = useCallback(async () => {
    const { clientId, clientSecret } = entered.current;
    if (!clientId.trim() || !clientSecret.trim()) {
      toast.error("Enter both the client ID and the client secret");
      return;
    }
    setBusy(true);
    try {
      const stored = await saveCredentials({ clientId, clientSecret });
      warnUnrevoked(stored.unrevoked);
      entered.current = { clientId: "", clientSecret: "" };
      setFormKey((k) => k + 1);
      setReplacing(false);
      const ok = await setPaths({ clientIdFile: stored.clientIdFile, clientSecretFile: stored.clientSecretFile });
      if (!ok) {
        toast.error("Stored, but the settings could not be updated; use “Use the stored credentials”.");
        return;
      }
      toast.show("Credentials stored", { variant: "success" });
      afterStore();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
      void refresh();
    }
  }, [saveCredentials, setPaths, toast, afterStore, refresh, warnUnrevoked]);

  const remove = useCallback(async () => {
    setConfirmDelete(false);
    setBusy(true);
    try {
      const deleted = await deleteCredentials({});
      warnUnrevoked(deleted.unrevoked);
      if (await setPaths(null)) toast.show("Credentials deleted", { variant: "success" });
      else toast.error("Deleted, but the settings could not be updated; clear the paths under Advanced.");
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
      void refresh();
    }
  }, [deleteCredentials, setPaths, toast, refresh, warnUnrevoked]);

  const s = status.data;
  if (!s) {
    return (
      <SettingsCard>
        <SettingsRow label="Client ID and secret" hint="Loading..." />
      </SettingsCard>
    );
  }

  if (s.setByHand) {
    return (
      <SettingsCard>
        <SettingsRow
          label="Files you manage"
          hint={`${values.clientIdFile || "No client ID file"}\n${values.clientSecretFile || "No client secret file"}\nSet under Advanced. Clear both paths there to enter the credentials here instead.`}
        >
          <StatusPill tone="muted" label="By hand" theme={theme} />
        </SettingsRow>
      </SettingsCard>
    );
  }

  if (s.storedAt && !replacing) {
    return (
      <SettingsCard>
        <SettingsRow
          label="Client ID and secret stored"
          hint={`On ${when(s.storedAt)} in ${s.dir}, readable only by the daemon user. The secret cannot be shown again.\n${credentialsUsedWith(values.infisicalUrl)}`}
        >
          <StatusPill tone={s.inUse ? "success" : "warning"} label={s.inUse ? "In use" : "Not in use"} theme={theme} />
        </SettingsRow>
        {!s.inUse ? (
          <SettingsAction
            label="Not in use"
            hint="The settings do not point at the stored credentials."
            actionLabel="Use the stored credentials"
            disabled={busy}
            onPress={() =>
              void setPaths({ clientIdFile: s.clientIdFile, clientSecretFile: s.clientSecretFile }).then((ok) => {
                if (ok) afterStore();
              })
            }
          />
        ) : null}
        <SettingsAction
          label="Replace"
          hint="Enter a new client ID and secret, such as after rotating the secret"
          actionLabel="Replace"
          disabled={busy}
          onPress={() => setReplacing(true)}
        />
        <SettingsAction
          label={confirmDelete ? "Delete for good?" : "Delete"}
          hint={
            confirmDelete
              ? "Revokes this host's sessions. Agents get no services until new credentials are stored."
              : "Deletes both files and revokes this host's sessions"
          }
          actionLabel={confirmDelete ? "Delete now" : "Delete"}
          disabled={busy}
          onPress={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
        />
      </SettingsCard>
    );
  }

  return (
    <SettingsCard key={`credentials-${formKey}`}>
      <SettingsRow label="Infisical" hint={credentialsUsedWith(values.infisicalUrl)} />
      <SettingsInput
        label="Client ID"
        hint="Universal Auth of the machine identity in Infisical"
        placeholder="00000000-0000-0000-0000-000000000000"
        onChangeText={(text) => {
          entered.current.clientId = text;
        }}
        disabled={busy}
      />
      <SettingsInput
        label="Client secret"
        hint="Stored in a file only the daemon user can read, never in the settings"
        secureTextEntry
        onChangeText={(text) => {
          entered.current.clientSecret = text;
        }}
        disabled={busy}
      />
      <SettingsAction
        label={replacing ? "Store the new credentials" : "Store and test"}
        hint={
          replacing
            ? "Replaces the stored ones and revokes this host's sessions, then tests the connection"
            : "Stores both values, then tests the connection"
        }
        actionLabel={busy ? "Storing..." : "Store"}
        disabled={busy}
        onPress={() => void store()}
      />
      {replacing ? (
        <SettingsAction
          label="Keep the stored credentials"
          actionLabel="Cancel"
          disabled={busy}
          onPress={() => {
            entered.current = { clientId: "", clientSecret: "" };
            setReplacing(false);
          }}
        />
      ) : null}
    </SettingsCard>
  );
}
