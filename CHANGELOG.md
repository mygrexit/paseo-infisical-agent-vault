# Changelog

## 1.3.1

- A model with a limit of its own (such as a weekly window for one model) is seen: every window of a check's
  answer is read and shown, accounts are checked also with the models agents use now, and an agent opens on,
  moves to and waits for an account with room for its model
- A move to another account ends once the account left has room again by a check, so an account reset early is
  taken back within one round instead of at the reset its limit named

## 1.3.0

- An agent left waiting because every Claude account was at its limit goes on by itself once an account has
  room, also after a restart, while automatic switching is on; writing to it or archiving it ends the wait, and
  a notification tells when it could not be opened again. The tab lists waiting agents
- A full account is checked again 30 seconds after its reset, and an account whose limit ended since its last
  check is checked before an agent opens on it, so a start right after a reset gets it
- A refusal ends with the reset that was ahead when it was found, no longer with a later one
- Notifications and Paseo's usage cards say how long until an account is free, never a clock time in the
  daemon's time zone
- Account names are lowercase letters and digits only, as the gateway takes them

## 1.2.0

- Claude accounts: choose the Claude account each agent uses (active account, or one per project) through
  `CLAUDE_GATEWAY_ACCOUNT`, for agents that reach Claude through a gateway holding several accounts
- Each account's 5-hour and weekly limits, checked every 10 minutes, on the new *Claude accounts* tab and in
  Paseo's usage list, with the pace, the token's end and a clear next step when a check fails
- A recommendation of the account that lasts longest, and optional automatic switching of agents that stopped
  at their account's limit, with a notification and a log of every switch
- The settings open on an *Overview* tab; the Agent Vault settings moved to their own tab
- Status pills carry an icon as well as a colour

## 1.1.1

- A fetched proxy CA is handed to launches only once its record is written, and a stop waits for writes under
  way, so a restart right after the first fetch still finds the CA
- Releases from GitHub Actions are staged on npm and go live once a maintainer approves them

## 1.1.0

- A service a bundle leaves out because it shares a host with another one gets a *Use … instead* action
- The project list shows how many services are left out
- README: how to harden the host identity (trusted IPs, small bundles, secret rotation) and when per-project
  separation is a security boundary
- `npm run smoke` checks the plugin's assumptions against a real Infisical and proxy
- Typecheck and tests run on every pull request
- Releases are published to npm from GitHub Actions, with provenance
- Untrusted workspaces stay blocked after a restart even when their metadata could not be written
- A session token only goes to the proxy of the connection that issued it, also when settings change during a start
- Sessions fetched while a project was revoked or the plugin stopped are revoked instead of kept
- A session that holds a service no longer assigned is revoked instead of reused
- Sessions left over from an earlier run are looked for again after an outage at start
- Replacing or deleting credentials reports sessions that could not be revoked
- The Infisical URL takes plain http only for localhost; error messages never repeat secrets
- Switching off one service of a bundle no longer turns a left-out service into a clashing one
- Switching off one service of a bundle takes in the members that were left out only because of it
- Settings fields are locked while a save runs
- *Restart needed* names why the agents' own sessions ended, not why an earlier one did
- A service list refresh that ends after a newer one no longer replaces its result
- No session is fetched with the old Infisical connection while its sessions are revoked, and the old client no
  longer logs in again, so it cannot send newly stored credentials to the previous Infisical
- A service taken out of a bundle is revoked from older sessions too, and from a session fetched meanwhile
- A start uses one set of settings for its session, proxy URL, CA and Git entries; a start under way when the
  proxy changes finishes with the settings it began with, the next start gets the new ones
- Stop and changes of the connection or credentials wait for starts under way, so sessions those starts fetch
  are revoked too, and run one after another; starts wait for them within their 10 s
- *Revoke* waits for the project's own session requests under way, so sessions they fetch are revoked too, and
  no longer holds up starts in other projects
- A credential change connects with the settings as saved, also during a connection change
- Settings saved while a change or the revocation after an assignment change runs reach the next start at once
- Starts that wait while the plugin stops get no session
- A catalog or CA refresh from the panel reads anew instead of joining a read that began before
- A session that holds a service taken out of a bundle is revoked once the service list is read, not only at
  the project's next start
- An unreadable `untrusted.json` blocks sessions until it can be read again; the panel shows workspaces blocked
  only through this file
- A newer settings change made during the start is no longer replaced by the first read
- A session request without an answer is followed by a check for the session a few minutes later, also when a
  check for leftovers is running or the connection changes meanwhile (then the previous connection looks with its
  access token, and the log says when it cannot); the check for leftovers repeats when Infisical lists more than
  5,000
- A stop that runs out of time before every session is revoked says so in the log
- Secrets are removed from error messages before they are shortened
- `npm run smoke` refuses a plain-http Infisical URL other than localhost, like the plugin
- Credential saves and deletes run one at a time
- `docs/invariants.md` lists the invariants the tests check; the typecheck catches unchecked array and record
  access
- The machine identity form shows which Infisical URL stored credentials are used with; the setup guide says to
  save the URL first
- A credential save the plugin refuses (such as a secret with a space in it) changes nothing and revokes no
  session
- At stop the plugin looks for sessions a request without an answer may have left, and the log says when it
  could not and the next start has to
- Switching on a service that shares a host with one assigned meanwhile in another window leaves the assignment
  as it is and says why
- README: limits for machines with the same name and Paseo home, untrusted workspaces right at creation, and
  the single proxy CA file

## 1.0.1

- Unsaved changes are outlined in red, at the top of the page and under each edited section
- Unsaved changes are kept when you leave the settings page and come back, while Paseo stays open
- Git addresses are separated by commas, matching the one-line field

## 1.0.0

- First release: per-project Infisical Agent Vault sessions for agents, terminals and setup commands, with
  access bundles or single services, a connection test, the proxy CA fetched from the proxy and credentials
  stored by the plugin
