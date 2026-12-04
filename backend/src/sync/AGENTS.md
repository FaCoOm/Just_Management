# Extension Sync Boundary Guide

## OVERVIEW
Isolated Chrome extension bridge (`/api/sync/v1/*`) + operator browser-approval & encrypted OTA listing-profile endpoints (`backend/src/sync/`).

## STRUCTURE
- `auth.ts` — `readSyncConfig`, `syncBoundary`, `requireSyncScope`, `requireSyncAccount`, `createSyncRouter`, plus `requireIngestOperatorSession`.
- `routes.ts` — `registerSyncRoutes` (`/status`, `/operations`, `/reservations/lookup`, `/guest-requests`, and mounted ingest/approvals/profiles).
- `browser-approvals.ts` — `registerBrowserApprovalRoutes` & `createOperatorBrowserApprovalRouter` (bounded claim batching).
- `listing-profiles.ts` — `registerListingProfileRoutes` (AES-256-GCM credentials + canonical SHA-256 `contentHash`).

## CONVENTIONS
- Mount `registerSyncRoutes` **before** global `cors()`/`express.json()` in `src/index.ts` so `SYNC_EXTENSION_ORIGIN` (`chrome-extension://[a-p]{32}`) CORS, `Cache-Control: no-store`, and `X-Sync-Api-Key` (SHA-256 + `timingSafeEqual`) stay isolated.
- Fail closed (`503 SYNC_NOT_CONFIGURED`) if `SYNC_EXTENSION_ORIGIN` or `SYNC_API_KEYS` (`key` >= 32 chars, valid `SYNC_SCOPES`, non-wildcard `sourceAccounts`) is malformed.
- Encrypt `ota_profile_credentials` with `PROFILE_CREDENTIALS_ENCRYPTION_KEY` (AES-256-GCM, `profileId` as AAD, `PROFILE_CREDENTIALS_PREVIOUS_KEYS` rotation); gate reads/writes on `profiles:sensitive` scope.
- Use `ReadCommitted` transactions + `pg_advisory_xact_lock` on `'airbnb:<sourceAccount>'` for idempotent sync writes and `fitApprovalBatch` (`100`/listing, `500`/account, `512KB` cap).

## ANTI-PATTERNS & GOTCHAS
- **Do NOT** allow wildcard `*` in `sourceAccounts` or let unknown `/api/sync/*` paths fall through to unauthenticated routes.
- **Do NOT** trust client-supplied room/property/assignment fields in sync routes (derive from booking truth) or accept `keydetails|wifissid|wifipass` in non-sensitive profile payloads.
- **Do NOT** leak secrets (`password|passcode|api_key|access_token|secret|wifi_pass`) in `browser_approvals` proposals; repeated claims must never grant duplicate execution.
- **Note**: `requireIngestOperatorSession` in `auth.ts` duplicates `one_operator_session` cookie verification from `routes/one.ts` (keep identical until unified). `createOperatorBrowserApprovalRouter` mounts `registerBrowserApprovalRoutes` on `/api/operator` where only the first two endpoints carry `requireIngestOperatorSession`.
