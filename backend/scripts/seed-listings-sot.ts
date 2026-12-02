/**
 * Incremental listings Source-of-Truth inventory seed.
 *
 * SAFETY:
 * - Default mode (--check) is read-only. Prints full plan, exits 0.
 * - --apply inserts missing listings only; existing records are never replaced.
 * - Azure --apply requires JM_LISTINGS_SOT_AZURE_OK=1.
 * - --allow-cross-building permits cross-building room drift (admin only).
 *
 * Run:
 *   npm --prefix backend run seed:listings-sot                    # check
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Prisma, PrismaClient } from "@prisma/client";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForRooms } from "../src/lib/dynamic-room-titles";
import {
  mergeCsvWithOwnership,
  normalizeListingInternalName,
  type ListingsCsvRow,
} from "../src/lib/listings-source-of-truth";

const prisma = new PrismaClient();
const CSV_DIR = path.resolve(__dirname, "..", "..", "docs", "database_design");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RunOptions {
  apply: boolean;
  check: boolean;
  allowCrossBuilding: boolean;
}

interface ResolvedRow {
  csvRow: ListingsCsvRow;
  roomIds: string[];
  roomNames: string[];
  unresolvedReason?: string;
}

interface CheckPlan {
  mergedRows: ListingsCsvRow[];
  resolved: ResolvedRow[];
  currentDbCount: number;
}

// ---------------------------------------------------------------------------
// Options + guards
// ---------------------------------------------------------------------------

function parseOptions(argv: string[]): RunOptions {
  const apply = argv.includes("--apply");
  if (apply && argv.includes("--check")) throw new Error("Choose either --check or --apply, not both.");
  const check = argv.includes("--check") || !apply;
  const allowCrossBuilding = argv.includes("--allow-cross-building");
  return { apply, check, allowCrossBuilding };
}

function isAzureDatabase(url = process.env.DATABASE_URL ?? ""): boolean {
  return url.includes("postgres.database.azure.com");
}

export function assertApplyAllowed(apply: boolean, databaseUrl: string, azureOptIn: string | undefined): void {
  if (apply && isAzureDatabase(databaseUrl) && azureOptIn !== "1") {
    throw new Error("Azure apply requires JM_LISTINGS_SOT_AZURE_OK=1.");
  }
}

// ---------------------------------------------------------------------------
// Room resolution
// ---------------------------------------------------------------------------

async function resolveRoomIds(
  csvRow: ListingsCsvRow,
  opts: RunOptions,
  db: Prisma.TransactionClient = prisma,
): Promise<{ roomIds: string[]; roomNames: string[] } | { error: string }> {
  const resolved = normalizeListingInternalName(csvRow.internalName, {
    allowCrossBuilding: opts.allowCrossBuilding,
  });
  if (resolved.errorCode || !resolved.propertySlug || resolved.roomNumbers.length === 0) {
    return { error: resolved.error ?? resolved.errorCode ?? "UNKNOWN_RESOLUTION_ERROR" };
  }
  const property = await db.properties.findUnique({
    where: { slug: resolved.propertySlug },
    select: { id: true, status: true },
  });
  if (!property) {
    return { error: `Property not found in DB: ${resolved.propertySlug}` };
  }
  if (property.status !== "active") {
    return { error: `Property is not active: ${resolved.propertySlug}` };
  }
  const roomIds: string[] = [];
  for (const roomName of resolved.roomNumbers) {
    const rooms = await db.rooms.findMany({
      where: { property_id: property.id, room_number: roomName, is_active: true, archived_at: null },
      select: { id: true },
    });
    if (rooms.length !== 1) {
      return { error: `Expected one active room: ${resolved.propertySlug}/${roomName}; found ${rooms.length}` };
    }
    roomIds.push(rooms[0].id);
  }
  return { roomIds, roomNames: resolved.roomNumbers };
}

// ---------------------------------------------------------------------------
// Build check plan
// ---------------------------------------------------------------------------

async function buildCheckPlan(opts: RunOptions): Promise<CheckPlan> {
  const [listingsCsv, rubyCsv, manukaCsv] = await Promise.all([
    readFile(path.join(CSV_DIR, "listings.csv"), "utf-8"),
    readFile(path.join(CSV_DIR, "Ruby.csv"), "utf-8"),
    readFile(path.join(CSV_DIR, "Manuka.csv"), "utf-8"),
  ]);
  const mergedRows = mergeCsvWithOwnership({
    listings: listingsCsv,
    ruby: rubyCsv,
    manuka: manukaCsv,
  });

  const account = await prisma.external_accounts.findFirst({
    where: { channel: { slug: "airbnb" }, account_key: "airbnb-main" },
    select: { id: true, account_key: true },
  });
  if (!account) {
    throw new Error("No airbnb external_account found. Run listings ingest first.");
  }

  const currentDbCount = await prisma.channel_listings.count();

  const resolved: ResolvedRow[] = [];
  for (const csvRow of mergedRows) {
    const result = await resolveRoomIds(csvRow, opts);
    if ("error" in result) {
      resolved.push({ csvRow, roomIds: [], roomNames: [], unresolvedReason: result.error });
    } else {
      resolved.push({ csvRow, roomIds: result.roomIds, roomNames: result.roomNames });
    }
  }

  return { mergedRows, resolved, currentDbCount };
}

// ---------------------------------------------------------------------------
// Print check plan
// ---------------------------------------------------------------------------

function printCheckPlan(plan: CheckPlan): void {
  const ownerCounts = { ruby: 0, manuka: 0, listings: 0 };
  for (const r of plan.resolved) ownerCounts[r.csvRow.owner]++;
  const unresolved = plan.resolved.filter((r) => r.unresolvedReason);
  const totalMappings = plan.resolved.reduce((s, r) => s + r.roomIds.length, 0);

  console.log("\n=== CSV merged inventory ===");
  console.log(`  Total rows:        ${plan.mergedRows.length}`);
  console.log(`  owner=ruby:        ${ownerCounts.ruby}`);
  console.log(`  owner=manuka:      ${ownerCounts.manuka}`);
  console.log(`  owner=listings:    ${ownerCounts.listings}`);

  console.log("\n=== DB current state ===");
  console.log(`  channel_listings:  ${plan.currentDbCount} rows`);

  console.log("\n=== Incremental seed candidates ===");
  console.log(`  CSV rows: ${plan.mergedRows.length}; resolved room references: ${totalMappings}`);
  console.log("  Existing listings and their mappings, selections, and references are preserved.");

  if (unresolved.length > 0) {
    console.log(`\n--- Unresolved room mappings (${unresolved.length}) ---`);
    for (const r of unresolved) {
      console.log(`  BLOCK  provider=${r.csvRow.providerListingId}  name="${r.csvRow.internalName}"  reason=${r.unresolvedReason}`);
    }
  }

  console.log("\n--- Listings in source ---");
  for (const r of plan.resolved) {
    const rooms = r.roomIds.length > 0 ? r.roomNames.join("+") : `UNRESOLVED(${r.unresolvedReason})`;
    console.log(
      `  ${r.csvRow.owner.padEnd(8)}  provider=${r.csvRow.providerListingId.padEnd(20)}  ` +
        `name="${r.csvRow.internalName}"  rooms=${rooms}`,
    );
  }
}

/** All validation and writes share one transaction; conflicts abort the entire seed. */
export async function applySeed(db: PrismaClient, rows: ListingsCsvRow[], opts: RunOptions): Promise<number> {
  return db.$transaction(async (tx) => {
    await lockDynamicTitleMutation(tx);
    const account = await tx.external_accounts.findFirst({
      where: { channel: { slug: "airbnb" }, account_key: "airbnb-main" }, select: { id: true },
    });
    if (!account) throw new Error("No airbnb external_account found. Run listings ingest first.");
    const seen = new Set<string>();
    const inserts: Array<{ row: ListingsCsvRow; roomIds: string[] }> = [];
    for (const row of rows) {
      if (!row.providerListingId.trim() || !row.title.trim() || seen.has(row.providerListingId)) {
        throw new Error(`Invalid or duplicate listing ID/title: ${row.providerListingId}`);
      }
      seen.add(row.providerListingId);
      const resolved = await resolveRoomIds(row, opts, tx);
      if ("error" in resolved) throw new Error(`Listing ${row.providerListingId}: ${resolved.error}`);
      const existing = await tx.channel_listings.findUnique({
        where: { provider_listing_id: row.providerListingId },
        select: { external_account_id: true, listing_room_mappings: { select: { room_id: true, mapping_role: true, status: true, archived_at: true } } },
      });
      if (existing) {
        const active = existing.listing_room_mappings.filter(m => m.status === "active" && m.archived_at === null);
        const expected = [...resolved.roomIds].sort();
        if (existing.external_account_id !== account.id || active.length !== expected.length ||
            active.some(m => m.mapping_role !== "full_occupancy") ||
            active.map(m => m.room_id).sort().some((id, i) => id !== expected[i])) {
          throw new Error(`Listing ${row.providerListingId} conflicts with existing account or mappings; resolve manually`);
        }
        continue;
      }
      inserts.push({ row, roomIds: resolved.roomIds });
    }
    const roomIds = inserts.flatMap(entry => entry.roomIds);
    await lockDynamicTitleRooms(tx, roomIds);
    for (const { row, roomIds: ids } of inserts) {
      const listing = await tx.channel_listings.create({ data: {
        external_account_id: account.id, provider_listing_id: row.providerListingId,
        owner: row.owner === "listings" ? "mujo" : row.owner, title: row.title,
        internal_name: row.internalName, status: row.status || "listed", public_url: row.url || null,
        source_metadata: row.sourceMetadata as Prisma.InputJsonObject,
      } });
      for (const [index, roomId] of ids.entries()) {
        await tx.listing_room_mappings.create({ data: {
          channel_listing_id: listing.id, room_id: roomId, mapping_role: "full_occupancy", sort_order: index + 1,
        } });
      }
    }
    await syncDynamicTitlesForRooms(tx, roomIds);
    return inserts.length;
  }, { timeout: 120000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}


// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  console.log("=== seed-listings-sot.ts ===");
  console.log(
    `  Mode: ${opts.apply ? "APPLY" : "CHECK"}${opts.allowCrossBuilding ? " + ALLOW_CROSS_BUILDING" : ""}`,
  );
  console.log(`  Database: ${isAzureDatabase() ? "Azure" : "local"}`);

  assertApplyAllowed(opts.apply, process.env.DATABASE_URL ?? "", process.env.JM_LISTINGS_SOT_AZURE_OK);

  const plan = await buildCheckPlan(opts);
  printCheckPlan(plan);

  const unresolved = plan.resolved.filter((r) => r.unresolvedReason).length;
  if (unresolved > 0) {
    console.log(`\nCHECK: ${unresolved} unresolved mappings. Investigate these mappings.`);
  } else {
    console.log(`\nCHECK: all ${plan.mergedRows.length} rows resolve cleanly; existing mapping conflicts are checked during apply.`);
  }
  if (opts.apply) {
    const created = await applySeed(prisma, plan.mergedRows, opts);
    console.log(`APPLY: created ${created} listings; existing records preserved.`);
  } else {
    console.log("Check makes no changes.");
  }
}

if (require.main === module) main()
  .then(() => prisma.$disconnect())
  .catch((err) => {
    console.error("seed-listings-sot failed:", err);
    process.exitCode = 1;
    return prisma.$disconnect();
  });
