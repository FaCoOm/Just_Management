import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { NextFunction, Request, Response, Router } from "express";
import { requireSyncAccount, requireSyncScope, type SyncCredential } from "./auth";

const endpoint = "/api/sync/v1/ingest/listing-profiles";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const profileFields = ["profileKey", "providerListingId", "scope", "scrapedSection", "sourceUpdatedAt", "contentHash", "titleSection", "maxGuests", "descriptions", "amenities", "arrivalGuide", "credentials"];
const descriptionFields = ["listingDescription", "yourProperty", "guestAccess", "interactionWithGuests", "otherDetailsToNote"];
const arrivalFields = ["checkinMethod", "checkinInstructions", "directions", "houseManual", "checkoutTime", "checkoutInstructions"];
const sensitiveFields = new Set(["keydetails", "wifissid", "wifipass"]);

type ObjectValue = Record<string, unknown>;
type Profile = {
  profileKey: string; scope: string; contentHash: string; providerListingId?: string | null;
  scrapedSection?: string | null; sourceUpdatedAt?: string | null;
  titleSection?: { mainTitle?: string | null; internalName?: string | null } | null;
  maxGuests?: number | null; descriptions?: Record<string, string> | null;
  amenities?: string[] | null; arrivalGuide?: Record<string, string> | null;
  credentials?: Record<string, string | null>;
};
type Content = { mainTitle: string | null; internalName: string | null; maxGuests: number | null;
  descriptions: Record<string, string>; amenities: string[]; arrivalGuide: Record<string, string> };
type Input = { schemaVersion: 1; profileMergeVersion: 1; sourceAccount: string; dryRun: boolean; includeSensitive?: boolean; profiles: Profile[] };

const credentialFields = ["keyDetails", "wifiSsid", "wifiPass"];
function encryptionKeys(): Buffer[] | null {
  const key = process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) return null;
  try {
    const previous: unknown = JSON.parse(process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS ?? "[]");
    if (!Array.isArray(previous) || !previous.every(item => typeof item === "string" && /^[a-f0-9]{64}$/i.test(item))) return null;
    return [key, ...previous].map(item => Buffer.from(item, "hex"));
  } catch { return null; }
}
function encryptCredentials(value: Record<string, string | null>, key: Buffer, profileId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(profileId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
}
function decryptCredentials(value: string, keys: Buffer[], profileId: string): Record<string, string | null> {
  const [version, iv, tag, ciphertext] = value.split(":");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Invalid encrypted profile credentials");
  for (const key of keys) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
      decipher.setAAD(Buffer.from(profileId));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8"));
    } catch { /* Try the next retained key; never return unauthenticated data. */ }
  }
  throw new Error("Unable to decrypt profile credentials with configured keys");
}

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function containsSensitive(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSensitive);
  return object(value) && Object.entries(value).some(([key, child]) => sensitiveFields.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase()) || containsSensitive(child));
}
function only(value: ObjectValue, keys: string[]): boolean { return Object.keys(value).every(key => keys.includes(key)); }
function optionalString(value: unknown): value is string | null | undefined { return value == null || typeof value === "string"; }
function stringFields(value: unknown, keys: string[]): value is Record<string, string> {
  return object(value) && only(value, keys) && Object.values(value).every(item => typeof item === "string");
}
function orderedFields(value: Record<string, string>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function parse(body: unknown): Input | "PROFILE_HASH_MISMATCH" | null {
  if (!object(body) || !only(body, ["schemaVersion", "profileMergeVersion", "sourceAccount", "dryRun", "includeSensitive", "profiles"]) || body.schemaVersion !== 1 || body.profileMergeVersion !== 1
    || typeof body.sourceAccount !== "string" || !body.sourceAccount.trim() || body.sourceAccount.trim() !== body.sourceAccount
    || typeof body.dryRun !== "boolean" || (body.includeSensitive !== undefined && typeof body.includeSensitive !== "boolean") || !Array.isArray(body.profiles)) return null;
  const profiles: Profile[] = [];
  const seen = new Set<string>();
  for (const row of body.profiles) {
    if (!object(row) || !only(row, profileFields) || typeof row.profileKey !== "string" || !row.profileKey.trim()
      || row.profileKey !== row.profileKey.trim() || seen.has(row.profileKey) || !["full", "space", "arrival"].includes(row.scope as string)
      || (row.providerListingId != null && (typeof row.providerListingId !== "string" || !/^\d+$/.test(row.providerListingId)))
      || !optionalString(row.scrapedSection) || !optionalString(row.sourceUpdatedAt)
      || (row.sourceUpdatedAt != null && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.sourceUpdatedAt) || !Number.isFinite(Date.parse(row.sourceUpdatedAt))))
      || typeof row.contentHash !== "string" || !/^[a-f0-9]{64}$/i.test(row.contentHash)
      || (row.titleSection != null && (!object(row.titleSection) || !only(row.titleSection, ["mainTitle", "internalName"]) || !optionalString(row.titleSection.mainTitle) || !optionalString(row.titleSection.internalName)))
      || (row.maxGuests != null && (!Number.isInteger(row.maxGuests) || (row.maxGuests as number) < 0 || (row.maxGuests as number) > 2147483647))
      || (row.descriptions != null && !stringFields(row.descriptions, descriptionFields))
      || (row.amenities != null && (!Array.isArray(row.amenities) || !row.amenities.every(value => typeof value === "string")))
      || (row.arrivalGuide != null && !stringFields(row.arrivalGuide, arrivalFields))
      || (row.credentials !== undefined && (!body.includeSensitive || !object(row.credentials) || !only(row.credentials, credentialFields) || !Object.values(row.credentials).every(optionalString)))) return null;
    const { contentHash, sourceUpdatedAt: _timestamp, credentials: _credentials, ...capture } = row;
    if (containsSensitive(capture)) return null;
    const expectedHash = createHash("sha256").update(stable(capture)).digest("hex");
    if (contentHash.toLowerCase() !== expectedHash) return "PROFILE_HASH_MISMATCH";
    seen.add(row.profileKey);
    profiles.push({ ...row, contentHash: contentHash.toLowerCase(),
      ...(row.sourceUpdatedAt ? { sourceUpdatedAt: new Date(row.sourceUpdatedAt as string).toISOString() } : {}) } as Profile);
  }
  return { schemaVersion: 1, profileMergeVersion: 1, sourceAccount: body.sourceAccount, dryRun: body.dryRun, ...(body.includeSensitive !== undefined ? { includeSensitive: body.includeSensitive as boolean } : {}), profiles };
}

type Client = Prisma.TransactionClient;
async function ingest(db: Client, input: Input, keys: Buffer[] | null) {
  const channel = input.dryRun ? await db.channels.findUnique({ where: { slug: "airbnb" } })
    : await db.channels.upsert({ where: { slug: "airbnb" }, update: {}, create: { slug: "airbnb", display_name: "Airbnb" } });
  const account = channel ? (input.dryRun
    ? await db.external_accounts.findUnique({ where: { channel_id_account_key: { channel_id: channel.id, account_key: input.sourceAccount } } })
    : await db.external_accounts.upsert({ where: { channel_id_account_key: { channel_id: channel.id, account_key: input.sourceAccount } }, update: {}, create: { channel_id: channel.id, account_key: input.sourceAccount, display_name: input.sourceAccount } })) : null;
  const result = { schemaVersion: 1, profileMergeVersion: 1, dryRun: input.dryRun, processed: input.profiles.length, created: 0, updated: 0, unchanged: 0,
    recordOutcomes: [] as Array<{ index: number; status: string; linked: boolean }> };
  for (const [index, profile] of input.profiles.entries()) {
    const existing = account ? await db.ota_listing_profiles.findUnique({ where: { external_account_id_profile_key: { external_account_id: account.id, profile_key: profile.profileKey } } }) : null;
    const providerListingId = profile.providerListingId === undefined ? existing?.provider_listing_id ?? null : profile.providerListingId;
    const listing = account && providerListingId ? await db.channel_listings.findUnique({ where: { external_account_id_provider_listing_id: { external_account_id: account.id, provider_listing_id: providerListingId } }, select: { id: true } }) : null;
    const previous: Content | null = existing ? { mainTitle: existing.main_title, internalName: existing.internal_name, maxGuests: existing.max_guests,
      descriptions: existing.descriptions as Record<string, string>, amenities: existing.amenities as string[], arrivalGuide: existing.arrival_guide as Record<string, string> } : null;
    // Omission means unobserved; explicit null clears a section, and an empty array clears amenities.
    const content: Content = {
      mainTitle: profile.titleSection === null ? null : profile.titleSection?.mainTitle !== undefined ? profile.titleSection.mainTitle : previous?.mainTitle ?? null,
      internalName: profile.titleSection === null ? null : profile.titleSection?.internalName !== undefined ? profile.titleSection.internalName : previous?.internalName ?? null,
      maxGuests: profile.maxGuests !== undefined ? profile.maxGuests : previous?.maxGuests ?? null,
      descriptions: orderedFields(profile.descriptions === null ? {} : { ...previous?.descriptions, ...profile.descriptions }, descriptionFields),
      amenities: profile.amenities !== undefined ? profile.amenities ?? [] : previous?.amenities ?? [],
      arrivalGuide: orderedFields(profile.arrivalGuide === null ? {} : { ...previous?.arrivalGuide, ...profile.arrivalGuide }, arrivalFields),
    };
    // Match the operator edit contract: ordered content fields serialized with JSON.stringify.
    const contentHash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    const changed = !previous || stable(previous) !== stable(content);
    const providedCredentials = profile.credentials && Object.keys(profile.credentials).length ? profile.credentials : null;
    const oldCredentials = providedCredentials && existing && keys ? await db.ota_profile_credentials.findUnique({ where: { profile_id: existing.id } }) : null;
    const previousCredentials = oldCredentials && keys && existing ? decryptCredentials(oldCredentials.ciphertext, keys, existing.id) : {};
    const mergedCredentials = providedCredentials ? { ...previousCredentials, ...providedCredentials } : null;
    const credentialsChanged = mergedCredentials !== null && stable(previousCredentials) !== stable(mergedCredentials);
    const status = !existing ? "created" : changed || credentialsChanged || existing.provider_listing_id !== providerListingId || existing.channel_listing_id !== (listing?.id ?? null) || existing.archived_at ? "updated" : "unchanged";
    result[status]++;
    result.recordOutcomes.push({ index, status, linked: !!listing });
    if (!input.dryRun && account) {
      const data = { channel_listing_id: listing?.id ?? null, provider_listing_id: providerListingId, scope: profile.scope,
        scraped_section: profile.scrapedSection !== undefined ? profile.scrapedSection : existing?.scraped_section ?? null,
        main_title: content.mainTitle, internal_name: content.internalName, max_guests: content.maxGuests,
        descriptions: content.descriptions as Prisma.InputJsonValue, amenities: content.amenities as Prisma.InputJsonValue,
        arrival_guide: content.arrivalGuide as Prisma.InputJsonValue, content_hash: contentHash,
        source_updated_at: profile.sourceUpdatedAt !== undefined ? profile.sourceUpdatedAt ? new Date(profile.sourceUpdatedAt) : null : existing?.source_updated_at ?? null,
        last_synced_at: new Date(), archived_at: null };
      const saved = existing ? await db.ota_listing_profiles.update({ where: { id: existing.id }, data })
        : await db.ota_listing_profiles.create({ data: { ...data, external_account_id: account.id, profile_key: profile.profileKey } });
      if (changed) await db.ota_listing_profile_revisions.create({ data: { profile_id: saved.id, source: "extension_sync", snapshot: content as Prisma.InputJsonValue, content_hash: contentHash } });
      if (mergedCredentials && keys && credentialsChanged) {
        const ciphertext = encryptCredentials(mergedCredentials, keys[0], saved.id);
        await db.ota_profile_credentials.upsert({ where: { profile_id: saved.id }, create: { profile_id: saved.id, ciphertext }, update: { ciphertext } });
      }
    }
  }
  return result;
}

export function registerListingProfileRoutes(router: Router, db: PrismaClient): void {
  router.post("/ingest/listing-profiles", requireSyncScope("ingest:listing-profiles"), requireSyncAccount, (req: Request, res: Response, next: NextFunction) => {
    if ((req.body?.includeSensitive === true || containsSensitive(req.body)) && !(res.locals.syncCredential as SyncCredential).scopes.includes("profiles:sensitive")) {
      res.status(403).json({ error: "SYNC_SCOPE_DENIED", scope: "profiles:sensitive" }); return;
    }
    const input = parse(req.body);
    if (input === "PROFILE_HASH_MISMATCH") { res.status(400).json({ error: input }); return; }
    if (!input || !uuid.test(req.get("Idempotency-Key") ?? "")) { res.status(400).json({ error: "INVALID_PROFILE_REQUEST" }); return; }
    const encryption = input.includeSensitive ? encryptionKeys() : null;
    if (input.includeSensitive && !encryption) { res.status(503).json({ error: "PROFILE_CREDENTIALS_NOT_CONFIGURED" }); return; }
    const key = req.get("Idempotency-Key")!.toLowerCase();
    const hashes = encryption ? encryption.map(key => createHmac("sha256", key).update(stable(input)).digest("hex")) : [createHash("sha256").update(stable(input)).digest("hex")];
    const work = input.dryRun ? ingest(db, input, encryption) : db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${input.sourceAccount}`}, 0))`;
      const previous = await tx.sync_runs.findUnique({ where: { source_account_endpoint_idempotency_key: { source_account: input.sourceAccount, endpoint, idempotency_key: key } } });
      if (previous) return hashes.includes(previous.request_hash ?? "") && previous.response_summary ? previous.response_summary : null;
      const result = await ingest(tx, input, encryption);
      await tx.sync_runs.create({ data: { source_type: "extension-json", source_account: input.sourceAccount, endpoint, is_dry_run: false,
        status: "completed", finished_at: new Date(), processed_count: result.processed, created_count: result.created, updated_count: result.updated,
        skipped_count: result.unchanged, idempotency_key: key, request_hash: hashes[0], response_summary: result as unknown as Prisma.InputJsonValue } });
      return result;
    }, { maxWait: 30_000, timeout: 60_000 });
    void work.then(result => { if (result === null) res.status(409).json({ error: "IDEMPOTENCY_KEY_REUSE_MISMATCH" }); else res.json(result); }).catch(next);
  });
  router.get("/listing-profiles/:id/credentials", requireSyncScope("profiles:sensitive"), requireSyncAccount, (req: Request, res: Response, next: NextFunction) => {
    if (req.query.includeSensitive !== "true") { res.status(400).json({ error: "SENSITIVE_READ_OPT_IN_REQUIRED" }); return; }
    if (!uuid.test(req.params.id)) { res.status(400).json({ error: "INVALID_PROFILE_ID" }); return; }
    const key = encryptionKeys();
    if (!key) { res.status(503).json({ error: "PROFILE_CREDENTIALS_NOT_CONFIGURED" }); return; }
    void db.ota_listing_profiles.findFirst({ where: { id: req.params.id, archived_at: null, external_account: { account_key: res.locals.sourceAccount as string, channel: { slug: "airbnb" } } }, select: { id: true, credentials: { select: { ciphertext: true } } } })
      .then(profile => {
        if (!profile) { res.status(404).json({ error: "PROFILE_NOT_FOUND" }); return; }
        res.json({ schemaVersion: 1, credentials: profile.credentials ? decryptCredentials(profile.credentials.ciphertext, key, profile.id) : null });
      }).catch(next);
  });
}
