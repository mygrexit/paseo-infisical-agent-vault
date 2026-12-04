# Contributing

```bash
npm install
npm run typecheck
npm test
```

Keep pull requests small, with a short, neutral description of what changed and why.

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
   event sequences rather than one example.
4. If the change of approach is too big for now, fix the instance, and add the class to the table below with
   the planned change.

## Known classes

| Class | How it is handled |
|---|---|
| State read at one point of an async flow and used at a later one (settings, connection, revocations, catalog changing during a launch) | One immutable connection object (settings, client, catalog; `server/connection.ts`), replaced, never changed. A host lock (`server/host-lock.ts`): launches hold it shared; connection and credential changes and stop hold it exclusively, so they wait for launches under way and never interleave with them or each other. Per project, decisions and fetches run one at a time and read the connection when their turn comes; a panel revoke, assignment changes and catalog reads revoke in that same turn, so a panel revoke waits only for its own project. A launch uses the one connection its session came with. Shared reads (catalog, proxy CA) never report a read that began before they were asked for (`server/shared-read.ts`). The session model test (`test/session.model.test.ts`) checks the session invariants over random event sequences. On the settings screen, the fields are locked while a save runs, also on the page opened again meanwhile, so the draft a save started from is the draft it ends with (`client/draft.ts`, `test/draft.test.ts`); only the latest catalog refresh shows its result. |
| Work that outlives its lease changes shared state (a launch that ran out of time goes on and marks a renewal as under way, or changes project state without holding the lock) | A launch's work on project state runs only under `held(lease, …)` in `server/sessions.ts`, which forks the launch's lease first: once the lease has ended (the launch ran out of time), the work stops there, before it decides or changes anything. Work that may outlive the launch (a fetch, a renewal) takes a lease of its own before it marks anything. Project state changes only under a lease or in the project's turn. The session model test lets launches run out of time at random points and checks that renewals still happen. |
| Pending follow-up work kept in one slot that a later event overwrites or clears (the check for leftover sessions after a session request without an answer, dropped by a connection change or by a check whose list was read before that session existed) | One check per vault (`server/leftovers.ts`), with numbered notes: a check clears only the notes made before its list read began. A connection or credential change keeps the old vault's check, which runs with the retired client (access token only); if that client cannot log in, the log says that sessions of the old connection may stay active until they expire. The session model test loses Infisical's answers at random and checks that every session created that way is revoked once the checks had their turn. |
| Assignment combinations that end in two services on one host | `expandEntries` leaves clashing bundle members out; the picker never makes two single entries on one host. Property tests over generated catalogs and assignments check this (`test/assignment.properties.test.ts`). |
| Secrets in messages (errors, logs, RPC answers) | Errors are built in one place (`toError` in `server/infisical.ts`), which removes secrets before shortening. Never log request or response objects whole. |
| Unknown or unreadable state (settings not loaded, record not readable) | Fail closed where it decides about access: no session rather than one that may be wrong. |
