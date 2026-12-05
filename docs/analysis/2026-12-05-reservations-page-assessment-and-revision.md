# Reservations Page Assessment & Revision Proposal

- **Date:** 2026-12-05
- **Scope:** Frontend (`/reservations`), REST repositories, and Express/Prisma reservation endpoints
- **Status:** Proposal awaiting decision

---

## 1. Assessment of the Current State

The current implementation ([`reservations-page.tsx`](../../frontend/src/components/reservations/reservations-page.tsx), backed by [`backend/src/index.ts`](../../backend/src/index.ts)) is a read-only compatibility table paired with a basic creation modal. It is not yet mature enough for daily front-desk operations due to six concrete gaps:

### 1.1 Missing Reservation ID / Booking Code & True Source
- `GET /api/reservations` (`backend/src/index.ts`) does **not** select `reservation_external_refs` (even though `GET /api/reservations/:id` includes it). As a result, OTA confirmation codes (such as Airbnb confirmation codes) are never returned to the reservations table.
- Direct/manual reservations receive no human-readable booking code at all—only an internal UUID and `"booking_source=Manual"` embedded in `operational_notes` (`reservations-page.tsx`).
- Because `toDashboardGuest()` (`frontend/src/hooks/use-dashboard-data.ts`) only parses `booking_source=` from `operational_notes`, OTA-ingested reservations display `"Reservation"` instead of their true channel (e.g., `"Airbnb"`).

### 1.2 Lossy Legacy View Model & Hidden Statuses
- `ReservationsPage` consumes `guests` (`reservations.map(toDashboardGuest)`) via `useReservationsPageData()` (`frontend/src/hooks/use-page-data.ts`) rather than canonical `Reservation` rows.
- `toCompatibilityStatus()` (`frontend/src/hooks/use-dashboard-data.ts`) collapses `cancelled` and `no_show` into `"Checked Out"`. Operators cannot distinguish cancellations or no-shows from completed stays, nor filter by them.
- Guest contact details (`guest_phone`, `guest_email`), guest breakdowns (`adult_count`, `child_count`, `infant_count`), and notes (`guest_notes`, `operational_notes`) are discarded by the view model.

### 1.3 No Status Updates & No Reservation Modification
- The backend exposes `POST /api/reservations`, `GET /api/reservations`, and `GET /api/reservations/:id` (`backend/src/index.ts`), plus `POST /api/reservations/:id/check-in` and `POST /api/reservations/:id/check-out` (`backend/src/routes/check-in-out.ts`). There is **no `PATCH /api/reservations/:id`** or general reservation update/status endpoint in the backend or `rest-repositories.ts`.
- Table rows render with `cursor-pointer` styling (`reservations-page.tsx`), but have **no click handler, inspector drawer, or edit UI**.

### 1.4 Manual Creation Weaknesses
- No source/sales channel selector for direct sales (e.g., Walk-in, Direct/Phone, Zalo/WhatsApp, Corporate) and no initial status option (such as immediate `checked_in` for walk-ins).
- Changing the Property dropdown in the creation form does not clear a previously selected `roomId`.
- `POST /api/reservations` does not perform active-reservation room-overlap checks and does not create a matching `reservation_room_allocations` row (unlike OTA ingest in `backend/src/ingest/services/reservations.ts`).
- Cache invalidation on manual creation omits `dashboardKeys.rooms`, and non-dry-run CSV uploads do not invalidate `dashboardKeys.reservations`.

### 1.5 Misleading KPIs & Weak Operational Filtering
- The "Arriving Today" summary card counts *all* `Pending` + `Check-In Pending` records across all dates instead of filtering by Vietnam today (`Asia/Ho_Chi_Minh`).
- Search only matches `guest_name`; operators cannot search by confirmation/booking code, room number, phone, or email.
- There are no operational date-window tabs (e.g., Arriving Today, In-House, Departing Today, Upcoming) or source filter (OTA vs. Direct).

### 1.6 Silent Error Handling
- Tax export failures in `handleTaxExport()` (`reservations-page.tsx`) are only logged via `console.error` instead of surfacing user-visible feedback.

---

## 2. Proposed Revision Architecture

### A. Reservation ID / Booking Code Strategy (OTA + Direct Sales)

Use `reservation_external_refs` as the single unified reference surface—requiring **zero schema migration** and staying compatible with [`backend/src/tax-export/service.ts`](../../backend/src/tax-export/service.ts), which already reads `reservation_external_refs.confirmation_code`:

1. **OTA Reservations (Airbnb, etc.)**
   - Continue persisting the OTA confirmation code in `reservation_external_refs.confirmation_code` via ingestion.
   - Project a clean, non-leaky summary onto `GET /api/reservations` and `GET /api/reservations/:id`:
     ```ts
     booking_code: string | null;       // e.g. "HM8A2K9P4Q" (OTA) or "DIR-261205-4F9A" (Direct)
     booking_source: string;            // e.g. "Airbnb", "Direct", "Walk-in", "Zalo / WhatsApp", "Corporate"
     source_type: "ota" | "direct";     // derived from channel.slug !== "direct"
     ```
   - Keep raw `provider_reservation_id`, `raw_status`, and `payload_metadata` out of the public list DTO to preserve provider-edge isolation.

2. **Direct / External Sales Reservations (`POST /api/reservations`)**
   - Accept an explicit `booking_channel` (e.g., `direct`, `walk_in`, `phone`, `zalo`, `corporate`, `other`) and an optional `booking_code` override when an operator has an external sales/agency reference.
   - When no `booking_code` is supplied, atomically generate a unique human-readable code inside the creation transaction:
     - Proposed format: `DIR-YYMMDD-XXXX` (Vietnam business date `YYMMDD` + 4-character unambiguous uppercase alphanumeric suffix excluding `0/O/1/I`, collision-checked against `reservation_external_refs`).
   - Upsert a canonical `channels` row (`slug: "direct"`, `display_name: "Direct"`) and `external_accounts` row (`account_key: "direct-sales"`), and create the `reservation_external_refs` row with `confirmation_code = booking_code` and sub-channel metadata in `payload_metadata.sales_channel`.
   - Existing legacy manual reservations without a `reservation_external_refs` row continue to render safely (displaying `—` or a fallback indicator with an option to generate/assign a code when edited).

### B. Backend API Extensions

1. **Enrich `GET /api/reservations` & `GET /api/reservations/:id`** (`backend/src/index.ts`)
   - Select `reservation_external_refs` (`confirmation_code`, `channel: { select: { slug, display_name } }`, and `payload_metadata`) to project `booking_code`, `booking_source`, and `source_type` without exposing raw provider payloads.

2. **Extend `POST /api/reservations`** (`backend/src/index.ts`)
   - Support `booking_channel`, optional `booking_code`, and `is_vip` without clobbering staff `operational_notes`.
   - When `primary_room_id` is assigned, lock the active room (`lockActiveReservationRoom`), check for overlapping active reservations (`status NOT IN ('cancelled', 'no_show', 'checked_out')` with half-open `[check_in_date, check_out_date)` overlap), and create the corresponding `reservation_room_allocations` row.
   - If initial status is `"checked_in"` (e.g., walk-in check-in), ensure a folio is created using the same transactional logic as [`check-in-service.ts`](../../backend/src/services/check-in-service.ts).

3. **Add `PATCH /api/reservations/:id`** (`backend/src/index.ts` + repository layer)
   - Single transactional endpoint supporting partial updates across all operational fields:
     - **Stay & Room:** `property_id`, `primary_room_id` (with `lockActiveReservationRoom`, room-overlap check, and `reservation_room_allocations` sync), `check_in_date`, `check_out_date`.
     - **Guest:** `guest_name`, `guest_phone`, `guest_email`, `adult_count`, `child_count`, `infant_count`, `guest_count`.
     - **Notes & Flags:** `guest_notes`, `operational_notes`, `is_vip`.
     - **Direct Reference:** `booking_channel` / `booking_code` (editable **only** when `source_type === "direct"`; rejected with `400` if attempting to alter an OTA confirmation code).
     - **Status:** `status` validated against `RESERVATION_STATUSES` with lifecycle side effects:
       - Moving to `checked_in`: shares transactional logic with `check-in-service.ts` so a folio is opened/ensured.
       - Moving to `checked_out`: shares logic with [`check-out-service.ts`](../../backend/src/services/check-out-service.ts) (finalizes folio if present and emits `checkout.completed` so housekeeping transitions the room to `"Needs Attention"`).
       - Moving to `cancelled` / `no_show`: blocked from `checked_out` (`409`) unless explicitly permitted by policy.
   - Returns the updated enriched `Reservation` DTO.

### C. Frontend Reservations Page & Unified Modification Interface

1. **Migrate Table from `Guest` to Canonical `Reservation`**
   - Display: **Booking Code** (monospace badge with click-to-copy), **Guest** (name, contact hint, guest count, VIP badge), **Property & Room**, **Stay Dates** (Check-In → Check-Out + night count), **Source** (OTA vs. Direct badge), **Status** (all 7 canonical statuses: `pending`, `check_in_pending`, `checked_in`, `check_out_pending`, `checked_out`, `cancelled`, `no_show`), and **Actions**.
   - **Quick Status Control:** Inline row status control (with confirmation for destructive transitions such as `cancelled` or `no_show`) that invalidates `dashboardKeys.reservations`, `dashboardKeys.rooms`, and `dashboardKeys.all`.
   - **Accurate Vietnam-Time KPIs & Operational Presets:**
     - Fix "Arriving Today" and "Departing Today" to filter using `getVietnamToday()` (`Asia/Ho_Chi_Minh`).
     - Add operational quick tabs: `All`, `Arriving Today`, `In-House`, `Departing Today`, `Upcoming`, `Cancelled / No-Show`.
     - Expand search across `booking_code`, `guest_name`, `guest_phone`, `guest_email`, and `room_number`.
     - Add Source filter (`All`, `OTA`, `Direct`) alongside Property and Status filters.

2. **Unified Reservation Inspector & Editor Sheet**
   - Slide-over `Sheet` opened by clicking any row or row Edit action, keeping the list visible for rapid front-desk switching.
   - **Sticky Header:** Booking Code (with copy button), Source badge, stay night count, and an interactive **Status Action Bar** (contextual primary CTA such as *Check In* / *Check Out* + full status selector).
   - **OTA Sync Notice** (shown only when `source_type === "ota"`): clarifies that operational status, room assignment, email, and notes are locally managed, while OTA re-syncs may refresh dates and guest name.
   - **Unified Form Sections** (single Save button, dirty-state tracking, and field-level error display):
     1. *Stay & Room Assignment:* Property, Room (filtered to selected property; resets on property change; surfaces conflict errors on overlap), Check-In Date, Check-Out Date.
     2. *Guest Information:* Full Name, Phone, Email, Adults / Children / Infants counters, VIP toggle.
     3. *Booking Source & Reference:* Read-only for OTA; editable Sales Channel & Booking Code (with "Generate Code" action if missing) for Direct bookings.
     4. *Notes:* Guest Notes (special requests) & Operational Notes (internal team notes, stripping legacy `booking_source=` / `is_vip=` key-value tokens).
   - **Sticky Footer:** Unsaved-changes indicator, Reset, Save Changes (`PATCH /api/reservations/:id`), and Tax Invoice export action with `sonner` toast error/success feedback.

3. **Upgraded "New Reservation" Dialog**
   - Add Direct Sales Channel selector (`Direct`, `Walk-in`, `Phone`, `Zalo / WhatsApp`, `Corporate`, `Other`), optional custom Booking Code (auto-generated if blank), Initial Status (`Pending`, `Arriving`, `Checked In`), and VIP toggle.
   - Reset `roomId` when `propertyId` changes; invalidate `dashboardKeys.rooms`, `dashboardKeys.reservations`, and `dashboardKeys.all` on success; invalidate reservations after non-dry-run CSV upload.

---

## 3. Open Decisions Before Implementation

1. **Direct Booking Code format:** Confirm `DIR-YYMMDD-XXXX` (e.g., `DIR-261205-4F9A`) or specify a preferred prefix/pattern (such as `MUJO-...` or property-slug prefix).
2. **Room overlap enforcement:** Should overlapping active reservations on the same room be a **hard block (`409` error)** on create/edit, or a **warning with operator override**?
3. **Status transitions:** Should operators be able to set **any** of the 7 statuses freely from the unified editor (with confirmation on `cancelled`/`no_show` and automatic folio handling on `checked_in`/`checked_out`), or enforce a strict state machine?
