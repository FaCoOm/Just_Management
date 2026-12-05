# Clerk Authentication — Unified Architecture & Setup Guide (`Just_Management`)

This document assesses [`docs/authentication-clerk.md`](./authentication-clerk.md) against the actual `Just_Management` monorepo and defines the complete, unified **React (Vite) + Express** Clerk integration plan.

- **Clerk Application ID:** `app_3Myp2aDzTtqhTZlJdHXTOI693aM` (Dashboard-selected)
- **Active Architecture:** `frontend/` (React 19 + Vite 7 + TanStack Router + TanStack Query + Tailwind v4 + shadcn/ui) → REST repositories (`Authorization: Bearer <token>`) → `backend/` (Express 4 + Prisma 6 + Azure PostgreSQL)

---

## 1. Assessment of `docs/authentication-clerk.md`

[`docs/authentication-clerk.md`](./authentication-clerk.md) is Clerk's generic **React frontend** setup prompt. Running it unmodified against this repository would cause several breakages:

| Area in `docs/authentication-clerk.md` | Gap / Conflict in `Just_Management` | Unified Resolution |
|---|---|---|
| **Root `npx -y clerk@latest init`** (Step 1a) | Repo root [`package.json`](../package.json) has no `react`, `vite`, or `express` deps (`workspaces: ["frontend", "backend"]`). Auto-detection at root will fail or misdetect. | Install/configure packages per workspace (`frontend` and `backend`) explicitly; use `npm` (`package-lock.json`), **not** `pnpm` (despite root `pnpm-lock.yaml` existing alongside `package-lock.json` and CI using `npm ci`). |
| **React-only scope** (Step 2–3) | User selected **React** in the Dashboard, so the doc omits the **Express** backend (`@clerk/express`). Without backend JWT verification, all core `/api/*` routes in [`backend/src/index.ts`](../backend/src/index.ts) remain unauthenticated. | Integrate **both** `@clerk/react` (or `@clerk/clerk-react`) in `frontend/` and `@clerk/express` in `backend/`. |
| **Environment file location** (Step 1a / Critical rules) | `clerk@latest init` expects `frontend/.env`, whereas [`frontend/vite.config.ts`](../frontend/vite.config.ts) sets `envDir: "../"` (root `.env` is canonical for `VITE_*`) and [`backend/src/index.ts`](../backend/src/index.ts) loads `backend/.env`. | Put `VITE_CLERK_PUBLISHABLE_KEY` in **root `.env`** (and `.env.example`), and `CLERK_SECRET_KEY` + `CLERK_PUBLISHABLE_KEY` in **`backend/.env`** (and `backend/.env.example`). |
| **`shadcn/ui` root check** (Step 5) | Checks for `components.json` at repo root and matches `pnpm-lock.yaml` first. Here `components.json` is at [`frontend/components.json`](../frontend/components.json) with Tailwind v4 in [`frontend/src/index.css`](../frontend/src/index.css). | Install `@clerk/ui` in `frontend/` with `npm install -w frontend @clerk/ui` and import `@clerk/ui/themes/shadcn.css` in `frontend/src/index.css`. |
| **Existing auth & protected boundaries** (`## Existing authentication`) | Does not account for `/api/sync/v1` (Chrome extension API keys), `/api/one/webhook` (HMAC), `/api/one/auth-token` (`x-one-grant`), `@withone/auth` (Google/Notion OAuth), or `one_operator_session` cookie auth. | Strictly exclude machine/webhook endpoints from Clerk; keep `@withone/auth` for third-party OAuth; follow an explicit cutover plan for `one_operator_session`. |
| **Single-origin SPA fallback** | [`backend/src/index.ts`](../backend/src/index.ts) serves `../../dist/index.html` for non-`/api/*` routes. Global `requireAuth()` would block `index.html` and JS/CSS assets from loading. | Scope Clerk API enforcement strictly to `/api/*` routes (excluding public/machine exceptions), never the SPA fallback. |
| **Hardcoded sidebar user UI** | [`frontend/src/components/app-sidebar.tsx`](../frontend/src/components/app-sidebar.tsx) renders a hardcoded placeholder user (`Robert Austin` / `robert@justmanagement.co`). | Replace the placeholder footer with Clerk `<UserButton />` + `useUser()` profile display and sign-in/out controls. |
| **Direct `fetch()` bypasses** | [`frontend/src/pages/settings/integrations-page.tsx`](../frontend/src/pages/settings/integrations-page.tsx) (`submitForm`, `runPipeline`) calls `fetch()` directly outside [`rest-repositories.ts`](../frontend/src/lib/repositories/rest-repositories.ts). | Route those requests through `rest-repositories.ts` (or pass the Clerk Bearer token consistently) so authenticated backend routes succeed. |

---

## 2. Existing Authentication & Route Classification Matrix

Per `## Existing authentication` in [`docs/authentication-clerk.md`](./authentication-clerk.md), existing auth mechanisms must be mapped and approved before modification:

| Surface / Route Prefix | Current Auth Mechanism | Target Clerk Behavior | Reason |
|---|---|---|---|
| `GET /health` | None (public) | **Exclude from Clerk** | Health probes / load balancer checks. |
| `/api/sync/v1/*` | `X-Sync-Api-Key` + `SYNC_EXTENSION_ORIGIN` ([`backend/src/sync/auth.ts`](../backend/src/sync/auth.ts)) | **Exclude from Clerk** | Machine-to-machine Chrome extension bridge (`Just_Automate`), mounted *before* global middleware. |
| `POST /api/one/webhook` | HMAC `X-Withone-Signature` ([`backend/src/routes/one.ts`](../backend/src/routes/one.ts)) | **Exclude from Clerk** | Server-to-server webhook callback from WithOne. |
| `POST /api/one/auth-token` | Signed `x-one-grant` header ([`backend/src/routes/one.ts`](../backend/src/routes/one.ts)) | **Exclude from Clerk** | Short-lived grant verification for `@withone/auth` popup. |
| Core dashboard & ops `/api/*` (`/properties`, `/dashboard/summary`, `/reservations`, `/rooms`, `/maintenance`, `/tenants`, `/stay-registrations`, `/guest-requests`, `/stay-experiences`, `/check-in-out`, `/folios`, `/tax-export/*`, `/dining-events`, `/staff`, `/security/audit`, `/rates`, `/channels`, `/external-accounts`, `/guests`, `/stats/occupancy`, `/integrations/status`) | **None** | **Protect with Clerk (`requireApiAuth`)** | Closes unauthenticated access to hospitality & PII endpoints. |
| Operator / ingest / OTA / inventory routes (`/api/ingest/*`, `/api/one/auth-grant`, `/api/one/connections*`, `/api/otas/*`, `/api/channel-listings/*`, `/api/sync-runs*`, `/api/sync-dead-letters/*`, `/api/inventory/*`, `/api/operator/browser-approvals`) | `one_operator_session` HMAC cookie (`ONE_OPERATOR_PASSWORD`) | **Requires decision (see §3)** | Either keep as secondary operator gate during transition, or replace with Clerk user/org auth. |
| Static SPA (`/*`, `../../dist/index.html`) | None | **Exclude from Clerk** | Browser must load the React app to render `<SignIn />`. |

> **Note:** `@withone/auth` (`ConnectIntegrationButton.tsx`) connects third-party Google Sheets/Drive/Gmail/Notion accounts for an already-signed-in operator. Keep it separate from Clerk user authentication.

---

## 3. Operator Session Cutover Decision (Choose Before Implementation)

- **Option A — Phased Cutover (Lowest Risk, Recommended First):**
  1. Add Clerk auth across all React routes + all `/api/*` user routes (so every operator must sign in with Clerk first).
  2. Temporarily keep `one_operator_session` on `/api/ingest/*`, `/api/one/*`, `/api/otas/*`, `/api/inventory/*`, `/api/operator/*` so existing CLI/verification harnesses (`backend/scripts/verify-ingestion.ts`, `backend/test/*`) keep passing untouched.
  3. In a follow-up PR, retire `one_operator_session` in favor of Clerk user/role checks and update `verify-ingestion.ts` / backend route tests.
- **Option B — Full Replacement Immediately:**
  Replace `requireIngestOperatorSession` and `requireOperatorSession` with Clerk auth + role/org checks in one pass, and update `backend/scripts/verify-ingestion.ts` and all operator API tests to supply a test-only auth harness.

---

## 4. Unified Implementation Specification

### Step 1 — Install Packages (npm Workspaces)

Do **not** run `clerk@latest init` at repo root or use `pnpm`. Install explicitly per workspace using `npm`:

```bash
# 1. Link / verify existing Clerk app (from user's host terminal if keys are needed)
npx -y clerk@latest auth login
npx -y clerk@latest link --app app_3Myp2aDzTtqhTZlJdHXTOI693aM

# 2. Install frontend Clerk SDK + shadcn/ui theme package
npm install -w frontend @clerk/react @clerk/ui

# 3. Install backend Clerk Express SDK
npm install -w backend @clerk/express
```

*(If installing Core 2 `@clerk/clerk-react` instead of `@clerk/react`, verify the installed major version and align `<SignedIn>`/`<SignedOut>` vs `<Show>` and `@clerk/themes` vs `@clerk/ui` accordingly.)*

---

### Step 2 — Environment Variables

1. **Root `.env` and `.env.example`** (read by Vite via `envDir: "../"`):
   ```env
   VITE_CLERK_PUBLISHABLE_KEY=pk_test_...
   ```
2. **`backend/.env` and `backend/.env.example`** (read by Express):
   ```env
   CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   ```
3. **Never** put `CLERK_SECRET_KEY` in root `.env`, `frontend/.env`, or client code.
4. Update [`backend/src/config/env-validator.ts`](../backend/src/config/env-validator.ts) (recommend/warn or require `CLERK_SECRET_KEY` outside `NODE_ENV=test` / `INGEST_VERIFICATION_ISOLATED=true`) and [`scripts/verify-prod-env.mjs`](../scripts/verify-prod-env.mjs) for production deploys.

---

### Step 3 — Frontend Integration (`frontend/`)

1. **Global CSS ([`frontend/src/index.css`](../frontend/src/index.css)):**
   Add the Clerk shadcn theme import after Tailwind v4 imports:
   ```css
   @import "tailwindcss";
   @import "tw-animate-css";
   @import "@clerk/ui/themes/shadcn.css";
   ```

2. **Root Provider ([`frontend/src/main.tsx`](../frontend/src/main.tsx)):**
   Wrap the app with `<ClerkProvider publishableKey={import.meta.env.VITE_CLERK_PUBLISHABLE_KEY} appearance={{ theme: shadcn }}>` inside `<ThemeProvider>` (or outside `<QueryClientProvider>`). Validate `VITE_CLERK_PUBLISHABLE_KEY` loudly on startup in non-test environments.

3. **Token Bridge ([`frontend/src/lib/repositories/rest-repositories.ts`](../frontend/src/lib/repositories/rest-repositories.ts) & [`frontend/src/pages/settings/integrations-page.tsx`](../frontend/src/pages/settings/integrations-page.tsx)):**
   - Register a token getter (or accept `getToken: () => Promise<string | null>` from Clerk `useAuth()` / a registered module-level resolver updated by a bridge component inside `<ClerkProvider>`).
   - Attach `Authorization: Bearer ${token}` to **all** repository helpers (`getJson`, `postJson`, `putJson`, `patchJson`, `postEmpty`, `deleteJson`, `postForm`, `otaRequest`, `inventoryRequest`) and to `submitForm` / `runPipeline` (or move those two calls into `rest-repositories.ts`).
   - [`backend/src/index.ts`](../backend/src/index.ts) already includes `"Authorization"` in `cors({ allowedHeaders })` and `credentials: true`.

4. **Route Gate & Sidebar User Controls ([`frontend/src/router.tsx`](../frontend/src/router.tsx), [`frontend/src/components/app-sidebar.tsx`](../frontend/src/components/app-sidebar.tsx)):**
   - In `RootLayout` (`router.tsx`), gate the authenticated shell (`SidebarProvider` + `<Outlet />`) so:
     - While `!isLoaded`: render a clean loading state (prevents unauthenticated React Query fetches from firing early).
     - When signed out: render a centered Clerk `<SignIn />` view (no `QueryClient` dashboard fetches).
     - When signed in: render `AppSidebar` + `<Outlet />`.
   - In `AppSidebar` (`SidebarFooter`), replace the hardcoded `"Robert Austin"` / `robert@justmanagement.co` block with `<UserButton />` + `user?.fullName` / `user?.primaryEmailAddress?.emailAddress` from `useUser()`.

---

### Step 4 — Backend Integration (`backend/`)

1. **Middleware Ordering in [`backend/src/index.ts`](../backend/src/index.ts):**
   Keep `/api/sync/v1` mounted **first** (before global middleware), then attach `clerkMiddleware()` **after** `cors()` and `express.json()`:
   ```ts
   // 1. Extension sync boundary (isolated CORS + X-Sync-Api-Key) — stays FIRST
   app.use("/api/sync/v1", registerSyncRoutes(prisma, registerExtensionIngestRoutes));

   // 2. Global CORS, compression, JSON parsing
   app.use(cors({ ... }));
   app.use(compression() as unknown as express.RequestHandler);
   app.use(express.json({ limit: "1mb" }));

   // 3. Clerk auth context parsing (does NOT block routes by itself)
   app.use(clerkMiddleware());
   ```

2. **API-Only Auth Guard (`requireApiAuth`):**
   Create a small Express middleware (e.g. `backend/src/middleware/clerk-auth.ts`) using `getAuth(req)` from `@clerk/express`:
   - If `!auth?.userId`, return **`401` JSON** (`res.status(401).json({ error: "Authentication required" })`) rather than redirecting to HTML (REST APIs must return `401` JSON, not `302` redirects).
   - Mount `requireApiAuth` on `/api/*` **except**:
     - `/api/sync/v1/*` (already handled before `clerkMiddleware()`)
     - `POST /api/one/webhook` (HMAC verified)
     - `POST /api/one/auth-token` (`x-one-grant` verified)
     - (And keep `GET /health` and the `dist/` SPA static fallback unauthenticated.)
   - **Important:** Do **not** break `POST /api/one/webhook` raw-body HMAC verification when ordering middleware.
   - **Test/Verification Compatibility:** In `NODE_ENV === "test"` or `INGEST_VERIFICATION_ISOLATED === "true"`, keep Vitest suites (`backend/test/setup.ts`) and `verify-ingestion.ts` able to run cleanly (either via Clerk test middleware/mocked `getAuth` in unit tests and an explicit isolated-verification flag or Clerk token in `verify-ingestion.ts`).

---

## 5. Verification & Post-Setup Checklist

1. **Automated Checks:**
   - Frontend: `npm run typecheck && npm run test:frontend && npm run build -w frontend`
   - Backend: `cd backend && npm run typecheck && npm test && npm run build`
   - Isolated ingest check: `cd backend && npm run verify-ingestion`
   - Full bundle: `npm run build` (verifies `scripts/sync-dist.mjs` mirrors `frontend/dist` → root `dist/`)
2. **Clerk CLI Check & Manual Browser Smoke Test:**
   - Run `npx -y clerk@latest doctor`
   - Boot `npm run dev`, open `http://localhost:5173`:
     - Verify signed-out visitors see `<SignIn />` and unauthenticated `GET /api/dashboard/summary` returns `401` JSON.
     - Sign in with a test user (`app_3Myp2aDzTtqhTZlJdHXTOI693aM`), verify `<UserButton />` replaces the `"Robert Austin"` placeholder in `AppSidebar`, and confirm dashboard, reservations, and integrations requests include `Authorization: Bearer ...` and succeed.
     - Confirm `/api/sync/v1/status` and `/health` still obey their existing contracts.
3. **Production Deployment Handoff:**
   - Verify Node `>=20.9.0` on host (`Dockerfile` currently uses `node:20-alpine` — verify exact patch `>=20.9.0`, or bump `Dockerfile` to `node:22-alpine` to match `package.json` `engines.node: "22.x"`).
   - Configure production `VITE_CLERK_PUBLISHABLE_KEY`, `CLERK_PUBLISHABLE_KEY`, and `CLERK_SECRET_KEY` on Hostinger / production host before running `npx -y clerk@latest deploy --mode agent --domain <domain>`.
