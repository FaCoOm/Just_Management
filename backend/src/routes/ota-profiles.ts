import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { Router } from "express";
import { requireIngestOperatorSession } from "../sync/auth";

// Mounted at /api. Browser write-back uses the existing /api/operator/browser-approvals
// endpoint; saving a profile here never applies an Airbnb change.
const descriptionKeys = ["listingDescription", "yourProperty", "guestAccess", "interactionWithGuests", "otherDetailsToNote"] as const;
const arrivalKeys = ["checkinMethod", "checkinInstructions", "directions", "houseManual", "checkoutTime", "checkoutInstructions"] as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function pagination(query: Record<string, unknown>): { limit: number; offset: number } | null {
  const parse = (value: unknown, fallback: number, min: number, max: number): number | null => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
  };
  const limit = parse(query.limit, 500, 1, 500);
  const offset = parse(query.offset, 0, 0, 2147483647);
  return limit === null || offset === null || offset + limit > 2147483647 ? null : { limit, offset };
}
function strings(value: unknown, keys: readonly string[]): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(keys.filter(key => typeof value[key] === "string").map(key => [key, value[key] as string]));
}
function validStrings(value: unknown, keys: readonly string[]): boolean {
  return isObject(value) && Object.keys(value).every(key => keys.includes(key) && typeof value[key] === "string");
}
const select = { id: true, external_account_id: true, channel_listing_id: true, provider_listing_id: true, profile_key: true, scope: true,
  scraped_section: true, main_title: true, internal_name: true, max_guests: true, descriptions: true, amenities: true, arrival_guide: true,
  content_hash: true, source_updated_at: true, last_synced_at: true, external_account: { select: { account_key: true } } } as const;
type Row = Prisma.ota_listing_profilesGetPayload<{ select: typeof select }>;
function content(row: Row) {
  return { mainTitle: row.main_title, internalName: row.internal_name, maxGuests: row.max_guests,
    descriptions: strings(row.descriptions, descriptionKeys), amenities: Array.isArray(row.amenities) ? row.amenities.filter((v): v is string => typeof v === "string") : [],
    arrivalGuide: strings(row.arrival_guide, arrivalKeys) };
}
function dto(row: Row) {
  return { id: row.id, sourceAccount: row.external_account.account_key, channelListingId: row.channel_listing_id, providerListingId: row.provider_listing_id,
    profileKey: row.profile_key, scope: row.scope, scrapedSection: row.scraped_section, ...content(row), contentHash: row.content_hash,
    sourceUpdatedAt: row.source_updated_at, lastSyncedAt: row.last_synced_at };
}
// Revisions written by ingestion use a different snapshot shape. Only explicitly
// allowlisted content is returned, never raw JSON or future credential fields.
function snapshot(value: unknown) {
  const v = isObject(value) ? value : {};
  const title = isObject(v.titleSection) ? v.titleSection : v;
  return { mainTitle: typeof title.mainTitle === "string" ? title.mainTitle : null, internalName: typeof title.internalName === "string" ? title.internalName : null,
    maxGuests: Number.isInteger(v.maxGuests) ? v.maxGuests : null, descriptions: strings(v.descriptions, descriptionKeys),
    amenities: Array.isArray(v.amenities) ? v.amenities.filter((x): x is string => typeof x === "string") : [], arrivalGuide: strings(v.arrivalGuide, arrivalKeys) };
}

export function createOtaProfilesRouter(db: PrismaClient, isAllowedOrigin: (origin: string) => boolean) {
  const router = Router();
  router.use("/otas/profiles", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireIngestOperatorSession);
  router.get("/otas/profiles", async (req, res, next) => {
    const page = pagination(req.query);
    if (!page) { res.status(400).json({ error: "INVALID_PAGINATION" }); return; }
    try { const rows = await db.ota_listing_profiles.findMany({ where: { archived_at: null }, select, orderBy: { id: "asc" }, skip: page.offset, take: page.limit + 1 });
      res.json({ schemaVersion: 1, profiles: rows.slice(0, page.limit).map(dto), nextOffset: rows.length > page.limit ? page.offset + page.limit : null }); } catch (error) { next(error); }
  });
  router.get("/otas/profiles/:id", async (req, res, next) => {
    if (!uuid.test(req.params.id)) { res.status(400).json({ error: "INVALID_PROFILE_ID" }); return; }
    try { const row = await db.ota_listing_profiles.findFirst({ where: { id: req.params.id, archived_at: null }, select });
      if (!row) { res.status(404).json({ error: "PROFILE_NOT_FOUND" }); return; } res.json({ schemaVersion: 1, profile: dto(row) }); } catch (error) { next(error); }
  });
  router.get("/otas/profiles/:id/revisions", async (req, res, next) => {
    if (!uuid.test(req.params.id)) { res.status(400).json({ error: "INVALID_PROFILE_ID" }); return; }
    const page = pagination(req.query);
    if (!page) { res.status(400).json({ error: "INVALID_PAGINATION" }); return; }
    try {
      const profile = await db.ota_listing_profiles.findFirst({ where: { id: req.params.id, archived_at: null }, select: { id: true } });
      if (!profile) { res.status(404).json({ error: "PROFILE_NOT_FOUND" }); return; }
      const rows = await db.ota_listing_profile_revisions.findMany({ where: { profile_id: profile.id }, orderBy: [{ created_at: "desc" }, { id: "desc" }], skip: page.offset, take: page.limit + 1,
        select: { id: true, source: true, snapshot: true, content_hash: true, created_by: true, created_at: true } });
      res.json({ schemaVersion: 1, revisions: rows.slice(0, page.limit).map(row => ({ id: row.id, source: row.source, snapshot: snapshot(row.snapshot), contentHash: row.content_hash, createdBy: row.created_by, createdAt: row.created_at })), nextOffset: rows.length > page.limit ? page.offset + page.limit : null });
    } catch (error) { next(error); }
  });
  router.put("/otas/profiles/:id", async (req, res, next) => {
    const origin = req.get("Origin");
    if (!origin || (origin !== `${req.protocol}://${req.get("host")}` && !isAllowedOrigin(origin))) { res.status(403).json({ error: "OPERATOR_ORIGIN_DENIED" }); return; }
    if (!uuid.test(req.params.id)) { res.status(400).json({ error: "INVALID_PROFILE_ID" }); return; }
    const b: unknown = req.body;
    if (!isObject(b) || Object.keys(b).some(k => !["contentHash", "mainTitle", "internalName", "maxGuests", "descriptions", "amenities", "arrivalGuide"].includes(k))
      || typeof b.contentHash !== "string" || !/^[a-f0-9]{64}$/i.test(b.contentHash)
      || !(b.mainTitle === null || typeof b.mainTitle === "string") || !(b.internalName === null || typeof b.internalName === "string")
      || !(b.maxGuests === null || (Number.isInteger(b.maxGuests) && Number(b.maxGuests) >= 0 && Number(b.maxGuests) <= 2147483647))
      || !validStrings(b.descriptions, descriptionKeys) || !validStrings(b.arrivalGuide, arrivalKeys)
      || !Array.isArray(b.amenities) || !b.amenities.every(v => typeof v === "string")) { res.status(400).json({ error: "INVALID_PROFILE_EDIT" }); return; }
    try {
      const result = await db.$transaction(async tx => {
        const first = await tx.ota_listing_profiles.findFirst({ where: { id: req.params.id, archived_at: null }, select });
        if (!first) return "missing" as const;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${first.external_account.account_key}`}, 0))`;
        const current = await tx.ota_listing_profiles.findFirst({ where: { id: req.params.id, archived_at: null }, select });
        if (!current) return "missing" as const;
        if (current.content_hash !== b.contentHash) return "conflict" as const;
        const revised = { mainTitle: b.mainTitle as string | null, internalName: b.internalName as string | null, maxGuests: b.maxGuests as number | null,
          descriptions: strings(b.descriptions, descriptionKeys), amenities: b.amenities as string[], arrivalGuide: strings(b.arrivalGuide, arrivalKeys) };
        if (JSON.stringify(content(current)) === JSON.stringify(revised)) return current;
        const hash = createHash("sha256").update(JSON.stringify(revised)).digest("hex");
        const saved = await tx.ota_listing_profiles.update({ where: { id: current.id }, select, data: { main_title: revised.mainTitle, internal_name: revised.internalName,
          max_guests: revised.maxGuests, descriptions: revised.descriptions, amenities: revised.amenities, arrival_guide: revised.arrivalGuide, content_hash: hash } });
        await tx.ota_listing_profile_revisions.create({ data: { profile_id: current.id, source: "operator_edit", snapshot: revised as Prisma.InputJsonValue, content_hash: hash } });
        return saved;
      });
      if (result === "missing") { res.status(404).json({ error: "PROFILE_NOT_FOUND" }); return; }
      if (result === "conflict") { res.status(409).json({ error: "PROFILE_EDIT_CONFLICT" }); return; }
      res.json({ schemaVersion: 1, profile: dto(result) });
    } catch (error) { next(error); }
  });
  return router;
}
