# Security

## Supported use

There are two ways to run AI Gateway, with different security models.

**Local Gateway** (`src/main.ts`, default): single user on your own machine.

- The Gateway and Portal listen on `127.0.0.1` only and require a random local key
  (stored with Windows DPAPI, or a private file on POSIX).
- Do not bind the local Gateway to a public or shared interface, publish its container
  port, or put it behind a reverse proxy; use the online Gateway for that.
- Upstream calls use your own Azure sign-in (browser or Azure CLI). Tokens are held by
  the Azure Identity libraries; persisted browser logins are opt-in and encrypted with
  Windows DPAPI.

**Online Gateway** (`src/online.ts`, Azure Container Apps, see
[online deployment](docs/online-deployment.md)):

- Callers present bearer tokens from configured trusted issuers, verified against the
  issuer's JWKS (ES256/RS256 only, issuer, audience, lifetime cap, subject), or Entra
  tokens with required app roles. Apps never embed a Gateway key; their backends issue
  short-lived tokens ([token contract](docs/mobile-token-contract.md)).
- Apps without a backend get tokens from the Gateway's mobile token service only after
  Apple App Attest (certificate chain to the pinned Apple root, single-use challenges,
  strictly increasing assertion counters). Tokens are signed by a non-exportable Key Vault
  key; installations can be blocked by key ID or sub.
- Upstream and database access use user-assigned managed identities; there are no keys
  or passwords in the configuration.
- Per-app model allow-lists, rate limits and daily budgets bound the damage of a leaked
  token.
- Only an allow-list of routes exists online. Local features that write local files,
  start interactive sign-ins or store request bodies are not reachable, and request
  capture is off.
- The Portal opens only for Container Apps built-in authentication principals with the
  `Gateway.Admin` app role (and, when configured, a listed object ID), on the exact public
  origin. Enable the Portal only together with that authentication (the template does; it
  lets anonymous requests through, and the platform removes client-supplied principal
  headers, so the Gateway authenticates every route itself).
- Request and response bodies are never logged or stored online; ledger metadata is
  deleted after 90 days by default.
  Administrators manage Foundry connections (IDs only, no secrets), models and apps;
  changes are validated, same-origin only and recorded in an audit log.
- Not yet verified on Azure: see the checklist in the deployment guide.

## Data stored locally

Everything is under the git-ignored `.local/` folder and `config/gateway.local.json`:
the request ledger, optional request/response captures (on by default, 7 days / 2 GB
retention; they can contain your prompts and code), inventory snapshots and settings.
Turn capture off in the Portal (数据管理) if you do not want bodies stored.

## Reporting a vulnerability

Please report security issues privately through GitHub
[private vulnerability reporting](https://github.com/chunxli/AIGateway/security/advisories/new)
rather than a public issue. Do not include real tokens, keys or conversation content.
