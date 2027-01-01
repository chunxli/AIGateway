# Online deployment (Azure Container Apps)

The online Gateway is one shared endpoint for your apps. It runs the same request pipeline as the
local Gateway (native Messages and Responses, streaming, usage and cost observation) with:

- **Upstream:** a user-assigned managed identity (UAMI) calls Foundry. No keys, no CLI or browser login.
- **Callers:** bearer tokens from configured *trusted issuers*:
  - `app`: a mobile or web app whose backend signs short-lived user tokens
    (see [mobile token contract](mobile-token-contract.md));
  - `entra`: Entra ID tokens for server workloads, including their managed identities, with required
    app roles.
- **Limits:** per app allowed models, requests per minute (per app and per user) and daily token/USD
  budgets (per app and per user).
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
| Key Vault (RBAC) | Reserved for future non-Foundry provider keys; empty |

The Gateway configuration is assembled by the template from `gatewaySettings` (issuers, models,
portal) plus derived values: the public origin, both identities' client IDs and a database URL that
carries no password. It reaches the app as the `GATEWAY_CONFIG_JSON` secret.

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

Creating the service principal may need an administrator of that tenant if users cannot consent to
external applications there.

**Parameters**: add the upstream and point its models at it.

```json
"federatedUpstreams": { "value": [ { "name": "corp", "tenantId": "<foundry tenant ID>", "clientId": "<upstream appId>" } ] }
```

and in `gatewaySettings.models`, `"connection": "corp"` on each model served by that tenant. Models
without `connection` keep using the managed identity directly (Foundry in the Gateway's own tenant,
listed in `foundryAccounts`). A model naming an unknown connection stops the Gateway at startup.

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
- [ ] `<gatewayUrl>/portal/` redirects to the Entra sign-in and then opens for a `Gateway.Admin`
      user; a user without the role gets 403.
- [ ] Logs in Log Analytics (`ContainerAppConsoleLogs_CL`) contain no prompts, tokens or headers.

## Operations

- **Configuration changes** (issuers, models, limits) are deployments, not Portal edits: several
  replicas cannot share local files. Deploy with updated `gatewaySettings`; a new revision starts.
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
