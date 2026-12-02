import { createHash } from "node:crypto";
import { type NextFunction, type Request, type Response, type Router } from "express";
import { type Prisma, type PrismaClient } from "@prisma/client";
import { createRequest, type GuestRequestPrisma } from "../services/guest-request-service";
import { registerBrowserApprovalRoutes } from "./browser-approvals";
import { registerListingProfileRoutes } from "./listing-profiles";
import { createSyncRouter, readSyncConfig, requireSyncAccount, requireSyncScope, type SyncConfig, type SyncCredential } from "./auth";

const reservationSelect = {
  id: true, property_id: true, primary_room_id: true, status: true,
  check_in_date: true, check_out_date: true, guest_name: true, guest_count: true,
} satisfies Prisma.reservationsSelect;
const experienceSelect = {
  id: true, reservation_id: true, stay_type: true, experience_notes: true, guest_request_content: true,
} satisfies Prisma.stay_experiencesSelect;

function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => { void handler(req, res).catch(next); };
}

function accountFilter(sourceAccount: string): Prisma.reservationsWhereInput {
  return { reservation_external_refs: { some: { channel: { slug: "airbnb" }, external_account: { account_key: sourceAccount } } } };
}

function parseIdempotencyKey(raw: string | undefined): { ok: true; key: string | null } | { ok: false } {
  if (raw === undefined) return { ok: true, key: null };
  const key = raw.trim();
  if (key.length === 0 || key.length > 128 || !/^[\x20-\x7E]+$/.test(key)) return { ok: false };
  return { ok: true, key };
}

function hashGuestRequest(input: {
  sourceAccount: string;
  reservation_id: string;
  request_type: string;
  priority: string | null;
  description: string | null;
  notes: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sourceAccount: input.sourceAccount,
        reservation_id: input.reservation_id.toLowerCase(),
        request_type: input.request_type.trim(),
        priority: input.priority ?? "medium",
        description: input.description,
        notes: input.notes,
      }),
    )
    .digest("hex");
}

export function registerSyncRoutes(
  prisma: PrismaClient,
  registerIngest: (router: Router) => void,
  config: SyncConfig | null = readSyncConfig(),
) {
  const router = createSyncRouter(config);
  registerBrowserApprovalRoutes(router, prisma);
  registerListingProfileRoutes(router, prisma);
  router.get("/status", (_req, res) => {
    const credential = res.locals.syncCredential as SyncCredential;
    res.json({ ok: true, schemaVersion: 1, scopes: credential.scopes });
  });

  router.post("/ingest/listings", requireSyncScope("ingest:listings"), requireSyncAccount);
  router.post("/ingest/reservations", requireSyncScope("ingest:reservations"), requireSyncAccount);
  registerIngest(router);

  router.get("/operations", requireSyncScope("operations:read"), requireSyncAccount, route(async (req, res) => {
    const sourceAccount = res.locals.sourceAccount as string;
    const date = req.query.date ?? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      res.status(400).json({ error: "INVALID_DATE" }); return;
    }
    if (req.query.includeSensitive !== undefined && req.query.includeSensitive !== "true" && req.query.includeSensitive !== "false") {
      res.status(400).json({ error: "INVALID_SENSITIVE_OPT_IN" }); return;
    }
    const includeSensitive = req.query.includeSensitive === "true";
    if (includeSensitive && !(res.locals.syncCredential as SyncCredential).scopes.includes("rooms:sensitive")) {
      res.status(403).json({ error: "SYNC_SCOPE_DENIED", scope: "rooms:sensitive" }); return;
    }
    const listings = await prisma.channel_listings.findMany({
      where: { external_account: { account_key: sourceAccount, channel: { slug: "airbnb" } } },
      select: { id: true, provider_listing_id: true, title: true, internal_name: true, public_url: true,
        listing_room_mappings: { where: { status: "active", archived_at: null }, select: { room_id: true } } },
      orderBy: { id: "asc" },
    });
    const roomIds = [...new Set(listings.flatMap(listing => listing.listing_room_mappings.map(mapping => mapping.room_id)))];
    const day = new Date(`${date}T00:00:00.000Z`);
    const scope = accountFilter(sourceAccount);
    const [rooms, arrivals, departures, stayExperiences] = await Promise.all([
      prisma.rooms.findMany({ where: { id: { in: roomIds } }, select: { id: true, property_id: true, room_number: true, status: true, ...(includeSensitive ? { passcode: true } : {}) }, orderBy: { id: "asc" } }),
      prisma.reservations.findMany({ where: { ...scope, check_in_date: day, status: { notIn: ["cancelled", "no_show"] } }, select: reservationSelect, orderBy: { id: "asc" } }),
      prisma.reservations.findMany({ where: { ...scope, check_out_date: day, status: { notIn: ["cancelled", "no_show"] } }, select: reservationSelect, orderBy: { id: "asc" } }),
      prisma.stay_experiences.findMany({ where: { reservation: { ...scope, check_in_date: { lte: day }, check_out_date: { gte: day } } }, select: experienceSelect, orderBy: { id: "asc" } }),
    ]);
    res.json({ schemaVersion: 1, listings, rooms, arrivals, departures, stayExperiences });
  }));

  router.get("/reservations/lookup", requireSyncScope("operations:read"), requireSyncAccount, route(async (req, res) => {
    const { providerReservationId, confirmationCode } = req.query;
    if ((!providerReservationId && !confirmationCode) || (providerReservationId !== undefined && (typeof providerReservationId !== "string" || !providerReservationId.trim())) || (confirmationCode !== undefined && (typeof confirmationCode !== "string" || !confirmationCode.trim()))) {
      res.status(422).json({ error: "RESERVATION_REFERENCE_REQUIRED" }); return;
    }
    const reservations = await prisma.reservations.findMany({
      where: { reservation_external_refs: { some: {
        channel: { slug: "airbnb" }, external_account: { account_key: res.locals.sourceAccount as string },
        ...(providerReservationId ? { provider_reservation_id: providerReservationId as string } : {}),
        ...(confirmationCode ? { confirmation_code: confirmationCode as string } : {}),
      } } }, select: reservationSelect, take: 2, orderBy: { id: "asc" },
    });
    res.json({ reservations });
  }));

  router.post("/guest-requests", requireSyncScope("guest-requests:write"), requireSyncAccount, route(async (req, res) => {
    const parsedKey = parseIdempotencyKey(req.get("Idempotency-Key"));
    if (!parsedKey.ok) {
      res.status(400).json({ error: "INVALID_IDEMPOTENCY_KEY" }); return;
    }
    const body = req.body as Record<string, unknown>;
    const { reservation_id, request_type, priority, description, notes } = body;
    if (typeof reservation_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reservation_id)
      || typeof request_type !== "string" || !request_type.trim() || request_type.length > 200
      || (description !== undefined && (typeof description !== "string" || description.length > 10000))
      || (notes !== undefined && (typeof notes !== "string" || notes.length > 10000))
      || (priority !== undefined && (typeof priority !== "string" || !["low", "medium", "high", "urgent"].includes(priority)))) {
      res.status(400).json({ error: "INVALID_GUEST_REQUEST" }); return;
    }
    const sourceAccount = res.locals.sourceAccount as string;
    if (parsedKey.key === null) {
      const reservation = await prisma.reservations.findFirst({ where: { id: reservation_id, ...accountFilter(sourceAccount) }, select: reservationSelect });
      if (!reservation) { res.status(404).json({ error: "RESERVATION_NOT_FOUND" }); return; }
      // Derive the links from booking truth; client-supplied room/property/assignment fields are never trusted.
      const result = await createRequest(prisma as unknown as GuestRequestPrisma, {
        reservation_id, request_type, priority, description, notes,
        room_id: reservation.primary_room_id, property_id: reservation.property_id,
      });
      res.status(result.status).json(result.body);
      return;
    }

    const endpoint = "/api/sync/v1/guest-requests";
    const idempotencyKey = parsedKey.key;
    const hash = hashGuestRequest({
      sourceAccount,
      reservation_id,
      request_type,
      priority: priority ?? null,
      description: description ?? null,
      notes: notes ?? null,
    });
    const outcome = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${sourceAccount}`}, 0))`;
      const existing = await tx.sync_runs.findFirst({
        where: { source_account: sourceAccount, endpoint, idempotency_key: idempotencyKey },
      });
      if (existing) {
        if (existing.request_hash !== hash || existing.response_summary === null || existing.response_summary === undefined) {
          return { status: 409 as const, body: { error: "IDEMPOTENCY_KEY_REUSE_MISMATCH" } };
        }
        return { status: 200 as const, body: existing.response_summary };
      }
      const reservation = await tx.reservations.findFirst({
        where: { id: reservation_id, ...accountFilter(sourceAccount) },
        select: reservationSelect,
      });
      if (!reservation) {
        return { status: 404 as const, body: { error: "RESERVATION_NOT_FOUND" } };
      }
      // Derive the links from booking truth; client-supplied room/property/assignment fields are never trusted.
      const result = await createRequest(tx as unknown as GuestRequestPrisma, {
        reservation_id, request_type, priority, description, notes,
        room_id: reservation.primary_room_id, property_id: reservation.property_id,
      });
      if (result.status === 201) {
        const responseSummary = JSON.parse(JSON.stringify(result.body)) as Prisma.InputJsonValue;
        await tx.sync_runs.create({
          data: {
            source_type: "extension-json",
            source_account: sourceAccount,
            endpoint,
            is_dry_run: false,
            status: "completed",
            idempotency_key: idempotencyKey,
            request_hash: hash,
            response_summary: responseSummary,
          },
        });
      }
      return { status: result.status, body: result.body };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  // Terminate here: unknown sync paths must never fall through to existing unauthenticated APIs.
  router.use((_req, res) => { res.status(404).json({ error: "SYNC_ROUTE_NOT_FOUND" }); });
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (error as { status?: number }).status;
    res.status(status === 400 || status === 413 ? status : 500).json({ error: status === 400 ? "INVALID_JSON" : status === 413 ? "PAYLOAD_TOO_LARGE" : "SYNC_INTERNAL_ERROR" });
  });
  return router;
}
