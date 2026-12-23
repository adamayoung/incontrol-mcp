# Deploying to Azure App Service

The server runs as a Linux container on Azure App Service, on the Linux App Service plan that
all the MCP servers share. That plan, its size and its resource group belong to the
[`adamayoung/mcp-platform`](https://github.com/adamayoung/mcp-platform) repo: change them there,
never here. Everything else lives in this app's own resource group. App Service does the public HTTPS (with a free managed certificate for a custom
domain), restarts the container if `/healthz` fails, and keeps it warm with Always On.

```
Claude / MCP client ──HTTPS──▶ App Service front end ──HTTP──▶ container :3000
                               https://incontrol.example.com/mcp
```

Nothing secret is stored in the repo, the workflows or app settings:

- **JLR tokens** stay with the caller, sealed inside our OAuth tokens that only the client holds.
  JLR passwords never reach the server: sign-in is JLR's device-code flow.
- **The server's own secrets** live in Key Vault: the OAuth token key, the sign-in passphrase, the
  two JLR signing keys and the allowed VIN. Each app setting is a Key Vault reference that
  App Service resolves with the app's own managed identity.
- **GitHub → Azure** uses OpenID Connect. The Deploy job runs in the `production` environment
  (limited to `main`), and the Azure app registration trusts only that environment's
  immutable-ID subject, `repo:<owner>@<owner id>/incontrol-mcp@<repo id>:environment:production`.
  Its only role is **Website Contributor on the web app**: it can swap the image and restart,
  nothing else.
- **App Service → ghcr.io** pulls a **public** image, so it needs no registry credentials.

## What gets created

| Resource                                                                                  | Created by                     |
| ----------------------------------------------------------------------------------------- | ------------------------------ |
| Resource group `rg-incontrol-mcp`                                                         | `infra/setup.sh`               |
| App registration + service principal + federated credential (GitHub)                      | `infra/setup.sh`               |
| Web app on the shared plan, HTTPS only, TLS 1.2+, FTP/SCM basic auth off                  | `infra/main.bicep`             |
| User-assigned identity; Key Vault + `oauth-token-key`, `signin-passphrase`, `allowed-vin` | `infra/main.bicep`, `setup.sh` |
| `jlr-client-key`, `jlr-client-cert`, `jlr-dpop-key` in Key Vault                          | `infra/jlr-keys.sh`            |
| Website Contributor for the GitHub principal, scoped to the web app                       | `infra/main.bicep`             |
| Log Analytics (console + platform logs, 30 days, 0.15 GB/day cap)                         | `infra/main.bicep`             |
| Application Insights availability test on `/healthz`, 3 regions, 15 min                   | `infra/main.bicep`             |
| Action group + "server down" email alert (2+ regions failing)                             | `infra/main.bicep`             |
| GitHub `production` environment, Actions secrets and variables                            | `infra/setup.sh`               |
| Custom domain binding + managed certificate                                               | `infra/custom-domain.sh`       |

The audit log is the app's JSON stdout, so it lands in the `AppServiceConsoleLogs` table.

## Deploys

`.github/workflows/deploy.yml` runs after **CI passes on `main`**, or by hand (**Actions → Deploy
→ Run workflow**). It builds the image, pushes `ghcr.io/<owner>/incontrol-mcp:<sha>` and
`:latest`, checks the image is public, signs in to Azure with OIDC, sets the web app's image, and
waits until `/healthz` reports the new revision.

Rolling back means re-running Deploy on an older commit. Every commit's image stays on ghcr.io.

Infrastructure changes (`infra/main.bicep`) are not deployed by CI. Re-run `infra/setup.sh`;
it keeps the image CI last deployed, and the settings marked "kept on re-runs" below unless you
set them (an empty value clears one). If it can't read the live values, it stops before deploying.
Don't run it while Deploy is running (both write the web app, and the later write can restore stale
settings); the script waits for a running Deploy to finish.

## One-time setup

Signed in to the Azure CLI as a subscription Owner and the GitHub CLI as a repo admin, from a
clone of the repo:

```bash
PLAN_ID=$(az appservice plan show -g <shared plan rg> -n <shared plan> --query id -o tsv) \
ALERT_EMAIL=you@example.com \
CUSTOM_DOMAIN=incontrol.example.com \
  ./infra/setup.sh
```

| Setting                 | Where                   | Notes                                      |
| ----------------------- | ----------------------- | ------------------------------------------ |
| `AZURE_CLIENT_ID`       | Actions secret          | the GitHub app registration                |
| `AZURE_TENANT_ID`       | Actions secret          |                                            |
| `AZURE_SUBSCRIPTION_ID` | Actions secret          |                                            |
| `AZURE_RESOURCE_GROUP`  | Actions variable        | `rg-incontrol-mcp`                         |
| `AZURE_APP_NAME`        | Actions variable        | `incontrol-mcp-<hash>`                     |
| `JLR_CLIENT_ID`         | web app setting (setup) | from JLR's portal; kept on re-runs         |
| `ALLOWED_VIN`           | Key Vault (setup)       | the car that may be read; kept on re-runs  |
| `OAUTH_REDIRECT_URIS`   | web app setting (setup) | extra OAuth redirect URIs; kept on re-runs |
| `CUSTOM_DOMAIN`         | `ALLOWED_HOSTS` (setup) | public domain; kept on re-runs             |

The first run also creates the JLR keys and prints the public certificate for the next step.
`JLR_CLIENT_ID` and `ALLOWED_VIN` don't exist yet: the server runs without them, but refuses every
sign-in.

### JLR Data Hub credential

1. At [data.jlr.com](https://data.jlr.com), create a client with a **device-based** credential.
   Choose the car and its data categories, and complete the location declaration.
2. When it asks for a public certificate, paste the whole block, including the `BEGIN CERTIFICATE`
   and `END CERTIFICATE` lines. `./infra/jlr-keys.sh` prints it again.
3. Give the server the client id the portal shows (`dsas-...`) and the VIN. `read -s` keeps the VIN
   off the screen and out of shell history:

   ```bash
   read -rs ALLOWED_VIN && export ALLOWED_VIN
   JLR_CLIENT_ID=dsas-... PLAN_ID=... ./infra/setup.sh
   unset ALLOWED_VIN
   ```

JLR allows one active credential per account, so check that no other app depends on yours.

The uptime alert is only created once the app exists (a re-run of `setup.sh`), so a fresh setup
doesn't email about a container that hasn't been pushed yet.

### First deploy and making the image public

Merge to `main` (or run Deploy by hand). New ghcr.io packages start private, so the first run
stops at **Check the image is public**. Once: open the package settings link in the error,
**Change visibility → Public**, and re-run the job.

### ChatGPT, Meta Muse and other clients

Claude's callback and loopback addresses are built in. Any other client's exact callback URL has to
be in `OAUTH_REDIRECT_URIS`, or its registration is refused with `redirect_uri not allowed: <uri>`.
Give the full list each time, because it replaces the old one:

```bash
OAUTH_REDIRECT_URIS='https://chatgpt.com/connector_platform_oauth_redirect,https://muse.ai/api/hatch/oauth/callback,https://agent.meta.ai/api/hatch/oauth/callback' \
  PLAN_ID=... ./infra/setup.sh
```

- **ChatGPT** uses that stable URL for servers that send RFC 9207 `iss`, as this one does. If its
  connector page shows a `https://chatgpt.com/connector/oauth/<id>` URL instead, add that too.
- **Muse** moved from `agent.meta.ai` to `muse.ai`. Meta publishes neither callback; both come from
  other servers' reports, so check the refused address in the error if it won't connect.

Add the server by its MCP URL, with OAuth. Clients register themselves and are public (PKCE, no
secret), so there is no client id or secret to enter.

### Custom domain

`setup.sh` prints the two DNS records. At the DNS provider add, **not proxied** (Cloudflare "DNS
only", grey cloud), so the managed certificate can be issued and renewed:

| Type  | Name              | Content                                |
| ----- | ----------------- | -------------------------------------- |
| CNAME | `incontrol`       | `<app>.azurewebsites.net`              |
| TXT   | `asuid.incontrol` | the app's `customDomainVerificationId` |

Then:

```bash
./infra/custom-domain.sh incontrol.example.com
CUSTOM_DOMAIN=incontrol.example.com PLAN_ID=... ./infra/setup.sh   # switches PUBLIC_URL and the uptime test
```

### Changing or moving the plan

Resize or reconfigure the plan in `mcp-platform` (a resize restarts every app on it). Deploy here
never touches the plan: it's set only when `setup.sh` runs with `PLAN_ID`. An app can only move
between plans in the same resource group and region, so moving to a plan elsewhere means deleting
and recreating the web app. Follow the `mcp-platform` README: save `JLR_CLIENT_ID`,
`OAUTH_REDIRECT_URIS` and the image tag first, delete with `az webapp delete --keep-empty-plan`,
then re-run `setup.sh` with those settings, the new `PLAN_ID` and `ALLOWED_VIN`, and rebind the custom
domain.

## Secrets

- Token key: `ROTATE=1 PLAN_ID=... ./infra/setup.sh` writes a new key, refreshes the app's
  Key Vault references and restarts it. Every OAuth client has to sign in again. The refresh matters:
  App Service [caches references for up to 24 hours](https://learn.microsoft.com/en-us/azure/app-service/app-service-key-vault-references#understand-rotation),
  so after changing a secret by hand, a restart alone may leave the old one in use.
- Sign-in passphrase: the first run writes a random one. Read it with
  `az keyvault secret show --vault-name <vault> --name signin-passphrase --query value -o tsv`,
  or set your own with `SIGNIN_PASSPHRASE=... PLAN_ID=... ./infra/setup.sh`.
- JLR keys: the certificate lasts a year, and `./infra/jlr-keys.sh` warns when it has under 30 days
  left. JLR can't change the certificate on an existing credential, so to replace it:
  1. `ROTATE=1 ./infra/jlr-keys.sh` writes new keys and prints the new certificate.
  2. In the portal, delete the credential and create a new one with that certificate.
  3. `REFRESH=1 JLR_CLIENT_ID=<new id> PLAN_ID=... ./infra/setup.sh`. Everyone signs in again.

The app runs as a single instance (`numberOfWorkers: 1`): it keeps rate limits, its cache and a
short-lived record of recent token refreshes in memory.

## Logs

```kusto
AppServiceConsoleLogs
| where TimeGenerated > ago(1d)
| project TimeGenerated, ResultDescription
```
