type InventoryRoom = { id: string; created_at: Date; archived_at: Date | null };
type Reservation = {
  id: string;
  primary_room_id: string | null;
  check_in_date: Date | string;
  check_out_date: Date | string;
  reservation_room_allocations: Array<{ room_id: string }>;
};

const vietnamDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
});

function dateKey(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

// Inventory changes apply to the local calendar day of the change. The schema
// does not retain earlier activation periods, property moves, or deleted rooms.
export function buildOccupancySeries(dates: string[], rooms: InventoryRoom[], reservations: Reservation[]) {
  return dates.map((date) => {
    const roomIds = new Set(rooms.filter((room) =>
      vietnamDate.format(room.created_at) <= date &&
      (!room.archived_at || vietnamDate.format(room.archived_at) > date)
    ).map((room) => room.id));
    const occupied = new Set<string>();
    for (const reservation of reservations) {
      if (!(dateKey(reservation.check_in_date) <= date && date < dateKey(reservation.check_out_date))) continue;
      if (reservation.reservation_room_allocations.length) {
        for (const allocation of reservation.reservation_room_allocations) {
          if (roomIds.has(allocation.room_id)) occupied.add(allocation.room_id);
        }
      } else if (reservation.primary_room_id) {
        if (roomIds.has(reservation.primary_room_id)) occupied.add(reservation.primary_room_id);
      } else {
        occupied.add(`reservation:${reservation.id}`);
      }
    }
    return { date, occupied: occupied.size, available: Math.max(roomIds.size - occupied.size, 0), totalRooms: roomIds.size };
  });
}
