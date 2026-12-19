# Recommended hardening

The plugin is no sandbox: it runs inside the Paseo daemon, as the daemon user ([Security](security.md#separation)).
This page says what you get for free, what is simple to add, and what a fully hardened host looks like, in three
steps. Each step and each topic has a fixed anchor (such as `#simple-host-identity`) that stays when a heading is
reworded, so other pages and checklists can point to it.

<a id="standard"></a>

## Standard: what the plugin does on its own

Nothing to set up. Each item links to the paragraph of [Security](security.md) that explains it.

<a id="standard-program-check"></a>

### Every program checked before it starts

Before each run the plugin checks who can change the program it starts: the box command
([Security](security.md#box-command-check)) and `paseo`, which it looks up on the daemon's `PATH` itself
([Security](security.md#paseo-cli-check)), and every folder of the `PATH` each of them gets, where `paseo` finds
its `node` and the box command finds `podman`. A program another user could swap is not started.

<a id="standard-no-program-from-settings"></a>

### No program named by a setting

The box command comes only from the daemon's environment, `paseo` only from the daemon's `PATH`; no setting a
connected app can change names a program ([box command](security.md#box-command-start),
[Paseo CLI](security.md#paseo-cli-start)).

<a id="standard-environment-allowlist"></a>

### Only the variables a program needs

The box command and `paseo` get a short list of the daemon's variables, never a token, credential path or proxy
variable of this plugin ([box command](security.md#box-command-start), [Paseo CLI](security.md#paseo-cli-start)).

<a id="standard-no-shell"></a>

### No shell

Every program runs without a shell, in the folder `/`, with arguments only from the plugin's own builders
([box command](security.md#box-command-arguments), [Paseo CLI](security.md#paseo-cli-arguments)).

<a id="standard-output-kept-out"></a>

### A program's output stays out of logs and answers

([box command](security.md#box-command-output), [Paseo CLI](security.md#paseo-cli-arguments))

<a id="standard-one-log-line-per-value"></a>

### One log line per value

A value from outside cannot add a line to the daemon log that looks like the plugin's
([Security](security.md#log-lines)).

<a id="standard-typed-name"></a>

### The typed name before deleting data

*Delete Box, Files and Chats* unlocks only once the box name is typed; it guards against slips, not against anyone
([Security](security.md#box-delete)).

<a id="standard-claude-accounts"></a>

### No Claude token in the plugin

([Security](security.md#claude-accounts))

<a id="standard-messages-listener"></a>

### The messages listener on one chosen address

([Security](security.md#messages-listener))

<a id="standard-paseo-git"></a>

### Paseo's own Git

What the plugin itself does against [Paseo's own Git on the host](#hardened-paseo-git) follows in a later release.

<a id="simple"></a>

## Simple: little effort, large gain

<a id="simple-own-user-or-vm"></a>

### An own user or an own VM for Paseo

Run the Paseo daemon as a user of its own, with no `sudo` and no other job, or in a VM of its own. Every agent the
daemon starts outside a box, and every program Paseo runs on the host
([Limits](limits.md#boxes-what-paseo-runs-on-the-host)), can then reach only that user's files, not your own home,
keys or other services.

<a id="simple-agent-tools-off"></a>

### Paseo's agent tools off

Paseo's agent tools let an agent talk to the daemon, with one token for all agents and no project boundary. Turn them
off in Paseo's `config.json`:

```json
{ "daemon": { "tools": { "enabled": false } } }
```

[Messages and scheduled runs](messages.md) gives back the two things agents lose (asking another project, scheduling
a check), only where you allow them.

<a id="simple-systemd-options"></a>

### systemd options for the daemon

The options that restrict the daemon's unit, and those that break the plugin with their reason, follow here once they
are checked on a real host.

<a id="simple-host-identity"></a>

### Harden the host identity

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

<a id="simple-paseo-json-services"></a>

### No services from `paseo.json`

A project's `paseo.json` can name services. Their `servicePorts.portScript` runs on the host as the daemon user,
outside the box, and no plugin hook reaches it ([Limits](limits.md#boxes-what-paseo-runs-on-the-host)). An agent can
write that file. Do not start such services from Paseo.

<a id="simple-host-address"></a>

### The daemon on loopback or a Unix socket

From a box, Podman's address for the host, `169.254.1.2`, reaches every service of the host that listens on more than
loopback. Keep the daemon on loopback (Paseo's default, `127.0.0.1:6767`) or put it on a Unix socket
(`daemon.listen` in Paseo's `config.json`, or `PASEO_LISTEN`, such as `/run/paseo/paseo.sock`), and do the same for
every other service of the host that boxes need not reach. A listener of the plugin that has to be reachable from
outside (such as the messages listener on a private network) is reachable from every box too, and then relies on its
own check alone.

<a id="hardened-host"></a>

## What a hardened host looks like

**As is, no support.** This step describes a host; it is no product, no package and no setup the plugin checks.
Follow it on your own judgement.

<a id="hardened-own-vm-network"></a>

### An own VM in an own network

The daemon and its boxes run in a VM of their own, in a network of its own that does not reach your home or office
network. A box that breaks out reaches that VM, not your other machines.

<a id="hardened-firewall"></a>

### A firewall

The VM lets out only what the agents and the daemon need (Infisical, the token gateway, Git hosts, package
mirrors) and lets in only the way you reach Paseo (such as a VPN), nothing else.

<a id="hardened-host-address"></a>

### Podman's address for the host blocked

The firewall blocks `169.254.1.2` for the daemon user, so no box reaches a service of the host, whatever address it
listens on. Rootless Podman may pass that traffic on through a helper process of the daemon user, so the packets
the host sees need not name `169.254.1.2`: write the rule for what your network setup shows, then try from inside a box
that a service of the host no longer answers.

<a id="hardened-root-owned-starter"></a>

### A root-owned starter as the launch wrap's target

Paseo starts agents through the program a plugin sets as its launch wrap. On a hardened host that program, and every
folder above it, belongs to root, and it builds the box from fixed rules: the daemon user can run it but not change
it, so neither an agent nor a program running as the daemon user can loosen the box.

<a id="hardened-token-gateway"></a>

### A token gateway

No real token reaches a box. Agents get only a placeholder or a short-lived session, and a gateway outside the box
puts the real token in on the way out: Infisical Agent Vault for services, a gateway such as the one in
[Claude accounts](claude-accounts.md) for Claude. A box that leaks its environment leaks nothing that works elsewhere.

<a id="hardened-paseo-git"></a>

### Paseo's own Git on the host

Paseo runs Git as the daemon user, on the host, in every project and worktree folder
([Limits](limits.md#boxes-what-paseo-runs-on-the-host)). The agent in the box writes the repository's `.git/config`,
and Git runs the commands named there (filters, `credential.helper`, `core.sshCommand`): a way around the box. Git's
check of the folder's owner does not help, because Paseo sets `GIT_DIR` itself for some calls, and Git then skips that
check.

A hardened host puts a root-owned Git lock early on the daemon's `PATH`: a `git` that refuses to run under the
project and box folders (such as `/srv/projects` on `server-a`) and passes every other call to the real Git. Paseo
then shows those projects as plain folders, without its Git view and without worktrees through Paseo; Git work
happens inside the boxes.
