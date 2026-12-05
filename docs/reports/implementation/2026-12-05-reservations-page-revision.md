# Reservations Page Revision — Implementation Report

- **Date:** 2026-12-05
- **Plan:** [reservations-page-revision-plan.md](../../plans/active/reservations-page-revision-plan.md)
- **Analysis:** [2026-12-05-reservations-page-assessment-and-revision.md](../../analysis/2026-12-05-reservations-page-assessment-and-revision.md)

## Implemented Changes

### Backend
- **[`backend/src/services/reservation-service.ts`](../../../backend/src/services/reservation-service.ts)**
  - Added `RESERVATION_LIST_SELECT` and `enrichReservationDto()` to project `booking_code`, `booking_source`, `booking_channel`, `source_type` (`"ota" | "direct"`), and `is_vip` onto reservation responses without leaking `reservation_external_refs` raw IDs or provider payloads.
  - Added `generateDirectBookingCode()` producing unique `DIR-YYMMDD-XXXX` codes stored in `reservation_external_refs.confirmation_code` under canonical `direct` / `direct-sales` channel/account.
  - Implemented `createReservation()` with direct sales channel support (`direct`, `walk_in`, `phone`, `zalo`, `corporate`, `other`), optional custom `booking_code` override (`409` on duplicate), active-room overlap hard block (`409`), `reservation_room_allocations` creation, and automatic folio opening for `checked_in` walk-ins.
  - Implemented `updateReservation()` (`PATCH /api/reservations/:id`) supporting unified partial updates across stay dates, property/room assignment (with room locking, `409` overlap checks, and allocation sync), guest details, notes, VIP flag, direct booking code/channel (rejected with `400` on OTA records), and all 7 statuses (`checked_out -> cancelled/no_show` blocked with `409`; `checked_in` ensures folio; `checked_out` finalizes open folio and emits `checkout.completed`).
- **[`backend/src/index.ts`](../../../backend/src/index.ts)**
  - Updated `GET /api/reservations`, `GET /api/reservations/:id`, and `POST /api/reservations` to use `reservation-service.ts`, and added `PATCH /api/reservations/:id`.

### Frontend
- **[`frontend/src/types/database.ts`](../../../frontend/src/types/database.ts)**, **[`frontend/src/lib/repositories/types.ts`](../../../frontend/src/lib/repositories/types.ts)**, **[`frontend/src/lib/repositories/rest-repositories.ts`](../../../frontend/src/lib/repositories/rest-repositories.ts)**, **[`frontend/src/hooks/use-dashboard-data.ts`](../../../frontend/src/hooks/use-dashboard-data.ts)**
  - Added `DirectBookingChannel`, `ReservationSourceType`, enriched `Reservation` / `ReservationCreateInput` fields, `ReservationUpdateInput`, and `ReservationRepository.update()`.
  - Updated `toDashboardGuest()` to prefer `booking_source` and `is_vip` when present.
- **[`frontend/src/components/reservations/reservation-helpers.ts`](../../../frontend/src/components/reservations/reservation-helpers.ts)**
  - Added status badges/labels for all 7 canonical `ReservationStatus` values, direct channel options, night calculation, token stripping, and error parsing.
- **[`frontend/src/components/reservations/reservation-editor-sheet.tsx`](../../../frontend/src/components/reservations/reservation-editor-sheet.tsx)**
  - Built the right-hand slide-over `Sheet` unified reservation inspector & editor with sticky status action bar (*Check In* / *Check Out* CTA + 7-status selector with confirmation for `cancelled`/`no_show`), OTA read-only reference notice, unified form sections (Stay & Room, Guest Info, Booking Source & Reference with code generator for direct bookings, Guest & Operational Notes), dirty-state tracking, Tax Invoice export, and `PATCH` save with `sonner` toast feedback.
- **[`frontend/src/components/reservations/reservations-page.tsx`](../../../frontend/src/components/reservations/reservations-page.tsx)**
  - Migrated the table from legacy `Guest` to canonical `Reservation` rows.
  - Fixed KPIs to use Vietnam today (`useVietnamClock()`) for `Arriving Today` and `Departing Today`.
  - Added operational preset tabs (`All`, `Arriving Today`, `In-House`, `Departing Today`, `Upcoming`, `Cancelled / No-Show`), multi-field search (booking code, guest name, phone, email, room number), source filter (`OTA` / `Direct`), inline row status dropdown with destructive-status confirmation, click-to-copy booking codes, row-click editor sheet, and upgraded New Reservation dialog (direct channel, optional booking code, initial status, VIP switch, property-change room reset, and query invalidation).

## Verification Results
- **Backend TypeScript (`backend/`: `npx tsc --noEmit`):** Passed (exit code 0).
- **Backend Vitest (`backend/`: `npm test`):** Passed — 50 test files, 434 tests passed, including `backend/test/reservation-service.test.ts` (7 tests).
- **Frontend TypeScript (`npm run typecheck`):** Passed (exit code 0).
- **Frontend Vitest (`frontend/src/test/reservations-page.test.tsx`):** Passed — 3/3 tests passed.
- **Frontend Full Suite (`frontend/`: `npx vitest run --maxWorkers=2`):** 22/23 files (78/79 tests) passed; `src/components/otas/ota-mapping-page.test.tsx` timed out on 1 test under suite concurrency (5564ms vs 5000ms) and passed 4/4 tests when re-run in isolation (`npx vitest run src/components/otas/ota-mapping-page.test.tsx`).
