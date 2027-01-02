# Online deployment (Azure Container Apps)

The online Gateway is one shared endpoint for your apps. It runs the same request pipeline as the
local Gateway (native Messages and Responses, streaming, usage and cost observation) with:

- **Upstream:** a user-assigned managed identity (UAMI) calls Foundry. No keys, no CLI or browser login.
- **Callers:** bearer tokens from configured *trusted issuers*:
  - `app`: a mobile or web app whose backend signs short-lived user tokens
    (see [mobile token contract](mobile-token-contract.md));
  - `entra`: Entra ID tokens for server workloads, including their managed identities, with required
    app roles;
  - `mobile`: apps without a backend, whose installations prove themselves with Apple App Attest and
    get tokens from the Gateway's own mobile token service (see [below](#mobile-token-service-apple-app-attest)).
- **Limits:** per app allowed models, requests per minute (per app and per user) and daily
  request/token/USD budgets (per app and per user).
- **Privacy:** request and response bodies are never logged or stored online; ledger metadata is
  deleted after `retention.ledgerDays` (default 90).
- **Ledger:** Azure Database for PostgreSQL flexible server, Entra authentication only.
- **Portal:** read-only administration behind Container Apps built-in authentication (Entra), for
  users with the `Gateway.Admin` app role.

Nothing in this repository deploys to Azure. The steps below create billable resources.

## What the template creates

`infra/main.bicep`, in one resource group:

| Resource | Purpose |
| --- | --- |
| UAMI `<prefix>-id-inference` | Foundry data plane only; gets `foundryRoleDefinitionId` on each account in `foundryAccounts` |
| UAMI `<prefix>-id-runtime` | Pulls the image (AcrPull) and is the PostgreSQL Entra administrator (runs migrations) |
| Container registry (Basic, admin user disabled) | The Gateway image |
| Container Apps environment + Log Analytics | Runtime and logs (stdout, metadata only) |
| Container App `<prefix>-gateway` | External HTTPS ingress, port 8080, probes `/healthz` and `/readyz`, built-in authentication |
| PostgreSQL flexible server 16 (B1ms) | Ledger and daily usage counters; password login disabled |
| Key Vault (RBAC, purge protection) | The mobile token service's signing key; the inference UAMI has `Key Vault Crypto User` (sign, read public keys; no export) |

The Gateway configuration is assembled by the template from `gatewaySettings` (issuers, models,
portal) plus derived values: the public origin, both identities' client IDs and a database URL that
carries no password. It reaches the app as the `GATEWAY_CONFIG_JSON` secret.

## Settings: deployment vs. Portal

| Where | What | Changed by |
| --- | --- | --- |
| Deployment (`GATEWAY_CONFIG_JSON`, from the template) | Public origin, the two managed identities, the database URL, Portal role and `portalAdminObjectIds` | Redeploying |
| Gateway database (`gateway_settings`) | **Foundry connections, models, apps (trusted issuers) and their limits** | The administrator, in the Portal |

Portal changes are validated (model endpoints, providers, references between connections, models and
allowed models), saved with the version they were read at (a concurrent edit gets 409), recorded in
`admin_audit`, and reach every replica within about 15 seconds. On the first start, any `issuers`,
`models` or `federatedUpstreams` still in the deployment parameters are imported once; afterwards
the database is authoritative and those parameters are ignored.

**Only one administrator.** Set `portalAdminObjectIds` to the object ID of the administrator's
account in the Gateway's tenant. Sign-ins with the `Gateway.Admin` role but another object ID get
403. Also require assignment on the Portal's enterprise application, so unassigned accounts cannot
sign in at all:

```powershell
az ad sp update --id <portal appId> --set appRoleAssignmentRequired=true
```

**In the Portal:**
- **Foundry 连接**:
  - Add a connection: same tenant (the inference managed identity) or another tenant (federated, with the app registration's client ID), plus the subscription to inventory.
  - **Sync**, then **加入 Gateway** on a deployment: the model is served immediately.
  - Set input/output limits and capabilities in the model list; delete models there too.
  - A connection still used by a model cannot be deleted.
- **接入方**: add or edit app-token issuers (mobile backends), Entra callers and App Attest apps, with allowed models and limits.
- **移动 App**: App Attest apps (App ID, environments, signing key) and their installations; block or unblock an installation by key ID or sub.
- **审计日志**: who changed what.

## 1. Entra app registration (once)

One app registration serves the Portal sign-in and, optionally, the audience for `entra` callers.

```powershell
$app = az ad app create --display-name "AI Gateway" --sign-in-audience AzureADMyOrg | ConvertFrom-Json
az ad sp create --id $app.appId | Out-Null
az ad app update --id $app.appId --identifier-uris "api://$($app.appId)"
```

In the portal (App registrations > AI Gateway):

1. **App roles:** create `Gateway.Admin` (allowed member types: Users/Groups) and, for server
   callers, `Gateway.Invoke` (Applications).
2. **Authentication:** add a Web platform with redirect URI
   `https://<prefix>-gateway.<environment-domain>/.auth/login/aad/callback` (known after phase 1;
   the domain is in the template output `gatewayUrl`).
3. **Certificates & secrets:** create a client secret for the built-in authentication; pass it as
   `portalClientSecret`. It is only used for the Portal sign-in.
4. **Manifest:** set `"requestedAccessTokenVersion": 2` so `entra` caller tokens use the v2 issuer.
5. **Enterprise applications > AI Gateway > Users and groups:** assign `Gateway.Admin` to administrators.
6. For each server workload identity that should call the API, assign `Gateway.Invoke`
   (`az rest` against Microsoft Graph `appRoleAssignedTo`).

## Using existing shared resources

Instead of a dedicated PostgreSQL server and registry, the template can use ones you already have
(for example shared by several apps in one subscription):

| Parameter | Effect |
| --- | --- |
| `postgresServerName`, `postgresResourceGroup` | Adds only the `aigw` database to that server. Its authentication, firewall and other databases are not changed. |
| `postgresRegisterEntraAdmin` | Off by default. On a shared server an Entra administrator can reach every app's database, so prefer the dedicated role below. |
| `registryName`, `registryResourceGroup` | Pushes go to that registry (repository `ai-gateway`); the runtime identity gets AcrPull on it, nothing more. |

Requirements on a shared server: Entra authentication enabled, and a firewall rule that admits Azure
services (or VNet access from the Container Apps environment).

**Dedicated database role (shared server).** After phase 1 and before phase 2, an existing Entra
administrator of the server creates a role for the runtime identity and gives it the Gateway
database only. From Azure Cloud Shell (already admitted by the Azure-services firewall rule):

```bash
export PGHOST=<server>.postgres.database.azure.com PGUSER=<your admin sign-in name> PGSSLMODE=require
export PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
psql -d postgres -c "select * from pgaadauth_create_principal('<prefix>-id-runtime', false, false);"
psql -d postgres -c 'ALTER DATABASE aigw OWNER TO "<prefix>-id-runtime";'
psql -d postgres -c 'REVOKE CONNECT ON DATABASE aigw FROM PUBLIC;'
# Databases created by Azure have their public schema owned by azure_pg_admin:
psql -d aigw -c 'ALTER SCHEMA public OWNER TO "<prefix>-id-runtime";'
```

The role name must equal the managed identity's name (template output `postgresRole`). As owner of
`aigw` the identity can run the Gateway's migrations there and has no rights on other databases.

## Foundry in another tenant (workload identity federation)

A managed identity gets tokens only from its own tenant. For Foundry accounts in another tenant, the
Gateway uses **workload identity federation**, still without any secret:

```
inference UAMI ──token for api://AzureADTokenExchange──▶ client assertion of a multi-tenant app
        (Gateway tenant)                                          │
                                   resource tenant issues the Foundry token to that app's service
                                   principal, which holds the Foundry role there
```

Do this after phase 1 (the outputs `inferenceIdentityPrincipalId` and `identityTenantId` are needed)
and before phase 2.

**In the Gateway's tenant** (where the managed identity lives): a multi-tenant app registration that
trusts the inference identity.

```powershell
$upstream = az ad app create --display-name "AI Gateway Upstream" --sign-in-audience AzureADMultipleOrgs | ConvertFrom-Json
@{
  name      = 'aigw-inference'
  issuer    = 'https://login.microsoftonline.com/<identityTenantId>/v2.0'
  subject   = '<inferenceIdentityPrincipalId>'
  audiences = @('api://AzureADTokenExchange')
} | ConvertTo-Json | Set-Content -Encoding utf8 fic.json
az ad app federated-credential create --id $upstream.appId --parameters fic.json
$upstream.appId   # clientId for federatedUpstreams
```

The app needs no client secret, certificate or API permissions.

**In the Foundry tenant**: the app's service principal and its role on each Foundry account.

```powershell
az login --tenant <foundry tenant ID>
az ad sp create --id <upstream appId>
az role assignment create --assignee <upstream appId> --role "Cognitive Services User" --scope <Foundry account resource ID>
```

Creating the service principal for an external app needs an administrator of that tenant, unless
users may consent to applications there: then a one-time sign-in by an account of that tenant
creates it (the app has no secret, so the returned code is useless to anyone):

```
https://login.microsoftonline.com/<foundry tenant ID>/oauth2/v2.0/authorize?client_id=<upstream appId>&response_type=code&redirect_uri=https%3A%2F%2Flocalhost&scope=openid&prompt=consent
```

(add `https://localhost` as a web redirect URI on the upstream app first, and remove it afterwards).

For the Portal's resource inventory, also grant the service principal **Reader** on the subscription
(or on the resource groups) that holds the Foundry accounts.

**In the Portal** (Foundry 连接): add a federated connection with the Foundry tenant ID, its
subscription and the upstream app's client ID, sync it and add the deployments you want to serve.
Models without a connection keep using the managed identity directly (Foundry in the Gateway's own
tenant, whose accounts are listed in `foundryAccounts` for the role assignment).

Troubleshooting (in the Gateway logs the error code is `upstream_identity_unavailable`):

| Symptom | Likely cause |
| --- | --- |
| AADSTS70021 / 700213, no matching federated identity | `issuer` or `subject` in the federated credential do not match the inference identity |
| AADSTS700016, application not found in the directory | The service principal was not created in the Foundry tenant |
| Foundry answers 401 or 403 | The role is missing on the account, or a different role is required (try Azure AI User) |

## 2. Phase 1: infrastructure

Copy `infra/main.parameters.example.json` to `infra/main.parameters.private.json` (git-ignored), set `namePrefix`,
`portalClientId`, `foundryAccounts`, and `gatewaySettings` from `config/gateway.online.example.json`
adapted to your apps and models. Keep `deployApp` false.

```powershell
az group create -n rg-aigw -l <region>
az deployment group create -g rg-aigw -f infra/main.bicep -p "@infra/main.parameters.private.json" -p portalClientSecret=<secret>
```

## 3. Build and push the image

```powershell
az acr login -n <registryLoginServer without .azurecr.io>
docker build --target online -t <registryLoginServer>/ai-gateway:online-<version> .
docker push <registryLoginServer>/ai-gateway:online-<version>
```

(Or `az acr build --target online -t ai-gateway:online-<version> -r <registry> .`)

## 4. Phase 2: the Gateway app

Deploy again with `deployApp=true` and `containerImage=<registryLoginServer>/ai-gateway:online-<version>`.
The app starts, runs migrations as the runtime identity and becomes ready when `/readyz` answers.
To update, push a new tag and deploy again with the new `containerImage`.

## Verify after deployment

These could not be checked without Azure; confirm them once:

- [ ] `GET <gatewayUrl>/healthz` answers `{"status":"ok"}` and `/readyz` `{"status":"ready"}`.
- [ ] A Foundry call with an app token succeeds, for a same-tenant model and for each federated upstream. If the upstream answers 401/403, the inference
      identity's role is wrong for your Foundry setup: try **Azure AI User**
      (`53ca6127-db72-4b80-b1b0-d745d6d5456d`) in `foundryRoleDefinitionId`, or assign it on the
      Foundry project.
- [ ] **Long streams:** stream a response that runs longer than 5 minutes through the ingress. If
      Container Apps ends it early, the Gateway's idle timeout is not the cause (it resets on every
      chunk); lower `maxDurationMs` to match, or review the environment's ingress timeout settings.
- [ ] `<gatewayUrl>/portal/` sends the browser to the Entra sign-in and then opens for a `Gateway.Admin`
      user; a user without the role gets 403.
- [ ] A request to `/portal/api/online/settings` with a forged `x-ms-client-principal` header and no
      sign-in gets 401 (the platform removes the header).
- [ ] `POST /mobile/v1/app-attest/challenge` answers a challenge and `GET /mobile/v1/jwks.json` lists
      the Key Vault key.
- [ ] Logs in Log Analytics (`ContainerAppConsoleLogs_CL`) contain no prompts, tokens or headers.

## Operations

- **Configuration changes**: connections, models, apps and limits are edited in the Portal (stored in
  the database, shared by all replicas). Identities, origin, database and the administrator list are
  deployment parameters.
- **Scaling:** rate limits are per replica, so with N replicas the effective per-minute limit can be
  up to N times the configured value. Daily budgets are shared (PostgreSQL) and exact up to requests
  already in flight.
- **Narrower database rights:** the runtime identity is the server's Entra administrator so it can
  migrate. To narrow it, create a dedicated role with `pgaadauth_create_principal`, grant it the
  ledger tables, and point `databaseUrl` at that role.
- **Private networking:** the template allows Azure services through the PostgreSQL firewall
  because consumption environments have no fixed outbound address. For a private setup, use a
  VNet-integrated environment and a private endpoint for PostgreSQL.
- **Request bodies are never stored online** (capture is off and not reachable).
- **Media models** (images, speech, transcription, fal.ai video) are added like chat models, from
  Foundry 连接: the Gateway reads each deployment's capabilities to pick its API. The same
  Cognitive Services User role covers them. fal.ai video models also need the subscription preview
  feature `Fal.EnableDeploy` and a route in `src/fal-models.ts` (unknown fal.ai models cannot be
  added). Media calls are in the ledger with token usage when the API reports it (images,
  transcription); there are no prices for media yet, so daily cost budgets do not count them, while
  daily token budgets and per-minute limits do.

## Mobile token service (Apple App Attest)

For apps without a backend. Built-in authentication lets anonymous requests through
(`AllowAnonymous`); the Gateway authenticates every route itself and the platform still removes any
client-supplied `x-ms-client-principal` header.

1. Create the signing key once (non-exportable EC P-256, sign and verify only). Your account needs
   `Key Vault Crypto Officer` on the vault for this step:

   ```powershell
   az keyvault key create --vault-name <vault> --name mobile-jwt-signing --kty EC --curve P-256 --ops sign verify
   ```

   To rotate, run `az keyvault key rotate` (or create a new version): the Gateway publishes every
   enabled version and starts signing with a new one after 10 minutes. Disable old versions once
   their tokens have expired (15 minutes).
2. In the Portal, **接入方**: add an app of type App Attest for production (for example
   `medical-collection-ios`) and, if needed, one for development (`medical-collection-ios-dev`),
   with allowed models and limits (for example 6 requests per user per minute, 30 per user per day,
   and an app-wide daily USD budget).
3. **移动 App**: add the app with its `<Team ID>.<bundle ID>`, the key URL
   `https://<vault>.vault.azure.net/keys/mobile-jwt-signing` and which app each environment uses.
4. Give the app developers the endpoints and token claims in the
   [token contract](mobile-token-contract.md#apps-without-a-backend-tokens-from-the-gateway-apple-app-attest).

Rate limits per replica: 30 challenges per IP per minute, 10 registrations per IP and 5 per key,
60 token requests per IP and 10 per key. Challenges are stored only as hashes and purged after an
hour; installation records contain the public key, the counter, Apple's receipt and the random
`sub`. Tokens of a blocked installation stop working within a minute.

## Data retention

Online, request bodies are not captured and logs contain only codes, IDs and timings. The ledger
keeps request metadata (time, caller `appId:sub`, model, tokens, status, latency) for
`retention.ledgerDays` days (default 90, in the deployment configuration); daily usage counters for
35 days. The purge runs on every replica every 6 hours (the deletes are idempotent). Administrator
audit entries and App Attest installation records are kept.

## Adding another model provider

The Gateway speaks native Messages and Responses end to end; a provider adapter only decides where
an attempt goes and how it authenticates (`src/adapters/types.ts`):

1. Implement `ProviderAdapter` (`id`, `protocols`, `target()` returning URL and headers, optional
   `rejected()` for 401) in `src/adapters/<provider>.ts`.
2. Pass it to the online assembly: `createOnlineGateway(config, { …, adapters: [myAdapter] })` in `src/online.ts`.
3. Set `"provider": "<id>"` on its models. Unknown providers or unsupported protocols fail at startup.
4. Keep its API key in the Key Vault and read it with a managed identity (Key Vault Secrets User),
   never in the configuration.

A provider with a different wire format needs a translation layer first; that is outside the
adapter interface by design.
