# Contributing

```bash
npm install
npm run typecheck
npm test
npm run build:check   # builds with Paseo's own compiler; installs it once into ~/.cache/paseo-compiler
```

CI runs the same checks on every pull request, repeats the timing-dependent tests and runs the random tests with
a new seed (printed in the log as `FC_SEED`).

Keep pull requests small, with a short, neutral description of what changed and why. Once a pull request is
ready to merge, add follow-ups as a new pull request rather than pushing to it.

Everything on GitHub (issues, pull requests, comments, reports) is written in English, whatever language the
chat with the owner uses.

The tests run without network against a stand-in for the Infisical API (`test/mock-infisical.ts`).
[docs/infisical-api.md](docs/infisical-api.md) lists the Infisical behavior the plugin relies on, as checked
against Infisical Cloud.
[docs/invariants.md](docs/invariants.md) lists the invariants the tests check, each with its test, and how to
run the random tests with other seeds.
[docs/review.md](docs/review.md) is the prompt for an outside review and the rules that decide which findings
are fixed before a release.

## Checking against a real Infisical

`npm run smoke` checks the Infisical behavior the plugin relies on against a real Infisical and proxy: login, service list, a session with
one whole bundle, a request the proxy brokers and one it refuses, the host conflict between two services, and
revocation. Use a test identity with test bundles; the script revokes every session it opens and never prints
tokens or secrets.

```bash
SMOKE_INFISICAL_URL=https://eu.infisical.com \
SMOKE_PROXY_URL=https://proxy.example.com:17324 \
npm run smoke
```

It reads `client-id`, `client-secret` and `project-id` from `~/.config/paseo-agent-vault` (or
`SMOKE_CREDENTIALS_DIR`). The other settings are listed at the top of [scripts/smoke.ts](scripts/smoke.ts).

## Upstream watch

[.claude/skills/upstream-watch/](.claude/skills/upstream-watch/SKILL.md) checks once a month, and by hand before
raising the Paseo version, what new Paseo and Infisical (Agent Vault) releases change in what the plugin relies
on: the Paseo plugin API, hooks and launch environment, settings, the Infisical calls, proxy behavior and error
codes, the security assumptions and `npm audit --omit=dev`. It runs the typecheck, tests and build check in a
throwaway copy with the newest `@getpaseo/plugin` and files its findings as an issue labelled `watch` and `needs-triage`
(one new issue per run, holding all new findings; findings already in an open issue are not filed again). It follows
the standard shared with paseo-switchboard, [docs/agents/upstream-watch.md](docs/agents/upstream-watch.md), which
changes in both repositories at once or not at all.

**A pull request that changes how the plugin uses Paseo or Infisical** (an API call, hook, CLI call, setting or
security assumption added or dropped, or a fact in `docs/` about either) checks in the same pull request
whether the watch has to change with it, and changes it: the surface and questions in `SKILL.md`, and the diff
paths and patterns in `collect.sh`.

## Releasing

1. Raise `version` in `package.json` (and `package-lock.json`, `npm version <x.y.z> --no-git-tag-version`) and
   add a section to `CHANGELOG.md`, in a pull request.
2. After the merge, tag the merge commit `v<x.y.z>` and create a GitHub release from it.
3. The tag runs `.github/workflows/publish.yml`: typecheck, tests, the build check, then `npm stage publish` through npm's trusted
   publishing (no token). A maintainer approves the staged version on npmjs.com (*Staged Packages*, 2FA); only
   then is it live.

## Fixing a bug: one-off or a class?

Before fixing a bug, decide which of the two it is, and say so in the pull request.

**A one-off mistake:** a wrong condition, a typo, a case missed in one place. Nothing about the approach invites
it again. Fix it and add a test that fails without the fix.

**An instance of a class:** the same kind of mistake can exist elsewhere in the code or will come back with
the next change. Signs:

- It is the second fix of the same kind.
- The fix is a guard such as "did X change in the meantime?" or "check again after waiting".
- The fix repeats a check that already exists somewhere else.
- A reviewer could find a sibling of it by looking for the same pattern.

For a class, do not only patch the instance:

1. Look for the other instances and list them.
2. Prefer a change of approach that makes the whole class impossible: one place that does the thing instead of
   many, an immutable snapshot instead of state read twice, operations run one after another instead of
   interleaved, failing closed instead of open.
3. At least add a test that covers the class, not the instance: an invariant over many generated inputs or
   event sequences rather than one example. Add it to [docs/invariants.md](docs/invariants.md).
4. If the change of approach is too big for now, fix the instance, and add the class to the table below with
   the planned change.

## Known classes

Invariant IDs refer to [docs/invariants.md](docs/invariants.md).

| Class | How it is handled | Covered by |
|---|---|---|
| State read at one point of an async flow and used at a later one (settings, connection, revocations, catalog changing during a launch) | One immutable connection object (settings, client, catalog; `server/connection.ts`), replaced, never changed. A host lock (`server/host-lock.ts`): launches hold it shared; connection and credential changes and stop hold it exclusively, so they wait for launches under way and never interleave with them or each other. Per project, decisions and fetches run one at a time and read the connection when their turn comes; a panel revoke, assignment changes and catalog reads revoke in that same turn, so a panel revoke waits only for its own project. A launch uses the one connection its session came with. Shared reads (catalog, proxy CA) never report a read that began before they were asked for (`server/shared-read.ts`). On the settings screen, the fields are locked while a save runs, also on the page opened again meanwhile, so the draft a save started from is the draft it ends with (`client/draft.ts`); only the latest catalog refresh shows its result. | S1, S1-known, S1-strict, S1-handout, S1-over, S2, S2-latest, S3, S3-asked (session model, `test/session.model.test.ts`); H1-H4 (`test/host-lock.test.ts`); D1-D3 (`test/draft.test.ts`). The field lock and the latest-refresh rule on the settings screen have no automated test. |
| Work that outlives its lease changes shared state (a launch that ran out of time goes on and marks a renewal as under way, or changes project state without holding the lock) | A launch's work on project state runs only under `held(lease, …)` in `server/sessions.ts`, which forks the launch's lease first: once the lease has ended (the launch ran out of time), the work stops there, before it decides or changes anything. Work that may outlive the launch (a fetch, a renewal) takes a lease of its own before it marks anything. Decisions about sessions (hand out, fetch, renew, revoke) are made only under a lease, in the project's turn or with the host lock held exclusively. Outside these, project state only records and reports: `prune` drops expired sessions, `recordError` keeps the last error for the panel, and `trackAgent`, `untrackAgent` and `trackTerminal` note who uses which session for "restart needed"; none of them decides anything. Writes to the data folder (proxy CA, untrusted workspaces) end before a stop does, and the CA path goes to launches only once its record is written, so the next start finds what launches used. | S5-renew (the session model lets launches run out of time at random points); H2 (a released lease cannot be forked); "review 3: a start that runs out of time during its workspace lookup does not stop renewals" in `test/plugin.test.ts`; "ci: launches get the CA path only once its record is written, so a restart finds it" and "ci: a stop waits for a CA write under way" in `test/proxy-ca.test.ts`. |
| Pending follow-up work kept in one slot that a later event overwrites or clears (the check for leftover sessions after a session request without an answer, dropped by a connection change or by a check whose list was read before that session existed) | One check per vault (`server/leftovers.ts`), with numbered notes, each with its own due time: a check runs when the earliest note is due and clears only the notes that were due and made before its list read began, so a later note never puts off an earlier one. A connection or credential change keeps the old vault's check, which runs with the retired client (access token only); if that client cannot log in, the log says that sessions of the old connection may stay active until they expire. A stop runs every check still noted within its time, and the log says when the next start has to look. A revocation the retired client can no longer make leaves the revocation queue, so the check of the connection in use, which lists the host's sessions, finds it. | S1-lost (the session model loses Infisical's answers at random, and after a stop starts the plugin anew on the same data); "review 3: a session request without an answer during a check for leftovers is looked for later", "review 3: a session request without an answer is looked for after a connection change", "review 3: an old connection's check for leftovers that cannot log in says the sessions may stay", "final review: a session request without an answer just before a stop is looked for at the stop", "final review: a stop that cannot look for such a session says the next start revokes it" and "final review: a revocation the replaced client cannot make is handed to the current connection's check" in `test/plugin.test.ts`; "final review: a later request without an answer does not put off the check for an earlier one" in `test/units.test.ts`. |
| Assignment combinations that end in two services on one host | `expandEntries` leaves clashing bundle members out. No change the picker applies to the saved list adds a single entry that clashes with a service the list uses: `setSingleService` leaves the list as it is then, and the picker says why. A list written into the settings document by other means can still hold two clashing single entries; the project's launches then fail and the panel names the clash. | A1, A3, A4, A4-stale (property tests, `test/assignment.properties.test.ts`). |
| A stored copy of something derived goes stale: a decision made on one version and applied to another (a session's copy of the assignment it was fetched for, updated only for the current session and only at a launch; a picker switch offered for the list on screen and applied to the list as saved by then; a proxy CA checked when it arrived and written later; what a fetch found dropped, shown for the next connection; a move to another Claude account kept until the reset its limit named, after the account left had room again) | Decisions derive from the source as it is when they are applied, not from a copy. Whether a session fits is decided from the project's assignment and the catalog as last read, when the project's turn comes, for every live session of the project, the current one and older ones agents still use (`decide` and `misfits` in `server/sessions.ts`). A session keeps a record of what was fetched (`minted`), which is compared with what the assignment reaches now; an assignment change still to come in the project's turn makes launches wait for it rather than take a session it may revoke. Changes to an assignment are functions applied to the latest saved list, and each is safe on any list (`setSingleService` in `shared/assignment.ts`). The CA store checks the proxy in use when the write runs. Reports derived with one connection are shown only for it. Why a session ended is kept per session, so "restart needed" gives the reason of the sessions agents use. A move to another Claude account holds only while the newest check finds the account left at its limit (`overrideHolds` in `shared/claude-model.ts`). | S7 (session model, which also writes assignments another way with the same reach); A4-stale; "example: a session kept for entries written another way is revoked when a service leaves the bundle" in `test/session.model.test.ts`; "final review: a session kept for entries written another way is revoked when a service leaves the bundle", "final review: an older session agents still use is checked against the assignment as it is now" and "final review: what one connection found dropped is not shown for the next one" in `test/plugin.test.ts`; "final review: switching on a service that clashes with one saved meanwhile leaves the list as it is" in `test/assignment.properties.test.ts`; "final review: a CA whose write waits while the proxy changes is dropped" in `test/proxy-ca.test.ts`; "review 4: restart needed gives the reason of the session the agent uses, not an older one" in `test/plugin.test.ts`. C11 (`test/claude.model.test.ts`, `test/claude.plugin.test.ts`). The client side of the picker (the toast) has no automated test. |
| Secrets in messages (errors, logs, RPC answers) | Errors are built in one place (`toError` in `server/infisical.ts`), which removes secrets before shortening. Never log request or response objects whole. | S6 (session model and the tests listed under it). |
| Content of Claude answers or of agents kept or shown (a usage check's answer, an agent's error text, a prompt) | A check keeps only the status and the headers of Anthropic and the proxy (`request-id`, `retry-after`, `anthropic-*`, `x-agent-vault-*`) and drops the answer unread (`server/claude-probe.ts`); a reading is numbers and an error kind (`classify` in `shared/claude-model.ts`), and the record's schema takes nothing else (`server/claude-store.ts`). A limit is told by a fresh check, never by an agent's error text; the switch log holds IDs, account names and the project name. The texts that notifications, usage cards and the page share come from `shared/claude-texts.ts`. | C1, C2 (`test/claude.model.test.ts`, `test/claude.plugin.test.ts`). |
| An account judged by a request other than the agent's (a check with another model than the agent uses, whose own limits it does not show) | Every judgment of an account for an agent goes through `stateFor` in `shared/claude-model.ts` with the agent's model: the general check, and the check made with that model. Accounts are checked with each model agents use now (`modelOfAgent`), and every window of an answer is read, so a limit of one model shows. | C10 (`test/claude.model.test.ts`, `test/claude.plugin.test.ts`, `test/claude.view.test.ts`). |
| A time written for the reader on the daemon, whose time zone is not the reader's (a limit's end in a usage card or a notification) | Clock times are made only in the app: `clock` lives in `client/clock.ts`, which the daemon never loads. Texts made on the daemon say how long (`inTime` in `shared/claude-texts.ts`); a usage card leaves the time to the reset Paseo writes beside it. A test fails when `server/` or `shared/` format a clock time. | C9 (`test/claude.model.test.ts`, `test/claude.plugin.test.ts`). |
| Unknown or unreadable state (settings not loaded, record not readable) | Fail closed where it decides about access: no session rather than one that may be wrong. Whether a workspace is untrusted is answered in one place (`resolveWorkspace` in `server/plugin.ts`, metadata and the plugin's own record) for launches and the status RPC alike. | S4: "review 2: an unreadable list of untrusted workspaces blocks sessions until it can be read" and "hardening: an untrusted workspace stays blocked after a restart even when the metadata write failed" and "review 4: status reports a workspace blocked by its metadata alone as untrusted" in `test/plugin.test.ts`. |
