# Provider Integrations Guide

## OVERVIEW
Isolated third-party HTTP adapters (`WithOneProviderConnector`, WithOne AuthKit/passthrough/webhooks, Google Drive/Gmail/Sheets clients, and OTA email parsers).

## STRUCTURE
- `provider-connector.ts` — `WithOneProviderConnector` + OTA email parser registry (`airbnbParser`, `bookingComParser`, `agodaParser`, `genericParser`).
- `one/` — `client.ts` (`passthrough`, `OneApiError`, `OneConfigError`), `auth-token.ts` (`issueAuthKitToken`), `connections.ts`, `webhooks.ts` (`verifyWebhook`, `applyWebhookEvent`).
- `one/google/` — `drive.ts` (`listSpreadsheetsInFolder`, `createFolder`), `gmail.ts` (`listMessages`, `getMessage`, `getAttachment`), `sheets.ts` (`fetchSheetValues`).

## CONVENTIONS
- All third-party HTTP calls (`withone.*`, `googleapis.com`) belong here; ingestion and tax-export services consume typed `provider-connector.ts` methods, never raw `fetch`.
- Read WithOne credentials through `one/auth-token.ts`; never read `process.env` directly inside `one/google/*`.
- Validate untrusted provider responses before returning to normalizers; surface errors with provider name + endpoint context.
- Persist raw payloads, raw statuses, and external IDs only at provider edge tables, never into core booking columns.

## ANTI-PATTERNS
- **Do NOT** call `fetch` to `withone.*` or `googleapis.com` outside this directory, or bypass `provider-connector.ts` from ingestion services.
- **Do NOT** add Prisma writes inside `integrations/` (integrations return data, services persist it; `one/webhooks.ts` `applyWebhookEvent` is the sole existing webhook-connection exception).
- **Do NOT** log raw tokens, refresh tokens, OAuth codes, or full webhook payloads; do not persist full raw email bodies in DB (message IDs only).
