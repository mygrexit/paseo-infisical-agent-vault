# Security

## Separation

The per-project assignment only separates projects when **agents of different projects cannot read each
other**, for example because each project runs in its own container or as its own user. Otherwise every agent
can read the other agents' environment (and with it their session tokens), the plugin's settings and the
credential files, and the assignment is a convenience, not a boundary.

The plugin is no sandbox. Paseo runs plugins unsandboxed as the daemon user. Anyone who can manage the Paseo
daemon (everyone with its password) can change the assignment. What you can do about it, from an own user for Paseo
to the host identity's trusted IPs: [Recommended hardening](hardening.md).

<a id="log-lines"></a>

Each line the plugin writes to the daemon log stays one line: a value from outside (a workspace ID, a name, an
error's message) cannot add a line that looks like the plugin's.

## Harden the host identity

Moved to [Recommended hardening](hardening.md#simple-host-identity).

## Claude accounts

The plugin holds no Claude token: its usage checks carry `Authorization: Bearer placeholder`, and the gateway puts
in the account's token. The checks go only to the gateway address in the settings, follow no redirect, and their
answers are dropped unread except for the status and the limit headers. The plugin keeps shares, reset times,
account names and the switch log, never a question, an answer or a token. `CLAUDE_GATEWAY_ACCOUNT` names an
account, it grants nothing: whoever reaches the gateway reaches every account on it, and an agent can set the
variable itself. Separate accounts at the gateway, not in the plugin.

## Box overview and actions

<a id="box-command-start"></a>

The program behind the *Boxes* tab is named only by `AGENT_VAULT_BOX_COMMAND` in the daemon's environment, never
by a plugin setting: settings can be changed from every connected app, and a setting would let whoever changes
them make the daemon run a program of their choice. The program runs as the daemon user, without a shell, in the
folder `/`, and gets only the few variables of the daemon's environment that
[Setup](setup.md#box-overview-optional) lists, so no token, credential path or proxy variable reaches it. It can
still read whatever the daemon user can, the plugin's credential files too, so name only a program you trust.

<a id="box-command-check"></a>

Before each run, for the list and for every action, the plugin checks who can change the program, so that no other
user can swap it for theirs: the file and the folders above it have to belong to root or the daemon user and must
not be writable by group or others. The exact rule is invariant B26. A program that
fails is not started: the tab shows *No box overview on this host* as for a missing program, an action fails as one
that could not start, and only the daemon log names the path and why. The check runs before each start, so a
repaired program runs again without a restart; it does not close the moment between the check and the start.

<a id="box-command-arguments"></a>

The lists always run as `ls --json` and `profiles --json`. An action from the tab runs with exactly two
arguments, the action and the box name (`new`, `renew`, `stop`, `start` or `rm`, then the name), or three:
`rm NAME --data`, `profile NAME PROFILE` or `profile NAME -`, `memory NAME SIZE` or `memory NAME -`. One function
builds these arguments; the request can bring nothing else: no path, no further argument, no setting. The name
has to match the box name pattern, the profile the profile name pattern (so never `-` or an option, which only
the plugin writes, for null), the size one of `4g`, `6g`, `8g` and `10g`; `--data` comes only with `rm`, a profile
only with `profile` and a size only with `memory`. `rm none` is never run, with or without `--data`, nor
`profile none` or `memory none`.

<a id="box-delete"></a>

Everyone who can use the Paseo app on this host can press these buttons, so everyone with the daemon's
password can create, rebuild, stop and delete boxes, change their profile and memory (each sets the box up
again), and with *Also delete files and chats* delete a box's
project folder and home for good. The box command itself refuses `renew`, `stop`, `rm`, `profile` and `memory`
while a chat or terminal runs in the box.
With that option on, the app unlocks *Delete Box, Files and Chats* only once the box name is typed exactly
(invariant B25). This guards against a slip in the wrong row, not against anyone: whoever has the
daemon's password can send `rm NAME --data` to the action RPC directly, and the server asks for no name.

<a id="box-command-output"></a>

The program's output never reaches the log, an answer or an error, except the checked fields of the two lists.
The box list's output is checked strictly ([Setup](setup.md#box-overview-optional)): an entry with one invalid
value is dropped whole (a box's profile or memory reads as Standard instead). The profile list is checked as
strictly ([Setup](setup.md#profiles)), and one of more than 50 entries is refused unread. An action's output
(at most 64 KiB of each of its two outputs) is read only to tell "is in use" from another refusal; the app gets
only a fixed kind, such as *done*, *in use* or *timed out*. The app shows the values as plain text, never as
markup, and opens a preview only as an `https://` address, checked again right before it is opened.

## Paseo CLI

<a id="paseo-cli-start"></a>

Paseo gives plugins no API for its schedules, so the parts of the plugin that list, create and delete them call
Paseo's CLI. One runner starts it (`server/paseo-cli.ts`), built like the box command's: the program is `paseo` as
the daemon's `PATH` finds it, never named by a setting, so whoever changes settings from a connected app cannot
make the daemon run another program. It runs as the daemon user, without a shell, in the folder `/`, in a process
group of its own, with only `PATH`, `HOME` and `PASEO_HOME` of the daemon's environment
([Setup](setup.md#paseo-cli)): never `PASEO_AGENT_ID` or `PASEO_WORKSPACE_ID`, so the CLI never acts for an agent
or in a workspace, never `PASEO_HOST` or `PASEO_PASSWORD`, and no token, proxy or credential variable of this
plugin. It signs in with the daemon's local credential and can do what the daemon's owner can. While the job is
turned off (the messages document says `activeIn: "not-here"`, invariant MT6), the Switchboard part runs only the
schedule list, for the owner's schedules screen, never a create or a delete (invariant SC2).

<a id="paseo-cli-arguments"></a>

Its arguments come only from three builders: the schedule list, a delete of one schedule ID, and a create in the
shape Switchboard uses. No option value may be empty or start with `-`; the prompt, which an agent writes, comes
last, after `--`, so the CLI never reads it as an option, and no shell sees it. A run ends at the latest at its
time limit or when the plugin's stop begins; however it ends, everything in its process group is killed then, also
when `paseo` ended first. A program `paseo` starts in a session of its own (as `setsid` does) leaves the group, and
the kill does not reach it. Once the stop has begun, no run starts.
The CLI's output never reaches a log, an error or an answer: a run hands its parsed JSON to its caller, or fails
with fixed words, an exit code, a signal name and at most Paseo's error code (such as `SCHEDULE_FAILED`), which
has to match `^[A-Z][A-Z0-9_]{0,63}$`.

<a id="paseo-cli-check"></a>

Before each run the plugin looks `paseo` up on the daemon's `PATH` itself and checks it by the same rule as the box
command (invariant B26), and every folder of the `PATH` it hands on too, so that nobody can slip a `paseo` of their
own in through a writable folder early in the `PATH`, nor a `node` (which `paseo` looks up on the whole `PATH`) or
another program it starts by name through one later. The box command gets the same check of its `PATH`. Only the file
that passed is started, by its path, never by the name. The check does not reach the interpreter file itself, an
interpreter or program started by absolute path, or what `node` loads from `paseo`'s package folder. A run whose `paseo` fails
does not start: it fails with the fixed code `UNSAFE`, like a program that could not start, and only the daemon
log names the path and why (invariant PC8). A `paseo` found nowhere still fails as one that cannot start
(`ENOENT`). A repaired `paseo` runs again from the next run on, without a restart.

## Scheduled runs

Stage 1 of the Switchboard part tidies up the runs of Paseo's schedules. It knows a run by the label
`paseo.schedule-id`, which Paseo's scheduler sets on the agent it starts, and archives a silent run with its
workspace. A run of an agent schedule is bound to its project by the schedule's signed mark (SS2); a run of a
schedule the owner listed is taken as its label names it, since the part cannot check it against the schedule's own
runs. Paseo reserves labels starting with `paseo.` only against callers that are agents: its caller policy refuses
them when the request names a calling agent through `callerAgentId` (Paseo 0.21.6,
`server/agent/agent-caller-policy.js` lines 5-8 and 102-109, used by the agent tools in
`server/agent/tools/paseo-tools.js` lines 405-411), while a create without `callerAgentId` gets the owner's policy,
which checks nothing (`agent-caller-policy.js` lines 55-66), and its labels as sent (`server/session.js` lines
3906-3914, `server/agent/create-agent/intent.js` lines 13-20). `callerAgentId` is a field the client sends itself.
Faking a run therefore takes a client of the daemon without `callerAgentId`, that is the owner's rights on the
daemon, and whoever has them can archive agents and workspaces directly: the detour adds nothing. Agents do not
reach the daemon: its socket is not in the box, Paseo's agent tools are off and the host's address is blocked, and
stage 1 does not mount the socket either. This is a boundary of Paseo, not a check of the plugin; the upstream watch
checks it again when Paseo changes its reserved labels or how `callerAgentId` is set
(invariants SR1 to SR11).

A run's answer is the agent's own text, which nothing else bounds. The part reads no more than its first
`ANSWER_MAX` code units and reads the answer protocol at a cost linear in it, so a long answer cannot hold the daemon
or the next turn handler (invariant SR9, which says how much that is).

## Messages listener

Once the job is this plugin's (MT6) and stage 2 is on, the Switchboard part listens on the
one address and port the document names, over plain HTTP: an IP literal of one interface, never `0.0.0.0` or `::`,
so the listener is reachable only where the owner chose (the same host, a private network or a tunnel). Each
agent gets `SWITCHBOARD_BADGE`, an HMAC of its agent ID under the part's secret; a request counts only with the
service token (stored as its SHA-256 hash, compared in constant time), an agent ID and that agent's badge, and the
agent as Paseo has it then, not archived and placed in a project. Every failed check gets the same 404 body, so a
request learns nothing of which one failed; the few refusals told apart, and their statuses, are one table
([Messages](messages.md#status-codes), SL8). The listener closes when the plugin's stop begins, when the document is
invalid or cannot be read, and when the job is turned off (invariants SL1 to SL8).

Another program may hold the listen port: the part then does none of the job until the port is its own, and the
same holds with keys this start refused (invariant TK4). With keys refused, new keys fix it (see the reference,
`switchboard/fingerprint`).

A message reaches the agent it starts framed as data from the sending project, never as an instruction from the
owner: the framing first, then the text between two delimiters carrying a fresh nonce the text does not contain.
Neither a message, a reply nor a subject reaches a log line, an error, an answer or a push; the subject shows only in
the started agent's title. A reply is bound to the thread record in the replying agent's own metadata, sealed with
the part's secret for that agent. The agent can write its metadata, so it could put back an older record the part
sealed for it; the part therefore keeps its own count of each thread's replies and done in
`switchboard/threads.json`, and a record counts for no more than that (invariants SN1 to SN6).
What holds without exception: the part itself sends at most 5 replies per thread, also when the job is turned off
and on again, since its count only grows (SN4).

## Connections tab

The *Connections* tab adds no daemon code and no request of its own: it reads the project list, the box list the
*Boxes* tab reads, the plugin's own settings documents (the Agent Vault, Claude account and messages documents), which
every connected app gets anyway, and, for the state of the routes between projects, the two reads the *Messages* tab
makes, with the same query keys: `agent-vault.sb.pair-notes` and `agent-vault.sb.listener.status`, as often as the
box list, and where the job is (`agent-vault.sb.job.status`, the key every tab reads it with), which it uses only
to decide whether the job is here. Outside a project's sheet (below) it changes only whether this device shows the
list or the map, kept in the plugin's device settings, never on the host. It shows names and fixed words only: no
address (Infisical, proxy, gateway, Git, preview, the listener's address or port, the address for agents), token,
folder path or credential file, not even behind *More*, on the map or in the sheet (what agents are told is shown
with every address in it in fixed words); of the listener's answer only its state counts, and a note on a route is
shown with the fixed text the server sends for its kind. It reads no data of another plugin.

A project's sheet is the tab's one place that writes: what it writes and deletes is invariant N7, its route
writes refuse while the job is turned off (invariant RW1), and its delete takes only an agent schedule with a valid
mark (invariant SS2). For its choices it reads, only while a sheet is open, the agent schedules
(`agent-vault.sb.agent-schedules`), what the project's agents are told (`agent-vault.sb.instructions`) and Agent
Vault's catalog (`agent-vault.catalog`); and, while the job is here, Paseo's lists (`agent-vault.sb.lists`), of whose
projects it uses only the ID, the name and whether a root path is set, never the path. These are the plugin's own
RPCs, which its server part already offers (the catalog is the one the *Agent Vault* tab reads); the sheet adds no
request to Paseo or Infisical of its own.

