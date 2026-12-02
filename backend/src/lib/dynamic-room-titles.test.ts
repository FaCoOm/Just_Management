import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { lockDynamicTitleRooms, syncDynamicTitlesForListing, syncDynamicTitlesForRooms } from "./dynamic-room-titles";

const listing = (id: string, title: string, count = 1, role = "full_occupancy") => ({
  mapping_role: role,
  channel_listing: { id, title, listing_room_mappings: Array.from({ length: count }, (_, i) => ({ id: String(i) })) },
});
const room = (overrides: Record<string, unknown> = {}) => ({
  id: "room", room_type: "Old", display_title_override: null, primary_title_listing_id: null,
  type: { title: "Fallback", dynamic_title_from_ota: true }, listing_room_mappings: [], ...overrides,
});
function database(rows: ReturnType<typeof room>[]) {
  return {
    $executeRaw: vi.fn().mockResolvedValue(1),
    rooms: { findMany: vi.fn().mockResolvedValue(rows), update: vi.fn().mockResolvedValue({}) },
    listing_room_mappings: { findMany: vi.fn().mockResolvedValue([{ room_id: "room" }]) },
  };
}
const tx = (db: ReturnType<typeof database>) => db as unknown as Prisma.TransactionClient;

describe("dynamic room titles", () => {
  it("selects a unique full-occupancy listing, including its latest title on resync", async () => {
    const db = database([room({ listing_room_mappings: [listing("one", "Updated OTA title")] })]);
    await syncDynamicTitlesForListing(tx(db), "one");
    expect(db.listing_room_mappings.findMany).toHaveBeenCalledWith({ where: { channel_listing_id: "one", status: "active", archived_at: null }, select: { room_id: true } });
    expect(db.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "Updated OTA title" } });
  });
  it("falls back instead of guessing among multiple listings or composite mappings", async () => {
    for (const mappings of [[listing("a", "A"), listing("b", "B")], [listing("a", "A", 2)], [listing("a", "A", 1, "composite")], []]) {
      const db = database([room({ listing_room_mappings: mappings })]);
      await syncDynamicTitlesForRooms(tx(db), ["room"]);
      expect(db.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "Fallback" } });
    }
  });
  it("honors explicit eligible selection but never a stale or composite selection", async () => {
    const mappings = [listing("a", "A"), listing("b", "B")];
    const db = database([room({ primary_title_listing_id: "b", listing_room_mappings: mappings })]);
    await syncDynamicTitlesForRooms(tx(db), ["room"]);
    expect(db.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "B" } });
    const stale = database([room({ primary_title_listing_id: "missing", listing_room_mappings: mappings })]);
    await syncDynamicTitlesForRooms(tx(stale), ["room"]);
    expect(stale.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "Fallback" } });
  });
  it("gives override priority and reverts to type title when disabled", async () => {
    const a = database([room({ display_title_override: "Manual", listing_room_mappings: [listing("a", "OTA")] })]);
    await syncDynamicTitlesForRooms(tx(a), ["room"]);
    expect(a.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "Manual" } });
    const b = database([room({ type: { title: "Fallback", dynamic_title_from_ota: false }, listing_room_mappings: [listing("a", "OTA")] })]);
    await syncDynamicTitlesForRooms(tx(b), ["room"]);
    expect(b.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "Fallback" } });
  });
  it("locks rooms in stable order without duplicating locks", async () => {
    const db = database([]);
    await lockDynamicTitleRooms(tx(db), ["b", "a", "b"]);
    expect(db.$executeRaw.mock.calls.map(call => call[1])).toEqual(["dynamic-room-title:a", "dynamic-room-title:b"]);
  });
  it("uses one lock for differently cased UUIDs", async () => {
    const db = database([]);
    await lockDynamicTitleRooms(tx(db), ["ABCDEF00-0000-4000-8000-000000000000", "abcdef00-0000-4000-8000-000000000000"]);
    expect(db.$executeRaw.mock.calls.map(call => call[1])).toEqual(["dynamic-room-title:abcdef00-0000-4000-8000-000000000000"]);
  });
});
