# Security

## Supported use

AI Gateway is currently meant for **local, single-user use** on your own machine:

- The Gateway and Portal listen on `127.0.0.1` only and require a random local key
  (stored with Windows DPAPI, or a private file on POSIX).
- Online deployment with Entra ID authorization for both the Portal and the inference
  API (Phase 2) is **not finished**. Do not bind it to a public or shared network
  interface, publish its container port, or put it behind a reverse proxy.
- Upstream calls use your own Azure sign-in (browser or Azure CLI). Tokens are held by
  the Azure Identity libraries; persisted browser logins are opt-in and encrypted with
  Windows DPAPI.

## Data stored locally

Everything is under the git-ignored `.local/` folder and `config/gateway.local.json`:
the request ledger, optional request/response captures (on by default, 7 days / 2 GB
retention; they can contain your prompts and code), inventory snapshots and settings.
Turn capture off in the Portal (数据管理) if you do not want bodies stored.

## Reporting a vulnerability

Please report security issues privately through GitHub
[private vulnerability reporting](https://github.com/chunxli/AIGateway/security/advisories/new)
rather than a public issue. Do not include real tokens, keys or conversation content.
