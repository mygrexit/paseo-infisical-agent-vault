Gives agents, terminals and setup commands short-lived Infisical Agent Vault sessions, chosen per project.
Agent Vault is a proxy that adds credentials on the way out, so agents get a proxy address with a session
token and never a key.

In the plugin settings, or in a workspace's Agent Vault panel, you switch on the access bundles each project
may use, or pick single services from them. At every launch the plugin fetches or reuses a session for exactly
those services and passes it as `AGENT_VAULT_PROXY`,
`INFISICAL_AGENT_VAULT_URL` and `AGENT_VAULT_CA_FILE`, plus Git settings for the addresses you configure.
Sessions are renewed after half their lifetime and revoked when the assignment changes, from the panel, when
the plugin stops and, for leftovers of a killed daemon, at start.
*Also set as general proxy* (off by default) additionally sets `HTTPS_PROXY`, `HTTP_PROXY` and their
lowercase forms, and with a CA also `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `GIT_SSL_CAINFO`, so all
traffic of the launch goes through the proxy. Leave it off unless the proxy lets all traffic through; a proxy
that only passes service hosts would also cut agents off from their model.

Setup: an Infisical machine identity with Universal Auth, added to the Agent Vault project with the role
Member and the wanted access bundles granted to it. Enter its client ID and secret in the plugin settings
(stored as files only the daemon user can read, never in the settings) or name files you manage. *Test the
connection* checks login, project, services and proxy step by step. The proxy CA is fetched from the proxy
unless you set a path.

Per-project separation is a security boundary only when agents run isolated, such as in separate containers
or as separate users. Otherwise agents can read each other's environment. Requires Paseo 0.18.2 or later.

Optionally it also chooses the Claude account each agent uses, when agents reach Claude through a gateway
that holds several accounts: it sets `CLAUDE_GATEWAY_ACCOUNT` at every open, shows each account's 5-hour and
weekly limits on its own tab and in Paseo's usage list, recommends the account that lasts longest and, when
switched on, moves an agent that stopped at its limit to another account, or lets it go on once an account has
room again. It holds no token.

Community plugin, not affiliated with or endorsed by Infisical.
