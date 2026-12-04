# Prisma Schema Guide

## OVERVIEW
Canonical Azure PostgreSQL schema (`schema.prisma`, 8 enums) and 23 additive migrations (`migrations/`, `migration_lock.toml` = `postgresql`).

## CONVENTIONS
- Edit `schema.prisma` first and pair every schema change with a migration under `migrations/`; run `npm run db:generate`, `db:validate`, and `db:verify:migration` from `backend/`.
- Keep migrations strictly additive during the REST/Prisma/Azure transition; wrap hand-authored enums in `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type ...) THEN CREATE TYPE ...; END IF; END $$;`.
- Preserve `pgcrypto` and `set_updated_at_timestamp()` from `20260502000000_init_track_b`; use `CHECK` constraints, triggers, and pre-flight duplicate checks (raise exceptions rather than silent deletes).
- `DigiCertGlobalRootG2.crt` provides the Azure PG root cert alongside `DATABASE_URL` (`?sslmode=require`) and `SHADOW_DATABASE_URL`.

## ANTI-PATTERNS
- **Do NOT** use Supabase RLS/role syntax (`TO anon`, `TO authenticated`, `TO service_role`, `ENABLE ROW LEVEL SECURITY`); `scripts/verify-azure-migration.mjs` fails CI on any match.
- **Do NOT** drop `guests`, `stay_registrations`, `legacy_guest_reservation_backfills`, or provider import tables without an explicit approved plan.
- **Do NOT** edit an already-applied migration to hide drift (use a new migration; `20260531120000` documents prior `db push` drift cleanup).
- **Do NOT** silently delete bookings/external refs or drop unrecognized legacy `room_type` strings (`inventory_bind_legacy_room_type` preserves them).
