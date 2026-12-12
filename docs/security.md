# Security

## Separation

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

## Claude accounts

The plugin holds no Claude token: its usage checks carry `Authorization: Bearer placeholder`, and the gateway puts
in the account's token. The checks go only to the gateway address in the settings, follow no redirect, and their
answers are dropped unread except for the status and the limit headers. The plugin keeps shares, reset times,
account names and the switch log, never a question, an answer or a token. `CLAUDE_GATEWAY_ACCOUNT` names an
account, it grants nothing: whoever reaches the gateway reaches every account on it, and an agent can set the
variable itself. Separate accounts at the gateway, not in the plugin.
