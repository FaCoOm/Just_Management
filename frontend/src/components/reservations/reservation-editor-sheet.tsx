import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { dashboardKeys } from "@/lib/query-keys";
import { createRestRepositories } from "@/lib/repositories";
import { formatVietnamDate } from "@/lib/vietnam-time";
import {
  AlertCircle,
  Copy,
  Loader2,
  LogIn,
  LogOut,
  Receipt,
  RefreshCw,
  RotateCcw,
  Save,
  Star,
} from "lucide-react";
import type {
  DirectBookingChannel,
  Property,
  Reservation,
  ReservationStatus,
  ReservationUpdateInput,
  Room,
} from "@/types/database";
import {
  calculateNights,
  DIRECT_CHANNEL_OPTIONS,
  getReservationSourceLabel,
  getReservationSourceType,
  isReservationVip,
  parseReservationError,
  RESERVATION_STATUS_CONFIG,
  RESERVATION_STATUS_ORDER,
  stripOperationalTokens,
  toDateInputValue,
} from "./reservation-helpers";

interface ReservationEditorSheetProps {
  reservation: Reservation | null;
  properties: Property[];
  rooms: Room[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTaxExport: (reservationId: string, checkOutDate: string | null) => void;
  taxExporting: boolean;
}

interface EditorFormState {
  propertyId: string;
  primaryRoomId: string;
  checkInDate: string;
  checkOutDate: string;
  guestName: string;
  guestPhone: string;
  guestEmail: string;
  adultCount: string;
  childCount: string;
  infantCount: string;
  isVip: boolean;
  bookingChannel: DirectBookingChannel;
  bookingCode: string;
  generateBookingCode: boolean;
  guestNotes: string;
  operationalNotes: string;
}

function toDirectChannel(value: string | undefined): DirectBookingChannel {
  const found = DIRECT_CHANNEL_OPTIONS.find((opt) => opt.value === value);
  return found ? found.value : "direct";
}

function buildInitialForm(reservation: Reservation): EditorFormState {
  return {
    propertyId: reservation.property_id,
    primaryRoomId: reservation.primary_room_id ?? "",
    checkInDate: toDateInputValue(reservation.check_in_date),
    checkOutDate: toDateInputValue(reservation.check_out_date),
    guestName: reservation.guest_name,
    guestPhone: reservation.guest_phone ?? "",
    guestEmail: reservation.guest_email ?? "",
    adultCount: String(reservation.adult_count),
    childCount: String(reservation.child_count),
    infantCount: String(reservation.infant_count),
    isVip: isReservationVip(reservation),
    bookingChannel: toDirectChannel(reservation.booking_channel),
    bookingCode: reservation.booking_code ?? "",
    generateBookingCode: false,
    guestNotes: reservation.guest_notes ?? "",
    operationalNotes: stripOperationalTokens(reservation.operational_notes),
  };
}

export function ReservationEditorSheet({
  reservation,
  properties,
  rooms,
  open,
  onOpenChange,
  onTaxExport,
  taxExporting,
}: ReservationEditorSheetProps) {
  const queryClient = useQueryClient();
  const repos = useMemo(() => createRestRepositories(), []);
  const [form, setForm] = useState<EditorFormState | null>(null);
  const [initialSnapshot, setInitialSnapshot] = useState<EditorFormState | null>(null);
  const [confirmStatus, setConfirmStatus] = useState<ReservationStatus | null>(null);

  useEffect(() => {
    if (reservation && open) {
      const next = buildInitialForm(reservation);
      setForm(next);
      setInitialSnapshot(next);
    } else if (!open) {
      setConfirmStatus(null);
    }
  }, [reservation, open]);

  const invalidateReservationQueries = () => {
    void queryClient.invalidateQueries({ queryKey: dashboardKeys.reservations });
    void queryClient.invalidateQueries({ queryKey: dashboardKeys.rooms });
    void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
  };

  const saveMutation = useMutation({
    mutationFn: ({ id, input }: { id: string; input: ReservationUpdateInput }) =>
      repos.reservations.update(id, input),
    onSuccess: (updated) => {
      const next = buildInitialForm(updated);
      setForm(next);
      setInitialSnapshot(next);
      invalidateReservationQueries();
      toast.success("Reservation updated");
    },
    onError: (err) => {
      const parsed = parseReservationError(err, "Failed to update reservation.");
      toast.error(parsed.message);
    },
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: ReservationStatus }) =>
      repos.reservations.update(id, { status }),
    onSuccess: (updated) => {
      invalidateReservationQueries();
      toast.success(
        `Status updated to ${RESERVATION_STATUS_CONFIG[updated.status]?.label ?? updated.status}`,
      );
    },
    onError: (err) => {
      const parsed = parseReservationError(err, "Could not update status.");
      toast.error(parsed.message);
    },
  });

  if (!reservation || !form || !initialSnapshot) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="sm:max-w-xl w-full" />
      </Sheet>
    );
  }

  const isOta = getReservationSourceType(reservation) === "ota";
  const sourceLabel = getReservationSourceLabel(reservation);
  const nights = calculateNights(form.checkInDate, form.checkOutDate);
  const statusInfo = RESERVATION_STATUS_CONFIG[reservation.status] ?? RESERVATION_STATUS_CONFIG.pending;
  const propertyRooms = rooms.filter((r) => r.property_id === form.propertyId);
  const isDirty = JSON.stringify(form) !== JSON.stringify(initialSnapshot);
  const parsedError = parseReservationError(saveMutation.error, "Could not save changes.");

  const adultCount = Number.parseInt(form.adultCount || "1", 10);
  const childCount = Number.parseInt(form.childCount || "0", 10);
  const infantCount = Number.parseInt(form.infantCount || "0", 10);

  const canSave = Boolean(
    isDirty &&
      form.guestName.trim() &&
      form.propertyId &&
      form.checkInDate &&
      form.checkOutDate &&
      form.checkInDate < form.checkOutDate &&
      adultCount >= 1 &&
      childCount >= 0 &&
      infantCount >= 0 &&
      !saveMutation.isPending,
  );

  const updateField = <K extends keyof EditorFormState>(key: K, value: EditorFormState[K]) => {
    saveMutation.reset();
    setForm((prev) => {
      if (!prev) return prev;
      if (key === "propertyId" && value !== prev.propertyId) {
        return { ...prev, propertyId: value as string, primaryRoomId: "" };
      }
      if (key === "bookingCode") {
        return { ...prev, bookingCode: value as string, generateBookingCode: false };
      }
      return { ...prev, [key]: value };
    });
  };

  const handleCopyCode = async () => {
    if (!reservation.booking_code) return;
    try {
      await navigator.clipboard.writeText(reservation.booking_code);
      toast.success(`Copied ${reservation.booking_code}`);
    } catch {
      toast.error("Could not copy booking code");
    }
  };

  const handleStatusSelect = (nextStatus: ReservationStatus) => {
    if (nextStatus === reservation.status) return;
    if (nextStatus === "cancelled" || nextStatus === "no_show") {
      setConfirmStatus(nextStatus);
      return;
    }
    statusMutation.mutate({ id: reservation.id, status: nextStatus });
  };

  const handleSave = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const totalGuests = Math.max(adultCount + childCount + infantCount, adultCount);
    const payload: ReservationUpdateInput = {
      property_id: form.propertyId,
      primary_room_id: form.primaryRoomId || null,
      check_in_date: form.checkInDate,
      check_out_date: form.checkOutDate,
      guest_name: form.guestName.trim(),
      guest_phone: form.guestPhone.trim() || null,
      guest_email: form.guestEmail.trim() || null,
      adult_count: adultCount,
      child_count: childCount,
      infant_count: infantCount,
      guest_count: totalGuests,
      is_vip: form.isVip,
      guest_notes: form.guestNotes.trim(),
      operational_notes: form.operationalNotes.trim(),
    };

    if (!isOta) {
      payload.booking_channel = form.bookingChannel;
      if (form.generateBookingCode) {
        payload.generate_booking_code = true;
      } else if (form.bookingCode.trim() !== (reservation.booking_code ?? "")) {
        payload.booking_code = form.bookingCode.trim() || null;
      }
    }

    saveMutation.mutate({ id: reservation.id, input: payload });
  };

  const quickAction = (() => {
    if (reservation.status === "pending" || reservation.status === "check_in_pending") {
      return {
        label: "Check In",
        targetStatus: "checked_in" as ReservationStatus,
        icon: LogIn,
      };
    }
    if (reservation.status === "checked_in" || reservation.status === "check_out_pending") {
      return {
        label: "Check Out",
        targetStatus: "checked_out" as ReservationStatus,
        icon: LogOut,
      };
    }
    return null;
  })();

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
          <SheetHeader className="border-b border-border px-5 py-4 pr-12">
            <div className="flex flex-wrap items-center gap-2">
              {reservation.booking_code ? (
                <button
                  type="button"
                  onClick={handleCopyCode}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs font-semibold hover:bg-muted"
                  title="Copy booking code"
                >
                  <span>{reservation.booking_code}</span>
                  <Copy className="h-3 w-3 text-muted-foreground" />
                </button>
              ) : (
                <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
                  No Booking ID
                </Badge>
              )}
              <Badge
                variant="outline"
                className={
                  isOta
                    ? "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950 dark:text-sky-300 dark:border-sky-800"
                    : "bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950 dark:text-violet-300 dark:border-violet-800"
                }
              >
                {isOta ? `OTA · ${sourceLabel}` : `Direct · ${sourceLabel}`}
              </Badge>
              <Badge variant="outline" className={statusInfo.className}>
                {statusInfo.label}
              </Badge>
            </div>
            <SheetTitle className="pt-1 text-base">{reservation.guest_name}</SheetTitle>
            <SheetDescription className="text-xs">
              {formatVietnamDate(reservation.check_in_date)} →{" "}
              {formatVietnamDate(reservation.check_out_date)} ·{" "}
              {nights} {nights === 1 ? "night" : "nights"}
            </SheetDescription>

            <div className="mt-2 flex flex-wrap items-center gap-2 pt-1">
              {quickAction && (
                <Button
                  type="button"
                  size="sm"
                  className="h-8 gap-1.5 text-xs bg-harbor text-harbor-foreground hover:bg-harbor-deep"
                  disabled={statusMutation.isPending}
                  onClick={() => handleStatusSelect(quickAction.targetStatus)}
                >
                  {statusMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <quickAction.icon className="h-3.5 w-3.5" />
                  )}
                  {quickAction.label}
                </Button>
              )}
              <Select
                value={reservation.status}
                onValueChange={(value) => handleStatusSelect(value as ReservationStatus)}
                disabled={statusMutation.isPending}
              >
                <SelectTrigger aria-label="Change reservation status" className="h-8 w-44 text-xs">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent>
                  {RESERVATION_STATUS_ORDER.map((statusKey) => (
                    <SelectItem key={statusKey} value={statusKey}>
                      {RESERVATION_STATUS_CONFIG[statusKey].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </SheetHeader>

          <div className="flex-1 overflow-y-auto px-5 py-4">
            {isOta && (
              <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-sky-200 bg-sky-50/70 p-3 text-xs text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-medium">OTA-Synced Booking ({sourceLabel})</p>
                  <p className="mt-0.5 text-sky-800/80 dark:text-sky-300/80">
                    Operational status, room assignment, email, and notes are managed locally. Future OTA re-syncs may refresh dates or guest name, and the OTA booking reference is read-only.
                  </p>
                </div>
              </div>
            )}

            <form id="reservation-editor-form" className="space-y-5" onSubmit={handleSave}>
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Stay & Room Assignment
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-property">Property</Label>
                    <NativeSelect
                      id="edit-property"
                      value={form.propertyId}
                      onChange={(e) => updateField("propertyId", e.target.value)}
                    >
                      {properties.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </NativeSelect>
                    {parsedError.fields.property_id && (
                      <p className="text-xs text-destructive">{parsedError.fields.property_id}</p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-room">Room</Label>
                    <NativeSelect
                      id="edit-room"
                      value={form.primaryRoomId}
                      onChange={(e) => updateField("primaryRoomId", e.target.value)}
                    >
                      <option value="">Unassigned</option>
                      {propertyRooms.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.room_number} - {r.room_type}
                        </option>
                      ))}
                    </NativeSelect>
                    {parsedError.fields.primary_room_id && (
                      <p className="text-xs text-destructive">{parsedError.fields.primary_room_id}</p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-check-in">Check-In Date</Label>
                    <Input
                      id="edit-check-in"
                      type="date"
                      value={form.checkInDate}
                      onChange={(e) => updateField("checkInDate", e.target.value)}
                    />
                    {parsedError.fields.check_in_date && (
                      <p className="text-xs text-destructive">{parsedError.fields.check_in_date}</p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-check-out">Check-Out Date</Label>
                    <Input
                      id="edit-check-out"
                      type="date"
                      value={form.checkOutDate}
                      onChange={(e) => updateField("checkOutDate", e.target.value)}
                    />
                    {parsedError.fields.check_out_date && (
                      <p className="text-xs text-destructive">{parsedError.fields.check_out_date}</p>
                    )}
                  </div>
                </div>
              </section>

              <section className="space-y-3 border-t border-border pt-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Guest Information
                  </h3>
                  <label className="flex cursor-pointer items-center gap-2 text-xs">
                    <Star className="h-3.5 w-3.5 text-chart-4" />
                    <span>VIP Guest</span>
                    <Switch
                      checked={form.isVip}
                      onCheckedChange={(checked) => updateField("isVip", checked)}
                    />
                  </label>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="edit-guest-name">Guest Name</Label>
                    <Input
                      id="edit-guest-name"
                      value={form.guestName}
                      onChange={(e) => updateField("guestName", e.target.value)}
                    />
                    {parsedError.fields.guest_name && (
                      <p className="text-xs text-destructive">{parsedError.fields.guest_name}</p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-guest-phone">Phone</Label>
                    <Input
                      id="edit-guest-phone"
                      value={form.guestPhone}
                      onChange={(e) => updateField("guestPhone", e.target.value)}
                      placeholder="+84 ..."
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-guest-email">Email</Label>
                    <Input
                      id="edit-guest-email"
                      type="email"
                      value={form.guestEmail}
                      onChange={(e) => updateField("guestEmail", e.target.value)}
                      placeholder="guest@example.com"
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                    <div className="space-y-1">
                      <Label htmlFor="edit-adults" className="text-xs">Adults</Label>
                      <Input
                        id="edit-adults"
                        type="number"
                        min="1"
                        value={form.adultCount}
                        onChange={(e) => updateField("adultCount", e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="edit-children" className="text-xs">Children</Label>
                      <Input
                        id="edit-children"
                        type="number"
                        min="0"
                        value={form.childCount}
                        onChange={(e) => updateField("childCount", e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="edit-infants" className="text-xs">Infants</Label>
                      <Input
                        id="edit-infants"
                        type="number"
                        min="0"
                        value={form.infantCount}
                        onChange={(e) => updateField("infantCount", e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              </section>

              <section className="space-y-3 border-t border-border pt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Booking Source & Reference
                </h3>
                {isOta ? (
                  <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                    <div>
                      <span className="text-muted-foreground">OTA Channel</span>
                      <p className="mt-0.5 font-medium">{sourceLabel}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Confirmation Code</span>
                      <p className="mt-0.5 font-mono font-semibold">
                        {reservation.booking_code ?? "—"}
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-booking-channel">Sales Channel</Label>
                      <NativeSelect
                        id="edit-booking-channel"
                        value={form.bookingChannel}
                        onChange={(e) =>
                          updateField("bookingChannel", e.target.value as DirectBookingChannel)
                        }
                      >
                        {DIRECT_CHANNEL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-booking-code">Booking Code</Label>
                      <div className="flex gap-1.5">
                        <Input
                          id="edit-booking-code"
                          className="font-mono text-xs"
                          value={
                            form.generateBookingCode
                              ? "Auto-generate DIR-YYMMDD-XXXX"
                              : form.bookingCode
                          }
                          disabled={form.generateBookingCode}
                          onChange={(e) => updateField("bookingCode", e.target.value)}
                          placeholder="DIR-YYMMDD-XXXX"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="shrink-0 gap-1 text-xs"
                          onClick={() => updateField("generateBookingCode", !form.generateBookingCode)}
                          title="Auto-generate a new direct booking code on save"
                        >
                          <RefreshCw className="h-3 w-3" />
                          {form.generateBookingCode ? "Undo" : "Generate"}
                        </Button>
                      </div>
                      {parsedError.fields.booking_code && (
                        <p className="text-xs text-destructive">{parsedError.fields.booking_code}</p>
                      )}
                    </div>
                  </div>
                )}
              </section>

              <section className="space-y-3 border-t border-border pt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Notes
                </h3>
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-guest-notes">Guest Notes & Requests</Label>
                    <Textarea
                      id="edit-guest-notes"
                      rows={2}
                      value={form.guestNotes}
                      onChange={(e) => updateField("guestNotes", e.target.value)}
                      placeholder="Late arrival, extra pillows, airport transfer..."
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-operational-notes">Operational Notes (Internal)</Label>
                    <Textarea
                      id="edit-operational-notes"
                      rows={2}
                      value={form.operationalNotes}
                      onChange={(e) => updateField("operationalNotes", e.target.value)}
                      placeholder="Internal staff handoff notes..."
                    />
                  </div>
                </div>
              </section>

              {saveMutation.isError && parsedError.message && (
                <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                  {parsedError.message}
                </div>
              )}
            </form>
          </div>

          <SheetFooter className="flex-row items-center justify-between border-t border-border px-5 py-3 sm:justify-between">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                disabled={taxExporting}
                onClick={() => onTaxExport(reservation.id, reservation.check_out_date)}
              >
                {taxExporting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Receipt className="h-3.5 w-3.5" />
                )}
                Tax Invoice
              </Button>
              {isDirty && (
                <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  Unsaved changes
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1 text-xs"
                disabled={!isDirty || saveMutation.isPending}
                onClick={() => {
                  saveMutation.reset();
                  setForm(initialSnapshot);
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset
              </Button>
              <Button
                type="submit"
                form="reservation-editor-form"
                size="sm"
                className="h-8 gap-1.5 text-xs bg-harbor text-harbor-foreground hover:bg-harbor-deep"
                disabled={!canSave}
              >
                {saveMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save Changes
              </Button>
            </div>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <AlertDialog
        open={confirmStatus !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmStatus(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Mark reservation as{" "}
              {confirmStatus ? RESERVATION_STATUS_CONFIG[confirmStatus].label : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This will release the room assignment from active occupancy for{" "}
              <strong>{reservation.guest_name}</strong> ({reservation.booking_code ?? "No ID"}).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Current Status</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!confirmStatus) return;
                const nextStatus = confirmStatus;
                setConfirmStatus(null);
                statusMutation.mutate({ id: reservation.id, status: nextStatus });
              }}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
