import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { extractListings } from "../src/ingest/normalizer";
import { resolveReservationListing } from "../src/ingest/lib/listing-resolution";
import { processListingSync } from "../src/ingest/services/listings";
import { processReservationSync } from "../src/ingest/services/reservations";
import { processJsonIngest, IdempotencyConflict, type JsonIngestInput } from "../src/ingest/services/json";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForListing } from "../src/lib/dynamic-room-titles";

vi.mock("../src/lib/dynamic-room-titles", () => ({ lockDynamicTitleMutation: vi.fn(), lockDynamicTitleRooms: vi.fn(), syncDynamicTitlesForListing: vi.fn() }));

function database() {
  const mapping = { room_id: "room", room: { property_id: "property" } };
  const listing = { id: "listing", title: "Shared title", provider_listing_id: "123", listing_room_mappings: [mapping], source_metadata: { retained: true } };
  const db = {
    channels: { upsert: vi.fn().mockResolvedValue({ id: "channel" }), findUnique: vi.fn().mockResolvedValue({ id: "channel" }) },
    external_accounts: { upsert: vi.fn().mockResolvedValue({ id: "account" }), findUnique: vi.fn().mockResolvedValue({ id: "account" }) },
    channel_listings: { findMany: vi.fn().mockResolvedValue([listing]), update: vi.fn().mockResolvedValue(listing), create: vi.fn().mockResolvedValue(listing) },
    channel_listing_aliases: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn() },
    listing_room_mappings: { create: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    properties: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) }, rooms: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    reservations: { update: vi.fn(), create: vi.fn().mockResolvedValue({ id: "booking" }) },
    reservation_room_allocations: { create: vi.fn() },
    reservation_external_refs: { findMany: vi.fn().mockResolvedValue([{ id: "ref", reservation_id: "booking", reservation: { adult_count: 2, child_count: 3, infant_count: 1 }, payload_metadata: { retained: true } }]), update: vi.fn(), create: vi.fn() },
    provider_reservation_import_rows: { create: vi.fn().mockResolvedValue({ id: "import" }), update: vi.fn() },
    sync_dead_letters: { create: vi.fn() },
    sync_runs: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "run" }), update: vi.fn() },
    $executeRaw: vi.fn(),
  };
  const client = { ...db, $transaction: vi.fn(async (work: (tx: typeof db) => unknown) => work(db)) };
  return { db, client: client as unknown as PrismaClient };
}

const booking = { confirmationCode: "ABC123", providerListingId: "123", guestName: "Guest", checkInDate: "2026-12-01", checkOutDate: "2026-12-04", status: "Confirmed" };

describe("incremental ingestion", () => {
  it("does not acknowledge a prepared listing before the operator maps it", async () => {
    const { db } = database();
    db.channel_listings.findMany.mockResolvedValue([{ id: "listing", title: "Room", source_metadata: { pending_operator_mapping: true }, last_synced_at: null }]);
    db.listing_room_mappings.findMany.mockResolvedValue([]);
    const summary = await processListingSync(Buffer.from(JSON.stringify([{ id: "123", title: "Room" }])), "application/json", "account", false, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    expect(summary).toMatchObject({ updated: 0, deadLetters: 1 });
    expect(db.channel_listings.update).not.toHaveBeenCalled();
  });
  it("returns stable outcomes for every extension record and replays them", async () => {
    const { db, client } = database();
    db.channel_listings.findMany.mockImplementation(async ({ where }) => where.provider_listing_id === "123" ? [{ id: "listing", title: "Room", provider_listing_id: "123", source_metadata: {} }] : []);
    const input: JsonIngestInput = { schemaVersion: 1, channel: "airbnb", sourceType: "json", sourceAccount: "account", replaceMode: false, dryRun: false,
      records: [{ id: "123", title: "Room" }, { id: "456", title: "Unknown" }] };
    const result = await processJsonIngest("listings", input, "key", client);
    expect(result.recordOutcomes).toEqual([{ index: 0, status: "updated" }, { index: 1, status: "deadLetter" }]);
    const hash = db.sync_runs.create.mock.calls[0][0].data.request_hash;
    db.sync_runs.findUnique.mockResolvedValue({ request_hash: hash, response_summary: result });
    expect(await processJsonIngest("listings", input, "key", client)).toEqual(result);
    expect(db.channel_listings.update).toHaveBeenCalledTimes(1);
  });

  it("returns ordered reservation outcomes for resolved and unresolved records", async () => {
    const { db, client } = database();
    const input: JsonIngestInput = { schemaVersion: 1, channel: "airbnb", sourceType: "json", sourceAccount: "account", replaceMode: false, dryRun: false,
      records: [booking, { ...booking, confirmationCode: "", guestName: "Another" }] };
    const result = await processJsonIngest("reservations", input, "key", client);
    expect(result.recordOutcomes).toEqual([{ index: 0, status: "updated" }, { index: 1, status: "deadLetter" }]);
    expect(db.reservations.update).toHaveBeenCalledTimes(1);
  });
  it("retains enrichment fields from the existing CSV column contract", () => {
    const [listing] = extractListings([{ Title: "Title", "Public URL": "https://example.com/room", "Host Editor URL": "https://example.com/editor", Type: "home", "Extracted At": "2026-12-01T00:00:00Z" }]);
    expect(listing).toMatchObject({ publicUrl: "https://example.com/room", hostEditorUrl: "https://example.com/editor", listingType: "home", extractedAt: "2026-12-01T00:00:00Z" });
  });

  it("does not substitute a title match for an unknown explicit provider ID", async () => {
    const { db } = database();
    db.channel_listings.findMany.mockImplementation(async ({ where }) => where.provider_listing_id ? [] : [{ id: "other", title: "Shared title", provider_listing_id: "456", source_metadata: {}, listing_room_mappings: [{ room_id: "room", room: { property_id: "property" } }] }]);
    const result = await resolveReservationListing(db, "account", "Shared title", "unknown");
    expect(result.resolution).toBeNull();
    expect(db.channel_listing_aliases.findMany).not.toHaveBeenCalled();
  });

  it("preserves management mappings and metadata while enriching an existing listing", async () => {
    const { db } = database();
    vi.mocked(lockDynamicTitleMutation).mockClear();
    vi.mocked(lockDynamicTitleRooms).mockClear();
    vi.mocked(syncDynamicTitlesForListing).mockClear();
    db.listing_room_mappings.findMany.mockResolvedValue([{ room_id: "room" }]);
    const summary = await processListingSync(Buffer.from(JSON.stringify([{ providerListingId: "123", title: "New title", publicUrl: "https://example.com/new" }])), "application/json", "account", false, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    expect(summary).toMatchObject({ updated: 1, created: 0, deadLetters: 0 });
    expect(db.channel_listings.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ title: "New title", source_metadata: expect.objectContaining({ retained: true }) }) }));
    expect(db.listing_room_mappings.create).not.toHaveBeenCalled();
    expect(db.properties.findUnique).not.toHaveBeenCalled();
    expect(lockDynamicTitleRooms).toHaveBeenCalledWith(db, ["room"]);
    expect(syncDynamicTitlesForListing).toHaveBeenCalledWith(db, "listing");
    expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(db.$executeRaw.mock.invocationCallOrder[0]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.listing_room_mappings.findMany.mock.invocationCallOrder[0]);
    expect(db.listing_room_mappings.findMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(lockDynamicTitleRooms).mock.invocationCallOrder[0]);
    expect(vi.mocked(lockDynamicTitleRooms).mock.invocationCallOrder[0]).toBeLessThan(db.channel_listings.update.mock.invocationCallOrder[0]);
    expect(db.channel_listings.update.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(syncDynamicTitlesForListing).mock.invocationCallOrder[0]);
  });

  it("takes the transaction-wide title lock once before a JSON listing batch", async () => {
    const { db, client } = database();
    vi.mocked(lockDynamicTitleMutation).mockClear();
    const input: JsonIngestInput = { schemaVersion: 1, channel: "airbnb", sourceType: "json", sourceAccount: "account", replaceMode: false, dryRun: false,
      records: [{ id: "123", title: "First" }, { id: "456", title: "Second" }] };
    await processJsonIngest("listings", input, "key", client);
    const locks = vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder;
    expect(vi.mocked(lockDynamicTitleMutation).mock.calls).toEqual([[db]]);
    expect(db.$executeRaw.mock.calls.map(call => call[1])).toEqual(["airbnb:account", "ota-mapping:listing", "ota-mapping:listing"]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(locks[0]);
    expect(locks[0]).toBeLessThan(db.$executeRaw.mock.invocationCallOrder[1]);
    expect(locks[0]).toBeLessThan(db.$executeRaw.mock.invocationCallOrder[2]);
  });

  it.each([false, true])("resolves only active inventory and dead-letters archived or duplicate rooms (dryRun=%s)", async (dryRun) => {
    const { db } = database();
    db.channel_listings.findMany.mockResolvedValue([]);
    db.properties.findMany.mockResolvedValue([{ id: "property", slug: "ll", rooms: [
      { id: "new", room_number: "42", room_name: "Renamed" },
      { id: "replacement", room_number: "Latte", room_name: "Latte" },
      { id: "duplicate1", room_number: "X", room_name: "X" },
      { id: "duplicate2", room_number: "X", room_name: "X" },
    ] }]);
    db.rooms.findMany.mockResolvedValue([{ id: "new" }, { id: "replacement" }]);
    const records = [
      { providerListingId: "1", title: "New", internalName: "LL - Renamed & Latte 1" },
      { providerListingId: "2", title: "Archived", internalName: "LL - Mocha" },
      { providerListingId: "3", title: "Duplicate", internalName: "LL - X" },
    ];
    const summary = await processListingSync(Buffer.from(JSON.stringify(records)), "application/json", "account", dryRun, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    expect(summary).toMatchObject({ created: 1, deadLetters: 2 });
    expect(db.properties.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "active" }), select: expect.objectContaining({ rooms: expect.objectContaining({ where: { is_active: true, archived_at: null } }) }) }));
    if (dryRun) {
      expect(db.listing_room_mappings.create).not.toHaveBeenCalled();
      expect(db.sync_dead_letters.create).not.toHaveBeenCalled();
    } else {
      expect(db.listing_room_mappings.create.mock.calls.map(([arg]) => arg.data.room_id)).toEqual(["new", "replacement"]);
      expect(db.rooms.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.listing_room_mappings.create.mock.invocationCallOrder[0]);
      expect(db.sync_dead_letters.create.mock.calls.map(([arg]) => arg.data.failure_code)).toEqual(["ROOM_NOT_IN_SOT", "AMBIGUOUS_LISTING_MATCH"]);
    }
  });

  it("dead-letters a room archived after inventory resolution and before mapping", async () => {
    const { db } = database();
    db.channel_listings.findMany.mockResolvedValue([]);
    db.properties.findMany.mockResolvedValue([{ slug: "ll", rooms: [{ id: "room", room_number: "42", room_name: "42" }] }]);
    const summary = await processListingSync(Buffer.from(JSON.stringify([{ providerListingId: "1", title: "Room", internalName: "LL - 42" }])), "application/json", "account", false, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    expect(summary).toMatchObject({ created: 0, deadLetters: 1 });
    expect(db.channel_listings.create).not.toHaveBeenCalled();
    expect(db.listing_room_mappings.create).not.toHaveBeenCalled();
    expect(db.sync_dead_letters.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ failure_code: "UNRESOLVED_LISTING" }) }));
  });

  it("updates only observed guest counts and preserves management decisions", async () => {
    const { db } = database();
    const summary = await processReservationSync(Buffer.from(JSON.stringify([{ ...booking, childCount: 0 }])), "application/json", "account", false, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    expect(summary.updated).toBe(1);
    const data = db.reservations.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ child_count: 0, guest_count: 3 });
    expect(data).not.toHaveProperty("adult_count");
    expect(data).not.toHaveProperty("infant_count");
    for (const field of ["status", "primary_room_id", "property_id", "notes"]) expect(data).not.toHaveProperty(field);
    expect(db.reservation_room_allocations.create).not.toHaveBeenCalled();
  });

  it.each([
    { dryRun: false, existing: false },
    { dryRun: false, existing: true },
    { dryRun: true, existing: false },
    { dryRun: true, existing: true },
  ])("stages composite bookings without business writes ($dryRun, $existing)", async ({ dryRun, existing }) => {
    const { db } = database();
    if (!existing) db.reservation_external_refs.findMany.mockResolvedValue([]);
    db.channel_listings.findMany.mockResolvedValue([{
      id: "composite", title: "Composite rooms", provider_listing_id: "123", source_metadata: {},
      listing_room_mappings: [
        { room_id: "room-1", room: { property_id: "property" } },
        { room_id: "room-2", room: { property_id: "property" } },
      ],
    }]);
    const summary = await processReservationSync(Buffer.from(JSON.stringify([booking])), "application/json", "account", dryRun, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
    if (existing) {
      expect(summary).toMatchObject({ processed: 1, created: 0, updated: 1, deadLetters: 0 });
      expect(db.channel_listings.findMany).not.toHaveBeenCalled();
      expect(db.reservation_room_allocations.create).not.toHaveBeenCalled();
      return;
    }
    expect(summary).toMatchObject({ processed: 1, created: 0, updated: 0, deadLetters: 1 });
    for (const table of [db.reservations, db.reservation_external_refs, db.reservation_room_allocations]) {
      expect(table.create).not.toHaveBeenCalled();
    }
    expect(db.reservations.update).not.toHaveBeenCalled();
    expect(db.reservation_external_refs.update).not.toHaveBeenCalled();
    expect(db.channel_listing_aliases.upsert).not.toHaveBeenCalled();
    if (dryRun) {
      expect(db.provider_reservation_import_rows.create).not.toHaveBeenCalled();
      expect(db.sync_dead_letters.create).not.toHaveBeenCalled();
    } else {
      expect(db.provider_reservation_import_rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: {
        resolution_status: "unresolved",
        resolution_notes: "Listing composite maps to multiple active rooms; reservation allocation requires review.",
      } }));
      expect(db.sync_dead_letters.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
        failure_code: "AMBIGUOUS_LISTING_MATCH",
        normalized_payload: expect.objectContaining({ confirmationCode: "ABC123" }),
      }) }));
    }
  });

  it("performs dry runs without creating audit rows, aliases or business records", async () => {
    const { db, client } = database();
    const summary = await processJsonIngest("reservations", { schemaVersion: 1, channel: "airbnb", sourceType: "json", sourceAccount: "account", replaceMode: false, dryRun: true, records: [booking] }, undefined, client);
    expect(summary.updated).toBe(1);
    for (const table of [db.sync_runs, db.provider_reservation_import_rows, db.reservations, db.reservation_external_refs, db.sync_dead_letters]) expect(table.create).not.toHaveBeenCalled();
    expect(db.channel_listing_aliases.upsert).not.toHaveBeenCalled();
    expect(db.reservations.update).not.toHaveBeenCalled();
  });

  it("replays the persisted summary and rejects changed payloads for the same key", async () => {
    const { db, client } = database();
    const input: JsonIngestInput = { schemaVersion: 1, channel: "airbnb", sourceType: "json", sourceAccount: "account", replaceMode: false, dryRun: false, records: [booking] };
    const first = await processJsonIngest("reservations", input, "key", client);
    const hash = db.sync_runs.create.mock.calls[0][0].data.request_hash;
    db.sync_runs.findUnique.mockResolvedValue({ request_hash: hash, response_summary: first });
    expect(await processJsonIngest("reservations", input, "key", client)).toEqual(first);
    expect(db.reservations.update).toHaveBeenCalledTimes(1);
    await expect(processJsonIngest("reservations", { ...input, records: [{ ...booking, guestName: "Changed" }] }, "key", client)).rejects.toBeInstanceOf(IdempotencyConflict);
  });
});
