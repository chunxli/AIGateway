# Phase boundaries

1. **Current local MVP:** native Messages/Responses, catalog, local protection,
   mock upstream, request observation, migrations, client configuration generation,
   and a loopback-only read-only dashboard with an explicitly confirmed test page.
   Delivery is provisional until real VS Code and CLI Agent workflows are verified.
2. **Online identity:** *implemented, not yet verified on Azure* (see
   [online deployment](online-deployment.md)): trusted-issuer tokens for app backends
   and Entra workloads, managed identities for Foundry and PostgreSQL, per-app limits,
   read-only Portal behind Container Apps built-in authentication, Bicep templates.
   Original scope: single-tenant Entra OIDC browser login, API access-token
   signature/issuer/audience/tenant/expiry/scope/role validation, 401/403, user/model
   grants, local connector with system secure storage and reauthentication.
   Separate managed identities for inference, resource reads, billing. Bicep templates
   only; no cloud registration/deployment without explicit approval. Evaluate ACA
   HTTPS/SSE/ingress timeouts before selection; no public phase-1 dev credentials.
3. **Admin:** React UI, explicit-subscription read-only inventory, usage prices,
   passive performance aggregates and scoped access. Manual benchmark needs count,
   concurrency, budget, and stop conditions, disabled by default.
4. **Billing/extensions:** Cost Management ingestion and resource-level reconciliation,
   adjustments/Marketplace/capacity, unmatched costs and estimated allocation marked;
   budget/rate/concurrency controls, Chat Completions and validated routing/failover.

Management/billing/background failures must remain outside stateless inference.
No exact request allocation of Azure resource bills is claimed. All stages must
report actual executed checks and missing evidence; mock tests never imply cloud
identity, billing, or real-client acceptance passed.
