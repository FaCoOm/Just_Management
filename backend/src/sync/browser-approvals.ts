import { createHash, randomUUID } from "node:crypto";
import { type Prisma, type PrismaClient } from "@prisma/client";
import { Router, type RequestHandler } from "express";
import { requireIngestOperatorSession, requireSyncAccount, requireSyncScope } from "./auth";

const MAX_PENDING_PER_LISTING = 100;
const MAX_PENDING_PER_ACCOUNT = 500;
const MAX_APPROVAL_RESPONSE_BYTES = 512000;

function extractLegacyApprovals(listings: { source_metadata: Prisma.JsonValue }[]): unknown[] {
  return listings.flatMap(({ source_metadata: metadata }) =>
    metadata && typeof metadata === "object" && !Array.isArray(metadata) && Array.isArray(metadata.browserApprovalRequests)
      ? metadata.browserApprovalRequests
      : [],
  );
}

function fitApprovalBatch<TRequest, TLegacy>(requests: TRequest[], legacy: TLegacy[]): { requests: TRequest[]; legacy: TLegacy[] } {
  const boundedRequests: TRequest[] = [];
  const boundedLegacy: TLegacy[] = [];
  for (const item of requests) {
    if (boundedRequests.length >= MAX_PENDING_PER_ACCOUNT) break;
    boundedRequests.push(item);
    if (Buffer.byteLength(JSON.stringify({ schemaVersion: 2, requests: boundedRequests, legacy: boundedLegacy }), "utf8") > MAX_APPROVAL_RESPONSE_BYTES) {
      boundedRequests.pop();
      break;
    }
  }
  for (const item of legacy) {
    if (boundedRequests.length + boundedLegacy.length >= MAX_PENDING_PER_ACCOUNT) break;
    boundedLegacy.push(item);
    if (Buffer.byteLength(JSON.stringify({ schemaVersion: 2, requests: boundedRequests, legacy: boundedLegacy }), "utf8") > MAX_APPROVAL_RESPONSE_BYTES) {
      boundedLegacy.pop();
      break;
    }
  }
  return { requests: boundedRequests, legacy: boundedLegacy };
}

export function createOperatorBrowserApprovalRouter(prisma: PrismaClient) {
  const router = Router();
  registerBrowserApprovalRoutes(router, prisma, true);
  return router;
}

// These are proposals only. No backend route executes browser actions.
export function registerBrowserApprovalRoutes(router: Router, prisma: PrismaClient, operator = false) {
  if (operator) router.get("/browser-approvals", requireIngestOperatorSession, async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const rows = await prisma.browser_approvals.findMany({
        orderBy: { created_at: "desc" }, take: 100,
        select: { id: true, source_account: true, listing_id: true, status: true, created_at: true, proposal: true },
      });
      res.json({ approvals: rows });
    } catch (error) { next(error); }
  });
  router.get("/browser-approvals", requireSyncScope("browser-approvals:read"), requireSyncAccount, async (_req, res, next) => {
    try {
      const listings = await prisma.channel_listings.findMany({
        where: { external_account: { account_key: res.locals.sourceAccount, channel: { slug: "airbnb" } } },
        select: { source_metadata: true }, orderBy: { id: "asc" },
      });
      const requests = extractLegacyApprovals(listings);
      if (requests.length > MAX_PENDING_PER_ACCOUNT || Buffer.byteLength(JSON.stringify(requests), "utf8") > MAX_APPROVAL_RESPONSE_BYTES) {
        res.status(409).json({ error: "BROWSER_APPROVAL_QUEUE_REQUIRES_REVIEW" }); return;
      }
      res.json({ schemaVersion: 1, requests });
    } catch (error) { next(error); }
  });

  // Protocol 2 is deliberately a different path: older clients must not receive
  // new proposals that they would execute without first claiming them.
  router.get("/browser-approvals-v2", requireSyncScope("browser-approvals:read"), requireSyncAccount, async (_req, res, next) => {
    try {
      const sourceAccount = res.locals.sourceAccount as string;
      const [rows, listings] = await Promise.all([
        prisma.browser_approvals.findMany({ where: { source_account: sourceAccount, status: { in: ["pending", "claimed"] } }, orderBy: { created_at: "asc" }, take: MAX_PENDING_PER_ACCOUNT }),
        prisma.channel_listings.findMany({ where: { external_account: { account_key: sourceAccount, channel: { slug: "airbnb" } } }, select: { source_metadata: true }, orderBy: { id: "asc" } }),
      ]);
      const rawLegacy = extractLegacyApprovals(listings);
      const rawRequests = rows.map(row => ({ ...(row.proposal as object), state: row.status }));
      const { requests, legacy } = fitApprovalBatch(rawRequests, rawLegacy);
      res.json({ schemaVersion: 2, requests, legacy });
    } catch (error) { next(error); }
  });

  router.post("/browser-approvals-v2/:id/:action", requireSyncScope("browser-approvals:write"), requireSyncAccount, async (req, res, next) => {
    const { id, action } = req.params;
    const token: unknown = req.body?.token;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      || !["claim", "complete", "reject"].includes(action) || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
      res.status(400).json({ error: "INVALID_BROWSER_APPROVAL_ACTION" }); return;
    }
    const hash = createHash("sha256").update(token).digest("hex");
    const sourceAccount = res.locals.sourceAccount as string;
    try {
      const status = action === "claim" ? "claimed" : action === "complete" ? "completed" : "rejected";
      const where = { id, source_account: sourceAccount, status: action === "complete" ? "claimed" : "pending", ...(action === "complete" ? { claim_hash: hash } : {}) };
      const updated = await prisma.browser_approvals.updateMany({ where, data: { status, claim_hash: hash } });
      if (updated.count === 1) { res.json({ schemaVersion: 2, status }); return; }
      // An acknowledgement may be repeated, but a repeated claim never grants
      // execution: its original response may have been lost after commit.
      if (action !== "claim") {
        const existing = await prisma.browser_approvals.findFirst({ where: { id, source_account: sourceAccount, status, claim_hash: hash }, select: { id: true } });
        if (existing) { res.json({ schemaVersion: 2, status }); return; }
      }
      res.status(409).json({ error: "BROWSER_APPROVAL_NOT_AVAILABLE" });
    } catch (error) { next(error); }
  });

  const operatorAccount: RequestHandler = (req, res, next) => {
    // Same-origin UI only: authenticated cookies cannot authorize a cross-site proposal.
    const origin = req.get("Origin");
    if (!origin || origin !== `${req.protocol}://${req.get("host")}`) { res.status(403).json({ error: "OPERATOR_ORIGIN_DENIED" }); return; }
    if (typeof req.body?.sourceAccount !== "string" || !req.body.sourceAccount.trim()) { res.status(400).json({ error: "SOURCE_ACCOUNT_REQUIRED" }); return; }
    res.locals.sourceAccount = req.body.sourceAccount;
    next();
  };
  router.post("/browser-approvals", operator ? requireIngestOperatorSession : requireSyncScope("browser-approvals:write"), operator ? operatorAccount : requireSyncAccount, async (req, res, next) => {
    const { listingId, section, profile } = req.body ?? {};
    const fields: Record<string, string> = {
      title: "titleSection",
      guests: "maxGuests",
      description: "descriptions",
      amenities: "amenities",
      "arrival-directions": "arrivalGuide",
      "arrival-house-manual": "arrivalGuide",
      "arrival-checkin-out": "arrivalGuide",
    };
    if (typeof listingId !== "string" || !/^\d{5,}$/.test(listingId) || typeof section !== "string" || !Object.hasOwn(fields, section)
      || !profile || typeof profile !== "object" || Array.isArray(profile)) {
      res.status(400).json({ error: "INVALID_BROWSER_APPROVAL" }); return;
    }
    const value: unknown = profile[fields[section]];
    const arrivalFieldMap: Record<string, string> = {
      "arrival-directions": "directions",
      "arrival-house-manual": "houseManual",
      "arrival-checkin-out": "checkoutTime",
    };
    const arrivalField = arrivalFieldMap[section];
    const textFields = section === "title" ? ["mainTitle", "internalName"]
      : arrivalField ? [arrivalField]
      : ["listingDescription", "yourProperty", "guestAccess", "interactionWithGuests", "otherDetailsToNote"];
    const valid = section === "guests" ? Number.isInteger(value) && Number(value) >= 1
      : section === "amenities" ? Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string" && v.trim())
      : value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
        && Object.keys(value).every(key => textFields.includes(key))
        && Object.values(value).every(v => typeof v === "string") && Object.values(value).some(v => String(v).trim());
    // Only public listing content belongs in this queue. Operational credentials and
    // arrival details are intentionally outside the proposal contract.
    const text = JSON.stringify(value);
    if (!valid || Buffer.byteLength(text, "utf8") > 20000 || /(?:password|passcode|api[_ -]?key|access[_ -]?token|secret|wifi[_ -]?pass)\s*[:=]/i.test(text)) {
      res.status(400).json({ error: "INVALID_BROWSER_APPROVAL_VALUES" }); return;
    }
    const sourceAccount = res.locals.sourceAccount as string;
    const request = { id: randomUUID(), sourceAccount, listingId, section, profile: { [fields[section]]: value } };
    try {
      const found = await prisma.$transaction(async tx => {
        // Use the same account lock as JSON and file ingest. READ COMMITTED reads
        // metadata after acquiring it; no stale snapshot or serialization retry.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${sourceAccount}`}, 0))`;
        const listing = await tx.channel_listings.findFirst({
          where: { provider_listing_id: listingId, external_account: { account_key: sourceAccount, channel: { slug: "airbnb" } } },
          select: { id: true, source_metadata: true },
        });
        if (!listing) return false;
        const [pending, accountRows, accountListings] = await Promise.all([
          tx.browser_approvals.count({ where: { source_account: sourceAccount, listing_id: listingId, status: { in: ["pending", "claimed"] } } }),
          tx.browser_approvals.findMany({
            where: { source_account: sourceAccount, status: { in: ["pending", "claimed"] } },
            orderBy: { created_at: "asc" },
            take: MAX_PENDING_PER_ACCOUNT + 1,
          }),
          tx.channel_listings.findMany({
            where: { external_account: { account_key: sourceAccount, channel: { slug: "airbnb" } } },
            select: { source_metadata: true },
          }),
        ]);
        if (pending >= MAX_PENDING_PER_LISTING) return "full";
        const candidateRequests = [
          ...accountRows.map(row => ({ ...(row.proposal as object), state: row.status })),
          { ...request, state: "pending" },
        ];
        const legacy = extractLegacyApprovals(accountListings);
        if (
          candidateRequests.length + legacy.length > MAX_PENDING_PER_ACCOUNT ||
          Buffer.byteLength(JSON.stringify({ schemaVersion: 2, requests: candidateRequests, legacy }), "utf8") > MAX_APPROVAL_RESPONSE_BYTES
        ) {
          return "full";
        }
        await tx.browser_approvals.create({ data: { id: request.id, source_account: sourceAccount, listing_id: listingId, proposal: request as Prisma.InputJsonValue } });
        return true;
      });
      if (found === "full") { res.status(409).json({ error: "BROWSER_APPROVAL_QUEUE_FULL" }); return; }
      if (!found) { res.status(404).json({ error: "LISTING_NOT_FOUND" }); return; }
      res.status(201).json({ schemaVersion: 1, request });
    } catch (error) { next(error); }
  });
}
