import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Prisma, type PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryOperatorRouter } from "./inventory-operator";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForRooms } from "../lib/dynamic-room-titles";
vi.mock("../lib/dynamic-room-titles", () => ({ lockDynamicTitleMutation: vi.fn(), lockDynamicTitleRooms: vi.fn(), syncDynamicTitlesForRooms: vi.fn() }));

const id = "11111111-1111-4111-8111-111111111111";
const target = "22222222-2222-4222-8222-222222222222";
const typeRow = { id, code: "1", family: "Family", title: "Title", ota_name: null, max_occupancy: 2, dynamic_title_from_ota: false, is_active: true };
const roomRow = { id, property_id: id, room_name: "Name", room_number: "1", room_type_id: id, room_type: "Title", floor: 1, status: "Vacant", display_title_override: null, is_active: true, passcode: "private" };
const db = {
  $queryRaw: vi.fn(), $executeRaw: vi.fn(), $transaction: vi.fn(),
  rooms: { findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(), delete: vi.fn() },
  room_types: { findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), update: vi.fn() },
  properties: { findUnique: vi.fn() },
  listing_room_mappings: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() }, reservation_room_allocations: { count: vi.fn() },
  reservations: { count: vi.fn(), findFirst: vi.fn(), update: vi.fn() }, maintenance_issues: { count: vi.fn() }, guest_requests: { count: vi.fn() }, guests: { count: vi.fn() }, stay_registrations: { count: vi.fn() },
};
const app = express(); app.use(express.json()); app.use("/api", createInventoryOperatorRouter(db as unknown as PrismaClient));
let server: Server; let base: string; let cookie: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1"); await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ONE_SESSION_SECRET = "inventory-test-secret";
  const expiry = String(Date.now() + 60000); cookie = `one_operator_session=${expiry}.${createHmac("sha256", process.env.ONE_SESSION_SECRET).update(expiry).digest("base64url")}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); delete process.env.ONE_SESSION_SECRET; });
beforeEach(() => {
  vi.resetAllMocks(); db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.rooms.findUnique.mockResolvedValue(roomRow); db.room_types.findUnique.mockResolvedValue(typeRow);
  db.rooms.findMany.mockResolvedValue([]); db.listing_room_mappings.findMany.mockResolvedValue([]);
  for (const table of [db.listing_room_mappings, db.reservation_room_allocations, db.reservations, db.maintenance_issues, db.guest_requests, db.guests, db.stay_registrations]) table.count.mockResolvedValue(0);
});
function request(path: string, method = "GET", body?: unknown, origin = base) {
  return fetch(`${base}/api${path}`, { method, headers: { cookie, origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
describe("inventory operator", () => {
  it("guards and validates bulk status updates before accessing inventory", async () => {
    const body = { roomIds: [id], status: "Vacant" };
    expect((await fetch(`${base}/api/rooms/bulk-status`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
    expect((await request("/rooms/bulk-status", "POST", body, "https://evil.example")).status).toBe(403);
    for (const invalid of [{ roomIds: [], status: "Vacant" }, { roomIds: [id, id.toUpperCase()], status: "Vacant" }, { roomIds: Array(101).fill(id), status: "Vacant" }, { roomIds: [id], status: "bogus" }]) {
      expect((await request("/rooms/bulk-status", "POST", invalid)).status).toBe(400);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it("locks the full batch before status writes and rejects missing reservations", async () => {
    db.rooms.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ ...roomRow, id: where.id }));
    db.reservations.findFirst.mockResolvedValue(null);
    db.rooms.update.mockResolvedValue(roomRow);
    const response = await request("/rooms/bulk-status", "POST", { roomIds: [target, id], status: "Checked In" });
    expect(response.status).toBe(409);
    expect(db.rooms.update).not.toHaveBeenCalled();
    expect(db.$queryRaw.mock.calls[0][1]).toBe(id);
    expect(db.$queryRaw.mock.calls[1][1]).toBe(target);
  });
  it("updates rooms and active reservations in one transaction", async () => {
    db.rooms.findUnique.mockResolvedValue(roomRow);
    db.reservations.findFirst.mockResolvedValue({ id: target });
    db.rooms.update.mockResolvedValue(roomRow); db.reservations.update.mockResolvedValue({ id: target });
    const response = await request("/rooms/bulk-status", "POST", { roomIds: [id], status: "Checked In" });
    expect(await response.json()).toEqual({ updated: 1 });
    expect(db.reservations.update).toHaveBeenCalledWith({ where: { id: target }, data: { status: "checked_in" } });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
  it("requires a signed session and same-origin writes", async () => {
    expect((await fetch(`${base}/api/rooms`)).status).toBe(401);
    expect((await request("/rooms", "POST", {}, "https://evil.example")).status).toBe(403);
  });
  it("permits a configured frontend origin but not an unconfigured origin", async () => {
    const configuredApp = express(); configuredApp.use(express.json());
    configuredApp.use("/api", createInventoryOperatorRouter(db as unknown as PrismaClient, origin => origin === "https://frontend.example"));
    const listener = configuredApp.listen(0, "127.0.0.1"); await once(listener, "listening");
    const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/rooms`;
    try {
      const send = (origin: string) => fetch(url, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: "{}" });
      expect((await send("https://frontend.example")).status).toBe(400);
      expect((await send("https://evil.example")).status).toBe(403);
    } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
  });
  it("never returns passcodes in inventory responses", async () => {
    db.rooms.findMany.mockResolvedValue([roomRow]);
    const res = await request("/rooms"); const data = await res.json() as { rooms: Array<Record<string, unknown>> };
    expect(data.rooms[0]).not.toHaveProperty("passcode"); expect(data.rooms[0].roomTypeId).toBe(id);
  });
  it("includes stay registrations in the preflight and rechecks at removal", async () => {
    db.stay_registrations.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const preflight = await (await request(`/rooms/${id}/removal-preflight`)).json();
    expect(preflight).toMatchObject({ stayRegistrations: 0, removal: "delete" });
    db.listing_room_mappings.updateMany.mockResolvedValue({ count: 1 }); db.rooms.update.mockResolvedValue(roomRow);
    const removed = await request(`/rooms/${id}`, "DELETE");
    expect(await removed.json()).toEqual({ removal: "archive" });
    expect(db.rooms.delete).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(db.$executeRaw.mock.invocationCallOrder[0]);
    expect(db.listing_room_mappings.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { room_id: id, status: "active", archived_at: null } }));
    expect(db.rooms.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ is_active: false }) }));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted" });
  });
  it("hard deletes only an unreferenced room", async () => {
    db.rooms.delete.mockResolvedValue(roomRow);
    expect(await (await request(`/rooms/${id}`, "DELETE")).json()).toEqual({ removal: "delete" });
    expect(db.rooms.delete).toHaveBeenCalledWith({ where: { id } });
  });
  it("recomputes every room affected by archiving a composite mapping", async () => {
    db.listing_room_mappings.findMany.mockResolvedValueOnce([{ channel_listing_id: target }]).mockResolvedValueOnce([{ room_id: id }, { room_id: target }]);
    db.listing_room_mappings.count.mockResolvedValue(1); db.listing_room_mappings.updateMany.mockResolvedValue({ count: 1 }); db.rooms.update.mockResolvedValue(roomRow);
    expect((await request(`/rooms/${id}`, "DELETE")).status).toBe(200);
    expect(lockDynamicTitleRooms).toHaveBeenCalledWith(db, [id, id, target]);
    expect(syncDynamicTitlesForRooms).toHaveBeenCalledWith(db, [id, id, target]);
  });
  it("rejects type archival while rooms reference it", async () => {
    db.rooms.count.mockResolvedValue(2);
    const response = await request(`/room-types/${id}`, "DELETE");
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: "ROOM_TYPE_IN_USE", details: { activeRooms: 2 } });
    expect(db.room_types.update).not.toHaveBeenCalled();
  });
  it("takes the global title lock before creating a type", async () => {
    db.room_types.create.mockResolvedValue(typeRow);
    const response = await request("/room-types", "POST", { code: "1", family: "Family", title: "Title", otaName: null, maxOccupancy: 2, dynamicTitleFromOta: false });
    expect(response.status).toBe(201);
    expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(db.room_types.create.mock.invocationCallOrder[0]);
  });
  it("reassigns active rooms and their compatibility string in one transaction", async () => {
    db.room_types.findUniqueOrThrow.mockResolvedValue({ ...typeRow, id: target, title: "New title" }); db.rooms.updateMany.mockResolvedValue({ count: 2 });
    const response = await request(`/room-types/${id}/reassign`, "POST", { targetTypeId: target });
    expect(await response.json()).toEqual({ reassigned: 2 });
    expect(db.rooms.updateMany).toHaveBeenCalledWith({ where: { room_type_id: id, is_active: true }, data: { room_type_id: target, room_type: "New title" } });
  });
  it("preserves an unrecognized legacy type when editing an unassigned room", async () => {
    db.rooms.findUnique.mockResolvedValue({ ...roomRow, room_type_id: null, room_type: "Legacy custom" });
    db.properties.findUnique.mockResolvedValue({ id }); db.rooms.update.mockResolvedValue({ ...roomRow, room_type_id: null });
    const response = await request(`/rooms/${id}`, "PATCH", { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null });
    expect(response.status).toBe(200);
    expect(db.rooms.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ room_type: "Legacy custom" }) }));
  });
  it("uses the previous internal type title when unassigning a derived room", async () => {
    db.rooms.findUnique.mockResolvedValue({ ...roomRow, room_type: "OTA title" });
    db.room_types.findUniqueOrThrow.mockResolvedValue({ title: "Internal fallback" });
    db.properties.findUnique.mockResolvedValue({ id }); db.rooms.update.mockResolvedValue({ ...roomRow, room_type_id: null });
    const response = await request(`/rooms/${id}`, "PATCH", { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null });
    expect(response.status).toBe(200);
    expect(db.rooms.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ room_type: "Internal fallback", room_type_id: null }) }));
  });
  it("requires the selected listing to have one active full-occupancy mapping", async () => {
    const input = { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null, primaryTitleListingId: target };
    db.listing_room_mappings.findMany.mockResolvedValueOnce([{ room_id: id, mapping_role: "composite", channel_listing: { title: "Listing" } }]);
    const rejected = await request(`/rooms/${id}`, "PATCH", input);
    expect(rejected.status).toBe(409); expect(await rejected.json()).toEqual({ error: "PRIMARY_TITLE_LISTING_INELIGIBLE" });
    db.listing_room_mappings.findMany.mockResolvedValueOnce([{ room_id: id, mapping_role: "full_occupancy", channel_listing: { title: "Listing" } }]);
    db.properties.findUnique.mockResolvedValue({ id }); db.rooms.update.mockResolvedValue({ ...roomRow, primary_title_listing_id: target });
    const accepted = await request(`/rooms/${id}`, "PATCH", input);
    expect(accepted.status).toBe(200); expect(await accepted.json()).toMatchObject({ room: { primaryTitleListingId: target } });
  });
  it("accepts the same room UUID with different letter casing", async () => {
    const mixed = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    db.rooms.findUnique.mockResolvedValue({ ...roomRow, id: mixed.toLowerCase(), room_type_id: null, room_type: "Legacy" });
    db.listing_room_mappings.findMany.mockResolvedValueOnce([{ room_id: mixed.toLowerCase(), mapping_role: "full_occupancy", channel_listing: { title: "Listing" } }]);
    db.properties.findUnique.mockResolvedValue({ id }); db.rooms.update.mockResolvedValue(roomRow);
    const response = await request(`/rooms/${mixed}`, "PATCH", { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null, primaryTitleListingId: target });
    expect(response.status).toBe(200);
  });
  it("accepts the same property UUID in uppercase even with room dependencies", async () => {
    const propertyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    db.rooms.findUnique.mockResolvedValue({ ...roomRow, property_id: propertyId, room_type_id: null });
    db.guests.count.mockResolvedValue(1);
    db.properties.findUnique.mockResolvedValue({ id: propertyId }); db.rooms.update.mockResolvedValue(roomRow);
    const input = { propertyId: propertyId.toUpperCase(), name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null };
    expect((await request(`/rooms/${id}`, "PATCH", input)).status).toBe(200);
    const move = await request(`/rooms/${id}`, "PATCH", { ...input, propertyId: target });
    expect(move.status).toBe(409); expect(await move.json()).toEqual({ error: "ROOM_PROPERTY_IN_USE" });
  });
  it("rejects blank or multi-room selections and untyped overrides", async () => {
    const input = { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null, primaryTitleListingId: target };
    const mapping = { room_id: id, mapping_role: "full_occupancy", channel_listing: { title: " " } };
    db.listing_room_mappings.findMany.mockResolvedValueOnce([mapping]).mockResolvedValueOnce([{ ...mapping, channel_listing: { title: "Listing" } }, { ...mapping, room_id: target }]);
    expect((await request(`/rooms/${id}`, "PATCH", input)).status).toBe(409);
    expect((await request(`/rooms/${id}`, "PATCH", input)).status).toBe(409);
    const response = await request(`/rooms/${id}`, "PATCH", { ...input, displayTitleOverride: "Custom" });
    expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: "UNTYPED_ROOM_OVERRIDE" });
  });
  it("preserves omitted primary selection and allows explicitly clearing it", async () => {
    const input = { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null };
    db.properties.findUnique.mockResolvedValue({ id }); db.rooms.update.mockResolvedValue(roomRow);
    expect((await request(`/rooms/${id}`, "PATCH", input)).status).toBe(200);
    expect(db.rooms.update.mock.calls[0][0].data).not.toHaveProperty("primary_title_listing_id");
    expect((await request(`/rooms/${id}`, "PATCH", { ...input, primaryTitleListingId: null })).status).toBe(200);
    expect(db.rooms.update.mock.calls[1][0].data).toHaveProperty("primary_title_listing_id", null);
  });
  it("updates only primary selection in the targeted endpoint", async () => {
    db.rooms.findUniqueOrThrow.mockResolvedValue({ ...roomRow, room_name: "Concurrent edit", primary_title_listing_id: target });
    db.listing_room_mappings.findMany.mockResolvedValue([{ room_id: id, mapping_role: "full_occupancy", channel_listing: { title: "Listing" } }]);
    const response = await request(`/rooms/${id}/primary-title-listing`, "PATCH", { primaryTitleListingId: target });
    expect(response.status).toBe(200);
    expect(db.rooms.update).toHaveBeenCalledWith({ where: { id }, data: { primary_title_listing_id: target } });
    expect(await response.json()).toMatchObject({ room: { name: "Concurrent edit", primaryTitleListingId: target } });
    expect((await request(`/rooms/${id}/primary-title-listing`, "PATCH", {})).status).toBe(400);
  });
  it("validates mutation inputs before querying", async () => {
    expect((await request("/rooms", "POST", { propertyId: id })).status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it("returns a conflict when the database rejects a duplicate active number", async () => {
    db.properties.findUnique.mockResolvedValue({ id });
    db.rooms.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("unique constraint", { code: "P2002", clientVersion: "test" }));
    const response = await request("/rooms", "POST", { propertyId: id, name: "Name", number: "1", roomTypeId: null, floor: 1, status: "Vacant", displayTitleOverride: null });
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: "INVENTORY_CONFLICT" });
  });
});
