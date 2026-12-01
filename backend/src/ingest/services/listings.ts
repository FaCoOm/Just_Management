import { Prisma } from "@prisma/client";
import { extractListings, parseSourceFile } from "../normalizer";
import { normalizeListingInternalName } from "../../lib/listings-source-of-truth";
import { createEmptyIngestSummary, type IngestSummaryResponse } from "../contracts";
import type { SyncExecutionOptions } from "./sync-options";
import { prisma } from "../../lib/prisma";

export async function processListingSync(
  buffer: Buffer,
  mimeType: string,
  sourceAccount: string,
  isDryRun: boolean,
  sourceFile = "upload",
  options: SyncExecutionOptions = {},
): Promise<IngestSummaryResponse> {
  const summary = createEmptyIngestSummary("listings", isDryRun);
  let rows: Record<string, unknown>[];
  try { rows = parseSourceFile(buffer, mimeType, sourceFile); }
  catch (error) {
    summary.errors.push({ code: "MALFORMED_FILE", message: error instanceof Error ? error.message : "Failed to parse file" });
    return summary;
  }
  const db = options.client ?? prisma;
  const listings = extractListings(rows);
  summary.processed = listings.length;
  if (options.syncRunId) summary.syncRunId = options.syncRunId;
  else if (!isDryRun) {
    const run = await db.sync_runs.create({ data: { source_type: options.sourceType ?? (mimeType === "application/json" ? "json" : "multipart"), source_account: sourceAccount, endpoint: "/api/ingest/listings", is_dry_run: false } });
    summary.syncRunId = run.id;
  }
  const channel = isDryRun ? await db.channels.findUnique({ where: { slug: "airbnb" } })
    : await db.channels.upsert({ where: { slug: "airbnb" }, update: {}, create: { slug: "airbnb", display_name: "Airbnb" } });
  const account = channel ? (isDryRun
    ? await db.external_accounts.findUnique({ where: { channel_id_account_key: { channel_id: channel.id, account_key: sourceAccount } } })
    : await db.external_accounts.upsert({ where: { channel_id_account_key: { channel_id: channel.id, account_key: sourceAccount } }, update: { last_sync_started_at: new Date() }, create: { channel_id: channel.id, account_key: sourceAccount, display_name: sourceAccount } })) : null;
  const createInventory = process.env.M_MANAGEMENT_LISTINGS_CREATE_INVENTORY === "true";
  if (options.sourceType === "extension-json") summary.recordOutcomes = [];
  for (const listing of listings) {
    const before = [summary.created, summary.updated, summary.skipped, summary.deadLetters];
    const work = async (tx: Prisma.TransactionClient) => {
      const matches = account ? await tx.channel_listings.findMany({ where: { external_account_id: account.id,
        ...(listing.providerListingId ? { provider_listing_id: listing.providerListingId } : { title: listing.title }) } }) : [];
      const existing = matches[0];
      let reason = "";
      let code = "UNRESOLVED_LISTING";
      const parsed = normalizeListingInternalName(listing.internalName || "");
      if (matches.length > 1) { reason = "Title-only listing matched multiple existing listings."; code = "AMBIGUOUS_LISTING_MATCH"; }
      if (!listing.title) { reason = "A listing title is required."; code = "MALFORMED_FILE"; }
      if (!existing && !listing.providerListingId) reason = "A provider listing identifier is required to create a listing.";
      if (!existing && parsed.errorCode) { reason = parsed.error || "Invalid internal listing name."; code = parsed.errorCode; }
      const extractedAt = listing.extractedAt ? new Date(listing.extractedAt) : undefined;
      if (extractedAt && !Number.isFinite(extractedAt.getTime())) { reason = "extractedAt must be a valid timestamp."; code = "MALFORMED_FILE"; }
      // Existing mappings belong to management. Only seed mappings for a new listing.
      const rooms: Array<{ id: string }> = [];
      if (!reason && !existing) {
        let property = await tx.properties.findUnique({ where: { slug: parsed.propertySlug! } });
        if (!property && createInventory && !isDryRun) property = await tx.properties.create({ data: { slug: parsed.propertySlug!, name: parsed.propertySlug!.toUpperCase() } });
        if (!property && !(createInventory && isDryRun)) reason = `Property ${parsed.propertySlug} does not exist.`;
        if (property) for (const roomNumber of parsed.roomNumbers) {
          let room = await tx.rooms.findFirst({ where: { property_id: property.id, room_number: roomNumber } });
          if (!room && createInventory && !isDryRun) room = await tx.rooms.create({ data: { property_id: property.id, room_number: roomNumber, room_name: roomNumber } });
          if (!room && !(createInventory && isDryRun)) reason = `Room ${roomNumber} does not exist for ${parsed.propertySlug}.`;
          if (room) rooms.push(room);
        }
      }
      if (reason) {
        if (!isDryRun) await tx.sync_dead_letters.create({ data: { sync_run_id: summary.syncRunId, source_file: sourceFile, source_row_number: listing.sourceRowNumber,
          failure_code: code, failure_reason: reason, normalized_payload: listing.rawPayload as Prisma.InputJsonValue } });
        summary.deadLetters++;
        return;
      }
      if (isDryRun) { if (existing) summary.updated++; else summary.created++; return; }
      if (!account) throw new Error("Source account was not created.");
      const facts = {
        title: listing.title, ...(listing.internalName ? { internal_name: listing.internalName } : {}),
        ...(listing.location ? { location: listing.location } : {}),
        ...(listing.status ? { status: listing.status } : {}), ...(listing.publicUrl ? { public_url: listing.publicUrl } : {}),
        ...(listing.hostEditorUrl ? { host_editor_url: listing.hostEditorUrl } : {}), ...(listing.listingType ? { listing_type: listing.listingType } : {}),
        ...(extractedAt ? { extracted_at: extractedAt } : {}), last_seen_at: new Date(), last_synced_at: new Date(),
        source_metadata: { ...(existing?.source_metadata && typeof existing.source_metadata === "object" && !Array.isArray(existing.source_metadata) ? existing.source_metadata : {}), latest_observation: listing.rawPayload } as Prisma.InputJsonValue,
      };
      const saved = existing ? await tx.channel_listings.update({ where: { id: existing.id }, data: facts })
        : await tx.channel_listings.create({ data: { ...facts, external_account_id: account.id, provider_listing_id: listing.providerListingId! } });
      if (!existing) for (const [index, room] of rooms.entries()) await tx.listing_room_mappings.create({ data: { channel_listing_id: saved.id, room_id: room.id, sort_order: index + 1 } });
      if (existing && existing.title !== listing.title) await tx.channel_listing_aliases.upsert({
        where: { channel_listing_id_alias_value: { channel_listing_id: saved.id, alias_value: existing.title } },
        update: {}, create: { channel_listing_id: saved.id, external_account_id: account.id, alias_value: existing.title, alias_type: "auto" },
      });
      if (existing) summary.updated++; else summary.created++;
    };
    if (options.client || isDryRun) await work(db);
    else await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${sourceAccount}`}, 0))`;
      await work(tx);
    });
    if (summary.recordOutcomes) {
      const after = [summary.created, summary.updated, summary.skipped, summary.deadLetters];
      const changed = after.map((count, index) => count - before[index]);
      if (changed.reduce((sum, count) => sum + count, 0) !== 1 || changed.some(count => count < 0 || count > 1)) throw new Error("Invalid listing outcome");
      summary.recordOutcomes.push({ index: listing.sourceRowNumber - 2, status: (["created", "updated", "skipped", "deadLetter"] as const)[changed.indexOf(1)] });
    }
  }
  if (!isDryRun) await db.sync_runs.update({ where: { id: summary.syncRunId }, data: { status: "completed", finished_at: new Date(), processed_count: summary.processed,
    created_count: summary.created, updated_count: summary.updated, skipped_count: summary.skipped, dead_letter_count: summary.deadLetters } });
  return summary;
}
