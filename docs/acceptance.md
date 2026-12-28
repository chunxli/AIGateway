# Phase 1 evidence and open gates

## Delivery status

Local Provider core is implemented. **Full VS Code + CLI acceptance is not yet
complete.** Online Entra user login/authorization is phase 2, not part of this
local-only credential mode.

The local Portal includes a default-on Claude 5.5 thinking compatibility switch.
For adaptive or omitted thinking, it sends the documented `drop_block` beta policy
upstream without retrying, preserving the original request history locally. Disable
it in Portal overview to return to strict pass-through. It can discard invalid
reasoning upstream, affect answer quality and increase cost; explicit client policy
is not overwritten. Other thinking modes and model families are not modified.
Settings persist across restarts in `.local/compatibility-settings.json`. Foundry
deployment-level validation and a real VS Code agent session remain separate gates.
An earlier low-effort Sonnet request returned HTTP 200 without a signed thinking
block, so it could not test recovery. `npm run acceptance:thinking-recovery`
(high effort, at most two requests per model) then passed on the real Foundry
Sonnet 5.5 and Opus 5.5 deployments: each first request returned one signed
thinking block; each follow-up with a deliberately changed `system` returned HTTP
200 with one `thinking_dropped/prefix_binding_mismatch` transformation, and the
ledger recorded policy `gateway_drop_block` and `droppedThinking: 1`. Evidence
(metadata only) is in `.local/thinking-recovery-evidence.json`.
After restart, real client traffic to `claude-opus-5-5` arrived with `thinking`
omitted; the Gateway applied the policy and two requests succeeded with one
mismatched block dropped each. This shows the client's actual mode is covered.
A full VS Code Agent acceptance (tools, multi-turn, cancel, relogin) is still open.

Billing data check (2026-12-25, one tiny direct request each to the real Sonnet 5.5
and GPT-6.3 Astra deployments): neither headers nor bodies contained a price or
amount. Headers carried rate limits, region, tier and (GPT only)
`x-ms-served-model`; bodies carried token usage, including Claude 5m/1h cache-write
TTLs, thinking tokens, service tier, inference geography and speed, and GPT cached
and 30m/12h cache-write tokens. The Gateway now records these and estimates cost
from `config/prices.json`. On live client traffic after restart, an Opus request
recorded TTFB/TTFT/TTLT, 154 content events over 13 network reads, and an estimate
of about USD 0.096. Records written before this change lack the TTL breakdown, so
their cache writes cannot be priced and they show as partial estimates.

Durable local ledger (2026-12-25): the live Azure Gateway moved from in-memory to
PGlite in `.local/ledger-azure`. The previous in-memory ledger only exposed its
latest 100 records, so older ones were not carried over. After a hard process kill
and restart without any snapshot, all 101 records were still present and the stale
folder lock was reclaimed automatically. Automated tests cover persistence across a
SIGKILLed writer, the single-writer lock, time-range queries and migration upgrade.

Operations batch (2026-12-25, **the running Gateway was not restarted** at the
user's request, so backend features take effect on its next start):
- GPT-6.3 Astra limits: ARM confirms deployment `gpt-6.3-astra-1` serves model
  `gpt-6.3-astra` version `2026-12-11`, GlobalStandard, capacity 999; ARM exposes no
  token limits. Microsoft Learn (Foundry Models sold by Azure, GPT-6.3) lists context
  1,050,000 = input 922,000 + output 128,000. VS Code `chatLanguageModels.json` (backed
  up first) and the private Gateway config now use these values.
- Read-only inventory sync was run once against real ARM with the configured
  subscription: GET requests only, 13 accounts, 58 deployments, all 3 configured
  models matched, regional quota for deployed models returned.
- The rebuilt Portal was exercised against the still-running older Gateway in
  headless Edge: overview (24 h stats), server/fallback paging, usage and
  performance pages worked with no script errors; new pages showed the
  "next start" notice. On real traffic the overview reported the thinking policy
  applied to 297 of 297 Messages requests, with 293 requests dropping 952 invalid
  blocks in 24 h, which indicates the client rewrites history on almost every turn.
- Automated: rate-limit capture, DB paging/filters/total, spool replay, retention
  purge, backup restore, CSV escaping, inventory (GET-only, 403 and no-login paths),
  benchmark confirmation/budget/no-price/429-stop, and a headless Edge e2e test
  (login, wrong credential, paging, filtering, theme, all pages without exceptions).
  No real benchmark was run.

## Executed checks

Environment: Windows, Node 26.15.1, npm 12.2.1, Copilot CLI 1.0.129,
VS Code 1.151.1.

| Check | Actual result |
| --- | --- |
| TypeScript typecheck, ESLint, build | Passed |
| Mock automated tests | 30 passed across 6 test files |
| SQL migration on empty PGlite and repeat application | Passed |
| SSE every byte boundary, UTF-8, CRLF, multiline, truncation | Passed |
| Tools/history/signature passthrough | Passed |
| Cancellation, timeout, 429, missing usage, duplicate terminals | Passed |
| Ledger idempotency and caller-scoped affinity | Passed |
| Credential/log protection and Entra cache/refresh simulations | Passed |
| Failed startup releases mock listener | Passed |
| Compiled entrypoint readiness | Authenticated health 200, unauthenticated health 401, Messages SSE terminal observed; temporary server then stopped |
| Private endpoint/tenant/subscription exclusion check | Passed |
| Copilot CLI Messages + Responses with mock upstream | Each streamed an answer; each completed view -> edit -> final answer in three upstream requests |
| Azure Entra smoke | Sonnet, Opus, and GPT each returned 200 SSE with native terminal event |
| Real Copilot CLI + Azure GPT Responses, explicit low effort | Passed: 3 upstream requests, all HTTP 200 and native success; fixture changed `before` to `after`; final Done observed |
| Real CLI tool execution verification | Session evidence showed `view` success, then `edit` success with linked tool call IDs |
| Real CLI explicit none-effort case | Failed: one upstream HTTP 400; no automatic fallback/retry. Low was a separate explicitly configured test |

The first Azure credential probe failed safely before an upstream call. Explicit
tenant token acquisition (printing expiry only) succeeded; subsequent tests
authenticated. The default Azure subscription was never changed.

Actual real-call counters after the subsequent Portal smoke: **8 attempts**, including
two failed 400s; **1 Opus**, **0 image**, **5 reasoning-classified** requests. The reasoning
acceptance cap is reached; do not reset counters or silently raise the cap.
Counters persist privately in `.local/real-counts.json`.
The local Portal now offers a quota editor. Defaults remain 60 total, 3 Opus,
5 image, 5 reasoning, and 512 output tokens; increases and unlimited settings
require an explicit cost-risk confirmation and do not reset these counters.
No new quota change or model call was made for this feature.

The local React Portal was tested with an isolated mock (browser login, streaming
response, and request record). A live Sonnet Portal smoke with thinking disabled
received HTTP 400; the upstream error was sanitized and its precise cause is unknown.
Anthropic's [Sonnet 5.5 documentation](https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5)
states that `thinking.type: disabled` returns 400 for that model; this is consistent
with the observed failure but the sanitized response did not confirm the cause.
Opus 5.5 also requires thinking according to its model documentation. The Portal
now warns before sending that incompatible mode and preserves the reasoning quota.
It was not retried or silently changed to adaptive thinking. The earlier real CLI
GPT `none`-effort case also received HTTP 400. The live Portal therefore does not
yet have a confirmed working non-reasoning model request. The prior GPT `low`
tool-loop succeeded before the reasoning quota was exhausted. A new explicit
reasoning budget is required before further paid reasoning tests.

Live GPT evidence is `.local/azure-cli-acceptance/evidence.json` from the executed
run. Future runs emit per-effort evidence with request/attempt IDs and usage.
The Gateway used ephemeral PGlite for these checks; those test ledger records do
not become a durable billing history. Earlier smoke usage/attempt IDs were not all
exported; do not invent them. Configure PostgreSQL for durable application records.

## Reproduce without charges

```powershell
npm run check
npm run dev
# Separate shell:
npm run clients
npm run smoke:cli
$env:CLI_TOOLS = '1'
npm run smoke:cli
```

CLI checks use their own private providers registry and COPILOT_HOME, disable
GitHub telemetry/history sync/builtin MCPs/custom instructions, permit only test
file reads/writes, and never mutate the normal user's provider configuration.
The runner excludes shell and agent tools and is bounded by a 90-second deadline.
Only synthetic fixture conversations are used.

## Reproduce real CLI only after checking remaining authorization

```powershell
$env:GATEWAY_CONFIG = 'config\gateway.local.json'
$env:ALLOW_REAL_UPSTREAM = '1'
$env:CLI_REASONING_EFFORT = 'low'
npm run acceptance:azure-cli
```

This case additionally has a six-attempt limit. It uses client-side operating
budgets (32768 prompt / 512 output) only to probe the configured GPT deployment;
it does not fill unknown catalog limits or claim them as model capacity. The
native API still validates capability/parameters. No failed request is replayed
with altered parameters automatically. Current reasoning authorization is exhausted.

## Still unverified / blocked

- **VS Code real Agent workflow:** provider/secret/settings updates remain
  unapproved; no changes to the existing working provider were made.
- **Real Claude CLI Agent workflow:** native stream smoke passed, but the reasoning
  acceptance limit is reached before the full client test.
- **Interactive client cancellation and login expiry/relogin:** HTTP disconnect
  cancellation and credential refresh have mock coverage; not equivalent to the
  full user-facing workflow. Entra connector/relogin belongs to phase 2.
- **Real image input and preserved-thinking mismatch/drop_block:** not tested on
  these deployments. Strict passthrough/400/no-retry and explicit policy gates are
  mock-tested. Public documentation is not deployment-level acceptance.
- **Container build and real PostgreSQL server migration:** Docker daemon is not
  running. Dockerfile/compose provided, not claimed tested.
- **Online identity, cloud deployment, Azure billing, monetary budgets, performance
  dashboard, and active benchmarks:** phase 2-4 only. Local request caps are
  configurable in the Portal but are not dollar budgets. No cloud writes, app
  registrations, roles or paid deployments.

## Full-client acceptance checklist (both clients independently)

1. Use an isolated approved provider group; retain existing settings and models.
2. Confirm streaming before completion.
3. Tool call -> tool result -> another tool call -> final answer, preserving IDs.
4. Read and modify only the synthetic fixture; verify actual file contents.
5. Cancel during generation; upstream stops, ledger says cancelled, not success.
6. Expire authentication; API returns 401, no HTML redirect; reauthenticate.
7. If supported, exercise image input and declared reasoning parameters.
8. For preserved thinking: retain original system/tools/history; deliberate prefix
   change must fail 400 without retries. Any drop policy is explicitly selected
   and evaluated for changed quality/cost, not injected silently.
9. For stateful Responses: reject unknown/cross-caller/cross-deployment IDs and
   datastore outage rather than switching resources.

## Next minimum work

Finish the above missing client gates with explicit configuration/budget approval,
then implement phase 2 Entra API access-token validation and local connector using
mock identity tests first. Entra registrations and real deployment remain separately
authorized external operations.
