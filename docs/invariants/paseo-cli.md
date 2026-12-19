# Paseo CLI

Code: `server/paseo-cli.ts`, `server/program-check.ts`

Paseo's CLI, through which the plugin reaches Paseo's schedules (the Switchboard part lists, creates and deletes
them), starts only in `server/paseo-cli.ts`. Its seam is the process runner, in the form of `runInGroup` in
`server/child-run.ts` (`GroupRunner`: a spec in, a run with its end and a cancel out), with exactly two adapters: the
real `runInGroup` and the in-process fake (`inProcessPaseo` in `test/switchboard/fake-paseo.ts`).
`test/sb-cli-contract.test.ts` runs the same cases (list, create, delete, an error answer, output that is no JSON, too
much output, the time limit, the stop) through `PaseoCli` with both and gets the same results.
Tests in `test/sb-paseo-cli.test.ts`, against `test/fixtures/paseo-cli.mjs`, put on the PATH as `paseo`, which behaves
as a file in its `PASEO_HOME` says, and against a process runner put in place of the real one.

### PC1

For any input, the builders refuse or give exactly `["schedule", "ls", "--json"]` (`scheduleListArgv`, always the same
frozen array), `["schedule", "delete", id, "--json"]` with `id` matching `SCHEDULE_ID`, or Switchboard's create
`["schedule", "create", "--cwd", cwd, "--cron", cron, ("--timezone", zone,) "--provider", provider, "--mode", mode,
"--expires-in", "<n>s", "--no-archive-on-finish", "--name", name, "--json", "--", prompt]`, frozen, every text as
`asArgument` gives it.
No option value is empty, starts with `-` or holds a NUL byte; `cwd` is absolute; `n` is the expiry in whole seconds, at
least 1; the first `--` is the one before the prompt, which may start with anything and holds no NUL byte.
A create is refused exactly when one of these does not hold.

**Test:**

- "PC1: the argv builders give only the list, create and delete shapes, with no option value but the prompt starting
  with -"
- "PC1: examples: Switchboard's create, with and without a time zone; a prompt that looks like options stays the last
  argument"

### PC2

A run starts `paseo` as the PATH it hands on finds it (looked up and checked by the plugin, PC8), with exactly the
builder's argv, no shell (a prompt with shell syntax runs nothing), in `/`, with of the daemon's variables only
`PATH`, `HOME` and `PASEO_HOME`, those that are set: also not one Node adds from the daemon's own environment
(`NODE_V8_COVERAGE`, left out by `childEnv` in
`server/child-run.ts`); *narrowed* under Node's permission model as B4 is.
A process runner put in its place gets the same spec as `runInGroup` (the program `paseo`, the argv, only the allowed
variables of the daemon's environment with their list, the cap and the run's deadline), and its ends are read as the
real one's.
A program that cannot start fails with its error code.

**Test:**

- "PC2: the CLI's environment holds only the allowed variables, and only those set"
- "PC2: a run starts paseo from the PATH with exactly the builder's argv, no shell, in /, with only the allowed
  variables"
- "PC2: a process runner put in its place gets the program paseo, the argv, the allowed variables and the limits; its
  ends are read as the real runner's"
- "PC2: a program that cannot start fails with its error code only"
- "a child gets exactly the allowed variables, also when the daemon has NODE_V8_COVERAGE: Paseo's CLI"
  (`test/child-run.test.ts`)

### PC3

A run answers by its time limit whatever the program does, also when something it started keeps its output open after it
ended, and also when a process runner put in its place never answers.
The time limit is one deadline of the plugin's lifetime (`Lifetime.deadline`), the run's only one: the runner waits on
it, and hands the same deadline to the run, so both end on its one timer, on the plugin's one clock.
However a run ends (an answer, an exit, output that is not JSON, the time limit, too much output, the stop), the
program's whole process group is killed then, so nothing in that group outlives the run, and the run's pipes are
released.
*Narrowed:* a program `paseo` starts in a session of its own (as `setsid` does) leaves the group, and the kill does not
reach it; the pipes it holds are released all the same, so its output reaches nothing.

**Test:**

- "PC3: a program left holding the output open cannot hold up the answer: at the time limit its whole group is killed"
- "PC3: a program that never ends is killed at the time limit"
- "PC3: what the program started is killed with its group also when the program ends first: with an answer, an exit,
  output that is not JSON"
- "after a stop or the time limit the run's pipes are released, also when a setsid helper holds them",
  "a child that runs past its deadline ends at it, not before, on the lifetime's clock: both runners",
  "Paseo's CLI runner ends a run whose process runner never answers at the run's deadline: its one limit"
  (`test/child-run.test.ts`)

### PC4

More output than the cap (`cliMaxBufferBytes`, 1 MiB) on either stream fails the run at once and kills its process
group; output up to the cap is read whole.

**Test:**

- "PC4: more output than the cap on either stream fails the run at once and kills its group"
- "PC4: output up to the cap is read whole"

### PC5

Once the plugin's stop has begun, the runs under way end `stopped` at once and their process groups are killed, and no
run starts, also not on a runner made after the stop began.

**Test:**

- "PC5: a stop that begins kills the runs under way at once, with what they started"
- "PC5: once the stop has begun no run starts, also with a runner made after it"

### PC6

Neither output reaches a failure: it holds fixed words, an exit code, a signal name and at most Paseo's error code from
`{"error":{"code":…}}` in the shape `^[A-Z][A-Z0-9_]{0,63}$`.
The runner logs nothing but the one line of a refused program (PC8), which names no output; only a run that succeeds
hands its parsed JSON to the caller.

**Test:**

- "PC6: neither output reaches a failure: an exit, a signal, output that is not JSON, too much output, the time limit"

### PC7

Only `server/paseo-cli.ts` (besides the box command's runner) uses `server/child-run.ts`, where every program starts
(held by LG3's check of the shipped code), names the program (`PASEO_PROGRAM`) and makes the argv type, with one cast;
no setting reaches the program or its arguments.
In tests a real `paseo` program (`test/fixtures/paseo-cli.mjs`) starts only in the runner's own tests and those about
a started program; the Switchboard part's harness runs the CLI on the in-process fake
([switchboard-part.md](switchboard-part.md)).
Cases it closed: the two runners' allowlist filters, output caps and group kills had drifted apart.

**Test:**

- "PC7: one module starts paseo, names the program and makes its argv"

### PC8

Before each run, `paseo` goes through the program check of `server/child-run.ts` by its bare name, by the rule of
invariant B26, which holds it once: looked up on the `PATH` the CLI gets, with every folder of that `PATH` checked
(after the match too, where `#!/usr/bin/env node` looks for `node`), and started as the file the check passed, never by the name, with the path the
lookup found as its argv[0]. A refused `paseo` starts nothing and fails as `not-started` with the fixed code
`UNSAFE`; the path and why go only into the one log line `paseo cli: <path> <reason>`, through the runner's `log`,
which the plugin hands its log sink. A `paseo` found nowhere on the `PATH`, or no `PATH` at all, is no refusal: it
fails as `not-started` with `ENOENT`, and nothing is logged. A repaired `paseo` runs from the next run on. *Narrowed*:
the interpreter file itself is not checked (its folder is, as a `PATH` folder), nor an interpreter named by absolute
path (`#!/opt/x/node`), a program `paseo` starts by absolute path, or what `node` loads from `paseo`'s package
folder.

**Test:**

- "PC8: a paseo in a folder group may write, or with a folder on the PATH group or others may write (before it, with
  or without a paseo in it, or after it), is not started: a fixed failure, the path only in the log; once repaired the run starts the path the
  lookup found"
- "PC8: an empty or relative PATH entry before or after paseo is refused, and nothing starts"
- "PC8: a paseo found nowhere on the PATH is no refusal: it cannot start (ENOENT), and nothing is logged"
- "B26, PC8: a program behind a symlink starts as the checked file and gets the path as written, or as found on the
  PATH, as its argv[0]: the box command's form and Paseo's CLI's" (`test/child-run.test.ts`)

The tests start the stand-in from a copy in a fresh temp folder (`paseoFixture` in `test/box-fixtures.ts`).
