# @nexum-io/common-organizations-client-utils

S2S HTTP client for [`core-organizations-ms`](https://github.com/nexum-io/core-organizations-ms) internal API.

Exports only:

- `CoreOrganizationsClient` — axios transport (no `process.env` inside the package)
- `CoreOrganizationsError` — transport error with `statusCode`, `errors`, `meta`

Product adapters and domain error maps stay in each MS.

## Install

```bash
npm install github:nexum-io/common-organizations-client-utils#v0.11.0
```

## Usage

This package reads **no** `process.env`. Resolve stand + secrets in the host MS (`configs/core/app.config.js`), then pass constructor args. Do **not** dual-read `process.env.X || literal` at the call site (ENV-STD / `docs/engineering/env-and-config-layers.md`).

```js
const {
  CoreOrganizationsClient,
  CoreOrganizationsError,
} = require('@nexum-io/common-organizations-client-utils');

// Host config: stand (URL, timeouts) + Infisical secret (api key)
const { coreOrganizations } = appConfig;

const client = new CoreOrganizationsClient({
  baseUrl: coreOrganizations.baseUrl, // bare origin only (stand)
  apiKey: coreOrganizations.apiKey,   // S2S key (secret)
  logger,
  timeoutMs: coreOrganizations.httpTimeoutMs,
  maxRetries: coreOrganizations.httpMaxRetries,
  retryBaseDelayMs: coreOrganizations.retryBaseDelayMs,
  // ARCH-005: required for user-scoped calls (Core hard-cut — no bare X-User-Subject)
  getDelegationJwt: async ({ userSubject }) => exchangeAccessForDelegation(userSubject),
});
```

`baseUrl` must be the bare service origin (e.g. `http://core-organizations-api-service:8092`). Do **not** suffix `/api` or `/api/v1` — the client appends `/api/v1/internal` itself.

**v0.4.0 (ARCH-030):** every request also sends `x-correlation-id` and a fresh `x-request-id`. When the host app has `@nexum-io/common-observability-logging-package` installed, `x-correlation-id` is the AsyncLocalStorage `correlation_id`. Otherwise it is a new UUID. The observability package is an optional peer, not a hard dependency.

**v0.7.0 (DEV-1913):** every user-scoped method accepts an optional trailing `options` argument. `options.delegationJwt` (non-empty string) is sent as `X-Delegation-JWT` and takes precedence over the constructor `getDelegationJwt`; an empty or non-string value is ignored (falls back to the constructor resolver, else the call fails closed). Without `options` behaviour is unchanged from v0.6.0. Never log the token.

```js
// per-request delegation token (the caller's own), no constructor resolver needed
const members = await client.listOrganizationMembers(userSubject, orgId, {
  delegationJwt: req.headers['x-delegation-jwt'],
});
```

The forwarded delegation token must have been minted for this service's own api-key consumer: core-organizations-ms checks `payload.azp === productConsumer` (s2s-auth.js:126-131) and rejects tokens issued for another consumer.

`userSubject` must be non-empty. With a falsy `userSubject` the client emits no `X-Delegation-JWT`, even when `options.delegationJwt` is set, and core-organizations-ms answers 401 `auth.delegation_missing`.

Other accepted per-call options: `options.timeoutMs` (request timeout in ms, default is the constructor `timeoutMs`) and `options.maxRetries` (default is the constructor `maxRetries`). `createOrganizationApiKey` and `rotateOrganizationApiKey` always stay no-retry: a caller `maxRetries` is ignored there. `createOrganization` and `createOrganizationInvite` take `options.idempotencyKey` (DEV-2838): it is sent as `Idempotency-Key`, and only then are they retried.

## Methods

Method name = Core OpenAPI `operationId`, with these exceptions: `listUserOrganizations` calls `listOwnOrganizations`; `isActiveOrganizationMember` and `checkOrganizationPermission` call `checkMembership`. Routes are relative to `{baseUrl}/api/v1/internal`. Every call sends the product `api-key`. User-scoped methods also send `X-Delegation-JWT` from `getDelegationJwt({ userSubject })` or per-call `options.delegationJwt`; `userSubject` only selects the token and is not sent. Methods resolve with Core's JSON body as is; HTTP failures reject with `CoreOrganizationsError`.

| Method | Route | Notes |
|--------|-------|-------|
| `listUserOrganizations(userSubject, options?)` | `GET /organizations` | the delegation `sub` is the caller; v0.11.0+ (older versions call `/users/{userSubject}/organizations`, which Core removed) |
| `createOrganization(userSubject, body, options?)` | `POST /organizations` | |
| `getOrganization(userSubject, orgId, options?)` | `GET /organizations/{orgId}` | |
| `updateOrganization(userSubject, orgId, body, options?)` | `PATCH /organizations/{orgId}` | |
| `archiveOrganization(userSubject, orgId, options?)` | `POST /organizations/{orgId}/archive` | |
| `listOrganizationMembers(userSubject, orgId, options?)` | `GET /organizations/{orgId}/members` | |
| `updateOrganizationMember(userSubject, orgId, memberUserSubject, body, options?)` | `PATCH /organizations/{orgId}/members/{memberUserSubject}` | |
| `getOrganizationMembership(userSubject, orgId, memberUserSubject, options?)` | `GET /organizations/{orgId}/memberships/{memberUserSubject}` | |
| `authorizeOrganizationAction(userSubject, orgId, body, options?)` | `POST /organizations/{orgId}/authorize` | |
| `listOrganizationInvites(userSubject, orgId, options?)` | `GET /organizations/{orgId}/invites` | |
| `createOrganizationInvite(userSubject, orgId, body, options?)` | `POST /organizations/{orgId}/invites` | |
| `revokeOrganizationInvite(userSubject, orgId, inviteId, options?)` | `POST /organizations/{orgId}/invites/{inviteId}/revoke` | |
| `previewInvite(token)` | `GET /invites/{token}` | no delegation header |
| `acceptInvite(userSubject, token, options?)` | `POST /invites/{token}/accept` | |
| `listOrganizationApiKeys(userSubject, orgId, options?)` | `GET /organizations/{orgId}/api-keys` | → `{ items }`, newest first, revoked included |
| `createOrganizationApiKey(userSubject, orgId, body, options?)` | `POST /organizations/{orgId}/api-keys` | body `{ name, scopes, expiresAt }` → key + `fullKey`; never retried |
| `renameOrganizationApiKey(userSubject, orgId, keyId, body, options?)` | `PATCH /organizations/{orgId}/api-keys/{keyId}` | body `{ name }` → key |
| `rotateOrganizationApiKey(userSubject, orgId, keyId, body, options?)` | `POST /organizations/{orgId}/api-keys/{keyId}/rotate` | body `{ expiresAt }` → key + `fullKey`; never retried |
| `revokeOrganizationApiKey(userSubject, orgId, keyId, options?)` | `POST /organizations/{orgId}/api-keys/{keyId}/revoke` | → key |
| `introspectApiKey(presentedKey)` | `POST /api-keys/introspect` | body `{ apiKey }` → `{ keyId, organizationId, name, prefix, scopes, expiresAt, status }`; no delegation header |
| `isActiveOrganizationMember(organizationId, userSubject, options?)` | `GET /organizations/{organizationId}/members/{userSubject}/membership` | → strict `boolean`; no delegation / subject header; `arbitrator` consumer |
| `checkOrganizationPermission(organizationId, userSubject, permission, options?)` | `GET /organizations/{organizationId}/members/{userSubject}/membership?permission=` | → `{ active, allowed }` (both strict booleans); no delegation / subject header; `arbitrator` consumer |
| `listAdminOrganizations({ q, limit, cursor })` | `GET /admin/organizations` | → `{ items, nextCursor }`; no delegation header; `admin` consumer |

A key is `{ id, name, prefix, scopes, expiresAt, revokedAt, createdAt, createdBySubject, lastUsedAt, status }`, with `status` one of `active`, `expired`, `revoked`.

## Organization API keys

- `createOrganization` and `createOrganizationInvite` are **retried only with `options.idempotencyKey`** (DEV-2838). Core answers a repeat of the key with what the first call created (an invite with a fresh token). Without the key they are sent once: a retry after a lost response would create a second organization (with the caller as OWNER) or a second live invite. Generate one key per user intent (for example per form submit) and reuse it for every retry of that intent.
- `createOrganizationApiKey` and `rotateOrganizationApiKey` are **never retried**, whatever the instance `maxRetries`: each successful call mints a new secret, and a retry after a lost response could mint a second one nobody sees. A timeout does not prove the call failed — re-read `listOrganizationApiKeys` before trying again. All other methods keep the instance retry policy.
- `introspectApiKey(presentedKey)` sends **no** `X-Delegation-JWT` and is meant for the `partners` consumer. The presented key travels only in the request body (`{ apiKey }`), never in the path or query, which end up in error messages and retry logs. On success Core returns the key with `status: "active"`.
- `isActiveOrganizationMember(organizationId, userSubject, options?)` is the S2S membership check for the `arbitrator` consumer key. It sends **no** `X-Delegation-JWT` and no `X-User-Subject` (even if the constructor has `getDelegationJwt`); `timeoutMs` / `maxRetries` are honoured and GET retries on 429/5xx. Both arguments are `encodeURIComponent`-encoded; an empty or non-string argument throws a `CoreOrganizationsError` (400) before any HTTP call. Core wraps this route in a `{ data }` envelope (other routes return a bare body). The result is a strict boolean: `true` only for `{ data: { active: true } }`, `false` only for `{ data: { active: false } }` (non-member, unknown or archived org). Any other body throws `CoreOrganizationsError` (`statusCode` 502, `meta.malformedResponse: true`), as do 400/401/403/5xx. **Treat every thrown error as "deny"** (fail closed), never as `false`-and-continue or `true`.

  ```js
  try {
    const allowed = await client.isActiveOrganizationMember(organizationId, userSubject);
    if (!allowed) return deny();
  } catch (err) {
    return deny(); // fail closed on any error
  }
  ```
- `checkOrganizationPermission(organizationId, userSubject, permission, options?)` is `isActiveOrganizationMember` plus a permission check: same S2S auth (no `X-Delegation-JWT`, no `X-User-Subject`), same retry/`options` handling. `permission` (e.g. a Core permission code) is sent as the `?permission=` query and Core answers `{ data: { active, allowed } }`; the method returns `{ active, allowed }`. An empty or non-string `organizationId` / `userSubject` / `permission` throws `CoreOrganizationsError` (400, `meta.noResponse: true`) before any HTTP call; a body without boolean `active` and boolean `allowed` throws 502 (`meta.malformedResponse: true`). Allow only when `active && allowed`, and **treat every thrown error as "deny"** (fail closed). Requires a Core version that supports the `permission` query (older Core ignores it and returns only `{ active }`, which this client rejects as malformed).
- `listAdminOrganizations({ q, limit, cursor })` sends **no** `X-Delegation-JWT` and is meant for the `admin` consumer (Platform Admin). Query params are optional; Core returns `{ items: [{ id, name, status, createdAt }], nextCursor }`.
- Introspect failures (`CoreOrganizationsError`):

  | `statusCode` | `meta.coreCode` | `errors` | Meaning |
  |---|---|---|---|
  | 401 | `UNAUTHORIZED` | `['api_key.invalid']` | Unknown, malformed or revoked key, or its organization is archived (not distinguished). |
  | 401 | `API_KEY_EXPIRED` | `['api_key.expired']` | Key exists but `expiresAt` has passed. |
  | 401 | `UNAUTHORIZED` | no `api_key.*` marker | The **caller's own** product `api-key` was rejected by Core (misconfiguration), not the presented key. |
  | 403 | `FORBIDDEN` | | The product `api-key` belongs to a consumer other than `partners`. |
  | 400 | `VALIDATION_FAILED` | | `apiKey` missing, empty or not a string. |

  Treat a 401 without an `api_key.*` marker, and any 403, as a dependency failure on your side, never as "the integrator's key is bad".
- `fullKey` (create and rotate responses only) is the plaintext secret, returned once. **Never log it**, nor a presented key or the `api-key` header — log `id` / `keyId` and `prefix` only.

## Consumer config (ENV-STD)

Wire the client from host `appConfig` only (stand + secrets). Constructor defaults (`timeoutMs` 30000, `maxRetries` 2, `retryBaseDelayMs` 250) apply when the host omits those fields — bake contour values into stand; do **not** paper over missing stand with `process.env.X || <literal>`.

| Constructor arg | Class | Host source |
|-----------------|-------|-------------|
| `baseUrl` | STAND | Contour stand bare origin. If the host still names a single env/stand key, use **`CORE_ORGANIZATIONS_API_ENDPOINT`** (canonical product name). Map stand `coreOrganizations.endpoint` / that env into `baseUrl`. |
| `apiKey` | SECRET | Infisical via `secrets.js` / `getSecrets()` (per-consumer `api-key` header; often `CORE_ORGANIZATIONS_API_KEY`) |
| `timeoutMs` / `maxRetries` / `retryBaseDelayMs` | STAND | Contour stand (optional; otherwise constructor defaults) |
| `getDelegationJwt` | — | Host composition (not env) |

Do **not** dual-read `CORE_ORGANIZATIONS_BASE_URL` alongside `CORE_ORGANIZATIONS_API_ENDPOINT` in new consumer code — one stand field / one key, mapped to constructor `baseUrl`.

## Contract

OpenAPI: `core-organizations-ms/docs/openapi/internal-api.openapi.yaml`

Cross-product: `core/core-docs/contracts/core-organizations-consumers.md`

## Develop

```bash
npm install
npm test
npm run ci:check
```
