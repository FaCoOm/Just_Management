import type { Prisma } from "@prisma/client";

// Hold the same row lock as inventory removal until the assignment commits.
export async function lockActiveReservationRoom(tx: Prisma.TransactionClient, roomId: string, propertyId: string): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM rooms WHERE id = ${roomId}::uuid FOR UPDATE`;
  return Boolean(await tx.rooms.findFirst({
    where: { id: roomId, property_id: propertyId, is_active: true },
    select: { id: true },
  }));
}
