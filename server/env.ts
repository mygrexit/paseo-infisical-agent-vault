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

/**
 * Returns `incoming` plus this plugin's variables. Git entries continue the numbering of the
 * incoming `GIT_CONFIG_COUNT`, else the daemon's, so entries set by others stay intact.
 */
export function buildEnv(
  options: EnvOptions,
  incoming: Readonly<Record<string, string>>,
  daemonEnv: Readonly<Record<string, string | undefined>>,
): BuiltEnv {
  const proxy = proxyWithToken(options.proxyUrl, options.token);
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
