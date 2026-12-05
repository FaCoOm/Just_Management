# Just Management — Clerk Production Launch & Environment Runbook

**Target Production Site:** `https://manage.mujosaigon.com` (Hostinger Node.js `22.x` + Azure PostgreSQL Flexible Server)  
**Clerk App ID:** `app_3Myp2aDzTtqhTZlJdHXTOI693aM`  
**Development Branch:** `dev` (PR #9 into `main`: `feat(auth): cut over operator authentication to Clerk`)

---

## 1. Direct Answer: Production Keys vs. Your Local `.env`

**Yes — you MUST use separate Clerk Production keys (`pk_live_...` / `sk_live_...`) and a production `.env` setup on Hostinger.**  
Do **not** deploy your local `.env` / `backend/.env` or reuse your Clerk development keys (`pk_test_...` / `sk_test_...`) on `https://manage.mujosaigon.com`.

### Why Local Dev `.env` Cannot Be Reused in Production
1. **Isolated User Directories:** Clerk **Development** (`pk_test_*` / `sk_test_*`) and **Production** (`pk_live_*` / `sk_live_*`) keep completely separate user tables. Your dev user ID (`user_3MzD4ALuyhMf7czmzvOl4Um1pMZ`) only exists in Development and **will not exist** in Production.
2. **Custom Domain Enforcement:** Production instances are bound to `manage.mujosaigon.com` via DNS records (`clerk.manage.mujosaigon.com`, etc.), whereas dev instances enforce strict usage caps, show development banners, and fail domain validation on live custom domains.
3. **Production Preflight Validator:** `scripts/verify-prod-env.mjs` explicitly rejects `pk_test_*` / `sk_test_*` and requires `pk_live_*` / `sk_live_*`, `NODE_ENV=production`, `sslmode=require` on `DATABASE_URL`, `PROFILE_CREDENTIALS_ENCRYPTION_KEY`, and `SYNC_*`.
4. **Runtime Safety Differences:** Production sets `NODE_ENV=production` (so `CLERK_AUTH_ENABLED=false` is forbidden and ignored), `INGEST_PIPELINE_ENABLED=false` (disabling accidental local folder watching on Hostinger), and `ALLOWED_ORIGINS` locked to `https://manage.mujosaigon.com` + WithOne domains.

### Local Dev vs. Production Environment Matrix

| Setting | Local Dev (`.env` + `backend/.env`) | Production on Hostinger (`https://manage.mujosaigon.com`) |
|---|---|---|
| **Clerk Mode** | `VITE_CLERK_AUTH_ENABLED=true`, `CLERK_AUTH_ENABLED=true` | Same (`true` on both frontend build & backend runtime) |
| **Clerk Publishable Key** | `pk_test_...` (Dev instance) | **`pk_live_...`** (Production instance) |
| **Clerk Secret Key** | `sk_test_...` (Dev instance) | **`sk_live_...`** (Production instance) |
| **Operator Allowlist** | `user_3MzD4ALuyhMf7czmzvOl4Um1pMZ` (`minhlego35@gmail.com`) | **New `user_...` ID from Clerk Production -> Users** (or comma-separated `CLERK_OPERATOR_USER_IDS`) |
| **Database (`DATABASE_URL`)** | Local Postgres (or dev tunnel/DB) | Azure PostgreSQL (`?sslmode=require`) |
| **Express Runtime (`NODE_ENV`)** | `development` (Vite proxy `http://localhost:5173` -> `:3001`) | **`production`** (`npm run start` serves built SPA `dist/` + `/api/*` on same origin) |
| **Allowed Origins** | `http://localhost:5173,...` | `https://manage.mujosaigon.com,https://auth.withone.ai,https://app.withone.ai,https://api.withone.ai` |
| **Folder Watcher Flag** | Optional / `true` locally | **`INGEST_PIPELINE_ENABLED=false`** |
| **Inventory Auto-Create** | `false` | **`M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=false`** |

---

## 2. Complete Step-by-Step Implementation Breakdown

Follow these 7 stages in exact order. Stages 1–4 prepare keys and environment config; Stages 5–7 deploy and verify production.

---

### Stage 1 — Verify Locally on `dev` First

Your local workspace files (root `.env` and `backend/.env`) are already wired with your Clerk dev keys and dev operator ID (`user_3MzD4ALuyhMf7czmzvOl4Um1pMZ`). Confirm everything works end-to-end before touching production:

1. From `C:\Users\Minhl\Documents\GitHub\Just_Management`, start both frontend & backend:
   ```powershell
   npm run dev
   ```
2. Run Clerk local diagnostics in another terminal:
   ```powershell
   npx -y clerk@latest auth login
   npx -y clerk@latest doctor
   ```
3. Open `http://localhost:5173`:
   - Confirm Clerk `<SignIn />` renders while signed out and unauthenticated requests to `/api/otas/mappings` return `401`.
   - Sign in with `minhlego35@gmail.com` — `GET /api/auth/me` should return `200`, unlocking Dashboard, **OTAs** (`/otas/mapping`, `/otas/profiles`, `/otas/sync-logs`), and **Administration -> Integrations** (`/settings/integrations`) without any secondary operator password prompt.

---

### Stage 2 — Provision Clerk Production Instance (`manage.mujosaigon.com`)

> This creates the live `pk_live_...` and `sk_live_...` keys and isolates your production operator accounts.

1. Run the Clerk CLI setup from your terminal:
   ```bash
   npx -y clerk@latest auth login
   npx -y clerk@latest link --app app_3Myp2aDzTtqhTZlJdHXTOI693aM
   npx -y clerk@latest deploy --mode agent --domain manage.mujosaigon.com
   npx -y clerk@latest deploy status --mode agent
   ```
   *(Alternatively, in [dashboard.clerk.com](https://dashboard.clerk.com), open `app_3Myp2aDzTtqhTZlJdHXTOI693aM`, click the top **Development** dropdown -> **Create production instance**, and enter domain `manage.mujosaigon.com`.)*
2. Add the DNS records (`CNAME` / email `TXT` or `CNAME` records) provided by Clerk inside your `mujosaigon.com` DNS panel until `deploy status` (and the Clerk Dashboard Domains screen) shows **Verified / Active** with SSL issued.
3. Lock down sign-ups in **Clerk Dashboard -> Production -> Configure -> Restrictions**:
   - Enable **Restricted mode** or **Allowlist** containing only your operator email(s) (e.g., `minhlego35@gmail.com`). This blocks strangers at Clerk's login screen before they ever hit your backend.
4. Create your **production** operator user:
   - In **Clerk Dashboard -> Production -> Users -> Create user**, add your email/account (or sign up once on `https://manage.mujosaigon.com`).
   - Open that user's profile and copy its **User ID** (`user_...`).
5. In **Clerk Dashboard -> Production -> Configure -> API Keys**, copy:
   - **Publishable key** (`pk_live_...`)
   - **Secret key** (`sk_live_...`)

---

### Stage 3 — Generate Production Secrets & Rotate Exposed External Keys

1. Generate fresh production secrets locally (never reuse dev test strings):
   ```bash
   # 1. 64-hex AES-256-GCM key for PROFILE_CREDENTIALS_ENCRYPTION_KEY
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

   # 2. High-entropy API key (>= 32 chars) for SYNC_API_KEYS (paste matching key into Chrome extension)
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

   # 3. High-entropy secret (>= 32 chars) for ONE_SESSION_SECRET (signs x-one-grant HMAC for @withone/auth popup)
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```
2. **External credential rotation (security cleanup):**
   - Rotate the `@stripe/mcp` API key and Google Stitch `X-Goog-Api-Key` that were previously exposed in the deleted local HTML session export (neither is part of Just Management runtime, but both were present in your local MCP config history).

---

### Stage 4 — Configure Hostinger Production Environment Variables

> **Critical Vite Rule:** `VITE_*` variables are compiled into static JavaScript during `npm run build -w frontend`. They **must** exist in repo-root `.env.production` (or the Hostinger build environment) **before** running `npm run build`. Backend variables are read at runtime by `node backend/dist/index.js` from `backend/.env` / `backend/.env.production` / Hostinger Node env vars.

#### A. Frontend Build-Time Env (Repo Root `.env.production` or Hostinger Build Env)
```env
# Empty string for same-origin Express serving on https://manage.mujosaigon.com
VITE_TRACK_B_API_URL=
VITE_ONE_AUTH_TOKEN_URL=/api/one/auth-token
VITE_CLERK_AUTH_ENABLED=true
VITE_CLERK_PUBLISHABLE_KEY=pk_live_<from-prod-clerk-dashboard>
```

#### B. Backend Runtime Env (`backend/.env` or Hostinger Node Environment)
```env
# Runtime
NODE_ENV=production
PORT=3001
SLOW_REQUEST_THRESHOLD_MS=500
DATABASE_URL="postgresql://<user>:<password>@webdbmujo.postgres.database.azure.com:5432/<db>?sslmode=require"
ALLOWED_ORIGINS=https://manage.mujosaigon.com,https://auth.withone.ai,https://app.withone.ai,https://api.withone.ai

# Clerk Operator Authentication (Production Instance)
CLERK_AUTH_ENABLED=true
CLERK_PUBLISHABLE_KEY=pk_live_<from-prod-clerk-dashboard>
CLERK_SECRET_KEY=sk_live_<from-prod-clerk-dashboard>
# Use CLERK_OPERATOR_USER_ID for one operator, or comma-separated CLERK_OPERATOR_USER_IDS for a team:
CLERK_OPERATOR_USER_ID=user_<prod-user-id-from-stage-2>
# CLERK_OPERATOR_USER_IDS=user_1,user_2

# WithOne Unified API (Keep ONE_OPERATOR_IDENTITY=operator so existing DB connections remain linked!)
ONE_SECRET_KEY=<live-withone-secret-key>
ONE_API_BASE=https://api.withone.ai/v1
ONE_SESSION_SECRET=<generated-secret-at-least-32-chars>
ONE_OPERATOR_IDENTITY=operator
ONE_AUTHKIT_DEFAULT_IDENTITY_TYPE=user
# Optional if using webhooks / static fallback connection:
# ONE_WEBHOOK_SECRET=whsec_<live-webhook-secret>
# ONE_CONNECTION_KEY=<optional-default-conn-key>

# Profile Credentials Encryption (64 hex chars)
PROFILE_CREDENTIALS_ENCRYPTION_KEY=<generated-64-hex-chars>
# PROFILE_CREDENTIALS_PREVIOUS_KEYS='[]'

# Chrome Extension Sync Boundary (/api/sync/v1/*)
SYNC_EXTENSION_ORIGIN=chrome-extension://<exact-32-char-extension-id>
SYNC_API_KEYS='[{"key":"<generated-min-32-char-sync-key>","scopes":["ingest:listings","ingest:reservations","ingest:listing-profiles","profiles:sensitive","operations:read","rooms:sensitive","guest-requests:write","browser-approvals:read","browser-approvals:write"],"sourceAccounts":["airbnb-main"]}]'

# Safety Flags (disable background watchers on web server)
INGEST_PIPELINE_ENABLED=false
INGEST_SHEETS_PROVIDER=withone
M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=false
M_MANAGEMENT_EMAIL_IMPORT_ENABLED=false
NPM_CONFIG_INCLUDE=dev
```

*(If creating `.env.production` and `backend/.env.production` directly on the server, run `node scripts/verify-prod-env.mjs` from the repo root to validate all keys cleanly before building.)*

> **Note:** Do **not** change `ONE_OPERATOR_IDENTITY` away from `"operator"` unless you also migrate existing `integration_connections.user_id` rows in PostgreSQL; keeping `"operator"` preserves existing Google Sheets, Drive, and Gmail AuthKit connections.

---

### Stage 5 — Azure PostgreSQL Migration Check & Merge PR #9 (`dev` -> `main`)

1. Ensure Azure PostgreSQL has a healthy PITR backup in Azure Portal.
2. From a shell with `DATABASE_URL` pointing to Azure PostgreSQL (`Just_Management/backend`):
   ```bash
   npx prisma migrate status
   npx prisma migrate deploy
   ```
   Confirm all **23** Prisma migrations are applied (`Database schema is up to date!`).
3. Merge [PR #9 (`dev` -> `main`)](https://github.com/FaCoOm/Just_Management/pull/9) on GitHub once CI checks pass.

---

### Stage 6 — Build & Start on Hostinger

From the `Just_Management` repository root on Hostinger (confirming Node **`22.x`**, since `@clerk/react` / `@clerk/express` require Node `>=20.9.0`):

```bash
git fetch origin
git checkout main
git pull --ff-only origin main

# Installs deps, builds frontend (dist/), runs prisma generate + tsc (backend/dist/),
# and mirrors frontend/dist/ -> ./dist/ via scripts/sync-dist.mjs
npm run build
```

Verify both generated artifacts exist before restarting:
- `dist/index.html`
- `backend/dist/index.js`

Restart the Hostinger Node.js application so it runs:
```bash
npm run start   # node backend/dist/index.js
```

> **Proxy Headers:** Ensure Hostinger/Nginx forwards `/api/*` and SPA routes to `127.0.0.1:3001` with `Host` and `X-Forwarded-Proto: https` intact so origin checks and AuthKit popup callbacks work over HTTPS.

---

### Stage 7 — Post-Deployment Live Verification Checklist

Run these checks on `https://manage.mujosaigon.com`:

1. **Health & Auth Boundary:**
   - `GET https://manage.mujosaigon.com/health` -> `200 OK` *(note: `/api/health` is not mounted and returns `404`)*
   - `GET https://manage.mujosaigon.com/api/otas/mappings` (no token) -> `401` JSON `{ "error": "operator authentication required" }`
2. **Unauthorized Clerk User Isolation:**
   - Sign in with any non-allowlisted Clerk user (if allowlist testing) -> `403` from `/api/auth/me` and screen renders `"This account is not authorized."` with `<UserButton />` + `Sign out`.
3. **Authorized Operator Flow:**
   - Sign in with your operator Clerk user -> `GET /api/auth/me` returns `200 OK`, Dashboard loads.
   - **OTAs (`/otas/mapping`, `/otas/profiles`, `/otas/sync-logs`):** all load cleanly with `200 OK`.
   - **Administration -> Integrations (`/settings/integrations`):** WithOne connect/disconnect controls and Airbnb proposal controls are immediately unlocked (zero secondary password prompt); test WithOne popup (`x-one-grant` -> `POST /api/one/auth-token`).
4. **Chrome Extension Sync (`Just_Automate`):**
   - Build `Just_Automate/official` (`npm run build`), load `official/dist/` in Chrome, confirm extension ID matches `SYNC_EXTENSION_ORIGIN`, and click **Test Connection** against `https://manage.mujosaigon.com` -> `/api/sync/v1/status` returns `200 OK`.

---

## 3. Troubleshooting Reference

| Symptom | Likely Cause | Fix |
|---|---|---|
| `503` `{ error: "operator authentication not configured" }` on `/api/*` | Missing `CLERK_AUTH_ENABLED=true`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, or `CLERK_OPERATOR_USER_ID` / `_IDS` on backend | Set all 4 backend Clerk variables and restart Node |
| Screen stuck on `"This account is not authorized."` (`403`) | Signed-in Clerk `user_...` ID doesn't match `CLERK_OPERATOR_USER_ID` (e.g., pasted dev ID into prod) | Copy `user_...` from **Clerk Dashboard -> Production -> Users** into `CLERK_OPERATOR_USER_ID` |
| Login screen doesn't render or Clerk console error on `manage.mujosaigon.com` | Built frontend without `VITE_CLERK_AUTH_ENABLED=true` / `VITE_CLERK_PUBLISHABLE_KEY`, or DNS records not verified | Verify `.env.production` / Hostinger build env has `VITE_CLERK_*`, confirm Clerk domain status is verified, and re-run `npm run build` |
| `/api/sync/v1/*` returns `403 SYNC_ORIGIN_DENIED` | Chrome unpacked extension ID changed and differs from `SYNC_EXTENSION_ORIGIN` | Copy exact `chrome-extension://<32-char-id>` from `chrome://extensions` into backend env and restart |
| `/otas/*` returns `500` Prisma `P2021`/`P2022` | Pending Prisma migrations on Azure DB | Run `cd backend && npx prisma migrate deploy` |
