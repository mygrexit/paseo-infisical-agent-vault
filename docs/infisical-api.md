# Infisical behavior the plugin relies on

Checked against Infisical Cloud (EU region) with a machine identity holding the project role Member, and
against Infisical's backend source, in December 2026. Agent Vault is a preview feature; recheck after
Infisical updates.

## Access

- The identity must be a member of the Agent Vault project. An organization role alone gives
  `403 ProjectMembershipNotFound` on every Agent Vault call.
- Access bundles are granted to project members only. A member sees only services in bundles granted to it.
- Every Agent Vault call needs `projectId` (query string for GET, body for POST); without it: `400`.

## Calls

| Purpose | Call | Notes |
|---|---|---|
| Log in | `POST /api/v1/auth/universal-auth/login` `{clientId, clientSecret}` | `{accessToken, expiresIn, accessTokenMaxTTL, tokenType}`; wrong secret: `401 Invalid credentials` |
| Catalog | `GET /api/v1/agent-vault/services?projectId&limit&offset` | `limit` 1–100 (default 20), `{services, totalCount}`; a service has `name`, `type` (`http`, `mcp`, `postgres`, `mysql`, `ssh`), `hostPattern`, `allowedMethods`, `allowedPathPrefixes`, `accessBundles[{id,name}]`; no secret values |
| Session | `POST /api/v1/agent-vault/sessions` `{projectId, services, ttl, label, metadata}` | `{session:{id, token, expiresAt, createdAt, services[{name,…}]}}`; the token (`agv_…`) is returned only here. `ttl` like `24h`, at least 1 minute. `label` up to 128 characters. `metadata` up to 20 string pairs, keys without `=`. No proxy URL in the answer. |
| Own sessions | `GET /api/v1/agent-vault/sessions?projectId&scope=mine&status=active&metadata=key=value` | `metadata` repeats for more pairs, all must match. `scope=all` needs more than Member. |
| Revoke | `POST /api/v1/agent-vault/sessions/{id}/revoke` | Idempotent; a member may revoke its own sessions |

## Errors when fetching a session

The session request is all or nothing. Error bodies are `{reqId, statusCode, message, error}`.

- `400 ServiceNotGranted`: a named service is unknown or not in a bundle granted to the caller.
- `400 ServiceHostConflict`: two services share a host pattern entry. Patterns are comma lists; each entry is
  trimmed, lowercased, a trailing dot dropped, and gets port 443 when it has none. Only identical `host:port`
  keys conflict; a wildcard covering a host does not.
- `422 ValidationFailure`: invalid input; `message` is a list of issues.
- `429 RateLimitExceeded`: reads are limited to 60 and writes to 200 per minute by default.

## Proxy

- Clients authenticate with `x-agent-vault:<token>@` as proxy credentials (basic).
- Responses carry `X-Agent-Vault-Decision: brokered | passthrough | blocked | error`. A host no service in the
  session covers gets `403` with `X-Agent-Vault-Error: host_not_allowed`.
- A revoked session was refused about 36 seconds after the revocation in our test: the `CONNECT` itself gets
  `403` with `X-Agent-Vault-Error: session_invalid`. The proxy rechecks sessions once per poll interval,
  60 seconds by default.
