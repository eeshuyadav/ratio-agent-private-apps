# publisher

Publishes a built app **privately to one merchant** through the GoKwik developer ecosystem API
(`os-devecosystem`, "Agent Ecosystem API"). A private app has an allowlist of merchants and its uploads are
auto-approved and auto-published, so there is no review queue and no admin approval.

TypeScript on Node 24 type stripping. No runtime dependencies.

```bash
npm install
npm test
npm run typecheck
npm run publish:dry -- --slug banner --mid 19g6jle2d5p3 --webhooks orders/create,app/uninstalled
```

The dry run prints the planned calls and sends nothing. `npm run publish:live` publishes with the service account.
When `RUNTIME_INTERNAL_KEY` is set, the app credentials go to the Platform API (`PlatformSecretSink`, at
`RUNTIME_PLATFORM_URL`, default `http://127.0.0.1:4100`); otherwise they stay in memory. The builder backend runs
its own live publishes.

## Flow

`publishPrivate(input, deps)` in `src/pipeline.ts`:

| Step | Calls | Skipped when |
|---|---|---|
| validate | none. Checks: `prod` needs `allowProd: true`; slug, mid and semver; https gateway and redirect URI; webhook topics are on the known list; the zip has `index.html` at its root, no `dist/` wrapper, no unsafe paths, at most 50 MB | never |
| app | `GET /applications/developer/:developerId?search=<name>`, then `POST /applications` with `appType:'private'`, `merchantIds:[mid]`, `appKind:'embedded'` | the state store already has the app for `(environment, slug, mid)` |
| whitelist | `GET /applications/:id/private-merchants`, then `POST` it with `{merchantIds:[mid]}` if the mid is missing | done for this release |
| manifest | `POST /applications/:id/manifest/validate` | no `ecosystemManifest` given |
| upload | `GET /applications/:id/versions` (adopt a version a crash left behind, compared by `buildChecksum`), then `POST /applications/:id/upload-build` multipart `buildZip`, `version`, `changelog` | version id already recorded |
| confirm | `GET /applications/versions/:versionId` polled until `published` | already confirmed |
| promote | `POST /applications/:id/versions/:vid/promote`, then `GET /applications/:id/promotions/:promotionId` | `promote: false`. A 4xx from promote is logged and makes `needsMerchantUpdate` true; it does not fail the publish |
| webhooks | `GET /app-webhooks/developer/:id`, then `POST .../bulk` with only the topics not yet registered to `<gatewayBaseUrl>/<slug>/webhook` | already done |
| credentials | `GET /applications/:id/credentials`, handed straight to `SecretSink.putAppCredentials` | the app's credentials are already in the sink |

It returns `{appId, versionId, version, installed, needsMerchantUpdate}`:
- `installed` is `install_count > 0` from the promotion progress; false when promote was skipped or refused.
- `needsMerchantUpdate` is false for the first version. For later versions it is true when promote was not
  accepted, when progress shows `pending_reauth` or `failed` installs, or when the scopes changed.

### Idempotency

The state store (`StateStore`: `MemoryStateStore`, `FileStateStore`) holds two records, and neither holds a
secret:
- a release record keyed by `releaseHash`, with one flag per finished step;
- an app record keyed by `environment:slug:mid`, with the app id, name, published versions, scopes and whether
  the credentials reached the sink.

A finished release returns its stored result and makes no call. A `releaseHash` reused for another app, version
or zip is refused. A crash between a server write and the state write is covered like this:
- the app is found again by its exact name (default `<slug>-<mid>`), so the developer id must be known, from
  `deps.developerId` or the service account signin;
- the version is adopted when its checksum matches;
- the whitelist and webhook steps diff before they write;
- a repeated promote of the same version is safe (it reconverges, per the code).

The test suite crashes the run at every request, both before and after the request reaches the server, and
checks that a re-run ends with one app, one version, one allowlist entry, no duplicate webhooks and stored
credentials.

### Secrets

- Auth values sit in private fields. `toJSON` and `inspect` print `[redacted]`, and only method, path, status and
  duration are logged.
- Error messages pass through `redact()`, which removes the auth values, JWTs, `Bearer` values and
  `secret=`/`token=` pairs.
- The client secret goes from the credentials response to the `SecretSink` and nowhere else. It never reaches
  the result, the state, the logs or an error.

## Auth

| Mode | Use | Sends |
|---|---|---|
| `new ServiceAccountAuth({baseUrl, source})` | interim, sandbox | `Authorization: Bearer <developer JWT>` from `POST /developers/signin`, plus `X-Agency-Id` |
| `bearerAuth({token, agencyId?})` | a machine token, or a developer JWT obtained elsewhere | `Authorization: Bearer` |
| `developerCookieAuth({cookie, agencyId?})` | parity with the portal (`dev_token` cookie plus `X-Agency-Id`, as the publish skill does in the browser) | `Cookie`, `X-Agency-Id` |

### Service account (interim, sandbox only)

This is a stopgap for sandbox. **Prod should use a machine token issued by the ecosystem team**, passed in
through `bearerAuth`.

The account must be a dedicated **"Ratio App Builder"** developer account, owned by us. Never use a merchant's
login or a person's own developer login.

- `ServiceAccountAuth` reads `{email, password}` from a `SecretSource` only when it needs to sign in:
  `envSecretSource()` (`RATIO_BUILDER_DEV_EMAIL`, `RATIO_BUILDER_DEV_PASSWORD`), `fileSecretSource(path)` (JSON),
  and Vault later. The login is never stored on the object, logged, or put in an error.
- It calls `POST /developers/signin {email, password}`. The response is a bare `LoginResponseDto`
  `{accessToken, developer}`, not wrapped in `{success, data}`.
- It caches the JWT until 60 s before `exp`, read from the payload without verifying the signature. With no
  `exp` it keeps the token for 15 minutes.
- Calls made at the same moment share one signin.
- On a 401 the client signs in again once and retries. A second 401 throws `ServiceAccountAuthError` with code
  `unauthorized`. A refused login throws code `invalid_credentials`. The other codes are `missing_credentials`,
  `rate_limited` and `signin_failed`.
- `developerId()` comes from `developer.id` in the signin response. The pipeline uses it for the by-developer
  lookup.
- `X-Agency-Id` comes from `agencyId` in the config if given, else `developer.agency.id` from the signin. Our
  endpoints do not need it, per the code study: `AgencyAppPermissionGuard` takes the agency from the app row,
  and only the agency-member routes read the header. It is sent anyway, to match the portal.
- Signin is rate limited to 5 per minute per IP and 20 per hour per email (code study,
  `developers.controller.ts`). Reuse one `ServiceAccountAuth` per process.
- The account must be an individual developer or an **agency admin**. `private-merchants` add and remove, and
  `rotate-secret`, are admin-only for agency members.

## Endpoints and how each fact was verified

Base: `<ecosystem>/api/v1`.
- Sandbox developer API: `https://api-dev.ratio.store/sandbox/aes/api/v1`. Past sessions and the publish skill
  used it live.
- Prod: `https://api.ratio.store/aes/api/v1`. The prod publish skill saw it in the page, but a direct fetch from
  the page failed, so it is unverified.

Sources:
- **S**: OpenAPI spec (`/api/docs-json`, 320 paths).
- **C**: code study of `os-devecosystem` at `3b8f156`.
- **P**: past sessions or the `ratio-app-publish-zip` and `ratio-app-e2e` skills, which recorded live runs.

| Endpoint | Client method | Verified | Notes |
|---|---|---|---|
| `POST /developers/signin` | `ServiceAccountAuth` | S, C | bare `{accessToken, developer}`; cookie also set |
| `POST /applications` | `createApplication` | S, C | Code uses `CreateAppFromPortalDto`: `name` 3-100, `description` 10-5000, `categoryIds` (slugs or UUIDs, at least one), optional `redirectUri`, `scopeIds`, `appType`, `merchantIds`, `appKind`. The spec shows `CreateApplicationDto`, which requires `developerId` and `redirectUri`; the controller sets `developerId` from the token. Response strips `clientSecret` |
| `GET /applications/developer/:developerId` | `getApplicationsByDeveloper` | S, C | The spec says `data` is an array. The code returns `{applications[{id,name,status,appKind,updatedAt,version}], total, page, totalPages}`, with no `slug` or `appType`. The client accepts both, and treats 404 as empty. 403 if the id is not the caller |
| `GET/POST /applications/:id/private-merchants`, `DELETE .../:merchantId` | `listPrivateMerchants`, `addPrivateMerchants`, `removePrivateMerchant` | S, C | Add returns `{added, total}`. It ignores ids already on the list, and returns 404 `Merchant not found: <ids>` for unknown merchants |
| `POST /applications/:id/upload-build` | `uploadBuild` | S, C, P | Multipart `buildZip`, `version`, `changelog`. A version that already exists returns 400 `Version x already exists`. A private app is published inside this call. 201 returns `data.id` (version id) and `data.version` (P) |
| `GET /applications/:id/versions` | `listVersions` | S, C | Code returns `{id, version, track, status, isActiveStable, changelog, createdAt, scopes[]}`, sorted by semver. The portal route `/developer/apps/:id/versions` uses `versionNumber` and a bare array (P); it is not used here |
| `GET /applications/versions/:versionId` | `getVersion` | S, C | `status`, `buildChecksum` (`sha256:...` per the spec example; the adopt check tolerates its absence) |
| `POST /applications/:id/versions/:vid/promote` | `promoteVersion` | S, C | 202 `{promotionId}`. Target must be `track=stable` and `approved` or `published`. Re-promoting the active version is allowed |
| `GET /applications/:id/promotions/:promotionId` | `getPromotionProgress` | S, C | `{install_count, updated, pending_reauth, failed}` |
| `GET /applications/:id/credentials` | `getCredentials` | S, C, P | `{clientId (24 chars), clientSecret (40 chars)}` |
| `POST /applications/:id/rotate-secret` | `rotateSecret` | S, C | Admin-only. Takes effect at once: old session tokens stop verifying, and the webhook signing secret is resynced |
| `POST/GET /app-webhooks/developer/:id`, `POST .../bulk` | `createWebhook`, `listWebhooks`, `createWebhooksBulk` | S, C | Single body `{eventName, webhookUrl, customHeaders?}` (S and C agree; the code study's `defaultUrl` is the stored field). Bulk `{webhookUrl, eventNames[], name?}` returns `{created[], skipped[], errors[]}`. A duplicate (same event and URL) is skipped in bulk and is a 400 on single create. https only. List items carry `defaultUrl` |
| `POST /applications/:id/manifest/validate` | `validateManifest` | S, C | The spec has no body schema. The code takes the canonical manifest JSON and returns bare `{success, errors}` |

Facts from past sessions and skills (P):
- The zip holds the **contents** of the build folder (`index.html`, `assets/`), not the folder. Seen in several
  sessions, and in `starter/README.md`.
- The portal takes zips up to 50 MB.
- A merchant update answers 400 "requires additional permissions not yet granted" when a new version adds a
  scope; each store must re-authorize first (2026-12-03 session, `ratio-app-e2e` step 5b).
- The dashboard iframes `/apps/<appId>/<version>/index.html`, so the running version can be read from there.
- In July 2026 a QA build of the developer webhook route accepted a `secretKey`. Today's code signs with the app
  client secret (`X-GoKwik-Signature: t=<ts>,v1=<hex>` over `"<ts>.<body>"`), so no secret is sent.
- The redirect URI has so far been set in the portal app settings. Here it is set at create time; later changes
  would go through `POST /applications/submit` (C), which is not wired up.

Code study only (C):
- Private apps skip review (`PrivateAppAutoReviewService`).
- `PATCH /applications/:id/app-type` is broken: its service method does not exist. The pipeline always creates
  the app as private and never calls that route.
- The merchant needs `PATCH /merchants/apps/:appId/update`, or a developer promote, before an existing install
  moves to a new version.
- Session tokens are HS256 JWTs signed with the client secret (`iss=ratio-app-store`, `aud=clientId`,
  `dest=mid`). That is why the credentials go to the runtime: `PlatformSecretSink` stores them
  through `PUT /internal/apps/{slug}/credentials`, and the gateway reads them from the Platform API.

## Open questions

1. **First install of a private app.** What does the dashboard App Store show the allowlisted merchant? Does it
   list the app and install it without OAuth (`POST /merchants/apps/:id/install`), or does it run the consent
   and OAuth flow when a `redirectUri` is set? The UI code (os-merchant-app-store) was not read.
2. **Does promote update installed merchants?** The code fans out through the BullMQ `app-fanout` queue, and the
   progress counters suggest it does. It has not been seen live. Until then, `needsMerchantUpdate` trusts a 202
   and the progress counters.
3. **Is an auto-published private version on `track=stable`?** `track` defaults to `stable` in the entity, so
   promote should accept it. Not traced through the auto-review service.
4. **Is category `other` seeded on sandbox and prod?** It is the default `categoryIds`; pass `categoryIds` if not.
5. **Can `scopeIds` take scope codes?** The spec says UUIDs; the code study example uses codes. The pipeline
   passes `input.scopes` as given.
6. **Is the prod developer API base `https://api.ratio.store/aes/api/v1`?** Unverified, and prod needs a
   machine token anyway.
7. **Does `buildChecksum` equal the sha256 of the uploaded zip?** If the server hashes something else, the
   adopt-after-crash check would raise a false `version_conflict`. To be checked on the first sandbox run.

## How the builder backend calls it

`builder-backend` has a `Publisher` interface: `publish(r: PublishRequest): Promise<void>`, where `r` carries
`appId`, `taskId`, `version`, `versionHash` and `frozen`. `EcosystemPublisher` (`src/builder.ts`) has that
shape, so it can be passed as `publisher`.

```ts
import { EcosystemClient, EcosystemPublisher, FileStateStore, PlatformSecretSink, ServiceAccountAuth, envSecretSource, DEVELOPER_API } from '../publisher/src/index.ts';

const base = DEVELOPER_API.sandbox;
const auth = new ServiceAccountAuth({ baseUrl: base, source: envSecretSource() });
const publisher = new EcosystemPublisher({
  environment: 'sandbox',
  deps: {
    client: new EcosystemClient({ baseUrl: base, auth, logger }),
    state: new FileStateStore('/var/lib/builder/publisher'),
    secrets: new PlatformSecretSink({ platformUrl, internalKey }),
    gatewayBaseUrl: 'https://gateway.example',
  },
  resolve: async (r) => ({
    appSlug, merchantId, adminZipPath: `${r.frozen.path}/build/admin.zip`,
    scopes, webhooks, redirectUri,
  }),
  onPublished: async (r, res) => { /* emit install_ready on the first version, else done */ },
});
```

The backend must:
1. Build the admin zip (`npm run admin:zip`, `build/admin.zip`) inside the frozen tree before it calls
   `publish`. Point `adminZipPath` at that file. The publisher re-checks the layout.
2. Pass `versionHash` as `releaseHash`; `EcosystemPublisher` does this. A retried publish of the same card is
   then a no-op that returns the stored result.
3. Give a durable `StateStore` (file or DB) and a `SecretSink` that stores `clientId` and `clientSecret` for the
   runtime (`PlatformSecretSink`, which PUTs them to the Platform API). Never log what the sink receives.
4. Keep one `ServiceAccountAuth` per process, because of the signin rate limit.
5. Map the result to the contract:
   - first version (`publishedVersion` null): `install_ready {version}`. The `installUrl` is the dashboard app
     store page, still to be confirmed (open question 1);
   - otherwise `done`. When `needsMerchantUpdate` is true, tell the merchant to update the app under Merchant
     Apps.
6. Use `environment: 'prod'` only with `allowProd: true` and a machine token. Without the flag the pipeline
   refuses before any call.
7. Map `PublishError.code` and `ServiceAccountAuthError.code` to `problem` messages. `merchant_not_found`,
   `invalid_credentials`, `bad_zip` and `prod_not_allowed` are not retryable. A network `ecosystem_error` can be
   retried safely, because every step is idempotent.
