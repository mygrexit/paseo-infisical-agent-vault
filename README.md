# Agent Vault for Infisical

> Community plugin, not affiliated with or endorsed by Infisical or Paseo.
>
> **Note:** This plugin was developed with the help of AI coding agents, carefully and to the best of my
> knowledge. It has not had an independent review or security audit. Read the code and the
> [security notes](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/security.md) before you rely on it.

A [Paseo](https://paseo.sh) plugin that gives coding agents short-lived
[Infisical Agent Vault](https://infisical.com/docs/documentation/platform/agent-vault/overview) sessions,
chosen per project.

Agent Vault is a proxy that adds credentials to requests on their way out. An agent never holds a key; it
holds a *session*: a proxy address with a token. Without this plugin you create sessions by hand in the
Infisical dashboard and put them on the host. With it, you pick the access bundles (or single services) each
Paseo project may use, and every agent, terminal and setup command started in that project gets a fresh session
for exactly those services. Sessions are renewed in the background and revoked when the assignment changes, from
the workspace panel and when the plugin stops.

**Per-project separation is a security boundary only when agents run isolated**, in separate containers or as
separate users. On a shared user every agent can read the others' environment and the plugin's credential files;
the assignment then keeps projects tidy, nothing more. See [Security](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/security.md).

## Set up

You need Paseo 0.18.2 or later with plugins switched on, and an Infisical Agent Vault project with a running
proxy and access bundles that hold the services you want to hand out.

1. Install *Agent Vault for Infisical* from the plugin store in Paseo, or run
   `paseo plugin install mygrexit/infisical-agent-vault` on the daemon host.
2. In Infisical, add a machine identity with Universal Auth to the Agent Vault project as **Member**, create a
   client secret and grant it the access bundles.
3. In Paseo, open *Settings → Plugins → Agent Vault* (the *Agent Vault* tab), enter the Infisical URL, project ID and proxy URL, save,
   then store the client ID and secret. The plugin tests the connection step by step.
4. Under *Projects*, switch on bundles or single services per project. The next agent or terminal started in
   that project gets them.

[Setup](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/setup.md) has every click in Infisical and Paseo and what to do when the connection test fails.

## Claude accounts

If your agents reach Claude through a gateway that holds several Claude accounts, the plugin can also choose
the account each agent uses. On the *Claude accounts* tab you list the accounts, choose the active one (or one
per project) and see how much of each account's 5-hour and weekly limit is used (and a model's own limit, for
the models your agents use), checked every 10 minutes and also shown in Paseo's usage list. A failed check says what went wrong and what to do. The tab recommends the
account that lasts longest; *Automatic switching* (off by default) moves an agent that stopped at its limit to
an account with room for its model and lets it go on, and when every account is full, lets it go on once one has room again. The plugin holds no token and keeps only shares, reset times and account names.

[Claude accounts](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/claude-accounts.md) has
what the gateway must provide, every error and its next step, and what is not reliable.

![Settings, Overview tab: one tile each for sessions, Claude accounts and automatic switching](https://raw.githubusercontent.com/mygrexit/paseo-infisical-agent-vault/main/assets/screenshot-overview.png)

![Settings, Claude accounts tab: each account with its 5-hour and weekly limit, one at its limit](https://raw.githubusercontent.com/mygrexit/paseo-infisical-agent-vault/main/assets/screenshot-claude.png)

![Paseo's usage list with one card per Claude account](https://raw.githubusercontent.com/mygrexit/paseo-infisical-agent-vault/main/assets/screenshot-usage.png)

## Documentation

- [Setup](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/setup.md): installation, Infisical click paths, connection test messages
- [Security](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/security.md): when the per-project separation holds, and how to harden the host identity
- [Reference](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/reference.md): what the plugin does, settings, the variables a launch gets, the files it
  keeps, sessions in Infisical
- [Claude accounts](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/claude-accounts.md): the
  gateway it needs, the usage checks, automatic switching and their limits
- [Limits](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/limits.md)
- [CHANGELOG](CHANGELOG.md) and [CONTRIBUTING](CONTRIBUTING.md)

## License

[MIT](LICENSE)
