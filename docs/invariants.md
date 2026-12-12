# Invariants and the tests that check them

What the tests check today. Where a test checks less than the invariant first planned, the entry says so
and why. Test names are quoted exactly as in the test files.

## Assignment (`shared/assignment.ts`, `shared/hosts.ts`)

Property tests over generated catalogs and entry lists, all in `test/assignment.properties.test.ts`.
Single entries are never left out, so two single entries on one host would clash in the session. No change
the picker applies adds such a pair, also when the saved list changed since the picker showed it (A4-stale);
A1 and A4 start from lists without such a pair.

| ID | Invariant | Test |
|---|---|---|
| A1 | For a list the picker can produce, no two services of the expansion share a host:port key; for any list, the only clashes left are between two single entries. *Narrowed:* the plan said "never", but a single entry is never left out. | "A1: the services of an assignment never share a host:port key" |
| A2 | Every service of the expansion is in the catalog, appears once and is reached by a single entry or a whole bundle; `dropped` is exactly the entries with nothing behind them in the catalog; the order of the entries does not matter. *Narrowed:* "reaches nothing" means "has no service in the catalog"; an entry whose services are all left out or already reached is not dropped. | "A2: services come from the catalog, entries that reach nothing are dropped", "A2: the order of the entries does not matter" |
| A3 | Single entries are always kept; a bundle member that clashes is in `leftOut` (with the bundle, the service it clashes with and the shared keys), never in `services`; every member of a whole bundle is either used or left out. | "A3: single entries win; a clashing bundle member is left out, not used" |
| A4 | From a list the picker can produce, no change ends in two single entries on one host, also over many steps from an empty list. Covers the changes the picker offers, plus whole-bundle switches, switching any service on or off and `preferService` called directly. *Narrowed:* only from lists without two clashing single entries. | "A4: no change the picker offers ends in two single entries on one host", "A4: the switches without a pick from the picker" |
| A4-stale | A change the picker decides on the list it shows and applies to another list, as saved meanwhile elsewhere, never ends in two single entries on one host: switching on a service that clashes with one the saved list uses leaves that list as it is. Added in the final review: the picker checked the list on screen and wrote to the saved one. | "A4-stale: a change decided on the list shown and applied to the list saved by then adds no clash", plus the example "final review: switching on a service that clashes with one saved meanwhile leaves the list as it is" |
| A5 | Switching a service off removes it entirely, keeps every other single entry and keeps every other member of the split bundles that was used before. | "A5: switching a service off removes it and keeps the rest of its bundles", plus the examples "a member left out only for the service switched off comes in" and "switching off keeps the members used before over what another bundle could now bring" |
| A5b | Switching a service off brings in every member of its split bundles that then clashes with nothing used. | "A5b: switching a service off brings in the members of its bundles that clash with nothing" |
| A6 | Taking a left-out service (`preferService`) makes it used and no longer left out. | "A6: taking a left-out service makes it used" |
| A7 | The summary mentions left-out services exactly when `leftOut` is non-empty, with their count. | "A7: the summary mentions left-out services exactly when there are some" |

## Sessions (`server/sessions.ts`, `server/plugin.ts`)

Most of these are checked by the session model: random event sequences against the real plugin and two mock
Infisicals (`test/session-model.ts`, which also defines each check), in `test/session.model.test.ts`, test
"session model: S1, S2, S3, S4, S5-renew, S6 and S7 hold in full over random event sequences". The same file
holds fixed examples, the smallest cases found; each is listed below with the invariant it checks.

After the events have settled, every run goes on the same way: when the events stopped the plugin, S1-lost is
checked at the stop and the plugin starts anew on the same data folder, as after a restart; then one launch
per project, the leftover rounds and the renewal round; then a stop of its own. So S2-latest, S1-lost and
S5-renew are checked in runs with a stop too.

The operations S1 speaks of are a panel revoke of a project, a stop, a connection change and a credential
change (save or delete).

| ID | Invariant | Tests |
|---|---|---|
| S1 | Once everything has settled, no session an operation must end (created before it completed, or asked for before that) is still active in Infisical, unless a revocation failed and the log says so. Sessions whose answer was lost are left to S1-lost. | model; "example: an assignment changed and changed back does not revoke a session that fits", "example: a stop that runs out of time says so" |
| S1-known | Sessions the plugin had before an operation began are revoked when it completes (unless another such operation was still running when it began). | model |
| S1-strict | The rest of S1 at completion: also sessions under way when the operation began or asked for while it ran, and operations that began while another one ran. | model; "example: a panel revoke waits for a session of the project that is being created", "example: a stop waits for a session that is being created", "example: a connection change waits for a session that is being created", "example: a credential change waits for a session that is being created", "example: a credential change during a connection change runs after it", "example: a stop during a credential change" |
| S1-handout | No launch that starts after an operation completed gets a session that operation had to end. | model; "example: a stop during a credential change" |
| S1-stop | A stop that ran out of time says so in the log when sessions it had to end are still active. *Narrowed:* such a stop is excused from S1-known and S1-strict, because Paseo ends the plugin then and the next start's leftover check revokes the rest; S1 still applies. | model; "example: a stop that runs out of time says so" |
| S1-lost | A session Infisical created although its answer never reached the plugin is revoked once the leftover checks had their turn. The one excuse: the session belongs to a connection that was replaced, and the log says sessions of a replaced connection may stay active until they expire. In a run with a stop it is checked at the stop too, where a session of the connection in use is also excused when the stop's log says the next start's check revokes it; then the plugin starts anew and that check must revoke it. *Corrected in the final review:* the check excused every lost session as soon as any such line was in the log, and runs with a stop were not checked. | model; "example: a session request without an answer while leftovers are listed is looked for later", "example: a session request without an answer is looked for after a connection change", "example: a session request without an answer before a stop is looked for at the stop" |
| S1-over | A session is not revoked while it fitted the assignment all along and nothing else (an operation, another connection, a catalog change or read) ended it. | model; "example: a launch that runs out of time during its workspace lookup does not stop renewals", "example: an assignment changed and changed back does not revoke a session that fits" |
| S2 | A launch's token comes from a connection whose Infisical, project and credential files match settings saved before the launch ended, and its proxy URL, CA file, Git URLs and general-proxy flag all come from one such settings version; the session belongs to the launch's project. | model; "example: a stop during a credential change", "example: an assignment saved while a connection change revokes reaches the launches waiting for it", "example: an assignment changed and changed back does not revoke a session that fits" |
| S2-latest | Once everything has settled, a launch gets the connection and the variables of the settings as last saved. Added in PR 2: S2 alone allows an older consistent snapshot. | model; "example: a credential change during a connection change keeps the settings as saved", "example: a stop during a credential change", "example: an assignment saved while a connection change revokes reaches the launches waiting for it" |
| S3 | A launch that starts after a successful catalog refresh gets no service its assignment (any version current while the launch ran) does not reach with the catalog the refresh returned or a later one. | model; "example: a catalog refresh does not join a read that began before it was asked for", "example: a stop during a credential change", "example: an assignment saved while a connection change revokes reaches the launches waiting for it", "example: an assignment changed and changed back does not revoke a session that fits" |
| S3-asked | The same, checked against the catalog as it was when the refresh was asked for, so a refresh never reports a read that began earlier. | model; "example: a catalog refresh does not join a read that began before it was asked for" |
| S4 | A launch in a workspace marked untrusted gets no session. The model covers created and trusted workspaces; the unknown and unreadable cases are examples. | model; `test/plugin.test.ts`: "no workspace, history opens and untrusted workspaces get nothing", "hardening: an untrusted workspace stays blocked after a restart even when the metadata write failed", "review 2: an unreadable list of untrusted workspaces blocks sessions until it can be read" |
| S5 | Concurrent launches of one project share one fetch; a panel revoke in one project does not hold up launches in another (only connection and credential changes and stop are host-wide). Not checked by the random model. | `test/plugin.test.ts`: "concurrent starts in one project share one fetch", "review 3: a panel revoke does not hold up starts in other projects"; `test/session.model.test.ts`: "example: a panel revoke does not hold up launches in other projects" |
| S5-renew | A session past half its lifetime is renewed at the next launch (or the status says why not); a launch that ran out of time never stops its project from renewing. | model; "example: a launch that runs out of time during its workspace lookup does not stop renewals" |
| S6 | The client secret, client ID, session tokens and access tokens never appear in logs, RPC answers, errors or the settings. | model; `test/plugin.test.ts`: "no token in logs, status or settings", "source never logs request or response objects whole", "hardening: a login error that repeats the request does not carry the secret", "review 2: a long echoed secret does not leak in part"; `test/connection-test.test.ts`: "connection test: nothing secret in the result or the log" |
| S7 | Once an assignment change or a catalog read has been applied and the project's turn ran, no active session of the connection in use holds a service the assignment as last saved does not reach with the catalog as the plugin last read it, unless its revocation failed and the log says so. Checked after every settle. The model also writes a project's entries another way with the same reach (single entries folded into a whole bundle, a whole bundle written as its services), which keeps the session. Added in the final review: nothing checked that these revocations happen. | model; "example: a session kept for entries written another way is revoked when a service leaves the bundle"; `test/plugin.test.ts`: "final review: a session kept for entries written another way is revoked when a service leaves the bundle", "final review: an older session agents still use is checked against the assignment as it is now" |

## Settings drafts and saves (`client/draft.ts`)

In `test/draft.test.ts`, over random sequences of edits, section saves, discards, saves made elsewhere and
reopening the page.

| ID | Invariant | Test |
|---|---|---|
| D1 | After every step, exactly the fields whose value differs from where they started count as edited, with the values typed; a save or discard of some fields leaves the other edits as they were; reopening the page brings back the edits over what is saved now. | "draft steps keep exactly the unsaved edits" |
| D2 | A draft without changes is never kept, so the inputs show the saved values. | "draft steps keep exactly the unsaved edits" |
| D3 | A save writes only the given fields, trimmed and parsed; every other setting stays as it was. | "a save writes only the given fields, cleaned up" |

Not covered by an automated test: that the settings screen locks its fields while a save runs, and that only
the latest catalog refresh shows its result (`client/settings-screen.tsx`). D1 relies on the lock: steps run
one at a time.

## Host lock and shared reads (`server/host-lock.ts`, `server/shared-read.ts`)

In `test/host-lock.test.ts`.

| ID | Guarantee | Test |
|---|---|---|
| H1 | An exclusive hold waits for every shared lease, forks included, and shared requests made after it wait for it. | "host lock: exclusive waits for shared leases and keeps later ones out" |
| H2 | Exclusive holds run one after another; an aborted wait leaves the queue; a released lease cannot be forked. | "host lock: exclusive runs one after another; an aborted wait leaves the queue" |
| H3 | A serial queue runs one item at a time, in order, and goes on after a failure. | "serial queue: one item at a time, in order, failures do not stop it" |
| H4 | `latest()` never joins a read that began before it was called; reads never overlap; callers waiting together share the queued read. | "shared read: latest() never joins a read that began before it; reads never overlap" |

## Claude accounts (`shared/claude-model.ts`, `server/claude-accounts.ts`)

Property tests in `test/claude.model.test.ts`; the plugin tests in `test/claude.plugin.test.ts` run the real
request against a stand-in gateway (a local HTTP server). See [Claude accounts](claude-accounts.md).

| ID | Invariant | Test |
|---|---|---|
| C1 | A check goes only to the gateway address of the settings, follows no redirect and carries a placeholder token; a reading holds numbers and an error kind, never text of the answer, a request ID or a token, also on disk. | "C1: a check goes only to the gateway address, as Claude Code asks, with a placeholder token, and keeps no text", "C1: no gateway address, no check; a redirect is not followed", "C1: a check's answer: numbers from Anthropic's headers, else the error the answer shows", "C1: a reading holds no text of the answer, whatever the headers say" |
| C2 | A move whose agent cannot be opened again or told to go on is still logged, as not continued; the record holds no text of the agent. | "C2: an agent that cannot be opened again or told to go on is listed as not continued; the record holds no text of it" |
| C3 | Only names of the pattern `^[a-z0-9-]{1,32}$` reach the settings, the gateway address and `CLAUDE_GATEWAY_ACCOUNT`; the open hook sets the project's account over the active one, and nothing for another provider, a history view or an untrusted workspace. | "C3: only names of the pattern go into the settings, the address and the variable", "C3: the open hook sets the account: the project's own over the active one; nothing for another provider, a history view or an untrusted workspace" |
| C4 | The recommendation, and with it every automatic choice, never picks an account that is flagged, at its limit, failing, unchecked for 30 minutes or within 7 days of its token's end. | "C4: the recommendation never picks an account that is flagged, full, failing, unchecked or about to lose its token", "C4: a flagged account is never switched to; with no account left, nothing moves and the notice says which is free first" |
| C5 | An agent is moved only with automatic switching on, only off an account at its limit, at most once in 30 minutes, and never to the account it is on. | "C5: a switch only with automatic switching on, only off a full account, at most once per cooldown, never to the same account", "C5: a failed turn at the limit moves the agent, opens it again and tells it to go on; not again within the cooldown" |
| C6 | Paseo's usage list gets one card per listed account and the agent's own account in its popover, with the two limits, their pace, *Active* and the token's end, or the error text instead of numbers. | "C6: Paseo's usage cards: every account, the agent's own in its popover, numbers with pace, Active and the token's end" |
| C7 | An agent that stopped at a limit with every other account full, with switching on, waits, also across a restart, and goes on (opened again, told to continue) once the account it would get at its next open has room by a check, while switching is on; at most once, and a failure to open it again is told. Writing to it (also while the failed turn is still handled) or archiving it ends the wait. | "C7: an agent left waiting with every account full goes on once an account has room, also after a restart", "C7: after a restart, a waiting agent goes on at the first hook of any kind, not only an agent's", "C7: a waiting agent someone writes to, or that is archived, is not resumed", "C7: an agent archived while another waiting agent is opened again is not told to go on", "C7: a message while the check after the failed turn runs keeps the agent from waiting", "C7: waiting agents stay put while automatic switching is off, and one that cannot be opened again is reported" |
| C8 | A limit ends with the reset that was ahead when the check found it; a check whose limit has ended says nothing until the account is checked again: 30 seconds after the reset, in the next round, or before an agent opens on it. | "C8: a refusal ends with the reset that was ahead at the check, not with a later one", "C8: a limit that ended since the last check is no longer known: the account counts as unchecked until checked again", "C8: a full account is checked again just after its reset, and a waiting agent goes on then", "C8: an agent opening after its account's reset, before the next round, gets a fresh check first" |
| C9 | No clock time is made on the daemon: notifications and usage cards say how long; clock times are written only in the app (`client/clock.ts`). | "C9: no clock time is made on the daemon: server/ and shared/ never format one", "C9: no clock time is written on the daemon: usage cards and notifications say how long, the app says when" |
| C10 | Every unified window of a check's answer is read with whether it refused; a further window that is full without refusing limits nothing. An account refused for one model counts as full for that model only; accounts are checked with an agent's model (a Claude model id from Paseo's view of the agent, never the general check's own) only for models agents use now; opening, moving and resuming an agent only pick accounts with room for its model. | "C10: every unified window of an answer is read, with whether it refused; only windows have numbers", "C10: an account full for one model is full for that model only", "C10: the model an agent is checked with: its model as Paseo reports it, only a Claude model id", "C10: an agent opens on an account with room for its model, though the general check finds room on its own", "C10: a turn that fails at a model's own limit moves the agent, though the general check finds room", "C10: checks with a model only for models agents use now; the general check stays the small one", "C10: the usage card shows further windows, and a model at its own limit", "C10: further windows show as meters, and a model at its own limit as a line of its own", "C10: a Paseo that cannot say an agent's model still gives the agent its account" |
| C11 | A move to another account ends once a check finds room on the account left (for the model of the move, when that was its own limit), at the latest at the reset it named; every round checks every account, also one at its limit. | "C11: a move ends once the account it left has room again by a check, not only at the reset it named", "C11: a full account is checked in every round, and a move ends once the account left has room again" |

## Other seeds and replaying a failure

The random tests take `FC_SEED` and `FC_RUNS` from the environment. Defaults: seed 20261203 and 400 runs in
`test/assignment.properties.test.ts` and `test/session.model.test.ts`, seed 42 and 300 runs in
`test/draft.test.ts`, seed 20261211 and 400 runs in `test/claude.model.test.ts`.

```bash
FC_SEED=1 FC_RUNS=1000 node --import tsx --test test/session.model.test.ts
```

A failure prints the seed and the counterexample; the session model also prints the events and what
happened. To replay it, run the same file alone with the same `FC_SEED` and `FC_RUNS`. Run the session model
alone, not within `npm test`: next to other busy processes, file access can end at another point and change
the interleaving, so the same seed may take another path.
