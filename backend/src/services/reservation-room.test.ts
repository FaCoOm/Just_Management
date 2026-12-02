import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { lockActiveReservationRoom } from "./reservation-room";

describe("reservation room validation", () => {
  it("locks the room before validating its current active property", async () => {
    const query = vi.fn().mockResolvedValue([]);
    const findFirst = vi.fn().mockResolvedValue({ id: "room" });
    const tx = { $queryRaw: query, rooms: { findFirst } } as unknown as Prisma.TransactionClient;

    expect(await lockActiveReservationRoom(tx, "room", "property")).toBe(true);
    expect(query.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[0]);
    expect(findFirst).toHaveBeenCalledWith({ where: { id: "room", property_id: "property", is_active: true }, select: { id: true } });
  });

  it("rejects a missing, inactive, or mismatched room", async () => {
    const tx = { $queryRaw: vi.fn().mockResolvedValue([]), rooms: { findFirst: vi.fn().mockResolvedValue(null) } } as unknown as Prisma.TransactionClient;
    expect(await lockActiveReservationRoom(tx, "room", "property")).toBe(false);
  });
});
