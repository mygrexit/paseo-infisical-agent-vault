import { PROBE_MODEL, type CheckAnswer } from "../shared/claude-model";
import { anySignal, timeoutSignal } from "./signal";

export { PROBE_MODEL };
export const PROBE_TIMEOUT_MS = 10_000;

/** The headers the check reads; every other header of the answer is dropped unread. */
function keep(name: string): boolean {
  return (
    name === "request-id" ||
    name === "retry-after" ||
    name.startsWith("anthropic-") ||
    name.startsWith("x-agent-vault-")
  );
}

/**
 * One usage check of an account: a request for one token at `url` (made by `probeUrl` from the
 * settings, nothing else), as Claude Code makes it, with a placeholder where the token goes, since
 * the proxy behind the gateway puts the account's token in. Asks `model`: the small general one,
 * or the model of an agent, whose own limits only a request for it shows. Returns the status and
 * the headers the check reads; the body is dropped unread. Follows no redirect, so it never
 * reaches another address.
 */
export async function probe(
  url: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  model: string = PROBE_MODEL,
): Promise<CheckAnswer> {
  const timeout = timeoutSignal(PROBE_TIMEOUT_MS);
  // `signal` lives as long as the plugin: every check takes its listener off again.
  const { signal: combined, release } = anySignal([signal, timeout]);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      signal: combined,
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
        authorization: "Bearer placeholder",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  } catch {
    release();
    return { failure: timeout.aborted ? "timeout" : "unreachable" };
  }
  release();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (keep(name.toLowerCase())) headers[name.toLowerCase()] = value;
  });
  await response.body?.cancel().catch(() => undefined);
  return { status: response.status, headers };
}
