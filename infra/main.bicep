// AI Gateway, online deployment: Azure Container Apps + PostgreSQL flexible server, managed identities
// only (no keys for Foundry or the database). Deploying this creates billable resources; nothing in
// this repository deploys it automatically. See docs/online-deployment.md.
targetScope = 'resourceGroup'

@description('Short name used in resource names (lowercase letters and digits).')
@minLength(3)
@maxLength(12)
param namePrefix string

param location string = resourceGroup().location

@description('Phase 1 (false): infrastructure only, including the registry. Push the image, then deploy again with true to create the Gateway app.')
param deployApp bool = false

@description('Online Gateway image, e.g. <registry>.azurecr.io/ai-gateway:online-<version>. Required when deployApp is true.')
param containerImage string = ''

@description('Entra tenant for the Portal sign-in and the PostgreSQL Entra authentication.')
param tenantId string = tenant().tenantId

@description('Client ID of the Entra app registration used for the Portal sign-in (see docs).')
param portalClientId string

@secure()
@description('Client secret of that app registration, used only by the Container Apps built-in authentication.')
param portalClientSecret string

@description('Foundry accounts the Gateway may call: [{ name, resourceGroup }]. The inference identity gets the role below on each.')
param foundryAccounts array

@description('Legacy, imported once as Portal connections: Foundry in other tenants via workload identity federation, [{ name, tenantId, clientId }]. New connections are added in the Portal.')
param federatedUpstreams array = []

@description('Role granted on each Foundry account. Default: Cognitive Services User. Verify against your Foundry setup (see docs).')
param foundryRoleDefinitionId string = 'a97b65f3-24c7-4388-baec-2e87135dc908'

@description('Optional: { portal?, timeoutMs?, maxDurationMs? } and, for a one-time import into the Portal-managed settings, { issuers?, models? }. After the first start, connections, models and apps are edited in the Portal (stored in the database).')
param gatewaySettings object = {}

@description('Object IDs of the only accounts allowed to administer the Gateway in the Portal (besides the Gateway.Admin role). Empty: any holder of the role.')
param portalAdminObjectIds array = []

@description('Existing (shared) PostgreSQL flexible server to use instead of creating one. Empty: create a dedicated server.')
param postgresServerName string = ''
@description('Resource group of that existing server.')
param postgresResourceGroup string = resourceGroup().name
@description('Only with an existing server: make the runtime identity its Entra administrator. Off by default, because on a shared server that role reaches the other apps\' databases; use the dedicated role script in the docs instead.')
param postgresRegisterEntraAdmin bool = false

@description('Existing (shared) container registry to pull from instead of creating one. Empty: create a dedicated registry.')
param registryName string = ''
@description('Resource group of that existing registry.')
param registryResourceGroup string = resourceGroup().name

@minValue(1)
param minReplicas int = 1
@minValue(1)
param maxReplicas int = 3

var suffix = uniqueString(resourceGroup().id, namePrefix)
// Fails the deployment early instead of creating an app without an image.
var image = deployApp ? (empty(containerImage) ? fail('containerImage is required when deployApp is true') : containerImage) : ''
var appName = '${namePrefix}-gateway'
var databaseName = 'aigw'
var sharedRegistry = !empty(registryName)
var acrName = sharedRegistry ? registryName : '${namePrefix}acr${suffix}'
var acrResourceGroup = sharedRegistry ? registryResourceGroup : resourceGroup().name
var acrLoginServer = '${toLower(acrName)}.azurecr.io'
var sharedPostgres = !empty(postgresServerName)
var pgName = sharedPostgres ? postgresServerName : '${namePrefix}-pg-${suffix}'
var pgResourceGroup = sharedPostgres ? postgresResourceGroup : resourceGroup().name
var pgHost = '${pgName}.postgres.database.azure.com'

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-logs-${suffix}'
  location: location
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}

// Model calls (Foundry data plane). Nothing else.
resource inferenceIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${namePrefix}-id-inference'
  location: location
}

// Runtime identity: pulls the image and logs in to PostgreSQL as its Entra principal.
resource runtimeIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${namePrefix}-id-runtime'
  location: location
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = if (!sharedRegistry) {
  name: acrName
  location: location
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

// AcrPull only, on the dedicated or the shared registry.
module acrPull 'modules/acr-pull.bicep' = {
  name: 'acr-pull-runtime'
  scope: resourceGroup(acrResourceGroup)
  params: { registryName: acrName, principalId: runtimeIdentity.properties.principalId }
  dependsOn: [registry]
}

module foundryRoles 'modules/foundry-role.bicep' = [for account in foundryAccounts: {
  name: 'foundry-role-${account.name}'
  scope: resourceGroup(account.resourceGroup)
  params: {
    accountName: account.name
    principalId: inferenceIdentity.properties.principalId
    roleDefinitionId: foundryRoleDefinitionId
  }
}]

// Holds the mobile token service's signing key, used by the inference identity.
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${namePrefix}-kv-${take(suffix, 8)}'
  location: location
  properties: {
    tenantId: tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 30
    enablePurgeProtection: true
  }
}

// Non-exportable EC P-256 signing key. ARM creates the first version only if the key does not
// exist and never adds versions on later deployments; rotate with `az keyvault key rotate`.
resource mobileSigningKey 'Microsoft.KeyVault/vaults/keys@2023-07-01' = {
  parent: vault
  name: 'mobile-jwt-signing'
  properties: {
    kty: 'EC'
    curveName: 'P-256'
    keyOps: ['sign', 'verify']
    attributes: { enabled: true, exportable: false }
  }
}

// Key Vault Crypto User: sign with and read public keys; private keys cannot be exported.
resource vaultCrypto 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, inferenceIdentity.id, 'kv-crypto-user')
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '12338af0-0e69-4776-bea7-57ae8d297424')
    principalId: inferenceIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// A dedicated server only when no shared one is named; a shared server's settings are never changed.
resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2022-12-01' = if (!sharedPostgres) {
  name: pgName
  location: location
  sku: { name: 'Standard_B1ms', tier: 'Burstable' }
  properties: {
    version: '16'
    storage: { storageSizeGB: 32 }
    backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    // Entra only: no password login exists.
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled', tenantId: tenantId }
  }
}

// Container Apps (consumption) has no fixed outbound address; this rule admits Azure services only.
// For a private setup, use VNet integration and a private endpoint instead (see docs).
resource allowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2022-12-01' = if (!sharedPostgres) {
  parent: postgres
  name: 'AllowAzureServices'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
}

// The Gateway's own database, on the dedicated or the shared server.
module database 'modules/postgres-database.bicep' = {
  name: 'postgres-database'
  scope: resourceGroup(pgResourceGroup)
  params: { serverName: pgName, databaseName: databaseName }
  dependsOn: [postgres]
}

// Dedicated server: the runtime identity is its Entra administrator so it can run migrations.
// Shared server: only when asked (postgresRegisterEntraAdmin); otherwise an existing administrator
// creates a role limited to the Gateway database (docs/online-deployment.md).
module postgresAdmin 'modules/postgres-admin.bicep' = if (!sharedPostgres || postgresRegisterEntraAdmin) {
  name: 'postgres-entra-admin'
  scope: resourceGroup(pgResourceGroup)
  params: {
    serverName: pgName
    principalId: runtimeIdentity.properties.principalId
    principalName: runtimeIdentity.name
    tenantId: tenantId
  }
  dependsOn: [database, allowAzure]
}

resource containerEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${namePrefix}-env-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: { customerId: logs.properties.customerId, sharedKey: logs.listKeys().primarySharedKey }
    }
  }
}

var publicOrigin = 'https://${appName}.${containerEnv.properties.defaultDomain}'
var portalSettings = gatewaySettings.?portal ?? {}
var gatewayConfig = union(gatewaySettings, {
  publicOrigin: publicOrigin
  portal: {
    enabled: portalSettings.?enabled ?? true
    adminRole: portalSettings.?adminRole ?? 'Gateway.Admin'
    adminObjectIds: portalAdminObjectIds
  }
  port: 8080
  identity: {
    inferenceClientId: inferenceIdentity.properties.clientId
    ledgerClientId: runtimeIdentity.properties.clientId
    federated: toObject(federatedUpstreams, f => f.name, f => { tenantId: f.tenantId, clientId: f.clientId })
  }
  databaseUrl: 'postgresql://${runtimeIdentity.name}@${pgHost}:5432/${databaseName}?sslmode=verify-full'
})

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: appName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${inferenceIdentity.id}': {}, '${runtimeIdentity.id}': {} }
  }
  properties: {
    managedEnvironmentId: containerEnv.id
    configuration: {
      ingress: { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
      registries: [{ server: acrLoginServer, identity: runtimeIdentity.id }]
      secrets: [
        // Not secret (identities are referenced by client ID, the database URL has no password), kept
        // as a secret so the JSON is not shown in revision listings.
        { name: 'gateway-config', value: string(gatewayConfig) }
        { name: 'microsoft-provider-authentication-secret', value: portalClientSecret }
      ]
    }
    template: {
      containers: [{
        name: 'gateway'
        image: image
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: [{ name: 'GATEWAY_CONFIG_JSON', secretRef: 'gateway-config' }]
        probes: [
          { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 30 }
          { type: 'Readiness', httpGet: { path: '/readyz', port: 8080 }, periodSeconds: 15 }
        ]
      }]
      scale: { minReplicas: minReplicas, maxReplicas: maxReplicas }
    }
  }
  dependsOn: [acrPull, postgresAdmin]
}

// Portal sign-in (Entra) through the platform's built-in authentication.
resource auth 'Microsoft.App/containerApps/authConfigs@2024-03-01' = if (deployApp) {
  parent: app
  name: 'current'
  properties: {
    platform: { enabled: true }
    // Anonymous requests pass through; the platform still strips client-supplied principal headers.
    // The Gateway authenticates every route itself: administrators by the platform principal,
    // API callers by bearer tokens, the mobile token service by App Attest. The Portal sends the
    // browser to /.auth/login/aad when the Gateway answers 401.
    globalValidation: { unauthenticatedClientAction: 'AllowAnonymous' }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: portalClientId
          clientSecretSettingName: 'microsoft-provider-authentication-secret'
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenantId}/v2.0'
        }
        validation: { allowedAudiences: [portalClientId, 'api://${portalClientId}'] }
      }
    }
  }
}

output gatewayUrl string = publicOrigin
output registryLoginServer string = acrLoginServer
output inferenceIdentityClientId string = inferenceIdentity.properties.clientId
// For the federated credential on a cross-tenant app registration: issuer tenant and subject.
output inferenceIdentityPrincipalId string = inferenceIdentity.properties.principalId
output identityTenantId string = tenant().tenantId
output runtimeIdentityClientId string = runtimeIdentity.properties.clientId
output postgresHost string = pgHost
output postgresRole string = runtimeIdentity.name
output keyVaultName string = vault.name
// For the mobile apps' keyVaultKeyId setting (versionless).
output mobileSigningKeyUri string = mobileSigningKey.properties.keyUri
