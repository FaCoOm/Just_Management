import { beforeEach, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { processBuiltInSeed } from "./seed-builtin";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForListing } from "../../lib/dynamic-room-titles";

vi.mock("node:fs", () => ({ default: {
  existsSync: vi.fn(() => true), statSync: vi.fn(() => ({ isDirectory: () => true })),
  readFileSync: vi.fn(() => Buffer.from(JSON.stringify({ listings: [{ id: "123", title: "Updated", visibleInAccounts: ["Mujo"] }] }))),
} }));
vi.mock("../../lib/dynamic-room-titles", () => ({ lockDynamicTitleMutation: vi.fn(), lockDynamicTitleRooms: vi.fn(), syncDynamicTitlesForListing: vi.fn() }));
vi.mock("@prisma/client", () => ({ PrismaClient: vi.fn() }));

const prismaInstance = vi.mocked(PrismaClient).mock.instances[0];
const tx = {
  channel_listings: { findUnique: vi.fn(), upsert: vi.fn() },
  listing_room_mappings: { findMany: vi.fn() },
};
const db = {
  ...tx,
  channels: { upsert: vi.fn() }, external_accounts: { upsert: vi.fn() },
  sync_runs: { create: vi.fn(), update: vi.fn() }, seed_batches: { findFirst: vi.fn(), create: vi.fn() },
  $transaction: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  db.seed_batches.findFirst.mockResolvedValue(null);
  db.sync_runs.create.mockResolvedValue({ id: "run" });
  db.channels.upsert.mockResolvedValue({ id: "channel" });
  db.external_accounts.upsert.mockResolvedValue({ id: "account" });
  tx.channel_listings.findUnique.mockResolvedValue({ id: "listing" });
  tx.channel_listings.upsert.mockResolvedValue({ id: "listing" });
  tx.listing_room_mappings.findMany.mockResolvedValue([{ room_id: "room" }]);
  db.$transaction.mockImplementation(async (work: (client: typeof tx) => unknown) => work(tx));
});

it("locks title mutations before seed upsert and recomputes in the same transaction", async () => {
  // The module constructs its client once; configure that instance before use.
  Object.assign(prismaInstance, db);
  const result = await processBuiltInSeed("seed", false);
  expect(result.updated).toBe(1);
  expect(lockDynamicTitleMutation).toHaveBeenCalledWith(tx);
  expect(lockDynamicTitleRooms).toHaveBeenCalledWith(tx, ["room"]);
  expect(syncDynamicTitlesForListing).toHaveBeenCalledWith(tx, "listing");
  expect(vi.mocked(lockDynamicTitleMutation).mock.invocationCallOrder[0]).toBeLessThan(tx.channel_listings.findUnique.mock.invocationCallOrder[0]);
  expect(vi.mocked(lockDynamicTitleRooms).mock.invocationCallOrder[0]).toBeLessThan(tx.channel_listings.upsert.mock.invocationCallOrder[0]);
  expect(tx.channel_listings.upsert.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(syncDynamicTitlesForListing).mock.invocationCallOrder[0]);
});

it("propagates transaction failures after recording the failed run", async () => {
  Object.assign(prismaInstance, db);
  const failure = new Error("database failed");
  db.$transaction.mockRejectedValueOnce(failure);
  await expect(processBuiltInSeed("seed", false)).rejects.toBe(failure);
  expect(db.sync_runs.update).toHaveBeenCalledWith({ where: { id: "run" }, data: { status: "failed", finished_at: expect.any(Date) } });
});
