# Backend Subsystem Guide

## OVERVIEW
Express 4 + Prisma 6 + TypeScript (`NodeNext`, `outDir: "./dist"`) API server (`m-management-backend`) serving REST APIs, SPA fallback (`../../dist`), ingestion, and integrations.

## WHERE TO LOOK
| Area | Location | Notes |
|---|---|---|
| Bootstrap & core CRUD | `src/index.ts`, `src/room-status.ts` | Mounts `/api/sync/v1` first, global CORS/JSON, routers, ~22 inline routes |
| Feature routers & services | `src/routes/`, `src/services/` | Domain CRUD/transactions (`tenants`, `folios`, `check-in-out`, `guest-requests`, `ota-*`, `inventory-*`) |
| Tax export & dashboard | `src/tax-export/`, `src/dashboard/` | Checkout preview/run/XLSX + occupancy series (`Asia/Ho_Chi_Minh`) |
| Source-of-truth & Prisma | `src/lib/rooms-source-of-truth.ts`, `listings-source-of-truth.ts`, `dynamic-room-titles.ts`, `prisma.ts` | 43-room SoT, listing drift, advisory title locks |
| Scripts & tests | `scripts/`, `test/` | SoT/seed/diagnostic CLIs; Vitest (`forks`) + `node:test` shim |

## CONVENTIONS
- `src/index.ts` owns core DTO shapes; use typed request parsing and explicit validation before reading query/body values.
- Use `prisma` from `src/lib/prisma.ts` (`sanitizeDatabaseUrl` strips `sslcert`/`sslrootcert`/`sslkey` for Azure PG); note `scripts/` instantiate `PrismaClient` directly.
- Coordinate room/title/account mutations with `pg_advisory_xact_lock` in `ReadCommitted` transactions (`lockDynamicTitleMutation` before room/table locks; sort room IDs before `FOR UPDATE`).
- `routes/*.ts` use `.js` relative import extensions (`NodeNext`); `services/` return typed results/errors and emit post-commit events via `operationsEvents`.

## ANTI-PATTERNS & GOTCHAS
- **Do NOT** mount global middleware before `/api/sync/v1` in `src/index.ts`, or register `/api/one/webhook` after global `express.json()` without preserving raw body bytes for HMAC.
- **Do NOT** return passcodes, raw credential JSON, or unmasked `id_document_number` in public/list DTOs (`tenant-service.ts` masks to last 3 chars).
- **Do NOT** hardcode production origins; configure via `ALLOWED_ORIGINS` (`ALLOW_DEV_TUNNELS` non-prod only).
- **Script safety**: `seed-rooms-sot.ts` and `merge-surplus-rooms.ts` hard-refuse `--apply`; `seed-listings-sot.ts` requires `JM_LISTINGS_SOT_AZURE_OK=1` on Azure; `verify-ingestion:disposable` requires Windows Docker Desktop (`npipe:////./pipe/dockerDesktopLinuxEngine`).
- **Tests**: `backend/vitest.config.ts` aliases `node:test` -> `test/node-test-shim.ts` and mocks `PrismaClient` by default (`backend/test/setup.ts`). Keep `backend/server.py` until Hostinger usage is retired.

## COMMANDS
```bash
npm run typecheck && npm run build && npm test
npm run verify-ingestion                     # Isolated dry-run check (PORT=0)
```
