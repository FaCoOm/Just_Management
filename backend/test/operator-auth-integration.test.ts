import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createPrivateApiBoundary } from "../src/operator-auth.js";
import { registerOneRoutes } from "../src/routes/one.js";
import { createSyncRouter } from "../src/sync/auth.js";
import { createClerkTestFixture } from "./helpers/clerk-test-auth.js";

const originalEnv = { ...process.env };
let server: Server | undefined;
const fixture = createClerkTestFixture("user_operator");

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
  process.env = { ...originalEnv };
});

async function start() {
  process.env.CLERK_AUTH_ENABLED = "true";
  process.env.CLERK_OPERATOR_USER_ID = fixture.operatorUserId;
  process.env.CLERK_SECRET_KEY = fixture.secretKey;
  process.env.CLERK_PUBLISHABLE_KEY = fixture.publishableKey;
  process.env.CLERK_JWT_KEY = fixture.jwtKey;
  process.env.ONE_SESSION_SECRET = "test-session-secret";
  process.env.ONE_WEBHOOK_SECRET = "test-webhook-secret";
  const app = express();
  const sync = createSyncRouter({ origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", credentials: [{ key: "x".repeat(32), scopes: ["operations:read"], sourceAccounts: ["test"] }] });
  sync.get("/status", (_req, res) => res.sendStatus(204));
  app.use("/api/sync/v1", sync);
  app.use((req, res, next) => req.method === "POST" && req.path === "/api/one/webhook" ? next() : express.json()(req, res, next));
  app.use("/api", createPrivateApiBoundary());
  app.get("/api/rooms", (_req, res) => res.sendStatus(204));
  registerOneRoutes(app, {} as PrismaClient);
  server = createServer(app);
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("real private API security boundary", () => {
  it("verifies signed Clerk JWTs, rejects forged/other-user tokens, and rejects legacy password login & cookies", async () => {
    const base = await start();
    const auth = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });
    expect((await fetch(`${base}/api/rooms`)).status).toBe(401);
    expect((await fetch(`${base}/api/rooms`, { headers: auth(fixture.signToken("user_operator", true)) })).status).toBe(401);
    expect((await fetch(`${base}/api/rooms`, { headers: auth(fixture.signToken("user_other")) })).status).toBe(403);
    expect((await fetch(`${base}/api/rooms`, { headers: auth(fixture.signToken("user_operator")) })).status).toBe(204);

    // Legacy password endpoint and one_operator_session cookies must be rejected
    expect((await fetch(`${base}/api/one/operator-session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "any" }) })).status).toBe(401);
    const expiry = String(Date.now() + 60_000);
    const signature = createHmac("sha256", "test-session-secret").update(expiry).digest("base64url");
    const legacyCookie = `one_operator_session=${expiry}.${signature}`;
    expect((await fetch(`${base}/api/rooms`, { headers: { cookie: legacyCookie } })).status).toBe(401);
    expect((await fetch(`${base}/api/one/auth-grant`, { method: "POST", headers: { cookie: legacyCookie } })).status).toBe(401);

    // Clerk operator JWT mints auth-grant; auth-token validates x-one-grant HMAC independently
    expect((await fetch(`${base}/api/one/auth-grant`, { method: "POST", headers: auth(fixture.signToken("user_operator")) })).status).toBe(200);
    expect((await fetch(`${base}/api/one/auth-token`, { method: "POST", headers: { "x-one-grant": "forged" } })).status).toBe(401);
  });

  it("preserves actual webhook signature and sync machine authentication", async () => {
    const base = await start();
    const body = '{ "type": "unrecognized" }';
    const signature = createHmac("sha256", "test-webhook-secret").update(body).digest("hex");
    const webhook = (sig?: string) => fetch(`${base}/api/one/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(sig ? { "x-withone-signature": sig } : {}) }, body });
    expect((await webhook()).status).toBe(401);
    expect((await webhook("bad")).status).toBe(401);
    expect((await webhook(signature)).status).toBe(200);
    expect((await fetch(`${base}/api/sync/v1/status`)).status).toBe(401);
    expect((await fetch(`${base}/api/sync/v1/status`, { headers: { "X-Sync-Api-Key": "x".repeat(32) } })).status).toBe(204);
  });
});
