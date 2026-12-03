# Changelog

## 1.1.0

- A service a bundle leaves out because it shares a host with another one gets a *Use … instead* action
- The project list shows how many services are left out
- README: how to harden the host identity (trusted IPs, small bundles, secret rotation) and when per-project
  separation is a security boundary
- `npm run smoke` checks the plugin's assumptions against a real Infisical and proxy
- Typecheck and tests run on every pull request
- Untrusted workspaces stay blocked after a restart even when their metadata could not be written
- A session token only goes to the proxy of the connection that issued it, also when settings change during a start
- Sessions fetched while a project was revoked or the plugin stopped are revoked instead of kept
- A session that holds a service no longer assigned is revoked instead of reused
- Sessions left over from an earlier run are looked for again after an outage at start
- Replacing or deleting credentials reports sessions that could not be revoked
- The Infisical URL takes plain http only for localhost; error messages never repeat secrets
- Switching off one service of a bundle no longer turns a left-out service into a clashing one
- Edits typed while a save runs are kept

## 1.0.1

- Unsaved changes are outlined in red, at the top of the page and under each edited section
- Unsaved changes are kept when you leave the settings page and come back, while Paseo stays open
- Git addresses are separated by commas, matching the one-line field

## 1.0.0

- First release: per-project Infisical Agent Vault sessions for agents, terminals and setup commands, with
  access bundles or single services, a connection test, the proxy CA fetched from the proxy and credentials
  stored by the plugin
