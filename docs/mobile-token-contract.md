# Token contract for app backends

Mobile apps must not contain a Gateway key: anything shipped in an app can be extracted. Instead,
your app backend, which already knows the signed-in user, issues a **short-lived token** that the app
sends to the Gateway. The Gateway verifies it with your backend's **public** keys (JWKS) and never
holds your signing key.

```
App ──login──▶ your backend ──(short-lived JWT, ≤15 min)──▶ App ──Authorization: Bearer──▶ Gateway
                    │                                                                         │
                    └────────────── publishes JWKS (public keys) ◀──────── fetched and cached ┘
```

## Token

A compact JWS (JWT), signed with an asymmetric key:

| Field | Requirement |
| --- | --- |
| header `alg` | `ES256` (recommended) or `RS256`, as allowed by `algorithms` for your app. `none` and HMAC are always refused. |
| header `kid` | ID of the signing key in your JWKS. |
| `iss` | Exactly the `issuer` configured for your app. |
| `aud` | The `audience` configured for your app (string, or array containing it). |
| `sub` | Stable user ID in your system (max 256 characters). Used for per-user limits and shown to Gateway administrators; do not use an e-mail address if you want to avoid personal data. |
| `iat`, `exp` | Required. `exp − iat` must not exceed `maxTokenLifetimeSeconds` (default 900 s, maximum 3600 s). |
| `nbf` | Optional. |

60 seconds of clock skew are tolerated. Extra claims are ignored. Which models a user may call and
how much they may use are set per app in the Gateway configuration (`allowedModels`, `limits`), not
in the token.

## JWKS

- Served over **https** at the configured `jwksUri`, as `{ "keys": [ … ] }` with public keys only
  (`kty`, `crv`/`x`/`y` or `n`/`e`, `kid`, `use: "sig"`, `alg`).
- The Gateway caches it for 10 minutes and refetches at most once a minute when a token names an
  unknown `kid`.
- **Rotation:** publish the new key, wait at least 10 minutes, then start signing with it; keep the
  old key published until all tokens signed with it have expired.

## Calling the Gateway

```http
POST https://<gateway>/v1/messages
Authorization: Bearer <token>
Content-Type: application/json

{ "model": "claude-sonnet", "max_tokens": 1024, "stream": true, "messages": [ … ] }
```

`model` is the Gateway's platform model ID. Responses are native Anthropic Messages or OpenAI
Responses, including SSE streaming.

| Status | Meaning | App behaviour |
| --- | --- | --- |
| 401 `invalid_token` / `unauthorized` | Missing, expired or unverifiable token | Get a new token from your backend, retry once |
| 403 `model_not_allowed` | The app may not use this model | Do not retry |
| 429 `rate_limited` | Per-minute limit | Wait `retry-after` seconds |
| 429 `daily_budget_exhausted` | Daily budget used up (resets 00:00 UTC) | Wait `retry-after` seconds or tell the user |
| 403 `installation_blocked` | (Gateway-issued tokens) the installation was blocked by an administrator | Do not retry |

Request bodies may be up to 16 MB, enough for several `input_image` data URLs in one Responses
request. For stateless Responses deployments the Gateway sends `store: false` when the request does
not set `store`, so the upstream keeps no copy of the response.

## Images, audio and video

The same bearer token works for the media APIs. `model` is always the Gateway's platform model ID;
the Gateway substitutes the deployment and its credentials.

| API | Request | Response |
| --- | --- | --- |
| `POST /v1/images/generations` | JSON (OpenAI Images: `prompt`, `size`, `n`, `quality`, ...) | JSON with `data[].b64_json` |
| `POST /v1/images/edits` | `multipart/form-data`: `model`, `prompt`, `image` file(s), optional `mask` | JSON |
| `POST /v1/audio/speech` | JSON: `input`, `voice`, optional `response_format`, `instructions` | Audio bytes, streamed (`audio/mpeg` by default) |
| `POST /v1/audio/transcriptions` | `multipart/form-data`: `model`, `file` (max 26 MB), optional `response_format`, `language`, `prompt` | JSON or text, per `response_format` |
| `POST /v1/video/generations/{mode}` | JSON: fal.ai fields (`prompt`, `duration`, `aspect_ratio`, `resolution`, `image_url`, `references`) | `202 { id, model, status }` |
| `GET /v1/video/generations/{id}` | | `{ status }`; when `COMPLETED`, `video.content_url` |
| `GET /v1/video/generations/{id}/content` | | The video file, streamed |

Video generation is asynchronous: submit with `mode` `text-to-video`, `image-to-video` or
`reference-to-video` (as the model supports), poll every few seconds until `COMPLETED` (or `FAILED` /
`CANCELED`), then download from `content_url` with the same token. A job is visible only to the user
who submitted it. Input images and videos for fal.ai must be public HTTPS URLs.

Image and audio calls can take much longer than chat to start; allow at least a few minutes.

## Apps without a backend: tokens from the Gateway (Apple App Attest)

An iOS app with no backend of its own can get Gateway tokens from the Gateway's **mobile token
service**. Apple App Attest proves that a request comes from a genuine installation of the app;
nothing personal is sent or stored. Each installation gets a random, stable `sub` (`install_…`).

| Endpoint (no credentials) | Request | Response |
| --- | --- | --- |
| `POST /mobile/v1/app-attest/challenge` | `{}` | `{ "challenge": "<base64url, 32 bytes>", "expiresIn": 300 }` |
| `POST /mobile/v1/app-attest/register` | `{ "keyId", "attestation", "challenge" }` | `{ "registered": true }` |
| `POST /mobile/v1/token` | `{ "keyId", "assertion", "challenge" }` | `{ "token": "<JWT>", "expiresAt": "<ISO 8601>" }` |
| `GET /mobile/v1/jwks.json` | | Public signing keys |

- `keyId` is the base64 key identifier from `DCAppAttestService.generateKey`; `attestation` and
  `assertion` are base64 of the objects Apple returns.
- **Client data is the challenge string**: pass `SHA256(Data(challenge.utf8))` as `clientDataHash` to
  `attestKey` and `generateAssertion`. (The 32 bytes the challenge encodes are accepted too.)
- A challenge is single use and valid for 5 minutes; get a new one for every register or token call.
- The assertion signature is ECDSA-SHA256 over nonce = `SHA256(authenticatorData ‖ SHA256(clientData))`,
  exactly what `generateAssertion` produces; the app computes nothing beyond `clientDataHash`.
- Register once per installation key (first launch, or after the key is lost), then request a token
  whenever the current one is close to `expiresAt`. Tokens last 10 minutes by default.
- Tokens: ES256, header `kid`; `iss` = `https://<gateway>/mobile/<appId>`, `aud` = `https://<gateway>`,
  `sub`, `iat`, `exp`, `jti`, `client` (the mobile app ID). Signed in Azure Key Vault; keys are
  rotated by publishing a new key at least 10 minutes before it is used.
- **Environments:** App Store and TestFlight installs attest as production (`appattest`); Xcode
  installs on a device as development (`appattestdevelop`). Each environment maps to its own Gateway
  app (allowed models, limits); an environment that is not configured is refused. The simulator
  cannot use App Attest, and there is no bypass.

| Status | `error.type` | App behaviour |
| --- | --- | --- |
| 400 | `invalid_request` | Fix the request |
| 401 | `attestation_invalid`, `assertion_invalid`, `challenge_invalid`, `environment_not_allowed` | Get a new challenge and retry once, then back off. Keep the key: generate a new one only when it is lost (reinstall, `DCError.invalidKey`) |
| 401 | `key_not_registered` | Register the key (attestation), then request a token |
| 403 | `installation_blocked` | Do not retry |
| 409 | `challenge_used` | Get a new challenge |
| 409 | `key_already_registered` | The key is registered already: request a token |
| 429 | `rate_limited` | Wait `retry-after` seconds (10 token requests per key per minute) |
| 503 | `signing_unavailable` | Retry later |

## Recommended hardening in your backend

- Issue tokens only to authenticated sessions, and keep lifetimes short (5 to 15 minutes).
- Attest the app before issuing: **Apple App Attest** / DeviceCheck on iOS, **Play Integrity** on
  Android. Then a copied token endpoint is useless outside your genuine app.
- Keep the signing key in a key management service (for example Azure Key Vault keys with
  sign-only permission) rather than in application settings.

## Example: issuing a token (Node.js, no dependencies)

```js
import { createPrivateKey, sign } from 'node:crypto';
const key = createPrivateKey(process.env.GATEWAY_SIGNING_KEY_PEM); // EC P-256 private key
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
export function gatewayToken(userId) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: 'gw-2027-01', typ: 'JWT' });
  const body = b64({ iss: 'https://auth.example.com', aud: 'https://aigw.example.com', sub: userId, iat: now, exp: now + 600 });
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${head}.${body}.${sig}`;
}
```

Publish the matching public key: `createPublicKey(key).export({ format: 'jwk' })` plus `kid`,
`use: "sig"`, `alg: "ES256"`.
