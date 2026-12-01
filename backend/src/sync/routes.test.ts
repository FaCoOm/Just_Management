import { createHmac } from "node:crypto";
import { type AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type PrismaClient } from "@prisma/client";
import { requireIngestOperatorSession, type SyncConfig } from "./auth";
import { registerSyncRoutes } from "./routes";

const key = "a".repeat(32);
const origin = `chrome-extension://${"a".repeat(32)}`;
const reservation = {
  id: "11111111-1111-4111-8111-111111111111", property_id: "property", primary_room_id: null,
  status: "pending", check_in_date: new Date("2026-12-01"), check_out_date: new Date("2026-12-02"),
  guest_name: "Guest", guest_count: 1,
};
const db = {
  channel_listings: { findMany: vi.fn().mockResolvedValue([]) },
  rooms: { findMany: vi.fn().mockResolvedValue([]) },
  reservations: { findMany: vi.fn().mockResolvedValue([reservation]), findFirst: vi.fn().mockResolvedValue(reservation), findUnique: vi.fn().mockResolvedValue(reservation) },
  stay_experiences: { findMany: vi.fn().mockResolvedValue([]) },
  properties: { findUnique: vi.fn().mockResolvedValue({ id: "property" }) },
  guest_requests: { create: vi.fn().mockImplementation(async ({ data }) => ({ id: "request", ...data })) },
};
const config: SyncConfig = { origin, credentials: [{ key, scopes: ["ingest:listings", "operations:read", "guest-requests:write"], sourceAccounts: ["account-a"] }] };
const app = express();
app.use("/api/sync/v1", registerSyncRoutes(db as unknown as PrismaClient, router => {
  router.post("/ingest/listings", (_req, res) => { res.json({ accepted: true }); });
}, config));
app.use("/api/ingest", requireIngestOperatorSession);
app.get("/api/ingest/pipeline/status", (_req, res) => { res.json({ ok: true }); });
let server: ReturnType<typeof app.listen>;
let base: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

describe("sync boundary and operations", () => {
  it("pins CORS and rejects unauthenticated access", async () => {
    const preflight = await fetch(`${base}/api/sync/v1/ingest/listings`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect((await fetch(`${base}/api/sync/v1/status`)).status).toBe(401);
    expect((await fetch(`${base}/api/sync/v1/status`, { headers: { Origin: "https://evil.example", "X-Sync-Api-Key": key } })).status).toBe(403);
  });

  it("enforces account binding and scopes before ingest", async () => {
    const request = (path: string, sourceAccount: string) => fetch(`${base}/api/sync/v1/ingest/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Api-Key": key }, body: JSON.stringify({ sourceAccount }),
    });
    expect((await request("listings", "account-b")).status).toBe(403);
    expect((await request("reservations", "account-a")).status).toBe(403);
    expect((await request("listings", "account-a")).status).toBe(200);
  });

  it("gates passcodes and scopes operations to the account", async () => {
    const headers = { "X-Sync-Api-Key": key };
    expect((await fetch(`${base}/api/sync/v1/operations?sourceAccount=account-a&date=2026-12-01&includeSensitive=true`, { headers })).status).toBe(403);
    const response = await fetch(`${base}/api/sync/v1/operations?sourceAccount=account-a&date=2026-12-01`, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ schemaVersion: 1, arrivals: [{ id: reservation.id }] });
    expect(db.reservations.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ reservation_external_refs: { some: { channel: { slug: "airbnb" }, external_account: { account_key: "account-a" } } } }) }));
    expect(db.rooms.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.not.objectContaining({ passcode: true }) }));
  });

  it("looks up and escalates only account-linked reservations", async () => {
    const headers = { "X-Sync-Api-Key": key, "Content-Type": "application/json" };
    const lookup = await fetch(`${base}/api/sync/v1/reservations/lookup?sourceAccount=account-a&confirmationCode=ABC`, { headers });
    expect(await lookup.json()).toMatchObject({ reservations: [{ id: reservation.id }] });
    const result = await fetch(`${base}/api/sync/v1/guest-requests`, { method: "POST", headers, body: JSON.stringify({ sourceAccount: "account-a", reservation_id: reservation.id, request_type: "message", description: "Help" }) });
    expect(result.status).toBe(201);
    expect(await result.json()).toMatchObject({ reservation_id: reservation.id, property_id: "property", request_type: "message" });
    expect(db.reservations.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ reservation_external_refs: { some: { channel: { slug: "airbnb" }, external_account: { account_key: "account-a" } } } }) }));
  });

  it("protects legacy ingest with a signed operator session", async () => {
    const original = process.env.ONE_SESSION_SECRET;
    process.env.ONE_SESSION_SECRET = "test-session-secret";
    try {
      expect((await fetch(`${base}/api/ingest/pipeline/status`)).status).toBe(401);
      const expires = String(Date.now() + 60000);
      const signature = createHmac("sha256", process.env.ONE_SESSION_SECRET).update(expires).digest("base64url");
      expect((await fetch(`${base}/api/ingest/pipeline/status`, { headers: { Cookie: `one_operator_session=${expires}.${signature}` } })).status).toBe(200);
      expect((await fetch(`${base}/api/ingest/pipeline/status`, { headers: { Cookie: `one_operator_session=${expires}.invalid` } })).status).toBe(401);
    } finally {
      if (original === undefined) delete process.env.ONE_SESSION_SECRET; else process.env.ONE_SESSION_SECRET = original;
    }
  });
});
