# Client setup

Sources verified during implementation:
- [VS Code model providers](https://code.visualstudio.com/docs/agent-customization/model-providers)
- [Copilot CLI adding models](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models)
- [CLI provider configuration reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference#providersjson)

These are different registries; neither is assumed to discover the Gateway catalog.
Installed client versions and executed acceptance are recorded in [acceptance](acceptance.md).

## VS Code

Run `Chat: Manage Language Models`, select Custom Endpoint, then edit
`chatLanguageModels.json` using the `vscode` array from `npm run clients`.
Messages and Responses models specify full local URLs and per-model `apiType`.
`apiKey: "${input:aiGatewayLocalKey}"` in the template is a placeholder until the key is
stored through VS Code's Language Models editor (see below). No request headers are set:
VS Code sends the key in the protocol's own header (`x-api-key` for Messages,
`Authorization: Bearer` for Responses), and custom headers would keep the Copilot harness
from calling the endpoint directly. Never put a key into the JSON file.

Copilot harness requires `chat.agentHost.byokModels.enabled`; policy may also
restrict BYOK. The Portal's 客户端接入 page detects it and offers **一键开启**: after your
confirmation it adds or flips only this key in the user `settings.json` (comments and
other settings are kept, a backup is written first); then run **Developer: Reload
Window**. Changes to existing provider registrations also require your confirmation. Remote hosts cannot reach your local loopback gateway.

Set `statefulResponses:false` for stateless deployments, so full tool history is
sent rather than `previous_response_id`. Stateful deployments require affinity
storage; unknown or changed routes fail instead of falling back to another model.

## Copilot CLI

Use the `cli` object from `npm run clients` as a **private alternative**
`providers.json`. `COPILOT_PROVIDERS_CONFIG` selects this file, preserving the
default registry. Messages uses `type:anthropic` and a host base URL; Responses
uses `type:openai`, a `/v1` base URL and `wireApi:responses`.

`apiKeyCommand` executes the compiled local credential reader per request.
This is documented support for CLI, not an assumption about VS Code.
Do not use static `bearerToken` or `apiKey` fields, which the CLI stores plaintext.
Generated commands use absolute Node and script paths; rebuild after moving the repo.

```powershell
$env:COPILOT_PROVIDERS_CONFIG = '<private-generated-file>'
copilot --model ai-gateway-messages/mock-claude
```

## One-click setup from the Portal

The **客户端接入** page writes the Gateway's current models into the user's own client
files, after a preview and a confirmation:

- VS Code: `%APPDATA%\Code\User\chatLanguageModels.json` (and Insiders when installed).
- Copilot CLI: `COPILOT_PROVIDERS_CONFIG` if set for the Gateway process, otherwise
  `~/.copilot/providers.json`.

Only Gateway-owned entries change: the VS Code provider named "AI Gateway", and the
CLI providers `ai-gateway-messages` / `ai-gateway-responses` and their models. Other
providers, models, unknown keys and the VS Code provider's `apiKey` input reference
are kept. Gateway-generated model fields overwrite the same fields; extra fields the
user added stay. A client model is removed only when the Gateway no longer has that
model. Models whose limits or tool support are unknown get no entry and an existing
client entry for them is left as is. The write refuses JSONC files, refuses when the
file changed since the preview, makes a timestamped backup next to the file, and
writes atomically. Paths are fixed by the Gateway; the Portal cannot choose a path.
VS Code reads a provider's `apiKey` only from its own encrypted secret storage, through a
`${input:chat.lm.secret.<id>}` reference that only its Language Models editor writes
(verified in the VS Code source: a literal value or another input name resolves to no
key, and the request then carries none). So the key is pasted once per machine: the
page's **复制 VS Code 密钥** copies an **inference-only client key** (an HMAC of the local
key, accepted only for the `/v1` model endpoints, never the Portal or `/admin`); paste it
under **Chat: Manage Language Models** > gear next to **AI Gateway**. VS Code then stores
it and writes the reference, which later one-click updates keep. The page shows the step
until the reference exists. The CLI runs `apiKeyCommand`; no credential is written.
Restart the CLI after an update; VS Code reloads the file itself.

Client entries are generated from each model's limits and capabilities. Those can be
set on the same page (**模型参数**), kept in `.local/model-settings-<mode>.json` without
rewriting the config file, reset to the config values, or explicitly imported from
the values already present in a client file. They are never guessed.

Known models are filled automatically from `config/model-catalog.json`, a list of
published specifications (context window, max output, image input, tool calling,
reasoning) with the Microsoft Learn source URL and retrieval date of each entry. A
deployment-style suffix (`gpt-6.3-astra-1`) matches its model; the longest known name
wins and unknown names are not matched. Only values the configuration leaves unknown
are filled; values set in the configuration or on the Portal always win, and resetting
a Portal value brings back the catalog value. When the documentation gives only a
context window, max input is derived as context window minus max output, and the
Portal says so. Capabilities published for one protocol (for example, tools on the
Responses API only) are not applied to another. The quick-add dialog is prefilled
from the same catalog. A deployment's quota or policy can still be lower than the
published limits.

The catalog is generated from three fixed, public Microsoft Learn pages (Foundry
Models sold by Azure, Claude models, Foundry Models from partners and community), read
as Markdown: `npm run catalog:update` rewrites `config/model-catalog.json`. For each
model the newest listed version is used; rows from several pages are merged, the first
value found for each field winning; retired models and models that do not output text
(embeddings, images, audio) are skipped. In the Portal, **从官方文档更新** (客户端接入 →
模型参数) and **从官方文档查找** (加入 Gateway) do the same at run time and keep the
result in `.local/model-catalog.local.json`, which takes precedence over the bundled
file; models whose values were not set by hand are updated immediately. Nothing changes
unless every page was read, and no Azure call or credential is involved.

## Confirmed merge utility

```powershell
npm run clients -- vscode '<existing-provider-file>'
npm run clients -- cli '<existing-provider-file>'
# After examining the preview and explicitly confirming:
npm run clients -- cli '<existing-provider-file>' --confirm
```

Preview prints only new entries, never existing credentials. A timestamped backup
is made before a confirmed merge. Colliding Gateway groups are refused. Existing
entries and extra CLI keys are retained. Only strict JSON is accepted: JSONC
requires manual merge to preserve comments. The implementation does not auto-edit
settings, remove providers, or change the current model.

Unknown upstream limits/capabilities need verified documentation or explicit
operator values before live-client configuration is generated; client defaults
must not be mistaken for a model's supported context window.
