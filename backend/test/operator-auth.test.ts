import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.locals.testUser = req.get("x-test-verified-user");
    next();
  },
  getAuth: (req: express.Request) => ({ isAuthenticated: Boolean(req.res?.locals.testUser), userId: req.res?.locals.testUser }),
}));

import { createPrivateApiBoundary } from "../src/operator-auth.js";
import { requireIngestOperatorSession } from "../src/sync/auth.js";

const originalEnv = { ...process.env };
let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
  process.env = { ...originalEnv };
});

async function start() {
  const app = express();
  app.use("/api", createPrivateApiBoundary());
  app.get("/api/rooms", (_req, res) => res.sendStatus(204));
  app.post("/api/ingest/run", requireIngestOperatorSession, (_req, res) => res.sendStatus(204));
  app.post("/api/one/webhook", (_req, res) => res.sendStatus(202));
  app.post("/api/one/auth-token", (_req, res) => res.sendStatus(202));
  app.post("/api/one/operator-session", (_req, res) => res.sendStatus(202));
  server = createServer(app);
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function configure() {
  process.env.CLERK_AUTH_ENABLED = "true";
  process.env.CLERK_OPERATOR_USER_ID = "user_operator";
  process.env.CLERK_SECRET_KEY = "test-secret";
  process.env.CLERK_PUBLISHABLE_KEY = "test-publishable";
  process.env.ONE_SESSION_SECRET = "legacy-secret";
}

describe("private API boundary", () => {
  it("fails closed when activation is missing even with Clerk credentials", async () => {
    configure();
    delete process.env.CLERK_AUTH_ENABLED;
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(503);
  });

  it("allows explicit legacy mode only outside production", async () => {
    process.env.CLERK_AUTH_ENABLED = "false";
    process.env.NODE_ENV = "production";
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(503);
  });

  it("preserves explicit legacy mode in development", async () => {
    process.env.CLERK_AUTH_ENABLED = "false";
    process.env.NODE_ENV = "development";
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(204);
  });

  it("fails closed on partial configuration but preserves independently authenticated endpoints", async () => {
    process.env.CLERK_AUTH_ENABLED = "true";
    delete process.env.CLERK_OPERATOR_USER_ID;
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(503);
    expect((await fetch(`${base}/api/one/webhook`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${base}/api/one/auth-token`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${base}/api/one/operator-session`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${base}/api/one/webhook`)).status).toBe(503);
  });

  it("fails closed for a misspelled activation flag", async () => {
    configure();
    process.env.CLERK_AUTH_ENABLED = "TRUE";
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(503);
  });

  it("requires the verified configured user for reads and operator routes", async () => {
    configure();
    const base = await start();
    expect((await fetch(`${base}/api/rooms`)).status).toBe(401);
    expect((await fetch(`${base}/api/rooms`, { headers: { "x-test-verified-user": "user_other" } })).status).toBe(403);
    expect((await fetch(`${base}/api/rooms`, { headers: { "x-test-verified-user": "user_operator" } })).status).toBe(204);
    expect((await fetch(`${base}/api/ingest/run`, { method: "POST", headers: { "x-test-verified-user": "user_operator" } })).status).toBe(204);
  });

  it("accepts a legacy cookie only on previously guarded routes", async () => {
    configure();
    const base = await start();
    const expiry = String(Date.now() + 60_000);
    const signature = createHmac("sha256", "legacy-secret").update(expiry).digest("base64url");
    const cookie = `one_operator_session=${expiry}.${signature}`;
    expect((await fetch(`${base}/api/ingest/run`, { method: "POST", headers: { cookie } })).status).toBe(204);
    expect((await fetch(`${base}/api/rooms`, { headers: { cookie } })).status).toBe(401);
    expect((await fetch(`${base}/api/rooms`, { headers: { cookie: "one_operator_session=forged" } })).status).toBe(401);
    expect((await fetch(`${base}/api/rooms`, { headers: { cookie, "x-test-verified-user": "user_other" } })).status).toBe(403);
  });
});
