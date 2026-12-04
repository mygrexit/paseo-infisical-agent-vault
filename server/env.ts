import { keyCovered, urlHostKey } from "../shared/hosts";

/**
 * Builds the variables a launch receives for one session. The output depends only on its inputs,
 * so a reused session yields exactly the same variables (Paseo reopens agents whose launch
 * environment changes).
 */

export interface EnvOptions {
  proxyUrl: string;
  token: string;
  /** CA path as the agent sees it; not checked on the daemon host. */
  caFile: string;
  gitUrls: readonly string[];
  generalProxy: boolean;
  /** `host:port` keys the session's services cover; Git addresses outside them connect directly. */
  hostKeys: readonly string[];
}

export const PROXY_USER = "x-agent-vault";

/** Puts `x-agent-vault:<token>@` into the configured proxy URL. */
export function proxyWithToken(proxyUrl: string, token: string): string {
  const url = new URL(proxyUrl);
  return `${url.protocol}//${PROXY_USER}:${encodeURIComponent(token)}@${url.host}`;
}

/** Reads a `GIT_CONFIG_COUNT`: absent is 0, anything else must be a non-negative integer. */
export function parseGitConfigCount(value: string | undefined): number | null {
  if (value === undefined || value === "") return 0;
  return /^\d+$/.test(value) ? Number(value) : null;
}

export interface BuiltEnv {
  env: Record<string, string>;
  /** Set when the Git entries had to be left out. */
  warning: string | null;
}

/** A proxy URL with this plugin's user in it, so a session token. */
function carriesToken(value: string | undefined): boolean {
  return value !== undefined && value.includes(`//${PROXY_USER}:`);
}

/**
 * `incoming` without what an earlier launch of this plugin put in, should Paseo hand back an
 * agent's earlier variables: the proxy variables with a session token, the CA path variable and
 * the Git entries for the proxy at the end of the list. Entries set by others stay as they are.
 */
function withoutOwn(incoming: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = { ...incoming };
  delete env.AGENT_VAULT_CA_FILE;
  for (const name of ["AGENT_VAULT_PROXY", "INFISICAL_AGENT_VAULT_URL", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
    if (carriesToken(env[name])) delete env[name];
  }
  const count = "GIT_CONFIG_COUNT" in env ? parseGitConfigCount(env.GIT_CONFIG_COUNT) : 0;
  if (!count) return env;
  // Ours come last, as `buildEnv` appends them: per address `http.<address>.proxy` with a token,
  // then its sslCAInfo and proxyAuthMethod entries. Only such a tail is taken off; entries before
  // it, also ones from the daemon's environment that `env` does not hold, keep their numbers.
  const key = (i: number) => env[`GIT_CONFIG_KEY_${i}`];
  let start = count;
  for (let end = count; end > 0; ) {
    let i = end - 1;
    while (i >= 0 && /^http\..+\.(sslCAInfo|proxyAuthMethod)$/.test(key(i) ?? "")) i--;
    const m = i >= 0 ? /^http\.(.+)\.proxy$/.exec(key(i) ?? "") : null;
    if (!m || !carriesToken(env[`GIT_CONFIG_VALUE_${i}`])) break;
    const address = m[1];
    let same = true;
    for (let j = i + 1; j < end; j++) {
      if (key(j) !== `http.${address}.sslCAInfo` && key(j) !== `http.${address}.proxyAuthMethod`) same = false;
    }
    if (!same) break;
    start = i;
    end = i;
  }
  for (let i = start; i < count; i++) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  if (start < count) env.GIT_CONFIG_COUNT = String(start);
  return env;
}

/**
 * Returns `incoming` plus this plugin's variables. Git entries continue the numbering of the
 * incoming `GIT_CONFIG_COUNT`, else the daemon's, so entries set by others stay intact. What an
 * earlier launch of this plugin put into `incoming` is replaced, not added to, so building again
 * from the result gives the same variables.
 */
export function buildEnv(
  options: EnvOptions,
  given: Readonly<Record<string, string>>,
  daemonEnv: Readonly<Record<string, string | undefined>>,
): BuiltEnv {
  const proxy = proxyWithToken(options.proxyUrl, options.token);
  const incoming = withoutOwn(given);
  const env: Record<string, string> = { ...incoming };
  env.AGENT_VAULT_PROXY = proxy;
  env.INFISICAL_AGENT_VAULT_URL = proxy;
  if (options.caFile) env.AGENT_VAULT_CA_FILE = options.caFile;

  let warning: string | null = null;
  // Only addresses the session can serve; the proxy would refuse the others (host_not_allowed).
  const gitUrls = options.gitUrls.filter((address) => {
    const key = urlHostKey(address);
    return key !== null && keyCovered(key, options.hostKeys);
  });
  if (gitUrls.length > 0) {
    const source = "GIT_CONFIG_COUNT" in incoming ? incoming.GIT_CONFIG_COUNT : daemonEnv.GIT_CONFIG_COUNT;
    const base = parseGitConfigCount(source);
    if (base === null) {
      warning = "GIT_CONFIG_COUNT in the environment is not a number; Git addresses were left out";
    } else {
      const entries: Array<[string, string]> = [];
      for (const address of gitUrls) {
        entries.push([`http.${address}.proxy`, proxy]);
        if (options.caFile) entries.push([`http.${address}.sslCAInfo`, options.caFile]);
        entries.push([`http.${address}.proxyAuthMethod`, "basic"]);
      }
      entries.forEach(([key, value], i) => {
        env[`GIT_CONFIG_KEY_${base + i}`] = key;
        env[`GIT_CONFIG_VALUE_${base + i}`] = value;
      });
      env.GIT_CONFIG_COUNT = String(base + entries.length);
    }
  }

  if (options.generalProxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    // curl, wget and Python prefer the lowercase names, and curl ignores uppercase HTTP_PROXY.
    env.https_proxy = proxy;
    env.http_proxy = proxy;
    if (options.caFile) {
      env.NODE_EXTRA_CA_CERTS = options.caFile;
      env.SSL_CERT_FILE = options.caFile;
      env.GIT_SSL_CAINFO = options.caFile;
    }
  }
  return { env, warning };
}
