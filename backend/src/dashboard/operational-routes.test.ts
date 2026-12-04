import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
  const archived = { id: "00000000-0000-4000-8000-000000000001", property_id: "property", created_at: new Date("2026-01-01T00:00:00Z"), archived_at: new Date("2026-06-03T03:00:00Z"), is_active: false };
  const replacement = { id: "00000000-0000-4000-8000-000000000002", property_id: "property", created_at: new Date("2026-06-02T18:00:00Z"), archived_at: null, is_active: true };
  const rooms = [archived, replacement];
  const reservation = { id: "stay", property_id: "property", primary_room_id: archived.id, status: "checked_out", check_in_date: new Date("2026-06-01"), check_out_date: new Date("2026-06-05"), reservation_room_allocations: [{ room_id: archived.id }], operational_notes: "", created_at: new Date() };
  return { db: {
    $connect: vi.fn(), $queryRaw: vi.fn(),
    rooms: {
      findMany: vi.fn(async ({ where }: { where?: { is_active?: boolean } }) => where?.is_active ? [replacement] : rooms),
      findUnique: vi.fn(async ({ where }: { where: { id: string; is_active?: boolean } }) => rooms.find(r => r.id === where.id && (where.is_active === undefined || r.is_active === where.is_active)) ?? null),
    },
    properties: { findMany: vi.fn().mockResolvedValue([{ id: "property", total_rooms: 1 }]) },
    reservations: { findMany: vi.fn().mockResolvedValue([reservation]) },
    guest_requests: { findMany: vi.fn().mockResolvedValue([]) },
    maintenance_issues: { findMany: vi.fn().mockResolvedValue([]) },
  } };
});
vi.mock("../lib/prisma", () => ({ prisma: db }));
vi.mock("../ingest/watchers/folder", () => ({ startFolderWatcher: vi.fn() }));

describe("operational room routes", () => {
  let server: Server;
  let base: string;
  const handlers = new Map(["SIGTERM", "SIGINT"].map(signal => [signal, new Set(process.listeners(signal))]));

  beforeAll(async () => {
    vi.stubEnv("CLERK_AUTH_ENABLED", "false");
    let ready!: (server: Server) => void;
    const listening = new Promise<Server>(resolve => { ready = resolve; });
    const listen = express.application.listen;
    const spy = vi.spyOn(express.application, "listen").mockImplementation(function (this: express.Application) {
      const instance = listen.call(this, 0, "127.0.0.1");
      instance.once("listening", () => ready(instance));
      return instance;
    });
    await import("../index");
    server = await listening;
    spy.mockRestore();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    for (const [signal, previous] of handlers) {
      for (const listener of process.listeners(signal)) if (!previous.has(listener)) process.removeListener(signal, listener as NodeJS.SignalsListener);
    }
    vi.unstubAllEnvs();
  });

  it("hides archived room details and keeps active room details accessible", async () => {
    expect((await fetch(`${base}/api/rooms/00000000-0000-4000-8000-000000000001`)).status).toBe(404);
    expect((await fetch(`${base}/api/rooms/00000000-0000-4000-8000-000000000002`)).status).toBe(200);
  });

  it("uses date-effective inventory in dashboard and statistics series", async () => {
    const expected = [
      { date: "2026-06-02", totalRooms: 1, occupied: 1, available: 0 },
      { date: "2026-06-03", totalRooms: 1, occupied: 0, available: 1 },
    ];
    const dashboard = await fetch(`${base}/api/dashboard/summary?date=2026-06-02&days=2`).then(r => r.json());
    const stats = await fetch(`${base}/api/stats/occupancy?end_date=2026-06-03&days=2`).then(r => r.json());
    expect(dashboard.occupancySeries).toEqual(expected);
    expect(stats).toEqual(expected);
    expect(dashboard.rooms.map((r: { id: string }) => r.id)).toEqual(["00000000-0000-4000-8000-000000000002"]);
  });
});
