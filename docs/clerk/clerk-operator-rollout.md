# Clerk operator rollout

Private APIs fail closed when Clerk activation or configuration is missing.
For local transition only, explicitly setting `CLERK_AUTH_ENABLED=false` in a
non-production deployment preserves the former public business APIs and legacy
operator-cookie guards. This mode is forbidden in production.

To enable the private platform, configure both sides from the **same Clerk
instance**, then rebuild the frontend and restart the backend:

- Frontend build environment: `VITE_CLERK_AUTH_ENABLED=true` and
  `VITE_CLERK_PUBLISHABLE_KEY` (the instance publishable key).
- Backend runtime environment: `CLERK_AUTH_ENABLED=true`,
  `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, and
  `CLERK_OPERATOR_USER_ID` (the exact stable Clerk user ID for the operator).

Obtain the keys and user ID from the selected Clerk application; never put the
secret key in client code. The selected application currently has a development
instance only. Production needs its own instance, keys, operator user and ID;
do not reuse development credentials in production. Configure signup
restrictions in Clerk as an additional measure, not as authorization.

When backend activation or any required Clerk value is missing, or
the activation flag is invalid or disabled in production,
private API requests fail closed with HTTP 503. Clerk sessions are verified by
the backend and must match the configured user ID. A valid existing legacy
operator cookie continues to authorize only previously cookie-guarded routes
during the migration; it is still a privileged credential. Disable its password and secret only
after dependent clients have migrated. A Clerk-signed-in operator does not need
a second legacy password. A different signed-in Clerk user is denied even if a
legacy cookie is also present.

Health and static assets remain public. The extension sync router keeps its
independent API key/origin checks; WithOne webhook and auth-token endpoints
continue using their own signature or grant checks. Legacy operator login and
logout remain available during the transition. Do not expose either Clerk secret
or the legacy operator password publicly.

After configuration, verify an allowed user can sign in, a different Clerk user
is denied, anonymous business reads and writes are denied, and sync, webhook,
and health contracts still work. Turning either activation flag off changes the
security posture; coordinate frontend and backend deployment and test both.
