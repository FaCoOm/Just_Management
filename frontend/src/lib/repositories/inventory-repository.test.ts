import { afterEach, describe, expect, it, vi } from "vitest";
import { inventoryRepository } from "./rest-repositories";

const room = { id: "room", propertyId: "property", name: "Mocha", number: "1", roomTypeId: "type", floor: 1, status: "Vacant", displayTitleOverride: null };
const type = { id: "type", code: "9", family: "Mocha", title: "Mocha", otaName: null, maxOccupancy: 2, dynamicTitleFromOta: false };
const preflight = { listingRoomMappings: 1, reservationRoomAllocations: 0, primaryReservations: 0, maintenanceIssues: 0, guestRequests: 0, guests: 0, stayRegistrations: 2, removal: "archive" };

afterEach(() => vi.unstubAllGlobals());

describe("inventory REST adapter", () => {
  it("unwraps inventory responses and sends guarded requests with the expected methods", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ rooms: [room] }))
      .mockResolvedValueOnce(Response.json({ roomTypes: [type] }))
      .mockResolvedValueOnce(Response.json({ room }))
      .mockResolvedValueOnce(Response.json({ room }))
      .mockResolvedValueOnce(Response.json(preflight))
      .mockResolvedValueOnce(Response.json({ removal: "archive" }))
      .mockResolvedValueOnce(Response.json({ roomType: type }))
      .mockResolvedValueOnce(Response.json({ roomType: type }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ reassigned: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await inventoryRepository.listRooms()).toEqual([room]);
    expect(await inventoryRepository.listRoomTypes()).toEqual([type]);
    expect(await inventoryRepository.createRoom(room)).toEqual(room);
    expect(await inventoryRepository.updateRoom("room/id", room)).toEqual(room);
    expect(await inventoryRepository.preflightRoomRemoval("room/id")).toEqual(preflight);
    expect(await inventoryRepository.removeRoom("room/id")).toEqual({ removal: "archive" });
    expect(await inventoryRepository.createRoomType(type)).toEqual(type);
    expect(await inventoryRepository.updateRoomType("type/id", type)).toEqual(type);
    await expect(inventoryRepository.archiveRoomType("type/id")).resolves.toBeUndefined();
    await expect(inventoryRepository.reassignRoomType("type/id", "target")).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options.method, options.credentials])).toEqual([
      ["/api/inventory/rooms", "GET", "include"], ["/api/inventory/room-types", "GET", "include"],
      ["/api/inventory/rooms", "POST", "include"], ["/api/inventory/rooms/room%2Fid", "PATCH", "include"],
      ["/api/inventory/rooms/room%2Fid/removal-preflight", "GET", "include"], ["/api/inventory/rooms/room%2Fid", "DELETE", "include"],
      ["/api/inventory/room-types", "POST", "include"], ["/api/inventory/room-types/type%2Fid", "PATCH", "include"],
      ["/api/inventory/room-types/type%2Fid", "DELETE", "include"], ["/api/inventory/room-types/type%2Fid/reassign", "POST", "include"],
    ]);
    expect(JSON.parse(fetchMock.mock.calls[9][1].body)).toEqual({ targetTypeId: "target" });
  });

  it("exposes backend errors without treating them as success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "ROOM_TYPE_IN_USE" }, { status: 409 })));
    await expect(inventoryRepository.archiveRoomType("type")).rejects.toThrow("409): ROOM_TYPE_IN_USE");
  });

  it("sends the explicit primary title listing selection", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ room: { ...room, primaryTitleListingId: "listing" } }));
    vi.stubGlobal("fetch", fetchMock);
    await inventoryRepository.setPrimaryTitleListing("room", "listing");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/inventory/rooms/room/primary-title-listing");
    expect(fetchMock.mock.calls[0][1].method).toBe("PATCH");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ primaryTitleListingId: "listing" });
    expect(fetchMock.mock.calls[0][1].credentials).toBe("include");
    await inventoryRepository.setPrimaryTitleListing("room", null);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ primaryTitleListingId: null });
  });
});
