import { describe, expect, it } from "vitest";
import { buildOccupancySeries } from "./occupancy-series";

describe("historical occupancy series", () => {
  it("uses each room's local creation and archival dates for capacity and stays", () => {
    const rooms = [
      { id: "archived", created_at: new Date("2026-01-01T00:00:00Z"), archived_at: new Date("2026-06-03T03:00:00Z") },
      { id: "replacement", created_at: new Date("2026-06-02T18:00:00Z"), archived_at: null },
    ];
    const reservations = [{ id: "stay", primary_room_id: "archived", check_in_date: "2026-06-01", check_out_date: "2026-06-05", reservation_room_allocations: [{ room_id: "archived" }] }];
    expect(buildOccupancySeries(["2026-06-02", "2026-06-03", "2026-06-04"], rooms, reservations)).toEqual([
      { date: "2026-06-02", totalRooms: 1, occupied: 1, available: 0 },
      { date: "2026-06-03", totalRooms: 1, occupied: 0, available: 1 },
      { date: "2026-06-04", totalRooms: 1, occupied: 0, available: 1 },
    ]);
  });

  it("counts unassigned reservations but not archived primary-room references", () => {
    const rooms = [{ id: "old", created_at: new Date("2026-01-01T00:00:00Z"), archived_at: new Date("2026-05-01T00:00:00Z") }];
    const reservations = [
      { id: "old", primary_room_id: "old", check_in_date: "2026-06-01", check_out_date: "2026-06-03", reservation_room_allocations: [] },
      { id: "unassigned", primary_room_id: null, check_in_date: "2026-06-01", check_out_date: "2026-06-03", reservation_room_allocations: [] },
    ];
    expect(buildOccupancySeries(["2026-06-02"], rooms, reservations)).toEqual([{ date: "2026-06-02", totalRooms: 0, occupied: 1, available: 0 }]);
  });
});
