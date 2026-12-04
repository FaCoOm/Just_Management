# TanStack Start Migration Plan (`Just_Management`)

**Status:** Proposed — Awaiting Pre-Phase-1 Decisions | **Date:** 2026-12-04 | **Branch:** `dev`
**Background Consultation:** [`docs/analysis/framework-migration-consultation.md`](../../analysis/framework-migration-consultation.md)

---

## Pre-Execution Decisions Required Before Phase 1

1. **Git Checkpoint for Existing Uncommitted Clerk Work:**
   The working tree on `dev` already contains an uncommitted `@clerk/react` (`^6.20.1`) + `@clerk/express` (`^2.1.103`) rollout ([`frontend/src/main.tsx`](../../../frontend/src/main.tsx), [`backend/src/operator-auth.ts`](../../../backend/src/operator-auth.ts), [`docs/clerk-operator-rollout.md`](../../clerk-operator-rollout.md)).
   * **Choice:** Commit/checkpoint current Clerk changes first *(recommended)*, or apply Phase 1 directly on top while preserving `ClerkGate` / `operator-auth.ts` semantics.
2. **Phase 1 Build & Serving Mode:**
   * **Option A — TanStack Start SPA Mode (`spa: { enabled: true }`) *(Recommended for Phase 1)*:** Emits static client assets compatible with [`scripts/sync-dist.mjs`](../../../scripts/sync-dist.mjs) and Express static serving (`../../dist` in [`backend/src/index.ts`](../../../backend/src/index.ts)). Zero production hosting/Hostinger changes.
   * **Option B — TanStack Start Full SSR Server (Nitro / `srvx` or Express `fetch` wrapper):** Emits `dist/client` + `dist/server`, requiring updates to [`scripts/sync-dist.mjs`](../../../scripts/sync-dist.mjs), [`Dockerfile`](../../../Dockerfile), and production startup so Express serves `dist/client` and forwards non-`/api/*` requests to Start's `fetch` handler.

---

## Phase 1: Migrate `frontend/` Only to TanStack Start (Backend Stays on Express `:3001`)

### Scope
* **Changed:** `frontend/` only (`package.json`, `vite.config.ts`, `tsconfig.app.json`, `src/router.tsx`, `src/routes/*`, `src/start.ts`, `src/main.tsx` / `__root.tsx`, `src/test/router.test.tsx`).
* **Unchanged:** All of `backend/` (Express `:3001`, Prisma, `chokidar`, `/api/sync/v1`, `/api/one/*`, `backend/src/operator-auth.ts`).

### Technical Changes
1. **Dependencies (`frontend/package.json`):**
   * Install `@tanstack/react-start` (matching `@tanstack/react-router` `^1.169.1`).
   * Keep `@clerk/react` in SPA Mode (Option A) or migrate to `@clerk/tanstack-react-start` (`clerkMiddleware()` in `src/start.ts` + `<ClerkProvider>` in `src/routes/__root.tsx`) for SSR Mode (Option B).
2. **Vite Configuration (`frontend/vite.config.ts`):**
   * Register `tanstackStart(...)` **before** `viteReact()` (`@vitejs/plugin-react`), retaining `envDir: "../"`, `cors: false`, `@` alias (or `tsconfigPaths`), and `/api` → `http://localhost:3001` dev proxy.
3. **File-Based Routing (`frontend/src/routes/`):**
   * Create `src/routes/__root.tsx` wrapping `<QueryClientProvider>`, `<ThemeProvider>`, `<SidebarProvider>`, `<AppSidebar />`, `<Outlet />`, `<Toaster />`, and `ClerkGate` (or `<ClerkProvider>` + `<HeadContent />` / `<Scripts />`).
   * Convert the 20 lazy routes from [`frontend/src/router.tsx`](../../../frontend/src/router.tsx) into file-based routes generating `src/routeTree.gen.ts`:
     * `/` (`index.tsx`)
     * `/reservations`, `/check-in-out`, `/guests`
     * `/rooms`, `/rooms/types`, `/rooms/availability`
     * `/housekeeping`, `/dining-events`, `/rate-manager`, `/billing`, `/channels`
     * `/otas/mapping`, `/otas/profiles`, `/otas/sync-logs`
     * `/staff`, `/maintenance`, `/security`, `/tax-export`, `/settings/integrations`
   * Update [`frontend/src/router.tsx`](../../../frontend/src/router.tsx) to export `getRouter()` using `routeTree` from `./routeTree.gen`.
4. **Tests & Verification:**
   * Update [`frontend/src/test/router.test.tsx`](../../../frontend/src/test/router.test.tsx) to use `getRouter()` and verify all 20 routes (including `/otas/*`).
   * Run `npm run typecheck`, `npm run test:frontend`, `npm run build` (verify `sync-dist.mjs` if Option A), and `cd backend && npm run typecheck && npm test`.

---

## Phase 2: Migrate User-Facing Express Endpoints to TanStack Start Server Functions / Routes

### Scope
Incrementally move UI-consumed endpoints out of [`backend/src/index.ts`](../../../backend/src/index.ts) and `backend/src/routes/*` into TanStack Start while reusing existing `backend/src/services/*` directly:

1. **Server Middleware (`src/start.ts`):**
   * Configure `createStart(() => ({ requestMiddleware: [csrfMiddleware, clerkMiddleware()] }))` with `createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })`.
   * Enforce `CLERK_OPERATOR_USER_ID` / role check in server function middleware matching [`backend/src/operator-auth.ts`](../../../backend/src/operator-auth.ts).
2. **JSON / Query Endpoints → `createServerFn`:**
   * Migrate dashboard summary, properties, rooms, reservations, check-in/out, folios, tenants, stay registrations, stay experiences, guest requests, maintenance, dining events, staff, rates, and OTA operator views.
   * Replace corresponding boilerplate in [`frontend/src/lib/repositories/rest-repositories.ts`](../../../frontend/src/lib/repositories/rest-repositories.ts) with typed server function calls inside `frontend/src/hooks/*`.
3. **Binary / Multipart / REST Endpoints → `server.handlers`:**
   * Keep file downloads (`/api/tax-export/download` XLSX) and multipart uploads (`/api/ingest/*`) as TanStack Start server routes (`createFileRoute(...)({ server: { handlers: { GET, POST } } })`).
4. **Guardrails:**
   * Keep Prisma (`sanitizeDatabaseUrl()`), `googleapis`, `xlsx`, and `CLERK_SECRET_KEY` strictly inside server handlers/functions.
   * Keep date calculations pinned to `Asia/Ho_Chi_Minh` to avoid SSR hydration mismatches.

---

## Phase 3: Consolidate Hosting, Background Watcher & Machine Boundaries

1. **Machine & Background Boundaries (Keep Isolated):**
   * Keep `/api/sync/v1/*` (`X-Sync-Api-Key` + `chrome-extension://` CORS for `../Just_Automate`), `POST /api/one/webhook` (raw-body HMAC), and `startFolderWatcher()` (`chokidar`) in either:
     * **3A (Single Node Entry):** A custom Node `src/server.ts` (`createServerEntry`) or Express wrapper serving `dist/client`, mounting `/api/sync/v1` + `/api/one/webhook` before Start's `fetch` handler, and booting `startFolderWatcher()` once on startup.
     * **3B (2-Process Monorepo Split):** TanStack Start serves web UI + user APIs; `backend/` runs purely as the background ingestion + extension sync service.
2. **Build, Docker & CI Alignment:**
   * Update root `package.json`, `.github/workflows/ci.yml`, and [`Dockerfile`](../../../Dockerfile) (upgrade `node:20-alpine` → `node:22-alpine` to match `engines.node: "22.x"` and ensure Clerk SDK `>=20.9.0` compatibility).
   * Retire [`scripts/sync-dist.mjs`](../../../scripts/sync-dist.mjs) once Express SPA fallback is superseded.
   * Update `AGENTS.md` hierarchy to reflect the final TanStack Start layout.
