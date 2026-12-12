# Reference

## What it does

- **Catalog:** reads the services granted to the plugin's Infisical identity (kinds `http` and `mcp`), grouped
  by access bundle.
- **Per-project assignment:** per project, in the plugin settings and in the workspace panel, you switch on
  whole access bundles or open a bundle and pick single services. A whole bundle follows the bundle in
  Infisical: a service added to it later reaches the project's next session without a change in Paseo. Each
  bundle card shows how much of it is assigned, also when it is closed: in words (*2 of 5*) and as a bar along
  its top edge that fills from the left, completely for a whole bundle. Every project in
  the list shows a one-line summary. Switching off a single service of a whole bundle keeps the rest
  of that bundle as single services. Assignments are stored per Paseo project (also for projects without
  Git). Projects without their own list use the host defaults, which are empty out of the box.
- **Session at launch:** before an agent opens, a terminal starts or a `paseo.json` setup/teardown command
  runs, the plugin fetches a session for the project's services and passes it as environment variables.
- **Reuse and renewal:** one session per project is reused. When less than half of its lifetime is left, a new
  one is fetched in the background for the following launches; the old one stays valid until it expires. While a session is reused, launches
  get exactly the same variables, so a plugin reload does not reopen agents for nothing.
- **Revocation:** when a project's assignment changes (in the settings or the panel), from the panel's
  *Revoke*, when the plugin stops, and at start for sessions an earlier run of this host left behind (for example after the daemon was killed).
  A session that holds a service the assignment no longer reaches, such as one taken out of a whole bundle in
  Infisical, is revoked once the plugin has read the service list again. *Revoke* waits for the project's own
  session requests under way and does not hold up launches of other projects; a stop and a change of the
  connection or the credentials wait for every launch under way. Either way, sessions those launches fetch are
  revoked too. When credentials are replaced or deleted while Infisical cannot be reached, the app says how many
  sessions stay valid.
- **Running agents:** variables only apply at launch. After a change or expiry, running agents and terminals
  of the project lose access within about a minute. The panel then shows *Restart needed* with a button that
  reopens the project's agents (this interrupts a running step). Reopen terminals yourself.
- **Display:** a badge on the workspace row with the number of assigned bundles and single services (read from the saved
  settings only), and session state, errors and services that are no longer granted in the panel.

It does not create or change services, bundles or credentials in Infisical. Its identity only needs the
project role *Member*.

## Settings

| Setting | Meaning |
|---|---|
| Infisical URL | `https://app.infisical.com` (default), `https://eu.infisical.com`, or your own instance. Plain `http://` only for `localhost`, since the login sends the client secret. |
| Agent Vault project ID | *Settings → General → Project ID* in the Agent Vault project |
| Access | Client ID and secret of the identity, stored as files (see [Files the plugin keeps](#files-the-plugin-keeps)) |
| Proxy URL | Scheme, host and port. Infisical documents `http://<host>:17323`; `https://` needs TLS in front of the proxy. Without TLS the token crosses the network in clear text, so use plain HTTP only in a private network. |
| Git addresses | Address prefixes Git should reach through the proxy, separated by commas, such as `https://github.com/acme/`. Needs Git 2.31 or later inside the agents' environment. |
| Session lifetime | Hours, default 24 |
| When no session can be fetched | *Start without services* (default; no access is the safe state, the panel shows the error) or *Refuse the start* |
| Also set as general proxy | Off by default; see below |
| Project name in Infisical | Writes the Paseo project name into the session label and metadata |
| Defaults for new projects | Bundles and services for projects without their own list; empty by default |
| Advanced: client ID file, client secret file | Files you manage instead of the *Machine identity* form; `$CREDENTIALS_DIRECTORY` works |
| Advanced: proxy CA file | The CA path **as agents see it**; empty fetches it from the proxy |

The Claude accounts have a settings document of their own (`claude-accounts`), described in
[Claude accounts](claude-accounts.md). The settings open on an *Overview* tab with the state of both parts.

The settings document is plain JSON on the daemon and is sent to every connected client. It holds paths and
choices, never a secret.

## What a launch gets

| Variable | Content |
|---|---|
| `AGENT_VAULT_PROXY` | The proxy URL with `x-agent-vault:<token>@` in it |
| `INFISICAL_AGENT_VAULT_URL` | The same, under the name Infisical's own agent skill expects |
| `AGENT_VAULT_CA_FILE` | The proxy CA: the path under *Advanced*, else the file fetched from the proxy |
| `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n` | Per Git address whose host a service in the session covers: `http.<address>.proxy`, `http.<address>.sslCAInfo` and `http.<address>.proxyAuthMethod=basic`. Numbering continues after an existing `GIT_CONFIG_COUNT`, so entries set by others stay intact. |
| `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO` | Only with *Also set as general proxy* |

Git picks the proxy by the longest matching address prefix, so only the configured addresses go through the
proxy; everything else connects directly. A configured address is left out for projects whose session has no
service for its host, because the proxy would refuse it. Leave *general proxy* off unless the proxy lets all traffic through:
if it only lets service hosts through, agents can no longer reach their own model.

Other variables of the launch are kept. Plugins run in the order of their IDs and plugins after this one see
the token.

No session is added to:

- agents opened without a workspace (Paseo's internal helpers),
- history-only opens,
- workspaces Paseo marks as untrusted (change requests from forks, Paseo 0.19 and later). The plugin remembers
  the mark in the workspace's metadata and in its own `untrusted.json`, because Paseo reports it only when the
  workspace is created. A fork workspace created while the plugin was not running is therefore not marked. After
  you checked the code, *Allow sessions* in the panel lifts the mark. While `untrusted.json` exists but cannot be
  read, no workspace gets a session. On Paseo 0.18.2 forks are not marked, so their workspaces get sessions like
  any other.

## Files the plugin keeps

Paseo has no data folder for plugins, so the plugin uses `$PASEO_HOME/plugin-data/agent-vault`
(`~/.paseo/plugin-data/agent-vault` by default). The folder is readable only by the daemon user (mode 700).
Paseo does not remove it when you uninstall the plugin.

- `credentials/client-id` and `credentials/client-secret` (mode 600): written when you store the credentials
  under *Machine identity*. They reach the daemon in a plugin call of their own, never in the settings document, and are
  never sent back; the app shows only when they were stored. Paseo does not log the content of plugin calls.
- `proxy-ca.pem` and `proxy-ca.json`: the CA fetched from the proxy and its fingerprint.
- `untrusted.json`: the workspaces marked as untrusted (see [What a launch gets](#what-a-launch-gets)).
- `claude-accounts.json`: the last usage checks of each Claude account (shares, reset times, error kinds), the
  agents moved to another account and the switch log; no text and no token (see
  [Claude accounts](claude-accounts.md#what-is-kept)).
- `claude-waiting.json`: the agents waiting for a Claude account with room (agent ID, project, account, since
  when); no text.
- `claude-model-checks.json`: the usage checks made with the models agents use, per Claude account and model
  (shares, reset times, error kinds); no text and no token.

**Who can read the credentials.** The files belong to the daemon user. Every process of that user can read them,
and that includes every agent Paseo starts as that user. So storing the credentials here only protects them from
other users of the host. If agents must not reach them, run agents as another user or in containers, or keep the
credentials outside the daemon user's reach, such as with systemd `LoadCredential=`:

```ini
[Service]
LoadCredential=agent-vault-client-id:/etc/paseo/agent-vault-client-id
LoadCredential=agent-vault-client-secret:/etc/paseo/agent-vault-client-secret
```

Then name `$CREDENTIALS_DIRECTORY/agent-vault-client-id` and `$CREDENTIALS_DIRECTORY/agent-vault-client-secret`
under *Advanced* in the plugin's settings. While these paths are set, the *Machine identity* form stores nothing.

If the daemon later runs as another user, it cannot read the old files, and the plugin refuses a folder that
belongs to another user rather than writing into it. The app cannot fix that: give the folder to the daemon user
(`chown -R`) or delete it by hand, then store the credentials again.

**The proxy CA.** With the CA path under *Advanced* left empty, the plugin fetches the CA from
`<proxy>/_agent-vault/ca` at start, after a change and every six hours, and passes the stored file as
`AGENT_VAULT_CA_FILE`. The settings show its fingerprint and expiry. When the proxy hands out a different CA, the
file is replaced under the same path and the settings show a notice until you dismiss it; if nobody renewed the
proxy's certificate, check the proxy. Over an `http://` proxy URL the CA can be swapped in transit, like the
session token. Agents in a container or under another user cannot read the plugin's folder: download the CA
from *Proxies → Certificate Authority* in Infisical, put it where the agents see it, and enter that path under
*Advanced*. A path set there is used as is and nothing is fetched.

## Sessions in Infisical

Each session carries the label `paseo <project name>` and the metadata `app=paseo`, `paseo-host=<host id>`,
`paseo-project=<Paseo project id>` and, unless switched off, `paseo-project-name`. Label and metadata stay in
Infisical's logs. The host ID (machine name plus a hash of the Paseo home) lets several daemons share one
identity: at start each one revokes only its own leftovers. If Infisical cannot be reached then, the plugin
tries again every five minutes. A session request that gets no clear answer may still have created a session;
the plugin looks for it a few minutes later, also after a change of the connection or the credentials: the
previous connection then looks with the access token it has. If that token is no longer accepted, the log says
that sessions of the previous connection may stay active until they expire. A revocation the previous
connection can no longer make is left to the check of the connection in use, which finds the session when it
uses the same Infisical, project and identity; the log says so once.

Revocation reaches the proxy within its poll interval (60 seconds by default). Revoking at stop is best
effort: Paseo terminates a stopping plugin after two seconds. At stop the plugin also looks for sessions a
request without an answer may have left. When the stop runs out of that time (a launch under way holds it up)
or cannot look, the log says so, and the next start's check revokes what is left. That is why the plugin also
cleans up at start.

Sessions and the Infisical access token live only in the plugin's memory; tokens and the client secret are never
logged or shown, and the panel shows only "valid until". The connection test's session carries the label
`paseo connection test` and the metadata `paseo-probe`, lives one minute and is revoked right away.
