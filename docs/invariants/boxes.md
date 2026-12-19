# Boxes

Code: `shared/boxes.ts`, `shared/box-profiles.ts`, `shared/box-actions.ts`, `server/box-command.ts`, `server/box-source.ts`, `server/box-actions.ts`, `server/program-check.ts`

The box overview and the box actions run the program named by `AGENT_VAULT_BOX_COMMAND` in the daemon's
environment, started only in `server/box-command.ts`. Property tests of the box list, the profile list and the
join in `test/boxes.test.ts`; the lists and the `agent-vault.boxes` RPC in `test/box-source.test.ts`, against the
programs in `test/fixtures/box-*.mjs`, one behavior each (`box-profiles.mjs` reads the behavior of its
`profiles --json` from a file); the argv builder, the actions, their jobs and the
`agent-vault.boxes.action` RPC in `test/box-actions.test.ts`, against `test/fixtures/box-act.mjs`, which
behaves by the box name it gets; what the *Boxes* tab shows and may send (`client/boxes-view.ts`) in
`test/boxes.view.test.ts`; a box's one state, its dot and word for the Boxes and Connections tabs
(`client/box-state.ts`), in `test/box-state.test.ts`.

### B1

Reading any output never throws; output that is not JSON or not an array gives no list; of an array, every kept entry
matches the schema (keys beyond it dropped), an entry is kept exactly when it is valid and no other valid entry has its
name, at most the first 1000 are kept, and kept plus skipped is the number of entries.
`profile` and `memory` never make an entry invalid: missing, of the wrong type, not of the profile name pattern
(`^[a-z0-9][a-z0-9-]{0,31}$`) or not one of `4g`, `8g`, `10g` (`6g`, Standard, too), they read as null.

**Test:**

- "B1: parsing never throws, keeps exactly the valid entries and counts the rest as skipped"
- "B1: arbitrary output never throws; a list keeps only boxes and accounts for every entry"
- "B1: at most 1000 boxes are kept, the first ones; the rest count as skipped"
- "B1: a name two entries claim is not guessed at; extra keys are dropped"
- "B1: a missing, bad or unknown profile or memory reads as Standard (null) and never skips the entry"
- "B1: the profile pattern and the memory choices are the documented ones"

### B2

A preview survives only as an `https:` address that URL parsing accepts, without user name or password, at most 2048
characters, written as URL parsing writes it; checking it again keeps it.

**Test:**

- "B2: only https previews without credentials survive"
- "B2: a kept preview is an https address without credentials, and checking it again keeps it"

### B3

Without the variable, with a path that is not absolute, a missing or not executable file, an exit other than 0, a
signal, a timeout, more than 1 MiB of output, output that is not JSON or not an array, the answer is "not available"
with no profiles (`profiles` null), never an error; the log gets one line with the reason (none when the variable is not
set; the profiles run, failing alike, adds none), and neither the log nor the answer holds any of the program's output.

**Test:**

- "B3: without the variable there is no box list, and nothing is run"
- "B3: a box command that fails gives no box list, no error, and a log line without its output"
- "boxes rpc: no box list without the variable; with a box command, its checked list"

### B4

The program gets exactly the arguments `ls --json` for the box list and `profiles --json` for the profile list
(`PROFILES_ARGV`, frozen), no shell (a path with spaces and shell characters runs as it is), the folder `/`, and of the
daemon's variables only `PATH`, `LANG`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`, those that are set: also not
one Node adds from the daemon's own environment (`NODE_V8_COVERAGE`, left out by `childEnv` in `server/child-run.ts`).
*Narrowed:* a daemon run under Node's permission model (`--permission`) has Node add its permission flags to the
program's `NODE_OPTIONS`, whatever the plugin hands on, so that a Node program runs under them too
(`NODE_IMPLICIT_ENV`).

**Test:**

- "B4: the box command's environment holds only the allowed variables, and only those set"
- "a child gets exactly the allowed variables, also when the daemon has NODE_V8_COVERAGE: the box command"
  (`test/child-run.test.ts`)
- "B4: the box command gets exactly ls --json and profiles --json, no shell, the root folder and only the allowed
  variables"
- "B4: a box command's list comes back checked: valid boxes kept, the rest counted"
- "boxes rpc: no box list without the variable; with a box command, its checked list"

### B5

A run answers by its deadline whatever the program does, also when something it started keeps its output open after it
ended; then the program's whole process group is killed.
This holds for both runs of a read, `ls` and `profiles`.
The deadline is one of the plugin's lifetime (`Lifetime.deadline`), so it runs on the plugin's one clock.

**Test:**

- "B5: a program left holding the output open cannot hold up the answer, and is killed"
- "B5: a program that never ends is killed at the deadline"
- "a child that runs past its deadline ends at it, not before, on the lifetime's clock: both runners"
  (`test/child-run.test.ts`)

### B6

A project gets the box named like the last segment of its folder (trailing slashes do not matter, and are dropped at a
cost linear in the folder, `withoutTrailing`); a segment that is no box name gives `noName`; a name two projects share
gives `ambiguous` for each, never a guess; a valid name without a box gives `none`; every box is shown once, at its one
project or among the unmatched.

**Test:**

- "B6: each project gets its box by folder name; shared names are ambiguous, never guessed"
- "B6: examples of folder names"
- "B6: a folder from Paseo is read at a cost linear in it: up to 1e6 slashes"

### B7

Reads never report a run that began before they were asked for: reads asked during a run share the next one.

**Test:**

- "B7: box reads asked during a run share the next run, never one that began before they asked"

### B8

A stop of the plugin ends a run under way at once by killing its process group (the program and what it started in that
group; what left the group runs on, B23), the profiles run as well as the box list's; after it, no program is started
again, also not for a read queued behind that run, and such reads answer "not available".

**Test:**

- "B8: a stop ends a box command under way at once"
- "B8: a stop of the plugin ends a box command under way"
- "B8: after a stop, a read queued behind the run under way starts no program"
- "B8: a read after a stop starts no program"
- "B8: a stop ends a profiles run under way at once, with what it started"

### B9

The tab offers a preview only as the address `safePreview` gives, also for an answer that bypassed the schema, and opens
one only through `openPreview`, which checks it again right before opening.
No client file renders markup or a web view, or opens a link any other way (`Linking.openURL`, `openExternalUrl` called
directly).

**Test:**

- "B9: a preview shows only as an https address safePreview keeps, also when the answer bypassed the schema"
- "B9: a preview opens only as the https address safePreview gives, checked again right before opening"
- "B9: box fields are shown as plain text only, and links open only through openPreview"

### B10

Without a box overview (`available` false, or the call failed) the tab shows one note and no box data at any project;
with one, each project shows its box or why it has none, and every box no project maps to is listed apart.
The view finds a project's box, a row's group and a row's job through a map made once per view, never by a walk over
the boxes, the groups or the jobs per row, so its work is linear in the projects, which Paseo does not cap
(`boxesForProjects` in `shared/boxes.ts`, `groupsOf` in `shared/box-groups.ts`, `jobsByName` and `sectionsOf` in
`client/boxes-view.ts`).

**Test:**

- "B10: without a box overview on the host: one calm note, no box data at any project"
- "B10: a project whose folder name is no box name, or is shared by two projects: no button, a plain hint"
- "B10: boxes no project maps to are listed apart, in the list's order, each once; none is the shared box"
- "B10: the view of the projects at the schema's limits is made within a budget per size: 1000, 3000 and 10000 projects with as
  many boxes and jobs, names and folders twice, 50 profiles and the groups at their caps" (`underOnLongList` in
  `test/linear-cost.ts`)

### B11

For any input, the argv builder (`boxActionArgv`) refuses or gives exactly `[action, name]` (`action` one of `new`,
`renew`, `stop`, `start`, `rm`), `["rm", name, "--data"]`, `["profile", name, profile]` or `["profile", name, "-"]`, or
`["memory", name, size]` or `["memory", name, "-"]`, frozen, with `name` matching the box name pattern, `profile` the
profile name pattern (so never `-` or an option from the request) and `size` one of `4g`, `6g`, `8g`, `10g`; `-` stands
for null in the request.
Only a plain object's own properties count (an object with another prototype is refused, so an inherited `data` never
adds `--data`, an inherited `profile` or `memory` is never read); an input with any other key, `__proto__` too, is
refused, and so is one that throws when looked at (a revoked proxy, a proxy trap that throws).
`profile` is required with the action `profile` and refused with every other action, `memory` likewise; the two new
actions take no `data`.
`rm none` is always refused, with or without `data`, and so are `profile none` and `memory none`, and `data` (true) with
any action but `rm`; any other well-formed request is accepted.

**Test:**

- "B11: the argv is exactly [action, name], [rm, name, --data], [profile, name, profile or -] or [memory, name, size or
  -], or the request is refused"
- "B11: rm of none is always refused, and data with any action but rm"
- "B11: a profile or memory change needs its one value key, takes no other, and is never for none"
- "B11: examples"

### B12

An action, a profile or memory change too, runs exactly the program the variable names, with exactly the builder's argv,
no shell (a path with spaces and shell characters runs as it is), in `/`, with only the variables of B4.
A request the builder refuses, or a host without the variable or with a path that is not absolute, starts no program and
no job.

**Test:**

- "B12: an action runs the program the variable names with exactly the builder's argv, no shell, in /, with only the
  allowed variables"
- "B12: a request the builder refuses, or a host without the program, starts nothing"

### B13

Only `server/box-command.ts` starts the box command (a program starts only in `server/child-run.ts`, which only it and
the runner of Paseo's CLI, which starts only `paseo` (PC7), use; held by LG3's check of the shipped code, the one home
of that rule) and names the variable; an action's argv is made only by `boxActionArgv` (its type cannot be made
elsewhere without a cast, and there is none) and handed on only by the jobs; the tab (`client/boxes-view.ts`) calls the
builder only to check its requests, and no client file touches an argv; the command runs only with `ls --json` and
`profiles --json` (both made only in `server/box-command.ts` and run only by `server/box-source.ts`) or that argv.
No setting reaches the program or its arguments.

**Test:**

- "B13: one module starts the box command, with the program from the daemon's environment and the builder's argv"

### B14

An action's outcome is a kind, for every action alike: exit 0 `done`; exit 1 with `is in use` on its output or its error
output `inUse`; other exit 1 `refused`; exit 2 `failed` (`bad arguments`); another exit, a signal, a timeout (15 minutes
for `new`, `renew`, `profile` and `memory`, 2 for the others) or a program that cannot start `failed` with that fixed
reason.
Output past 64 KiB is dropped, not a failure.
One log line per finished job; neither it, nor the call's answer, nor the job holds any of the program's output.

**Test:**

- "B14: each outcome gives its kind; neither log nor answer nor job holds the program's output"
- "B14: a profile or memory change is told like the other actions, also when the box is in use"
- "box actions: a profile or memory change may take 15 minutes, like renew"

### B15

The action call answers at once (well before a slow program ends) with `ok` or `unavailable`, `invalid`, `busy`, `full`
(`stopping` comes only from the jobs asked directly, see B16).
A box has at most one job under way and at most 4 run at once: a request for a box with a job under way is `busy`, any
other past the 4 is `full`, and neither starts anything.
The boxes answer lists each job under way and each that ended within 10 minutes, until the next job for its box replaces
it.

**Test:**

- "B15: a second action for a box with a job under way is busy and starts nothing; past four at once, full"
- "B15: a finished job stays visible for a while, or until the next job for its box"
- "B15: the action call answers before a slow program ends; the boxes answer shows the job, then its outcome"
- "B15: without the variable, the action call answers unavailable and runs nothing"

### B16

Once the plugin's stop has begun no action starts a program: the action call is rejected with the error "The plugin
stopped" before its handler runs (`PluginStop.host`), during the stop and after it, so the tab shows its generic refusal
with that error behind *Details*; the jobs asked directly, once the box command has stopped, answer `stopping`.
A job under way is killed with its process group and ends `failed` with `stopped with the plugin`.

**Test:**

- "B16: once the stop has begun no action starts a program; a job under way is killed with its group"
- "B16: while the plugin's stop runs, the action call is rejected before it reaches the jobs, and the tab says it did
  not work"
- "B16: a stop of the plugin kills a job under way, and the action call starts nothing after it"

### B17

Every request the tab can send (a row's main button, the Set Up Again, Delete and change dialogs behind *More*, *New
Box*), for any box list, profile list, jobs, projects and state of the tab, and for any value a select hands over, is
one `boxActionArgv` accepts, frozen, with exactly `action` and `name`, for the delete dialog with its option on also
`data: true`, for a change dialog also `profile` or `memory`; `data` comes from nothing else, and `profile` and `memory`
only from a change dialog.
A profile is null (Standard) or a name the profile list offers; a memory size is null (Standard, also for 6 GB) or `4g`,
`8g` or `10g`; choosing the box's current value, a value the select does not offer, or a disabled select opens no
dialog.
No request removes `none` or changes its profile or memory: the shared box's *More* offers no Delete and no selects, and
those dialogs for it do not exist.
Without a profile list (`profiles` null) no row has the selects.

**Test:**

- "B17: every request the tab can send is one the daemon runs: {action, name}, rm with data only from the delete option,
  a profile or memory only from the offered choices; never rm, profile or memory of none"
- "B17: the shared box's More never offers Delete, but says why"
- plus the examples "Profile and memory: a box's More offers both, the profile first, the memory with the box's value
  and the Standard marked"
- "Profile and memory: not offered without a profile list, for the shared box, or without a box"
- "Profile: a box profile the list does not offer shows as its own choice, so the select never shows a wrong value"
- "Profile and memory: a box with a role shows both disabled with their values and says the admin set them" and "the
  change dialogs: what happens, Change Profile or Change Memory, and the exact request; Standard sends null"

### B18

The screen sends an action only through one function whose parameter is the view model's request type, which only
`client/boxes-view.ts` makes, in one function that checks each request with `boxActionArgv` (no other cast to it
anywhere); the action RPC is used only in `client/boxes-screen.tsx`, once.
The screen hands on only the request a view-model object holds (a main button's, a dialog's, the name check's); the
Profile and Memory selects send nothing themselves and only open the dialog `changeDialog` makes for the value chosen.

**Test:**

- "B18: the screen sends an action only as a request the view model made, through one call"

### B19

A row reads as under way (the job's word, a spinner, no button to press, Set Up Again, Delete, Profile and Memory
disabled, no preview) from the moment its action is sent until a list read that began after the job ended; only then its
outcome shows, as one fixed sentence (a failure's fixed reason only behind *Details*, nothing the program printed), and
a notice closed with ✕ stays closed until the box's next job.
While a job runs, has ended after the list was read, or was just sent, the list is read every 2 seconds, else every
minute.
A name with several jobs shows at its row the first job the answer lists.

**Test:**

- "B19: while a job runs its row shows the job's word with a spinner, and nothing else can be started there"
- "B19: a job still reads as under way until a list read that began after it ended; then its outcome shows"
- "B19: the list is read every 2 seconds while a job runs, has ended after the list was read, or was sent; else every
  minute"
- "B19: a finished job's outcome as one sentence under its row; Details only for a failure, with the fixed reason"
- "B19: a profile or memory change ends like Set Up Again: in use says so, a refusal or failure says it couldn't change"
- "B19: a name with several jobs shows the first one the answer lists at its row, as if it were the only job of that
  name"

### B20

However many action requests come, with whatever names, the jobs kept are those under way (at most 4) and at most 50
finished ones: a finished job older than 10 minutes, then the oldest finished past 50, is dropped where a job is added
or ends, not only when the list is read; a job dropped for the cap ended before every finished one kept.

**Test:**

- "B20: however many actions come, the finished jobs kept never exceed the cap, and the oldest go first"
- "B20: a flood of actions for new names keeps at most 50 finished jobs"

### B21

Reading the profile list (`parseProfiles`) never throws; output that is not JSON or not an array, or an array of more
than 50 entries, gives no profiles, the last refused before any entry is checked (at about the cost of reading the JSON,
also for 1,000,000 entries); of an array of at most 50, every kept entry has exactly `name` (profile name pattern),
`title` (1 to 40 characters, not blank) and `about` (0 to 200 characters), characters counted as code points
(`characterCount`: an emoji of one code point is one character, not two code units; one made of several counts each),
without control or format characters (`CONTROL`), keys beyond these dropped; an entry is kept exactly when it is valid
and no other valid entry has its name; kept plus skipped is the number of entries.
No reason names any part of the output.

**Test:**

- "B21: reading the profiles never throws, keeps exactly the valid entries of a name given once, and refuses more than
  50 entries as a whole"
- "B21: arbitrary output never throws; a profile list holds only valid profiles, each name once, at most 50"
- "B21: examples: names, titles and texts that could mislead are skipped; extra keys dropped; a name given twice
  skipped"
- "B21: a list of 1,000,000 entries is refused at about the cost of reading its JSON, before any entry is checked"

### B22

Each read runs `ls --json` and `profiles --json` at the same time, through the one `BoxCommand`, with the same limits (5
s, 1 MiB, error output not read, exit 0).
With a box list, a profiles run that fails (an exit other than 0, a signal, a timeout, more than 1 MiB, output that is
not JSON or not an array, more than 50 entries, a program that cannot start) gives `profiles` null, the box list still,
and one log line `box command: profiles: <reason>`, written only when the reason is new: reads that fail the same way
again add none until the reason changes or a read's profiles worked in between; neither the log nor the answer holds any
of its output.

**Test:**

- "B22: each read runs ls --json and profiles --json at the same time; the profiles come back checked"
- "B22: a profiles run that fails gives no profiles, the box list still, and one log line without its output"
- "B22: a profiles run that cannot start gives no profiles and one log line; the box list stays"
- "B22: a profiles run that fails the same way on every read logs once; another reason, or a failure after working
  again, logs again"

### B23

The program runs in a process group of its own.
At its deadline, at the plugin's stop, when the output of a list run (`ls`, `profiles`) passes its limit, and at an
error of the run that Node reports after the start, that group is killed (SIGKILL) and the run's pipes are released,
also when a program that left the group holds them; after a normal end it is not killed, because Podman's containers and
their helpers must keep running.
What left the group is never killed by the plugin.

**Test:**

- "B23: after a normal end the program's process group is not killed; what it started there runs on"; the other half:
  "after a stop or the time limit the run's pipes are released, also when a setsid helper holds them"
  (`test/child-run.test.ts`)
- "B5: a program left holding the output open cannot hold up the answer, and is killed"
- "B5: a program that never ends is killed at the deadline"
- "B8: a stop ends a profiles run under way at once, with what it started"

### B24

A project's Claude card (`claudeProjectView`), its Agent Vault services line (`vaultView`) and the New Box dialog's
check of a name (`newBoxCheck`, at each keystroke) cost work linear in the lists they read: the Claude status's checks,
models and agents, the project's assigned, usable and dropped entries, and the projects, boxes, jobs and names sent,
none of which the app's schema caps.
An account's card reads its general checks once (`accountState`) and per model only that model's checks
(`modelState` in `shared/claude-model.ts`), never the general checks again per model.

**Test:**

- "B24: the Boxes tab's Claude card, services line and New Box check at the schema's limits are made in linear time:
  100, 3000 and 10000 checks, models and agents with 20 accounts and 1000 projects with their own; 1000, 10000 and
  100000 services; 1000 and 10000 projects, boxes, jobs and names sent" (`linearOnLongList` in
  `test/linear-cost.ts`)

### B25

The Delete dialog (`deleteDialog`) with *Also delete files and chats* on names the box to type and labels its field,
and gives a request (`rm NAME --data`) only when what was typed equals the box name exactly: no trimming, case counts;
otherwise *Delete Box, Files and Chats* is disabled. With the option off nothing is asked and the request stands with
nothing typed. The screen clears what was typed when the option is switched, and closing the dialog unmounts it (read
from its source, not tested, like the rest of the screen below). The guard is in the app only: the server and the argv
do not change ([Security](../security.md#box-overview-and-actions)).

**Test:**

- "B25: with its option on, Delete asks for the box name and sends only for the exact name; without it, nothing to
  type"
- "B25: for any typed text, Delete gives a request with data exactly when the text is the box name"

The tab's screen (`client/boxes-screen.tsx`) has no automated test: that it draws these views, that *Preview*
hands the preview to `openPreview` (the last test of B9) and that it sends only the view model's requests (B18)
are checked only by reading its source. That a dialog's button sends the request of the dialog shown (a change
dialog is kept as the view model made it when the value was chosen), that a select shows the value it is given,
that the screen marks an action as sent until the next read, and that it keeps refusals and closed notices, are
not tested.

### B26

Before each start of a program, `server/child-run.ts` asks `server/program-check.ts`, the one module that judges a
program's rights, and starts only the absolute path it answers: the file the program resolves to, so the start
follows no link again; no runner checks on its own. The rule: the daemon's
user ID is `process.getuid()`, and without one every program is refused. The file and every folder above it, along
the path as written (a folder that is a symlink belongs to root or the daemon's user ID too and is judged by the
folder it points to; a symlink in the last part is not followed, its owner counts) and along the path after resolving symlinks, belong to root or the daemon's user ID and are not writable by
group or others; a folder others may write passes only with the sticky bit and owned by root. The file is a regular
file. Every folder of the `PATH` the program gets passes the folder rule first, for an absolute path and a bare name
alike, as written and after resolving symlinks (a folder that is not there passes when the folders above it do), and
an empty or relative entry anywhere in it is refused: the program searches the whole `PATH` itself (a script's
`#!/usr/bin/env node`, a box command that starts `podman`), so what it finds there lies in checked folders. Without a
`PATH` nothing more is checked. For a bare name, the module then looks it up on that `PATH` like execvp (the first
entry with an executable regular file of that name). A stat call that fails is a refusal with its error code; a program
that is not there is no refusal but ends as one that cannot start (`ENOENT`). A refused program never starts; a
cancel or the plugin's stop while the check runs ends the run with nothing started. The box command's list then
gives no list and one log line `box command: <path> <reason>`; an action fails as *could not start* with the one
log line `box action: <path> <reason>`. The reasons are fixed words: "belongs to another user", "is writable by
group or others", "is not a regular file", "is not an absolute PATH entry", `cannot be checked (<code>)`, "owner
cannot be checked on this system". No path and no reason reaches an answer. The started program gets the path as
written, or for a bare name as found on the `PATH`, as its argv[0], so a program behind a link sees the name it was
started by (a script's interpreter is handed the checked file instead, by the system). Paseo's CLI goes through the
same check by its bare name (PC8).

**Test:**

- "B26: a box command owned by the daemon's user or root, in folders of root or that user nobody else may write, is
  started at its path", "B26: another owner, a part group or others may write, or no regular file is refused, naming
  the part", "B26: without the daemon's user ID every program is refused", "B26: a symlink is checked along the path
  as written and along the file it points to, and the file it points to is started", "B26: a program that is not there is no refusal but a program that
  cannot start", "B26: a bare name is looked up on PATH like execvp, and every PATH folder is checked", "B26: a box command (an
  absolute path) is started only when every folder of the PATH it gets is safe",
  "B26: for any owners and modes along /x/y/box, the program starts exactly when every part is safe, else the first
  unsafe part from the top is named", "B26: for any PATH, the match is started exactly when no entry of it is
  empty, relative or unsafe, else the first such entry is named", "B26: the refusals are the documented fixed words" (`test/program-check.test.ts`, over
  a file system in memory)
- "B26: a box command whose file or folder is unsafe gives no box list, starts nothing, and logs its path and why
  once; once repaired the next read lists" (`test/box-source.test.ts`)
- "B26: an action of a box command whose file or folder is unsafe fails as could not start, starts nothing, and logs
  its path and why once; once repaired it runs" (`test/box-actions.test.ts`)
- "B26: a stop that begins while the program check runs starts nothing: the box command", "B26: a stop that begins
  while the program check runs starts nothing: Paseo's CLI", "B26: a cancel while the program check runs ends the run
  with nothing started" (`test/child-run.test.ts`)
- "B26, PC8: a program behind a symlink starts as the checked file and gets the path as written, or as found on the
  PATH, as its argv[0]: the box command's form and Paseo's CLI's" (`test/child-run.test.ts`)

The tests start the box fixtures and the stand-in for Paseo's CLI from copies in a fresh temp folder
(`test/box-fixtures.ts`), since a checkout can lie in a folder group or others may write.
