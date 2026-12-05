# Performance & Lighthouse Optimization Report (`manage.mujosaigon.com`)

**Date:** 2026-12-04  
**Target Audited Live:** `https://manage.mujosaigon.com` (`main` commit `91b7cd66`)  
**Fix Commit (`dev`):** [`dbd3275`](https://github.com/FaCoOm/Just_Management/pull/9) (`perf(web): defer Google Fonts, code-split vendors/charts, and cache immutable assets`)  
**Audit Tool:** Local headless Chrome + Lighthouse `12.8.2` *(Google PageSpeed Insights public API returned HTTP `429 Too Many Requests`)*

---

## 1. Live Baseline Scores (`main` Before Fix Deployment)

| Category / Metric | Mobile Baseline | Desktop Baseline |
|---|---|---|
| **Performance Score** | **48** | **91** |
| **Accessibility Score** | 93 | 87 |
| **Best Practices Score** | 100 | 100 |
| **SEO Score** | 82 | 82 |
| **First Contentful Paint (FCP)** | 3.4 s | 1.0 s |
| **Largest Contentful Paint (LCP)** | 6.2 s | 1.4 s |
| **Total Blocking Time (TBT)** | 750 ms | 70 ms |
| **Speed Index (SI)** | 6.4 s | 1.8 s |
| **Cumulative Layout Shift (CLS)** | 0 | 0 |

---

## 2. Root Causes Identified

1. **Hostinger server-side caching disabled:** `hosting_websites_get-settings` reported `cache.is_enabled: false` on `manage.mujosaigon.com`.
2. **Duplicate render-blocking Google Fonts stylesheets (~1.05 s blocking on mobile):**
   - `frontend/index.html` loaded `Newsreader` + `Plus Jakarta Sans` synchronously via `<link rel="stylesheet">` (`889 ms` blocking on mobile, `347 ms` on desktop).
   - `frontend/src/index.css` contained a **second** `@import url("https://fonts.googleapis.com/...")` (`161 ms` blocking on mobile), causing a redundant network waterfall.
3. **Oversized initial JS bundles & high initial DOM node count:**
   - Vite emitted `index-*.js` at `501.44 kB` (`156.12 kB` gzip) and `dashboard-page-*.js` at `414.12 kB` (`121.84 kB` gzip), triggering `unused-javascript` (~`113 KiB` mobile / `114 KiB` desktop) and `1.4 s` mobile JS bootup time.
   - `RoomCalendarPanel` defaulted to `45` days eagerly mounted alongside `OccupancyChart` (Recharts), driving `4,880`–`5,082` DOM elements and `forced-reflow-insight`.
4. **Short `1h` cache TTL on immutable hashed `/assets/*` bundles:**
   - `backend/src/index.ts` configured `express.static(distPath, { index: false, maxAge: "1h" })`, leaving 20 hashed Vite JS/CSS bundles cached for only `3600s` (`~248 KiB` flagged by `uses-long-cache-ttl`).
5. **HTML returned for `/robots.txt` (`20 errors` in SEO audit):**
   - Express fallback `app.get("*")` returned `index.html` (`200 OK`) for `/robots.txt` because no static `robots.txt` existed.

---

## 3. Changes Implemented

### Applied Live on Hostinger (`manage.mujosaigon.com`)
- Enabled server caching via `hosting_websites_update-settings` (`cache: true`).

### Committed on `dev` (`dbd3275`, included in PR #9)
- **[`frontend/src/index.css`](../../../frontend/src/index.css):** Removed duplicate Google Fonts `@import url(...)`.
- **[`frontend/index.html`](../../../frontend/index.html):** Switched Google Fonts to non-blocking `rel="preload" as="style"` + `<noscript>` fallback and added `<meta name="description">`.
- **[`frontend/vite.config.ts`](../../../frontend/vite.config.ts#L29-L41):** Added `build.rollupOptions.output.manualChunks` splitting `vendor-react`, `vendor-tanstack`, `vendor-clerk`, `vendor-charts` (`recharts`/`d3-*`), `vendor-radix`, and `vendor-icons`.
- **[`frontend/src/components/dashboard/dashboard-page.tsx`](../../../frontend/src/components/dashboard/dashboard-page.tsx):** Lazy-loaded `OccupancyChart` and `RoomCalendarPanel` via `React.lazy()` + `<Suspense fallback={<Skeleton />} />`.
- **[`frontend/src/components/dashboard/room-calendar-panel.tsx`](../../../frontend/src/components/dashboard/room-calendar-panel.tsx#L14):** Reduced `DEFAULT_RANGE_DAYS` from `45` to `14` days (`Load full year` preserved).
- **[`backend/src/index.ts`](../../../backend/src/index.ts#L1298-L1312):** Served `/assets` with `maxAge: "1y", immutable: true`, kept root static files at `maxAge: "1d"`, and set `Cache-Control: no-cache` on `index.html`.
- **[`frontend/public/robots.txt`](../../../frontend/public/robots.txt):** Added valid `User-agent: *\nDisallow: /`.

---

## 4. Local Build & Test Verification After Fixes

- **Frontend Vite Bundle Reduction (`npm run build -w frontend`):**
  - `index`: `501.44 kB` (`156.12 kB` gzip) -> **`106.95 kB` (`30.61 kB` gzip)**
  - `dashboard-page`: `414.12 kB` (`121.84 kB` gzip) -> **`26.86 kB` (`6.60 kB` gzip)** (heavy Recharts moved to lazy `vendor-charts` `360.32 kB` / `107.27 kB` gzip)
- **Automated Checks:**
  - `npm run typecheck`: exited `0`
  - `cd backend && npx tsc && npm test`: `49 passed (49)` files, `427 passed (427)` tests
  - Frontend Vitest (`$env:VITE_ONE_AUTH_TOKEN_URL = $null`): `21/22` passed under parallel worker load; `floor-plan-status-update.test.tsx` passed in isolation (`1/1` file, `2/2` tests in `591ms`)

> **Pending Verification:** Re-run Lighthouse against `https://manage.mujosaigon.com` after [PR #9](https://github.com/FaCoOm/Just_Management/pull/9) is merged into `main` and deployed by Hostinger.
