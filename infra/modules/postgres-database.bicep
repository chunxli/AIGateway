// Adds the Gateway's own database to an existing (possibly shared) PostgreSQL flexible server.
// The server itself, its authentication settings and firewall are left unchanged.
targetScope = 'resourceGroup'

param serverName string
param databaseName string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2022-12-01' existing = {
  name: serverName
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2022-12-01' = {
  parent: server
  name: databaseName
  properties: { charset: 'UTF8', collation: 'en_US.utf8' }
}
