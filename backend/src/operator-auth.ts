import { clerkMiddleware, getAuth } from "@clerk/express";
import type { RequestHandler } from "express";

export function getAllowedOperatorUserIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ids = new Set<string>();
  const single = env.CLERK_OPERATOR_USER_ID?.trim();
  if (single) ids.add(single);
  const multiple = env.CLERK_OPERATOR_USER_IDS?.split(",") ?? [];
  for (const raw of multiple) {
    const trimmed = raw.trim();
    if (trimmed) ids.add(trimmed);
  }
  return ids;
}

// Explicit disabled mode is restricted to non-production deployments.
export function createPrivateApiBoundary(): RequestHandler {
  const mode = process.env.CLERK_AUTH_ENABLED;
  if (mode === "false" && process.env.NODE_ENV !== "production") {
    return (_req, res, next) => {
      res.locals.clerkOperator = true;
      next();
    };
  }
  const allowedUserIds = getAllowedOperatorUserIds();
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY?.trim();
  const clerk = mode === "true" && allowedUserIds.size > 0 && secretKey && publishableKey ? clerkMiddleware() : null;
  return (req, res, next) => {
    // These endpoints authenticate independently; only these exact method/path pairs bypass Clerk.
    if (req.method === "POST" && (req.path === "/one/webhook" || req.path === "/one/auth-token")) {
      next();
      return;
    }
    if (!clerk) {
      res.status(503).json({ error: "operator authentication not configured" });
      return;
    }
    clerk(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      const auth = getAuth(req);
      if (auth.isAuthenticated && auth.userId && allowedUserIds.has(auth.userId)) {
        res.locals.clerkOperator = true;
        res.locals.clerkUserId = auth.userId;
        next();
        return;
      }
      if (auth.isAuthenticated) {
        res.status(403).json({ error: "operator authentication required" });
        return;
      }
      res.status(401).json({ error: "operator authentication required" });
    });
  };
}
