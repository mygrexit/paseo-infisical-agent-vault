# Claude accounts

The plugin can choose which Claude account (subscription) each agent uses, show how much of each account's
limits is used, and move agents to another account when theirs is at its limit. It needs a gateway that holds
the login of every account and that your agents already reach Claude through. The plugin holds no token.

## What it does

- **Accounts:** a list of the accounts your gateway knows, each with its name, a display name and the day
  `claude setup-token` made its token. One account is **active**: new agents get it. A project can keep its own
  account instead (*Projects* on the *Claude accounts* tab).
- **The variable:** when an agent of a listed provider opens (`claude` by default), the plugin sets
  `CLAUDE_GATEWAY_ACCOUNT` to the account's name, also when Paseo opens it again: the environment variable the
  plugin sets for the agent start. Your launcher maps it to a gateway route, at every start. A running agent keeps its account until it is
  opened again; the tab counts such agents per account and opens them again on request.
- **Usage:** every 10 minutes the plugin checks each account with the smallest possible question through the
  gateway and keeps the share of the 5-hour and the weekly limit used and when each resets. The tab shows them as
  meters, Paseo's usage list as one card per account (*Active* on the active one), and an agent's own account in
  its usage popover. From the last checks the plugin works out the pace: when an account runs out before its
  reset at the recent rate, the tab and the card say when.
- **Recommendation:** with two or more accounts that can be chosen, the tab names the one that lasts longest and
  chooses it for new agents with one click.
- **Automatic switching** (off by default), described below.
- **Clear errors:** a failed check shows what went wrong and the next step on the account's card and in Paseo's
  usage list. Opening an agent whose account failed its last check sends a notification (once per account
  within 30 minutes).

## What the gateway provides

The plugin assumes this of the gateway; nothing of it is configured in the plugin except the address.

- **One address per account** of the form `<gateway>/<path>/{account}`, set under *Advanced → Gateway address*
  with `{account}` where the name goes, such as `http://gateway.example.com:8080/account/{account}`. The plugin
  appends `/v1/messages` and sends its checks only there. It does not follow redirects.
- **Anthropic's API behind it:** a request to that address reaches Anthropic's Messages API with the account's
  token. The plugin sends `Authorization: Bearer placeholder`; the gateway replaces it.
- **An unknown account:** status 404 without any `anthropic-*`, `request-id` or `x-agent-vault-*` header.
- **A broken way behind the gateway** (the account's Agent Vault session is no longer valid, or the Agent Vault
  proxy is off): status 502 without those headers.
- **Answers pass through unchanged**, from Anthropic and from the Agent Vault proxy, including the proxy's
  `x-agent-vault-error` header.
- **A launcher** that reads `CLAUDE_GATEWAY_ACCOUNT` at every agent start, also when Paseo opens an agent again,
  and sends that agent's Claude requests through the account's route. Without the variable it does what it did
  before.
- **Account names** are lowercase letters and digits, at most 32 (`^[a-z0-9]{1,32}$`), as the gateway and the
  launcher take them. The plugin only ever sets names of its list, and its list only takes names of that form.

## The check

One `POST` to the account's address with `max_tokens: 1`, the model `claude-haiku-5-5`, the system prompt
Claude Code sends and the question `hi`, and the headers `anthropic-version: 2023-06-01` and
`anthropic-beta: oauth-2025-04-20`. It gives up after 10 seconds. The plugin reads the status and the values of
these headers only: `anthropic-ratelimit-unified-5h-utilization` and `-reset`, the same for `7d`,
`anthropic-ratelimit-unified-status`, `retry-after` and `x-agent-vault-error`. Whether any `request-id`,
`anthropic-*` or `x-agent-vault-*` header is there tells who answered: Claude, the proxy or the gateway itself.
The answer's text is never read; the plugin drops it unread.

The checks run one account after the other, every 10 minutes while *Check the usage every 10 minutes* is on and
a gateway address is set, and once at start. *Check* on an account's card or under *Advanced* checks at once.
Paseo's usage list shows what the last check found, and checks an account itself only when that check is
older than 10 minutes, so opening the list now and then adds no checks while the timer runs.

| What the check gets | What the plugin says |
|---|---|
| No connection, or no answer in 10 seconds | Can't reach the Claude gateway: check the address and whether the gateway runs |
| 404 without Anthropic's headers | The gateway doesn't know this account: the name has to match the gateway's list |
| 502 without Anthropic's headers | The way to this account is interrupted: its Agent Vault session is no longer valid, or the Agent Vault proxy behind the gateway is off |
| `x-agent-vault-error: session_invalid` | This account's Agent Vault session is no longer valid |
| `x-agent-vault-error: host_not_allowed` | The Claude service is missing from this account's access bundle |
| 401 from Anthropic | Claude no longer accepts this account's token: run `claude setup-token` |
| 429, or `status: rejected` | At its limit, free again at the reset (or after `retry-after`) |
| Any other status, also a 404 or 502 with a header of the proxy (`x-agent-vault-*`) | Claude or the gateway answered with an error, with the status; the plugin does not guess further |

## Automatic switching

Off by default; *Automatic switching* on the tab switches it on for all accounts. An account with *Can be chosen
automatically* off is never chosen, neither recommended nor switched to.

- **No switching per request.** The plugin only chooses the account when an agent opens.
- **A new agent** whose account is at its limit gets the account that lasts longest instead.
- **An agent that stops at the limit:** when a turn fails, the plugin checks the agent's account at once. Only if
  that account is at its limit does it move the agent: it sets the new account, opens the agent again and sends
  it `Continue.`. The conversation stays.
- **Once per limit event:** an agent is moved at most once in 30 minutes. It keeps the new account until the one
  it left is free again; after that it gets its usual account at its next open.
- **All accounts full:** nothing moves. A notification says which account is free first, and when.
- **Every switch is visible:** as a notification that opens the agent, and in *Recent switches* on the tab (the
  last 100 are kept): when, which agent and project, from which account to which, and whether the agent could be
  told to go on. No text of the agent is kept.
- **Off:** at the limit a notification says when the account is free again and which other account has room.

## What is kept

`claude-accounts.json` in the plugin's folder (see [Reference](reference.md#files-the-plugin-keeps)): per account
the last 48 checks (time, shares, resets, or the kind of error and the status), the agents moved automatically
until their account is free, and the switch log. Never a question, an answer, a request ID or a token. The
settings document `claude-accounts` holds the list, the gateway address and the choices; it is plain JSON sent
to every client.

## What is not reliable

- **The limit is seen after the turn.** Paseo gives plugins no signal while a turn runs, so a stuck agent is only
  moved once its turn has failed. The error text is not read; the fresh check decides.
- **Subagents' limits** are not seen on their own; they share the account of their agent.
- **The first answer after a move takes longer:** Claude's prompt cache belongs to an account, so the new account
  reads the conversation in full once.
- **A check starts an idle account's 5-hour window,** and three accounts take about 430 tiny checks a day. Switch
  the timer off under *Advanced* if that matters; the plugin then checks only when you press *Check* or open
  Paseo's usage list.
- **The pace** is a straight line through the checks of the last hour (5-hour limit) or six hours (weekly
  limit); a sudden burst shows only at the next check.
- **Untrusted workspaces** get no account, like they get no session.
- **The token date** is what you entered; the plugin cannot read the token.

## Going back to an earlier version

The accounts live in their own settings document and their own file, so an earlier version of the plugin
neither reads nor rewrites them, and the Agent Vault settings are unchanged. After going back, agents get no
`CLAUDE_GATEWAY_ACCOUNT` and use whatever your launcher does without it.

## Words

The texts on the page, in the usage cards and in notifications use these words, for readers who are not
technical. `test/words.test.ts` checks the texts of `shared/claude-texts.ts`, `client/claude-view.ts`,
`client/claude-screen.tsx` and `client/overview.tsx`.

| Say | Not |
|---|---|
| account | profile, seat |
| limit, at its limit | quota, rate limit, throttled |
| check | probe, ping, poll |
| share used, used | utilization |
| move, switch | failover, override |
| free again | reset window, cooldown |
