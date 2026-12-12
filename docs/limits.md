# Limits

- Only `http` and `mcp` services are listed.
- Two services with an identical host pattern entry (`host:port`, port 443 when omitted) cannot share a
  session. The settings and the panel do not let you switch on the second single service and say why, also when
  another window assigned the first one meanwhile. A service that a whole bundle brings in is left out when it
  shares a host with a service already assigned, also when it joins the bundle later; the bundle and the panel
  name it.
- A session holds at most 50 services, and an assignment at most 50 entries; a whole bundle counts as one.
- Whole bundles are matched by name: after renaming a bundle in Infisical, switch it on again under its new name.
- Assignments with whole bundles need this version or later. Switch bundles off before going back to an older
  version, or its settings check rejects the document.
- Assigned services and bundles that are no longer granted are left out of new sessions and listed in the panel.
- A plugin reload or daemon restart ends all sessions. Paseo then reopens running agents before their next
  prompt with a new session; a running step is not interrupted.
- The plugin sets `http.<address>.sslCAInfo` for Git, not `http.proxySSLCAInfo`. An `https://` proxy therefore
  needs a certificate the agent's system already trusts.
- The host ID is the machine name plus a hash of the Paseo home's path. Two daemons on machines with the same
  name and the same Paseo home path get the same ID, so each one's start revokes the other's sessions as
  leftovers. Give such machines different names.
- Paseo reports an untrusted workspace after creating it (`workspace.create.after`) and does not wait for
  plugins. A launch that comes right with the creation can start before the mark is recorded and get a session.
- The fetched proxy CA is kept in one file. After the proxy URL changes, agents started before keep that path,
  which then holds the new proxy's CA; restart them. The connection test stores the CA it fetched from the
  saved proxy URL, also before the plugin has applied that URL.
- Claude accounts: a limit is seen only after an agent's turn has failed, subagents' limits are not seen on their
  own, the first answer after a move takes longer, and each check starts an idle account's 5-hour window. See
  [Claude accounts](claude-accounts.md#what-is-not-reliable).
