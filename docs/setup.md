# Setup

## Before you start and install

You need Paseo 0.21.0 or later with plugins switched on (`"pluginsEnabled": true` in the daemon's
`config.json`), an Infisical Agent Vault project (Agent Vault is a preview feature) with a running proxy, and
access bundles that hold the services you want to hand out. Install the plugin on the daemon host:

```bash
paseo plugin install mygrexit/infisical-agent-vault
```

Or install *Agent Vault for Infisical* from the plugin store in Paseo.

Do not mark the plugin `required` in Paseo; it is not required. Since Paseo 0.21, a required plugin that stops
unexpectedly stops the whole daemon, and with it every agent on the host.

## In Infisical and Paseo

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
   - Once connected, the setup sections fold away behind *Setup → Connection settings*; *More* opens them again.

The proxy's CA certificate is fetched from the proxy, so there is nothing to enter for it. Read
[Security](security.md) before you rely on the per-project assignment.

## When the test fails

| Message | Cause | Fix |
|---|---|---|
| *Set the Agent Vault project ID.* (or another field) | A required setting is empty | Fill it in under *Infisical* or *Proxy* and save |
| *Cannot read the client secret file … (ENOENT)* or *(EACCES)* | The file does not exist, or the daemon user may not read it | Store the credentials under *Machine identity*, or fix the path or the file's owner and mode |
| *The client secret file … is empty* | The file holds no value | Store the credentials again |
| *The stored client ID and secret do not belong together; store them again* | A save of the credentials was cut off (the daemon or plugin ended during it), so one file is new and the other old | Store the credentials again |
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

## Box overview (optional)

The *Boxes* tab shows each project of the host with its box: the box named like the last folder of the
project's path (`/srv/projects/shop` has the box `shop`), its state, whether its image is current, its preview
address and its role, next to the project's Agent Vault services and Claude account. The same program can also
create, rebuild, stop, start and delete boxes for the tab, and change a box's profile and memory
([Actions](#actions)).

The plugin does not know how your boxes are made. It reads them from a program you name in the daemon's
environment, never in the plugin's settings (see [Security](security.md#box-overview-and-actions)). With systemd, add the
variable to the daemon's unit and restart the daemon:

```ini
[Service]
Environment=AGENT_VAULT_BOX_COMMAND=/usr/local/bin/box
```

Without the variable, or when the program fails, the tab says *No box overview on this host* and still shows
the projects; the daemon log says why it failed.

**How the program is called.** Each time the tab asks (when it opens, every minute while it is open, every 2
seconds while one of its actions runs, and on *Refresh*), the daemon runs, at the same time:

- `<program> ls --json` and `<program> profiles --json` ([Profiles](#profiles)), each with exactly these two
  arguments and no shell, in the folder `/`, as the daemon user;
- with only `PATH`, `LANG`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` from the daemon's environment
  (those that are set), so rootless Podman works and nothing else is passed on;
- each for at most 5 seconds: then the program's process group (the program and what it started in it) is
  killed; after a normal end nothing is killed;
- reading at most 1 MiB from each standard output (more counts as a failure, and the process group is killed
  then, as at an error of the run after it started); the error output is not read. Each has to exit with 0.

The path in the variable has to be absolute.

**What rights it needs.** The file and every folder above it (also where a symlink points) have to belong to root
or the daemon user, and group and others must not be able to write them; `/tmp`-like folders (root's, with the
sticky bit) count as safe. So does every folder of the `PATH` it gets, where it finds `podman` and the
interpreter of a `#!/usr/bin/env` script; an empty or relative `PATH` entry is refused. The exact rule is invariant
B26. A program `root:root` with
mode `0755` in `/usr/local/bin` passes. One that fails is not started: the tab says *No box overview on this host*,
an action fails, and the daemon log names the path and why, such as
`box command: /opt/box/bin is writable by group or others`. After a fix (such as `chmod go-w`), the next read
works again, without a restart.

**What it prints.** A JSON array with one object per box:

| Field | Value |
|---|---|
| `name` | The box name: lower-case letters, digits and hyphens, starting with a letter or digit, at most 63 characters |
| `state` | 1 to 16 lower-case letters, such as `running` or `exited` |
| `imageCurrent` | `true` or `false`: whether the box runs the newest image |
| `preview` | An `https://` address without user name or password, at most 2048 characters, or `null` |
| `role` | At most 64 characters of [plain text](reference.md#plain-text), or `null`; an empty role counts as `null` |
| `profile` | Optional: the box's profile, a name of the profile list ([Profiles](#profiles)), or `null` for Standard |
| `memory` | Optional: the box's memory, `"4g"`, `"8g"` or `"10g"`, or `null` for Standard (6 GB) |

```json
[
  { "name": "shop", "state": "running", "imageCurrent": true, "preview": "https://shop.example.com/", "role": "web", "profile": "lean", "memory": "8g" },
  { "name": "worker", "state": "exited", "imageCurrent": false, "preview": null, "role": null, "profile": null, "memory": null }
]
```

Further fields are ignored. An entry with a missing or invalid value is skipped as a whole, so are all entries of
a name that appears more than once and every entry after the first 1000; the tab says how many were skipped.
Only `profile` and `memory` never skip an entry: missing (older box commands print neither), invalid or unknown,
they read as `null` (Standard), and so does `"6g"`. Output that is not a JSON array counts as a failure.

Two projects whose folders end in the same name get no box, since which one it belongs to cannot be told; that
box is listed under *Other boxes*, as are the boxes that no project's folder names.

### Profiles

`profiles --json` prints the profiles a box can be given, without Standard, as a JSON array:

| Field | Value |
|---|---|
| `name` | The profile name: lower-case letters, digits and hyphens, starting with a letter or digit, at most 32 characters |
| `title` | 1 to 40 characters of [plain text](reference.md#plain-text), not only spaces: what the tab shows to choose it |
| `about` | 0 to 200 characters of [plain text](reference.md#plain-text): one line about it |

```json
[
  { "name": "lean", "title": "Lean", "about": "Fewer tools, faster start." },
  { "name": "web", "title": "Web", "about": "Browsers and tools for web projects." }
]
```

Further fields are ignored. An array of more than 50 entries is refused as a whole, before any entry is read; an
invalid entry is skipped, so are all entries of a name that appears more than once. The run has the same limits
as the box list. When it fails (an exit other than 0, a timeout, more than 1 MiB, output that is not a JSON array,
more than 50 entries, or a box command that does not know `profiles`), the tab offers no profile or memory
change, the box list still shows, and the daemon log gets one line with the reason, never the output.

### Actions

For the buttons of the tab, the daemon runs the same program with one of these argument lists, again without a
shell, in `/`, with the same few variables:

| Arguments | What the program does |
|---|---|
| `new NAME` | Creates the box `NAME` |
| `renew NAME` | Sets the box up again from the current image. The project folder (files, Git repository, work not committed), the box's home (chat histories, settings), the preview port and the role stay; whatever was installed elsewhere in the box is gone |
| `stop NAME` | Stops the box |
| `start NAME` | Starts the box |
| `rm NAME` | Removes only the box's container; its data stays, and opening the project from Paseo builds the box again |
| `rm NAME --data` | Removes the container, the project folder (all files, also work not pushed), the box's home and its preview port. The project in Paseo, the plugin's bundles and the remote repository stay |
| `profile NAME PROFILE` | Gives the box the profile `PROFILE` and sets it up again, like `renew` |
| `profile NAME -` | Gives the box Standard and sets it up again |
| `memory NAME SIZE` | Gives the box `SIZE` of memory (`4g`, `6g`, `8g` or `10g`) and sets it up again |
| `memory NAME -` | Gives the box Standard memory (6 GB) and sets it up again |

`NAME` always matches the box name pattern above, `PROFILE` the profile name pattern of [Profiles](#profiles), so
it is never `-` or an option. The plugin never runs `rm none` (with or without `--data`), `profile none` or
`memory none`: the shared box serves other projects.

The exit code tells the plugin how it went:

| Exit | Meaning |
|---|---|
| 0 | Done |
| 1, with `is in use` in the output (standard or error output) | Refused, because a chat or terminal runs in the box; `renew`, `stop`, `rm`, `profile` and `memory` should refuse then |
| 1 otherwise | Refused for another reason, such as a box with a role (`profile` and `memory`) or no container |
| 2 | Wrong arguments; the daemon log names it as a bug |

Any other exit, a signal, or a program that cannot start counts as failed. `new`, `renew`, `profile` and `memory`
may take up to 15 minutes, the others 2 minutes; then the program's process group is killed. After a normal end
nothing is killed, so the containers Podman started keep running. Of each output the plugin reads at most 64 KiB,
only to look for `is in use`, and drops the rest; nothing of it is shown or logged.

Each action runs as a job, since Paseo gives up on a plugin call after 30 seconds: the button gets its answer at
once, and the tab follows the job in the box list. A box has at most one job at a time, and at most 4 run at
once. A finished job shows for 10 minutes, or until the next job for that box; at most 50 finished jobs are
kept, the oldest go first. The daemon log gets one line per
finished job, with the action, the box and how it went.

## Paseo CLI

Paseo gives plugins no API for its schedules, so the parts of the plugin that list, create and delete them (the
Switchboard part) call Paseo's own CLI. The daemon runs it as `paseo`, as its `PATH` finds it; no setting names
another program. Each call runs:

- with one of three argument lists: `schedule ls --json`; `schedule delete <id> --json`, the ID of letters,
  digits, `_` and `-`, starting with a letter or digit; or `schedule create --cwd <folder> --cron <cron>
  [--timezone <zone>] --provider <provider> --mode <mode> --expires-in <seconds>s --no-archive-on-finish --name
  <name> --json -- <prompt>`, where no value but the prompt may start with `-`, and the prompt comes last, after
  `--`;
- without a shell, in the folder `/`, as the daemon user, in a process group of its own;
- for at most 30 seconds; when the call ends, also earlier, everything in its process group is killed; reading at
  most 1 MiB of each output (more counts as a failure);
- with only these variables of the daemon's environment, those that are set:

| Variable | Why |
|---|---|
| `PATH` | To find `paseo`, and the `node` it runs with. |
| `HOME` | The CLI's default home, `~/.paseo`, when `PASEO_HOME` is not set. |
| `PASEO_HOME` | The daemon's home: the CLI finds the running daemon there and signs in with the local credential the daemon writes there at each start. |

**What rights it needs.** The daemon looks `paseo` up on its `PATH` itself, takes the first file of that name it
may run, and starts that file by its path. It needs the same rights as the box command
([Box overview](#box-overview-optional)), and so does every folder of the `PATH` it gets, also after it, where the
`node` it runs with is looked up; an empty or relative `PATH` entry anywhere is refused. A run whose `paseo` fails is not started: the schedules screens say the call
failed, and the daemon log names the path and why, such as `paseo cli: /opt/paseo/bin is writable by group or others`.
After a fix (such as `chmod go-w`, or taking the folder out of the daemon's `PATH`), the next run works again,
without a restart.

Left out on purpose: `PASEO_HOST` (it would send the CLI to another daemon, and next to `PASEO_HOME` the CLI
refuses to run), `PASEO_PASSWORD` (the local credential is enough for the local daemon, so the password stays in
the daemon), `PASEO_AGENT_ID` and `PASEO_WORKSPACE_ID` (the CLI would act for an agent or in a workspace), and
everything else, this plugin's variables and proxy settings too.

### In your terminal, in box mode

In box mode the daemon runs as the boxes' user (`box-mode/paseo-daemon.sh`, and
[Limits](limits.md#box-mode-what-the-kernel-must-offer)), and `PASEO_HOME` belongs to that user. The plugin's own calls
above do not change: they run inside the daemon, as that user already. Your own `paseo` in a terminal of the host,
though, cannot read the local credential in `PASEO_HOME` any more. Run it through the wrapper the plugin ships,
`box-mode/paseo-cli.sh`, and `paseo ls`, `paseo send` and the other commands work as before:

1. Copy `paseo-cli.sh` and `paseo-cli-ns.sh` from the plugin's `box-mode/` folder into one folder of your own, side by
   side. Do not link to them where the plugin is installed: that is in `PASEO_HOME`, which the boxes' user may write,
   and the wrapper's second half runs as you. Copy them as your namespace's root, since `PASEO_HOME` is not yours:
   `mkdir -p ~/.local/lib/paseo-box && podman unshare cp <the two files> ~/.local/lib/paseo-box/`.
2. Link the wrapper as `paseo` in a folder that comes before Paseo's own `paseo` on your `PATH`:
   `mkdir -p ~/.local/bin && ln -s ~/.local/lib/paseo-box/paseo-cli.sh ~/.local/bin/paseo`.

The wrapper enters your rootless user namespace (`podman unshare`) and starts the first `paseo` on your `PATH` that
is not itself, as the owner of `PASEO_HOME` there, with `setpriv --no-new-privs` and no other groups. Every argument
reaches `paseo` unchanged, read by no shell. `paseo` gets a clean environment: `PASEO_HOME` (yours, or Paseo's
default `~/.paseo`), `PATH` (the folder of your `node`, `/usr/bin` and `/bin`), and of yours only `TERM`,
`COLORTERM`, `NO_COLOR`, `LANG`, `LC_ALL` and `TZ`. A token you have exported does not reach it: the boxes' user,
the daemon's, could read it there. `paseo`, `node` and every folder on the way to them must be readable for the
boxes' user, as for the daemon.

It prints one sentence, exits 78 and runs nothing when:

- its folder or `paseo-cli-ns.sh` is not yours, or group or others may write it;
- `PASEO_HOST` is set (Paseo's CLI refuses it next to `PASEO_HOME`; for another daemon run `paseo` itself);
- the command starts the daemon (`start`, `onboard`, `daemon start`, `daemon run`, and `paseo` alone or with a first
  `--relay` or `--no-relay`, which Paseo runs as `onboard`): in box mode the daemon starts
  only through box mode's own service, with its mounts;
- it finds no other `paseo`, no `node` or no `setpriv` on your `PATH`;
- `PASEO_HOME` is no absolute path, no folder reached without links, belongs to you (no box mode on this host: run
  `paseo` itself), or to no user of your namespace.
