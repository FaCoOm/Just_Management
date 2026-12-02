import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $executeRaw: vi.fn(),
  properties: { upsert: vi.fn() }, rooms: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  room_types: { findUnique: vi.fn() },
  listing_room_mappings: { count: vi.fn() }, reservation_room_allocations: { count: vi.fn() },
  maintenance_issues: { count: vi.fn() }, guest_requests: { count: vi.fn() }, guests: { count: vi.fn() },
  reservations: { count: vi.fn() }, stay_registrations: { count: vi.fn() },
}));
vi.mock("@prisma/client", async importOriginal => {
  const original = await importOriginal<typeof import("@prisma/client")>();
  return { ...original, PrismaClient: vi.fn(function () { return db; }) };
});
import { applyProperty, applyRoom, planRoomDeltasForProperty, preflightStrictDeletions } from "../scripts/seed-rooms-sot";

describe("inventory seed safety", () => {
  beforeEach(() => { vi.resetAllMocks(); db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db)); });
  it("does not overwrite an existing property or room", async () => {
    db.rooms.findFirst.mockResolvedValue({ id: "existing" });
    await applyProperty({ slug: "mh", name: "Seed name", parserPrefix: "MH", rooms: [] });
    await applyRoom("property", { roomName: "01", code: "2" });
    expect(db.properties.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
    expect(db.rooms.create).not.toHaveBeenCalled();
  });
  it("reports archived-only identities and does not recreate them", async () => {
    db.rooms.findMany.mockResolvedValue([{ id: "retired", room_number: "01", room_name: "Standard — 01", room_type: "Standard", is_active: false }]);
    const sot = { slug: "mh", name: "MH", parserPrefix: "MH", rooms: [{ roomName: "01", code: "2" as const }] };
    expect(await planRoomDeltasForProperty("property", sot)).toMatchObject([{ action: "archived_only", before: null }]);
    db.rooms.findFirst.mockResolvedValueOnce({ id: "retired" }).mockResolvedValueOnce(null);
    expect(await applyRoom("property", sot.rooms[0])).toBe("archived_only");
    expect(db.rooms.create).not.toHaveBeenCalled();
  });
  it("uses the active replacement instead of the archived room in planning", async () => {
    const archived = { id: "retired", room_number: "01", room_name: "Old", room_type: "Old", is_active: false };
    const active = { id: "active", room_number: "01", room_name: "Standard — 01", room_type: "Standard", is_active: true };
    const sot = { slug: "mh", name: "MH", parserPrefix: "MH", rooms: [{ roomName: "01", code: "2" as const }] };
    for (const rows of [[active, archived], [archived, active]]) {
      db.rooms.findMany.mockResolvedValueOnce(rows);
      expect(await planRoomDeltasForProperty("property", sot)).toMatchObject([{ action: "noop", before: { id: "active" } }]);
    }
    db.rooms.findFirst.mockResolvedValueOnce({ id: "retired" }).mockResolvedValueOnce({ id: "active" });
    expect(await applyRoom("property", sot.rooms[0])).toBe("existing");
    expect(db.rooms.create).not.toHaveBeenCalled();
  });
  it("creates missing rooms using the active catalog record", async () => {
    db.rooms.findFirst.mockResolvedValue(null); db.room_types.findUnique.mockResolvedValue({ id: "type", title: "Operator title", is_active: true });
    await applyRoom("property", { roomName: "01", code: "2" });
    expect(db.rooms.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ room_type: "Operator title", room_type_id: "type" }) }));
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.rooms.findFirst.mock.invocationCallOrder[0]);
  });
  it("blocks strict deletion when a stay registration references a room", async () => {
    for (const model of [db.listing_room_mappings, db.reservation_room_allocations, db.maintenance_issues, db.guest_requests, db.guests, db.reservations, db.stay_registrations]) model.count.mockResolvedValue(0);
    db.stay_registrations.count.mockResolvedValue(1);
    const result = await preflightStrictDeletions({ propertiesToDelete: [], roomsToDelete: [{ id: "room", property_id: "property", property_slug: "mh", room_number: "01" }] });
    expect(result).toEqual({ blocked: true, blockers: [{ table: "stay_registrations", count: 1 }] });
  });
});
