import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOtaOperatorRouter } from "./ota-operator";
import { processListingSync } from "../ingest/services/listings";

vi.mock("../ingest/services/listings", () => ({ processListingSync: vi.fn() }));

const listingId = "11111111-1111-4111-8111-111111111111";
const roomId = "22222222-2222-4222-8222-222222222222";
const db = {
  channel_listings: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  listing_room_mappings: { findMany: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
  rooms: { count: vi.fn(), findMany: vi.fn(), update: vi.fn() }, channel_listing_aliases: { upsert: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  sync_runs: { findMany: vi.fn(), findUnique: vi.fn() }, sync_dead_letters: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  properties: { findMany: vi.fn().mockResolvedValue([]) }, external_accounts: { findFirst: vi.fn() },
  $executeRaw: vi.fn(), $queryRaw: vi.fn(), $transaction: vi.fn(),
};
db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
const trustedOrigin = "https://frontend.example";
const app = express(); app.use(express.json()); app.use("/api", createOtaOperatorRouter(db as unknown as PrismaClient, origin => origin === trustedOrigin));
app.get("/api/rooms", (_req, res) => { res.json({ reached: "legacy" }); });
app.post("/api/sync/v1/ingest/listings", (req, res) => {
  if (req.get("x-sync-api-key") !== "test-key") { res.status(401).end(); return; }
  res.json({ reached: "sync" });
});
let server: Server;
let base: string; let cookie: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ONE_SESSION_SECRET = "operator-test-secret";
  const expiry = String(Date.now() + 60000);
  cookie = `one_operator_session=${expiry}.${createHmac("sha256", process.env.ONE_SESSION_SECRET).update(expiry).digest("base64url")}`;
});
afterAll(() => { server.close(); delete process.env.ONE_SESSION_SECRET; });
function request(path: string, options: RequestInit = {}) { return fetch(`${base}/api${path}`, options); }

describe("OTA operator endpoints", () => {
  it("passes unrelated legacy and independently authenticated sync requests through", async () => {
    const rooms = await request("/rooms");
    expect(rooms.status).toBe(200); expect(await rooms.json()).toEqual({ reached: "legacy" });
    const sync = await request("/sync/v1/ingest/listings", { method: "POST", headers: { "x-sync-api-key": "test-key" } });
    expect(sync.status).toBe(200); expect(await sync.json()).toEqual({ reached: "sync" });
    expect((await request("/sync/v1/ingest/listings", { method: "POST" })).status).toBe(401);
    for (const path of ["/otas/mappings", "/sync-runs", `/sync-runs/${listingId}/dead-letters`]) expect((await request(path)).status).toBe(401);
    for (const [method, path] of [["PUT", `/channel-listings/${listingId}/mappings`], ["POST", `/channel-listings/${listingId}/aliases`], ["PATCH", `/channel-listings/${listingId}/aliases/${roomId}`]]) {
      expect((await request(path, { method })).status).toBe(401);
    }
  });
  it("enforces cookie and same-origin mutation guard", async () => {
    expect((await request("/otas/mappings")).status).toBe(401);
    const response = await request(`/channel-listings/${listingId}/mappings`, { method: "PUT", headers: { cookie, origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ error: "OPERATOR_ORIGIN_DENIED" });
    expect((await request(`/channel-listings/${listingId}/aliases`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: '{}' })).status).toBe(403);
    expect((await request(`/channel-listings/${listingId}/aliases`, { method: "POST", headers: { cookie, origin: trustedOrigin, "content-type": "application/json" }, body: '{}' })).status).toBe(400);
  });
  it("uses the database UUID for the lock for differently cased URL IDs", async () => {
    const canonical = "abcdefab-cdef-4abc-8abc-abcdefabcdef";
    db.channel_listings.findUnique.mockResolvedValue({ id: canonical });
    db.listing_room_mappings.findMany.mockResolvedValue([]);
    db.$executeRaw.mockClear();
    for (const id of [canonical, canonical.toUpperCase()]) {
      const response = await request(`/channel-listings/${id}/mappings`, { method: "PUT", headers: { cookie, origin: trustedOrigin, "content-type": "application/json" }, body: JSON.stringify({ mappingVersion: "0".repeat(64), mappings: [] }) });
      expect(response.status).toBe(409);
    }
    const listingLocks = db.$executeRaw.mock.calls.filter(call => call[1] === `ota-mapping:${canonical}`);
    expect(listingLocks).toHaveLength(2);
    expect(db.$executeRaw.mock.calls[0][1]).toBe("dynamic-room-title-mutation");
    expect(db.$executeRaw.mock.calls[2][1]).toBe("dynamic-room-title-mutation");
  });
  it("returns versioned mappings and rejects stale writes and missing rooms", async () => {
    db.channel_listings.findMany.mockResolvedValue([{ id: listingId, provider_listing_id: "12345", title: "Test", internal_name: null, listing_type: "home", status: "listed", public_url: null, host_editor_url: null, last_synced_at: null, external_account: { id: listingId, account_key: "main", display_name: "Main" }, listing_room_mappings: [], channel_listing_aliases: [] }]);
    const get = await request("/otas/mappings", { headers: { cookie } });
    const result = await get.json() as { listings: Array<{ mappingVersion: string }> };
    const version = result.listings[0].mappingVersion;
    db.channel_listings.findUnique.mockResolvedValue({ id: listingId }); db.listing_room_mappings.findMany.mockResolvedValue([]);
    const put = (v: string) => request(`/channel-listings/${listingId}/mappings`, { method: "PUT", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify({ mappingVersion: v, mappings: [{ roomId, role: "full_occupancy" }] }) });
    expect((await put("0".repeat(64))).status).toBe(409);
    db.rooms.count.mockImplementation(async ({ where }: { where: { is_active?: boolean } }) => where.is_active ? 0 : 1);
    const inactive = await put(version);
    expect(inactive.status).toBe(404); expect(await inactive.json()).toEqual({ error: "ROOM_NOT_FOUND" });
    expect(db.listing_room_mappings.updateMany).not.toHaveBeenCalled();
    db.rooms.count.mockResolvedValue(1); db.listing_room_mappings.updateMany.mockResolvedValue({ count: 0 }); db.listing_room_mappings.upsert.mockResolvedValue({});
    db.rooms.findMany.mockResolvedValue([{ id: roomId, room_type: "Fallback", display_title_override: null, primary_title_listing_id: null,
      type: { title: "Fallback", dynamic_title_from_ota: true }, listing_room_mappings: [{ mapping_role: "full_occupancy", channel_listing: { id: listingId, title: "Synced title", listing_room_mappings: [{ id: "mapping" }] } }] }]);
    db.$executeRaw.mockClear(); db.rooms.update.mockClear();
    expect((await put(version)).status).toBe(200);
    expect(db.listing_room_mappings.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ status: "active", archived_at: null }) }));
    expect(db.rooms.update).toHaveBeenCalledWith({ where: { id: roomId }, data: { room_type: "Synced title" } });
    const roomLock = db.$executeRaw.mock.calls.findIndex(call => call[1] === `dynamic-room-title:${roomId}`);
    const globalLock = db.$executeRaw.mock.calls.findIndex(call => call[1] === "dynamic-room-title-mutation");
    const listingLock = db.$executeRaw.mock.calls.findIndex(call => call[1] === `ota-mapping:${listingId}`);
    expect(globalLock).toBeGreaterThanOrEqual(0);
    expect(listingLock).toBeGreaterThan(globalLock);
    expect(roomLock).toBeGreaterThan(listingLock);
    expect(roomLock).toBeGreaterThanOrEqual(0);
    expect(db.$executeRaw.mock.invocationCallOrder[roomLock]).toBeLessThan(db.listing_room_mappings.updateMany.mock.invocationCallOrder[0]);
    expect(db.listing_room_mappings.upsert.mock.invocationCallOrder[0]).toBeLessThan(db.rooms.update.mock.invocationCallOrder[0]);
  });
  it("limits sync data to selected non-payload fields", async () => {
    db.sync_runs.findMany.mockResolvedValue([]); db.sync_runs.findUnique.mockResolvedValue({ id: listingId, endpoint: "/api/ingest/listings", source_account: "main" }); db.sync_dead_letters.findMany.mockResolvedValue([]);
    expect((await request("/sync-runs", { headers: { cookie } })).status).toBe(200);
    expect((await request(`/sync-runs/${listingId}/dead-letters`, { headers: { cookie } })).status).toBe(200);
    expect(db.sync_dead_letters.findMany.mock.calls[0][0].select).not.toHaveProperty("normalized_payload");
  });
  it("suggests rooms from active database inventory, not the static catalog", async () => {
    db.properties.findMany.mockResolvedValue([{ slug: "ll", rooms: [{ room_number: "42", room_name: "Operator room" }] }]);
    db.channel_listings.findMany.mockResolvedValue([{ id: listingId, provider_listing_id: "123", title: "Test", internal_name: "LL - Operator room", listing_type: "home", status: "listed", public_url: null, host_editor_url: null, last_synced_at: null, external_account: { id: listingId, account_key: "main", display_name: "Main" }, listing_room_mappings: [], channel_listing_aliases: [] }]);
    const response = await request("/otas/mappings", { headers: { cookie } });
    expect((await response.json()).listings[0].suggestion).toMatchObject({ propertySlug: "ll", roomNumbers: ["42"] });
    expect(db.properties.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { status: "active" }, select: expect.objectContaining({ rooms: expect.objectContaining({ where: { is_active: true, archived_at: null } }) }) }));
  });
  it("prepares and retries a mapped dead letter without returning its private payload", async () => {
    const deadLetterId = "33333333-3333-4333-8333-333333333333";
    const payload = { id: "12345", name: "Suite", internalName: "LL - Unknown", extractedAt: "2026-01-02T00:00:00.000Z", secret: "do-not-expose" };
    db.sync_dead_letters.findUnique.mockResolvedValue({ id: deadLetterId, sync_run_id: "44444444-4444-4444-8444-444444444444", source_row_number: 2,
      created_at: new Date("2026-01-03T00:00:00.000Z"), failure_code: "ROOM_NOT_IN_SOT", normalized_payload: payload,
      resolved_at: null, resolution_sync_run_id: null, resolution_listing_id: null,
      sync_run: { endpoint: "/api/ingest/listings", source_account: "main" } });
    db.sync_dead_letters.findMany.mockResolvedValue([]);
    db.external_accounts.findFirst.mockResolvedValue({ id: roomId });
    db.channel_listings.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: listingId, external_account_id: roomId, last_synced_at: null });
    db.channel_listings.create.mockResolvedValue({ id: listingId, external_account_id: roomId, last_synced_at: null });
    const headers = { cookie, origin: trustedOrigin, "content-type": "application/json" };
    expect((await request(`/sync-dead-letters/${listingId}/prepare`, { method: "POST" })).status).toBe(401);
    expect((await request(`/sync-dead-letters/${listingId}/prepare`, { method: "POST", headers: { ...headers, origin: "https://evil.example" } })).status).toBe(403);
    const prepared = await request(`/sync-dead-letters/${deadLetterId}/prepare`, { method: "POST", headers });
    expect(await prepared.json()).toEqual({ listingId });
    expect(db.channel_listings.create.mock.calls.at(-1)?.[0].data.source_metadata).toEqual({ pending_operator_mapping: true });
    db.listing_room_mappings.findMany.mockResolvedValueOnce([]);
    const retry = () => request(`/sync-dead-letters/${deadLetterId}/retry`, { method: "POST", headers, body: JSON.stringify({ listingId }) });
    expect((await retry()).status).toBe(409);
    db.listing_room_mappings.findMany.mockResolvedValue([{ room_id: roomId }]); db.rooms.count.mockResolvedValue(1);
    vi.mocked(processListingSync).mockResolvedValue({ syncRunId: "retry-run", updated: 1, deadLetters: 0, errors: [] } as Awaited<ReturnType<typeof processListingSync>>);
    db.sync_dead_letters.update.mockResolvedValue({});
    const response = await retry(); expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ syncRunId: "retry-run", updated: 1 });
    expect(processListingSync).toHaveBeenCalledWith(expect.any(Buffer), "application/json", "main", false, "operator-retry", { client: db });
    expect(db.sync_dead_letters.update).toHaveBeenCalledWith({ where: { id: deadLetterId }, data: expect.objectContaining({ resolution_listing_id: listingId, resolution_sync_run_id: "retry-run" }) });
    db.sync_dead_letters.findUnique.mockResolvedValue({ resolved_at: new Date(), resolution_listing_id: listingId, resolution_sync_run_id: "retry-run" });
    const replay = await retry();
    expect(replay.status).toBe(200); expect(await replay.json()).toEqual({ syncRunId: "retry-run", updated: 1 });
    expect(processListingSync).toHaveBeenCalledTimes(1);
  });
  it("orders failed observations by capture timestamp and rejects missing timestamps", async () => {
    const deadLetterId = "33333333-3333-4333-8333-333333333333";
    const deadLetter = (extractedAt: string | undefined, createdAt: string, id: string) => ({ id, sync_run_id: id,
      source_row_number: 2, created_at: new Date(createdAt), failure_code: "ROOM_NOT_IN_SOT",
      normalized_payload: { id: "12345", name: "Suite", extractedAt }, resolved_at: null,
      resolution_sync_run_id: null, resolution_listing_id: null,
      sync_run: { endpoint: "/api/ingest/listings", source_account: "main" } });
    const stored = [
      deadLetter("2026-01-01T00:00:00.000Z", "2026-01-04T00:00:00.000Z", deadLetterId),
      deadLetter("2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z", "55555555-5555-4555-8555-555555555555"),
      { ...deadLetter("2026-01-03T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "66666666-6666-4666-8666-666666666666"), normalized_payload: { id: "other-provider-id", name: "Private unrelated", private: "must-not-select" } },
    ];
    db.sync_dead_letters.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => stored.find(letter => letter.id === where.id) ?? null);
    db.sync_dead_letters.findMany.mockImplementation(async ({ where, take }: { where: { id?: { gt: string }; failure_code: { in: string[] }; sync_run: { source_account: string; endpoint: { in: string[] } } }; take: number }) => stored.filter(letter =>
      where.sync_run.source_account === letter.sync_run.source_account && where.sync_run.endpoint.in.includes(letter.sync_run.endpoint) &&
      where.failure_code.in.includes(letter.failure_code) && (!where.id || letter.id > where.id.gt)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, take));
    const headers = { cookie, origin: trustedOrigin, "content-type": "application/json" };
    const prepare = () => request(`/sync-dead-letters/${deadLetterId}/prepare`, { method: "POST", headers });
    expect((await prepare()).status).toBe(409);
    expect(db.sync_dead_letters.findMany.mock.calls.at(-1)?.[0].where).toMatchObject({
      failure_code: { in: expect.arrayContaining(["ROOM_NOT_IN_SOT", "MALFORMED_FILE"]) },
    });
    expect(db.sync_dead_letters.findMany.mock.calls.at(-1)?.[0].select).toEqual({ id: true, normalized_payload: true });

    stored[0] = deadLetter("2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z", deadLetterId);
    stored[1] = deadLetter("2026-01-01T00:00:00.000Z", "2026-01-04T00:00:00.000Z", stored[1].id);
    expect((await prepare()).status).toBe(200);

    const missingTimestamp = deadLetter(undefined, "2026-01-01T00:00:00.000Z", deadLetterId);
    stored[0] = missingTimestamp;
    stored.splice(1);
    expect((await prepare()).status).toBe(404);
    stored[0] = deadLetter("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", deadLetterId);
    stored.push(deadLetter(undefined, "2026-01-02T00:00:00.000Z", "55555555-5555-4555-8555-555555555555"));
    expect((await prepare()).status).toBe(409);
    stored[1] = deadLetter("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", stored[1].id);
    expect((await prepare()).status).toBe(409);

    stored[0] = deadLetter("2026-01-01T00:00:00.000Z", "2026-01-04T00:00:00.000Z", deadLetterId);
    stored[1] = deadLetter(undefined, "2026-01-03T00:00:00.000Z", stored[1].id);
    expect((await prepare()).status).toBe(409);
    for (const payload of [
      { ProviderListingId: " 12345 ", extractedAt: "2026-01-02T00:00:00Z" },
      { " Listing ID ": 12345, extractedAt: "2026-01-02T00:00:00Z" },
      { provider_listing_id: "12345", extractedAt: "invalid" },
      { name: "Unidentified" },
    ]) {
      stored[1] = { ...stored[1], failure_code: "MALFORMED_FILE", normalized_payload: payload } as typeof stored[number];
      expect((await prepare()).status).toBe(409);
    }
    stored[1] = { ...stored[1], normalized_payload: { id: "other-provider-id", name: "Other" } };
    expect((await prepare()).status).toBe(200);
    const fillers = Array.from({ length: 205 }, (_, i) => ({ ...stored[1], id: `7${String(i).padStart(7, "0")}-0000-4000-8000-000000000000` }));
    stored.push(...fillers, { ...stored[1], id: "ffffffff-ffff-4fff-8fff-ffffffffffff", normalized_payload: { id: "12345", extractedAt: "2026-01-02T00:00:00Z" } });
    db.sync_dead_letters.findMany.mockClear();
    expect((await prepare()).status).toBe(409);
    expect(db.sync_dead_letters.findMany.mock.calls.length).toBeGreaterThan(1);
    expect(db.sync_dead_letters.findMany.mock.calls[1][0].where.id).toHaveProperty("gt");
    stored.splice(1, stored.length - 1,
      { ...stored[0], id: "55555555-5555-4555-8555-555555555555", failure_code: "MALFORMED_FILE", normalized_payload: { name: "Unidentified", extractedAt: "2025-12-31T00:00:00Z" } });
    expect((await prepare()).status).toBe(200);
    stored[1] = { ...stored[1], normalized_payload: { name: "Unidentified", extractedAt: "2026-01-02T00:00:00Z" } };
    expect((await prepare()).status).toBe(409);
    for (const extractedAt of ["2026-01-01T00:00:00.000Z", "invalid"]) {
      stored[1] = { ...stored[1], normalized_payload: { name: "Unidentified", extractedAt } };
      const response = await prepare();
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "RECOVERY_SUPERSEDED" });
    }
    stored.splice(1, 1, ...Array.from({ length: 999 }, (_, i) => ({ ...stored[0], id: `7${String(i).padStart(7, "0")}-0000-4000-8000-000000000000`, normalized_payload: { id: "other" } })));
    db.sync_dead_letters.findMany.mockClear();
    expect((await prepare()).status).toBe(200);
    expect(db.sync_dead_letters.findMany).toHaveBeenCalledTimes(6);
    expect(db.sync_dead_letters.findMany.mock.calls[5][0]).toMatchObject({ take: 1, select: { id: true } });
    stored.push({ ...stored[0], id: "ffffffff-ffff-4fff-8fff-ffffffffffff", normalized_payload: { id: "other" } });
    db.sync_dead_letters.findMany.mockClear();
    const limited = await prepare();
    expect(limited.status).toBe(409);
    expect(await limited.json()).toEqual({ error: "RECOVERY_FRESHNESS_LIMIT" });
    expect(db.sync_dead_letters.findMany).toHaveBeenCalledTimes(6);
  });
  it("reactivates existing aliases and confines changes to the listing", async () => {
    db.channel_listings.findUnique.mockResolvedValue({ external_account_id: roomId });
    db.channel_listing_aliases.upsert.mockResolvedValue({ id: roomId, alias_value: "Old title", alias_type: "manual", status: "active" });
    const headers = { cookie, origin: base, "content-type": "application/json" };
    const created = await request(`/channel-listings/${listingId}/aliases`, { method: "POST", headers, body: JSON.stringify({ value: "Old title" }) });
    expect(created.status).toBe(201);
    expect(db.channel_listing_aliases.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { status: "active", archived_at: null } }));
    db.channel_listing_aliases.updateMany.mockResolvedValue({ count: 0 });
    const missing = await request(`/channel-listings/${listingId}/aliases/${roomId}`, { method: "PATCH", headers, body: JSON.stringify({ status: "archived" }) });
    expect(missing.status).toBe(404);
    expect(db.channel_listing_aliases.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: roomId, channel_listing_id: listingId } }));
  });
});
