# Clerk Authentication Cutover & Retirement Plan (`Just_Management`)

**Branch:** `dev` (commit `91b7cd6` + current uncommitted Clerk WIP)  
**Clerk Application ID:** `app_3Myp2aDzTtqhTZlJdHXTOI693aM`  
**Goal:** Resolve the broken local/prod environment wiring, deploy working Clerk authentication (`@clerk/react` + `@clerk/express`), and completely retire the legacy `ONE_OPERATOR_PASSWORD` / `one_operator_session` cookie dual-auth surface.

---

## 1. Current State Verified on `dev`

### What Is Already Built (Working Tree)
- **SDKs installed:** `@clerk/react` and `@clerk/ui` in `frontend/package.json`; `@clerk/express` in `backend/package.json`.
- **Backend API boundary:** [`backend/src/operator-auth.ts`](../../backend/src/operator-auth.ts) implements `createPrivateApiBoundary()` mounted on `/api` in [`backend/src/index.ts`](../../backend/src/index.ts#L150) (strictly *after* `/api/sync/v1` at line 48). It verifies Clerk sessions against `CLERK_OPERATOR_USER_ID`, fails closed (`503`) if activation/keys are missing, and restricts `CLERK_AUTH_ENABLED=false` to non-production.
- **Frontend Auth Gate & Token Injection:**
  - [`frontend/src/main.tsx`](../../frontend/src/main.tsx) wraps the app in `<ClerkProvider>` + `<ClerkGate>` when `VITE_CLERK_AUTH_ENABLED === "true"`, sets the Bearer token provider via `setAccessTokenGetter(() => getToken())`, and gates router mount on verification.
  - [`frontend/src/lib/repositories/rest-repositories.ts`](../../frontend/src/lib/repositories/rest-repositories.ts#L110-L125) attaches `Authorization: Bearer <token>` and `credentials: "include"` in `apiFetch()` and provides `downloadTaxExport()` for authenticated blob downloads.
  - [`frontend/src/components/app-sidebar.tsx`](../../frontend/src/components/app-sidebar.tsx#L44-L47) renders `<UserButton />` + Clerk user name/email in the sidebar footer.
- **Automated Baseline (verified before cutover):**
  - Backend: `npx tsc --noEmit` green; `npm test` **49/49 files (428/428 tests)** pass.
  - Frontend: `npm run typecheck` green; **22/22 test files** pass (`src/test/floor-plan-status-update.test.tsx` is sensitive to parallel load and passes `2/2` cleanly in isolation when `VITE_ONE_AUTH_TOKEN_URL` is not rewritten by MSYS/Git Bash).

### Remaining Gaps & Why Current Auth Is Still Clunky
1. **Local `.env` mismatch prevents Clerk from actually activating:**
   - `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` currently sit only in root `.env.local` without `VITE_` prefixes.
   - Express (`backend/src/index.ts#L4-L9`) calls `dotenv.config()` on `backend/.env` and root `.env` — it **never reads `.env.local`**.
   - Vite (`frontend/vite.config.ts#L9`) reads `VITE_*` from root `.env`/`.env.local`, where `VITE_CLERK_AUTH_ENABLED` and `VITE_CLERK_PUBLISHABLE_KEY` are currently **missing**.
   - `backend/.env` is missing `CLERK_AUTH_ENABLED`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, and `CLERK_OPERATOR_USER_ID`.
2. **Dual-auth clutter (`ONE_OPERATOR_PASSWORD` + `one_operator_session` cookie):**
   - [`frontend/src/pages/settings/integrations-page.tsx`](../../frontend/src/pages/settings/integrations-page.tsx#L339-L394) still renders the legacy **"Operator Access"** password form (`useOperatorLogin`, `useOperatorLogout`) and a "Sign out" button that only clears the unused legacy cookie — even though Clerk already unlocks `authenticated: true`.
   - [`frontend/src/main.tsx`](../../frontend/src/main.tsx#L31) verifies operator access via `GET /api/one/operator-session`, conflating WithOne integration state with Clerk identity and placing `getToken` in the `useEffect` dependency array alongside `queryClient.clear()`.
   - [`backend/src/routes/one.ts`](../../backend/src/routes/one.ts#L114-L158), [`backend/src/operator-auth.ts`](../../backend/src/operator-auth.ts#L5-L30), and [`backend/src/sync/auth.ts`](../../backend/src/sync/auth.ts#L10-L16) retain `POST/DELETE /api/one/operator-session`, `hasLegacyOperatorSession`, and `isLegacyGuardedRoute`.
   - [`backend/scripts/verify-ingestion.ts`](../../backend/scripts/verify-ingestion.ts#L126) bypasses Clerk (`CLERK_AUTH_ENABLED: "false"`) and authenticates with a synthesized legacy cookie.
3. **Single-operator rigidity:** `backend/src/operator-auth.ts` only checks a single `CLERK_OPERATOR_USER_ID` string.
4. **No Production Clerk instance / Hostinger mismatch / Git staging secret risk:**
   - Only a Clerk **development** instance (`pk_test_*`) exists; Hostinger production (`manage.mujosaigon.com`) has no Clerk prod instance or env vars.
   - `OmO-session-2026-12-02T08-41-11-664Z_01a235ea-36ef-71f6-845c-99472308fb03.html` is currently staged (`A`) on `dev` with plaintext MCP CLI keys and must be removed and its keys rotated before any commit.
   - [`backend/src/config/env-validator.ts`](../../backend/src/config/env-validator.ts) and [`scripts/verify-prod-env.mjs`](../../scripts/verify-prod-env.mjs) still validate legacy keys instead of the Clerk + Sync + Credential Encryption contract.

---

## 2. Target Architecture (Single Auth Model)

```text
Browser (SPA) ──[Authorization: Bearer <Clerk JWT>]──► Express createPrivateApiBoundary()
                                                        ├─ Public: GET /health (optional /api/health), static dist/*
                                                        ├─ Machine/Signed (bypass Clerk):
                                                        │   ├─ /api/sync/v1/*        (X-Sync-Api-Key + Origin)
                                                        │   ├─ POST /api/one/webhook (X-Withone-Signature HMAC)
                                                        │   └─ POST /api/one/auth-token (x-one-grant HMAC)
                                                        └─ All Operator & Business /api/* routes:
                                                            └─ Verified Clerk JWT + Operator Authorization
                                                               (401 unauthenticated JSON, 403 unauthorized user)
```

> **Important DB Compatibility Invariant:** Keep `operatorIdentity()` in `backend/src/routes/one.ts` (`process.env.ONE_OPERATOR_IDENTITY || "operator"`) for `integration_connections.user_id` lookups unless you explicitly migrate existing PostgreSQL `integration_connections` rows to Clerk user IDs. Do **not** switch `integration_connections.user_id` queries to `auth.userId` without a SQL migration, or existing Google Sheets/Drive/Gmail connections will vanish.

---

## 3. Phased Execution Plan

### Phase 0 — Security Triage & Baseline Hygiene (Do First, No App Changes)
1. **Unstage and remove the leaked session export** from `Just_Management`:
   - `git reset HEAD OmO-session-2026-12-02T08-41-11-664Z_01a235ea-36ef-71f6-845c-99472308fb03.html`
   - Move/delete the `.html` file outside git and ensure `*.html` / `OmO-session-*.html` stays ignored.
2. **Rotate exposed external credentials** (`@stripe/mcp` API key and Google Stitch `X-Goog-Api-Key`) and move MCP server secrets from CLI flags into `env` config.
3. **Commit or checkpoint the clean Clerk foundation WIP** onto `dev` *after* Phase 1 verifies local Clerk works end-to-end (leaving `.kiro/` deletions or unrelated docs intentional).

---

### Phase 1 — Activate & Verify Clerk Locally (Fix `.env` Wiring)
1. **Configure root `.env` (for Vite, `envDir: "../"`) and `.env.example`:**
   ```env
   VITE_TRACK_B_API_URL=
   VITE_ONE_AUTH_TOKEN_URL=/api/one/auth-token
   VITE_CLERK_AUTH_ENABLED=true
   VITE_CLERK_PUBLISHABLE_KEY=pk_test_<from-dev-instance>
   ```
2. **Configure `backend/.env` (for Express `dotenv`) and `backend/.env.example`:**
   ```env
   CLERK_AUTH_ENABLED=true
   CLERK_PUBLISHABLE_KEY=pk_test_<from-dev-instance>
   CLERK_SECRET_KEY=sk_test_<from-dev-instance>
   CLERK_OPERATOR_USER_ID=user_<your-dev-clerk-user-id>
   ```
   *(Clean up redundant root `.env.local` unprefixed `CLERK_*` entries once moved so there is a single source of truth per workspace.)*
3. **Local Smoke Test (`npm run dev`):**
   - Authenticate Clerk CLI (`npx -y clerk@latest auth login` in host terminal) and run `npx -y clerk@latest doctor`.
   - Open `http://localhost:5173`: confirm `<SignIn />` renders when signed out, all `/api/*` calls return `401` JSON without a token, signing in with `minhlego35@gmail.com` (`user_...`) unlocks the dashboard + `/otas/*` + `/settings/integrations` seamlessly, and signing in with a second Clerk account returns `403` + `"This account is not authorized."`.

---

### Phase 2 — Replace Clunky Legacy Auth & Improve Ergonomics (`dev` Code Changes)

#### 2.1 Multi-Operator Authorization Without Server Restarts
- **Option A (Fastest):** Extend `backend/src/operator-auth.ts` to accept comma-separated `CLERK_OPERATOR_USER_IDS` (falling back to `CLERK_OPERATOR_USER_ID` for backward compatibility).
- **Option B (Recommended Long-Term):** Allow operators via Clerk `publicMetadata.role === "operator" | "admin"` (exposed via Clerk JWT session claims) OR Organization membership (`CLERK_ALLOWED_ORG_ID`), while retaining `CLERK_OPERATOR_USER_IDS` as an emergency allowlist override. Keep `auth.isAuthenticated` required and fail closed (`503`) if neither allowlist nor role/org policy is configured.

#### 2.2 Dedicated Identity Endpoint + Clean Frontend Token Lifecycle
- **Backend:** Replace the misleading `GET /api/one/operator-session` check in `ClerkGate` with a clean `GET /api/auth/me` (or keep `GET /api/one/operator-session` strictly as a deprecated shim returning `{ authenticated: true, userId }` only for verified Clerk operators).
  - Return `{ authenticated: true, userId: auth.userId, authMode: "clerk" }` when `res.locals.clerkOperator === true`.
- **Frontend (`frontend/src/main.tsx`):**
  - Stabilize `getToken` via `useRef` so `ClerkGate` does **not** wipe `queryClient` or re-check `/api/auth/me` whenever Clerk refreshes callbacks.
  - Add a clean "Sign out" / "Switch account" action on the unauthorized (`403`) screen and retry button on transient `500`/`network` failures (`access === "error"`).
  - Add a `401` listener or automatic token-refresh retry in `apiFetch()` if a stale token returns `401`, avoiding broken mid-session mutations.

#### 2.3 Retire Legacy `ONE_OPERATOR_PASSWORD` & `one_operator_session` Cookie
1. **Frontend UI cleanup ([`frontend/src/pages/settings/integrations-page.tsx`](../../frontend/src/pages/settings/integrations-page.tsx)):**
   - Remove the **"Operator Access"** password login card (lines 339–394), `operatorPassword` state, `useOperatorLogin`, and `useOperatorLogout`.
   - Replace `useOperatorSession()` checks in `IntegrationsPage` with Clerk session state (an already signed-in Clerk operator automatically sees unlocked WithOne connect/disconnect controls and Airbnb title/content proposal controls).
   - Update copy in `ConnectorAvailabilityList` and the Airbnb proposal card so users are not told to use a removed password box.
   - Remove `loginOperator` / `logoutOperator` / `getOperatorSession` from [`frontend/src/lib/repositories/types.ts`](../../frontend/src/lib/repositories/types.ts), [`rest-repositories.ts`](../../frontend/src/lib/repositories/rest-repositories.ts#L563-L585), and [`use-one-connections.ts`](../../frontend/src/hooks/use-one-connections.ts).
2. **Backend legacy removal:**
   - Remove `POST /api/one/operator-session`, `DELETE /api/one/operator-session`, `hasOperatorSession`, and legacy fallback from [`backend/src/routes/one.ts`](../../backend/src/routes/one.ts) (`requireOperatorSession` -> strictly require `res.locals.clerkOperator === true`).
   - Remove `hasLegacyOperatorSession`, `isLegacyGuardedRoute`, and cookie fallback from [`backend/src/operator-auth.ts`](../../backend/src/operator-auth.ts) and [`backend/src/sync/auth.ts`](../../backend/src/sync/auth.ts) (`requireIngestOperatorSession` -> strictly require `res.locals.clerkOperator === true`).
   - Remove `ONE_OPERATOR_PASSWORD` and `ONE_SESSION_SECRET` cookie signing (note: `ONE_SESSION_SECRET` or a renamed `ONE_GRANT_SECRET` is still needed if `/api/one/auth-grant` → `/api/one/auth-token` uses `signGrant`/`verifyGrant` HMAC! **Do not break `@withone/auth` popup grant verification** — keep `signGrant`/`verifyGrant` using `ONE_SESSION_SECRET` or `ONE_GRANT_SECRET`).
3. **Update verification scripts & test suites:**
   - Update [`backend/scripts/verify-ingestion.ts`](../../backend/scripts/verify-ingestion.ts) to use an isolated RS256 Clerk JWT fixture (`CLERK_JWT_KEY` pattern already proven in `backend/test/operator-auth-integration.test.ts`) instead of `CLERK_AUTH_ENABLED: "false"` + legacy cookie, so verification exercises the real Clerk auth path!
   - Update backend integration tests (`one-routes.test.ts`, `ota-operator.test.ts`, `ota-profiles.test.ts`, `inventory-operator.test.ts`, `browser-approvals.test.ts`, `routes.test.ts`) and `integrations-page.test.tsx` to remove legacy password login assertions and assert Clerk operator authorization.
   - Remove legacy transition assertions from `backend/test/operator-auth.test.ts` and `operator-auth-integration.test.ts` (replacing them with tests asserting old `one_operator_session` cookies are **rejected** with `401`).

#### 2.4 Update Environment Validators & CI
- **[`backend/src/config/env-validator.ts`](../../backend/src/config/env-validator.ts):**
  - Validate `CLERK_AUTH_ENABLED`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_OPERATOR_USER_ID` (or `CLERK_OPERATOR_USER_IDS`), and `PROFILE_CREDENTIALS_ENCRYPTION_KEY`.
  - Remove stale warnings for `ONE_OPERATOR_PASSWORD` and make `ONE_CONNECTION_KEY` / `ONE_WEBHOOK_SECRET` informational only when legacy static keys aren't used.
- **[`scripts/verify-prod-env.mjs`](../../scripts/verify-prod-env.mjs):**
  - Require `VITE_CLERK_AUTH_ENABLED=true` and `VITE_CLERK_PUBLISHABLE_KEY=pk_live_...` in root `.env.production`.
  - Require `CLERK_AUTH_ENABLED=true`, `CLERK_PUBLISHABLE_KEY=pk_live_...`, `CLERK_SECRET_KEY=sk_live_...`, `CLERK_OPERATOR_USER_ID` (or `_IDS`), `PROFILE_CREDENTIALS_ENCRYPTION_KEY`, `SYNC_EXTENSION_ORIGIN`, and `SYNC_API_KEYS` in `backend/.env.production`.
  - Demote `ONE_CONNECTION_KEY` / `ONE_WEBHOOK_SECRET` to optional (matching `docs/config.md`).
- **[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml):**
  - Add `VITE_CLERK_AUTH_ENABLED: "false"` (or test publishable key) and dummy `CLERK_*` test env vars so CI runs full `npm run build:app` without falling over on missing Clerk vars.

---

### Phase 3 — Provision Clerk Production Instance & Deploy to Hostinger (`manage.mujosaigon.com`)

1. **Provision Clerk Production Instance (User Host Terminal):**
   - Sign in and link app:
     ```bash
     npx -y clerk@latest auth login
     npx -y clerk@latest link --app app_3Myp2aDzTtqhTZlJdHXTOI693aM
     npx -y clerk@latest deploy --mode agent --domain manage.mujosaigon.com
     npx -y clerk@latest deploy status --mode agent
     ```
   - Configure DNS records (CNAMEs for Clerk Frontend API / account portal / DKIM on `mujosaigon.com`) until `deploy status` reports verified/ready.
   - Sign in once on the production domain (or create the production operator user in the Clerk Dashboard production instance) and copy the **production** `user_...` ID — **development user IDs do NOT transfer to the production instance**.
   - Lock down production sign-up settings in Clerk Dashboard (allowlist / restricted sign-up as defense-in-depth alongside backend `CLERK_OPERATOR_USER_ID` verification).

2. **Reconcile Hostinger Runtime & Env Vars:**
   - **Frontend build-time env** (`.env.production` or Hostinger build environment variables *before* `npm run build`):
     - `VITE_TRACK_B_API_URL=` (empty for same-origin, or `https://manage.mujosaigon.com`)
     - `VITE_ONE_AUTH_TOKEN_URL=/api/one/auth-token`
     - `VITE_CLERK_AUTH_ENABLED=true`
     - `VITE_CLERK_PUBLISHABLE_KEY=pk_live_...`
   - **Backend runtime env** (`backend/.env` / Hostinger Node env):
     - `NODE_ENV=production`
     - `PORT=3001`
     - `DATABASE_URL=...` (Azure PostgreSQL with `?sslmode=require`)
     - `ALLOWED_ORIGINS=https://manage.mujosaigon.com,https://auth.withone.ai,https://app.withone.ai,https://api.withone.ai` *(add your Clerk frontend domain if cross-origin, though same-origin SPA serving keeps `/api` on `manage.mujosaigon.com`)*
     - `CLERK_AUTH_ENABLED=true`
     - `CLERK_PUBLISHABLE_KEY=pk_live_...`
     - `CLERK_SECRET_KEY=sk_live_...`
     - `CLERK_OPERATOR_USER_ID=user_<prod-operator-id>` *(exact match from production Clerk instance)*
     - `ONE_SECRET_KEY`, `ONE_API_BASE=https://api.withone.ai/v1`, `ONE_SESSION_SECRET` (kept for `x-one-grant` HMAC signing), `ONE_OPERATOR_IDENTITY=operator`
     - `PROFILE_CREDENTIALS_ENCRYPTION_KEY=<64-hex>`
     - `SYNC_EXTENSION_ORIGIN=chrome-extension://<32-char-id>` & `SYNC_API_KEYS=[...]`
     - `INGEST_PIPELINE_ENABLED=false`, `M_MANAGEMENT_LISTINGS_CREATE_INVENTORY=false`
   - **Important Runtime Check:** Ensure Hostinger runs `node:22.x` (`>=20.9.0` required by Clerk SDKs), builds with repo-root `npm run build`, and starts `node backend/dist/index.js` (`npm run start`). (Also bump `Dockerfile` base image from `node:20-alpine` to `node:22-alpine` if Docker is used later.)

3. **Update [`docs/guides/deployment/deployment-guide.md`](../../guides/deployment/deployment-guide.md) (consolidated under `docs/guides/deployment/` per `docs/README.md`):**
   - Replace `GET /api/health` reference with actual routes (`GET /health` or `GET /api/one/operator-session` / `GET /api/auth/me`, noting `/api/health` returns `404`).
   - Replace `"Settings"` with **"Administration -> Integrations"**.
   - Document the required `CLERK_*` / `VITE_CLERK_*` variables and confirm all 23 Prisma migrations are already synced.

---

### Phase 4 — End-to-End Acceptance Checklist

Before merging `dev` -> `main` and pushing to production:
- [ ] Clean working tree (no leaked `.html` session files, no `.env` files tracked).
- [ ] `npm run typecheck` passes (`frontend/`).
- [ ] Frontend tests pass cleanly in PowerShell (with `VITE_ONE_AUTH_TOKEN_URL` unset) — all 22+ suites green.
- [ ] Backend `npm run typecheck` (`npx tsc --noEmit` if Prisma DLL locked by dev server) and `npm test` — all suites green with **legacy cookie acceptance tests inverted to assert `401` rejection**.
- [ ] `cd backend && npm run verify-ingestion` passes using Clerk JWT auth (no `CLERK_AUTH_ENABLED=false` bypass).
- [ ] `npm run build` succeeds and emits fresh root `dist/` and `backend/dist/`.
- [ ] Live production smoke check on `https://manage.mujosaigon.com`:
  1. Unauthenticated `GET /api/otas/mappings` returns `401` JSON.
  2. Signed-in unauthorized Clerk user receives `403` and sees `"This account is not authorized."` with `<UserButton />` / sign-out.
  3. Signed-in operator immediately accesses Dashboard, **OTAs** (`/otas/mapping`, `/otas/profiles`, `/otas/sync-logs`), and **Administration -> Integrations** with zero secondary password prompt.
  4. WithOne `Connect Google Sheets/Drive/Gmail` popup (`x-one-grant` -> `/api/one/auth-token`) and Chrome extension `/api/sync/v1/status` continue returning `200 OK`.
