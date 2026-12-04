# Ingestion Pipeline Guide

## OVERVIEW
Multi-source CSV/XLSX/JSON/Google Sheets/Gmail/folder-watch ingestion, normalization, and dead-letter recovery (`backend/src/ingest/`).

## STRUCTURE
- `routes.ts`, `extension-routes.ts`, `pipeline-run-route.ts`, `google-sheets-route.ts` — thin HTTP handlers (`requireIngestOperatorSession` or `/api/sync/v1` scoped).
- `contracts.ts`, `parser.ts`, `normalizer.ts`, `pipeline.ts`, `lib/listing-resolution.ts` — `ingestFileContract`, `KNOWN_PREFIXES` (`LL`, `TheO`/`TO`, `MH`, `CC`, `TC`, `23`, `TA`, `Ruby`), Excel/DD-MM-YYYY date parsing.
- `services/` (`listings.ts`, `reservations.ts`, `json.ts`, `seed-builtin.ts`, `email.ts`, `sheets.ts`, `sheets-one.ts`, `sync-options.ts`) + `watchers/folder.ts`.

## CONVENTIONS
- `dryRun` is mandatory on ingest endpoints (boolean on extension JSON; boolean/string on multipart/pipeline); reject missing or invalid values.
- Normalize before writing; parser ambiguity or missing confirmation codes (`^REV_/i`) must skip or dead-letter via `provider_reservation_import_rows` / `sync_dead_letters`, never auto-create rooms/properties.
- Reject unsafe-integer numeric IDs (`!Number.isSafeInteger`) in `extension-routes.ts` to prevent 64-bit Airbnb ID truncation; require `allowComposite` opt-in for composite rooms in `parser.ts`.
- Use `watched_files.target_kind` for folder-watch routing (never infer from filename prefixes); serialize JSON/file ingest with advisory lock `'airbnb:<sourceAccount>'`.
- Keep `routes.ts` thin: request validation, upload parsing (`multer`), service dispatch, response status.

## ANTI-PATTERNS & GOTCHAS
- **Do NOT** overwrite `primary_room_id`, allocations, `operational_notes`, or protected statuses (`checked_in`, `check_out_pending`, `checked_out`) when re-ingesting reservations; `replaceMode` on reservations must stay blocked (`409 REPLACE_MODE_UNSUPPORTED`).
- **Do NOT** use `M_MANAGEMENT_WATCH_DIR` (deprecated alias); use `M_MANAGEMENT_IMPORT_ROOT`.
- **Do NOT** enable `M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=true` outside trusted seed flows.
- **Note**: `services/email.ts` and `services/seed-builtin.ts` instantiate `new PrismaClient()` directly—prefer `src/lib/prisma.ts` for Azure `sanitizeDatabaseUrl()` behavior. `sheets.ts` (`google-sheets-direct`) vs `sheets-one.ts` (`withone`) are switched by `INGEST_SHEETS_PROVIDER`.
