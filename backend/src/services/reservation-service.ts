import { randomInt } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { operationsEvents } from "../events/operations-events.js";
import { computeBalance } from "./folio-service.js";
import { lockActiveReservationRoom } from "./reservation-room.js";

export const RESERVATION_STATUSES = new Set([
  "pending",
  "check_in_pending",
  "checked_in",
  "check_out_pending",
  "checked_out",
  "cancelled",
  "no_show",
]);

export const DIRECT_BOOKING_CHANNELS = [
  "direct",
  "walk_in",
  "phone",
  "zalo",
  "corporate",
  "other",
] as const;

export type DirectBookingChannel = (typeof DIRECT_BOOKING_CHANNELS)[number];

export const DIRECT_CHANNEL_LABELS: Record<DirectBookingChannel, string> = {
  direct: "Direct",
  walk_in: "Walk-in",
  phone: "Phone",
  zalo: "Zalo / WhatsApp",
  corporate: "Corporate",
  other: "Other",
};

const DIRECT_CHANNEL_SET = new Set<string>(DIRECT_BOOKING_CHANNELS);
const ACTIVE_OCCUPANCY_EXCLUDED_STATUSES = ["cancelled", "no_show", "checked_out"];
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BOOKING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const RESERVATION_LIST_SELECT = {
  id: true,
  property_id: true,
  primary_room_id: true,
  status: true,
  check_in_date: true,
  check_out_date: true,
  guest_name: true,
  guest_phone: true,
  guest_email: true,
  adult_count: true,
  child_count: true,
  infant_count: true,
  guest_count: true,
  operational_notes: true,
  guest_notes: true,
  created_at: true,
  updated_at: true,
  reservation_room_allocations: {
    select: {
      id: true,
      reservation_id: true,
      room_id: true,
      allocation_role: true,
      sort_order: true,
      notes: true,
      created_at: true,
      updated_at: true,
    },
    orderBy: { sort_order: "asc" as const },
  },
  reservation_external_refs: {
    select: {
      id: true,
      confirmation_code: true,
      payload_metadata: true,
      channel: {
        select: {
          slug: true,
          display_name: true,
        },
      },
    },
    orderBy: { created_at: "asc" as const },
  },
} satisfies Prisma.reservationsSelect;

export type ReservationSelectedRow = Prisma.reservationsGetPayload<{
  select: typeof RESERVATION_LIST_SELECT;
}>;

export interface EnrichedReservationDto {
  id: string;
  property_id: string;
  primary_room_id: string | null;
  status: string;
  check_in_date: Date | string;
  check_out_date: Date | string;
  guest_name: string;
  guest_phone: string | null;
  guest_email: string | null;
  adult_count: number;
  child_count: number;
  infant_count: number;
  guest_count: number;
  operational_notes: string;
  guest_notes: string;
  created_at: Date | string;
  updated_at: Date | string;
  reservation_room_allocations: ReservationSelectedRow["reservation_room_allocations"];
  booking_code: string | null;
  booking_source: string;
  booking_channel: string;
  source_type: "ota" | "direct";
  is_vip: boolean;
}

export interface ValidationIssue {
  field: string;
  message: string;
}

export type ReservationServiceResult =
  | { status: 200 | 201; body: EnrichedReservationDto }
  | { status: 400 | 404 | 409; body: { error: string; errors?: ValidationIssue[] } };

function toDateOnly(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

function toDateKey(input: Date | string): string {
  return new Date(input).toISOString().slice(0, 10);
}

function isValidDateKey(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const date = toDateOnly(value);
  return !Number.isNaN(date.getTime()) && toDateKey(date) === value;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function bodyString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  return typeof val === "string" ? val.trim() : "";
}

function bodyInt(body: Record<string, unknown>, key: string, fallback: number): number {
  const val = body[key];
  if (typeof val === "number" && Number.isFinite(val)) return Math.floor(val);
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number.parseInt(val, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
  }
  return fallback;
}

function optionalBodyString(body: Record<string, unknown>, key: string, maxLength?: number): string | null {
  const val = body[key];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (trimmed === "") return null;
  return maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

export function stripOperationalTokens(notes: string): string {
  return notes
    .replace(/(?:^|;\s*)booking_source=[^;]*/gi, "")
    .replace(/(?:^|;\s*)is_vip=(?:true|false)/gi, "")
    .replace(/^\s*;\s*|\s*;\s*$/g, "")
    .replace(/\s*;\s*;\s*/g, "; ")
    .trim();
}

export function composeOperationalNotes(
  cleanNotes: string,
  opts: { bookingSource?: string | null; isVip?: boolean },
): string {
  const tokens: string[] = [];
  if (opts.bookingSource) tokens.push(`booking_source=${opts.bookingSource}`);
  if (opts.isVip) tokens.push("is_vip=true");
  const stripped = stripOperationalTokens(cleanNotes);
  if (stripped) tokens.push(stripped);
  return tokens.join("; ").slice(0, 1000);
}

function isDirectChannel(value: string): value is DirectBookingChannel {
  return DIRECT_CHANNEL_SET.has(value);
}

function findDirectChannelByLabel(label: string | undefined): DirectBookingChannel {
  if (!label) return "direct";
  const normalized = label.trim().toLowerCase();
  for (const [key, display] of Object.entries(DIRECT_CHANNEL_LABELS)) {
    if (display.toLowerCase() === normalized || key === normalized) {
      return key as DirectBookingChannel;
    }
  }
  return "direct";
}

export function enrichReservationDto(row: ReservationSelectedRow): EnrichedReservationDto {
  const { reservation_external_refs: refs = [], ...rest } = row;
  const otaRef = refs.find((ref) => ref.channel?.slug && ref.channel.slug !== "direct");
  const primaryRef = otaRef ?? refs[0];
  const sourceType: "ota" | "direct" = otaRef ? "ota" : "direct";

  const notesBookingSource = row.operational_notes
    .match(/booking_source=([^;]+)/i)?.[1]
    ?.trim();

  let bookingChannel = "direct";
  let bookingSource = notesBookingSource || "Direct";

  if (otaRef) {
    bookingChannel = otaRef.channel.slug;
    bookingSource = otaRef.channel.display_name || otaRef.channel.slug;
  } else if (primaryRef) {
    const metadata = asObject(primaryRef.payload_metadata);
    const salesChannel = typeof metadata.sales_channel === "string" ? metadata.sales_channel : "";
    if (isDirectChannel(salesChannel)) {
      bookingChannel = salesChannel;
      bookingSource = DIRECT_CHANNEL_LABELS[salesChannel];
    } else if (notesBookingSource) {
      bookingChannel = findDirectChannelByLabel(notesBookingSource);
      bookingSource = notesBookingSource;
    }
  } else if (notesBookingSource) {
    bookingChannel = findDirectChannelByLabel(notesBookingSource);
    bookingSource = notesBookingSource;
  }

  return {
    ...rest,
    booking_code: primaryRef?.confirmation_code ?? null,
    booking_source: bookingSource,
    booking_channel: bookingChannel,
    source_type: sourceType,
    is_vip: /is_vip=true/i.test(row.operational_notes || ""),
  };
}

export async function generateDirectBookingCode(
  tx: Prisma.TransactionClient,
  vietnamToday: string,
): Promise<string> {
  const datePart = vietnamToday.replace(/-/g, "").slice(2, 8);
  for (let attempt = 0; attempt < 10; attempt++) {
    let suffix = "";
    for (let i = 0; i < 4; i++) {
      suffix += BOOKING_CODE_ALPHABET[randomInt(0, BOOKING_CODE_ALPHABET.length)];
    }
    const candidate = `DIR-${datePart}-${suffix}`;
    const existing = await tx.reservation_external_refs.findFirst({
      where: { confirmation_code: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }
  throw new Error("Could not generate a unique direct booking code");
}

async function checkRoomOverlap(
  tx: Prisma.TransactionClient,
  params: {
    roomId: string;
    checkInDate: Date;
    checkOutDate: Date;
    excludeReservationId?: string;
  },
) {
  return tx.reservations.findFirst({
    where: {
      ...(params.excludeReservationId ? { id: { not: params.excludeReservationId } } : {}),
      status: { notIn: ACTIVE_OCCUPANCY_EXCLUDED_STATUSES },
      check_in_date: { lt: params.checkOutDate },
      check_out_date: { gt: params.checkInDate },
      OR: [
        { primary_room_id: params.roomId },
        { reservation_room_allocations: { some: { room_id: params.roomId } } },
      ],
    },
    select: {
      id: true,
      guest_name: true,
      check_in_date: true,
      check_out_date: true,
    },
  });
}

async function ensureDirectExternalRef(
  tx: Prisma.TransactionClient,
  params: {
    reservationId: string;
    bookingCode: string | null;
    bookingChannel: DirectBookingChannel;
  },
): Promise<{ conflict: boolean }> {
  const channel = await tx.channels.upsert({
    where: { slug: "direct" },
    update: {},
    create: { slug: "direct", display_name: "Direct" },
  });
  const account = await tx.external_accounts.upsert({
    where: { channel_id_account_key: { channel_id: channel.id, account_key: "direct-sales" } },
    update: {},
    create: { channel_id: channel.id, account_key: "direct-sales", display_name: "Direct Sales" },
  });

  if (params.bookingCode) {
    const duplicate = await tx.reservation_external_refs.findFirst({
      where: {
        channel_id: channel.id,
        external_account_id: account.id,
        confirmation_code: params.bookingCode,
        reservation_id: { not: params.reservationId },
      },
      select: { id: true },
    });
    if (duplicate) {
      return { conflict: true };
    }
  }

  const existing = await tx.reservation_external_refs.findFirst({
    where: { reservation_id: params.reservationId, channel_id: channel.id },
    select: { id: true, payload_metadata: true },
  });

  const nextMetadata = {
    ...(existing ? asObject(existing.payload_metadata) : {}),
    sales_channel: params.bookingChannel,
  } as Prisma.InputJsonValue;

  if (existing) {
    await tx.reservation_external_refs.update({
      where: { id: existing.id },
      data: {
        external_account_id: account.id,
        confirmation_code: params.bookingCode,
        source_status: "direct",
        payload_metadata: nextMetadata,
      },
    });
  } else {
    await tx.reservation_external_refs.create({
      data: {
        reservation_id: params.reservationId,
        channel_id: channel.id,
        external_account_id: account.id,
        confirmation_code: params.bookingCode,
        source_status: "direct",
        payload_metadata: nextMetadata,
      },
    });
  }

  return { conflict: false };
}

export async function createReservation(
  prisma: PrismaClient,
  rawBody: unknown,
  vietnamToday: string,
): Promise<ReservationServiceResult> {
  const body = asObject(rawBody);
  const errors: ValidationIssue[] = [];

  const propertyId = bodyString(body, "property_id");
  const primaryRoomId = bodyString(body, "primary_room_id") || null;
  const guestName = bodyString(body, "guest_name");
  const checkInDate = bodyString(body, "check_in_date");
  const checkOutDate = bodyString(body, "check_out_date");
  const status = bodyString(body, "status") || "pending";
  const adultCount = bodyInt(body, "adult_count", 1);
  const childCount = bodyInt(body, "child_count", 0);
  const infantCount = bodyInt(body, "infant_count", 0);
  const guestCount = bodyInt(body, "guest_count", adultCount + childCount + infantCount);
  const bookingChannelRaw = bodyString(body, "booking_channel") || "direct";
  const customBookingCode = optionalBodyString(body, "booking_code", 64);
  const isVip = body.is_vip === true;

  if (!propertyId) errors.push({ field: "property_id", message: "property_id is required" });
  if (!guestName) errors.push({ field: "guest_name", message: "guest_name is required" });
  if (guestName.length > 200) errors.push({ field: "guest_name", message: "guest_name must be 200 characters or fewer" });
  if (!isValidDateKey(checkInDate)) errors.push({ field: "check_in_date", message: "check_in_date must be YYYY-MM-DD" });
  if (!isValidDateKey(checkOutDate)) errors.push({ field: "check_out_date", message: "check_out_date must be YYYY-MM-DD" });
  if (isValidDateKey(checkInDate) && isValidDateKey(checkOutDate) && checkInDate >= checkOutDate) {
    errors.push({ field: "check_out_date", message: "check_out_date must be after check_in_date" });
  }
  if (!RESERVATION_STATUSES.has(status)) errors.push({ field: "status", message: "Invalid reservation status" });
  if (!isDirectChannel(bookingChannelRaw)) {
    errors.push({ field: "booking_channel", message: "Invalid direct booking channel" });
  }
  if (adultCount < 1) errors.push({ field: "adult_count", message: "adult_count must be at least 1" });
  if (childCount < 0) errors.push({ field: "child_count", message: "child_count must be 0 or greater" });
  if (infantCount < 0) errors.push({ field: "infant_count", message: "infant_count must be 0 or greater" });
  if (guestCount < adultCount) errors.push({ field: "guest_count", message: "guest_count must be at least adult_count" });

  if (errors.length > 0) {
    return { status: 400, body: { error: "Invalid reservation", errors } };
  }

  const bookingChannel = bookingChannelRaw as DirectBookingChannel;
  const property = await prisma.properties.findUnique({ where: { id: propertyId }, select: { id: true } });
  if (!property) {
    return {
      status: 404,
      body: { error: "Property not found", errors: [{ field: "property_id", message: "Property not found" }] },
    };
  }

  const checkIn = toDateOnly(checkInDate);
  const checkOut = toDateOnly(checkOutDate);
  const rawOperationalNotes = optionalBodyString(body, "operational_notes", 1000) ?? "";
  const operationalNotes = composeOperationalNotes(rawOperationalNotes, {
    bookingSource: DIRECT_CHANNEL_LABELS[bookingChannel],
    isVip: isVip || /is_vip=true/i.test(rawOperationalNotes),
  });

  const outcome = await prisma.$transaction(async (tx) => {
    if (primaryRoomId) {
      const roomActive = await lockActiveReservationRoom(tx, primaryRoomId, propertyId);
      if (!roomActive) {
        return {
          status: 404 as const,
          body: {
            error: "Room not found",
            errors: [{ field: "primary_room_id", message: "Room not found for selected property" }],
          },
        };
      }
      if (!ACTIVE_OCCUPANCY_EXCLUDED_STATUSES.includes(status)) {
        const overlap = await checkRoomOverlap(tx, {
          roomId: primaryRoomId,
          checkInDate: checkIn,
          checkOutDate: checkOut,
        });
        if (overlap) {
          return {
            status: 409 as const,
            body: {
              error: `Room is already booked by ${overlap.guest_name} (${toDateKey(overlap.check_in_date)} to ${toDateKey(overlap.check_out_date)})`,
              errors: [{ field: "primary_room_id", message: `Overlaps with ${overlap.guest_name}'s stay` }],
            },
          };
        }
      }
    }

    const bookingCode = customBookingCode ?? (await generateDirectBookingCode(tx, vietnamToday));

    const created = await tx.reservations.create({
      data: {
        property_id: propertyId,
        primary_room_id: primaryRoomId,
        status,
        check_in_date: checkIn,
        check_out_date: checkOut,
        guest_name: guestName,
        guest_phone: optionalBodyString(body, "guest_phone", 80),
        guest_email: optionalBodyString(body, "guest_email", 160),
        adult_count: adultCount,
        child_count: childCount,
        infant_count: infantCount,
        guest_count: guestCount,
        operational_notes: operationalNotes,
        guest_notes: optionalBodyString(body, "guest_notes", 1000) ?? "",
      },
      select: { id: true },
    });

    const refResult = await ensureDirectExternalRef(tx, {
      reservationId: created.id,
      bookingCode,
      bookingChannel,
    });
    if (refResult.conflict) {
      throw new BookingCodeConflictError(bookingCode);
    }

    if (primaryRoomId) {
      await tx.reservation_room_allocations.create({
        data: {
          reservation_id: created.id,
          room_id: primaryRoomId,
          allocation_role: "stay",
          sort_order: 1,
        },
      });
    }

    if (status === "checked_in") {
      await tx.folios.create({
        data: { reservation_id: created.id, property_id: propertyId },
      });
    }

    const row = await tx.reservations.findUniqueOrThrow({
      where: { id: created.id },
      select: RESERVATION_LIST_SELECT,
    });

    return { status: 201 as const, body: enrichReservationDto(row) };
  }).catch((error: unknown) => {
    if (error instanceof BookingCodeConflictError) {
      return {
        status: 409 as const,
        body: {
          error: `Booking code ${error.code} is already in use`,
          errors: [{ field: "booking_code", message: "Booking code already exists" }],
        },
      };
    }
    throw error;
  });

  return outcome;
}

class BookingCodeConflictError extends Error {
  constructor(public readonly code: string) {
    super(`Booking code ${code} conflict`);
  }
}

export async function updateReservation(
  prisma: PrismaClient,
  reservationId: string,
  rawBody: unknown,
  vietnamToday: string,
): Promise<ReservationServiceResult> {
  const existing = await prisma.reservations.findUnique({
    where: { id: reservationId },
    include: {
      reservation_external_refs: {
        include: { channel: { select: { slug: true, display_name: true } } },
        orderBy: { created_at: "asc" },
      },
      reservation_room_allocations: true,
      folio: { include: { line_items: true, payments: true } },
    },
  });

  if (!existing) {
    return { status: 404, body: { error: "Reservation not found" } };
  }

  const body = asObject(rawBody);
  const errors: ValidationIssue[] = [];
  const isOta = existing.reservation_external_refs.some((ref) => ref.channel.slug !== "direct");

  if (isOta && (hasOwn(body, "booking_code") || hasOwn(body, "booking_channel") || body.generate_booking_code === true)) {
    errors.push({ field: "booking_code", message: "OTA booking reference cannot be modified" });
  }

  const nextPropertyId = hasOwn(body, "property_id") ? bodyString(body, "property_id") : existing.property_id;
  if (!nextPropertyId) errors.push({ field: "property_id", message: "property_id cannot be empty" });

  let nextPrimaryRoomId = existing.primary_room_id;
  if (hasOwn(body, "primary_room_id")) {
    nextPrimaryRoomId = body.primary_room_id === null ? null : (bodyString(body, "primary_room_id") || null);
  }

  const nextStatus = hasOwn(body, "status") ? bodyString(body, "status") : existing.status;
  if (!RESERVATION_STATUSES.has(nextStatus)) {
    errors.push({ field: "status", message: "Invalid reservation status" });
  }

  const nextCheckInStr = hasOwn(body, "check_in_date")
    ? bodyString(body, "check_in_date")
    : toDateKey(existing.check_in_date);
  const nextCheckOutStr = hasOwn(body, "check_out_date")
    ? bodyString(body, "check_out_date")
    : toDateKey(existing.check_out_date);

  if (!isValidDateKey(nextCheckInStr)) errors.push({ field: "check_in_date", message: "check_in_date must be YYYY-MM-DD" });
  if (!isValidDateKey(nextCheckOutStr)) errors.push({ field: "check_out_date", message: "check_out_date must be YYYY-MM-DD" });
  if (isValidDateKey(nextCheckInStr) && isValidDateKey(nextCheckOutStr) && nextCheckInStr >= nextCheckOutStr) {
    errors.push({ field: "check_out_date", message: "check_out_date must be after check_in_date" });
  }

  const nextGuestName = hasOwn(body, "guest_name") ? bodyString(body, "guest_name") : existing.guest_name;
  if (!nextGuestName) errors.push({ field: "guest_name", message: "guest_name is required" });
  if (nextGuestName.length > 200) errors.push({ field: "guest_name", message: "guest_name must be 200 characters or fewer" });

  const nextAdultCount = hasOwn(body, "adult_count") ? bodyInt(body, "adult_count", -1) : existing.adult_count;
  const nextChildCount = hasOwn(body, "child_count") ? bodyInt(body, "child_count", -1) : existing.child_count;
  const nextInfantCount = hasOwn(body, "infant_count") ? bodyInt(body, "infant_count", -1) : existing.infant_count;
  const computedTotal = nextAdultCount + nextChildCount + nextInfantCount;
  const nextGuestCount = hasOwn(body, "guest_count")
    ? bodyInt(body, "guest_count", computedTotal)
    : (hasOwn(body, "adult_count") || hasOwn(body, "child_count") || hasOwn(body, "infant_count")
        ? computedTotal
        : existing.guest_count);

  if (nextAdultCount < 1) errors.push({ field: "adult_count", message: "adult_count must be at least 1" });
  if (nextChildCount < 0) errors.push({ field: "child_count", message: "child_count must be 0 or greater" });
  if (nextInfantCount < 0) errors.push({ field: "infant_count", message: "infant_count must be 0 or greater" });
  if (nextGuestCount < nextAdultCount) errors.push({ field: "guest_count", message: "guest_count must be at least adult_count" });

  const existingDirectRef = existing.reservation_external_refs.find((ref) => ref.channel.slug === "direct");
  const existingSalesChannel = (() => {
    const raw = asObject(existingDirectRef?.payload_metadata).sales_channel;
    return typeof raw === "string" && isDirectChannel(raw) ? raw : "direct";
  })();

  let nextBookingChannel: DirectBookingChannel = existingSalesChannel;
  if (!isOta && hasOwn(body, "booking_channel")) {
    const rawChannel = bodyString(body, "booking_channel");
    if (!isDirectChannel(rawChannel)) {
      errors.push({ field: "booking_channel", message: "Invalid direct booking channel" });
    } else {
      nextBookingChannel = rawChannel;
    }
  }

  let requestedBookingCode: string | null | undefined;
  if (!isOta && body.generate_booking_code === true) {
    requestedBookingCode = undefined; // resolved inside transaction
  } else if (!isOta && hasOwn(body, "booking_code")) {
    const trimmed = optionalBodyString(body, "booking_code", 64);
    if (trimmed === null && body.booking_code !== null && typeof body.booking_code === "string" && body.booking_code.trim() === "") {
      if (existingDirectRef?.confirmation_code) {
        errors.push({ field: "booking_code", message: "Booking code cannot be cleared; use Generate Code instead" });
      } else {
        requestedBookingCode = null;
      }
    } else {
      requestedBookingCode = trimmed;
    }
  }

  if (errors.length > 0) {
    return { status: 400, body: { error: "Invalid reservation update", errors } };
  }

  if (existing.status === "checked_out" && (nextStatus === "cancelled" || nextStatus === "no_show")) {
    return { status: 409, body: { error: "Checked-out reservations cannot be marked cancelled or no-show" } };
  }

  if (nextPropertyId !== existing.property_id) {
    const property = await prisma.properties.findUnique({ where: { id: nextPropertyId }, select: { id: true } });
    if (!property) {
      return {
        status: 404,
        body: { error: "Property not found", errors: [{ field: "property_id", message: "Property not found" }] },
      };
    }
  }

  const nextCheckIn = toDateOnly(nextCheckInStr);
  const nextCheckOut = toDateOnly(nextCheckOutStr);
  const nextGuestPhone = hasOwn(body, "guest_phone")
    ? optionalBodyString(body, "guest_phone", 80)
    : existing.guest_phone;
  const nextGuestEmail = hasOwn(body, "guest_email")
    ? optionalBodyString(body, "guest_email", 160)
    : existing.guest_email;
  const nextGuestNotes = hasOwn(body, "guest_notes")
    ? (optionalBodyString(body, "guest_notes", 1000) ?? "")
    : existing.guest_notes;

  const existingIsVip = /is_vip=true/i.test(existing.operational_notes || "");
  const nextIsVip = hasOwn(body, "is_vip") ? body.is_vip === true : existingIsVip;
  const baseCleanNotes = hasOwn(body, "operational_notes")
    ? stripOperationalTokens(optionalBodyString(body, "operational_notes", 1000) ?? "")
    : stripOperationalTokens(existing.operational_notes || "");

  const existingSourceToken = existing.operational_notes.match(/booking_source=([^;]+)/i)?.[1]?.trim() ?? null;
  const nextOperationalNotes = composeOperationalNotes(baseCleanNotes, {
    bookingSource: isOta ? existingSourceToken : DIRECT_CHANNEL_LABELS[nextBookingChannel],
    isVip: nextIsVip,
  });

  const roomChanged = nextPrimaryRoomId !== existing.primary_room_id;
  const transitioningToCheckedIn = existing.status !== "checked_in" && nextStatus === "checked_in";
  const transitioningToCheckedOut = existing.status !== "checked_out" && nextStatus === "checked_out";

  const outcome = await prisma.$transaction(async (tx) => {
    if (nextPrimaryRoomId) {
      const roomActive = await lockActiveReservationRoom(tx, nextPrimaryRoomId, nextPropertyId);
      if (!roomActive) {
        return {
          status: 404 as const,
          body: {
            error: "Room not found",
            errors: [{ field: "primary_room_id", message: "Room not found for selected property" }],
          },
        };
      }
      if (!ACTIVE_OCCUPANCY_EXCLUDED_STATUSES.includes(nextStatus)) {
        const overlap = await checkRoomOverlap(tx, {
          roomId: nextPrimaryRoomId,
          checkInDate: nextCheckIn,
          checkOutDate: nextCheckOut,
          excludeReservationId: reservationId,
        });
        if (overlap) {
          return {
            status: 409 as const,
            body: {
              error: `Room is already booked by ${overlap.guest_name} (${toDateKey(overlap.check_in_date)} to ${toDateKey(overlap.check_out_date)})`,
              errors: [{ field: "primary_room_id", message: `Overlaps with ${overlap.guest_name}'s stay` }],
            },
          };
        }
      }
    }

    await tx.reservations.update({
      where: { id: reservationId },
      data: {
        property_id: nextPropertyId,
        primary_room_id: nextPrimaryRoomId,
        status: nextStatus,
        check_in_date: nextCheckIn,
        check_out_date: nextCheckOut,
        guest_name: nextGuestName,
        guest_phone: nextGuestPhone,
        guest_email: nextGuestEmail,
        adult_count: nextAdultCount,
        child_count: nextChildCount,
        infant_count: nextInfantCount,
        guest_count: nextGuestCount,
        operational_notes: nextOperationalNotes,
        guest_notes: nextGuestNotes,
      },
    });

    if (roomChanged) {
      await tx.reservation_room_allocations.deleteMany({
        where: { reservation_id: reservationId, allocation_role: "stay" },
      });
      if (nextPrimaryRoomId) {
        await tx.reservation_room_allocations.upsert({
          where: { reservation_id_room_id: { reservation_id: reservationId, room_id: nextPrimaryRoomId } },
          update: { allocation_role: "stay", sort_order: 1 },
          create: {
            reservation_id: reservationId,
            room_id: nextPrimaryRoomId,
            allocation_role: "stay",
            sort_order: 1,
          },
        });
      }
    }

    if (!isOta && (body.generate_booking_code === true || hasOwn(body, "booking_code") || hasOwn(body, "booking_channel"))) {
      const nextCode = body.generate_booking_code === true
        ? await generateDirectBookingCode(tx, vietnamToday)
        : (requestedBookingCode !== undefined
            ? requestedBookingCode
            : (existingDirectRef?.confirmation_code ?? null));

      const refResult = await ensureDirectExternalRef(tx, {
        reservationId,
        bookingCode: nextCode,
        bookingChannel: nextBookingChannel,
      });
      if (refResult.conflict && nextCode) {
        throw new BookingCodeConflictError(nextCode);
      }
    }

    if (transitioningToCheckedIn) {
      const existingFolio = existing.folio ?? (await tx.folios.findUnique({ where: { reservation_id: reservationId } }));
      if (!existingFolio) {
        await tx.folios.create({
          data: { reservation_id: reservationId, property_id: nextPropertyId },
        });
      }
    }

    if (transitioningToCheckedOut && existing.folio && existing.folio.status === "open") {
      const totals = computeBalance(existing.folio.line_items, existing.folio.payments);
      await tx.folios.update({
        where: { id: existing.folio.id },
        data: {
          status: "finalized",
          subtotal_amount: totals.subtotal,
          paid_amount: totals.paid,
          balance_amount: totals.balance,
          finalized_at: new Date(),
        },
      });
    }

    const updated = await tx.reservations.findUniqueOrThrow({
      where: { id: reservationId },
      select: RESERVATION_LIST_SELECT,
    });

    return { status: 200 as const, body: enrichReservationDto(updated) };
  }).catch((error: unknown) => {
    if (error instanceof BookingCodeConflictError) {
      return {
        status: 409 as const,
        body: {
          error: `Booking code ${error.code} is already in use`,
          errors: [{ field: "booking_code", message: "Booking code already exists" }],
        },
      };
    }
    throw error;
  });

  if (outcome.status === 200 && transitioningToCheckedOut) {
    const roomIds = new Set<string>();
    if (nextPrimaryRoomId) roomIds.add(nextPrimaryRoomId);
    for (const allocation of outcome.body.reservation_room_allocations) {
      roomIds.add(allocation.room_id);
    }
    if (roomIds.size > 0) {
      operationsEvents.emitCheckoutCompleted({
        reservationId,
        propertyId: nextPropertyId,
        roomIds: [...roomIds],
        occurredAt: new Date().toISOString(),
      });
    }
  }

  return outcome;
}
