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
