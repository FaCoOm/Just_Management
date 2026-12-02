import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSyncRoutes } from "./routes";
import type { SyncConfig } from "./auth";

const key = "a".repeat(32);
const config: SyncConfig = { origin: `chrome-extension://${"a".repeat(32)}`, credentials: [
  { key, scopes: ["ingest:listing-profiles"], sourceAccounts: ["account-a"] },
  { key: "b".repeat(32), scopes: ["ingest:listings"], sourceAccounts: ["account-a"] },
  { key: "c".repeat(32), scopes: ["ingest:listing-profiles", "profiles:sensitive"], sourceAccounts: ["account-a"] },
  { key: "e".repeat(32), scopes: ["ingest:listing-profiles", "profiles:sensitive"], sourceAccounts: ["account-a"] },
] };
const profiles = new Map<string, Record<string, any>>();
const revisions: Array<Record<string, any>> = [];
const runs = new Map<string, Record<string, any>>();
const credentials = new Map<string, string>();
const db = {
  channels: { findUnique: vi.fn(async () => ({ id: "channel" })), upsert: vi.fn(async () => ({ id: "channel" })) },
  external_accounts: { findUnique: vi.fn(async () => ({ id: "account" })), upsert: vi.fn(async () => ({ id: "account" })) },
  channel_listings: { findUnique: vi.fn(async ({ where }: any) => where.external_account_id_provider_listing_id.provider_listing_id === "123" ? { id: "listing" } : null) },
  ota_listing_profiles: {
    findUnique: vi.fn(async ({ where }: any) => profiles.get(where.external_account_id_profile_key.profile_key) ?? null),
    create: vi.fn(async ({ data }: any) => { const row = { id: "11111111-1111-4111-8111-111111111111", ...data }; profiles.set(data.profile_key, row); return row; }),
    update: vi.fn(async ({ where, data }: any) => { const row = [...profiles.values()].find(item => item.id === where.id)!; Object.assign(row, data); return row; }),
    findFirst: vi.fn(async ({ where }: any) => {
      const row = [...profiles.values()].find(item => item.id === where.id && where.external_account.account_key === "account-a");
      return row ? { id: row.id, credentials: credentials.has(row.id) ? { ciphertext: credentials.get(row.id) } : null } : null;
    }),
  },
  ota_listing_profile_revisions: { create: vi.fn(async ({ data }: any) => { revisions.push(data); return data; }) },
  ota_profile_credentials: {
    findUnique: vi.fn(async ({ where }: any) => credentials.has(where.profile_id) ? { ciphertext: credentials.get(where.profile_id) } : null),
    upsert: vi.fn(async ({ where, create, update }: any) => { credentials.set(where.profile_id, credentials.has(where.profile_id) ? update.ciphertext : create.ciphertext); }),
  },
  sync_runs: {
    findUnique: vi.fn(async ({ where }: any) => runs.get(where.source_account_endpoint_idempotency_key.idempotency_key) ?? null),
    create: vi.fn(async ({ data }: any) => { runs.set(data.idempotency_key, data); return data; }),
  },
  $executeRaw: vi.fn(async () => 1),
  $transaction: vi.fn(async (work: (tx: any) => Promise<unknown>) => work(db)),
};
const app = express();
app.use("/api/sync/v1", registerSyncRoutes(db as unknown as PrismaClient, () => {}, config));
let server: ReturnType<typeof app.listen>;
let base: string;
const payload = () => ({ schemaVersion: 1, sourceAccount: "account-a", dryRun: false, profiles: [{
  profileKey: "Room template", providerListingId: "123", scope: "full", contentHash: "a".repeat(64),
  titleSection: { mainTitle: "Room", internalName: "LL" }, maxGuests: 2,
  descriptions: { listingDescription: "Description", yourProperty: "Property", guestAccess: "Access", interactionWithGuests: "Interaction", otherDetailsToNote: "Other" },
  amenities: ["Desk"], arrivalGuide: { checkinMethod: "Host", checkinInstructions: "Meet", directions: "Turn", houseManual: "Manual", checkoutTime: "11:00", checkoutInstructions: "Leave" },
}] });
const id = "11111111-1111-4111-8111-111111111111";
const id2 = "22222222-2222-4222-8222-222222222222";
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    return `{${Object.keys(item).sort().map(field => `${JSON.stringify(field)}:${canonical(item[field])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function send(body: any, credential = key, requestKey = id, sign = true) {
  const request = structuredClone(body);
  if (!Object.hasOwn(request, "profileMergeVersion")) request.profileMergeVersion = 1;
  if (sign && Array.isArray(request.profiles)) for (const profile of request.profiles) {
    const { sourceUpdatedAt: _timestamp, contentHash: _hash, credentials: _credentials, ...content } = profile;
    profile.contentHash = createHash("sha256").update(canonical(content)).digest("hex");
  }
  return fetch(`${base}/api/sync/v1/ingest/listing-profiles`, { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Api-Key": credential, "Idempotency-Key": requestKey }, body: JSON.stringify(request) });
}
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
beforeEach(() => { profiles.clear(); revisions.length = 0; runs.clear(); credentials.clear(); vi.clearAllMocks(); process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY = "d".repeat(64); delete process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS; });
afterAll(() => { delete process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY; delete process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS; });

describe("listing profile ingestion", () => {
  it("enforces authentication, scope, account, idempotency key and strict validation", async () => {
    expect((await send(payload(), "wrong")).status).toBe(401);
    expect((await send(payload(), "b".repeat(32))).status).toBe(403);
    expect((await send({ ...payload(), sourceAccount: "account-b" })).status).toBe(403);
    expect((await send(payload(), key, "bad")).status).toBe(400);
    expect((await send({ ...payload(), dryRun: undefined })).status).toBe(400);
    const bad = payload(); bad.profiles[0].providerListingId = "not-numeric";
    expect((await send(bad)).status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("requires merge version before any write and includes it in dry-run, live and replay responses", async () => {
    for (const version of [undefined, 0, 2, "1"]) {
      const body = { ...payload(), profileMergeVersion: version };
      const response = await send(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_PROFILE_REQUEST" });
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(profiles.size + revisions.length + runs.size).toBe(0);
    const dry = await (await send({ ...payload(), dryRun: true })).json();
    expect(dry.profileMergeVersion).toBe(1);
    const live = await (await send(payload())).json();
    expect(live.profileMergeVersion).toBe(1);
    expect(await (await send(payload())).json()).toEqual(live);
  });

  it("rejects sensitive fields without scope and unexpected nested fields with scope", async () => {
    for (const field of ["keyDetails", "wifiSsid", "wifiPass", "wifi_pass"]) {
      const body = payload(); Object.assign(body.profiles[0].arrivalGuide, { [field]: null });
      const result = await send(body);
      expect(result.status).toBe(403);
      expect(await result.json()).toEqual({ error: "SYNC_SCOPE_DENIED", scope: "profiles:sensitive" });
      expect((await send(body, "c".repeat(32))).status).toBe(400);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("encrypts opted-in credentials separately, scopes reads, and never puts secrets into profile, revision, or sync run", async () => {
    const body: any = payload(); body.includeSensitive = true;
    body.profiles[0].credentials = { keyDetails: "lock-value", wifiSsid: "ssid-value", wifiPass: "password-value" };
    expect((await send(body)).status).toBe(403);
    const notOpted = structuredClone(body); delete notOpted.includeSensitive;
    expect((await send(notOpted, "c".repeat(32))).status).toBe(400);
    delete process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY;
    expect((await send(body, "c".repeat(32))).status).toBe(503);
    process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY = "d".repeat(64);
    expect((await send({ ...body, dryRun: true }, "c".repeat(32))).status).toBe(200);
    expect(credentials.size).toBe(0);
    expect((await send(body, "e".repeat(32))).status).toBe(200);
    const saved = profiles.get("Room template")!;
    const all = JSON.stringify({ saved, revisions, runs: [...runs.values()], credentials: [...credentials.values()] });
    for (const secret of ["lock-value", "ssid-value", "password-value"]) expect(all).not.toContain(secret);
    const url = `${base}/api/sync/v1/listing-profiles/${id}/credentials?sourceAccount=account-a`;
    const get = (credential: string, optIn = "true") => fetch(`${url}&includeSensitive=${optIn}`, { headers: { "X-Sync-Api-Key": credential } });
    expect((await get(key)).status).toBe(403);
    for (const suffix of ["", "&includeSensitive=false", "&includeSensitive=TRUE", "&includeSensitive=true&includeSensitive=true"]) {
      const response = await fetch(`${url}${suffix}`, { headers: { "X-Sync-Api-Key": "c".repeat(32) } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "SENSITIVE_READ_OPT_IN_REQUIRED" });
    }
    expect(db.ota_listing_profiles.findFirst).not.toHaveBeenCalled();
    const response = await get("c".repeat(32));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ schemaVersion: 1, credentials: body.profiles[0].credentials });
    expect((await fetch(`${url.replace("account-a", "account-b")}&includeSensitive=true`, { headers: { "X-Sync-Api-Key": "c".repeat(32) } })).status).toBe(403);
    expect((await send(body, "c".repeat(32))).status).toBe(200);
    const changed = structuredClone(body); changed.profiles[0].credentials = { wifiPass: "new-password" };
    expect((await send(changed, "c".repeat(32))).status).toBe(409);
    expect((await (await send({ ...changed, dryRun: true }, "c".repeat(32), id2)).json()).updated).toBe(1);
    expect((await (await send(changed, "c".repeat(32), id2)).json()).updated).toBe(1);
    expect((await (await get("c".repeat(32))).json()).credentials).toEqual({ keyDetails: "lock-value", wifiSsid: "ssid-value", wifiPass: "new-password" });
    expect(revisions).toHaveLength(1);
  });

  it("retains reads, partial updates and replay when the encryption key rotates", async () => {
    const body: any = payload(); body.includeSensitive = true; body.profiles[0].credentials = { keyDetails: "old-lock", wifiPass: "old-password" };
    const initial = await (await send(body, "c".repeat(32))).json();
    const originalCiphertext = credentials.get(id);
    process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS = JSON.stringify(["d".repeat(64)]);
    process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY = "f".repeat(64);
    const get = () => fetch(`${base}/api/sync/v1/listing-profiles/${id}/credentials?sourceAccount=account-a&includeSensitive=true`, { headers: { "X-Sync-Api-Key": "c".repeat(32) } });
    expect((await (await get()).json()).credentials).toEqual(body.profiles[0].credentials);
    expect(await (await send(body, "e".repeat(32))).json()).toEqual(initial);
    const partial = structuredClone(body); partial.profiles[0].credentials = { wifiPass: "new-password" };
    expect((await (await send(partial, "c".repeat(32), id2)).json()).updated).toBe(1);
    expect(credentials.get(id)).not.toBe(originalCiphertext);
    expect((await (await get()).json()).credentials).toEqual({ keyDetails: "old-lock", wifiPass: "new-password" });
    expect(revisions).toHaveLength(1);
    process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS = "invalid";
    expect((await get()).status).toBe(503);
  });

  it("previews without writes and reports scoped listing links", async () => {
    const response = await send({ ...payload(), dryRun: true });
    expect(await response.json()).toMatchObject({ processed: 1, created: 1, recordOutcomes: [{ index: 0, status: "created", linked: true }] });
    expect(db.channel_listings.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { external_account_id_provider_listing_id: { external_account_id: "account", provider_listing_id: "123" } } }));
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(profiles.size + revisions.length + runs.size).toBe(0);
  });

  it("persists revisions, replays responses, detects conflicts, and does not duplicate unchanged revisions", async () => {
    const first = await send(payload());
    expect(first.status).toBe(200);
    const summary = await first.json();
    expect(summary).toMatchObject({ created: 1, recordOutcomes: [{ index: 0, status: "created", linked: true }] });
    expect(profiles.get("Room template")).toMatchObject({ channel_listing_id: "listing", provider_listing_id: "123", descriptions: { yourProperty: "Property" }, arrival_guide: { directions: "Turn" } });
    expect(revisions).toHaveLength(1);
    expect(await (await send(payload())).json()).toEqual(summary);
    expect(revisions).toHaveLength(1);
    const changed = payload(); changed.profiles[0].titleSection.mainTitle = "New";
    expect((await send(changed)).status).toBe(409);
    expect((await (await send(payload(), key, id2)).json()).unchanged).toBe(1);
    expect(revisions).toHaveLength(1);
    const id3 = "33333333-3333-4333-8333-333333333333";
    expect((await (await send(changed, key, id3)).json()).updated).toBe(1);
    expect(revisions).toHaveLength(2);
  });

  it("keeps unknown listing IDs unlinked and links on a subsequent sync", async () => {
    const input = payload(); input.profiles[0].providerListingId = "456";
    expect((await (await send(input)).json()).recordOutcomes[0].linked).toBe(false);
    expect(profiles.get("Room template")).toMatchObject({ provider_listing_id: "456", channel_listing_id: null });
    db.channel_listings.findUnique.mockResolvedValueOnce({ id: "new-listing" });
    const result = await (await send(input, key, id2)).json();
    expect(result.recordOutcomes[0]).toEqual({ index: 0, status: "updated", linked: true });
    expect(revisions).toHaveLength(1);
  });

  it("merges full and partial captures without losing omitted fields, and supports explicit clears", async () => {
    expect((await send(payload())).status).toBe(200);
    const arrival = { schemaVersion: 1, sourceAccount: "account-a", dryRun: false, profiles: [{ profileKey: "Room template", scope: "arrival", arrivalGuide: { directions: "New directions" } }] };
    expect((await (await send(arrival, key, id2)).json()).updated).toBe(1);
    expect(profiles.get("Room template")).toMatchObject({ provider_listing_id: "123", channel_listing_id: "listing", main_title: "Room", max_guests: 2,
      descriptions: { yourProperty: "Property" }, amenities: ["Desk"], arrival_guide: { directions: "New directions", houseManual: "Manual" } });
    const space = { ...arrival, profiles: [{ profileKey: "Room template", scope: "space", titleSection: { mainTitle: "New title" }, descriptions: { guestAccess: "New access" }, amenities: [] }] };
    expect((await send(space, key, "33333333-3333-4333-8333-333333333333")).status).toBe(200);
    expect(profiles.get("Room template")).toMatchObject({ main_title: "New title", internal_name: "LL", descriptions: { yourProperty: "Property", guestAccess: "New access" }, amenities: [], arrival_guide: { directions: "New directions", houseManual: "Manual" } });
    const full = payload();
    expect((await send(full, key, "44444444-4444-4444-8444-444444444444")).status).toBe(200);
    expect(profiles.get("Room template")).toMatchObject({ main_title: "Room", amenities: ["Desk"], arrival_guide: { directions: "Turn" } });
    const clear = { ...arrival, profiles: [{ profileKey: "Room template", scope: "arrival", arrivalGuide: null, titleSection: { mainTitle: null } }] };
    expect((await send(clear, key, "55555555-5555-4555-8555-555555555555")).status).toBe(200);
    expect(profiles.get("Room template")).toMatchObject({ main_title: null, internal_name: "LL", arrival_guide: {} });
    expect(revisions).toHaveLength(5);
  });

  it("hashes merged content and does not revise for timestamps, scope, or omitted fields", async () => {
    const first = payload();
    expect((await send(first)).status).toBe(200);
    const originalHash = profiles.get("Room template")!.content_hash;
    expect(originalHash).toEqual(revisions[0].content_hash);
    expect(originalHash).toBe(createHash("sha256").update(JSON.stringify(revisions[0].snapshot)).digest("hex"));
    const partial = { schemaVersion: 1, sourceAccount: "account-a", dryRun: false, profiles: [{ profileKey: "Room template", scope: "arrival", sourceUpdatedAt: "2026-12-02T00:00:00Z", arrivalGuide: {} }] };
    expect((await (await send(partial, key, id2)).json()).unchanged).toBe(1);
    expect(revisions).toHaveLength(1);
    expect(profiles.get("Room template")!.content_hash).toBe(originalHash);
    const changed = payload(); changed.profiles[0].titleSection.mainTitle = "Changed";
    expect((await send(changed, key, "33333333-3333-4333-8333-333333333333")).status).toBe(200);
    expect(revisions).toHaveLength(2);
    expect(revisions[1].content_hash).not.toBe(originalHash);
    expect(revisions[1].content_hash).toBe(createHash("sha256").update(JSON.stringify(revisions[1].snapshot)).digest("hex"));
    const mismatch = await send(changed, key, "44444444-4444-4444-8444-444444444444", false);
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ error: "PROFILE_HASH_MISMATCH" });
    expect(revisions).toHaveLength(2);
  });
});
