import { expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { processListingSync } from "../src/ingest/services/listings";

it("recomputes a mapped room title after listing facts change", async () => {
  let title = "Old";
  const db = {
    channels: { upsert: vi.fn().mockResolvedValue({ id: "channel" }) },
    external_accounts: { upsert: vi.fn().mockResolvedValue({ id: "account" }) },
    channel_listings: {
      findMany: vi.fn().mockResolvedValue([{ id: "listing", title: "Old", source_metadata: {} }]),
      update: vi.fn().mockImplementation(async ({ data }) => { title = data.title; return { id: "listing" }; }),
    },
    listing_room_mappings: { findMany: vi.fn().mockResolvedValue([{ room_id: "room" }]) },
    rooms: {
      findMany: vi.fn().mockImplementation(async () => [{ id: "room", room_type: "Old", display_title_override: null, primary_title_listing_id: null,
        type: { title: "Fallback", dynamic_title_from_ota: true }, listing_room_mappings: [{ mapping_role: "full_occupancy", channel_listing: { id: "listing", title, listing_room_mappings: [{ id: "mapping" }] } }] }]),
      update: vi.fn(),
    },
    channel_listing_aliases: { upsert: vi.fn() }, sync_runs: { update: vi.fn() }, $executeRaw: vi.fn(),
  };
  const result = await processListingSync(Buffer.from(JSON.stringify([{ providerListingId: "123", title: "New" }])), "application/json", "account", false, "capture", { client: db as unknown as PrismaClient, syncRunId: "run" });
  expect(result.updated).toBe(1);
  expect(db.rooms.update).toHaveBeenCalledWith({ where: { id: "room" }, data: { room_type: "New" } });
  expect(db.channel_listings.update.mock.invocationCallOrder[0]).toBeLessThan(db.rooms.update.mock.invocationCallOrder[0]);
});
