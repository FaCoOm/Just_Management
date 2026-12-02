import { beforeEach, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { applySeed, assertApplyAllowed } from "../scripts/seed-listings-sot";
import { reportRetiredRooms, validateSpecsAgainstSoT } from "../scripts/merge-surplus-rooms";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForRooms } from "../src/lib/dynamic-room-titles";

vi.mock("../src/lib/dynamic-room-titles", () => ({
  lockDynamicTitleMutation: vi.fn(), lockDynamicTitleRooms: vi.fn(), syncDynamicTitlesForRooms: vi.fn(),
}));

const row = { providerListingId: "123", internalName: "MH - 01", title: "Title", status: "listed", url: "", owner: "listings" as const, sourceMetadata: {} };
const opts = { apply: true, check: false, allowCrossBuilding: false };
const tx = {
  external_accounts: { findFirst: vi.fn() }, properties: { findUnique: vi.fn() }, rooms: { findMany: vi.fn() },
  channel_listings: { findUnique: vi.fn(), create: vi.fn() }, listing_room_mappings: { create: vi.fn() },
};
const db = { $transaction: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  tx.external_accounts.findFirst.mockResolvedValue({ id: "account" });
  tx.properties.findUnique.mockResolvedValue({ id: "property", status: "active" });
  tx.rooms.findMany.mockResolvedValue([{ id: "room" }]);
  tx.channel_listings.findUnique.mockResolvedValue(null);
  tx.channel_listings.create.mockResolvedValue({ id: "listing" });
  db.$transaction.mockImplementation(async work => work(tx));
});

it("creates missing listings under the global and room locks and synchronizes titles", async () => {
  expect(await applySeed(db as unknown as PrismaClient, [row], opts)).toBe(1);
  expect(lockDynamicTitleMutation).toHaveBeenCalledWith(tx);
  expect(lockDynamicTitleRooms).toHaveBeenCalledWith(tx, ["room"]);
  expect(tx.listing_room_mappings.create).toHaveBeenCalledWith({ data: { channel_listing_id: "listing", room_id: "room", mapping_role: "full_occupancy", sort_order: 1 } });
  expect(syncDynamicTitlesForRooms).toHaveBeenCalledWith(tx, ["room"]);
  expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(tx.channel_listings.findUnique.mock.invocationCallOrder[0]);
  expect(vi.mocked(lockDynamicTitleRooms).mock.invocationCallOrder[0]).toBeLessThan(tx.channel_listings.create.mock.invocationCallOrder[0]);
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 120000, isolationLevel: "ReadCommitted" });
});

it("only permits Azure apply with explicit opt-in while allowing checks and local apply", () => {
  const azure = "postgresql://host.postgres.database.azure.com/db";
  expect(() => assertApplyAllowed(true, azure, undefined)).toThrow("JM_LISTINGS_SOT_AZURE_OK=1");
  expect(() => assertApplyAllowed(true, azure, "1")).not.toThrow();
  expect(() => assertApplyAllowed(false, azure, undefined)).not.toThrow();
  expect(() => assertApplyAllowed(true, "postgresql://localhost/db", undefined)).not.toThrow();
});

it("revalidates property status after the mutation lock and refuses inactive properties", async () => {
  tx.properties.findUnique.mockResolvedValue({ id: "property", status: "inactive" });
  await expect(applySeed(db as unknown as PrismaClient, [row], opts)).rejects.toThrow("Property is not active: mh");
  expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(tx.properties.findUnique.mock.invocationCallOrder[0]);
  expect(tx.rooms.findMany).not.toHaveBeenCalled();
  expect(tx.channel_listings.create).not.toHaveBeenCalled();
});

it("preserves existing matching listings and refuses conflicting operator mappings", async () => {
  tx.channel_listings.findUnique.mockResolvedValue({ external_account_id: "account", listing_room_mappings: [{ room_id: "room", mapping_role: "full_occupancy", status: "active", archived_at: null }] });
  expect(await applySeed(db as unknown as PrismaClient, [row], opts)).toBe(0);
  expect(tx.channel_listings.create).not.toHaveBeenCalled();
  tx.channel_listings.findUnique.mockResolvedValue({ external_account_id: "account", listing_room_mappings: [{ room_id: "other", mapping_role: "full_occupancy", status: "active", archived_at: null }] });
  await expect(applySeed(db as unknown as PrismaClient, [row], opts)).rejects.toThrow("conflicts");
  expect(tx.listing_room_mappings.create).not.toHaveBeenCalled();
});

it("rejects unresolved, ambiguous, and duplicate rows before writing", async () => {
  tx.rooms.findMany.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]);
  await expect(applySeed(db as unknown as PrismaClient, [row], opts)).rejects.toThrow("found 2");
  await expect(applySeed(db as unknown as PrismaClient, [row, row], opts)).rejects.toThrow("duplicate");
  await expect(applySeed(db as unknown as PrismaClient, [{ ...row, internalName: "TheO - B20.12A" }], opts)).rejects.toThrow("not found");
  expect(tx.channel_listings.create).not.toHaveBeenCalled();
});

it("validates configured merge targets against the 43-room inventory", () => {
  expect(() => validateSpecsAgainstSoT()).not.toThrow();
});

it("reports retired rooms as requiring manual resolution", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    reportRetiredRooms();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/UNRESOLVED \/ MANUAL.*B20\.12A/));
  } finally {
    log.mockRestore();
  }
});
