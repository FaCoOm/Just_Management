import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express, { type RequestHandler } from "express";

export const SYNC_SCOPES = ["ingest:listings", "ingest:reservations", "ingest:listing-profiles", "profiles:sensitive", "operations:read", "rooms:sensitive", "guest-requests:write", "browser-approvals:read", "browser-approvals:write"] as const;
export type SyncScope = typeof SYNC_SCOPES[number];
export type SyncCredential = { key: string; scopes: SyncScope[]; sourceAccounts: string[] };
export type SyncConfig = { origin: string; credentials: SyncCredential[] };

// The legacy ingest UI uses the same signed operator cookie as the One routes.
// Keep verification identical to routes/one.ts until that module exposes its middleware.
export const requireIngestOperatorSession: RequestHandler = (req, res, next) => {
  const secret = process.env.ONE_SESSION_SECRET;
  const cookie = req.header("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith("one_operator_session="))?.slice("one_operator_session=".length);
  const separator = cookie?.indexOf(".") ?? -1;
  const expiresAt = Number(cookie?.slice(0, separator));
  if (secret && cookie && separator > 0 && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) {
    const payload = String(expiresAt);
    const expected = Buffer.from(`${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`);
    const actual = Buffer.from(cookie);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      next();
      return;
    }
  }
  res.status(401).json({ error: "operator session required" });
};

// Multiple configured keys permit rotation without interrupting an active client.
// A malformed configuration disables the boundary instead of weakening it.
export function readSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig | null {
  const origin = env.SYNC_EXTENSION_ORIGIN;
  if (!origin || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return null;
  try {
    const keys: unknown = JSON.parse(env.SYNC_API_KEYS ?? "null");
    if (!Array.isArray(keys) || keys.length === 0) return null;
    const uniqueKeys = new Set<string>();
    for (const item of keys) {
      if (!item || typeof item.key !== "string" || item.key.length < 32 || item.key.trim() !== item.key || uniqueKeys.has(item.key)
        || !Array.isArray(item.scopes) || !item.scopes.length || !item.scopes.every((scope: unknown) => typeof scope === "string" && SYNC_SCOPES.includes(scope as SyncScope))
        || !Array.isArray(item.sourceAccounts) || !item.sourceAccounts.length
        || !item.sourceAccounts.every((account: unknown) => typeof account === "string" && account.length > 0 && account.trim() === account && account !== "*")) return null;
      uniqueKeys.add(item.key);
    }
    return { origin, credentials: keys as SyncCredential[] };
  } catch {
    return null;
  }
}

export function syncBoundary(config: SyncConfig | null): RequestHandler {
  return (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.vary("Origin");
    if (!config) {
      res.status(503).json({ error: "SYNC_NOT_CONFIGURED" });
      return;
    }
    const origin = req.get("Origin");
    // Origin is optional for non-browser local diagnostics; every request still needs a key.
    if (origin && origin !== config.origin) {
      res.status(403).json({ error: "SYNC_ORIGIN_DENIED" });
      return;
    }
    if (origin) res.setHeader("Access-Control-Allow-Origin", config.origin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sync-Api-Key, Idempotency-Key");
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    const supplied = createHash("sha256").update(req.get("X-Sync-Api-Key") ?? "").digest();
    let credential: SyncCredential | undefined;
    for (const candidate of config.credentials) {
      if (timingSafeEqual(supplied, createHash("sha256").update(candidate.key).digest())) credential = candidate;
    }
    if (!credential) {
      res.status(401).json({ error: "SYNC_UNAUTHORIZED" });
      return;
    }
    res.locals.syncCredential = credential;
    next();
  };
}

export function requireSyncScope(scope: SyncScope): RequestHandler {
  return (_req, res, next) => {
    const credential = res.locals.syncCredential as SyncCredential | undefined;
    if (!credential?.scopes.includes(scope)) {
      res.status(403).json({ error: "SYNC_SCOPE_DENIED", scope });
      return;
    }
    next();
  };
}

export const requireSyncAccount: RequestHandler = (req, res, next) => {
  const sourceAccount = req.method === "GET" ? req.query.sourceAccount : req.body?.sourceAccount;
  const credential = res.locals.syncCredential as SyncCredential | undefined;
  if (typeof sourceAccount !== "string" || !sourceAccount.trim()) {
    res.status(400).json({ error: "SOURCE_ACCOUNT_REQUIRED" });
    return;
  }
  if (!credential?.sourceAccounts.includes(sourceAccount)) {
    res.status(403).json({ error: "SYNC_ACCOUNT_DENIED" });
    return;
  }
  res.locals.sourceAccount = sourceAccount;
  next();
};

export function createSyncRouter(config: SyncConfig | null) {
  const router = express.Router();
  router.use(syncBoundary(config));
  router.use(express.json({ limit: "1mb" }));
  return router;
}
