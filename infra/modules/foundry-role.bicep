// Grants the Gateway's inference identity data-plane access to one Foundry (AI Services) account.
// Deployed at the account's resource group, which may differ from the Gateway's.
targetScope = 'resourceGroup'

@description('Name of the Foundry (Microsoft.CognitiveServices/accounts) resource.')
param accountName string

@description('Principal ID of the inference user-assigned managed identity.')
param principalId string

@description('Role to grant on the account.')
param roleDefinitionId string

resource account 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {
  name: accountName
}

resource assignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(account.id, principalId, roleDefinitionId)
  scope: account
  properties: {
    principalId: principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleDefinitionId)
  }
}
