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
3. In Paseo, open *Settings → Plugins → Agent Vault*, enter the Infisical URL, project ID and proxy URL, save,
   then store the client ID and secret. The plugin tests the connection step by step.
4. Under *Projects*, switch on bundles or single services per project. The next agent or terminal started in
   that project gets them.

[Setup](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/setup.md) has every click in Infisical and Paseo and what to do when the connection test fails.

## Documentation

- [Setup](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/setup.md): installation, Infisical click paths, connection test messages
- [Security](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/security.md): when the per-project separation holds, and how to harden the host identity
- [Reference](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/reference.md): what the plugin does, settings, the variables a launch gets, the files it
  keeps, sessions in Infisical
- [Limits](https://github.com/mygrexit/paseo-infisical-agent-vault/blob/main/docs/limits.md)
- [CHANGELOG](CHANGELOG.md) and [CONTRIBUTING](CONTRIBUTING.md)

## License

[MIT](LICENSE)
