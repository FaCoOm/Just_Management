import express from "express";
import { createHmac } from "node:crypto";
import { type AddressInfo } from "node:net";
import { type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerSyncRoutes } from "./routes";
import { createOperatorBrowserApprovalRouter } from "./browser-approvals";

const key = "a".repeat(32);
const listing = { id: "listing", source_metadata: { latest_observation: { title: "Observed" } } as Record<string, unknown> };
const approvals: { id: string; source_account: string; listing_id: string; proposal: unknown; status: string; claim_hash: string | null }[] = [];
const db = {
  $executeRaw: vi.fn().mockResolvedValue(1),
  channel_listings: {
    findFirst: vi.fn().mockResolvedValue(listing),
    findMany: vi.fn(async () => [listing]),
    update: vi.fn(async ({ data }) => { listing.source_metadata = data.source_metadata; return listing; }),
  },
  browser_approvals: {
    count: vi.fn(async ({ where }) => approvals.filter(row => row.source_account === where.source_account && row.listing_id === where.listing_id && where.status.in.includes(row.status)).length),
    create: vi.fn(async ({ data }) => { approvals.push({ ...data, status: 'pending', claim_hash: null }); }),
    findMany: vi.fn(async ({ where }) => where ? approvals.filter(row => row.source_account === where.source_account && where.status.in.includes(row.status)) : approvals.map(({ claim_hash: _claimHash, ...row }) => ({ ...row, created_at: new Date() }))),
    updateMany: vi.fn(async ({ where, data }) => { const row = approvals.find(item => Object.entries(where).every(([key, value]) => item[key as keyof typeof item] === value)); if (!row) return { count: 0 }; Object.assign(row, data); return { count: 1 }; }),
    findFirst: vi.fn(async ({ where }) => approvals.find(item => Object.entries(where).every(([key, value]) => item[key as keyof typeof item] === value)) ?? null),
  },
  $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
};
const app = express();
app.use(express.json());
app.use('/api/operator', createOperatorBrowserApprovalRouter(db as unknown as PrismaClient));
app.use("/api/sync/v1", registerSyncRoutes(db as unknown as PrismaClient, () => {}, {
  origin: `chrome-extension://${"a".repeat(32)}`,
  credentials: [{ key, scopes: ["browser-approvals:read", "browser-approvals:write"], sourceAccounts: ["account"] },
    { key: "b".repeat(32), scopes: ["operations:read"], sourceAccounts: ["account"] }],
}));
let server: ReturnType<typeof app.listen>;
let base: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync/v1/browser-approvals`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
const headers = { "X-Sync-Api-Key": key, "Content-Type": "application/json" };
const proposal = { sourceAccount: "account", listingId: "12345", section: "title", profile: { titleSection: { mainTitle: "Proposed title" }, maxGuests: 8 } };

it("persists an account-linked proposal and returns it without executing any browser action", async () => {
  const created = await fetch(base, { method: "POST", headers, body: JSON.stringify(proposal) });
  expect(created.status).toBe(201);
  const body = await created.json();
  expect(body.request).toMatchObject({ sourceAccount: "account", listingId: "12345", section: "title", profile: { titleSection: { mainTitle: "Proposed title" } } });
  expect(body.request.profile.maxGuests).toBeUndefined();
  expect(listing.source_metadata.latest_observation).toEqual({ title: "Observed" });
  expect(db.$executeRaw).toHaveBeenCalled();
  const received = await fetch(`${base}-v2?sourceAccount=account`, { headers });
  expect(await received.json()).toEqual({ schemaVersion: 2, requests: [{ ...body.request, state: 'pending' }], legacy: [] });
  expect(await (await fetch(`${base}?sourceAccount=account`, { headers })).json()).toEqual({ schemaVersion: 1, requests: [] });
  expect(db.channel_listings.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
    provider_listing_id: "12345", external_account: { account_key: "account", channel: { slug: "airbnb" } },
  } }));
});

it("rejects unsupported or invalid changes, wrong accounts, and missing scopes", async () => {
  for (const change of [{ section: "wifi" }, { profile: { titleSection: { en: "Unsupported" } } }, { section: "guests", profile: { maxGuests: -1 } }, { profile: { titleSection: { mainTitle: "password: do-not-store" } } }]) {
    expect((await fetch(base, { method: "POST", headers, body: JSON.stringify({ ...proposal, ...change }) })).status).toBe(400);
  }
  expect((await fetch(`${base}?sourceAccount=other`, { headers })).status).toBe(403);
  expect((await fetch(`${base}?sourceAccount=account`, { headers: { "X-Sync-Api-Key": "b".repeat(32) } })).status).toBe(403);
  expect((await fetch(`${base}?sourceAccount=account`)).status).toBe(401);
});

it('requires a signed operator session and same origin for Management UI proposals', async () => {
  const endpoint = base.replace('/api/sync/v1', '/api/operator');
  const original = process.env.ONE_SESSION_SECRET;
  process.env.ONE_SESSION_SECRET = 'approval-test-secret';
  try {
    const expires = String(Date.now() + 60000);
    const signature = createHmac('sha256', process.env.ONE_SESSION_SECRET).update(expires).digest('base64url');
    const cookie = `one_operator_session=${expires}.${signature}`;
    const send = (extra: Record<string, string>) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(proposal) });
    expect((await send({})).status).toBe(401);
    expect((await send({ Cookie: cookie, Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send({ Cookie: cookie })).status).toBe(403);
    const result = await send({ Cookie: cookie, Origin: new URL(base).origin });
    expect(result.status).toBe(201);
    expect((await result.json()).request.sourceAccount).toBe('account');
  } finally {
    if (original === undefined) delete process.env.ONE_SESSION_SECRET; else process.env.ONE_SESSION_SECRET = original;
  }
});

it('requires an operator session to inspect approval status and excludes claim tokens', async () => {
  const endpoint = base.replace('/api/sync/v1', '/api/operator');
  const original = process.env.ONE_SESSION_SECRET;
  process.env.ONE_SESSION_SECRET = 'approval-test-secret';
  try {
    expect((await fetch(endpoint)).status).toBe(401);
    const expires = String(Date.now() + 60000);
    const signature = createHmac('sha256', process.env.ONE_SESSION_SECRET).update(expires).digest('base64url');
    const response = await fetch(endpoint, { headers: { Cookie: `one_operator_session=${expires}.${signature}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.text();
    expect(result).not.toContain('claim_hash');
    expect(JSON.parse(result).approvals).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'pending' })]));
  } finally { if (original === undefined) delete process.env.ONE_SESSION_SECRET; else process.env.ONE_SESSION_SECRET = original; }
});

it('bounds request bytes and stored request count without dropping existing metadata', async () => {
  const oversized = { ...proposal, profile: { titleSection: { mainTitle: 'x'.repeat(20001) } } };
  expect((await fetch(base, { method: 'POST', headers, body: JSON.stringify(oversized) })).status).toBe(400);
  const saved = listing.source_metadata;
  listing.source_metadata = { latest_observation: { title: 'Keep me' }, browserApprovalRequests: Array.from({ length: 100 }, (_, id) => ({ id })) };
  try {
    const existing = approvals.slice();
    approvals.push(...Array.from({ length: 100 }, (_, id) => ({ id: String(id), source_account: 'account', listing_id: '12345', proposal: {}, status: 'pending', claim_hash: null })));
    expect((await fetch(base, { method: 'POST', headers, body: JSON.stringify(proposal) })).status).toBe(409);
    expect(listing.source_metadata.latest_observation).toEqual({ title: 'Keep me' });
    expect((listing.source_metadata.browserApprovalRequests as unknown[])).toHaveLength(100);
    approvals.splice(0, approvals.length, ...existing);
  } finally { listing.source_metadata = saved; }
});

it('atomically claims, protects tokens, and makes completion and rejection idempotent', async () => {
  const create = async () => (await (await fetch(base, { method: 'POST', headers, body: JSON.stringify(proposal) })).json()).request.id as string;
  const id = await create();
  const send = (id: string, action: string, token: string, sourceAccount = 'account', extraHeaders = headers) => fetch(`${base}-v2/${id}/${action}`, { method: 'POST', headers: extraHeaders, body: JSON.stringify({ sourceAccount, token }) });
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const race = await Promise.all([send(id, 'claim', a), send(id, 'claim', b)]);
  expect(race.map(response => response.status).sort()).toEqual([200, 409]);
  const winner = race[0].status === 200 ? a : b;
  const loser = winner === a ? b : a;
  const get = await (await fetch(`${base}-v2?sourceAccount=account`, { headers })).text();
  expect(get).not.toContain(winner);
  expect(get).not.toContain('claim_hash');
  expect((await send(id, 'claim', winner)).status).toBe(409);
  expect((await send(id, 'reject', loser)).status).toBe(409);
  expect((await send(id, 'complete', loser)).status).toBe(409);
  expect((await send(id, 'complete', winner, 'other')).status).toBe(403);
  expect((await send(id, 'complete', 'bad')).status).toBe(400);
  expect((await send(id, 'complete', winner)).status).toBe(200);
  expect((await send(id, 'complete', winner)).status).toBe(200);
  expect((await send(id, 'claim', loser)).status).toBe(409);
  const rejected = await create();
  expect((await send(rejected, 'reject', a)).status).toBe(200);
  expect((await send(rejected, 'reject', a)).status).toBe(200);
  expect((await send(rejected, 'claim', b)).status).toBe(409);
  expect((await send(rejected, 'reject', b)).status).toBe(409);
  expect((await send(id, 'complete', winner, 'account', { 'X-Sync-Api-Key': 'b'.repeat(32), 'Content-Type': 'application/json' })).status).toBe(403);
  const contested = await create();
  const claimVsReject = await Promise.all([send(contested, 'claim', a), send(contested, 'reject', b)]);
  expect(claimVsReject.map(response => response.status).sort()).toEqual([200, 409]);
  expect((await send(contested, 'claim', a)).status).toBe(409);
  expect((await send(id, 'complete', winner, 'account', { 'X-Sync-Api-Key': 'malformed', 'Content-Type': 'application/json' })).status).toBe(401);
});

it('enforces account-wide 500-item and 512KB capacity on POST without deadlocking GET', async () => {
  const existing = approvals.slice();
  const savedMetadata = listing.source_metadata;
  try {
    approvals.splice(
      0,
      approvals.length,
      ...Array.from({ length: 500 }, (_, i) => ({
        id: String(i),
        source_account: 'account',
        listing_id: `9000${i % 10}`,
        proposal: { id: String(i), sourceAccount: 'account', listingId: `9000${i % 10}`, section: 'title', profile: { titleSection: { mainTitle: 'Queued' } } },
        status: i % 2 === 0 ? 'pending' : 'claimed',
        claim_hash: null,
      })),
    );
    const blockedCount = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ ...proposal, listingId: '12345' }) });
    expect(blockedCount.status).toBe(409);

    const getAtLimit = await fetch(`${base}-v2?sourceAccount=account`, { headers });
    expect(getAtLimit.status).toBe(200);
    const getBody = await getAtLimit.json();
    expect(getBody.requests).toHaveLength(500);

    approvals.push({
      id: 'extra-preexisting',
      source_account: 'account',
      listing_id: '99999',
      proposal: { id: 'extra-preexisting', sourceAccount: 'account', listingId: '99999', section: 'title', profile: { titleSection: { mainTitle: 'Overflow' } } },
      status: 'pending',
      claim_hash: null,
    });
    const getWithOverflow = await fetch(`${base}-v2?sourceAccount=account`, { headers });
    expect(getWithOverflow.status).toBe(200);
    expect((await getWithOverflow.json()).requests).toHaveLength(500);

    const bigText = 'x'.repeat(19000);
    approvals.splice(
      0,
      approvals.length,
      ...Array.from({ length: 27 }, (_, i) => ({
        id: `big-${i}`,
        source_account: 'account',
        listing_id: `8000${i}`,
        proposal: { id: `big-${i}`, sourceAccount: 'account', listingId: `8000${i}`, section: 'description', profile: { descriptions: { listingDescription: bigText } } },
        status: 'pending',
        claim_hash: null,
      })),
    );
    const blockedBytes = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourceAccount: 'account', listingId: '12345', section: 'description', profile: { descriptions: { listingDescription: bigText } } }),
    });
    expect(blockedBytes.status).toBe(409);
    const getUnderByteLimit = await fetch(`${base}-v2?sourceAccount=account`, { headers });
    expect(getUnderByteLimit.status).toBe(200);
    const bytesPayload = await getUnderByteLimit.text();
    expect(Buffer.byteLength(bytesPayload, 'utf8')).toBeLessThanOrEqual(512000);
  } finally {
    approvals.splice(0, approvals.length, ...existing);
    listing.source_metadata = savedMetadata;
  }
});

it('accepts non-sensitive arrival-guide proposals and rejects sensitive or mixed arrival fields', async () => {
  for (const [section, payload] of [
    ['arrival-directions', { directions: 'Turn right after the bridge.' }],
    ['arrival-house-manual', { houseManual: 'Quiet hours start at 22:00.' }],
    ['arrival-checkin-out', { checkoutTime: '11:00' }],
  ] as const) {
    const resp = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourceAccount: 'account', listingId: '12345', section, profile: { arrivalGuide: payload } }),
    });
    expect(resp.status).toBe(201);
    const body = await resp.json();
    expect(body.request).toMatchObject({ section, profile: { arrivalGuide: payload } });
  }

  for (const bad of [
    { section: 'arrival-wifi', profile: { arrivalGuide: { wifiSsid: 'Net' } } },
    { section: 'arrival-directions', profile: { arrivalGuide: { directions: 'Ok', wifiPass: 'secret' } } },
    { section: 'arrival-directions', profile: { arrivalGuide: { houseManual: 'Wrong key' } } },
    { section: 'arrival-house-manual', profile: { arrivalGuide: { houseManual: '   ' } } },
    { section: 'arrival-checkin-out', profile: { arrivalGuide: { checkoutTime: 'wifiPass: secret' } } },
  ]) {
    const resp = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourceAccount: 'account', listingId: '12345', ...bad }),
    });
    expect(resp.status).toBe(400);
  }
});
