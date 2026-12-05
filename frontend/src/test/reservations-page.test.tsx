import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ReservationsPage } from "@/components/reservations/reservations-page";
import { getVietnamToday } from "@/lib/vietnam-time";
import type { Property, Reservation, Room } from "@/types/database";

if (!globalThis.matchMedia) {
  globalThis.matchMedia = function () {
    return {
      matches: false,
      media: "",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    };
  };
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = function () {};
}

if (!HTMLElement.prototype.hasPointerCapture) {
  HTMLElement.prototype.hasPointerCapture = function () {
    return false;
  };
}

function renderWithProviders(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SidebarProvider>{ui}</SidebarProvider>
    </QueryClientProvider>,
  );
}

const properties: Property[] = [
  {
    id: "prop-1",
    name: "Mujo Saigon",
    slug: "mujo-saigon",
    total_rooms: 2,
    location: "Ho Chi Minh City",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "prop-2",
    name: "Mujo Ruby",
    slug: "mujo-ruby",
    total_rooms: 1,
    location: "Ho Chi Minh City",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
  },
];

const rooms: Room[] = [
  {
    id: "room-101",
    property_id: "prop-1",
    room_number: "101",
    room_name: "Room 101",
    room_type: "Studio",
    status: "Vacant",
    floor: 1,
    created_at: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "room-201",
    property_id: "prop-2",
    room_number: "201",
    room_name: "Room 201",
    room_type: "Suite",
    status: "Vacant",
    floor: 2,
    created_at: "2026-01-01T00:00:00.000Z",
  },
];

const today = getVietnamToday();

function makeReservations(): Reservation[] {
  return [
    {
      id: "res-ota-1",
      property_id: "prop-1",
      primary_room_id: "room-101",
      status: "check_in_pending",
      check_in_date: today,
      check_out_date: "2099-01-05",
      guest_name: "Minh Tran",
      guest_phone: "+84901112222",
      guest_email: "minh@example.com",
      adult_count: 2,
      child_count: 0,
      infant_count: 0,
      guest_count: 2,
      operational_notes: "",
      guest_notes: "Early arrival",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
      booking_code: "HMABC12345",
      booking_source: "Airbnb",
      booking_channel: "airbnb",
      source_type: "ota",
      is_vip: false,
    },
    {
      id: "res-dir-1",
      property_id: "prop-2",
      primary_room_id: "room-201",
      status: "cancelled",
      check_in_date: "2026-12-10",
      check_out_date: "2026-12-12",
      guest_name: "Linh Le",
      guest_phone: null,
      guest_email: null,
      adult_count: 1,
      child_count: 0,
      infant_count: 0,
      guest_count: 1,
      operational_notes: "booking_source=Walk-in; is_vip=true; Call before arrival",
      guest_notes: "",
      created_at: "2026-12-02T00:00:00.000Z",
      updated_at: "2026-12-02T00:00:00.000Z",
      booking_code: "DIR-261202-9K4P",
      booking_source: "Walk-in",
      booking_channel: "walk_in",
      source_type: "direct",
      is_vip: true,
    },
  ];
}

describe("ReservationsPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("displays OTA & Direct booking codes, preserves Cancelled status, and filters by booking code", async () => {
    const data = makeReservations();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/properties")) {
          return new Response(JSON.stringify(properties), { status: 200 });
        }
        if (url.includes("/api/rooms")) {
          return new Response(JSON.stringify(rooms), { status: 200 });
        }
        if (url.includes("/api/reservations")) {
          return new Response(JSON.stringify(data), { status: 200 });
        }
        throw new Error(`Unhandled URL: ${url}`);
      }),
    );

    renderWithProviders(<ReservationsPage />);

    expect(await screen.findByText("HMABC12345")).toBeInTheDocument();
    expect(screen.getByText("DIR-261202-9K4P")).toBeInTheDocument();
    expect(screen.getByText("Airbnb")).toBeInTheDocument();
    expect(screen.getByText("Walk-in")).toBeInTheDocument();
    expect(screen.getByTestId("kpi-total")).toHaveTextContent("2");
    expect(screen.getByTestId("kpi-arriving-today")).toHaveTextContent("1");

    const searchInput = screen.getByPlaceholderText("Search ID, guest, room, phone...");
    fireEvent.change(searchInput, { target: { value: "DIR-261202" } });

    await waitFor(() => {
      expect(screen.queryByText("Minh Tran")).not.toBeInTheDocument();
      expect(screen.getByText("Linh Le")).toBeInTheDocument();
    });
  }, 15_000);

  it("opens the Unified Editor Sheet on row click and sends PATCH /api/reservations/:id", async () => {
    const rows = makeReservations();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/properties")) {
        return new Response(JSON.stringify(properties), { status: 200 });
      }
      if (url.includes("/api/rooms")) {
        return new Response(JSON.stringify(rooms), { status: 200 });
      }
      if (url.includes("/api/reservations/res-dir-1") && method === "PATCH") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const updated = {
          ...rows[1],
          guest_name: String(payload.guest_name ?? rows[1].guest_name),
          guest_phone: (payload.guest_phone as string | null) ?? rows[1].guest_phone,
        };
        rows[1] = updated;
        return new Response(JSON.stringify(updated), { status: 200 });
      }
      if (url.includes("/api/reservations")) {
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      throw new Error(`Unhandled URL: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<ReservationsPage />);

    const guestCell = await screen.findByText("Linh Le");
    fireEvent.click(guestCell);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByDisplayValue("Call before arrival")).toBeInTheDocument();

    const nameInput = within(dialog).getByLabelText("Guest Name");
    fireEvent.change(nameInput, { target: { value: "Linh Le Updated" } });

    const saveBtn = within(dialog).getByRole("button", { name: /save changes/i });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes("/api/reservations/res-dir-1") &&
          init?.method === "PATCH",
      );
      expect(patchCall).toBeDefined();
      const body = JSON.parse(String(patchCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
      expect(body.guest_name).toBe("Linh Le Updated");
      expect(body.booking_channel).toBe("walk_in");
    });
  }, 15_000);

  it("resets room selection on property change and sends booking_channel on manual create", async () => {
    const rows = makeReservations();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/properties")) {
        return new Response(JSON.stringify(properties), { status: 200 });
      }
      if (url.includes("/api/rooms")) {
        return new Response(JSON.stringify(rooms), { status: 200 });
      }
      if (url.endsWith("/api/reservations") && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const created: Reservation = {
          id: "res-new",
          property_id: String(payload.property_id),
          primary_room_id: (payload.primary_room_id as string | null) ?? null,
          status: (payload.status as Reservation["status"]) ?? "pending",
          check_in_date: String(payload.check_in_date),
          check_out_date: String(payload.check_out_date),
          guest_name: String(payload.guest_name),
          guest_phone: null,
          guest_email: null,
          adult_count: 1,
          child_count: 0,
          infant_count: 0,
          guest_count: 1,
          operational_notes: "booking_source=Zalo / WhatsApp",
          guest_notes: "",
          created_at: "2026-12-05T00:00:00.000Z",
          updated_at: "2026-12-05T00:00:00.000Z",
          booking_code: "DIR-261205-Z1A2",
          booking_source: "Zalo / WhatsApp",
          booking_channel: "zalo",
          source_type: "direct",
          is_vip: false,
        };
        rows.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (url.includes("/api/reservations")) {
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      throw new Error(`Unhandled URL: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<ReservationsPage />);

    const newButton = await screen.findByRole("button", { name: /new reservation/i });
    fireEvent.click(newButton);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Guest Name"), {
      target: { value: "Zalo Guest" },
    });
    fireEvent.change(within(dialog).getByLabelText("Sales Channel"), {
      target: { value: "zalo" },
    });

    const propertySelect = within(dialog).getByLabelText("Property");
    const roomSelect = within(dialog).getByLabelText("Room") as HTMLSelectElement;

    fireEvent.change(propertySelect, { target: { value: "prop-1" } });
    fireEvent.change(roomSelect, { target: { value: "room-101" } });
    expect(roomSelect.value).toBe("room-101");

    // Switching property should clear room selection
    fireEvent.change(propertySelect, { target: { value: "prop-2" } });
    expect(roomSelect.value).toBe("");
    fireEvent.change(roomSelect, { target: { value: "room-201" } });

    fireEvent.change(within(dialog).getByLabelText("Check In"), {
      target: { value: "2026-12-20" },
    });
    fireEvent.change(within(dialog).getByLabelText("Check Out"), {
      target: { value: "2026-12-22" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /create reservation/i }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith("/api/reservations") && init?.method === "POST",
      );
      expect(postCall).toBeDefined();
      const body = JSON.parse(String(postCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
      expect(body.booking_channel).toBe("zalo");
      expect(body.primary_room_id).toBe("room-201");
    });
  }, 15_000);
});
