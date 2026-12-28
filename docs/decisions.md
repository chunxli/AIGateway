# Decisions and safety boundaries

- One repository/package with explicit `src` modules rather than initially empty
  workspaces. Extract packages when Web/connector have their own runtime, not before.
- TypeScript, Node 24+, Fastify, native fetch (Undici implementation), PostgreSQL SQL
  migrations. PGlite tests the same SQL rather than adding a SQLite dialect.
  Local default ledger: PGlite persisted to `.local/ledger-<mode>` (chosen over SQLite
  at the user's request for a lightweight local database, because it keeps one SQL
  dialect with the PostgreSQL server path). Single writer enforced by a PID lock
  file; stale locks from dead processes are reclaimed. Verified: committed rows
  survive a SIGKILLed writer. PostgreSQL via `DATABASE_URL` remains for shared use.
  Plain SQL is sufficient for this small ledger; no ORM abstraction yet.
- Foundry auth source: [Claude on Foundry](https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry)
  and [Foundry endpoint reference](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-router-reference).
  Use explicit AzureCliCredential tenant and configured scope, default
  `https://ai.azure.com/.default`, **not** an unverified global cognitive-services scope.
- Tokens remain in the identity library process memory; local Azure CLI authentication
  is owned by the user. Upstream RBAC and Gateway authorization are different.
- Phase 1 credentials protect the loopback interface only. No OIDC login or Entra
  validation of incoming Gateway users is claimed. All routes reject missing credentials.
- Signed thinking is opaque. Preserve prior system, tools, message order, signatures
  and tool IDs. Never re-sign, locally delete reasoning, or retry a deterministic 400.
  [Official binding repair documentation](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation)
  documents Foundry support for `thinking-binding-controls-2026-08-01`.
  At the user's request, the local Portal compatibility switch defaults on for
  Messages requests with adaptive or omitted thinking on deployments eligible for
  binding controls; Gateway adds the beta header and `drop_block` before the first
  attempt. It does not alter disabled, between-tools or legacy enabled thinking, or
  overwrite an explicitly supplied binding policy.
  One eligibility rule covers Gateway and client policies: per-model
  `thinkingBinding` (`auto` default, `supported`, `unsupported`); `auto` follows the
  documented preserved-thinking list (Opus/Sonnet 5.5-5.6, Haiku 5.5, Fable/Mythos
  5.1-5.2), and the legacy `verifiedThinkingBinding:true` still means supported.
  Clients' explicit policies receive the required beta header automatically.
  The Portal default can be overridden per platform model.
  Each Messages attempt records metadata only: client thinking mode, applied policy,
  whether recovery was enabled, and upstream `input_transformations` counts by
  type/reason (`thinking_dropped` total). Paths, text and signatures are not stored.
  Mismatch errors explain whether a policy was sent, recovery was off, the mode was
  ineligible, or the deployment is not configured for binding controls.
  `drop_block` can increase cost/latency and change quality; it is not a long-term
  substitute for append-only history or suitable after removing sensitive content.
  Deployment-level real validation remains separate from documentation support.
  The switch is persisted locally and can be turned off in Portal. It is not safe
  as a remedy for previously removed secrets, personal data or injected content:
  the original blocks remain in stored client history.
- Native parameters are passed through without loss; the native upstream validates
  unknown fields. Only explicitly unsupported Gateway features are rejected locally.
- Stateless Responses is default; server-side state opts in. Persist affinity per
  caller/model/endpoint/deployment; do not reconstruct state, route unknown IDs, or retry
  elsewhere. Conversation and background APIs are not yet implemented.
- TTFB means time from attempt start until first body bytes (not just headers).
  TTFT (`first_content_ms`) is the first effective content: text/thinking/argument
  delta or tool-use start; ping, signature and lifecycle events do not qualify.
  TTLT (`last_content_ms`) is the last effective content. Total duration includes auth
  and any state affinity write. Per-token latency (TBT) is not measurable: SSE events
  can carry several tokens and usage only gives totals. The Portal shows TPOT as an
  estimate, (TTLT − TTFT) ÷ (output − 1), including reasoning tokens, and the P50/P95
  gap between network reads that carried content as a stall indicator (events in one
  read share its arrival time), not a token metric. Latency
  percentiles use successful attempts from the last 100 records; mixed request
  conditions are labelled, not normalized.
- Usage stores raw native counters separately. OpenAI cached/cache-write/reasoning
  values are subsets of input/output, not extra amounts. Claude cache read and
  creation are additive to input, with 5m/1h TTL breakdown; thinking tokens are part
  of output. Unknown is null.
- Neither response headers nor bodies carry a price or amount (verified on the real
  Claude and GPT deployments 2026-12-25: only token usage, rate-limit headers,
  `x-ms-served-model`, region and tier). Cost is therefore an estimate: native usage
  × `config/prices.json` (currency, per-1M unit, source public/manual/contract,
  effective date, retrieval date), computed when read so price corrections apply to
  history without rewriting the ledger. Missing usage is `unknown_usage`, missing
  price `no_price`, missing component prices or unclassified cache writes `partial`;
  none are counted as zero. Regional/fast/tier premiums and long-context rates are
  flagged, not guessed. This is not the Azure invoice: reconciliation with Cost
  Management remains phase 4.
- Ledger writes that fail or overflow the bounded queue are appended to a local
  JSONL spool (metadata only) and replayed idempotently; inference is never blocked.
  Retention is opt-in (default keep forever) and deletes whole attempts, never
  rewriting them. Backups are PGlite data-directory tarballs; external PostgreSQL
  uses its own tooling.
- Upstream `x-ratelimit-*` headers are recorded per attempt as headroom indicators
  only; the Gateway does not throttle on them.
- Resource inventory is ARM GET, manual trigger, explicit subscriptions plus
  explicit resource IDs. Each subscription is a separate connection with its own
  credential instance and token cache (Azure CLI or interactive browser via
  `@azure/identity`); errors never fall back to another connection. Tokens stay in
  memory unless the user opts in to keeping browser logins: then each connection's
  MSAL cache is a separate DPAPI-encrypted file via a small in-repo Azure Identity
  cache plugin (no native `keytar` dependency), resumed silently at startup. It never infers availability of models or features from region.
- Deployment creation is the single Azure write: disabled by default, confirmed per
  call, validated against the account's offered models/SKUs, and audited locally.
  Quick-added models live in a separate overlay file and carry their connection, so
  inference for them uses that subscription's identity, never the default one.
- Subscription cost uses the Cost Management query API (ActualCost, MonthToDate)
  per connection. It is a reported-cost view with lag, not invoice-final, and is
  kept separate from the request-level estimate ledger. Months are UTC, matching Cost
  Management. Per-resource reconciliation compares the two without allocating Azure
  cost to individual requests.
- Active benchmarks run only when a user starts them, with a pre-checked worst-case
  budget and hard stop conditions. They go through the normal Gateway path so the
  quota guard, ledger and thinking policy apply, and are recorded as purpose
  `benchmark`. Requests use a per-process internal token via `app.inject`; the token
  never leaves the process.
- Portal is split into page modules (`portal/src/pages`) and degrades gracefully
  when the running backend is older (features flag absent): new pages explain that
  the next Gateway start enables them, and request paging falls back to client-side.
- No bodies, signatures or credentials in ordinary logs or ledger rows; only safe codes
  and request identifiers. Exception chosen by the user: request/response body capture
  for the Portal details view, on by default and switchable off, stored separately
  (gzip, `request_captures`) under the ledger's retention and backups, with credential
  headers always redacted. Logs and CSV exports never include bodies. Raw upstream error text is not logged or returned. Binding
  errors get actionable sanitized diagnostics, retaining HTTP 400.
- Real calls gated and persistently counted. No active benchmark, scan, Azure write,
  subscription switch, remote repo, commit, push, or existing-proxy edit.
- Package restore here used the configured feed's canonical registry because its
  proxy tarball URLs were classified as remote by npm 12. Direct npmjs TLS failed.
  No certificate verification, package-source controls, or install-script restrictions
  were disabled. An explicit transitive version override retains registry resolution.
- VS Code keys: VS Code resolves a provider `apiKey` only from its own encrypted secret
  storage (`${input:chat.lm.secret.<id>}` written by its Language Models editor); literal
  keys and other input names resolve to nothing, and external programs cannot write that
  storage. The user pastes an inference-only client key (HMAC of the local key, accepted only
  for `/v1` model calls) once per machine; one-click updates keep the resulting reference.
