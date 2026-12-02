import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOtaProfilesRouter } from "./ota-profiles";

const id = "11111111-1111-4111-8111-111111111111";
const hash = "a".repeat(64);
const row = { id, external_account_id: id, channel_listing_id: null, provider_listing_id: null, profile_key: "Example", scope: "full", scraped_section: null,
  main_title: "Old", internal_name: null, max_guests: 2, descriptions: { listingDescription: "Text", wifiPass: "secret" }, amenities: [],
  arrival_guide: { directions: "Road", keyDetails: "secret" }, content_hash: hash, source_updated_at: null, last_synced_at: new Date(), external_account: { account_key: "main" } };
const db = { ota_listing_profiles: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() }, ota_listing_profile_revisions: { findMany: vi.fn(), create: vi.fn() },
  $executeRaw: vi.fn(), $transaction: vi.fn() };
db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
const app = express(); app.use(express.json()); app.use("/api", createOtaProfilesRouter(db as unknown as PrismaClient, origin => origin === "https://trusted.example"));
app.get("/api/unrelated", (_req, res) => { res.json({ ok: true }); });
let server: Server; let base: string; let cookie: string;
beforeAll(async () => { server = app.listen(0, "127.0.0.1"); await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ONE_SESSION_SECRET = "profile-test-secret"; const expiry = String(Date.now() + 60000);
  cookie = `one_operator_session=${expiry}.${createHmac("sha256", process.env.ONE_SESSION_SECRET).update(expiry).digest("base64url")}`; });
afterAll(() => { server.close(); delete process.env.ONE_SESSION_SECRET; });
const get = (path: string, init: RequestInit = {}) => fetch(`${base}/api/otas/profiles${path}`, init);
const edit = { contentHash: hash, mainTitle: "New", internalName: null, maxGuests: 2, descriptions: { listingDescription: "Text" }, amenities: [], arrivalGuide: { directions: "Road" } };
describe("OTA profile review", () => {
  it("does not apply profile authentication to unrelated API routes", async () => {
    const response = await fetch(`${base}/api/unrelated`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect((await get("")).status).toBe(401);
    expect((await get(`/${id}/revisions`)).status).toBe(401);
    expect((await get(`/${id}`, { method: "PUT" })).status).toBe(401);
  });
  it("paginates both lists across the 500-record boundary", async () => {
    const profiles = Array.from({ length: 501 }, (_, i) => ({ ...row, profile_key: `profile-${i}` }));
    const revisions = Array.from({ length: 501 }, (_, i) => ({ id: String(i), source: "extension_sync", snapshot: {}, content_hash: hash, created_by: null, created_at: new Date() }));
    db.ota_listing_profiles.findFirst.mockResolvedValue(row);
    db.ota_listing_profiles.findMany.mockImplementation(async (args: any) => profiles.slice(args.skip, args.skip + args.take));
    db.ota_listing_profile_revisions.findMany.mockImplementation(async (args: any) => revisions.slice(args.skip, args.skip + args.take));
    for (const path of ["", `/${id}/revisions`]) {
      const key = path ? "revisions" : "profiles";
      const first = await (await get(path, { headers: { cookie } })).json() as Record<string, any>;
      expect(first[key]).toHaveLength(500); expect(first.nextOffset).toBe(500);
      const second = await (await get(`${path}?offset=${first.nextOffset}&limit=2`, { headers: { cookie } })).json() as Record<string, any>;
      expect(second[key]).toHaveLength(1); expect(second.nextOffset).toBeNull();
      expect(second[key][0][path ? "id" : "profileKey"]).toBe(path ? "500" : "profile-500");
      for (const query of ["limit=0", "limit=501", "offset=-1", "offset=1.5", "limit=1&limit=2", "offset=2147483647"]) {
        expect((await get(`${path}?${query}`, { headers: { cookie } })).status).toBe(400);
      }
    }
    expect(db.ota_listing_profiles.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 500, take: 3, orderBy: { id: "asc" } }));
    expect(db.ota_listing_profile_revisions.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 500, take: 3, orderBy: [{ created_at: "desc" }, { id: "desc" }] }));
  });
  it("requires an operator and returns allowlisted content and revisions", async () => {
    expect((await get("")).status).toBe(401); db.ota_listing_profiles.findMany.mockResolvedValue([row]);
    const result = await (await get("", { headers: { cookie } })).text(); expect(result).not.toContain("secret"); expect(result).toContain("Example");
    db.ota_listing_profiles.findFirst.mockResolvedValue(row); db.ota_listing_profile_revisions.findMany.mockResolvedValue([{ id, source: "extension_sync", snapshot: { arrivalGuide: { keyDetails: "secret", directions: "Road" } }, content_hash: hash, created_by: null, created_at: new Date() }]);
    expect(await (await get(`/${id}/revisions`, { headers: { cookie } })).text()).not.toContain("secret");
  });
  it("protects edits, rejects credentials and stale content, and records the edit", async () => {
    const put = (body: unknown, origin = base) => get(`/${id}`, { method: "PUT", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await put(edit, "https://evil.example")).status).toBe(403);
    expect((await get(`/${id}`, { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(edit) })).status).toBe(403);
    expect((await put({ ...edit, arrivalGuide: { wifiPass: "secret" } })).status).toBe(400);
    db.ota_listing_profiles.findFirst.mockResolvedValue(row);
    expect((await put({ ...edit, contentHash: "b".repeat(64) })).status).toBe(409);
    db.ota_listing_profiles.update.mockImplementation(async ({ data }: any) => ({ ...row, ...data }));
    expect((await put(edit, "https://trusted.example")).status).toBe(200);
    expect((await put(edit)).status).toBe(200);
    expect(db.ota_listing_profile_revisions.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ source: "operator_edit", profile_id: id }) }));
  });
});
