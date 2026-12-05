# Reservations Page Revision Implementation Plan

- **Date:** 2026-12-05
- **Status:** Approved / In Progress
- **Source Analysis:** [2026-12-05-reservations-page-assessment-and-revision.md](../../analysis/2026-12-05-reservations-page-assessment-and-revision.md)

## Approved Decisions
1. **Direct Booking Code Format:** Auto-generate `DIR-YYMMDD-XXXX` (Vietnam business date `YYMMDD` + 4 unambiguous uppercase alphanumeric characters excluding `0/O/1/I`), stored in `reservation_external_refs.confirmation_code` under canonical `direct` / `direct-sales` channel/account. Operators may also supply a custom external reference code.
2. **Room Overlap Policy:** Hard block (`409` Conflict) when assigning a room whose `[check_in_date, check_out_date)` overlaps any active reservation (`status NOT IN ('cancelled', 'no_show', 'checked_out')`).
3. **Status Transitions:** Operators can update across all 7 canonical statuses (`pending`, `check_in_pending`, `checked_in`, `check_out_pending`, `checked_out`, `cancelled`, `no_show`), with UI confirmation for `cancelled`/`no_show`, blocking `checked_out -> cancelled/no_show` (`409`), ensuring a folio on `checked_in`, and finalizing any open folio + emitting `checkout.completed` on `checked_out`.

## Implementation Scope
1. **Backend Service & Routes**
   - Add `backend/src/services/reservation-service.ts` (`createReservation`, `updateReservation`, `enrichReservationDto`, `RESERVATION_LIST_SELECT`, overlap checks, direct booking code generation & `reservation_external_refs` management).
   - Update `backend/src/index.ts` (`GET /api/reservations`, `GET /api/reservations/:id`, `POST /api/reservations`, and add `PATCH /api/reservations/:id`).
2. **Frontend Types, Repository & Compatibility Mapper**
   - Update `frontend/src/types/database.ts`, `frontend/src/lib/repositories/types.ts`, `frontend/src/lib/repositories/rest-repositories.ts`, and `frontend/src/hooks/use-dashboard-data.ts`.
3. **Frontend Reservations Page & Unified Editor Sheet**
   - Add `frontend/src/components/reservations/reservation-helpers.ts` and `frontend/src/components/reservations/reservation-editor-sheet.tsx`.
   - Upgrade `frontend/src/components/reservations/reservations-page.tsx` to canonical `Reservation` rows, Vietnam-time KPIs, operational preset tabs, expanded search, inline status controls, row-click unified editor sheet, upgraded creation dialog, and toast error/success feedback.
4. **Verification**
   - Add `backend/test/reservation-service.test.ts` and `frontend/src/test/reservations-page.test.tsx`.
   - Run backend and frontend TypeScript checks and Vitest suites.
