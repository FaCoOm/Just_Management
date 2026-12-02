import { Prisma } from "@prisma/client";
import { extractReservations, parseSourceFile } from "../normalizer";
import { createEmptyIngestSummary, type IngestSummaryResponse } from "../contracts";
import { resolveReservationListing } from "../lib/listing-resolution";
import type { SyncExecutionOptions } from "./sync-options";
import { prisma } from "../../lib/prisma";
import { lockActiveReservationRoom } from "../../services/reservation-room";

function toValidDate(value: string | null): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10) ? date : null;
}

const PROTECTED_OPERATIONAL_STATUSES = ["checked_in", "check_out_pending", "checked_out"] as const;
const PROTECTED_OPERATIONAL_STATUS_SET = new Set<string>(PROTECTED_OPERATIONAL_STATUSES);

function isRecordNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2025"
  );
}

function sourceStatus(rawStatus: string): string {
  const status = rawStatus.toLowerCase();
  if (["currently hosting", "arriving today", "ongoing", "checked_in"].includes(status)) return "checked_in";
  if (["review guest", "past guest", "checkout today", "checked_out"].includes(status)) return "checked_out";
  if (["canceled", "cancelled"].includes(status)) return "cancelled";
  return "pending";
}

export interface ReservationSyncOptions extends SyncExecutionOptions {
  replaceMode?: boolean;
}

export async function processReservationSync(
  buffer: Buffer,
  mimeType: string,
  sourceAccount: string,
  isDryRun: boolean,
  sourceFile = "upload",
  options: ReservationSyncOptions = {},
): Promise<IngestSummaryResponse> {
  const summary = createEmptyIngestSummary("reservations", isDryRun);
  if (options.replaceMode) {
    summary.errors.push({ code: "REPLACE_MODE_UNSUPPORTED", field: "replaceMode", message: "Reservation replacement is disabled because it cannot safely preserve historical bookings. Use incremental import." });
    return summary;
  }
  let rows: Record<string, unknown>[];
  try { rows = parseSourceFile(buffer, mimeType, sourceFile); }
  catch (error) {
    summary.errors.push({ code: "MALFORMED_FILE", message: error instanceof Error ? error.message : "Failed to parse file" });
    return summary;
  }
  const reservations = extractReservations(rows);
  summary.processed = reservations.length;
  const db = options.client ?? prisma;
  if (options.syncRunId) summary.syncRunId = options.syncRunId;
  else if (!isDryRun) {
    const run = await db.sync_runs.create({ data: {
      source_type: options.sourceType ?? (mimeType === "application/json" ? "json" : "multipart"),
      source_account: sourceAccount, endpoint: "/api/ingest/reservations", is_dry_run: false,
    } });
    summary.syncRunId = run.id;
  }
  const channel = isDryRun
    ? await db.channels.findUnique({ where: { slug: "airbnb" } })
    : await db.channels.upsert({ where: { slug: "airbnb" }, update: {}, create: { slug: "airbnb", display_name: "Airbnb" } });
  const account = channel ? (isDryRun
    ? await db.external_accounts.findUnique({ where: { channel_id_account_key: { channel_id: channel.id, account_key: sourceAccount } } })
    : await db.external_accounts.upsert({
      where: { channel_id_account_key: { channel_id: channel.id, account_key: sourceAccount } },
      update: { last_sync_started_at: new Date() },
      create: { channel_id: channel.id, account_key: sourceAccount, display_name: sourceAccount },
    })) : null;
  if (options.sourceType === "extension-json") summary.recordOutcomes = [];
  for (const reservation of reservations) {
    const before = [summary.created, summary.updated, summary.skipped, summary.deadLetters];
    const work = async (tx: Prisma.TransactionClient) => {
      const checkIn = toValidDate(reservation.checkInDate);
      const checkOut = toValidDate(reservation.checkOutDate);
      const bookedAt = toValidDate(reservation.bookedAt);
      const auditCounts = [reservation.adultCount, reservation.childCount, reservation.infantCount].map(value => Number.isInteger(value) && value >= 0 ? value : 0);
      const importRow = !isDryRun && channel && account ? await tx.provider_reservation_import_rows.create({ data: {
        channel_id: channel.id, external_account_id: account.id, source_file: sourceFile,
        source_row_number: reservation.sourceRowNumber, provider_reservation_id: reservation.providerReservationId,
        confirmation_code: reservation.confirmationCode, provider_listing_id: reservation.providerListingId,
        raw_status: reservation.rawStatus, guest_name: reservation.guestName || "Unknown", guest_contact: reservation.guestPhone,
        adult_count: auditCounts[0], child_count: auditCounts[1], infant_count: auditCounts[2], guest_count: auditCounts.reduce((sum, value) => sum + value, 0),
        check_in_date: checkIn, check_out_date: checkOut, booked_at: bookedAt,
        listing_alias_value: reservation.listingTitle, raw_payload: reservation.rawPayload as Prisma.InputJsonValue,
      } }) : null;
      let reason = "";
      let code = "UNRESOLVED_LISTING";
      if (!reservation.confirmationCode || /^REV_/i.test(reservation.confirmationCode) || /^REV_/i.test(reservation.providerReservationId ?? "")) {
        reason = "A verified confirmation code is required; synthetic DOM identifiers cannot create bookings.";
        code = "MISSING_CONFIRMATION_CODE";
      } else if (!checkIn || !checkOut || checkOut <= checkIn) {
        reason = "Full valid check-in/check-out dates with a year and positive stay are required.";
        code = "MALFORMED_FILE";
      } else if (!reservation.guestName || [reservation.adultCount, reservation.childCount, reservation.infantCount].some(value => !Number.isInteger(value) || value < 0)) {
        reason = "Guest name and non-negative guest counts are required.";
        code = "MALFORMED_FILE";
      }
      const refs = !reason && channel && account ? await tx.reservation_external_refs.findMany({ where: {
        channel_id: channel.id, external_account_id: account.id,
        OR: [{ confirmation_code: reservation.confirmationCode }, ...(reservation.providerReservationId ? [{ provider_reservation_id: reservation.providerReservationId }] : [])],
      }, include: { reservation: true } }) : [];
      if (refs.length > 1) { reason = "Provider identifiers refer to different external references."; code = "AMBIGUOUS_RESERVATION_REFERENCE"; }
      const existingRef = refs[0];
      const match = !reason && !existingRef && account ? await resolveReservationListing(tx, account.id, reservation.listingTitle ?? "", reservation.providerListingId, !isDryRun) : null;
      const resolution = match?.resolution;
      if (!reason && !existingRef && !resolution) { reason = match?.error?.reason ?? "Could not resolve an active listing/room in the source account."; code = match?.error?.code ?? code; }
      if (reason || (!existingRef && !resolution) || !channel || !account || !checkIn || !checkOut) {
        if (!isDryRun && importRow) {
          await tx.provider_reservation_import_rows.update({ where: { id: importRow.id }, data: { resolution_status: "unresolved", resolution_notes: reason } });
          await tx.sync_dead_letters.create({ data: { sync_run_id: summary.syncRunId, source_file: sourceFile,
            source_row_number: reservation.sourceRowNumber, failure_code: code, failure_reason: reason,
            normalized_payload: reservation.rawPayload as Prisma.InputJsonValue } });
        }
        summary.deadLetters++;
        return;
      }
      if (!existingRef && resolution) {
        const activeRoom = isDryRun
          ? await tx.rooms.findFirst({ where: { id: resolution.roomId, property_id: resolution.propertyId, is_active: true }, select: { id: true } })
          : await lockActiveReservationRoom(tx, resolution.roomId, resolution.propertyId);
        if (!activeRoom) {
          const reason = "The resolved room is no longer active for this property.";
          if (!isDryRun && importRow) {
            await tx.provider_reservation_import_rows.update({ where: { id: importRow.id }, data: { resolution_status: "unresolved", resolution_notes: reason } });
            await tx.sync_dead_letters.create({ data: { sync_run_id: summary.syncRunId, source_file: sourceFile,
              source_row_number: reservation.sourceRowNumber, failure_code: "UNRESOLVED_LISTING", failure_reason: reason,
              normalized_payload: reservation.rawPayload as Prisma.InputJsonValue } });
          }
          summary.deadLetters++;
          return;
        }
      }
      if (isDryRun) { if (existingRef) summary.updated++; else summary.created++; return; }
      const normalizedStatus = sourceStatus(reservation.rawStatus);
      let reservationId: string;
      if (existingRef) {
        reservationId = existingRef.reservation_id;
        const observed = reservation.observedGuestCounts;
        // Source facts never overwrite operational status, room decisions, allocations or notes.
        // Re-ingest cancellation may cancel pre-arrival bookings, but must not overwrite in-house/checked-out stays.
        const baseUpdateData = {
          check_in_date: checkIn, check_out_date: checkOut, guest_name: reservation.guestName,
          ...(reservation.guestPhone ? { guest_phone: reservation.guestPhone } : {}),
          ...(observed.adult || observed.child || observed.infant ? {
            ...(observed.adult ? { adult_count: reservation.adultCount } : {}),
            ...(observed.child ? { child_count: reservation.childCount } : {}),
            ...(observed.infant ? { infant_count: reservation.infantCount } : {}),
            guest_count: (observed.adult ? reservation.adultCount : existingRef.reservation.adult_count)
              + (observed.child ? reservation.childCount : existingRef.reservation.child_count)
              + (observed.infant ? reservation.infantCount : existingRef.reservation.infant_count),
          } : {}),
        };
        const shouldApplyCancel =
          normalizedStatus === "cancelled" &&
          !PROTECTED_OPERATIONAL_STATUS_SET.has(existingRef.reservation.status);
        if (shouldApplyCancel) {
          try {
            await tx.reservations.update({
              where: { id: reservationId, status: { notIn: [...PROTECTED_OPERATIONAL_STATUSES] } },
              data: { ...baseUpdateData, status: "cancelled" },
            });
          } catch (error) {
            if (!isRecordNotFoundError(error)) throw error;
            await tx.reservations.update({ where: { id: reservationId }, data: baseUpdateData });
          }
        } else {
          await tx.reservations.update({ where: { id: reservationId }, data: baseUpdateData });
        }
        await tx.reservation_external_refs.update({ where: { id: existingRef.id }, data: {
          confirmation_code: reservation.confirmationCode,
          ...(reservation.providerReservationId ? { provider_reservation_id: reservation.providerReservationId } : {}),
          raw_status: reservation.rawStatus, source_status: normalizedStatus, ...(bookedAt ? { booked_at: bookedAt } : {}),
          last_synced_at: new Date(), payload_metadata: { ...(existingRef.payload_metadata && typeof existingRef.payload_metadata === "object" && !Array.isArray(existingRef.payload_metadata) ? existingRef.payload_metadata : {}), latest_observation: reservation.rawPayload } as Prisma.InputJsonValue,
        } });
        summary.updated++;
      } else {
        if (!resolution) throw new Error("Missing resolution for new reservation");
        const created = await tx.reservations.create({ data: {
          property_id: resolution.propertyId, primary_room_id: resolution.roomId, status: normalizedStatus,
          check_in_date: checkIn, check_out_date: checkOut, guest_name: reservation.guestName, guest_phone: reservation.guestPhone,
          adult_count: reservation.adultCount, child_count: reservation.childCount, infant_count: reservation.infantCount,
          guest_count: reservation.adultCount + reservation.childCount + reservation.infantCount,
        } });
        reservationId = created.id;
        await tx.reservation_external_refs.create({ data: {
          reservation_id: reservationId, channel_id: channel.id, external_account_id: account.id, channel_listing_id: resolution.listingId,
          confirmation_code: reservation.confirmationCode, provider_reservation_id: reservation.providerReservationId,
          raw_status: reservation.rawStatus, source_status: normalizedStatus, booked_at: bookedAt, last_synced_at: new Date(),
          payload_metadata: { latest_observation: reservation.rawPayload } as Prisma.InputJsonValue,
        } });
        await tx.reservation_room_allocations.create({ data: { reservation_id: reservationId, room_id: resolution.roomId, allocation_role: "stay" } });
        summary.created++;
      }
      if (importRow) await tx.provider_reservation_import_rows.update({ where: { id: importRow.id }, data: {
        resolution_status: "resolved", resolution_method: existingRef ? "existing-reference" : resolution!.method, resolved_channel_listing_id: existingRef ? existingRef.channel_listing_id : resolution!.listingId, reservation_id: reservationId,
      } });
    };
    if (options.client || isDryRun) await work(db);
    else await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${sourceAccount}`}, 0))`;
      await work(tx);
    });
    if (summary.recordOutcomes) {
      const after = [summary.created, summary.updated, summary.skipped, summary.deadLetters];
      const changed = after.map((count, index) => count - before[index]);
      if (changed.reduce((sum, count) => sum + count, 0) !== 1 || changed.some(count => count < 0 || count > 1)) throw new Error("Invalid reservation outcome");
      summary.recordOutcomes.push({ index: reservation.sourceRowNumber - 2, status: (["created", "updated", "skipped", "deadLetter"] as const)[changed.indexOf(1)] });
    }
  }
  if (!isDryRun) await db.sync_runs.update({ where: { id: summary.syncRunId }, data: {
    status: "completed", finished_at: new Date(), processed_count: summary.processed, created_count: summary.created,
    updated_count: summary.updated, skipped_count: summary.skipped, dead_letter_count: summary.deadLetters,
  } });
  return summary;
}
