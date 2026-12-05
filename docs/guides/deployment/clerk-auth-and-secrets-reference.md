# Clerk Authentication, Encryption Keys & Closed-Scope Security Reference

**Applies To:** `Just_Management` (`dev` / [PR #9](https://github.com/FaCoOm/Just_Management/pull/9))  
**Live Domain:** `https://manage.mujosaigon.com`  
**Clerk Application:** `app_3Myp2aDzTtqhTZlJdHXTOI693aM`

---

## 1. Clerk Key Types vs. `CLERK_OPERATOR_USER_ID`

Authentication (proving *who* signed in) and authorization (checking *whether* that account may access internal operations data) are separated:

| Variable | Example Prefix / Format | Purpose | Environment Scope |
|---|---|---|---|
| `VITE_CLERK_PUBLISHABLE_KEY` / `CLERK_PUBLISHABLE_KEY` | `pk_test_...` (Dev) / `pk_live_...` (Prod) | Public identifier for your Clerk application | Root `.env` (Vite build) + `backend/.env` |
| `CLERK_SECRET_KEY` | `sk_test_...` (Dev) / `sk_live_...` (Prod) | Server-side API secret used by `@clerk/express` to verify session JWTs | `backend/.env` / Hostinger Node env only (never frontend) |
| `CLERK_OPERATOR_USER_ID` (or `CLERK_OPERATOR_USER_IDS`) | `user_...` (comma-separated for multiple users) | Backend allowlist enforced in [`backend/src/operator-auth.ts`](../../../backend/src/operator-auth.ts) | `backend/.env` / Hostinger Node env only |

### Why Dev and Production User IDs Differ
- Clerk keeps **Development** (`pk_test_*` / `sk_test_*`) and **Production** (`pk_live_*` / `sk_live_*`) in separate user directories.
- **Local Dev:** `user_3MzD4ALuyhMf7czmzvOl4Um1pMZ` (`minhlego35@gmail.com`) is verified in `Just_Management/backend/.env`.
- **Production (`manage.mujosaigon.com`):** Dev `user_...` IDs do **not** exist in Production. Once the Clerk Production instance is active, create the operator account under **Clerk Dashboard -> Production -> Users** and copy that new `user_...` ID into Hostinger.

---

## 2. Google OAuth Client ID & Secret (Dev vs. Production)

- **Service:** Google Cloud Console (`console.cloud.google.com` -> **APIs & Services -> Credentials -> OAuth 2.0 Client ID**).
- **Cost:** **$0 (Free)** — no Google Cloud billing account or paid Google Workspace plan is required to create a "Sign in with Google" OAuth Client ID.
- **Why Dev worked automatically while Prod asks for credentials:**
  - Clerk **Development** includes shared temporary OAuth credentials so local login works immediately.
  - Clerk **Production** prohibits shared credentials so users consent to *your* domain (`manage.mujosaigon.com`) rather than Clerk's sandbox app.
- **Closed-Scope Option (Fastest):** Under **Clerk Dashboard -> Production -> Configure -> SSO / Social Connections**, you can toggle **Google OFF** and rely on **Email + Password** (with **Allowlist / Restricted Mode** ON), avoiding Google Cloud Console OAuth setup completely. *(WithOne Google Sheets/Drive/Gmail connections in Administration -> Integrations use `@withone/auth`'s own OAuth flow, separate from Clerk login.)*

---

## 3. Domain Scope (`mujosaigon.com` vs. `manage.mujosaigon.com`) & Closed-Scope Email

### Why Clerk Production Uses `mujosaigon.com`
- Keeping Clerk's root domain as `mujosaigon.com` (`clerk.mujosaigon.com`, `accounts.mujosaigon.com`) is valid and preferred for `https://manage.mujosaigon.com` because `manage.mujosaigon.com` is a subdomain of `mujosaigon.com`, making session cookies **first-party / same-site**.

### Which Email Addresses Can Log In vs. Outbound Mail
- Clerk DNS records (`clkmail.mujosaigon.com`, `clk._domainkey.mujosaigon.com`) only authenticate **outbound Clerk system emails** (verification/OTP/reset). They do **not** require operator login emails to end in `@mujosaigon.com` — `@gmail.com` or any allowed email works once allowlisted.
- **Closed-scope setup without creating a mailbox:**
  - If neither self-serve **Sign-up** nor **Password reset** is enabled on `manage.mujosaigon.com`, no new `@manage.mujosaigon.com` or `@mujosaigon.com` mailbox is needed.
  - Enable **Clerk Dashboard -> Production -> Configure -> Restrictions -> Restricted mode / Allowlist** with only operator emails, create operator accounts directly in **Production -> Users -> Create user**, and bind their `user_...` ID(s) in `CLERK_OPERATOR_USER_ID` / `CLERK_OPERATOR_USER_IDS`.
- **Just Management Outbound Mail:** `Just_Management/backend/src` sends **zero** outbound SMTP email directly (`M_MANAGEMENT_EMAIL_IMPORT_PROVIDER=gmail` is inbound read via WithOne only), so no SMTP environment variables are required on Node.

---

## 4. `PROFILE_CREDENTIALS_ENCRYPTION_KEY` (AES-256-GCM Storage Encryption)

Implemented in [`backend/src/sync/listing-profiles.ts`](../../../backend/src/sync/listing-profiles.ts#L26-L55):

- **Exact env var name:** `PROFILE_CREDENTIALS_ENCRYPTION_KEY`
- **Format:** Exactly **64 hexadecimal characters** (`/^[a-f0-9]{64}$/i`, representing a 256-bit key).
- **What it encrypts:** Sensitive Airbnb host profile fields synced from `Just_Automate` (`keyDetails`, `wifiSsid`, `wifiPass`) using **AES-256-GCM** with a random 12-byte IV and the listing `profileId` bound as AAD before storing in `ota_profile_credentials`.
- **UI isolation:** Standard `/api/otas/profiles` browser endpoints strip sensitive fields; decrypted credentials are only served on explicit opt-in extension sync reads (`profiles:sensitive` scope).
- **Key generation (run locally):**
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```
- **Zero-downtime rotation:** Before changing `PROFILE_CREDENTIALS_ENCRYPTION_KEY`, retain the previous 64-hex key(s) in `PROFILE_CREDENTIALS_PREVIOUS_KEYS='["<old-64-hex-key>"]'` so older PostgreSQL credential rows still decrypt. Never lose the active key without backing it up in a password manager.
