import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForRooms } from "../lib/dynamic-room-titles";

export type RoomInput = { propertyId: string; name: string; number: string; roomTypeId: string | null; floor: number; status: string; displayTitleOverride: string | null; primaryTitleListingId?: string | null; passcode?: string | null };
export type TypeInput = { code: string; family: string; title: string; otaName: string | null; maxOccupancy: number; dynamicTitleFromOta: boolean };
type Tx = Prisma.TransactionClient;
export class InventoryError extends Error {
  constructor(public status: number, public code: string, public details?: unknown) { super(code); }
}
const roomSelect = { id: true, property_id: true, room_name: true, room_number: true, room_type_id: true, primary_title_listing_id: true, floor: true, status: true, display_title_override: true } as const;
const typeSelect = { id: true, code: true, family: true, title: true, ota_name: true, max_occupancy: true, dynamic_title_from_ota: true } as const;
type RoomRow = Prisma.roomsGetPayload<{ select: typeof roomSelect }>;
type TypeRow = Prisma.room_typesGetPayload<{ select: typeof typeSelect }>;
function roomDto(r: RoomRow) { return { id: r.id, propertyId: r.property_id, name: r.room_name, number: r.room_number, roomTypeId: r.room_type_id, floor: r.floor, status: r.status, displayTitleOverride: r.display_title_override, primaryTitleListingId: r.primary_title_listing_id }; }
function typeDto(t: TypeRow) { return { id: t.id, code: t.code, family: t.family, title: t.title, otaName: t.ota_name, maxOccupancy: t.max_occupancy, dynamicTitleFromOta: t.dynamic_title_from_ota }; }
function typeData(t: TypeInput) { return { code: t.code, family: t.family, title: t.title, ota_name: t.otaName, max_occupancy: t.maxOccupancy, dynamic_title_from_ota: t.dynamicTitleFromOta }; }
async function lockRoom(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM rooms WHERE id = ${id}::uuid FOR UPDATE`;
  const room = await tx.rooms.findUnique({ where: { id } });
  if (!room || !room.is_active) throw new InventoryError(404, "ROOM_NOT_FOUND");
  return room;
}
async function lockType(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM room_types WHERE id = ${id}::uuid FOR UPDATE`;
  const type = await tx.room_types.findUnique({ where: { id } });
  if (!type || !type.is_active) throw new InventoryError(404, "ROOM_TYPE_NOT_FOUND");
  return type;
}
async function dependencies(tx: Tx, id: string) {
  const [listingRoomMappings, reservationRoomAllocations, primaryReservations, maintenanceIssues, guestRequests, guests, stayRegistrations] = await Promise.all([
    tx.listing_room_mappings.count({ where: { room_id: id } }),
    tx.reservation_room_allocations.count({ where: { room_id: id } }),
    tx.reservations.count({ where: { primary_room_id: id } }),
    tx.maintenance_issues.count({ where: { room_id: id } }),
    tx.guest_requests.count({ where: { room_id: id } }),
    tx.guests.count({ where: { room_id: id } }),
    tx.stay_registrations.count({ where: { room_id: id } }),
  ]);
  const counts = { listingRoomMappings, reservationRoomAllocations, primaryReservations, maintenanceIssues, guestRequests, guests, stayRegistrations };
  return { ...counts, removal: Object.values(counts).some(Boolean) ? "archive" as const : "delete" as const };
}
async function validatePrimaryTitle(tx: Tx, roomId: string, listingId: string | null | undefined) {
  if (!listingId) return;
  const mappings = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: listingId, status: "active", archived_at: null }, select: { room_id: true, mapping_role: true, channel_listing: { select: { title: true } } } });
  if (mappings.length !== 1 || mappings[0].room_id.toLowerCase() !== roomId.toLowerCase() || mappings[0].mapping_role !== "full_occupancy" || !mappings[0].channel_listing.title.trim()) throw new InventoryError(409, "PRIMARY_TITLE_LISTING_INELIGIBLE");
}
export function createInventoryService(db: PrismaClient) {
  // The global advisory lock may wait; READ COMMITTED ensures later reads see
  // the preceding holder's committed changes rather than a pre-wait snapshot.
  const transaction = <T>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  return {
    async listRooms() { return (await db.rooms.findMany({ where: { is_active: true }, select: roomSelect, orderBy: [{ property_id: "asc" }, { room_number: "asc" }, { id: "asc" }] })).map(roomDto); },
    async listTypes() { return (await db.room_types.findMany({ where: { is_active: true }, select: typeSelect, orderBy: { code: "asc" } })).map(typeDto); },
    async createType(input: TypeInput) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      return typeDto(await tx.room_types.create({ data: typeData(input), select: typeSelect }));
    }); },
    async updateType(id: string, input: TypeInput) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      const rooms = await tx.rooms.findMany({ where: { room_type_id: id, is_active: true }, select: { id: true } });
      const ids = rooms.map(room => room.id);
      await lockDynamicTitleRooms(tx, ids);
      await lockType(tx, id);
      const type = await tx.room_types.update({ where: { id }, data: typeData(input), select: typeSelect });
      await syncDynamicTitlesForRooms(tx, ids);
      return typeDto(type);
    }); },
    async archiveType(id: string) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      await lockType(tx, id);
      const count = await tx.rooms.count({ where: { room_type_id: id, is_active: true } });
      if (count) throw new InventoryError(409, "ROOM_TYPE_IN_USE", { activeRooms: count });
      await tx.room_types.update({ where: { id }, data: { is_active: false, archived_at: new Date() } });
    }); },
    async reassignType(id: string, targetId: string) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      if (id === targetId) throw new InventoryError(400, "INVALID_TARGET_TYPE");
      const rooms = await tx.rooms.findMany({ where: { room_type_id: id, is_active: true }, select: { id: true } });
      const roomIds = rooms.map(room => room.id);
      await lockDynamicTitleRooms(tx, roomIds);
      const ids = [id, targetId].sort();
      for (const key of ids) await lockType(tx, key);
      const target = await tx.room_types.findUniqueOrThrow({ where: { id: targetId } });
      const result = await tx.rooms.updateMany({ where: { room_type_id: id, is_active: true }, data: { room_type_id: targetId, room_type: target.title } });
      await syncDynamicTitlesForRooms(tx, roomIds);
      return { reassigned: result.count };
    }); },
    async createRoom(input: RoomInput) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      if (!input.roomTypeId && input.displayTitleOverride) throw new InventoryError(400, "UNTYPED_ROOM_OVERRIDE");
      if (!await tx.properties.findUnique({ where: { id: input.propertyId }, select: { id: true } })) throw new InventoryError(404, "PROPERTY_NOT_FOUND");
      const id = randomUUID();
      await lockDynamicTitleRooms(tx, [id]);
      await validatePrimaryTitle(tx, id, input.primaryTitleListingId);
      const type = input.roomTypeId ? await lockType(tx, input.roomTypeId) : null;
      const room = await tx.rooms.create({ data: { id, property_id: input.propertyId, room_name: input.name, room_number: input.number, room_type_id: input.roomTypeId, room_type: type?.title ?? "Standard", primary_title_listing_id: input.primaryTitleListingId ?? null, floor: input.floor, status: input.status, display_title_override: input.displayTitleOverride, passcode: input.passcode ?? "" }, select: roomSelect });
      await syncDynamicTitlesForRooms(tx, [id]);
      return roomDto(room);
    }); },
    async updateRoom(id: string, input: RoomInput) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      if (!input.roomTypeId && input.displayTitleOverride) throw new InventoryError(400, "UNTYPED_ROOM_OVERRIDE");
      await lockDynamicTitleRooms(tx, [id]);
      const type = input.roomTypeId ? await lockType(tx, input.roomTypeId) : null;
      const room = await lockRoom(tx, id);
      if (!input.roomTypeId && room.display_title_override && !room.room_type_id) throw new InventoryError(409, "UNTYPED_OVERRIDE_NEEDS_TYPE");
      await validatePrimaryTitle(tx, id, input.primaryTitleListingId);
      if (!await tx.properties.findUnique({ where: { id: input.propertyId }, select: { id: true } })) throw new InventoryError(404, "PROPERTY_NOT_FOUND");
      if (room.property_id.toLowerCase() !== input.propertyId.toLowerCase() && (await dependencies(tx, id)).removal === "archive") throw new InventoryError(409, "ROOM_PROPERTY_IN_USE");
      const previousType = !type && room.room_type_id ? await tx.room_types.findUniqueOrThrow({ where: { id: room.room_type_id }, select: { title: true } }) : null;
      const updated = await tx.rooms.update({ where: { id }, data: { property_id: input.propertyId, room_name: input.name, room_number: input.number, room_type_id: input.roomTypeId, room_type: type?.title ?? previousType?.title ?? room.room_type, ...(input.primaryTitleListingId !== undefined ? { primary_title_listing_id: input.primaryTitleListingId } : {}), floor: input.floor, status: input.status, display_title_override: input.displayTitleOverride, ...(input.passcode !== undefined ? { passcode: input.passcode ?? "" } : {}) }, select: roomSelect });
      await syncDynamicTitlesForRooms(tx, [id]);
      return roomDto(updated);
    }); },
    async preflightRoom(id: string) { return transaction(async tx => { await lockRoom(tx, id); return dependencies(tx, id); }); },
    async setPrimaryTitleListing(id: string, listingId: string | null) { return transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      await lockDynamicTitleRooms(tx, [id]);
      await lockRoom(tx, id);
      await validatePrimaryTitle(tx, id, listingId);
      await tx.rooms.update({ where: { id }, data: { primary_title_listing_id: listingId } });
      await syncDynamicTitlesForRooms(tx, [id]);
      return roomDto(await tx.rooms.findUniqueOrThrow({ where: { id }, select: roomSelect }));
    }); },
    async removeRoom(id: string) { return db.$transaction(async tx => {
      await lockDynamicTitleMutation(tx);
      // Take table locks before any snapshot-bearing reads. READ COMMITTED gives
      // each subsequent check a fresh snapshot after conflicting writes finish.
      await tx.$executeRaw`LOCK TABLE listing_room_mappings, guest_requests, stay_registrations IN SHARE ROW EXCLUSIVE MODE`;
      const mappings = await tx.listing_room_mappings.findMany({ where: { room_id: id, status: "active", archived_at: null }, select: { channel_listing_id: true } });
      const listings = [...new Set(mappings.map(mapping => mapping.channel_listing_id))].sort();
      const affected = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: { in: listings }, status: "active", archived_at: null }, select: { room_id: true } });
      const affectedIds = [id, ...affected.map(mapping => mapping.room_id)];
      await lockDynamicTitleRooms(tx, affectedIds);
      await lockRoom(tx, id);
      const result = await dependencies(tx, id);
      if (result.removal === "delete") await tx.rooms.delete({ where: { id } });
      else {
        await tx.listing_room_mappings.updateMany({ where: { room_id: id, status: "active", archived_at: null }, data: { status: "archived", archived_at: new Date() } });
        await tx.rooms.update({ where: { id }, data: { is_active: false, archived_at: new Date() } });
        await syncDynamicTitlesForRooms(tx, affectedIds);
      }
      return { removal: result.removal };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }); },
  };
}
