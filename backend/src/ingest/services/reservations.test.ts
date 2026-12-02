import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { processReservationSync } from "./reservations.js";

function createReservationSyncDb(overrides?: {
  existingStatus?: string;
  taxExportCount?: number;
  listingMappings?: Array<{ room_id: string; room: { property_id: string } }>;
}) {
  const mappings = overrides?.listingMappings ?? [
    { room_id: "room-1", room: { property_id: "prop-1" } },
  ];
  const listing = {
    id: "listing-1",
    title: "Studio 1",
    provider_listing_id: "123",
    listing_room_mappings: mappings,
    source_metadata: {},
  };

  const db = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    rooms: { findFirst: vi.fn().mockResolvedValue({ id: "room-1" }) },
    channels: {
      findUnique: vi.fn().mockResolvedValue({ id: "channel-1" }),
      upsert: vi.fn().mockResolvedValue({ id: "channel-1" }),
    },
    external_accounts: {
      findUnique: vi.fn().mockResolvedValue({ id: "acct-1" }),
      upsert: vi.fn().mockResolvedValue({ id: "acct-1" }),
    },
    channel_listings: {
      findMany: vi.fn().mockResolvedValue([listing]),
    },
    channel_listing_aliases: {
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn(),
    },
    reservation_external_refs: {
      findMany: vi.fn().mockResolvedValue(
        overrides?.existingStatus
          ? [
              {
                id: "ref-1",
                reservation_id: "res-1",
                channel_listing_id: "listing-1",
                reservation: {
                  status: overrides.existingStatus,
                  adult_count: 2,
                  child_count: 0,
                  infant_count: 0,
                },
                payload_metadata: {},
              },
            ]
          : [],
      ),
      update: vi.fn(),
      create: vi.fn(),
    },
    reservations: {
      update: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: "res-created" }),
      deleteMany: vi.fn(),
    },
    reservation_room_allocations: {
      create: vi.fn(),
    },
    tax_export_items: {
      count: vi.fn().mockResolvedValue(overrides?.taxExportCount ?? 0),
    },
    provider_reservation_import_rows: {
      create: vi.fn().mockResolvedValue({ id: "import-row-1" }),
      update: vi.fn(),
    },
    sync_dead_letters: {
      create: vi.fn(),
    },
    sync_runs: {
      create: vi.fn().mockResolvedValue({ id: "run-1" }),
      update: vi.fn(),
    },
  };

  return { db, client: db as unknown as PrismaClient };
}

const sampleBooking = {
  confirmationCode: "HMX123",
  providerListingId: "123",
  guestName: "Alice",
  checkInDate: "2026-12-01",
  checkOutDate: "2026-12-04",
  status: "Confirmed",
};

describe("processReservationSync compatibility and safety guards", () => {
  it.each([false, true])("blocks replaceMode before any database writes (dryRun=%s)", async (dryRun) => {
    const { db, client } = createReservationSyncDb({
      existingStatus: "pending",
      taxExportCount: 2,
    });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])),
      "application/json",
      "airbnb-main",
      dryRun,
      "reservations.json",
      { client, replaceMode: true },
    );

    expect(summary.errors).toEqual([
      expect.objectContaining({
        code: "REPLACE_MODE_UNSUPPORTED",
        field: "replaceMode",
      }),
    ]);
    expect(db.reservations.deleteMany).not.toHaveBeenCalled();
    expect(db.sync_runs.create).not.toHaveBeenCalled();
    expect(db.channels.upsert).not.toHaveBeenCalled();
    expect(db.external_accounts.upsert).not.toHaveBeenCalled();
    expect(db.reservation_external_refs.findMany).not.toHaveBeenCalled();
  });

  it("runs incrementally when replaceMode is omitted without wiping reservations", async () => {
    const { db, client } = createReservationSyncDb({ existingStatus: "pending" });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])),
      "application/json",
      "airbnb-main",
      false,
      "reservations.json",
      { client },
    );

    expect(summary).toMatchObject({ processed: 1, updated: 1, deadLetters: 0 });
    expect(db.tax_export_items.count).not.toHaveBeenCalled();
    expect(db.reservations.deleteMany).not.toHaveBeenCalled();
  });

  it("cancels pre-arrival bookings with a conditional operational-status guard", async () => {
    const { db, client } = createReservationSyncDb({ existingStatus: "pending" });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([{ ...sampleBooking, status: "Cancelled" }])),
      "application/json",
      "airbnb-main",
      false,
      "reservations.json",
      { client },
    );

    expect(summary).toMatchObject({ processed: 1, updated: 1, deadLetters: 0 });
    expect(db.reservations.update).toHaveBeenCalledWith({
      where: {
        id: "res-1",
        status: { notIn: ["checked_in", "check_out_pending", "checked_out"] },
      },
      data: expect.objectContaining({ status: "cancelled" }),
    });
  });

  it.each(["checked_in", "check_out_pending", "checked_out"] as const)(
    "preserves %s status when re-ingest sees a cancelled status",
    async (operationalStatus) => {
      const { db, client } = createReservationSyncDb({ existingStatus: operationalStatus });

      const summary = await processReservationSync(
        Buffer.from(JSON.stringify([{ ...sampleBooking, status: "Cancelled" }])),
        "application/json",
        "airbnb-main",
        false,
        "reservations.json",
        { client },
      );

      expect(summary).toMatchObject({ processed: 1, updated: 1, deadLetters: 0 });
      const updateCall = db.reservations.update.mock.calls[0]?.[0];
      expect(updateCall.where).toEqual({ id: "res-1" });
      expect(updateCall.data).not.toHaveProperty("status");
      expect(db.reservation_external_refs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            raw_status: "Cancelled",
            source_status: "cancelled",
          }),
        }),
      );
    },
  );

  it("falls back to source-fact update without overwriting status if concurrent check-in triggers P2025", async () => {
    const { db, client } = createReservationSyncDb({ existingStatus: "pending" });
    const p2025 = Object.assign(new Error("Record to update not found"), { code: "P2025" });
    db.reservations.update
      .mockRejectedValueOnce(p2025)
      .mockResolvedValueOnce({ id: "res-1" });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([{ ...sampleBooking, status: "Cancelled" }])),
      "application/json",
      "airbnb-main",
      false,
      "reservations.json",
      { client },
    );

    expect(summary).toMatchObject({ processed: 1, updated: 1, deadLetters: 0 });
    expect(db.reservations.update).toHaveBeenCalledTimes(2);
    expect(db.reservations.update.mock.calls[1]?.[0]).toEqual({
      where: { id: "res-1" },
      data: expect.not.objectContaining({ status: "cancelled" }),
    });
  });

  it("dead-letters composite multi-room listings with AMBIGUOUS_LISTING_MATCH", async () => {
    const { db, client } = createReservationSyncDb({
      listingMappings: [
        { room_id: "room-1", room: { property_id: "prop-1" } },
        { room_id: "room-2", room: { property_id: "prop-1" } },
      ],
    });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])),
      "application/json",
      "airbnb-main",
      false,
      "reservations.json",
      { client },
    );

    expect(summary).toMatchObject({ processed: 1, created: 0, updated: 0, deadLetters: 1 });
    expect(db.reservations.create).not.toHaveBeenCalled();
    expect(db.reservation_room_allocations.create).not.toHaveBeenCalled();
    expect(db.sync_dead_letters.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ failure_code: "AMBIGUOUS_LISTING_MATCH" }),
      }),
    );
  });

  it("dead-letters listings with no active room mapping as UNRESOLVED_LISTING", async () => {
    const { db, client } = createReservationSyncDb({ listingMappings: [] });

    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])),
      "application/json",
      "airbnb-main",
      false,
      "reservations.json",
      { client },
    );

    expect(summary).toMatchObject({ processed: 1, created: 0, updated: 0, deadLetters: 1 });
    expect(db.reservations.create).not.toHaveBeenCalled();
    expect(db.sync_dead_letters.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ failure_code: "UNRESOLVED_LISTING" }),
      }),
    );
  });

  it.each([false, true])("rejects a room archived after resolution (dryRun=%s)", async (dryRun) => {
    const { db, client } = createReservationSyncDb();
    db.rooms.findFirst.mockResolvedValue(null);
    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])), "application/json", "airbnb-main", dryRun,
      "reservations.json", { client },
    );

    expect(summary).toMatchObject({ created: 0, deadLetters: 1 });
    expect(db.reservations.create).not.toHaveBeenCalled();
    expect(db.reservation_room_allocations.create).not.toHaveBeenCalled();
    expect(db.$queryRaw).toHaveBeenCalledTimes(dryRun ? 0 : 1);
    if (!dryRun) expect(db.sync_dead_letters.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ failure_code: "UNRESOLVED_LISTING" }),
    }));
  });

  it.each([[], [{ room_id: "room-1", room: { property_id: "prop-1" } }, { room_id: "room-2", room: { property_id: "prop-1" } }]])("keeps existing historical room assignments despite missing or composite current mappings", async (listingMappings) => {
    const { db, client } = createReservationSyncDb({ existingStatus: "checked_out", listingMappings });
    db.rooms.findFirst.mockResolvedValue(null);
    const summary = await processReservationSync(
      Buffer.from(JSON.stringify([sampleBooking])), "application/json", "airbnb-main", false,
      "reservations.json", { client },
    );

    expect(summary).toMatchObject({ updated: 1, deadLetters: 0 });
    expect(db.reservations.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ primary_room_id: expect.anything() }),
    }));
    expect(db.reservation_room_allocations.create).not.toHaveBeenCalled();
    expect(db.channel_listings.findMany).not.toHaveBeenCalled();
    expect(db.reservation_external_refs.update.mock.calls[0][0].data).not.toHaveProperty("channel_listing_id");
    expect(db.provider_reservation_import_rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ resolution_method: "existing-reference", resolved_channel_listing_id: "listing-1" }) }));
  });
});
