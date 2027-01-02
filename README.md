# AI Gateway

A local AI gateway that lets **VS Code Copilot Chat** and **GitHub Copilot CLI** use your
own Azure AI Foundry deployments (Claude via Anthropic Messages, GPT via OpenAI
Responses) with native protocol pass-through, plus a local Portal for resource
inventory, request ledger, estimated and Azure-reported cost, and performance.

> **Two modes.** The local Gateway listens on `127.0.0.1` with a random local key; do
> not expose it to a network. The **online Gateway** (Azure Container Apps, managed
> identities, trusted-issuer tokens for your apps) is described in
> [online deployment](docs/online-deployment.md); its templates are provided but not yet
> verified on Azure. See [SECURITY.md](SECURITY.md).
>
> This is an independent personal project, not an official Microsoft product. Model calls
> are billed to **your own** Azure subscription.

## Quick start (Windows, PowerShell)

Run in PowerShell. Nothing needs to be filled in:

```powershell
irm https://raw.githubusercontent.com/chunxli/AIGateway/main/scripts/install.ps1 -OutFile "$env:TEMP\aigw-install.ps1"
powershell -ExecutionPolicy Bypass -File "$env:TEMP\aigw-install.ps1"
```

Every step is skipped when it is already done:

1. Node.js 24+ and Git are installed with winget if missing (Node is upgraded if older
   than 24); no new window is needed. No GitHub account is needed.
2. The repository is cloned to `%USERPROFILE%\AIGateway` (`-InstallDir` to change), or
   updated with `git pull` if it is already there. Run from inside a clone
   (`.\scripts\install.ps1`), the clone itself is used.

Then it runs `npm ci` and the build, creates the private, git-ignored
`config\gateway.local.json` (Azure mode, no subscriptions or models yet), registers the
start-at-Windows-sign-in task, starts the Gateway, copies the local Portal key to the
clipboard and opens http://127.0.0.1:4317/portal/. It creates no Azure resources and
makes no model calls. Then, in the Portal (paste the key to sign in):

1. **添加 Azure 订阅** opens right away: sign in to your Azure account in the browser and
   tick the subscriptions to use. Tenants that need their own sign-in (MFA or
   conditional access) have a **登录此租户** button. No Azure CLI is needed.
2. **同步资源**, then **加入 Gateway** for each deployment you want to use.
3. **客户端接入**: confirm each model's limits under **模型参数**, then one click to set
   up VS Code Copilot Chat and GitHub Copilot CLI.

Options: `-Mock` (try it without Azure or cost), `-Port <n>`, `-NoAutostart`,
`-NoStart`, `-NoBrowser`, and `-TenantId`/`-SubscriptionId` to pre-configure a default
subscription that uses the local Azure CLI login. Running the installer again updates
dependencies and the build and keeps the existing config. To update later, run the
quick-start command again, or `.\scripts\install.ps1` inside the clone: it pulls the latest
code, stops the Gateway running from that folder, rebuilds and starts it again (a running
Gateway keeps serving the old code until it is restarted).

```powershell
powershell -ExecutionPolicy Bypass -File "$HOME\AIGateway\scripts\install.ps1" -NoBrowser
```

Autostart is a per-user Task Scheduler task registered on the machine where the
installer runs; it is not part of the repository. Each new machine needs the
installer (or `npm run autostart:install`) once.

## Start locally (PowerShell, Node 24+)

```powershell
npm ci
npm run check
npm run dev
```

In VS Code, **Tasks: Run Task -> AI Gateway: local mock** keeps the compiled
Gateway running in a task terminal, explicitly disabling real upstream calls.
Use **Tasks: Terminate Task** to stop it. Run `npm run build` after source changes.

The local Portal is at `http://127.0.0.1:4317/portal/`. Paste the local
credential at its login screen. The Portal stores the credential only in page
memory and uses same-origin authenticated APIs. It shows configured deployments,
the latest 100 attempts, and acceptance quota. The optional single-turn streaming
test requires explicit confirmation per request. It is not an Agent client or a
production-facing administration service.

The default starts a mock upstream and authenticated Gateway on
`127.0.0.1:4317`. No model charges. Get the local credential into the clipboard
without printing it into your terminal or logs:

```powershell
node dist\src\credential.js | Set-Clipboard
```

Windows stores this random local credential using **current-user DPAPI**, not
plaintext configuration. On POSIX, the local-only token uses a private directory
and mode 0600. This is not a production Entra bypass.

Every endpoint, including `/health`, `/admin/requests`, and `/v1/models`, requires
`Authorization: Bearer <local credential>` (Messages clients may use `x-api-key`).
Browser-origin requests are denied. The executable always binds `127.0.0.1`.
`NODE_ENV=production` refuses startup: do not publish this MVP to the Internet.

## Protocols

| Interface | Status |
| --- | --- |
| `POST /v1/messages` | Native Messages passthrough, stream/nonstream |
| `POST /v1/responses` | Native Responses passthrough, stream/nonstream |
| `GET /v1/models` | Explicit catalog with capabilities and unknown limits |
| `GET /admin/requests` | Last 100 attempts for local caller |
| Chat Completions | **Not supported**, returns 501 |
| Images, speech, transcription, fal.ai video | Online Gateway only; see [token contract](docs/mobile-token-contract.md#images-audio-and-video) |

Unknown native fields are forwarded to the native API to validate, not silently
dropped. Unsupported Gateway features (background Responses, conversation
objects, incompatible protocol/state) fail explicitly.

Models separate platform ID, base model, version, deployment, and resource.
Messages history and signatures are not rewritten. No automatic upstream retries.
Streams use bounded incremental observation and raw-byte forwarding with backpressure.
`timeoutMs` (default 120 s) is an idle timeout: it limits the wait for response headers and for
each next chunk, so long streams that keep producing output are not cut off. `maxDurationMs`
(default 30 min) caps one attempt in total.

The Portal overview has a default-on **Claude thinking 兼容** switch with
per-model overrides. For eligible Claude Messages deployments (model config
`thinkingBinding`: `auto`, `supported` or `unsupported`) with adaptive or omitted
thinking, it adds the documented beta `drop_block` policy before sending. Foundry
can then discard invalid thinking, potentially changing answers and increasing
cost or latency. Settings persist in `.local/compatibility-settings.json`;
explicit client policies and other thinking modes are not overridden. The
**请求记录** Thinking column shows the client mode, applied policy and dropped
block count. A bounded paid check (at most two requests per model):

```powershell
$env:GATEWAY_CONFIG = 'config\gateway.local.json'
$env:ALLOW_REAL_UPSTREAM = '1'
$env:THINKING_MODELS = 'claude-sonnet-5-5,claude-opus-5-5'
npm run acceptance:thinking-recovery   # requires the running Azure Gateway
```

See [decisions](docs/decisions.md) for limitations.

## Usage, cost and performance

Upstream responses contain token usage but no price. The Portal's **用量与费用**
page estimates cost per request from usage and `config/prices.json` (public list
prices with source links and retrieval dates; set `source` to `manual` or
`contract` for negotiated rates, `effectiveFrom` for dated changes, and restart).
Requests without usage or price are shown as unknown, never as zero. Estimates are
not the Azure bill. The **性能** page shows per-model TTFB, TTFT, TTLT, estimated
TPOT and stream-gap percentiles from recent requests; see
[decisions](docs/decisions.md) for definitions.

The overview covers the last 24 hours: cost, success rate, TTFT, hourly activity,
**rate-limit headroom** (latest `x-ratelimit-remaining-requests/tokens` per model)
and the **thinking compatibility impact** (share of Messages requests where the
`drop_block` policy was applied, and how many invalid blocks upstream dropped).
**请求记录** pages and filters in the database (`/portal/api/requests?limit&offset&model&status&since`
returns `total`) and exports metadata-only CSV (`/portal/api/requests.csv`).
Click a row to see its details: the client request (method, URL, headers, body),
the request forwarded upstream, and the upstream response (status, headers, body;
streaming responses as raw SSE). **Body capture is on by default** and can be
switched off on the page (setting in `.local/capture-settings.json`). Captures
contain full conversation content: they are stored gzip-compressed in the ledger
database (`request_captures`), are included in ledger backups, and can be cleared
from the page. They have their own retention on **数据管理** (default 7 days and a
2 GB cap; oldest removed first; checked at startup and hourly), in addition to the
ledger retention; deleting them never touches request records. Deleted space is
reused by later writes; the database files do not shrink by themselves. Credential headers
(`authorization`, `api-key`, `x-api-key`, cookies) are always redacted; each body is
kept up to 4 MB. Captures are never written to logs or the CSV export. Requests made
before capture existed, or while it was off, show no body.

## Operations

- **客户端接入**: one-click, previewed and confirmed update of VS Code Copilot Chat
  (`chatLanguageModels.json`) and GitHub Copilot CLI (`providers.json`) with the
  Gateway's models, touching only Gateway-owned entries and backing up first; plus
  per-model limits/capabilities used to generate them, filled automatically for known
  models from official documentation (`config/model-catalog.json`, about 100 models;
  refreshable from Microsoft Learn with one click or `npm run catalog:update`). See
  [client setup](docs/client-setup.md#one-click-setup-from-the-portal).

- **数据管理**: retention period (days, or keep forever; applied at startup and
  every 6 hours, or on demand after confirmation), one-click PGlite backups to
  `.local/backups` (last 10 kept), and the write spool. If a ledger write fails or
  the in-memory queue is full, the attempt is appended to
  `.local/ledger-<mode>-spool.jsonl` and replayed idempotently at startup and every
  minute. Restore a backup into a new folder with
  `npm run ledger:restore -- <backup.tar.gz> <new-folder>` while the Gateway is
  stopped, then start with `GATEWAY_DATA_DIR=<new-folder>`.
- **资源盘点** (Azure mode): Azure Resource Manager sync of Foundry (Cognitive
  Services) accounts, deployments (model, version, deployment type, capacity, state)
  and regional quota usage, across several subscriptions. Each subscription is a
  *connection* (tenant + subscription + identity): the built-in `default` comes from
  the Gateway config and uses the local Azure CLI; added ones use either the Azure
  CLI or their own interactive browser login. Every connection has its own
  credential and token cache, so signing in, failing or disconnecting one never
  affects another, and a failure never falls back to another identity. Only
  tenant/subscription/label are saved (`.local/azure-connections.json`). By default
  tokens stay in memory and browser connections need signing in again after a
  restart. The opt-in **重启后保留浏览器登录** (Windows only, off by default) stores each
  browser connection's MSAL token cache in its own file under
  `~/.ai-gateway/token-cache`, encrypted with DPAPI for the current Windows user,
  plus a non-secret account record in `.local/login-records`; at startup those
  logins resume silently, and an expired one is left signed out and deleted.
  Disconnecting or removing a connection, or turning the option off, deletes its
  saved login. While a browser connection that serves models is signed out, the
  Portal shows a **需要登录** banner on every page (those models return 401).
  Sync runs only when a user presses **同步全部订阅** or a subscription's **同步**; a
  sync for a different subscription while one is running is refused (409) rather
  than answered with the other result. The latest 20 inventory snapshots are kept.
  Fields Azure does not return are shown as unknown.
  The built-in default subscription can be explicitly switched to browser login
  from the inventory page. Its connection ID, inventory and existing models stay
  unchanged; after switching, the default connection supplies both management and
  inference tokens, without falling back to CLI or the separate Portal upstream
  identity. Switching back to CLI restores the separate Portal upstream identity or
  Azure CLI inference behavior. A saved switch that no longer matches the configured
  tenant/subscription is ignored with a warning (default stays on CLI) instead of
  blocking startup.
  - **加入 Gateway**: turns a discovered deployment into a Gateway model (saved in
    `.local/models-added.json`, merged at startup, never rewriting the config file).
    The endpoint is derived from the resource subdomain; models from a non-default
    connection get their inference token from that connection. Limits and
    capabilities are entered by the user (blank = unknown). Client files are not
    edited: the dialog shows the VS Code and Copilot CLI entries to merge; models
    with unknown limits get no client entry. Only Portal-added models can be
    removed from the Portal; removing never deletes the Azure deployment.
  - **新建部署**: the only Azure write, off by default (**允许创建部署** switch,
    persisted). Each creation needs a confirmation, targets only accounts from the
    latest sync, checks the model version, deployment type and capacity against the
    account's `/models` list, refuses existing names, and is appended to
    `.local/azure-writes.jsonl`.
- **订阅费用** (Azure mode): month-to-date ActualCost per subscription from the Cost
  Management query API (read-only, using that subscription's connection; needs Cost
  Management Reader or Reader), grouped by service and resource, in the billing
  currency, for the **UTC** calendar month (Cost Management reports by UTC date).
  Optional per-subscription thresholds (`.local/costs.json`); subscriptions with a
  threshold are refreshed every 6 hours and on demand. When a total reaches its
  threshold the Portal shows a popup once per month and threshold. A failed refresh
  keeps the last successful figure of the month (and its alert) and shows the error
  next to it. Cost data lags by hours and is not the final invoice.
  **按资源对账** lines up each Foundry resource's reported month-to-date cost with the
  Gateway's request-level estimates for the same month (resources matched through the
  latest inventory sync). Differences are expected: reporting lag, calls that did not
  go through the Gateway, provisioned/fixed charges, discounts and price-table accuracy.
  Gateway calls whose resource is not in any inventory are counted separately.
- **主动测速**: manual, budget-capped benchmark through the normal Gateway path
  (auth, quota guard, ledger, `purpose = benchmark`). Select one, several or all
  Gateway deployments (up to 20) and run them **in parallel** (all start together) or
  **sequentially** (one after another, in list order). Fixed synthetic prompts, low
  reasoning effort; per deployment 1-50 requests and concurrency 1-4; 16-2048 output
  tokens; one total budget up to USD 50. The summed worst case (every request using
  the full output cap at list price) must fit the budget before anything starts, and
  every selected deployment needs a configured price. A deployment stops on its own
  401/403/429 or two consecutive failures without stopping the others; budget
  exhaustion or cancel stops the whole run. Results are compared side by side, fastest
  TTFT first. Never scheduled, never retried.

## Azure local testing (explicit authorization required)

Copy and edit a **private** `config/gateway.local.json`; this file, real endpoints
and identity values must never be committed. Each endpoint is the complete native
API URL. Configure explicit `tenantId`; use the authorized subscription only.
Sign in yourself if necessary, without changing default subscriptions:

```powershell
az login --tenant <tenant-id>
$env:GATEWAY_CONFIG = 'config\gateway.local.json'
$env:ALLOW_REAL_UPSTREAM = '1'
npm run smoke:azure
# For manual client acceptance instead:
npm run dev
```

AzureCliCredential obtains a bearer token for the configured scope (Foundry
documentation currently uses `https://ai.azure.com/.default`). Incoming local
credentials are never forwarded to Azure. No API keys or Azure CLI caches are
deployed. Upstream credential failure is explicit and safe.

Alternatively, after unlocking the local Portal, choose **使用浏览器登录 Entra**.
The Gateway uses Azure Identity's interactive browser authorization-code flow
with PKCE and a loopback redirect; it opens the system default browser, supports
normal Entra sign-in/MFA, and returns to the Portal without a device code. The
configured tenant and first model's scope are used. Azure Identity/MSAL keeps
the account and refresh tokens in process memory and silently renews access
tokens. A Foundry 401 invalidates that Portal token for further requests and
requires explicit reauthentication; inference is never retried. Until the
browser login succeeds the existing identity remains active. Disconnecting
does not silently fall back to Azure CLI. Restarting loses the browser session.
This local single-user flow uses the Azure Identity SDK's development client;
it does not create an Entra app registration. An organization that blocks that
client must provide an approved public-client registration, with its desktop
redirect and Foundry delegated scope configured. Production needs managed
identity and separate Entra-protected Portal/API authorization. Obtaining a
token does not verify Foundry data-plane RBAC. Login itself makes no model
inference call.

Default local acceptance caps: 60 attempts total, 3 Opus, 5 image, 5 reasoning,
and 512 output tokens per request. These test caps reject normal Copilot agent requests, so
the installer (Azure mode) writes unlimited limits when `.local/real-limits.json` does not
exist yet. The Portal's **额度设置** page can change
these caps while the Gateway is running. Select **不限** to remove a Gateway cap;
raising a value or selecting unlimited requires an explicit cost-risk confirmation.
Changes affect future requests only and never reset usage counters. Limits persist
in `.local/real-limits.json`; counters persist separately in
`.local/real-counts.json`. Unlimited means no Gateway-level cap, not unlimited
model capacity or a dollar budget; Foundry, deployment, and account restrictions
still apply, and charges may grow without a usage cap. No model request is made
when saving settings. Non-integer output values, values above a finite configured cap,
and missing output values while a cap is set are rejected, not silently lowered. `.local/real.lock` records the
Gateway's PID; after a crash or power loss a lock whose process no longer exists is
reclaimed at the next start, while a lock held by a running process (or an empty lock
from older versions) is not; counters are never reset. See [acceptance evidence](docs/acceptance.md).
The Portal offers explicit no-reasoning and low-effort modes. Some deployments
reject no-reasoning; the Portal blocks known incompatible models. Low-effort
requests require remaining reasoning quota. Do not silently retry with thinking
enabled or reset the counter.

## Start in the background and at Windows sign-in

```powershell
npm run build                 # after pulling or changing code
npm run start:background      # start hidden; does nothing if already running
npm run autostart:install     # start automatically 30 s after you sign in to Windows
npm run autostart:status      # task state, running PID, recent start log
npm run autostart:uninstall   # remove the task (a running Gateway keeps running)
```

`start:background` uses `config/gateway.local.json` with real upstream calls allowed,
rotates `.local/gateway.*.log` to `*.1`, waits until the port listens, and writes
`.local/autostart.log`; it builds first only when the build output is missing. The
autostart task is a per-user Task Scheduler task ("AI Gateway (local)") with standard
rights and an interactive logon, so the user's Azure CLI login, DPAPI-protected local key
and saved browser logins are available; it does not run before you sign in, and needs no
administrator rights. Browser-login subscriptions resume only if
**重启后保留浏览器登录** is on; otherwise sign in again on 资源盘点 after each start.

## Database

Without `DATABASE_URL`, the request ledger is **embedded PGlite persisted to a
local folder**: `.local/ledger-azure` or `.local/ledger-mock` (one per mode, git-
ignored). PGlite is PostgreSQL compiled to WebAssembly, so it runs the same SQL
and migrations as a PostgreSQL server; no service or extra dependency is needed.
It was chosen over SQLite to avoid a second SQL dialect (`jsonb`, `timestamptz`,
intervals). Records survive restarts, including a killed process. A
`<folder>.lock` file holds the folder for one process; a lock left by a process
that is no longer running is reclaimed automatically. Back up by copying the
folder while the Gateway is stopped. `GATEWAY_DATA_DIR=<path>` chooses another
folder; `GATEWAY_DATA_DIR=memory` restores the old ephemeral behaviour.
The Portal's usage and performance pages query this ledger by time range (24 h,
7 d, 30 d, all; up to 10,000 requests); `/admin/requests?since=<ISO>&limit=<n>`
exposes the same query.

For a shared PostgreSQL server instead:

```powershell
$env:POSTGRES_PASSWORD = '<local-password>'
docker compose up -d db
$env:DATABASE_URL = 'postgresql://aigateway:<URL-encoded-password>@127.0.0.1:5432/aigateway'
npm run migrate
npm run dev
```

Migrations run at startup; each one runs once, in its own transaction, and is recorded in
`schema_migrations`. Attempts have independent IDs and idempotent inserts. Unknown usage is null,
not zero. The request ledger stores metadata only: no bodies, reasoning or tokens. Separately,
**request capture** (on by default, kept 7 days and at most 2 GB) stores full request and response
bodies, with credential headers redacted, for the Portal's request details; turn it off or clear it
on the **请求记录** page. Ledger writes are asynchronous and bounded; a failed write is kept in a
local spool file and replayed with its original time, so it is lost only if the spool cannot be
written either.
Do not represent the MVP as a complete billing system.

`docker build -t ai-gateway:local .` builds the local image. It intentionally
binds loopback **inside** the container; no public/container port publishing is
supported before phase 2 identity. PostgreSQL compose is usable independently.

## Clients and delivery

See [client setup](docs/client-setup.md), [decisions](docs/decisions.md),
[acceptance evidence](docs/acceptance.md), and [phase boundaries](docs/phases.md).
`npm run clients` emits separate VS Code and CLI templates, no credentials.
Models with unknown tool support or token limits are omitted with warnings.
Do not treat protocol tests or an HTTP smoke as real Agent-client acceptance.

## License

[MIT](LICENSE). Model metadata in `config/model-catalog.json` is derived from public
Microsoft Learn documentation; check the official pages for authoritative values.
