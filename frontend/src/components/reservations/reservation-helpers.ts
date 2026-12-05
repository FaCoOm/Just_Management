import type {
  DirectBookingChannel,
  Reservation,
  ReservationSourceType,
  ReservationStatus,
} from "@/types/database";

export const RESERVATION_STATUS_ORDER: ReservationStatus[] = [
  "pending",
  "check_in_pending",
  "checked_in",
  "check_out_pending",
  "checked_out",
  "cancelled",
  "no_show",
];

export const RESERVATION_STATUS_CONFIG: Record<
  ReservationStatus,
  { label: string; className: string }
> = {
  pending: {
    label: "Pending",
    className: "bg-chart-4/10 text-chart-4 border-chart-4/20",
  },
  check_in_pending: {
    label: "Arriving",
    className: "bg-chart-1/10 text-chart-1 border-chart-1/20",
  },
  checked_in: {
    label: "Checked In",
    className:
      "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-400 dark:border-emerald-800",
  },
  check_out_pending: {
    label: "Departing",
    className:
      "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950 dark:text-amber-400 dark:border-amber-800",
  },
  checked_out: {
    label: "Checked Out",
    className: "bg-muted text-muted-foreground border-border",
  },
  cancelled: {
    label: "Cancelled",
    className:
      "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950 dark:text-rose-400 dark:border-rose-800",
  },
  no_show: {
    label: "No-Show",
    className:
      "bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-700",
  },
};

export const DIRECT_CHANNEL_OPTIONS: Array<{
  value: DirectBookingChannel;
  label: string;
}> = [
  { value: "direct", label: "Direct" },
  { value: "walk_in", label: "Walk-in" },
  { value: "phone", label: "Phone" },
  { value: "zalo", label: "Zalo / WhatsApp" },
  { value: "corporate", label: "Corporate" },
  { value: "other", label: "Other" },
];

export function toDateInputValue(value: string | null | undefined): string {
  if (!value) return "";
  return value.slice(0, 10);
}

export function calculateNights(checkIn: string, checkOut: string): number {
  const start = toDateInputValue(checkIn);
  const end = toDateInputValue(checkOut);
  if (!start || !end) return 0;
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.round((endMs - startMs) / 86_400_000));
}

export function stripOperationalTokens(notes: string | null | undefined): string {
  if (!notes) return "";
  return notes
    .replace(/(?:^|;\s*)booking_source=[^;]*/gi, "")
    .replace(/(?:^|;\s*)is_vip=(?:true|false)/gi, "")
    .replace(/^\s*;\s*|\s*;\s*$/g, "")
    .replace(/\s*;\s*;\s*/g, "; ")
    .trim();
}

export function getReservationSourceLabel(reservation: Reservation): string {
  if (reservation.booking_source) return reservation.booking_source;
  const parsed = (reservation.operational_notes || "")
    .match(/booking_source=([^;]+)/i)?.[1]
    ?.trim();
  return parsed || "Direct";
}

export function getReservationSourceType(
  reservation: Reservation,
): ReservationSourceType {
  if (reservation.source_type) return reservation.source_type;
  const label = getReservationSourceLabel(reservation).toLowerCase();
  if (["airbnb", "booking.com", "agoda", "expedia", "traveloka"].includes(label)) {
    return "ota";
  }
  return "direct";
}

export function isReservationVip(reservation: Reservation): boolean {
  if (typeof reservation.is_vip === "boolean") return reservation.is_vip;
  return /is_vip=true/i.test(reservation.operational_notes || "");
}

export function parseReservationError(
  error: unknown,
  fallback = "Reservation could not be saved.",
): { message: string; fields: Record<string, string> } {
  if (!error) return { message: "", fields: {} };
  if (!(error instanceof Error)) return { message: fallback, fields: {} };
  try {
    const parsed = JSON.parse(error.message) as {
      error?: string;
      errors?: Array<{ field: string; message: string }>;
    };
    return {
      message: parsed.error ?? fallback,
      fields: Object.fromEntries(
        (parsed.errors ?? []).map((item) => [item.field, item.message]),
      ),
    };
  } catch {
    return { message: error.message || fallback, fields: {} };
  }
}
