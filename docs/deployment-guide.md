# Just Management & Just Automate — Production Deployment Guide

**Target Environment:** `https://manage.mujosaigon.com` (Hostinger Node.js + Azure PostgreSQL Flexible Server `webdbmujo.postgres.database.azure.com`)  
**Synced Commits:** `Just_Management` `main` (`d34190e`) · `Just_Automate` `main` (`4112219`)

---

## 1. Root-Cause Assessment: Why the Deployed OTAs Section Currently Returns Errors

The three pages under **OTAs** (`/otas/mapping`, `/otas/profiles`, `/otas/sync-logs`) fail on the existing hosted deployment due to **four compounding gaps**:

| # | Likely HTTP Error | Root Cause in the Codebase |
|---|---|---|
| **1** | **`500 Internal Server Error`** | **6 unapplied Prisma migrations on Azure PostgreSQL.** The updated `main` branch introduces new tables (`browser_approvals`, `room_types`, `ota_listing_profiles`, `ota_listing_profile_revisions`, `ota_profile_credentials`) and new columns on `rooms`, `sync_runs`, and `sync_dead_letters`. Until `prisma migrate deploy` is applied to `webdbmujo.postgres.database.azure.com`, queries in `backend/src/routes/ota-operator.ts` and `backend/src/routes/ota-profiles.ts` throw Prisma `P2021`/`P2022` (table/column does not exist). |
| **2** | **`401 Unauthorized` / `503`** | **Clerk operator authentication unconfigured or unauthenticated.** All private `/api/*` routes (including `/api/otas/*`, `/api/channel-listings/*`, `/api/inventory/*`, and `/api/operator/browser-approvals/*`) are guarded by Clerk JWT verification (`backend/src/operator-auth.ts`). If `CLERK_AUTH_ENABLED`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, or `CLERK_OPERATOR_USER_ID` / `CLERK_OPERATOR_USER_IDS` are missing on the backend, `/api/*` fails closed with `503`. |
| **3** | **`404 Not Found`** | **Backend/Frontend build mismatch on Hostinger.** If Hostinger deployed the updated frontend without rebuilding the backend (`prisma generate && tsc`) and restarting `backend/dist/index.js`, the new `/api/otas/*` and `/api/sync/v1/*` routes do not exist on the running server. |
| **4** | **`503 SYNC_NOT_CONFIGURED`** | **Missing extension sync & encryption env vars.** `/api/sync/v1/*` fails closed with `503` unless `SYNC_EXTENSION_ORIGIN` and `SYNC_API_KEYS` are configured in `backend/.env` (`backend/src/sync/auth.ts`). Sensitive profile credentials (`wifiSsid`, `wifiPass`, `keyDetails`) also require `PROFILE_CREDENTIALS_ENCRYPTION_KEY` (`backend/src/sync/listing-profiles.ts`). |

---

## 2. Critical Details to Consider Before Deploying

### A. Two Migrations Have Strict Uniqueness Guards (Verify Production Data First)
Two of the 6 pending migrations will **abort loudly** if your live Azure PostgreSQL database has legacy duplicate rows:
1. `backend/prisma/migrations/20261201000000_incremental_extension_ingest/migration.sql` creates `UNIQUE` indexes on `reservation_external_refs`:
   - `(channel_id, external_account_id, provider_reservation_id)`
   - `(channel_id, external_account_id, confirmation_code)`
2. `backend/prisma/migrations/20261204000000_inventory_identity/migration.sql` runs an explicit PL/pgSQL check that raises an exception if duplicate active `(property_id, room_number)` rows exist in `rooms`.

> **Action:** Always take an Azure PostgreSQL backup/restore-point and run the read-only duplicate check SQL in **Step 0** before running `prisma migrate deploy`.

### B. Hostinger Build & Runtime Alignment
- **Use the monorepo root build (`npm run build`), not sub-package builds alone.** Root `npm run build` (`package.json`) runs:
  1. `node scripts/ensure-build-deps.mjs`
  2. `npm run build -w frontend` -> emits `frontend/dist/`
  3. `npm run build -w backend` -> runs `prisma generate && tsc` -> emits `backend/dist/`
  4. `node scripts/sync-dist.mjs` -> mirrors `frontend/dist/` to repo-root `dist/` (which Express serves as the SPA from `../../dist`).
- **Avoid `backend/server.py` (`tsx watch`) and the current `Dockerfile` for unified deploys:**
  - `backend/server.py` spawns `tsx watch src/index.ts` (development watcher) instead of compiled `backend/dist/index.js`.
  - `Dockerfile` only builds `backend/` and does **not** build or copy the frontend `dist/`.
  - On Hostinger Node.js hosting, run from the **repo root**:
    - **Build command:** `npm run build`
    - **Start command:** `npm run start` (`node backend/dist/index.js`)
    - **Output directory:** `dist`

### C. Extension ID Stability (`SYNC_EXTENSION_ORIGIN`)
- `SYNC_EXTENSION_ORIGIN` must be an exact `chrome-extension://<32-char-id>` match (`backend/src/sync/auth.ts`).
- If you load unpacked `official/dist/` on a **different** machine/profile without a pinned `"key"` in `manifest.json`, Chrome generates a different ID and `/api/sync/v1/*` will return `403 SYNC_ORIGIN_DENIED`.

### D. Security & Secret Hygiene
- Per `docs/config.md`, ensure any previously exposed credentials (`ONE_SECRET_KEY`, `ONE_SESSION_SECRET`, `CLERK_SECRET_KEY`, `DATABASE_URL` password) are rotated.
- Keep `INGEST_PIPELINE_ENABLED=false` and `M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=false` on the production server so the disk folder watcher never runs unexpectedly.
- Never set `ALLOW_DEV_TUNNELS=true` in production.

---

## 3. Complete Step-by-Step Deployment Guide

### Step 0 — Backup Azure DB & Run Read-Only Preflight Checks
1. In **Azure Portal -> `webdbmujo` (PostgreSQL Flexible Server)**, confirm automated PITR backup is healthy or trigger an on-demand backup.
2. Run these **read-only** queries against the production DB to verify the 2 uniqueness guards will pass:

```sql
-- 1. Check duplicate active rooms per property (blocks 20261204000000_inventory_identity)
SELECT property_id, room_number, COUNT(*)
FROM rooms
GROUP BY property_id, room_number
HAVING COUNT(*) > 1;

-- 2. Check duplicate provider_reservation_id (blocks 20261201000000_incremental_extension_ingest)
SELECT channel_id, external_account_id, provider_reservation_id, COUNT(*)
FROM reservation_external_refs
WHERE provider_reservation_id IS NOT NULL
GROUP BY channel_id, external_account_id, provider_reservation_id
HAVING COUNT(*) > 1;

-- 3. Check duplicate confirmation_code (blocks 20261201000000_incremental_extension_ingest)
SELECT channel_id, external_account_id, confirmation_code, COUNT(*)
FROM reservation_external_refs
WHERE confirmation_code IS NOT NULL
GROUP BY channel_id, external_account_id, confirmation_code
HAVING COUNT(*) > 1;
```

- All 3 queries **must return 0 rows**. If any duplicates exist, reconcile them manually before Step 2.

---

### Step 1 — Configure Production Environment Variables

#### 1A. Generate Fresh Secrets (run locally in Node)
```bash
# 64-char hex AES-256-GCM key for PROFILE_CREDENTIALS_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 48-char random API key for SYNC_API_KEYS
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

# 48-char random secret for ONE_SESSION_SECRET (if rotating)
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

#### 1B. Backend (`Just_Management/backend/.env` on Hostinger)
Keep your existing valid settings from `docs/config.md` and **add/verify** the new variables below:

```env
# Core Runtime
NODE_ENV=production
PORT=3001
DATABASE_URL="postgresql://<user>:<password>@webdbmujo.postgres.database.azure.com:5432/<db>?sslmode=require"
ALLOWED_ORIGINS=https://manage.mujosaigon.com,https://auth.withone.ai,https://app.withone.ai,https://api.withone.ai
SLOW_REQUEST_THRESHOLD_MS=500

# Clerk Operator Authentication (from production Clerk instance)
CLERK_AUTH_ENABLED=true
CLERK_PUBLISHABLE_KEY=pk_live_<prod-publishable-key>
CLERK_SECRET_KEY=sk_live_<prod-secret-key>
CLERK_OPERATOR_USER_ID=user_<prod-operator-user-id>
# Optional comma-separated allowlist for multiple operators:
# CLERK_OPERATOR_USER_IDS=user_1,user_2

# WithOne (uses Clerk operator auth + signed x-one-grant HMAC via ONE_SESSION_SECRET)
ONE_SECRET_KEY=<live-withone-secret-key>
ONE_API_BASE=https://api.withone.ai/v1
ONE_SESSION_SECRET=<random-secret-min-32-chars>
ONE_OPERATOR_IDENTITY=operator
ONE_AUTHKIT_DEFAULT_IDENTITY_TYPE=user

# Safety Flags
INGEST_PIPELINE_ENABLED=false
INGEST_SHEETS_PROVIDER=withone
M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=false
M_MANAGEMENT_EMAIL_IMPORT_ENABLED=false
NPM_CONFIG_INCLUDE=dev

# NEW — Chrome Extension Sync Boundary (/api/sync/v1/*)
SYNC_EXTENSION_ORIGIN=chrome-extension://<your-32-char-extension-id>
SYNC_API_KEYS='[{"key":"<generated-min-32-char-sync-key>","scopes":["ingest:listings","ingest:reservations","ingest:listing-profiles","profiles:sensitive","operations:read","rooms:sensitive","guest-requests:write","browser-approvals:read","browser-approvals:write"],"sourceAccounts":["<your-airbnb-account-key>"]}]'

# NEW — Encrypted Wi-Fi / Key-Box Storage (64 hex chars)
PROFILE_CREDENTIALS_ENCRYPTION_KEY=<generated-64-hex-char-key>
# Optional during future key rotation:
# PROFILE_CREDENTIALS_PREVIOUS_KEYS='[]'
```

> **Notes on `SYNC_API_KEYS`:**
> - `sourceAccounts` must list explicit account keys (e.g., `["mujo_main"]`); wildcards (`"*"`) are rejected by `readSyncConfig`.
> - Every `key` must be at least **32 characters** with no leading/trailing spaces.
> - To rotate a sync key later with zero downtime, add the new key object to the JSON array, update the extension, then remove the old key.

#### 1C. Frontend (`Just_Management/.env.production` at repo root)
```env
# Empty string or https://manage.mujosaigon.com for same-origin Express serving
VITE_TRACK_B_API_URL=
VITE_ONE_AUTH_TOKEN_URL=/api/one/auth-token
VITE_CLERK_AUTH_ENABLED=true
VITE_CLERK_PUBLISHABLE_KEY=pk_live_<prod-publishable-key>
```

---

### Step 2 — Apply Prisma Migrations to Azure PostgreSQL
From `Just_Management/backend/` (either via SSH on Hostinger or from a machine with Azure firewall access and `DATABASE_URL` pointing to Azure):

```bash
cd backend
npx prisma migrate status
npx prisma migrate deploy
npx prisma migrate status
```

**Expected output:** All 23 migrations listed as applied, including `20261201000000_incremental_extension_ingest` through `20261206000000_dead_letter_resolution`, and `Database schema is up to date!`.

---

### Step 3 — Build & Start `Just_Management` on Hostinger
On the server (at the `Just_Management` repo root):

```bash
git fetch origin
git checkout main
git pull --ff-only origin main

# Installs dev+prod deps, builds frontend + backend (with prisma generate), mirrors frontend/dist -> ./dist
npm run build
```

Verify both build artifacts exist before restarting:
- `dist/index.html` (fresh SPA bundle)
- `backend/dist/index.js` (fresh Express API bundle)

Then **restart the Node.js application** (Hostinger panel / PM2 / systemd) running:

```bash
npm run start   # executes: node backend/dist/index.js
```

> Ensure Nginx / Hostinger reverse proxy forwards `/api/*` and SPA routes to `127.0.0.1:3001` with `X-Forwarded-Proto: https` and `Host` headers preserved so `Secure` cookies and `originGuard` validate properly.

---

### Step 4 — Build & Pair the `Just_Automate` Chrome Extension
1. Pull latest `main` (`4112219`) in `Just_Automate` and build:
   ```bash
   cd official
   npm run build
   ```
2. Open `chrome://extensions` -> **Reload** (or **Load unpacked**) pointing to `Just_Automate/official/dist/`.
3. Confirm the extension ID shown in `chrome://extensions` matches `SYNC_EXTENSION_ORIGIN` in `backend/.env`.
4. Open the extension Sidepanel -> **Management Hub** -> **Config**:
   - **Base URL:** `https://manage.mujosaigon.com`
   - **API Key:** the key from `SYNC_API_KEYS`
   - **Source Account:** the exact account key listed in `sourceAccounts`
5. Click **Test Connection** — should return `200 OK` from `/api/sync/v1/status` with all configured scopes.

---

### Step 5 — Post-Deployment Smoke Verification Checklist

Run through these checks in order on `https://manage.mujosaigon.com`:

1. **API Health:** `GET https://manage.mujosaigon.com/health` -> `200 OK` (note `/api/health` is not mounted and returns `404`).
2. **Clerk Operator Sign-In:** Sign in at `https://manage.mujosaigon.com`, verify `GET /api/auth/me` returns `200 OK`, and open **Administration -> Integrations** (`/settings/integrations`) to confirm WithOne connections and Airbnb proposal controls are unlocked with no secondary password prompt.
3. **OTAs — Mapping (`/otas/mapping`):** Loads with `200 OK` (no `401` or `500`), shows synced listings and mapping coverage bar.
4. **OTAs — Profiles & Content (`/otas/profiles`):** Loads with `200 OK`, shows listing profiles, revision history, and **Propose...** buttons (including Directions / House manual / Checkout time).
5. **OTAs — Sync Logs (`/otas/sync-logs`):** Loads with `200 OK`, shows sync runs and dead-letter queue.
6. **Inventory (`/rooms` & `/rooms/types`):** Loads with `200 OK`, room types and room archive/create flows work.
7. **Extension <-> Web Round-Trip:** From the extension Management Hub, run a dry-run sync or open **Approvals** -> confirm `0` console errors and `200 OK` against `https://manage.mujosaigon.com/api/sync/v1/*`.

---

### Step 6 — Rollback Plan
- **Application code issue:** Check out the previous known-good commit on `main`, run `npm run build`, and restart `node backend/dist/index.js`.
- **Database issue:** Do **not** manually drop tables on Azure. Use Azure PostgreSQL **Point-in-Time Restore (PITR)** to the timestamp captured in Step 0.
