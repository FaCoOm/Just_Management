import { describe, expect, it } from "vitest";
import { deriveOccupancyMetrics } from "./occupancy";

describe("operational occupancy", () => {
  it("excludes historical inactive room references while counting active rooms", () => {
    const metrics = deriveOccupancyMetrics({
      date: "2026-12-02",
      properties: [{ id: "property", total_rooms: 2 }],
      rooms: [{ id: "active", property_id: "property" }],
      reservations: [
        { id: "history", primary_room_id: "archived", check_in_date: "2026-12-01", check_out_date: "2026-12-03", reservation_room_allocations: [{ room_id: "archived" }] },
        { id: "current", primary_room_id: "active", check_in_date: "2026-12-01", check_out_date: "2026-12-03", reservation_room_allocations: [] },
      ],
    });
    expect(metrics.totalRooms).toBe(1);
    expect(metrics.totalOccupied).toBe(1);
    expect(metrics.occupancyRate).toBe(100);
    expect([...metrics.perProperty.get("property")!.occupiedRoomIds]).toEqual(["active"]);
  });

  it("does not resurrect a property's archived inventory when no active rooms remain", () => {
    const metrics = deriveOccupancyMetrics({ date: "2026-12-02", properties: [{ id: "property", total_rooms: 4 }], rooms: [], reservations: [] });
    expect(metrics.totalRooms).toBe(0);
    expect(metrics.occupancyRate).toBe(0);
  });
});
