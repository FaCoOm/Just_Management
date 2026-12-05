import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { operationsEvents } from "../src/events/operations-events.js";
import {
  createReservation,
  enrichReservationDto,
  updateReservation,
  type ReservationSelectedRow,
} from "../src/services/reservation-service.js";

function makeSelectedRow(overrides: Partial<ReservationSelectedRow> = {}): ReservationSelectedRow {
  return {
    id: "res-1",
    property_id: "prop-1",
    primary_room_id: "room-1",
    status: "pending",
    check_in_date: new Date("2026-12-05T00:00:00.000Z"),
    check_out_date: new Date("2026-12-07T00:00:00.000Z"),
    guest_name: "Alice Nguyen",
    guest_phone: "+84901234567",
    guest_email: "alice@example.com",
    adult_count: 2,
    child_count: 0,
    infant_count: 0,
    guest_count: 2,
    operational_notes: "booking_source=Direct",
    guest_notes: "Late check-in",
    created_at: new Date("2026-12-01T00:00:00.000Z"),
    updated_at: new Date("2026-12-01T00:00:00.000Z"),
    reservation_room_allocations: [
      {
        id: "alloc-1",
        reservation_id: "res-1",
        room_id: "room-1",
        allocation_role: "stay",
        sort_order: 1,
        notes: "",
        created_at: new Date("2026-12-01T00:00:00.000Z"),
        updated_at: new Date("2026-12-01T00:00:00.000Z"),
      },
    ],
    reservation_external_refs: [
      {
        id: "ref-1",
        confirmation_code: "DIR-261205-AB12",
        payload_metadata: { sales_channel: "direct" },
        channel: { slug: "direct", display_name: "Direct" },
      },
    ],
    ...overrides,
  };
}

function createMockPrisma(options?: {
  overlap?: { id: string; guest_name: string; check_in_date: Date; check_out_date: Date } | null;
  duplicateCode?: boolean;
  existingForUpdate?: Record<string, unknown> | null;
  updatedRow?: ReservationSelectedRow;
}) {
  const createdReservations: Array<Record<string, unknown>> = [];
  const updatedReservations: Array<Record<string, unknown>> = [];
  const createdExternalRefs: Array<Record<string, unknown>> = [];
  const updatedExternalRefs: Array<Record<string, unknown>> = [];
  const createdAllocations: Array<Record<string, unknown>> = [];
  const deletedAllocations: Array<Record<string, unknown>> = [];
  const createdFolios: Array<Record<string, unknown>> = [];
  const updatedFolios: Array<Record<string, unknown>> = [];

  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "room-1" }]),
    rooms: {
      findFirst: vi.fn(async () => ({ id: "room-1" })),
    },
    channels: {
      upsert: vi.fn(async () => ({ id: "chan-direct", slug: "direct", display_name: "Direct" })),
    },
    external_accounts: {
      upsert: vi.fn(async () => ({ id: "acct-direct", account_key: "direct-sales" })),
    },
    reservation_external_refs: {
      findFirst: vi.fn(async (args: { where?: Record<string, unknown> }) => {
        if (options?.duplicateCode && args?.where && "reservation_id" in args.where) {
          return { id: "ref-other" };
        }
        if (args?.where && "reservation_id" in args.where && "channel_id" in args.where) {
          const existing = options?.existingForUpdate as { reservation_external_refs?: Array<Record<string, unknown>> } | undefined;
          return existing?.reservation_external_refs?.[0] ?? null;
        }
        return null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdExternalRefs.push(data);
        return { id: "ref-new", ...data };
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        updatedExternalRefs.push(data);
        return { id: "ref-updated", ...data };
      }),
    },
    reservations: {
      findFirst: vi.fn(async () => options?.overlap ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdReservations.push(data);
        return { id: "res-created" };
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        updatedReservations.push(data);
        return { id: "res-1", ...data };
      }),
      findUniqueOrThrow: vi.fn(async () => {
        if (options?.updatedRow) return options.updatedRow;
        const lastCreated = createdReservations[0];
        const lastRef = createdExternalRefs[0];
        return makeSelectedRow({
          id: "res-created",
          status: (lastCreated?.status as string) ?? "pending",
          guest_name: (lastCreated?.guest_name as string) ?? "Alice Nguyen",
          operational_notes: (lastCreated?.operational_notes as string) ?? "booking_source=Direct",
          reservation_external_refs: [
            {
              id: "ref-new",
              confirmation_code: (lastRef?.confirmation_code as string) ?? "DIR-261205-TEST",
              payload_metadata: (lastRef?.payload_metadata as Record<string, unknown>) ?? { sales_channel: "direct" },
              channel: { slug: "direct", display_name: "Direct" },
            },
          ],
        });
      }),
    },
    reservation_room_allocations: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdAllocations.push(data);
        return data;
      }),
      deleteMany: vi.fn(async (args: Record<string, unknown>) => {
        deletedAllocations.push(args);
        return { count: 1 };
      }),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
        createdAllocations.push(create);
        return create;
      }),
    },
    folios: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdFolios.push(data);
        return { id: "folio-1", ...data };
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        updatedFolios.push(data);
        return { id: "folio-1", ...data };
      }),
    },
  };

  const prisma = {
    properties: {
      findUnique: vi.fn(async () => ({ id: "prop-1" })),
    },
    reservations: {
      findUnique: vi.fn(async () => options?.existingForUpdate ?? null),
    },
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;

  return {
    prisma,
    createdReservations,
    updatedReservations,
    createdExternalRefs,
    updatedExternalRefs,
    createdAllocations,
    deletedAllocations,
    createdFolios,
    updatedFolios,
  };
}

describe("reservation-service", () => {
  it("projects OTA confirmation code without leaking raw provider metadata", () => {
    const dto = enrichReservationDto(
      makeSelectedRow({
        operational_notes: "is_vip=true",
        reservation_external_refs: [
          {
            id: "ref-ota",
            confirmation_code: "HM9XYZ1234",
            payload_metadata: { sensitive: "raw-ota-payload" },
            channel: { slug: "airbnb", display_name: "Airbnb" },
          },
        ],
      }),
    );

    expect(dto.booking_code).toBe("HM9XYZ1234");
    expect(dto.booking_source).toBe("Airbnb");
    expect(dto.source_type).toBe("ota");
    expect(dto.is_vip).toBe(true);
    expect("reservation_external_refs" in dto).toBe(false);
  });

  it("creates direct booking with DIR-YYMMDD-XXXX code, allocation, and walk-in folio", async () => {
    const mock = createMockPrisma();
    const result = await createReservation(
      mock.prisma,
      {
        property_id: "prop-1",
        primary_room_id: "room-1",
        status: "checked_in",
        check_in_date: "2026-12-05",
        check_out_date: "2026-12-08",
        guest_name: "Walk In Guest",
        booking_channel: "walk_in",
        is_vip: true,
        adult_count: 2,
        child_count: 0,
        infant_count: 0,
        guest_count: 2,
      },
      "2026-12-05",
    );

    expect(result.status).toBe(201);
    if (result.status === 201) {
      expect(result.body.booking_code).toMatch(/^DIR-261205-[A-Z2-9]{4}$/);
      expect(result.body.booking_source).toBe("Walk-in");
      expect(result.body.source_type).toBe("direct");
    }
    expect(mock.createdExternalRefs).toHaveLength(1);
    expect(mock.createdAllocations).toHaveLength(1);
    expect(mock.createdFolios).toHaveLength(1);
  });

  it("returns 409 when creating a reservation on an overlapping active room", async () => {
    const mock = createMockPrisma({
      overlap: {
        id: "res-other",
        guest_name: "Existing Guest",
        check_in_date: new Date("2026-12-05T00:00:00.000Z"),
        check_out_date: new Date("2026-12-09T00:00:00.000Z"),
      },
    });

    const result = await createReservation(
      mock.prisma,
      {
        property_id: "prop-1",
        primary_room_id: "room-1",
        check_in_date: "2026-12-06",
        check_out_date: "2026-12-08",
        guest_name: "Double Booked",
      },
      "2026-12-05",
    );

    expect(result.status).toBe(409);
    expect(mock.createdReservations).toHaveLength(0);
  });

  it("returns 409 on duplicate custom direct booking_code", async () => {
    const mock = createMockPrisma({ duplicateCode: true });
    const result = await createReservation(
      mock.prisma,
      {
        property_id: "prop-1",
        check_in_date: "2026-12-05",
        check_out_date: "2026-12-07",
        guest_name: "Duplicate Code Guest",
        booking_code: "DIR-261205-DUPE",
      },
      "2026-12-05",
    );

    expect(result.status).toBe(409);
  });

  it("rejects modifying booking_code on an OTA reservation with 400", async () => {
    const mock = createMockPrisma({
      existingForUpdate: {
        ...makeSelectedRow(),
        reservation_external_refs: [
          {
            id: "ref-ota",
            confirmation_code: "HM12345",
            payload_metadata: {},
            channel: { slug: "airbnb", display_name: "Airbnb" },
          },
        ],
        folio: null,
      },
    });

    const result = await updateReservation(
      mock.prisma,
      "res-1",
      { booking_code: "CUSTOM-999" },
      "2026-12-05",
    );

    expect(result.status).toBe(400);
  });

  it("blocks checked_out -> cancelled transition with 409", async () => {
    const mock = createMockPrisma({
      existingForUpdate: {
        ...makeSelectedRow({ status: "checked_out" }),
        reservation_external_refs: [
          {
            id: "ref-1",
            confirmation_code: "DIR-261205-AB12",
            payload_metadata: { sales_channel: "direct" },
            channel: { slug: "direct", display_name: "Direct" },
          },
        ],
        folio: null,
      },
    });

    const result = await updateReservation(
      mock.prisma,
      "res-1",
      { status: "cancelled" },
      "2026-12-05",
    );

    expect(result.status).toBe(409);
  });

  it("finalizes open folio and emits checkout.completed when updating status to checked_out", async () => {
    const listener = vi.fn();
    operationsEvents.onCheckoutCompleted(listener);

    const mock = createMockPrisma({
      existingForUpdate: {
        ...makeSelectedRow({ status: "checked_in" }),
        reservation_external_refs: [
          {
            id: "ref-1",
            confirmation_code: "DIR-261205-AB12",
            payload_metadata: { sales_channel: "direct" },
            channel: { slug: "direct", display_name: "Direct" },
          },
        ],
        folio: {
          id: "folio-1",
          status: "open",
          line_items: [{ kind: "charge", line_total: 1_500_000 }],
          payments: [{ amount: 500_000 }],
        },
      },
      updatedRow: makeSelectedRow({ status: "checked_out" }),
    });

    const result = await updateReservation(
      mock.prisma,
      "res-1",
      { status: "checked_out" },
      "2026-12-05",
    );

    operationsEvents.removeListener("checkout.completed", listener);

    expect(result.status).toBe(200);
    expect(mock.updatedFolios).toHaveLength(1);
    expect(mock.updatedFolios[0]).toMatchObject({
      status: "finalized",
      subtotal_amount: 1_500_000,
      paid_amount: 500_000,
      balance_amount: 1_000_000,
    });
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: "res-1",
        propertyId: "prop-1",
        roomIds: ["room-1"],
      }),
    );
  });
});
