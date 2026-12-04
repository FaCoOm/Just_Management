# Framework Migration Consultation (`Just_Management`)

**Date:** 2026-12-04 | **Branch:** `dev` | **Selected Target:** TanStack Start (Phased Migration)
**Related:** [`stack-clerk-and-tanstack-start-consultation.md`](./stack-clerk-and-tanstack-start-consultation.md) | **Execution Plan:** [`../plans/active/tanstack-start-migration-plan.md`](../plans/active/tanstack-start-migration-plan.md)

---

## 1. Context & Problem Statement

`Just_Management` currently runs as an **npm workspaces monorepo** splitting:
* **`frontend/`**: React 19 + Vite 7 + `@tanstack/react-router` (20 client-side `lazyRouteComponent` routes) + `@tanstack/react-query` + Tailwind CSS v4 + shadcn/ui + `@clerk/react` (`^6.20.1`).
* **`backend/`**: Express 4 (`^4.22.3`) + Prisma 6 + Azure PostgreSQL (`backend/prisma/schema.prisma`), `@clerk/express` (`^2.1.103`), `chokidar` folder watcher, `googleapis`, `xlsx`, and isolated extension sync (`/api/sync/v1`).

The core architectural question assessed in this consultation:
1. Should `Just_Management` stay on its **React (Vite) + Express** split or adopt a **unified full-stack framework**?
2. If migrating to a unified framework (specifically to simplify Clerk integration, full-stack typing, and framework alignment), which framework fits best and what breaks in the current codebase?

---

## 2. Recommendation: Stay vs. Migrate

### Baseline Assessment: Why Staying on React (Vite) + Express Still Works Well
* **Single-origin deployment already exists:** Root `npm run build` compiles `frontend/` and `backend/`, runs [`scripts/sync-dist.mjs`](../../scripts/sync-dist.mjs) to mirror `frontend/dist/` → root `dist/`, and [`backend/src/index.ts`](../../backend/src/index.ts) serves both `/api/*` and the SPA fallback (`../../dist/index.html`) from one Express process.
* **Local dev is already unified:** `npm run dev` runs both workspaces via `concurrently`, and [`frontend/vite.config.ts`](../../frontend/vite.config.ts) proxies `/api` to `http://localhost:3001`.
* **Internal ops dashboard:** All 20 routes are authenticated back-office operations where SSR/SEO provides minimal value.
* **Pain points solvable without a framework rewrite:** Introducing a `shared/` workspace for DTOs/Zod schemas, modularizing the ~22 inline endpoints out of [`backend/src/index.ts`](../../backend/src/index.ts), and enabling the staged `@clerk/react` + `@clerk/express` rollout ([`docs/clerk-operator-rollout.md`](../clerk-operator-rollout.md)) address coupling and auth without rewriting routing.

### Decision: When Unifying, Choose **TanStack Start**
Because a unified full-stack framework was still preferred, **TanStack Start** (`@tanstack/react-start`) is the clear best fit over Next.js or React Router v7.

| Candidate | Alignment with Current Stack | Rewrite Cost | Clerk Support | Non-HTTP / Extension Fit |
|---|---|---|---|---|
| **TanStack Start** *(Chosen)* | **High** — already uses React 19, Vite 7, `@tanstack/react-router`, `@tanstack/react-query`, Tailwind v4 | **Low–Moderate** (incremental via `spa: { enabled: true }` or Fetch `createServerEntry`) | First-party `@clerk/tanstack-react-start` | Needs custom Node host/Express wrapper for `chokidar` + `/api/sync/v1` |
| **Next.js (App Router)** | **Low** — replaces Vite & TanStack Router | **High** — requires `"use client"` boundaries across Radix/Recharts/TanStack Table + rewrites build/deploy | First-party `@clerk/nextjs` | Harder to host `chokidar` & raw CORS `/api/sync/v1` without custom server/worker |
| **React + Vite + NestJS/Fastify** | **Moderate** — keeps frontend intact, changes backend only | **Moderate** (backend routes only) | `@clerk/react` + custom guard | Cleanest if only backend structure is the pain point (not unified) |

---

## 3. Codebase Transferability Audit

### Transfers with Minimal Changes (~70% of Core Logic)
* **Schema & Migrations:** [`backend/prisma/schema.prisma`](../../backend/prisma/schema.prisma) and 23 Azure-safe migrations (`backend/prisma/migrations/`).
* **Domain Services & Pure Logic:** `backend/src/services/*`, `backend/src/ingest/{normalizer,parser,pipeline,contracts}.ts`, `backend/src/lib/{prisma,rooms-source-of-truth,listings-source-of-truth,dynamic-room-titles}.ts`, `backend/src/tax-export/service.ts`, and `backend/src/integrations/*`.
* **UI Components & Design System:** `frontend/src/index.css` (Tailwind v4 `@theme inline`), 55 primitives in `frontend/src/components/ui/`, domain page components, and `frontend/src/lib/vietnam-time.ts`.

### Requires Rewriting / Refactoring
* **Routing & Bootstrap:** [`frontend/src/router.tsx`](../../frontend/src/router.tsx) (20 programmatic `lazyRouteComponent` routes) → file-based routes generating `src/routeTree.gen.ts` + `getRouter()`; [`frontend/src/main.tsx`](../../frontend/src/main.tsx) → `__root.tsx` (`shellComponent` with `<HeadContent />` / `<Scripts />`).
* **Bundler & Build Pipeline:** [`frontend/vite.config.ts`](../../frontend/vite.config.ts) (`tanstackStart()` before `viteReact()`) and [`scripts/sync-dist.mjs`](../../scripts/sync-dist.mjs) (if moving off static `frontend/dist/`).
* **Transport & Auth Middleware:** [`frontend/src/lib/repositories/rest-repositories.ts`](../../frontend/src/lib/repositories/rest-repositories.ts) (gradually replaced by `createServerFn` in Phase 2) and [`backend/src/index.ts`](../../backend/src/index.ts) (1,352 lines).

---

## 4. Non-Negotiable Architecture Constraints

Any framework migration **must preserve** these invariants:

1. **Persistent Node.js Process (No Stateless Serverless):**
   * `startFolderWatcher()` (`chokidar`) and `operationsEvents` ([`backend/src/events/operations-events.ts`](../../backend/src/events/operations-events.ts)) require a long-lived Node runtime, guarded against Vite dev HMR re-initialization.
2. **Isolated Chrome Extension Bridge (`/api/sync/v1/*`):**
   * [`backend/src/sync/auth.ts`](../../backend/src/sync/auth.ts) enforces dedicated `chrome-extension://` CORS (`Vary: Origin`, `Cache-Control: no-store`) and `X-Sync-Api-Key` verification before global middleware, and must stay contract-compatible with `../Just_Automate`.
3. **Raw-Body WithOne Webhook (`POST /api/one/webhook`):**
   * [`backend/src/routes/one.ts`](../../backend/src/routes/one.ts) requires unparsed request bytes for HMAC verification (`X-Withone-Signature`) plus non-blocking post-response processing.
4. **Strict Server-Only Bundle Boundary:**
   * `prisma` (`sanitizeDatabaseUrl()`), `node:fs`, `chokidar`, `googleapis`, `xlsx`, and `CLERK_SECRET_KEY` must only be imported inside `createServerFn`, `server.handlers`, `.server.ts` files, or `backend/`—never in shared client/route component scopes.
5. **Vietnam Business Clock (`Asia/Ho_Chi_Minh`):**
   * If SSR is enabled, server-rendered calendar views must format dates explicitly in `Asia/Ho_Chi_Minh` (not server UTC) to prevent React hydration mismatches.
6. **Env & Hosting Alignment:**
   * [`frontend/vite.config.ts`](../../frontend/vite.config.ts) uses `envDir: "../"` (root `.env` for `VITE_*`), while `backend/.env` holds server secrets. [`Dockerfile`](../../Dockerfile) currently uses `node:20-alpine` (`engines.node` is `22.x`; Clerk requires `>=20.9.0`).

---

## 5. Recommended Strategy: Phased "Strangler" Migration

Rather than a risky big-bang rewrite—especially given the uncommitted `@clerk/react` + `@clerk/express` rollout already in the `dev` working tree ([`frontend/src/main.tsx`](../../frontend/src/main.tsx), [`backend/src/operator-auth.ts`](../../backend/src/operator-auth.ts))—migrate in three stages:

1. **Phase 1 (Frontend-Only → TanStack Start):** Convert `frontend/` to TanStack Start while keeping `backend/` Express running on `:3001` untouched.
2. **Phase 2 (Incremental APIs → `createServerFn` / `server.handlers`):** Move user-facing Express endpoints to TanStack Start calling existing `backend/src/services/*`.
3. **Phase 3 (Runtime Consolidation):** Host TanStack Start's `fetch` entry alongside `/api/sync/v1`, `/api/one/webhook`, and `chokidar` in a single Node deployment (or slim worker + web split), retiring legacy glue.

See [`docs/plans/active/tanstack-start-migration-plan.md`](../plans/active/tanstack-start-migration-plan.md) for the step-by-step execution specification and open pre-execution decisions.
