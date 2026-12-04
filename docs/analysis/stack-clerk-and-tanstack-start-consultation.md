# Tech Stack, Clerk Auth & TanStack Start Migration Consultation

**Date:** 2026-12-04 | **Branch:** `dev` | **Commit Base:** `d34190e` (plus uncommitted Clerk rollout in working tree)
**Related Docs:** [`docs/README.md`](../README.md), [`docs/clerk-authentication-unified.md`](../clerk-authentication-unified.md), [`docs/clerk-operator-rollout.md`](../clerk-operator-rollout.md)

---

## 1. Current Product Architecture Baseline

`Just_Management` is an **npm workspaces monorepo** (`frontend`, `backend`) targeting Node `22.x` (`Dockerfile` currently uses `node:20-alpine`):

* **Frontend (`frontend/`):** React 19 + Vite 7 SPA, `@tanstack/react-router` (20 programmatic `lazyRouteComponent` routes), `@tanstack/react-query`, `@tanstack/react-table` / `react-virtual`, Tailwind CSS v4, shadcn/ui (`new-york`), React Hook Form + Zod, Recharts, `@withone/auth`, Vitest + Testing Library.
* **Transport Layer:** `createRestRepositories()` (`frontend/src/lib/repositories/rest-repositories.ts`) over `/api/*` (Vite dev proxy to `:3001`; production `scripts/sync-dist.mjs` mirrors `frontend/dist/` → root `dist/` for single-origin Express serving).
* **Backend (`backend/`):** Express 4 + TypeScript (`NodeNext`) + Prisma 6 (`backend/prisma/schema.prisma`) → Azure PostgreSQL Flexible Server (`?sslmode=require`), `chokidar` folder watcher, `xlsx`, `googleapis`, WithOne passthrough/webhooks, and `/api/sync/v1` Chrome extension bridge (`Just_Automate`).

### Why `README.md` Lags Behind Code
* `README.md` was scoped as a Track A → Track B migration quickstart, omitting UI libraries, `googleapis`/`chokidar`/`xlsx`, `Dockerfile`, and newer endpoints (`/api/sync/v1`, `/api/one/*`, `/api/otas/*`, `/api/inventory/*`, `/api/folios`, `/api/tenants`, `/api/check-in-out`).

---

## 2. Clerk Integration Assessment (`app_3Myp2aDzTtqhTZlJdHXTOI693aM`)

### Framework Selection & Scope
* Because the codebase splits a **React + Vite** SPA from an **Express** API server, Clerk **must** run on both sides (`@clerk/react` / `@clerk/tanstack-react-start` + `@clerk/express`)—not frontend-only, and **not** Next.js / React Router framework presets.
* Clerk handles **sessions, cookies, JWT refresh, and user UI** out of the box, and provides **Organizations/RBAC + `publicMetadata`** primitives, while **route/UI enforcement** and optional DB-level property/`staff` scoping stay in app code.

### Repo-Specific Boundaries
1. **Env files:** `frontend/vite.config.ts` sets `envDir: "../"` (root `.env` owns `VITE_*`), while `backend/src/index.ts` loads `backend/.env` (`CLERK_SECRET_KEY`).
2. **Excluded machine/public endpoints:** `/health`, `/api/sync/v1/*` (`X-Sync-Api-Key`), `POST /api/one/webhook` (HMAC raw body), `POST /api/one/auth-token` (`x-one-grant`), and static SPA assets (`../../dist`).
3. **Existing `one_operator_session` cookie (`backend/src/routes/one.ts`):** Password-gated (`ONE_OPERATOR_PASSWORD`) cookie protecting `/api/ingest/*`, `/api/one/connections*`, `/api/otas/*`, `/api/inventory/*`, `/api/operator/browser-approvals`.
   * *Working-tree status:* Staged rollout already exists in uncommitted files (`backend/src/operator-auth.ts`, `frontend/src/main.tsx` `ClerkGate`, `docs/clerk-operator-rollout.md`).

---

## 3. Unified Framework Consultation & Proposal

### Framework Comparison for `Just_Management`
| Option | Fit | Summary |
|---|---|---|
| **Keep React (Vite) + Express** | Strongest stability | Already single-origin via `sync-dist.mjs`; preserves `chokidar`, `/api/sync/v1`, and raw-body webhooks cleanly. |
| **TanStack Start (Selected Target)** | Best unified migration fit | Reuses React 19, Vite 7, TanStack Router/Query, Tailwind v4; official `@clerk/tanstack-react-start`; exposes Fetch server entry (`createServerEntry`) mountable in Express or Nitro/`srvx`. |
| **Next.js (App Router)** | High rewrite cost | Replaces Vite + TanStack Router; requires `"use client"` boundaries and custom Node server/worker for `chokidar` + `/api/sync/v1`. |

### Non-Negotiable Architecture Constraints
1. **Persistent Node runtime required:** `startFolderWatcher()` (`chokidar`) and `operationsEvents` cannot run on stateless serverless endpoints.
2. **Extension sync isolation:** `/api/sync/v1/*` CORS (`chrome-extension://`) and `X-Sync-Api-Key` checks must stay isolated from browser/Clerk auth and remain compatible with `../Just_Automate`.
3. **Server-only bundling boundary:** Prisma, `googleapis`, `xlsx`, `chokidar`, and `CLERK_SECRET_KEY` must never enter client bundles.
4. **Vietnam business clock (`Asia/Ho_Chi_Minh`):** Keep date keys consistent between server and client to avoid SSR UTC-vs-UTC+7 hydration mismatches.

### Phased Migration Proposal (TanStack Start)
* **Phase 1 — Migrate `frontend/` only to TanStack Start (keep `backend/` Express on `:3001`):**
  * Convert `frontend/src/router.tsx` (20 programmatic routes) → file-based routes (`src/routes/__root.tsx` + `src/routeTree.gen.ts`) and `getRouter()`.
  * Update `frontend/vite.config.ts` (`tanstackStart()` before `viteReact()`, preserving `envDir: "../"`).
  * Adapt working-tree `ClerkGate` (`@clerk/react`) → `@clerk/tanstack-react-start` (`src/start.ts` + `__root.tsx`) or preserve `ClerkGate` in SPA mode.
  * **Pending user choices before Phase 1 execution:**
    1. Checkpoint/commit existing uncommitted `@clerk/react` + `@clerk/express` changes on `dev` first, or migrate directly on top.
    2. Choose **Option A: TanStack Start SPA Mode (`spa: { enabled: true }`)** (preserves `scripts/sync-dist.mjs` + Express serving `../../dist`) vs **Option B: Full SSR Server** (Nitro/`srvx` or Express mounting Start's `fetch` handler).
* **Phase 2 — Incremental Server Functions / Routes:**
  * Migrate user-facing routes from `backend/src/index.ts` and `backend/src/routes/*` into TanStack Start `createServerFn` / `server.handlers` calling existing `backend/src/services/*`.
* **Phase 3 — Hosting Consolidation:**
  * Serve TanStack Start + `/api/sync/v1` + `/api/one/webhook` + `startFolderWatcher()` from a unified Node server (or split web app vs worker/sync service), updating `Dockerfile` (`node:22-alpine`), CI, and `AGENTS.md`.
