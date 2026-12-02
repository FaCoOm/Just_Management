import { Prisma } from "@prisma/client";
import { extractListings, parseSourceFile } from "../normalizer";
import { normalizeListingInternalName } from "../../lib/listings-source-of-truth";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForListing } from "../../lib/dynamic-room-titles";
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
  // Caller-owned transactions may span the entire batch; acquire before any
  // listing work and retain the lock until the caller commits or rolls back.
  if (options.client && !isDryRun) await lockDynamicTitleMutation(options.client);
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
  if (options.sourceType === "extension-json") summary.recordOutcomes = [];
  for (const listing of listings) {
    const before = [summary.created, summary.updated, summary.skipped, summary.deadLetters];
    const work = async (tx: Prisma.TransactionClient) => {
      if (!options.client && !isDryRun) await lockDynamicTitleMutation(tx);
      const matches = account ? await tx.channel_listings.findMany({ where: { external_account_id: account.id,
        ...(listing.providerListingId ? { provider_listing_id: listing.providerListingId } : { title: listing.title }) } }) : [];
      const existing = matches[0];
      let reason = "";
      let code = "UNRESOLVED_LISTING";
      if (matches.length > 1) { reason = "Title-only listing matched multiple existing listings."; code = "AMBIGUOUS_LISTING_MATCH"; }
      if (!listing.title) { reason = "A listing title is required."; code = "MALFORMED_FILE"; }
      if (!existing && !listing.providerListingId) reason = "A provider listing identifier is required to create a listing.";
      if (!reason && existing && !existing.last_synced_at && existing.source_metadata && typeof existing.source_metadata === "object" && !Array.isArray(existing.source_metadata) && existing.source_metadata.pending_operator_mapping === true) {
        if (!isDryRun) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ota-mapping:${existing.id}`}, 0))`;
        const mappings = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: existing.id, status: "active", archived_at: null }, select: { room_id: true } });
        if (!isDryRun) await lockDynamicTitleRooms(tx, mappings.map(mapping => mapping.room_id));
        const activeRooms = await tx.rooms.count({ where: { id: { in: mappings.map(mapping => mapping.room_id) }, is_active: true, archived_at: null, property: { status: "active" } } });
        if (!mappings.length || activeRooms !== mappings.length) reason = "Operator mapping is required before retrying this listing.";
      }
      const extractedAt = listing.extractedAt ? new Date(listing.extractedAt) : undefined;
      if (extractedAt && !Number.isFinite(extractedAt.getTime())) { reason = "extractedAt must be a valid timestamp."; code = "MALFORMED_FILE"; }
      // Existing mappings belong to management. Only seed mappings for a new listing.
      const rooms: Array<{ id: string }> = [];
      if (!reason && !existing) {
        const properties = await tx.properties.findMany({ where: { status: "active" }, select: {
          slug: true, rooms: { where: { is_active: true, archived_at: null }, select: { id: true, room_number: true, room_name: true } },
        } });
        const inventory = properties.map((property) => ({ slug: property.slug, parserPrefix: property.slug, rooms: property.rooms.map((room) => ({
          roomName: room.room_number, aliases: room.room_name ? [room.room_name] : [],
        })) }));
        const parsed = normalizeListingInternalName(listing.internalName || "", { inventory });
        if (parsed.errorCode) { reason = parsed.error || "Invalid internal listing name."; code = parsed.errorCode; }
        else {
          const property = properties.find((candidate) => candidate.slug === parsed.propertySlug)!;
          for (const roomNumber of parsed.roomNumbers) {
            const candidates = property.rooms.filter((room) => room.room_number === roomNumber);
            if (candidates.length !== 1) { reason = `Room ${roomNumber} is not unique for ${parsed.propertySlug}.`; code = "AMBIGUOUS_LISTING_MATCH"; break; }
            rooms.push(candidates[0]);
          }
        }
      }
      if (!reason && !existing && !isDryRun) {
        const ids = rooms.map((room) => room.id);
        await lockDynamicTitleRooms(tx, ids);
        const activeRooms = await tx.rooms.findMany({ where: { id: { in: ids }, is_active: true, archived_at: null, property: { status: "active" } }, select: { id: true } });
        if (activeRooms.length !== ids.length) {
          reason = "A resolved room or property is no longer active.";
          code = "UNRESOLVED_LISTING";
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
      if (existing) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ota-mapping:${existing.id}`}, 0))`;
        const mappings = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: existing.id, status: "active", archived_at: null }, select: { room_id: true } });
        await lockDynamicTitleRooms(tx, mappings.map((mapping) => mapping.room_id));
      }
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
      await syncDynamicTitlesForListing(tx, saved.id);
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
