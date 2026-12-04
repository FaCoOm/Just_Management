import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import express from "express";
import { runDisposableVerification } from "../scripts/verify-ingestion-disposable";
import { createClerkTestFixture } from "./helpers/clerk-test-auth";

async function main() {
await runDisposableVerification(async () => {
  const { createPrivateApiBoundary } = await import("../src/operator-auth");
  const { createOtaOperatorRouter } = await import("../src/routes/ota-operator");
  const { processListingSync } = await import("../src/ingest/services/listings");
  const { processReservationSync } = await import("../src/ingest/services/reservations");
  const { createInventoryService } = await import("../src/routes/inventory-service");
  const { prisma: singleton } = await import("../src/lib/prisma");
  const db = new PrismaClient();
  const fixture = createClerkTestFixture("user_disposable_operator");
  process.env.CLERK_AUTH_ENABLED = "true";
  process.env.CLERK_OPERATOR_USER_ID = fixture.operatorUserId;
  process.env.CLERK_PUBLISHABLE_KEY = fixture.publishableKey;
  process.env.CLERK_SECRET_KEY = fixture.secretKey;
  process.env.CLERK_JWT_KEY = fixture.jwtKey;
  const authHeader = `Bearer ${fixture.signToken()}`;
  const app = express();
  app.use(express.json());
  app.use("/api", createPrivateApiBoundary());
  app.use("/api", createOtaOperatorRouter(db, () => false));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { console.error(error); res.status(500).json({ error: "INTERNAL" }); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const account = "phase2-recovery";
  const payload = { id: 12345, name: "Fixture listing", internalName: "MH - 05", extractedAt: "2026-01-02T00:00:00Z" };
  const post = async (id: string, action = "prepare", body: object = {}) => {
    const response = await fetch(`${base}/api/sync-dead-letters/${id}/${action}`, { method: "POST", headers: { Authorization: authHeader, origin: base, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(70_000) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    const channel = await db.channels.upsert({ where: { slug: "airbnb" }, update: {}, create: { slug: "airbnb", display_name: "Airbnb" } });
    await db.external_accounts.create({ data: { channel_id: channel.id, account_key: account, display_name: account } });
    const run = await db.sync_runs.create({ data: { source_type: "json", source_account: account, endpoint: "/api/ingest/listings" } });
    const original = await db.sync_dead_letters.create({ data: { sync_run_id: run.id, failure_code: "ROOM_NOT_IN_SOT", failure_reason: "fixture", normalized_payload: payload, created_at: new Date("2026-01-04T00:00:00Z") } });
    const candidate = await db.sync_dead_letters.create({ data: { sync_run_id: run.id, failure_code: "MALFORMED_FILE", failure_reason: "fixture", normalized_payload: { id: "12345", extractedAt: "2026-01-03T00:00:00Z" }, created_at: new Date("2026-01-01T00:00:00Z") } });
    for (const key of ["id", "providerListingId", "provider_listing_id", "listingId", "listing id"]) {
      await db.sync_dead_letters.update({ where: { id: candidate.id }, data: { normalized_payload: { [key]: 12345, extractedAt: "2026-01-03T00:00:00Z" } } });
      assert.deepEqual(await post(original.id), { status: 409, body: { error: "RECOVERY_SUPERSEDED" } });
      console.log(`PASS newer earlier-created MALFORMED_FILE numeric alias ${key}`);
    }
    for (const observation of [{ name: "unidentified" }, { id: "12345", extractedAt: "invalid" }, { name: "unidentified", extractedAt: "2026-01-03T00:00:00Z" }]) {
      await db.sync_dead_letters.update({ where: { id: candidate.id }, data: { normalized_payload: observation } });
      assert.equal((await post(original.id)).body.error, "RECOVERY_SUPERSEDED");
      console.log(`PASS unidentified/invalid fails closed ${JSON.stringify(observation)}`);
    }
    await db.sync_dead_letters.update({ where: { id: candidate.id }, data: { normalized_payload: { id: "12345", extractedAt: "2026-01-01T00:00:00Z" } } });
    const prepared = await post(original.id); assert.equal(prepared.status, 200); assert.equal(typeof prepared.body.listingId, "string");
    console.log("PASS older known observation does not block prepare");
    await db.sync_dead_letters.delete({ where: { id: candidate.id } });
    await db.sync_dead_letters.createMany({ data: Array.from({ length: 999 }, () => ({ sync_run_id: run.id, failure_code: "MALFORMED_FILE", failure_reason: "fixture", normalized_payload: { id: "unrelated" } })) });
    assert.equal((await post(original.id)).status, 200); console.log("PASS exactly 1000 observations");
    await db.sync_dead_letters.create({ data: { sync_run_id: run.id, failure_code: "MALFORMED_FILE", failure_reason: "fixture", normalized_payload: { id: "unrelated" } } });
    assert.equal((await post(original.id)).body.error, "RECOVERY_FRESHNESS_LIMIT"); console.log("PASS 1001 observations rejected");
    const plan = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT d.id, d.normalized_payload FROM sync_dead_letters d JOIN sync_runs r ON d.sync_run_id = r.id WHERE d.failure_code IN ('ROOM_NOT_IN_SOT','MALFORMED_FILE') AND r.source_account = 'phase2-recovery' AND r.endpoint IN ('/api/ingest/listings','/api/sync/v1/ingest/listings') ORDER BY d.id LIMIT 200`);
    console.log("QUERY_PLAN " + JSON.stringify(plan));
    await db.sync_dead_letters.deleteMany({ where: { sync_run_id: run.id, id: { not: original.id } } });
    const room = await db.rooms.findFirstOrThrow({ where: { property: { slug: "mh" } } });
    await db.listing_room_mappings.create({ data: { channel_listing_id: prepared.body.listingId as string, room_id: room.id } });
    const concurrent = await Promise.all([
      post(original.id, "retry", { listingId: prepared.body.listingId }),
      post(original.id, "prepare"),
      processListingSync(Buffer.from(JSON.stringify([{ id: "other-concurrent", name: "Concurrent", internalName: "MH - 05", extractedAt: "2026-01-03T00:00:00Z" }])), "application/json", account, false),
    ]);
    assert.equal(concurrent[0].status, 200); assert.ok([200, 409].includes(concurrent[1].status)); assert.equal(concurrent[2].deadLetters, 0);
    console.log("PASS concurrent prepare/retry and listing ingestion " + JSON.stringify(concurrent));

    const listingId = prepared.body.listingId as string;
    const secondRoom = await db.rooms.create({ data: { property_id: room.property_id, room_number: "phase2-composite" } });
    await db.listing_room_mappings.create({ data: { channel_listing_id: listingId, room_id: secondRoom.id, mapping_role: "composite" } });
    const booking = { confirmationCode: "phase2-booking", guestName: "Fixture guest", status: "Confirmed", checkInDate: "2026-12-10", checkOutDate: "2026-12-12", providerListingId: "12345" };
    const result = await processReservationSync(Buffer.from(JSON.stringify([booking])), "application/json", account, false);
    assert.equal(result.deadLetters, 1);
    const bookingLetter = await db.sync_dead_letters.findFirstOrThrow({ where: { sync_run_id: result.syncRunId } });
    assert.equal(bookingLetter.failure_code, "AMBIGUOUS_LISTING_MATCH");
    assert.equal(await db.reservations.count({ where: { guest_name: "Fixture guest" } }), 0);
    console.log("PASS composite reservation dead-lettered without automatic room allocation");

    const reservation = await db.reservations.create({ data: { property_id: room.property_id, primary_room_id: room.id, guest_name: "Archive fixture", check_in_date: new Date("2026-01-01"), check_out_date: new Date("2026-01-02"), status: "checked_out" } });
    await db.reservation_room_allocations.create({ data: { reservation_id: reservation.id, room_id: room.id } });
    await db.folios.create({ data: { reservation_id: reservation.id, property_id: room.property_id } });
    assert.deepEqual(await createInventoryService(db).removeRoom(room.id), { removal: "archive" });
    const archived = await db.rooms.findUniqueOrThrow({ where: { id: room.id } });
    assert.equal(archived.is_active, false); assert.ok(archived.archived_at);
    const archivedMapping = await db.listing_room_mappings.findFirstOrThrow({ where: { room_id: room.id, channel_listing_id: listingId } });
    assert.equal(archivedMapping.status, "archived"); assert.ok(archivedMapping.archived_at);
    assert.equal((await db.reservations.findUniqueOrThrow({ where: { id: reservation.id } })).primary_room_id, room.id);
    assert.equal(await db.reservation_room_allocations.count({ where: { reservation_id: reservation.id, room_id: room.id } }), 1);
    assert.equal(await db.folios.count({ where: { reservation_id: reservation.id } }), 1);
    console.log("PASS referenced room archived; mappings archived; reservation, allocation and folio preserved");

  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await Promise.all([db.$disconnect(), singleton.$disconnect()]);
    delete process.env.CLERK_AUTH_ENABLED;
    delete process.env.CLERK_OPERATOR_USER_ID;
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_JWT_KEY;
  }
});
}
main().catch(error => { console.error(error); process.exitCode = 1; });
