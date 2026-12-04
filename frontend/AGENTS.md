# Frontend Workspace Guide

## OVERVIEW
React 19 + Vite 7 SPA (`@/*` -> `src/*`, `envDir: "../"`, Tailwind v4, shadcn/ui, TanStack Router/Query).

## WHERE TO LOOK
| Surface | Location | Notes |
|---|---|---|
| Routes & shell | `src/router.tsx`, `src/components/app-sidebar.tsx` | 20 `lazyRouteComponent` routes under `SidebarProvider` |
| Repositories | `src/lib/repositories/rest-repositories.ts`, `types.ts` | `createRestRepositories()` (20 slices) + standalone OTA/inventory exports |
| Query state | `src/hooks/use-page-data.ts`, `src/lib/query-keys.ts` | `query-client.ts` defaults: `staleTime: 60_000`, `retry: 1` |
| Time & room status | `src/lib/vietnam-time.ts`, `src/lib/room-status.ts` | `Asia/Ho_Chi_Minh` helpers; reservation-derived room display status |
| Tests | `src/test/` + colocated `*.test.ts(x)` | Vitest + Testing Library + `jsdom`; fixtures in `src/test/fixtures/` |

## CONVENTIONS
- Only `src/lib/repositories/rest-repositories.ts` constructs REST API calls (base `VITE_TRACK_B_API_URL ?? ""`).
- Register new feature pages at `src/components/<feature>/<feature>-page.tsx` via `lazyRouteComponent`; `src/pages/` is only for `settings/integrations-page.tsx`.
- Vite sets `cors: false` and proxies `/api` -> `http://localhost:3001`; backend `ALLOWED_ORIGINS` owns CORS.
- `tsconfig.app.json` enforces `verbatimModuleSyntax`, `erasableSyntaxOnly`, `noUnusedLocals`, `noUnusedParameters`, and excludes `src/test` / `*.test.*`.

## ANTI-PATTERNS & GOTCHAS
- **Do NOT** call `new Date().toISOString().slice(0, 10)` for business "today"; use `getVietnamToday()` / `useVietnamClock()` (`tax-export-page.tsx`, `rate-manager-page.tsx`, `availability-page.tsx` still have UTC fallbacks).
- **Do NOT** share `dashboardKeys.reservations` for property-filtered queries (`use-stay-records-data.ts` collides with unfiltered cache).
- **Do NOT** call `queryClient.invalidateQueries()` without a `queryKey` (`maintenance-page.tsx` busts entire cache).
- **Do NOT** parse `operational_notes` with new regexes; `toDashboardGuest` in `use-dashboard-data.ts` is legacy compat only.
- Note `integrations-page.tsx` (`submitForm`/`runPipeline`), `billing-invoices-page.tsx` (synthetic invoices vs `folios`), and `reservationsRepo.getByStatus` (`statuses[0]` only) are known debt—do not copy those patterns.

## COMMANDS
```bash
npm run typecheck && npm run build && npm run test:frontend
```
