import { Prisma, type PrismaClient } from "@prisma/client";
import { Router, type RequestHandler } from "express";
import { requireIngestOperatorSession } from "../sync/auth";
import { createInventoryService, InventoryError, type RoomInput, type TypeInput } from "./inventory-service";
import { applyBulkRoomStatusUpdate, isRoomStatus } from "../room-status";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (x: unknown): x is string => typeof x === "string" && uuid.test(x);
const text = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max && x.trim() === x;
const optionalText = (x: unknown, max: number): x is string | null => x === null || text(x, max);
function roomInput(body: unknown): RoomInput | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!validId(b.propertyId) || !text(b.name, 200) || !text(b.number, 100) || !(b.roomTypeId === null || validId(b.roomTypeId)) ||
      !Number.isInteger(b.floor) || (b.floor as number) < -20 || (b.floor as number) > 500 || !text(b.status, 100) ||
      !optionalText(b.displayTitleOverride, 500) || !(b.primaryTitleListingId === undefined || b.primaryTitleListingId === null || validId(b.primaryTitleListingId)) || !(b.passcode === undefined || b.passcode === null || (typeof b.passcode === "string" && b.passcode.length <= 500))) return null;
  return { propertyId: b.propertyId, name: b.name, number: b.number, roomTypeId: b.roomTypeId, floor: b.floor as number, status: b.status, displayTitleOverride: b.displayTitleOverride, ...(b.primaryTitleListingId !== undefined ? { primaryTitleListingId: b.primaryTitleListingId as string | null } : {}), ...(b.passcode !== undefined ? { passcode: b.passcode as string | null } : {}) };
}
function typeInput(body: unknown): TypeInput | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!text(b.code, 100) || !text(b.family, 200) || !text(b.title, 200) || !optionalText(b.otaName, 500) ||
      !Number.isInteger(b.maxOccupancy) || (b.maxOccupancy as number) < 1 || (b.maxOccupancy as number) > 1000 || typeof b.dynamicTitleFromOta !== "boolean") return null;
  return { code: b.code, family: b.family, title: b.title, otaName: b.otaName, maxOccupancy: b.maxOccupancy as number, dynamicTitleFromOta: b.dynamicTitleFromOta };
}
export function createInventoryOperatorRouter(db: PrismaClient, isAllowedOrigin: (origin: string) => boolean = () => false) {
  const router = Router(); const service = createInventoryService(db);
  const originGuard: RequestHandler = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const origin = req.get("Origin");
    if (!["GET", "HEAD"].includes(req.method) && (!origin || (origin !== `${req.protocol}://${req.get("host")}` && !isAllowedOrigin(origin)))) { res.status(403).json({ error: "OPERATOR_ORIGIN_DENIED" }); return; }
    next();
  };
  router.use(requireIngestOperatorSession, originGuard);
  const run = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(error => {
      if (error instanceof InventoryError) { res.status(error.status).json({ error: error.code, ...(error.details ? { details: error.details } : {}) }); return; }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010" && error.meta?.code === "40P01") { res.status(409).json({ error: "INVENTORY_CONFLICT" }); return; }
      if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2003", "P2014", "P2025", "P2034"].includes(error.code)) { res.status(409).json({ error: "INVENTORY_CONFLICT" }); return; }
      next(error);
    });
  };
  router.get("/rooms", run(async (_req, res) => { res.json({ rooms: await service.listRooms() }); }));
  router.post("/rooms/bulk-status", run(async (req, res) => {
    const ids: unknown = req.body?.roomIds; const status: unknown = req.body?.status;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every(validId) || new Set(ids.map(id => id.toLowerCase())).size !== ids.length || !isRoomStatus(status)) { res.status(400).json({ error: "INVALID_BULK_STATUS" }); return; }
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const result = await applyBulkRoomStatusUpdate(db, ids.map(id => id.toLowerCase()).sort(), status, today);
    res.status(result.status).json(result.body);
  }));
  router.get("/room-types", run(async (_req, res) => { res.json({ roomTypes: await service.listTypes() }); }));
  router.post("/rooms", run(async (req, res) => { const input = roomInput(req.body); if (!input) { res.status(400).json({ error: "INVALID_ROOM" }); return; } res.status(201).json({ room: await service.createRoom(input) }); }));
  router.patch("/rooms/:id", run(async (req, res) => { const input = roomInput(req.body); if (!validId(req.params.id) || !input) { res.status(400).json({ error: "INVALID_ROOM" }); return; } res.json({ room: await service.updateRoom(req.params.id, input) }); }));
  router.patch("/rooms/:id/primary-title-listing", run(async (req, res) => { const value: unknown = req.body?.primaryTitleListingId; if (!validId(req.params.id) || !(value === null || validId(value))) { res.status(400).json({ error: "INVALID_PRIMARY_TITLE_LISTING" }); return; } res.json({ room: await service.setPrimaryTitleListing(req.params.id, value) }); }));
  router.get("/rooms/:id/removal-preflight", run(async (req, res) => { if (!validId(req.params.id)) { res.status(400).json({ error: "INVALID_ROOM" }); return; } res.json(await service.preflightRoom(req.params.id)); }));
  router.delete("/rooms/:id", run(async (req, res) => { if (!validId(req.params.id)) { res.status(400).json({ error: "INVALID_ROOM" }); return; } res.json(await service.removeRoom(req.params.id)); }));
  router.post("/room-types", run(async (req, res) => { const input = typeInput(req.body); if (!input) { res.status(400).json({ error: "INVALID_ROOM_TYPE" }); return; } res.status(201).json({ roomType: await service.createType(input) }); }));
  router.patch("/room-types/:id", run(async (req, res) => { const input = typeInput(req.body); if (!validId(req.params.id) || !input) { res.status(400).json({ error: "INVALID_ROOM_TYPE" }); return; } res.json({ roomType: await service.updateType(req.params.id, input) }); }));
  router.delete("/room-types/:id", run(async (req, res) => { if (!validId(req.params.id)) { res.status(400).json({ error: "INVALID_ROOM_TYPE" }); return; } await service.archiveType(req.params.id); res.status(204).end(); }));
  router.post("/room-types/:id/reassign", run(async (req, res) => { if (!validId(req.params.id) || !validId(req.body?.targetTypeId)) { res.status(400).json({ error: "INVALID_ROOM_TYPE" }); return; } res.json(await service.reassignType(req.params.id, req.body.targetTypeId)); }));
  return router;
}
