import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { Router, type RequestHandler } from "express";
import { normalizeListingInternalName } from "../lib/listings-source-of-truth";
import { lockDynamicTitleMutation, lockDynamicTitleRooms, syncDynamicTitlesForRooms } from "../lib/dynamic-room-titles";
import { requireIngestOperatorSession } from "../sync/auth";
import { extractListings } from "../ingest/normalizer";
import { processListingSync } from "../ingest/services/listings";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mappingSelect = { id: true, room_id: true, mapping_role: true, sort_order: true, notes: true,
  room: { select: { id: true, property_id: true, room_number: true, room_name: true, room_type: true, primary_title_listing_id: true, display_title_override: true,
    type: { select: { dynamic_title_from_ota: true } },
    property: { select: { id: true, name: true, slug: true } } } } } satisfies Prisma.listing_room_mappingsSelect;
type Mapping = Prisma.listing_room_mappingsGetPayload<{ select: typeof mappingSelect }>;
const active = { status: "active", archived_at: null };
const mappingOrder = [{ sort_order: "asc" }, { id: "asc" }] satisfies Prisma.listing_room_mappingsOrderByWithRelationInput[];
function mappingDto(m: Mapping) {
  return { id: m.id, roomId: m.room_id, role: m.mapping_role, sortOrder: m.sort_order, notes: m.notes,
    room: { id: m.room.id, propertyId: m.room.property_id, number: m.room.room_number, name: m.room.room_name, type: m.room.room_type, property: m.room.property,
      dynamicTitleFromOta: m.room.type?.dynamic_title_from_ota ?? false, primaryTitleListingId: m.room.primary_title_listing_id, displayTitleOverride: m.room.display_title_override } };
}
function version(rows: Mapping[]) { return createHash("sha256").update(JSON.stringify(rows)).digest("hex"); }
function aliasDto(a: { id: string; alias_value: string; alias_type: string; status: string }) {
  return { id: a.id, value: a.alias_value, type: a.alias_type, status: a.status };
}
const originGuard = (isAllowedOrigin: (origin: string) => boolean): RequestHandler => (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "HEAD"].includes(req.method)) {
    const origin = req.get("Origin");
    if (!origin || (origin !== `${req.protocol}://${req.get("host")}` && !isAllowedOrigin(origin))) {
      res.status(403).json({ error: "OPERATOR_ORIGIN_DENIED" }); return;
    }
  }
  next();
};
const validId = (s: string) => uuid.test(s);
const listingEndpoints = ["/api/ingest/listings", "/api/sync/v1/ingest/listings"];
const recoverableCodes = ["UNRESOLVED_LISTING", "AMBIGUOUS_LISTING_MATCH", "EMPTY_INTERNAL_NAME", "AMBIGUOUS_PREFIX", "UNKNOWN_PREFIX", "MISSING_ROOM_PART", "CROSS_BUILDING_DRIFT", "ROOM_NOT_IN_SOT"];

export function createOtaOperatorRouter(prisma: PrismaClient, isAllowedOrigin: (origin: string) => boolean) {
  const router = Router();
  const guards = [requireIngestOperatorSession, originGuard(isAllowedOrigin)];
  router.get("/otas/mappings", ...guards, async (_req, res, next) => {
    try {
      const properties = await prisma.properties.findMany({ where: { status: "active" }, select: {
        slug: true, rooms: { where: { is_active: true, archived_at: null }, select: { room_number: true, room_name: true } },
      } });
      const inventory = properties.map(property => ({ slug: property.slug, parserPrefix: property.slug,
        rooms: property.rooms.map(room => ({ roomName: room.room_number, aliases: room.room_name ? [room.room_name] : [] })) }));
      const rows = await prisma.channel_listings.findMany({ orderBy: { id: "asc" }, select: {
        id: true, provider_listing_id: true, title: true, internal_name: true, listing_type: true, status: true,
        public_url: true, host_editor_url: true, last_synced_at: true,
        external_account: { select: { id: true, account_key: true, display_name: true } },
        listing_room_mappings: { where: active, select: mappingSelect, orderBy: mappingOrder },
        channel_listing_aliases: { select: { id: true, alias_value: true, alias_type: true, status: true }, orderBy: { id: "asc" } },
      } });
      res.json({ listings: rows.map(row => ({ id: row.id, providerListingId: row.provider_listing_id, title: row.title,
        internalName: row.internal_name, listingType: row.listing_type, status: row.status, publicUrl: row.public_url,
        hostEditorUrl: row.host_editor_url, lastSyncedAt: row.last_synced_at,
        account: { id: row.external_account.id, key: row.external_account.account_key, name: row.external_account.display_name },
        mappings: row.listing_room_mappings.map(mappingDto), aliases: row.channel_listing_aliases.map(aliasDto),
        mappingVersion: version(row.listing_room_mappings), suggestion: normalizeListingInternalName(row.internal_name || "", { inventory }) })) });
    } catch (error) { next(error); }
  });
  router.put("/channel-listings/:id/mappings", ...guards, async (req, res, next) => {
    const { id } = req.params; const body: unknown = req.body;
    if (!validId(id) || !body || typeof body !== "object" || Array.isArray(body)) { res.status(400).json({ error: "INVALID_MAPPING" }); return; }
    const { mappingVersion, mappings } = body as Record<string, unknown>;
    if (typeof mappingVersion !== "string" || !/^[a-f0-9]{64}$/.test(mappingVersion) || !Array.isArray(mappings) || mappings.length > 100 ||
      !mappings.every(m => m && typeof m === "object" && !Array.isArray(m) && typeof m.roomId === "string" && validId(m.roomId) &&
        ["full_occupancy", "composite"].includes(m.role) && (m.notes === undefined || (typeof m.notes === "string" && m.notes.length <= 1000))) ||
      new Set(mappings.map(m => m.roomId)).size !== mappings.length) { res.status(400).json({ error: "INVALID_MAPPING" }); return; }
    try {
      const result = await prisma.$transaction(async tx => {
        await lockDynamicTitleMutation(tx);
        const listing = await tx.channel_listings.findUnique({ where: { id }, select: { id: true } });
        if (!listing) return { error: "LISTING_NOT_FOUND" } as const;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ota-mapping:${listing.id}`}, 0))`;
        const current = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: id, ...active }, select: mappingSelect, orderBy: mappingOrder });
        if (version(current) !== mappingVersion) return { error: "MAPPING_CONFLICT" } as const;
        const affectedRooms = [...new Set([...current.map(m => m.room_id), ...mappings.map(m => m.roomId)])];
        await lockDynamicTitleRooms(tx, affectedRooms);
        const rooms = await tx.rooms.count({ where: { id: { in: mappings.map(m => m.roomId) }, is_active: true, archived_at: null, property: { status: "active" } } });
        if (rooms !== mappings.length) return { error: "ROOM_NOT_FOUND" } as const;
        await tx.listing_room_mappings.updateMany({ where: { channel_listing_id: id, ...active }, data: { status: "archived", archived_at: new Date() } });
        for (const [index, m] of mappings.entries()) {
          const data = { status: "active", archived_at: null, sort_order: index + 1, notes: m.notes ?? "" };
          await tx.listing_room_mappings.upsert({ where: { listing_room_mappings_clr_unique: { channel_listing_id: id, room_id: m.roomId, mapping_role: m.role } },
            create: { channel_listing_id: id, room_id: m.roomId, mapping_role: m.role, ...data }, update: data });
        }
        await syncDynamicTitlesForRooms(tx, affectedRooms);
        const updated = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: id, ...active }, select: mappingSelect, orderBy: mappingOrder });
        return { mappings: updated.map(mappingDto), mappingVersion: version(updated) };
      });
      if ("error" in result) { res.status(result.error === "MAPPING_CONFLICT" ? 409 : 404).json(result); return; }
      res.json(result);
    } catch (error) { next(error); }
  });
  router.post("/channel-listings/:id/aliases", ...guards, async (req, res, next) => {
    const { id } = req.params; const value: unknown = req.body?.value;
    if (!validId(id) || typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > 500) { res.status(400).json({ error: "INVALID_ALIAS" }); return; }
    try {
      const listing = await prisma.channel_listings.findUnique({ where: { id }, select: { external_account_id: true } });
      if (!listing) { res.status(404).json({ error: "LISTING_NOT_FOUND" }); return; }
      const alias = await prisma.channel_listing_aliases.upsert({ where: { channel_listing_id_alias_value: { channel_listing_id: id, alias_value: value } },
        create: { channel_listing_id: id, external_account_id: listing.external_account_id, alias_value: value, alias_type: "manual" }, update: { status: "active", archived_at: null } });
      res.status(201).json({ alias: aliasDto(alias) });
    } catch (error) { next(error); }
  });
  router.patch("/channel-listings/:id/aliases/:aliasId", ...guards, async (req, res, next) => {
    const { id, aliasId } = req.params; const status: unknown = req.body?.status;
    if (!validId(id) || !validId(aliasId) || (status !== "active" && status !== "archived")) { res.status(400).json({ error: "INVALID_ALIAS" }); return; }
    try {
      const result = await prisma.channel_listing_aliases.updateMany({ where: { id: aliasId, channel_listing_id: id }, data: { status, archived_at: status === "archived" ? new Date() : null } });
      if (!result.count) { res.status(404).json({ error: "ALIAS_NOT_FOUND" }); return; }
      const alias = await prisma.channel_listing_aliases.findUniqueOrThrow({ where: { id: aliasId } });
      res.json({ alias: aliasDto(alias) });
    } catch (error) { next(error); }
  });
  router.get("/sync-runs", ...guards, async (_req, res, next) => {
    try {
      const rows = await prisma.sync_runs.findMany({ orderBy: { started_at: "desc" }, take: 200, select: { id: true, source_type: true, source_account: true, endpoint: true, is_dry_run: true, status: true, processed_count: true, created_count: true, updated_count: true, skipped_count: true, dead_letter_count: true, started_at: true, finished_at: true } });
      res.json({ runs: rows });
    } catch (error) { next(error); }
  });
  router.get("/sync-runs/:id/dead-letters", ...guards, async (req, res, next) => {
    if (!validId(req.params.id)) { res.status(400).json({ error: "INVALID_SYNC_RUN" }); return; }
    try {
      const run = await prisma.sync_runs.findUnique({ where: { id: req.params.id }, select: { id: true, endpoint: true, source_account: true } });
      if (!run) { res.status(404).json({ error: "SYNC_RUN_NOT_FOUND" }); return; }
      const deadLetters = await prisma.sync_dead_letters.findMany({ where: { sync_run_id: run.id }, orderBy: { created_at: "asc" }, take: 500,
        select: { id: true, failure_code: true, source_row_number: true, created_at: true, resolved_at: true, resolution_sync_run_id: true } });
      res.json({ deadLetters: deadLetters.map(letter => ({ ...letter, resolvable: !letter.resolved_at && !!run.source_account && listingEndpoints.includes(run.endpoint) && recoverableCodes.includes(letter.failure_code) })) });
    } catch (error) { next(error); }
  });
  router.post("/sync-dead-letters/:id/:action", ...guards, async (req, res, next) => {
    const { id, action } = req.params;
    const listingId: unknown = req.body?.listingId;
    if (!validId(id) || !["prepare", "retry"].includes(action) || (action === "retry" && (typeof listingId !== "string" || !validId(listingId)))) {
      res.status(400).json({ error: "INVALID_RECOVERY" }); return;
    }
    try {
      const result = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dead-letter-recovery:${id.toLowerCase()}`}, 0))`;
        const letter = await tx.sync_dead_letters.findUnique({ where: { id }, select: {
          id: true, sync_run_id: true, source_row_number: true, created_at: true, failure_code: true, normalized_payload: true,
          resolved_at: true, resolution_sync_run_id: true, resolution_listing_id: true, sync_run: { select: { endpoint: true, source_account: true } },
        } });
        if (letter?.resolved_at) {
          if (action === "retry" && letter.resolution_listing_id === (listingId as string).toLowerCase() && letter.resolution_sync_run_id) return { syncRunId: letter.resolution_sync_run_id, updated: 1 };
          return { error: "RECOVERY_ALREADY_RESOLVED" } as const;
        }
        if (!letter || !letter.sync_run.source_account || !listingEndpoints.includes(letter.sync_run.endpoint) || !recoverableCodes.includes(letter.failure_code) ||
            !letter.normalized_payload || typeof letter.normalized_payload !== "object" || Array.isArray(letter.normalized_payload)) return { error: "RECOVERY_NOT_AVAILABLE" } as const;
        const row = letter.normalized_payload as Record<string, unknown>;
        const listing = extractListings([row])[0];
        if (!listing.providerListingId || !listing.title || (listing.extractedAt && !Number.isFinite(new Date(listing.extractedAt).getTime()))) return { error: "RECOVERY_NOT_AVAILABLE" } as const;
        // Capture clocks must be trustworthy and comparable across observations;
        // database insertion time cannot establish which capture is newer.
        const observedAt = listing.extractedAt ? new Date(listing.extractedAt) : null;
        if (!observedAt) return { error: "RECOVERY_NOT_AVAILABLE" } as const;
        const accountKey = letter.sync_run.source_account;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${accountKey}`}, 0))`;
        let superseded = false;
        let afterId: string | undefined;
        let scanned = 0;
        do {
          const observations = await tx.sync_dead_letters.findMany({ where: {
            failure_code: { in: [...recoverableCodes, "MALFORMED_FILE"] },
            sync_run: { source_account: accountKey, endpoint: { in: listingEndpoints } },
            ...(afterId ? { id: { gt: afterId } } : {}) },
            orderBy: { id: "asc" }, take: 200, select: { id: true, normalized_payload: true } });
          for (const candidate of observations) {
            if (candidate.id === letter.id) continue;
            const payload = candidate.normalized_payload;
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) { superseded = true; break; }
            const candidateListing = extractListings([payload as Record<string, unknown>])[0];
            if (candidateListing.providerListingId && candidateListing.providerListingId !== listing.providerListingId) continue;
            const candidateObservedAt = candidateListing.extractedAt ? new Date(candidateListing.extractedAt) : null;
            if (!candidateObservedAt || !Number.isFinite(candidateObservedAt.getTime()) || candidateObservedAt >= observedAt) { superseded = true; break; }
          }
          scanned += observations.length;
          afterId = observations.length === 200 ? observations[observations.length - 1].id : undefined;
          if (!superseded && afterId && scanned >= 1000) {
            const extra = await tx.sync_dead_letters.findMany({ where: {
              failure_code: { in: [...recoverableCodes, "MALFORMED_FILE"] },
              sync_run: { source_account: accountKey, endpoint: { in: listingEndpoints } }, id: { gt: afterId } },
              orderBy: { id: "asc" }, take: 1, select: { id: true } });
            if (extra.length) return { error: "RECOVERY_FRESHNESS_LIMIT" } as const;
            afterId = undefined;
          }
        } while (!superseded && afterId);
        if (superseded) return { error: "RECOVERY_SUPERSEDED" } as const;
        await lockDynamicTitleMutation(tx);
        const account = await tx.external_accounts.findFirst({ where: { account_key: accountKey, channel: { slug: "airbnb" } }, select: { id: true } });
        if (!account) return { error: "RECOVERY_NOT_AVAILABLE" } as const;
        let target = await tx.channel_listings.findUnique({ where: { provider_listing_id: listing.providerListingId }, select: { id: true, external_account_id: true, last_synced_at: true } });
        if (target && target.external_account_id !== account.id) return { error: "RECOVERY_CONFLICT" } as const;
        if (target?.last_synced_at) return { error: "RECOVERY_CONFLICT" } as const;
        if (action === "prepare") {
          if (!target) target = await tx.channel_listings.create({ data: { external_account_id: account.id, provider_listing_id: listing.providerListingId,
            title: listing.title, internal_name: listing.internalName, source_metadata: { pending_operator_mapping: true } }, select: { id: true, external_account_id: true, last_synced_at: true } });
          return { listingId: target.id };
        }
        if (!target || target.id !== (listingId as string).toLowerCase()) return { error: "RECOVERY_CONFLICT" } as const;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ota-mapping:${target.id}`}, 0))`;
        const mappings = await tx.listing_room_mappings.findMany({ where: { channel_listing_id: target.id, ...active }, select: { room_id: true } });
        if (!mappings.length) return { error: "MAPPING_REQUIRED" } as const;
        await lockDynamicTitleRooms(tx, mappings.map(mapping => mapping.room_id));
        const rooms = await tx.rooms.count({ where: { id: { in: mappings.map(mapping => mapping.room_id) }, is_active: true, archived_at: null, property: { status: "active" } } });
        if (rooms !== mappings.length) return { error: "MAPPING_REQUIRED" } as const;
        const summary = await processListingSync(Buffer.from(JSON.stringify([row])), "application/json", accountKey, false, "operator-retry", { client: tx });
        if (summary.updated !== 1 || summary.deadLetters || summary.errors.length) throw new Error("Listing recovery failed");
        await tx.sync_dead_letters.update({ where: { id }, data: { resolved_at: new Date(), resolution_sync_run_id: summary.syncRunId, resolution_listing_id: target.id } });
        return { syncRunId: summary.syncRunId, updated: summary.updated };
      }, { maxWait: 30_000, timeout: 60_000 });
      if ("error" in result) { res.status(result.error === "RECOVERY_NOT_AVAILABLE" ? 404 : 409).json(result); return; }
      res.json(result);
    } catch (error) { next(error); }
  });
  return router;
}
