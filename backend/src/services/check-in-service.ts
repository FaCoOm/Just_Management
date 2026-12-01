import type { Prisma, PrismaClient } from "@prisma/client";

type CheckInDb = PrismaClient | Prisma.TransactionClient;
type CheckInResult = { status: 200; body: unknown } | { status: 404 | 409; body: { error: string } };

const CHECK_IN_ALLOWED_STATUSES = ["pending", "check_in_pending", "checked_in"] as const;
const CHECK_IN_STATUSES = new Set<string>(CHECK_IN_ALLOWED_STATUSES);

function isRecordNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2025"
  );
}

async function findReservation(prisma: CheckInDb, reservationId: string) {
  return prisma.reservations.findUnique({
    where: { id: reservationId },
    include: { folio: true },
  });
}

export async function checkIn(prisma: PrismaClient, reservationId: string): Promise<CheckInResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await findReservation(tx, reservationId);
      if (!existing) return { status: 404 as const, body: { error: "Reservation not found" } };
      if (!CHECK_IN_STATUSES.has(existing.status)) {
        return { status: 409 as const, body: { error: "Reservation cannot be checked in" } };
      }

      const reservation = await tx.reservations.update({
        where: { id: reservationId, status: { in: [...CHECK_IN_ALLOWED_STATUSES] } },
        data: { status: "checked_in" },
      });
      // Re-read folios after acquiring the reservation row lock so concurrent first check-ins observe the committed folio.
      const folio =
        existing.folio ??
        (tx.folios.findUnique
          ? await tx.folios.findUnique({
              where: { reservation_id: existing.id },
              include: { line_items: true, payments: true },
            })
          : null) ??
        await tx.folios.create({
          data: { reservation_id: existing.id, property_id: existing.property_id },
          include: { line_items: true, payments: true },
        });
      return { status: 200 as const, body: { reservation, folio } };
    });
  } catch (error) {
    if (isRecordNotFoundError(error)) {
      const current = await prisma.reservations.findUnique({
        where: { id: reservationId },
        select: { id: true },
      });
      if (!current) return { status: 404, body: { error: "Reservation not found" } };
      return { status: 409, body: { error: "Reservation cannot be checked in" } };
    }
    throw error;
  }
}
