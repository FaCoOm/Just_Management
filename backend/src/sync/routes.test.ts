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
const syncRuns: Array<Record<string, unknown>> = [];
const db = {
  channel_listings: { findMany: vi.fn().mockResolvedValue([]) },
  rooms: { findMany: vi.fn().mockResolvedValue([]) },
  reservations: { findMany: vi.fn().mockResolvedValue([reservation]), findFirst: vi.fn().mockResolvedValue(reservation), findUnique: vi.fn().mockResolvedValue(reservation) },
  stay_experiences: { findMany: vi.fn().mockResolvedValue([]) },
  properties: { findUnique: vi.fn().mockResolvedValue({ id: "property" }) },
  guest_requests: { create: vi.fn().mockImplementation(async ({ data }) => ({ id: "request", ...data })) },
  sync_runs: {
    findFirst: vi.fn().mockImplementation(async ({ where }) =>
      syncRuns.find(row => row.source_account === where.source_account && row.endpoint === where.endpoint && row.idempotency_key === where.idempotency_key) ?? null),
    create: vi.fn().mockImplementation(async ({ data }) => {
      const row = { id: `run-${syncRuns.length + 1}`, ...data };
      syncRuns.push(row);
      return row;
    }),
  },
  $executeRaw: vi.fn().mockResolvedValue(1),
  $transaction: vi.fn().mockImplementation(async (callback: (tx: typeof db) => Promise<unknown>) => callback(db)),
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
  it("reports only the authenticated credential's scopes without exposing keys", async () => {
    const response = await fetch(`${base}/api/sync/v1/status`, { headers: { "X-Sync-Api-Key": key } });
    const body = await response.json();
    expect(body).toEqual({ ok: true, schemaVersion: 1, scopes: config.credentials[0].scopes });
    expect(JSON.stringify(body)).not.toContain(key);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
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

  it("supports idempotent guest-request creation, replay, mismatch conflict, and validation", async () => {
    syncRuns.length = 0;
    db.guest_requests.create.mockClear();
    db.sync_runs.create.mockClear();
    db.$executeRaw.mockClear();

    const baseHeaders = { "X-Sync-Api-Key": key, "Content-Type": "application/json" };
    const payload = { sourceAccount: "account-a", reservation_id: reservation.id, request_type: "maintenance", description: "AC leak" };

    // 1. First create with Idempotency-Key -> 201
    const first = await fetch(`${base}/api/sync/v1/guest-requests`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": "req-key-1" },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({ id: "request", reservation_id: reservation.id, request_type: "maintenance", description: "AC leak" });
    expect(db.guest_requests.create).toHaveBeenCalledTimes(1);
    expect(db.sync_runs.create).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(syncRuns[0]).toMatchObject({
      source_type: "extension-json",
      source_account: "account-a",
      endpoint: "/api/sync/v1/guest-requests",
      is_dry_run: false,
      status: "completed",
      idempotency_key: "req-key-1",
    });

    // 2. Replay with same key & payload -> 200 with same body, no duplicate guest_requests.create
    const replay = await fetch(`${base}/api/sync/v1/guest-requests`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": "req-key-1" },
      body: JSON.stringify(payload),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(db.guest_requests.create).toHaveBeenCalledTimes(1);

    // 3. Reuse same key with different payload -> 409
    const mismatch = await fetch(`${base}/api/sync/v1/guest-requests`, {
      method: "POST",
      headers: { ...baseHeaders, "Idempotency-Key": "req-key-1" },
      body: JSON.stringify({ ...payload, description: "Different issue" }),
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ error: "IDEMPOTENCY_KEY_REUSE_MISMATCH" });
    expect(db.guest_requests.create).toHaveBeenCalledTimes(1);

    // 4. Malformed Idempotency-Key headers -> 400
    for (const badKey of ["", "   ", "k".repeat(129), "key-\u00e9"]) {
      const bad = await fetch(`${base}/api/sync/v1/guest-requests`, {
        method: "POST",
        headers: { ...baseHeaders, "Idempotency-Key": badKey },
        body: JSON.stringify(payload),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "INVALID_IDEMPOTENCY_KEY" });
    }
    expect(db.guest_requests.create).toHaveBeenCalledTimes(1);

    // 5. Omitted Idempotency-Key header -> 201 backward-compatible
    const omitted = await fetch(`${base}/api/sync/v1/guest-requests`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(payload),
    });
    expect(omitted.status).toBe(201);
    expect(db.guest_requests.create).toHaveBeenCalledTimes(2);
    expect(db.sync_runs.create).toHaveBeenCalledTimes(1);
  });
});
