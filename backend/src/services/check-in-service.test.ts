import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { checkIn } from "./check-in-service.js";

function createCheckInPrismaMock(overrides?: {
  findUnique?: ReturnType<typeof vi.fn>;
  txFindUnique?: ReturnType<typeof vi.fn>;
  txUpdate?: ReturnType<typeof vi.fn>;
  txFolioFindUnique?: ReturnType<typeof vi.fn>;
  txFolioCreate?: ReturnType<typeof vi.fn>;
}) {
  const tx = {
    reservations: {
      findUnique: overrides?.txFindUnique ?? vi.fn(),
      update: overrides?.txUpdate ?? vi.fn(),
    },
    folios: {
      findUnique: overrides?.txFolioFindUnique ?? vi.fn().mockResolvedValue(null),
      create:
        overrides?.txFolioCreate ??
        vi.fn(async ({ data }: { data: { reservation_id: string; property_id: string } }) => ({
          id: "folio-1",
          reservation_id: data.reservation_id,
          property_id: data.property_id,
          status: "open",
          line_items: [],
          payments: [],
        })),
    },
  };

  const prisma = {
    reservations: {
      findUnique: overrides?.findUnique ?? vi.fn(),
    },
    $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
  };

  return { tx, prisma: prisma as unknown as PrismaClient, rawPrisma: prisma };
}

describe("checkIn", () => {
  it("returns 404 without writes when the reservation does not exist", async () => {
    const { tx, prisma } = createCheckInPrismaMock({
      txFindUnique: vi.fn().mockResolvedValue(null),
    });

    const result = await checkIn(prisma, "missing-res");

    expect(result).toEqual({ status: 404, body: { error: "Reservation not found" } });
    expect(tx.reservations.update).not.toHaveBeenCalled();
    expect(tx.folios.create).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "no_show", "check_out_pending", "checked_out"] as const)(
    "returns 409 without writes when reservation status is %s",
    async (status) => {
      const { tx, prisma } = createCheckInPrismaMock({
        txFindUnique: vi.fn().mockResolvedValue({
          id: "res-1",
          property_id: "prop-1",
          status,
          folio: null,
        }),
      });

      const result = await checkIn(prisma, "res-1");

      expect(result).toEqual({ status: 409, body: { error: "Reservation cannot be checked in" } });
      expect(tx.reservations.update).not.toHaveBeenCalled();
      expect(tx.folios.create).not.toHaveBeenCalled();
    },
  );

  it.each(["pending", "check_in_pending", "checked_in"] as const)(
    "updates status atomically with status guard and creates folio when status is %s",
    async (status) => {
      const { tx, prisma, rawPrisma } = createCheckInPrismaMock({
        txFindUnique: vi.fn().mockResolvedValue({
          id: "res-1",
          property_id: "prop-1",
          status,
          folio: null,
        }),
        txUpdate: vi.fn().mockResolvedValue({
          id: "res-1",
          property_id: "prop-1",
          status: "checked_in",
        }),
      });

      const result = await checkIn(prisma, "res-1");

      expect(rawPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.reservations.update).toHaveBeenCalledWith({
        where: { id: "res-1", status: { in: ["pending", "check_in_pending", "checked_in"] } },
        data: { status: "checked_in" },
      });
      expect(tx.folios.create).toHaveBeenCalledWith({
        data: { reservation_id: "res-1", property_id: "prop-1" },
        include: { line_items: true, payments: true },
      });
      expect(result.status).toBe(200);
    },
  );

  it("returns 409 and skips folio creation when a concurrent cancellation wins the race (P2025)", async () => {
    const p2025 = Object.assign(new Error("Record to update not found"), { code: "P2025" });
    const { tx, prisma, rawPrisma } = createCheckInPrismaMock({
      txFindUnique: vi.fn().mockResolvedValue({
        id: "res-1",
        property_id: "prop-1",
        status: "pending",
        folio: null,
      }),
      txUpdate: vi.fn().mockRejectedValue(p2025),
      findUnique: vi.fn().mockResolvedValue({ id: "res-1" }),
    });

    const result = await checkIn(prisma, "res-1");

    expect(result).toEqual({ status: 409, body: { error: "Reservation cannot be checked in" } });
    expect(tx.folios.create).not.toHaveBeenCalled();
    expect(rawPrisma.reservations.findUnique).toHaveBeenCalledWith({
      where: { id: "res-1" },
      select: { id: true },
    });
  });

  it("returns 404 when the reservation is deleted concurrently before update (P2025)", async () => {
    const p2025 = Object.assign(new Error("Record to update not found"), { code: "P2025" });
    const { tx, prisma } = createCheckInPrismaMock({
      txFindUnique: vi.fn().mockResolvedValue({
        id: "res-1",
        property_id: "prop-1",
        status: "pending",
        folio: null,
      }),
      txUpdate: vi.fn().mockRejectedValue(p2025),
      findUnique: vi.fn().mockResolvedValue(null),
    });

    const result = await checkIn(prisma, "res-1");

    expect(result).toEqual({ status: 404, body: { error: "Reservation not found" } });
    expect(tx.folios.create).not.toHaveBeenCalled();
  });

  it("returns 200 with existing folio without duplicate insert when a concurrent check-in created the folio first", async () => {
    const winningFolio = {
      id: "folio-existing",
      reservation_id: "res-1",
      property_id: "prop-1",
      status: "open",
      line_items: [],
      payments: [],
    };
    const { tx, prisma } = createCheckInPrismaMock({
      txFindUnique: vi.fn().mockResolvedValue({
        id: "res-1",
        property_id: "prop-1",
        status: "pending",
        folio: null,
      }),
      txUpdate: vi.fn().mockResolvedValue({
        id: "res-1",
        property_id: "prop-1",
        status: "checked_in",
      }),
      txFolioFindUnique: vi.fn().mockResolvedValue(winningFolio),
    });

    const result = await checkIn(prisma, "res-1");

    expect(result).toEqual({
      status: 200,
      body: {
        reservation: { id: "res-1", property_id: "prop-1", status: "checked_in" },
        folio: winningFolio,
      },
    });
    expect(tx.folios.create).not.toHaveBeenCalled();
  });
});
