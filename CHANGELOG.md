# Changelog

## 1.1.0

- A service a bundle leaves out because it shares a host with another one gets a *Use … instead* action
- The project list shows how many services are left out
- README: how to harden the host identity (trusted IPs, small bundles, secret rotation) and when per-project
  separation is a security boundary
- `npm run smoke` checks the plugin's assumptions against a real Infisical and proxy
- Typecheck and tests run on every pull request

## 1.0.1

- Unsaved changes are outlined in red, at the top of the page and under each edited section
- Unsaved changes are kept when you leave the settings page and come back, while Paseo stays open
- Git addresses are separated by commas, matching the one-line field

## 1.0.0

- First release: per-project Infisical Agent Vault sessions for agents, terminals and setup commands, with
  access bundles or single services, a connection test, the proxy CA fetched from the proxy and credentials
  stored by the plugin
