import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;
const active = { status: "active", archived_at: null } as const;

/** Acquire before listing, room, row, or table locks in every title mutation. */
export async function lockDynamicTitleMutation(tx: Tx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'dynamic-room-title-mutation'}, 0))`;
}

/** Serialize changes affecting a room's title across listing and inventory writes. */
export async function lockDynamicTitleRooms(tx: Tx, roomIds: string[]): Promise<void> {
  for (const id of [...new Set(roomIds.map(id => id.toLowerCase()))].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dynamic-room-title:${id}`}, 0))`;
  }
}

/**
 * Recompute compatibility strings without changing the operator's type, override,
 * mappings, or explicit selection. Composite listings are never primary titles.
 * Call in the mutation transaction after acquiring the same room locks before writes.
 */
export async function syncDynamicTitlesForRooms(tx: Tx, roomIds: string[]): Promise<void> {
  const ids = [...new Set(roomIds)].sort();
  if (!ids.length) return;
  await lockDynamicTitleRooms(tx, ids);
  const rooms = await tx.rooms.findMany({
    where: { id: { in: ids }, is_active: true },
    select: {
      id: true, room_type: true, display_title_override: true, primary_title_listing_id: true,
      type: { select: { title: true, dynamic_title_from_ota: true } },
      listing_room_mappings: { where: active, select: {
        mapping_role: true,
        channel_listing: { select: {
          id: true, title: true,
          listing_room_mappings: { where: active, select: { id: true } },
        } },
      } },
    },
  });
  for (const room of rooms) {
    const candidates = room.listing_room_mappings.filter(mapping =>
      mapping.mapping_role === "full_occupancy" &&
      mapping.channel_listing.listing_room_mappings.length === 1 &&
      mapping.channel_listing.title.trim().length > 0,
    ).map(mapping => mapping.channel_listing);
    const selected = room.primary_title_listing_id
      ? candidates.find(candidate => candidate.id === room.primary_title_listing_id)
      : candidates.length === 1 ? candidates[0] : undefined;
    const title = room.display_title_override?.trim() ||
      (room.type?.dynamic_title_from_ota ? selected?.title : undefined) ||
      room.type?.title || room.room_type;
    if (title !== room.room_type) {
      await tx.rooms.update({ where: { id: room.id }, data: { room_type: title } });
    }
  }
}

/** Invoke after listing facts and new mappings are saved, inside their transaction. */
export async function syncDynamicTitlesForListing(tx: Tx, listingId: string): Promise<void> {
  const mappings = await tx.listing_room_mappings.findMany({
    where: { channel_listing_id: listingId, ...active }, select: { room_id: true },
  });
  await syncDynamicTitlesForRooms(tx, mappings.map(mapping => mapping.room_id));
}
