<!-- intent-skills:start -->
## Skill Loading

Default OpenCode behavior:
- Load local `.agents/skills/opencode-karpathy-guidelines/SKILL.md` (`opencode-karpathy-guidelines`) **once** per session for coding-focused or repository-impacting interactions; do not re-read `SKILL.md` on subsequent turns once loaded in context.
- Apply `opencode-karpathy-guidelines` before planning, implementation, review, refactoring, or completion claims, and propagate it to delegated coding/planning/review subagents (via `load_skills: ["opencode-karpathy-guidelines"]` or inline core rules in the task prompt).
- Treat those guidelines as baseline behavior for all agents and sessions; skip only for casual non-technical chat with no repo or implementation impact.

Before substantial work:
- Run `npx @tanstack/intent@latest list`, or use skills already listed in context.
- If one local skill clearly matches, run `npx @tanstack/intent@latest load <package>#<skill>` and follow returned `SKILL.md`.
- In monorepo-style work, run skill check from workspace root and prefer package-specific local skill.
<!-- intent-skills:end -->

# PROJECT KNOWLEDGE BASE

**Generated:** 2026-12-04T08:53:00+11:00 | **Commit:** `d34190e` | **Branch:** `dev`

## OVERVIEW
Hospitality operations dashboard for 8 Vietnamese properties (43 canonical rooms).
npm workspaces monorepo: React 19 + Vite 7 + TanStack Router/Query (`frontend/`) -> REST repositories -> Express 4 + Prisma 6 (`backend/`) -> Azure PostgreSQL.

## STRUCTURE
```text
Just_Management/
├── frontend/                   # React 19 + Vite 7 + Tailwind v4 + shadcn/ui SPA
│   └── src/                    # hooks/, lib/repositories/, components/, pages/settings/
├── backend/                    # Express API, Prisma, ingestion, integrations, sync
│   ├── prisma/                 # Canonical schema.prisma, 23 migrations, Azure SSL cert
│   ├── scripts/                # Seed/SoT check, diagnostics, disposable PG verifier
│   ├── src/                    # index.ts, routes/, services/, ingest/, integrations/, sync/
│   └── test/                   # Vitest integration tests + node:test shim
├── scripts/                    # sync-dist.mjs (mirrors frontend/dist -> root dist/), preflight
└── docs/                       # Architecture specs, DB CSVs, ADRs (do not trust over code)
```

## WHERE TO LOOK
| Task | Location | Notes |
|---|---|---|
| Frontend bootstrap & routing | `frontend/src/main.tsx`, `frontend/src/router.tsx` | 20 `lazyRouteComponent` routes; `SidebarProvider` shell |
| REST client & DTO types | `frontend/src/lib/repositories/rest-repositories.ts`, `frontend/src/types/database.ts` | 20 `RepositoryFactory` slices + standalone OTA/inventory repos |
| Dashboard & visual tokens | `frontend/src/hooks/use-dashboard-data.ts`, `frontend/src/index.css`, `DESIGN.md` | `Asia/Ho_Chi_Minh` clock + Tailwind v4 `@theme` tokens |
| Express entry & core APIs | `backend/src/index.ts`, `backend/src/routes/`, `backend/src/services/` | 1,347-line root mounts routers + ~22 inline endpoints |
| Schema & migrations | `backend/prisma/schema.prisma`, `backend/prisma/migrations/` | Canonical Azure PG schema (`reservations` = booking truth) |
| Ingestion & folder watch | `backend/src/ingest/routes.ts`, `backend/src/ingest/watchers/folder.ts` | Mandatory `dryRun`, normalizers, dead-lettering |
| Provider integrations | `backend/src/integrations/provider-connector.ts`, `backend/src/routes/one.ts` | WithOne AuthKit/webhooks + Google Sheets/Drive/Gmail |
| Extension sync bridge | `backend/src/sync/routes.ts`, `backend/src/sync/browser-approvals.ts` | Isolated `/api/sync/v1` router mounted before global middleware |
| Tax export & compliance | `backend/src/tax-export/service.ts`, `frontend/src/components/tax-export/` | Folio/rate preview, Gmail enrichment, Sheets/XLSX export |

## CODE MAP (Static Import Centrality; no `.codegraph/` index)
| Symbol | Type | Location | Fan-In | Role |
|---|---|---|---|---|
| `cn` | function | `frontend/src/lib/utils.ts` | 52 | Tailwind class merger across UI/components |
| `Property` / `Reservation` / `Room` | types | `frontend/src/types/database.ts` | 34 | Shared frontend domain DTO contracts |
| `createRestRepositories` | function | `frontend/src/lib/repositories/rest-repositories.ts` | 26 | REST API repository factory + standalone OTA/inventory repos |
| `use*PageData` | hooks | `frontend/src/hooks/use-page-data.ts` | 14 | TanStack Query page-data hooks & room/dining/staff mutations |
| `getVietnamToday` / date helpers | functions | `frontend/src/lib/vietnam-time.ts` | 14 | `Asia/Ho_Chi_Minh` UTC+7 calendar math |
| `ingestFileContract` / `ingestKinds` | constants | `backend/src/ingest/contracts.ts` | 11 | Ingest request/summary contracts |
| `requireIngestOperatorSession` / `syncBoundary` | middleware | `backend/src/sync/auth.ts` | 7 | Clerk operator check (`res.locals.clerkOperator`) + `/api/sync/v1` API-key/origin boundary |
| `prisma` | PrismaClient | `backend/src/lib/prisma.ts` | 6+DI | Strips `sslcert`/`sslrootcert`/`sslkey` for Azure PG |
| `passthrough` | function | `backend/src/integrations/one/client.ts` | 6 | WithOne unified passthrough HTTP client |

## CONVENTIONS
- **Runtime boundary**: Frontend consumes REST via `rest-repositories.ts` only; backend owns Prisma, DTOs, provider HTTP, and ingestion writes.
- **Booking truth**: `reservations` is booking source of truth; `guests`, `stay_registrations`, and `legacy_guest_reservation_backfills` are compatibility surfaces only.
- **Timezone**: Hospitality business day is `Asia/Ho_Chi_Minh` (UTC+7); DB `DATE` fields store UTC midnight with half-open `[check_in_date, check_out_date)`.
- **Build pipeline**: Root `npm run build` runs `ensure-build-deps.mjs` -> `frontend` build -> `backend` build -> `sync:dist` (copies `frontend/dist/` -> root `dist/` for Express/Hostinger).
- **No ESLint/Prettier**: Code quality enforced via strict `tsc` (`noUnusedLocals`/`noUnusedParameters` on frontend; `NodeNext` `strict` on backend).
- **Documentation & Persistent Artifacts (MANDATORY):** Proactively persist durable session outputs in `docs/` per [docs/README.md](docs/README.md) as `lower-kebab-case.md` files (never wait to be asked, never write into `docs/` root, and never include plaintext secrets/keys):
  - Consultations, system trade-offs, and architecture clarifications -> `docs/analysis/`
  - Multi-step implementation or cutover plans -> `docs/plans/active/`
  - Architecture Decision Records -> `docs/adr/`
  - Deployment guides, provider setup (Clerk/Hostinger/Azure), env & security references -> `docs/guides/deployment/` (or `docs/guides/<topic>/`)
  - Lighthouse/profiling audits -> `docs/reports/performance/` (`YYYY-MM-DD-<subject>.md`)
  - Multi-step execution handoffs & QA verification summaries -> `docs/reports/implementation/` or `docs/reports/qa/`
  - Update existing canonical guides/reports instead of spawning duplicate files; skip persistent files only for trivial one-off Q&A.

## ANTI-PATTERNS (THIS PROJECT)
- **Do NOT** revive Track A / Supabase frontend adapters (`VITE_TRACK=A`) or apply `supabase/migrations` SQL (historical only).
- **Do NOT** leak provider IDs, raw statuses, raw payloads, room passcodes, or OAuth/webhook tokens outside provider edges or public DTOs.
- **Do NOT** put hospitality/business logic in `frontend/src/components/ui/` primitives.
- **Do NOT** edit `backend/src/lib/rooms-source-of-truth.ts` (43 rooms) without explicit user confirmation.
- **Do NOT** trust `README.md` or old `docs/` over `schema.prisma`, `package.json`, and current code.
- **Do NOT** hardcode secrets, `DATABASE_URL`, passcodes, or production origins; do not read `.understand-anything/`, `resources/`, or `logs.txt`.

## COMMANDS
```bash
npm run dev                                  # Frontend (5173, /api -> 3001) + Backend (3001)
npm run build                                # Root build + sync frontend/dist -> root dist/
npm run typecheck && npm run test:frontend   # Frontend TS check + Vitest (from root)
cd backend && npm run typecheck && npm test  # Backend Prisma generate + TS check + Vitest
cd backend && npm run db:validate && npm run db:verify:migration
cd backend && npm run verify-ingestion       # Dry-run ingest check (or :disposable on Windows Docker)
```

## NOTES
- Root `npm run typecheck` checks **frontend only**; run `npm run typecheck -w backend` separately.
- `package.json` targets Node `22.x`, matching `Dockerfile` (`node:22-alpine`, which packages `backend/` only; Hostinger builds monorepo root `npm run build`).
- Local subtree `AGENTS.md` files are delta-only guardrails; never duplicate root rules there.

## ENVIRONMENT & DEPLOYMENT TROUBLESHOOTING
- **Windows Prisma engine lock (`EPERM` on `query_engine-windows.dll.node`)**: When `backend` `npm run typecheck` or `npm run build` fails during `prisma generate` with `EPERM: operation not permitted, rename ... query_engine-windows.dll.node.tmp*`, a running Node/tsx/Vitest/dev-server/LSP process is locking the engine DLL. If the Prisma client is already generated, run `npx tsc --noEmit` (or `npx tsc`) directly in `backend/` without `prisma generate`; otherwise stop the processes holding `query_engine-windows.dll.node` before running `npm run build` or `prisma generate`.
- **MSYS / Git Bash path rewriting in frontend tests**: If `ConnectIntegrationButton.test.tsx` fails expecting `/api/one/auth-token` and receiving `C:/Program Files/Git/api/one/auth-token`, Git Bash/MSYS2 auto-translated an inherited `VITE_ONE_AUTH_TOKEN_URL=/api/one/auth-token` env var. Run Vitest from PowerShell, unset `VITE_ONE_AUTH_TOKEN_URL`, or set `MSYS_NO_PATHCONV=1`. When `floor-plan-status-update.test.tsx` or other UI tests time out under concurrent build load, re-run the single test file (`npx vitest run <file>`) in isolation before diagnosing.
- **Clerk dev-vs-prod & Hostinger deployment checks**: Never treat Clerk development keys (`pk_test_*`, `.env.local`) or dev-instance sign-up restrictions as production protection. Before deploying Clerk changes to Hostinger, verify a Clerk production instance exists and required Hostinger env vars (`CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_OPERATOR_USER_ID`, plus `PROFILE_CREDENTIALS_ENCRYPTION_KEY` and `ONE_*` where applicable) are configured. On live `manage.mujosaigon.com`, `/api/health` returns `404` (not a valid health endpoint) and operator-session controls live under **Administration -> Integrations** rather than "Settings".

## Cross-Repo Extension Sync (`../Just_Automate`)
- Extension bridge handoff & remaining work queue live in `../Just_Automate/docs/management-sync-handoff.md` (with architecture spec in `../Just_Automate/docs/just-automate-just-management-sync-assessment.md`).
- Develop sync changes on a dedicated feature branch (currently `foundation-management-sync-st_01a230fb` in both `Just_Management` and `Just_Automate`), committing checkpoints rather than leaving large uncommitted snapshots on `main` or creating duplicate paired external worktree folders.
- Verify backend changes from `backend/` (`npm run typecheck`, `npm test`, and when a disposable local PostgreSQL `DATABASE_URL` is configured: `npm run db:validate`, `npm run db:verify:migration`, `npm run db:deploy`, `npm run verify-ingestion`) and frontend changes from `frontend/` (`npm run typecheck`, `npm run build`).
