import { clerkMiddleware, getAuth } from "@clerk/express";
import type { RequestHandler } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

export function hasLegacyOperatorSession(cookieHeader: string | undefined): boolean {
  const secret = process.env.ONE_SESSION_SECRET;
  const cookie = cookieHeader?.split(";").map(part => part.trim())
    .find(part => part.startsWith("one_operator_session="))?.slice("one_operator_session=".length);
  const separator = cookie?.indexOf(".") ?? -1;
  const expiresAt = Number(cookie?.slice(0, separator));
  if (!secret || !cookie || separator < 1 || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
  const payload = String(expiresAt);
  const expected = Buffer.from(`${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`);
  const actual = Buffer.from(cookie);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Only routes that already had their own legacy operator-session guard belong here.
function isLegacyGuardedRoute(method: string, path: string): boolean {
  if (method === "HEAD") method = "GET";
  return /^\/ingest(?:\/|$)/i.test(path)
    || /^\/inventory(?:\/|$)/i.test(path)
    || /^\/otas\/profiles(?:\/|$)/i.test(path)
    || (method === "GET" && /^\/(?:otas\/mappings|sync-runs(?:\/[^/]+\/dead-letters)?|operator\/browser-approvals)\/?$/i.test(path))
    || (method === "POST" && /^\/(?:sync-dead-letters\/[^/]+\/[^/]+|channel-listings\/[^/]+\/aliases|operator\/browser-approvals|one\/auth-grant|one\/connections)\/?$/i.test(path))
    || (method === "PUT" && /^\/channel-listings\/[^/]+\/mappings\/?$/i.test(path))
    || (method === "PATCH" && /^\/channel-listings\/[^/]+\/aliases\/[^/]+\/?$/i.test(path))
    || (method === "GET" && /^\/one\/connections\/?$/i.test(path))
    || (method === "DELETE" && /^\/one\/connections\/[^/]+\/?$/i.test(path));
}

// Explicit legacy mode is restricted to non-production deployments.
export function createPrivateApiBoundary(): RequestHandler {
  const mode = process.env.CLERK_AUTH_ENABLED;
  if (mode === "false" && process.env.NODE_ENV !== "production") return (_req, _res, next) => next();
  const userId = process.env.CLERK_OPERATOR_USER_ID?.trim();
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY?.trim();
  const clerk = mode === "true" && userId && secretKey && publishableKey ? clerkMiddleware() : null;
  return (req, res, next) => {
    // These endpoints authenticate independently; only these exact method/path pairs bypass the gate.
    if ((req.method === "POST" && (req.path === "/one/webhook" || req.path === "/one/auth-token"))
      || (req.path === "/one/operator-session" && ["POST", "DELETE"].includes(req.method))) {
      next(); return;
    }
    if (!clerk) { res.status(503).json({ error: "operator authentication not configured" }); return; }
    clerk(req, res, (error?: unknown) => {
      if (error) { next(error); return; }
      const auth = getAuth(req);
      if (auth.isAuthenticated && auth.userId === userId) {
        res.locals.clerkOperator = true;
        next(); return;
      }
      if (req.method === "GET" && req.path === "/one/operator-session") { next(); return; }
      if (auth.isAuthenticated) { res.status(403).json({ error: "operator authentication required" }); return; }
      if (isLegacyGuardedRoute(req.method, req.path) && hasLegacyOperatorSession(req.header("cookie"))) { next(); return; }
      res.status(401).json({ error: "operator authentication required" });
    });
  };
}
