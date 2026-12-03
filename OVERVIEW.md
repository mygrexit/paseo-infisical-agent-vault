Gives agents, terminals and setup commands short-lived Infisical Agent Vault sessions, chosen per project.
Agent Vault is a proxy that adds credentials on the way out, so agents get a proxy address with a session
token and never a key.

In the plugin settings, or in a workspace's Agent Vault panel, you switch on the access bundles each project
may use, or pick single services from them. At every launch the plugin fetches or reuses a session for exactly
those services and passes it as `AGENT_VAULT_PROXY`,
`INFISICAL_AGENT_VAULT_URL` and `AGENT_VAULT_CA_FILE`, plus Git settings for the addresses you configure.
Sessions are renewed after half their lifetime and revoked when the assignment changes, from the panel, when
the plugin stops and, for leftovers of a killed daemon, at start.

Setup: an Infisical machine identity with Universal Auth, added to the Agent Vault project with the role
Member and the wanted access bundles granted to it. Enter its client ID and secret in the plugin settings
(stored as files only the daemon user can read, never in the settings) or name files you manage. *Test the
connection* checks login, project, services and proxy step by step. The proxy CA is fetched from the proxy
unless you set a path.

The per-project assignment only separates projects whose agents cannot read each other, such as separate
containers or users. Otherwise agents can read each other's environment. Requires Paseo 0.18.2 or later.

Community plugin, not affiliated with or endorsed by Infisical.
