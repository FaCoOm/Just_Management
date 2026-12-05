# Implementation & Operations Handoff: Clerk Cutover, Hostinger DNS & Launch Prep

**Date:** 2026-12-04  
**Repository:** `Just_Management` (`dev` branch @ `dbd3275`, PR [#9](https://github.com/FaCoOm/Just_Management/pull/9) -> `main`)  
**Production Host:** `https://manage.mujosaigon.com` (`u247402862` on Hostinger + Azure PostgreSQL `webdbmujo.postgres.database.azure.com`)

---

## 1. Completed Code & Workspace Work (`dev` Branch)

1. **Workspace Isolation & Cleanup:**
   - Created `dev` branch from `main` (`d34190e`), preserving `main` for production auto-deployment.
   - Migrated `.omo/` operational artifacts from `Just_Automate/.omo` to gitignored `Just_Management/.omo`.
   - Removed the leaked local `OmO-session-*.html` export and added `OmO-session-*.html` and `hostinger-runtime-logs.md` to `.gitignore`.
2. **Clerk Auth Cutover & Legacy Cookie Retirement (`f9646e5`, `35b8f1a`):**
   - Wired local `.env` (`VITE_CLERK_AUTH_ENABLED=true`, `VITE_CLERK_PUBLISHABLE_KEY`) and `backend/.env` (`CLERK_AUTH_ENABLED=true`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_OPERATOR_USER_ID=user_3MzD4ALuyhMf7czmzvOl4Um1pMZ`).
   - Replaced legacy `ONE_OPERATOR_PASSWORD` / `one_operator_session` cookie dual-auth with strict Clerk JWT verification (`CLERK_OPERATOR_USER_ID` + comma-separated `CLERK_OPERATOR_USER_IDS`) across [`backend/src/operator-auth.ts`](../../../backend/src/operator-auth.ts), [`backend/src/routes/one.ts`](../../../backend/src/routes/one.ts), and [`backend/src/sync/auth.ts`](../../../backend/src/sync/auth.ts), adding `GET /api/auth/me` in [`backend/src/index.ts`](../../../backend/src/index.ts).
   - Preserved `operatorIdentity()` (`"operator"`) for WithOne `integration_connections` database compatibility and `signGrant`/`verifyGrant` (`x-one-grant`) for `@withone/auth`.
   - Removed the legacy `"Operator Access"` password form and cookie session hooks from [`integrations-page.tsx`](../../../frontend/src/pages/settings/integrations-page.tsx), stabilized `getToken` in [`main.tsx`](../../../frontend/src/main.tsx), and added a refreshed-token `401` retry in [`rest-repositories.ts`](../../../frontend/src/lib/repositories/rest-repositories.ts).
   - Updated [`backend/src/config/env-validator.ts`](../../../backend/src/config/env-validator.ts), [`scripts/verify-prod-env.mjs`](../../../scripts/verify-prod-env.mjs), [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml), [`Dockerfile`](../../../Dockerfile) (`node:22-alpine`), and all backend tests + [`verify-ingestion.ts`](../../../backend/scripts/verify-ingestion.ts) (`49/49` backend suites, `427/427` tests green).
3. **Lighthouse Performance Optimization (`dbd3275`):**
   - See [2026-12-04-pagespeed-optimization.md](../performance/2026-12-04-pagespeed-optimization.md) (`index` chunk `501.44 kB` -> `106.95 kB`, `dashboard-page` `414.12 kB` -> `26.86 kB`, non-blocking Google Fonts, `1y` immutable `/assets` caching, `robots.txt`).
4. **Pull Request Opened:** [PR #9 (`dev` -> `main`)](https://github.com/FaCoOm/Just_Management/pull/9) includes `@clerk/react` (`^6.20.1`), `@clerk/ui` (`^1.47.2`), `@clerk/express` (`^2.1.103`), updated `package-lock.json`, Clerk auth cutover, and performance fixes.

---

## 2. Live Hostinger Changes Already Applied via Hostinger MCP

- **DNS Zone `mujosaigon.com`:** Added all **8 Clerk CNAME records** (`accounts`, `clerk`, `clk._domainkey`, `clk2._domainkey`, `clkmail`, `clkmail2`, `pdk1._domainkey.clkmail2`, `pdk2._domainkey.clkmail2`) and Hostinger SPF TXT (`"v=spf1 include:_spf.mail.hostinger.com ~all"`), preserving `openai-domain-verification`, MX, Hostinger DKIM, and `_dmarc`.
- **DNS Zone `manage.mujosaigon.com`:** Added Hostinger DKIM (`hostingermail-{a,b,c}._domainkey`) and `_dmarc` (`"v=DMARC1; p=none"`) alongside existing MX (`mx1`/`mx2.hostinger.com`) and SPF.
- **Propagation Verified:** `dns_propagation_check-record` confirmed `is_propagated: true` globally for `clerk.mujosaigon.com`, `manage.mujosaigon.com` MX, and `_dmarc.manage.mujosaigon.com`.
- **Server Cache Enabled:** Set `cache: true` on `manage.mujosaigon.com` via `hosting_websites_update-settings`.
- **Verified App Mail Need:** No outbound SMTP/nodemailer code exists in `backend/src`, so SMTP env vars are unnecessary; Hostinger free email order `OR78baaf36daceaa9a0c32f8f6ac9c` covers `mujosaigon.com` (`4/10` seats used) and closed-scope Clerk setup requires no new mailbox.

---

## 3. Remaining Manual Actions (hPanel & Clerk Production Go-Live)

See exact step-by-step details in [clerk-production-launch-runbook.md](../../guides/deployment/clerk-production-launch-runbook.md) and [clerk-auth-and-secrets-reference.md](../../guides/deployment/clerk-auth-and-secrets-reference.md):

1. **Clerk Dashboard (Production):** Click **Verify / Check DNS** on `mujosaigon.com`, enable **Restrictions -> Restricted mode / Allowlist** for operator emails, toggle Google SSO off (or configure free GCP OAuth Client ID/Secret), create operator user via **Users -> Create user**, and copy **`pk_live_...`**, **`sk_live_...`**, and Production **`user_...`** ID.
2. **Hostinger hPanel -> `manage.mujosaigon.com` -> Node.js -> Environment Variables:**
   - Replace/add `VITE_CLERK_AUTH_ENABLED=true`, `VITE_CLERK_PUBLISHABLE_KEY=pk_live_...`, `CLERK_AUTH_ENABLED=true`, `CLERK_PUBLISHABLE_KEY=pk_live_...`, `CLERK_SECRET_KEY=sk_live_...`, `CLERK_OPERATOR_USER_ID=user_...`, and generated 64-hex `PROFILE_CREDENTIALS_ENCRYPTION_KEY`.
   - Remove obsolete `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `ONE_OPERATOR_PASSWORD`.
3. **Merge PR #9 into `main`:** Hostinger's Git auto-deployment (`FaCoOm/Just_Management@main`) will build and start the updated app.
4. **Rotate exposed local MCP keys:** Rotate the `@stripe/mcp` key and Google Stitch `X-Goog-Api-Key` from the deleted local session export.
