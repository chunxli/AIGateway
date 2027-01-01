// Makes a managed identity the Entra administrator of a PostgreSQL flexible server. A module, because
// the administrator's resource name is the principal ID, which exists only after the identity does.
targetScope = 'resourceGroup'

param serverName string
param principalId string
param principalName string
param tenantId string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2022-12-01' existing = {
  name: serverName
}

resource admin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2022-12-01' = {
  parent: server
  name: principalId
  properties: {
    principalName: principalName
    principalType: 'ServicePrincipal'
    tenantId: tenantId
  }
}
