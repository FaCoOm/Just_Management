import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InventoryManagement } from "./inventory-management";
import type { InventoryAdapter } from "./inventory-adapter";

function adapter(): InventoryAdapter {
  return {
    bulkUpdateStatus: vi.fn(),
    listRooms: vi.fn().mockResolvedValue([{ id: "r1", propertyId: "p1", name: "Mocha", number: "1", roomTypeId: "t1", floor: 1, status: "Vacant", displayTitleOverride: null }]),
    listRoomTypes: vi.fn().mockResolvedValue([{ id: "t1", code: "9", family: "Mocha", title: "Mocha", otaName: "Airbnb", maxOccupancy: 2, dynamicTitleFromOta: false }, { id: "t2", code: "2", family: "Milk", title: "Milk", otaName: null, maxOccupancy: 2, dynamicTitleFromOta: false }]),
    setPrimaryTitleListing: vi.fn(),
    createRoom: vi.fn(), updateRoom: vi.fn(),
    preflightRoomRemoval: vi.fn().mockResolvedValue({ listingRoomMappings: 1, reservationRoomAllocations: 0, primaryReservations: 0, maintenanceIssues: 0, guestRequests: 0, guests: 0, stayRegistrations: 2, removal: "archive" }),
    removeRoom: vi.fn().mockResolvedValue({ removal: "archive" }),
    createRoomType: vi.fn(), updateRoomType: vi.fn(), archiveRoomType: vi.fn().mockResolvedValue(undefined), reassignRoomType: vi.fn().mockResolvedValue(undefined),
  };
}
const properties = [{ id: "p1", name: "Lounge" }];

describe("inventory management", () => {
  it("loads guarded inventory through the default repository", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/rooms")) return Response.json({ rooms: [{ id: "r1", propertyId: "p1", name: "Mocha", number: "1", roomTypeId: "t1", floor: 1, status: "Vacant", displayTitleOverride: null }] });
      return Response.json({ roomTypes: [{ id: "t1", code: "9", family: "Mocha", title: "Mocha", otaName: null, maxOccupancy: 2, dynamicTitleFromOta: false }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<InventoryManagement mode="rooms" properties={properties} />);
      expect(await screen.findByText("Mocha · 1")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith("/api/inventory/rooms", expect.objectContaining({ credentials: "include" }));
    } finally { vi.unstubAllGlobals(); }
  });

  it("creates a room using the selected property and type", async () => {
    const api = adapter(); vi.mocked(api.createRoom).mockResolvedValue({ id: "r2", propertyId: "p1", name: "Coffee", number: "2", roomTypeId: "t2", floor: 1, status: "Vacant", displayTitleOverride: null });
    render(<InventoryManagement mode="rooms" adapter={api} properties={properties} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add room" }));
    fireEvent.change(screen.getByLabelText("Property"), { target: { value: "p1" } });
    fireEvent.change(screen.getByLabelText("Room type"), { target: { value: "t2" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Coffee" } });
    fireEvent.change(screen.getByLabelText("Room number"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Floor"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save room" }));
    await waitFor(() => expect(api.createRoom).toHaveBeenCalledWith(expect.objectContaining({ propertyId: "p1", roomTypeId: "t2", name: "Coffee", number: "2", floor: 1 })));
  });

  it("preflights all dependencies before removing a room", async () => {
    const api = adapter(); render(<InventoryManagement mode="rooms" adapter={api} properties={properties} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const check = await screen.findByRole("region", { name: "Removal dependency check" });
    expect(within(check).getByText(/stay Registrations: 2/)).toBeInTheDocument();
    expect(api.removeRoom).not.toHaveBeenCalled();
    fireEvent.click(within(check).getByRole("button", { name: "Confirm removal" }));
    await waitFor(() => expect(api.removeRoom).toHaveBeenCalledWith("r1"));
  });

  it("reassigns before a separate archive action", async () => {
    const api = adapter(); render(<InventoryManagement mode="types" adapter={api} properties={properties} />);
    const item = (await screen.findByText("Mocha · 9")).parentElement!.parentElement!;
    fireEvent.click(within(item).getByRole("button", { name: "Archive" }));
    const section = screen.getByRole("region", { name: "Archive room type" });
    fireEvent.change(within(section).getByLabelText("Reassign to"), { target: { value: "t2" } });
    fireEvent.click(within(section).getByRole("button", { name: "Reassign rooms" }));
    await waitFor(() => expect(api.reassignRoomType).toHaveBeenCalledWith("t1", "t2"));
    expect(api.archiveRoomType).not.toHaveBeenCalled();
    fireEvent.click(within(section).getByRole("button", { name: "Archive type" }));
    await waitFor(() => expect(api.archiveRoomType).toHaveBeenCalledWith("t1"));
  });

  it("shows repository errors without claiming success", async () => {
    const api = adapter(); vi.mocked(api.listRooms).mockRejectedValue(new Error("Access denied"));
    render(<InventoryManagement mode="rooms" adapter={api} properties={properties} />);
    expect(await screen.findByText("Access denied")).toHaveAttribute("role", "alert");
  });

  it("filters by actual OTA room mappings", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ listings: [{ mappings: [{ roomId: "r1" }] }] }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<InventoryManagement mode="rooms" adapter={adapter()} properties={properties} />);
      expect(await screen.findByText("Mocha · 1")).toBeInTheDocument();
      const filter = screen.getByLabelText("Filter by OTA mapping");
      await waitFor(() => expect(filter).toBeEnabled());
      fireEvent.change(filter, { target: { value: "unmapped" } });
      expect(screen.queryByText("Mocha · 1")).not.toBeInTheDocument();
      fireEvent.change(filter, { target: { value: "mapped" } });
      expect(screen.getByText("Mocha · 1")).toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });
});
