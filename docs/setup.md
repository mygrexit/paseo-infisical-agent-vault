# Setup

## Before you start and install

You need Paseo 0.18.2 or later with plugins switched on (`"pluginsEnabled": true` in the daemon's
`config.json`), an Infisical Agent Vault project (Agent Vault is a preview feature) with a running proxy, and
access bundles that hold the services you want to hand out. Install the plugin on the daemon host:

```bash
paseo plugin install mygrexit/infisical-agent-vault
```

Or install *Agent Vault for Infisical* from the plugin store in Paseo.

## In Infisical and Paseo

The labels below follow Infisical's web app as of December 2026. Agent Vault is in preview, so some of them may
have moved since.

1. **Create a machine identity for this host.** In Infisical open the Agent Vault project (*Home → Agent
   Vault →* your project), then *Access Control → Machine Identities → Add Machine Identity*. On the tab
   *Create New*, enter a name such as `paseo-<host>`, keep the role **Member** and click *Create*. The identity
   gets Universal Auth right away, with a lockout after 3 failed logins.
   An identity that already exists works too (tab *Assign Existing*), as long as it uses Universal Auth and has
   the role Member in this project. An organization role alone is not enough.
2. **Create a client secret.** Open the identity, then *Authentication → Universal Auth*. Copy the
   *Client ID*. Under *Client Secrets* click *Add Client Secret*, enter a description (TTL and number of uses can
   stay empty) and click *Create*. Infisical shows the secret **only once**, so copy it now.
3. **Grant the access bundles.** Under *Access Bundles*, open the menu of each bundle whose services Paseo should
   hand out, choose *Manage Access*, find the identity under *No Access* and click *Grant Access*. Changes save
   automatically. The plugin offers exactly the `http` and `mcp` services in these bundles.
4. **Note the project ID and the proxy address.** The project ID is under *Settings → General → Project ID*
   (and in the address bar: `…/projects/agent-vault/<project id>/…`). Under *Infrastructure → Proxies*, check
   that your proxy is *Healthy*. Infisical does not show the proxy's address; it is the host the proxy runs on,
   port 17323 unless you changed it, such as `http://agent-vault.internal:17323`.
5. **Connect Paseo.** In Paseo open *Settings*, pick the host, then *Plugins → Agent Vault*:
   - Under *Infisical*, enter the Infisical URL (`https://app.infisical.com`, `https://eu.infisical.com`, or your
     own instance) and the project ID. Under *Proxy*, enter the proxy URL. Click *Save*.
   - Under *Machine identity*, paste the client ID and secret and click *Store*. Save the Infisical URL first:
     the plugin logs in with the stored credentials right away, at the URL then saved, which the form shows. To
     move the host to another Infisical, change the URL first, then store that instance's credentials. The
     plugin then tests the connection: it
     checks the settings, the credentials, the login, the project, the granted services and the proxy, fetches
     a one-minute test session and revokes it right away. The first failing step is marked with what to do.
   - Once *Status* at the top says *Connected*, click *Edit* next to a project under *Projects* and switch on its
     access bundles, or open a bundle with *Choose* to pick single services. The *Agent Vault* panel of a
     workspace has the same switches. The next agent or terminal you start in that project can use them.
   - Once connected, the setup sections fold away behind *Setup → Connection settings*; *Show* opens them again.

The proxy's CA certificate is fetched from the proxy, so there is nothing to enter for it. Read
[Security](security.md) before you rely on the per-project assignment.

## When the test fails

| Message | Cause | Fix |
|---|---|---|
| *Set the Agent Vault project ID.* (or another field) | A required setting is empty | Fill it in under *Infisical* or *Proxy* and save |
| *Cannot read the client secret file … (ENOENT)* or *(EACCES)* | The file does not exist, or the daemon user may not read it | Store the credentials under *Machine identity*, or fix the path or the file's owner and mode |
| *The client secret file … is empty* | The file holds no value | Store the credentials again |
| *Infisical is not reachable at … (ENOTFOUND)* | Wrong Infisical URL, or no network from the daemon host | Check the URL; cloud projects are on `app.infisical.com` (US) or `eu.infisical.com` (EU) |
| *Login to Infisical failed: Invalid credentials* | Wrong client ID or secret, a revoked or expired secret, or the identity lives on another Infisical instance | Create a new client secret (step 2) and store it |
| *… temporarily locked …* | Infisical locked the login after repeated failures (by default 3 within 30 seconds, for 5 minutes) | Wait for the lockout to end, then test once with corrected credentials |
| *… Not tried again with the same credentials for a minute …* | The same credentials were refused less than a minute ago; the plugin does not retry them, to stay clear of the lockout | Store corrected credentials, or wait a minute |
| *Infisical refused GET /api/v1/agent-vault/services: You are not a member of this project …* | Wrong project ID, or the identity is not a member of the Agent Vault project | Check the project ID (step 4) and add the identity with the role Member (step 1) |
| *The identity has no services* | No access bundle is granted to the identity, or the bundles hold no `http` or `mcp` service | Grant a bundle (step 3) |
| *The proxy is not reachable at … (ECONNREFUSED)* or *did not answer in time* | Wrong host or port, the proxy is down, or a firewall is in the way | Check the address and that the proxy is *Healthy* |
| *The proxy at … answered HTTP 404 for /_agent-vault/ca* | The address points at something other than the Agent Vault proxy, such as Infisical itself | Enter the proxy's address |
| *The daemon host does not trust the TLS certificate of the proxy …* | An `https://` proxy with a certificate from a private CA | Give the proxy a certificate the host trusts, or start the daemon with `NODE_EXTRA_CA_CERTS` |
| *The test session was fetched but could not be revoked* | Infisical did not accept the revocation in time | Nothing to do: the test session expires after one minute |
| *Files you manage* instead of the form | *Advanced* names credential files, so the form stays out of it | Clear both paths under *Advanced* to use the form |
| *… belongs to another user* | The plugin's folder was created by another user, such as an earlier daemon run as root | Give the folder to the daemon user, or delete it and store the credentials again |

Problems that only show up at a launch are listed in the workspace panel: services that are no longer granted,
two services that cover the same host, and *Agent Vault did not answer within 10 s* when Infisical is slow (the
launch then starts without services, unless the settings say to refuse it).
