# Reviewing this repository

An outside review (a person or a review tool) gets the prompt below. The rules after it decide what happens
with the findings, so that review rounds end.

## Prompt

```
Review this repository (a Paseo plugin that hands out short-lived Infisical Agent Vault sessions
to agents). Do not change any file; report only.

Read first: README.md and docs/ (setup, security, reference, limits), CONTRIBUTING.md (the "Known classes" table), docs/invariants.md.
The session core (server/sessions.ts, server/plugin.ts, server/host-lock.ts, server/leftovers.ts,
server/connection.ts) is built so that these classes cannot occur by structure.

Report a finding only if you can show it: a script or a test (node --import tsx, using
test/mock-infisical.ts and test/harness.ts like the existing tests) that fails on the current code.
Without a reproduction, list it separately under "unproven", at most 5.

Severity:
- blocker: an agent gets access it should not have, a session stays active after revoke/stop/
  connection change/credential change without the log saying so, a token or secret leaves the
  process (logs, errors, RPC answers, settings), or the plugin hangs or crashes.
- minor: everything else.

For each finding say which known class it belongs to, or that it is a new class, and why the
existing structure did not prevent it. Order by severity. Keep it short.
```

## What happens with the findings

- Run every reproduction before acting on it. A finding without one is not fixed; at most it becomes an issue.
- Blockers are fixed before the release, each with its reproduction as a regression test.
- Minor findings become issues for the next patch release and do not hold up the current one. Fix them right
  away only when the fix is small and nothing is released yet; no further review round follows such fixes.
- Classify every fix as described in [CONTRIBUTING.md](../CONTRIBUTING.md). A finding in a known class means
  the structure has a gap: find the gap, not only the instance.
- A round with no blockers ends the review.
