# Agent Vault for Infisical

> Community plugin, not affiliated with or endorsed by Infisical or Paseo.
>
> **Note:** This plugin was developed with the help of AI coding agents, carefully and to the best of my
> knowledge. It has not had an independent review or security audit. Read the code and the
> [separation notes](#separation-read-this-first) before you rely on it.

A [Paseo](https://paseo.sh) plugin that gives coding agents short-lived
[Infisical Agent Vault](https://infisical.com/docs/documentation/platform/agent-vault/overview) sessions,
chosen per project.

Agent Vault is a proxy that adds credentials to requests on their way out. An agent never holds a key; it
holds a *session*: a proxy address with a token. Without this plugin you create sessions by hand in the
Infisical dashboard and put them on the host. With it, you pick the access bundles (or single services) each Paseo project may use, and
every agent, terminal and setup command started in that project gets a fresh session for exactly those
services.

Per-project separation is a security boundary only when agents run isolated, in separate containers or as
separate users. On a shared user it keeps projects tidy, nothing more; see
[Separation](#separation-read-this-first).

## Set up

You need Paseo 0.18.2 or later with plugins switched on (`"pluginsEnabled": true` in the daemon's
`config.json`), an Infisical Agent Vault project (Agent Vault is a preview feature) with a running proxy, and
access bundles that hold the services you want to hand out. Install the plugin on the daemon host:

```bash
paseo plugin install github:mygrexit/paseo-infisical-agent-vault
```

The labels below follow Infisical's web app as of December 2026. Agent Vault is in preview, so some of them may
have moved since.

1. **Create a machine identity for this host.** In Infisical open the Agent Vault project (*Home → Agent
   Vault →* your project), then *Access Control → Machine Identities → Add Machine Identity*. On the tab
   *Create New*, enter a name such as `paseo-<host>`, keep the role **Member** and click *Create*. The identity
   gets Universal Auth right away, with a lockout after 3 failed logins.
   An identity that already exists works too (tab *Assign Existing*), as long as it uses Universal Auth and has
   the role Member in this project. An organization role alone is not enough.
2. **Create a client secret.** Open the identity, then *Authentication → Universal Auth*. Copy the
   *Client ID*. Under *Client Secrets* click *Add Client Secret*, enter a description (TTL and number of uses can
   stay empty) and click *Create*. Infisical shows the secret **only once**, so copy it now.
3. **Grant the access bundles.** Under *Access Bundles*, open the menu of each bundle whose services Paseo should
   hand out, choose *Manage Access*, find the identity under *No Access* and click *Grant Access*. Changes save
   automatically. The plugin offers exactly the `http` and `mcp` services in these bundles.
4. **Note the project ID and the proxy address.** The project ID is under *Settings → General → Project ID*
   (and in the address bar: `…/projects/agent-vault/<project id>/…`). Under *Infrastructure → Proxies*, check
   that your proxy is *Healthy*. Infisical does not show the proxy's address; it is the host the proxy runs on,
   port 17323 unless you changed it, such as `http://agent-vault.internal:17323`.
5. **Connect Paseo.** In Paseo open *Settings*, pick the host, then *Plugins → Agent Vault*:
   - Under *Infisical*, enter the Infisical URL (`https://app.infisical.com`, `https://eu.infisical.com`, or your
     own instance) and the project ID. Under *Proxy*, enter the proxy URL. Click *Save*.
   - Under *Machine identity*, paste the client ID and secret and click *Store*. Save the Infisical URL first:
     the plugin logs in with the stored credentials right away, at the URL then saved, which the form shows. To
     move the host to another Infisical, change the URL first, then store that instance's credentials. The
     plugin then tests the connection: it
     checks the settings, the credentials, the login, the project, the granted services and the proxy, fetches
     a one-minute test session and revokes it right away. The first failing step is marked with what to do.
   - Once *Status* at the top says *Connected*, click *Edit* next to a project under *Projects* and switch on its
     access bundles, or open a bundle with *Choose* to pick single services. The *Agent Vault* panel of a
     workspace has the same switches. The next agent or terminal you start in that project can use them.
   - Once connected, the setup sections fold away behind *Setup → Connection settings*; *Show* opens them again.

The proxy's CA certificate is fetched from the proxy, so there is nothing to enter for it. Read the next section
before you rely on the per-project assignment.

## When the test fails

| Message | Cause | Fix |
|---|---|---|
| *Set the Agent Vault project ID.* (or another field) | A required setting is empty | Fill it in under *Infisical* or *Proxy* and save |
| *Cannot read the client secret file … (ENOENT)* or *(EACCES)* | The file does not exist, or the daemon user may not read it | Store the credentials under *Machine identity*, or fix the path or the file's owner and mode |
| *The client secret file … is empty* | The file holds no value | Store the credentials again |
| *Infisical is not reachable at … (ENOTFOUND)* | Wrong Infisical URL, or no network from the daemon host | Check the URL; cloud projects are on `app.infisical.com` (US) or `eu.infisical.com` (EU) |
| *Login to Infisical failed: Invalid credentials* | Wrong client ID or secret, a revoked or expired secret, or the identity lives on another Infisical instance | Create a new client secret (step 2) and store it |
| *… temporarily locked …* | Infisical locked the login after repeated failures (by default 3 within 30 seconds, for 5 minutes) | Wait for the lockout to end, then test once with corrected credentials |
| *… Not tried again with the same credentials for a minute …* | The same credentials were refused less than a minute ago; the plugin does not retry them, to stay clear of the lockout | Store corrected credentials, or wait a minute |
| *Infisical refused GET /api/v1/agent-vault/services: You are not a member of this project …* | Wrong project ID, or the identity is not a member of the Agent Vault project | Check the project ID (step 4) and add the identity with the role Member (step 1) |
| *The identity has no services* | No access bundle is granted to the identity, or the bundles hold no `http` or `mcp` service | Grant a bundle (step 3) |
| *The proxy is not reachable at … (ECONNREFUSED)* or *did not answer in time* | Wrong host or port, the proxy is down, or a firewall is in the way | Check the address and that the proxy is *Healthy* |
| *The proxy at … answered HTTP 404 for /_agent-vault/ca* | The address points at something other than the Agent Vault proxy, such as Infisical itself | Enter the proxy's address |
| *The daemon host does not trust the TLS certificate of the proxy …* | An `https://` proxy with a certificate from a private CA | Give the proxy a certificate the host trusts, or start the daemon with `NODE_EXTRA_CA_CERTS` |
| *The test session was fetched but could not be revoked* | Infisical did not accept the revocation in time | Nothing to do: the test session expires after one minute |
| *Files you manage* instead of the form | *Advanced* names credential files, so the form stays out of it | Clear both paths under *Advanced* to use the form |
| *… belongs to another user* | The plugin's folder was created by another user, such as an earlier daemon run as root | Give the folder to the daemon user, or delete it and store the credentials again |

Problems that only show up at a launch are listed in the workspace panel: services that are no longer granted,
two services that cover the same host, and *Agent Vault did not answer within 10 s* when Infisical is slow (the
launch then starts without services, unless the settings say to refuse it).

## Separation: read this first

The per-project assignment only separates projects when **agents of different projects cannot read each
other**, for example because each project runs in its own container or as its own user. Otherwise every agent
can read the other agents' environment (and with it their session tokens), the plugin's settings and the
credential files, and the assignment is a convenience, not a boundary.

The plugin is no sandbox. Paseo runs plugins unsandboxed as the daemon user. Anyone who can manage the Paseo
daemon (everyone with its password) can change the assignment.

## Harden the host identity

The machine identity can open sessions for every service in the bundles granted to it. Whoever holds its client
secret can do the same from anywhere Infisical accepts the login. Keep that reach small:

- **Trusted IPs.** Open the identity, then *Authentication → Universal Auth* and edit it. Set *Client Secret
  Trusted IPs* and *Access Token Trusted IPs* to the address the daemon host reaches Infisical from (a single IP
  or a small range) instead of `0.0.0.0/0`. A copied secret then does not work from anywhere else.
- **Least-privilege bundles.** Grant the host identity only the bundles its projects need, and prefer small
  bundles of related services over one bundle with everything. Give each host its own identity, so revoking one
  host does not touch the others. Keep read-only and writing services for the same API in separate bundles, so a
  project that only reads does not get write access along with them.
- **Short-lived, rotated secrets.** Give client secrets a TTL (such as 90 days) when you create them. To
  rotate, create a new secret, click *Replace* under *Machine identity* in the plugin settings and store it,
  wait for *Connected*, then revoke the old secret in Infisical. Replacing revokes the host's sessions, so
  running agents need a restart.
- **Lockout.** Keep Universal Auth's lockout after failed logins switched on; the plugin stops retrying refused
  credentials for a minute so it does not trigger the lockout itself.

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


## Files the plugin keeps

Paseo has no data folder for plugins, so the plugin uses `$PASEO_HOME/plugin-data/agent-vault`
(`~/.paseo/plugin-data/agent-vault` by default). The folder is readable only by the daemon user (mode 700).
Paseo does not remove it when you uninstall the plugin.

- `credentials/client-id` and `credentials/client-secret` (mode 600): written when you store the credentials
  under *Machine identity*. They reach the daemon in a plugin call of their own, never in the settings document, and are
  never sent back; the app shows only when they were stored. Paseo does not log the content of plugin calls.
- `proxy-ca.pem` and `proxy-ca.json`: the CA fetched from the proxy and its fingerprint.
- `untrusted.json`: the workspaces marked as untrusted (see [What a launch gets](#what-a-launch-gets)).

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

## Settings

| Setting | Meaning |
|---|---|
| Infisical URL | `https://app.infisical.com` (default), `https://eu.infisical.com`, or your own instance. Plain `http://` only for `localhost`, since the login sends the client secret. |
| Agent Vault project ID | *Settings → General → Project ID* in the Agent Vault project |
| Access | Client ID and secret of the identity, stored as files (see above) |
| Proxy URL | Scheme, host and port. Infisical documents `http://<host>:17323`; `https://` needs TLS in front of the proxy. Without TLS the token crosses the network in clear text, so use plain HTTP only in a private network. |
| Git addresses | Address prefixes Git should reach through the proxy, separated by commas, such as `https://github.com/acme/`. Needs Git 2.31 or later inside the agents' environment. |
| Session lifetime | Hours, default 24 |
| When no session can be fetched | *Start without services* (default; no access is the safe state, the panel shows the error) or *Refuse the start* |
| Also set as general proxy | Off by default; see below |
| Project name in Infisical | Writes the Paseo project name into the session label and metadata |
| Defaults for new projects | Bundles and services for projects without their own list; empty by default |
| Advanced: client ID file, client secret file | Files you manage instead of the *Machine identity* form; `$CREDENTIALS_DIRECTORY` works |
| Advanced: proxy CA file | The CA path **as agents see it**; empty fetches it from the proxy |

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

## Limits

- Only `http` and `mcp` services are listed.
- Two services with an identical host pattern entry (`host:port`, port 443 when omitted) cannot share a
  session. The settings and the panel do not let you switch on the second single service and say why, also when
  another window assigned the first one meanwhile. A service that a whole bundle brings in is left out when it
  shares a host with a service already assigned, also when it joins the bundle later; the bundle and the panel
  name it.
- A session holds at most 50 services, and an assignment at most 50 entries; a whole bundle counts as one.
- Whole bundles are matched by name: after renaming a bundle in Infisical, switch it on again under its new name.
- Assignments with whole bundles need this version or later. Switch bundles off before going back to an older
  version, or its settings check rejects the document.
- Assigned services and bundles that are no longer granted are left out of new sessions and listed in the panel.
- A plugin reload or daemon restart ends all sessions. Paseo then reopens running agents before their next
  prompt with a new session; a running step is not interrupted.
- The plugin sets `http.<address>.sslCAInfo` for Git, not `http.proxySSLCAInfo`. An `https://` proxy therefore
  needs a certificate the agent's system already trusts.
- The host ID is the machine name plus a hash of the Paseo home's path. Two daemons on machines with the same
  name and the same Paseo home path get the same ID, so each one's start revokes the other's sessions as
  leftovers. Give such machines different names.
- Paseo reports an untrusted workspace after creating it (`workspace.create.after`) and does not wait for
  plugins. A launch that comes right with the creation can start before the mark is recorded and get a session.
- The fetched proxy CA is kept in one file. After the proxy URL changes, agents started before keep that path,
  which then holds the new proxy's CA; restart them. The connection test stores the CA it fetched from the
  saved proxy URL, also before the plugin has applied that URL.

## Development

```bash
npm install
npm run typecheck
npm test
```

The tests run without network against a stand-in for the Infisical API (`test/mock-infisical.ts`). Before you
fix a bug, read [CONTRIBUTING.md](CONTRIBUTING.md): it asks whether the bug is a one-off or part of a class.
[docs/infisical-api.md](docs/infisical-api.md) lists the Infisical behavior the plugin relies on, as checked
against Infisical Cloud.
[docs/invariants.md](docs/invariants.md) lists the invariants the tests check and how to run the random tests
with other seeds.

`npm run smoke` checks that behavior against a real Infisical and proxy: login, service list, a session with
one whole bundle, a request the proxy brokers and one it refuses, the host conflict between two services, and
revocation. Use a test identity with test bundles; the script revokes every session it opens and never prints
tokens or secrets.

```bash
SMOKE_INFISICAL_URL=https://eu.infisical.com \
SMOKE_PROXY_URL=https://proxy.example.com:17324 \
npm run smoke
```

It reads `client-id`, `client-secret` and `project-id` from `~/.config/paseo-agent-vault` (or
`SMOKE_CREDENTIALS_DIR`). The other settings are listed at the top of [scripts/smoke.ts](scripts/smoke.ts).

## License

[MIT](LICENSE)
