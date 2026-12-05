import { useEffect, useMemo, useState } from "react";
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type PaginationState,
  type SortingState,
} from "@tanstack/react-table";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { useReservationsPageData } from "@/hooks/use-page-data";
import { useVietnamClock } from "@/hooks/use-vietnam-clock";
import { type IngestSummaryResponse } from "@/hooks/use-pipeline-status";
import { createRestRepositories } from "@/lib/repositories";
import { downloadTaxExport } from "@/lib/repositories/rest-repositories";
import { dashboardKeys } from "@/lib/query-keys";
import { formatVietnamDate } from "@/lib/vietnam-time";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Search,
  Plus,
  CalendarDays,
  ListFilter as Filter,
  LogIn,
  LogOut,
  Clock,
  ChevronLeft,
  ChevronRight,
  Receipt,
  Loader2,
  Copy,
  Pencil,
} from "lucide-react";
import type {
  DirectBookingChannel,
  Property,
  Reservation,
  ReservationCreateInput,
  ReservationStatus,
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
  toDateInputValue,
} from "./reservation-helpers";
import { ReservationEditorSheet } from "./reservation-editor-sheet";

type PresetTab =
  | "all"
  | "arriving_today"
  | "in_house"
  | "departing_today"
  | "upcoming"
  | "cancelled_no_show";

type ReservationsTableMeta = {
  rooms: Room[];
  properties: Property[];
  taxExporting: Record<string, boolean>;
  statusUpdating: Record<string, boolean>;
  onTaxExport: (reservationId: string, checkOutDate: string | null) => void;
  onStatusChange: (reservation: Reservation, nextStatus: ReservationStatus) => void;
  onEdit: (reservation: Reservation) => void;
  onCopyCode: (code: string) => void;
};

function ReservationsSkeleton() {
  return (
    <div className="space-y-4 p-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20 rounded-lg" />
        ))}
      </div>
      <Skeleton className="h-96 rounded-lg" />
    </div>
  );
}

const repos = createRestRepositories();

function buildColumns(rooms: Room[], properties: Property[]): ColumnDef<Reservation>[] {
  return [
    {
      id: "bookingCode",
      accessorFn: (row) => row.booking_code ?? "",
      header: "Booking ID",
      cell: ({ row, table }) => {
        const meta = table.options.meta as ReservationsTableMeta;
        const code = row.original.booking_code;
        if (!code) {
          return <span className="font-mono text-[11px] text-muted-foreground">—</span>;
        }
        return (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              meta.onCopyCode(code);
            }}
            className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-medium hover:bg-muted"
            title={`Copy ${code}`}
          >
            <span>{code}</span>
            <Copy className="h-2.5 w-2.5 text-muted-foreground" />
          </button>
        );
      },
    },
    {
      id: "guest",
      accessorKey: "guest_name",
      header: "Guest",
      cell: ({ row }) => {
        const reservation = row.original;
        const initials = reservation.guest_name
          .split(" ")
          .filter(Boolean)
          .map((n) => n[0])
          .join("")
          .slice(0, 2)
          .toUpperCase();
        const vip = isReservationVip(reservation);
        const contactHint = reservation.guest_phone || reservation.guest_email;
        return (
          <div className="flex items-center gap-2.5">
            <Avatar className="h-7 w-7">
              <AvatarFallback className="bg-secondary text-[10px]">
                {initials || "G"}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="truncate text-xs font-medium leading-tight">
                {reservation.guest_name}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                {reservation.guest_count}{" "}
                {reservation.guest_count === 1 ? "guest" : "guests"}
                {vip && <span className="ml-1 text-chart-4">· VIP</span>}
                {contactHint && <span className="ml-1">· {contactHint}</span>}
              </p>
            </div>
          </div>
        );
      },
    },
    {
      id: "property",
      accessorFn: (row) =>
        properties.find((p) => p.id === row.property_id)?.name ?? "",
      header: "Property",
      cell: ({ row, table }) => {
        const meta = table.options.meta as ReservationsTableMeta;
        const property = meta.properties.find(
          (p) => p.id === row.original.property_id,
        );
        return (
          <span className="text-xs text-muted-foreground">
            {property?.name ?? "—"}
          </span>
        );
      },
    },
    {
      id: "room",
      accessorFn: (row) => {
        const room = rooms.find((r) => r.id === row.primary_room_id);
        if (!room) return "";
        return `${room.room_number} ${room.room_type}`;
      },
      header: "Room",
      cell: ({ row, table }) => {
        const meta = table.options.meta as ReservationsTableMeta;
        const room = meta.rooms.find((r) => r.id === row.original.primary_room_id);
        if (!room) {
          return (
            <span className="text-xs text-muted-foreground">Unassigned</span>
          );
        }
        return (
          <span className="text-xs">
            {room.room_number}
            <span className="ml-1 text-muted-foreground">· {room.room_type}</span>
          </span>
        );
      },
    },
    {
      id: "checkIn",
      accessorKey: "check_in_date",
      sortingFn: (a, b) =>
        toDateInputValue(a.original.check_in_date).localeCompare(
          toDateInputValue(b.original.check_in_date),
        ),
      header: "Stay",
      cell: ({ row }) => {
        const checkIn = formatVietnamDate(row.original.check_in_date);
        const checkOut = formatVietnamDate(row.original.check_out_date);
        const nights = calculateNights(
          row.original.check_in_date,
          row.original.check_out_date,
        );
        return (
          <div className="text-xs">
            <span>
              {checkIn} → {checkOut}
            </span>
            <span className="ml-1.5 text-[10px] text-muted-foreground">
              ({nights}n)
            </span>
          </div>
        );
      },
    },
    {
      id: "source",
      accessorFn: (row) => getReservationSourceLabel(row),
      header: "Source",
      cell: ({ row }) => {
        const sourceType = getReservationSourceType(row.original);
        const label = getReservationSourceLabel(row.original);
        return (
          <Badge
            variant="outline"
            className={
              sourceType === "ota"
                ? "text-[10px] bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950 dark:text-sky-300 dark:border-sky-800"
                : "text-[10px] bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950 dark:text-violet-300 dark:border-violet-800"
            }
          >
            {label}
          </Badge>
        );
      },
    },
    {
      id: "status",
      accessorKey: "status",
      header: "Status",
      cell: ({ row, table }) => {
        const meta = table.options.meta as ReservationsTableMeta;
        const reservation = row.original;
        const config =
          RESERVATION_STATUS_CONFIG[reservation.status] ??
          RESERVATION_STATUS_CONFIG.pending;
        const updating = meta.statusUpdating[reservation.id] ?? false;

        return (
          <div onClick={(e) => e.stopPropagation()}>
            <NativeSelect
              aria-label={`Status for ${reservation.guest_name}`}
              value={reservation.status}
              disabled={updating}
              onChange={(e) =>
                meta.onStatusChange(reservation, e.target.value as ReservationStatus)
              }
              className={`h-7 w-[124px] px-2 text-[11px] font-medium ${config.className}`}
            >
              {RESERVATION_STATUS_ORDER.map((statusKey) => (
                <option key={statusKey} value={statusKey}>
                  {RESERVATION_STATUS_CONFIG[statusKey].label}
                </option>
              ))}
            </NativeSelect>
          </div>
        );
      },
    },
    {
      id: "actions",
      header: "",
      cell: ({ row, table }) => {
        const meta = table.options.meta as ReservationsTableMeta;
        const reservation = row.original;
        const loading = meta.taxExporting[reservation.id] ?? false;
        return (
          <div
            className="flex items-center justify-end gap-1 pr-2"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
              title="Edit Reservation"
              aria-label={`Edit ${reservation.guest_name}`}
              onClick={() => meta.onEdit(reservation)}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
              title="Export Tax Invoice"
              aria-label={`Export tax invoice for ${reservation.guest_name}`}
              disabled={loading}
              onClick={() =>
                meta.onTaxExport(reservation.id, reservation.check_out_date ?? null)
              }
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Receipt className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        );
      },
    },
  ];
}

export function ReservationsPage() {
  const queryClient = useQueryClient();
  const { reservations, rooms, properties, loading } = useReservationsPageData();
  const { today } = useVietnamClock();
  const [taxExporting, setTaxExporting] = useState<Record<string, boolean>>({});
  const [statusUpdating, setStatusUpdating] = useState<Record<string, boolean>>({});
  const [selectedReservationId, setSelectedReservationId] = useState<string | null>(null);
  const [confirmRowStatus, setConfirmRowStatus] = useState<{
    reservation: Reservation;
    nextStatus: ReservationStatus;
  } | null>(null);

  const [presetTab, setPresetTab] = useState<PresetTab>("all");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [propertyFilter, setPropertyFilter] = useState<string>("all");
  const [sorting, setSorting] = useState<SortingState>([]);
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 15,
  });

  const selectedReservation = useMemo(
    () => reservations.find((r) => r.id === selectedReservationId) ?? null,
    [reservations, selectedReservationId],
  );

  const roomNumberById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room.room_number.toLowerCase()])),
    [rooms],
  );

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: ReservationStatus }) =>
      repos.reservations.update(id, { status }),
    onMutate: ({ id }) => {
      setStatusUpdating((prev) => ({ ...prev, [id]: true }));
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.reservations });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.rooms });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
      toast.success(
        `${updated.guest_name}: ${RESERVATION_STATUS_CONFIG[updated.status]?.label ?? updated.status}`,
      );
    },
    onError: (err) => {
      const parsed = parseReservationError(err, "Failed to update status.");
      toast.error(parsed.message);
    },
    onSettled: (_data, _error, variables) => {
      setStatusUpdating((prev) => ({ ...prev, [variables.id]: false }));
    },
  });

  function handleRowStatusChange(reservation: Reservation, nextStatus: ReservationStatus) {
    if (nextStatus === reservation.status) return;
    if (nextStatus === "cancelled" || nextStatus === "no_show") {
      setConfirmRowStatus({ reservation, nextStatus });
      return;
    }
    statusMutation.mutate({ id: reservation.id, status: nextStatus });
  }

  async function handleCopyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      toast.success(`Copied ${code}`);
    } catch {
      toast.error("Could not copy booking code");
    }
  }

  async function handleTaxExport(reservationId: string, checkOutDate: string | null) {
    const date = checkOutDate ? checkOutDate.slice(0, 10) : today;
    setTaxExporting((prev) => ({ ...prev, [reservationId]: true }));
    try {
      const data = await repos.taxExport.run({ reservation_id: reservationId, date });
      if (data.jobId) {
        await downloadTaxExport(repos.taxExport.getDownloadUrl({ jobId: data.jobId }));
        toast.success("Tax invoice exported");
      } else {
        toast.error("No exportable tax invoice items found for this reservation.");
      }
    } catch (err) {
      const parsed = parseReservationError(err, "Tax export failed.");
      toast.error(parsed.message);
    } finally {
      setTaxExporting((prev) => ({ ...prev, [reservationId]: false }));
    }
  }

  const normalizedSearch = search.trim().toLowerCase();

  const filtered = useMemo(() => {
    return reservations.filter((r) => {
      const checkIn = toDateInputValue(r.check_in_date);
      const checkOut = toDateInputValue(r.check_out_date);

      const matchesPreset = (() => {
        switch (presetTab) {
          case "arriving_today":
            return (
              checkIn === today &&
              ["pending", "check_in_pending"].includes(r.status)
            );
          case "in_house":
            return r.status === "checked_in" || r.status === "check_out_pending";
          case "departing_today":
            return (
              checkOut === today &&
              ["checked_in", "check_out_pending"].includes(r.status)
            );
          case "upcoming":
            return (
              checkIn > today &&
              ["pending", "check_in_pending"].includes(r.status)
            );
          case "cancelled_no_show":
            return r.status === "cancelled" || r.status === "no_show";
          case "all":
          default:
            return true;
        }
      })();

      if (!matchesPreset) return false;

      if (normalizedSearch) {
        const roomNumber = r.primary_room_id
          ? roomNumberById.get(r.primary_room_id) ?? ""
          : "";
        const haystack = [
          r.booking_code ?? "",
          r.guest_name,
          r.guest_phone ?? "",
          r.guest_email ?? "",
          roomNumber,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalizedSearch)) return false;
      }

      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (sourceFilter !== "all" && getReservationSourceType(r) !== sourceFilter) {
        return false;
      }
      if (propertyFilter !== "all" && r.property_id !== propertyFilter) {
        return false;
      }

      return true;
    });
  }, [
    reservations,
    presetTab,
    today,
    normalizedSearch,
    roomNumberById,
    statusFilter,
    sourceFilter,
    propertyFilter,
  ]);

  useEffect(() => {
    const maxPageIndex = Math.max(
      Math.ceil(filtered.length / pagination.pageSize) - 1,
      0,
    );

    if (pagination.pageIndex > maxPageIndex) {
      setPagination((prev) => ({ ...prev, pageIndex: maxPageIndex }));
    }
  }, [filtered.length, pagination.pageIndex, pagination.pageSize]);

  const columns = useMemo(
    () => buildColumns(rooms, properties),
    [rooms, properties],
  );

  const table = useReactTable({
    data: filtered,
    columns,
    state: { sorting, pagination },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    meta: {
      rooms,
      properties,
      taxExporting,
      statusUpdating,
      onTaxExport: handleTaxExport,
      onStatusChange: handleRowStatusChange,
      onEdit: (reservation) => setSelectedReservationId(reservation.id),
      onCopyCode: handleCopyCode,
    } satisfies ReservationsTableMeta,
  });

  if (loading) {
    return (
      <div className="flex h-full flex-col">
        <ReservationsHeader properties={properties} rooms={rooms} />
        <ReservationsSkeleton />
      </div>
    );
  }

  const kpis = {
    total: reservations.length,
    inHouse: reservations.filter((r) => r.status === "checked_in").length,
    arrivingToday: reservations.filter(
      (r) =>
        toDateInputValue(r.check_in_date) === today &&
        ["pending", "check_in_pending"].includes(r.status),
    ).length,
    departingToday: reservations.filter(
      (r) =>
        toDateInputValue(r.check_out_date) === today &&
        ["checked_in", "check_out_pending"].includes(r.status),
    ).length,
  };

  return (
    <div className="flex h-full max-h-svh flex-col">
      <ReservationsHeader properties={properties} rooms={rooms} />
      <div className="flex-1 overflow-y-auto">
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Card className="gap-3 py-4">
              <CardHeader className="flex flex-row items-center justify-between pb-0">
                <CardTitle className="text-xs font-medium text-muted-foreground">
                  Total Reservations
                </CardTitle>
                <div className="rounded-md bg-chart-1/10 p-1.5 text-chart-1">
                  <CalendarDays className="h-3.5 w-3.5" />
                </div>
              </CardHeader>
              <CardContent>
                <span data-testid="kpi-total" className="text-2xl font-bold tracking-tight">
                  {kpis.total}
                </span>
              </CardContent>
            </Card>
            <Card className="gap-3 py-4">
              <CardHeader className="flex flex-row items-center justify-between pb-0">
                <CardTitle className="text-xs font-medium text-muted-foreground">
                  In-House
                </CardTitle>
                <div className="rounded-md bg-emerald-100 p-1.5 text-emerald-600 dark:bg-emerald-950 dark:text-emerald-400">
                  <LogIn className="h-3.5 w-3.5" />
                </div>
              </CardHeader>
              <CardContent>
                <span data-testid="kpi-in-house" className="text-2xl font-bold tracking-tight">
                  {kpis.inHouse}
                </span>
              </CardContent>
            </Card>
            <Card className="gap-3 py-4">
              <CardHeader className="flex flex-row items-center justify-between pb-0">
                <CardTitle className="text-xs font-medium text-muted-foreground">
                  Arriving Today
                </CardTitle>
                <div className="rounded-md bg-chart-1/10 p-1.5 text-chart-1">
                  <Clock className="h-3.5 w-3.5" />
                </div>
              </CardHeader>
              <CardContent>
                <span data-testid="kpi-arriving-today" className="text-2xl font-bold tracking-tight">
                  {kpis.arrivingToday}
                </span>
              </CardContent>
            </Card>
            <Card className="gap-3 py-4">
              <CardHeader className="flex flex-row items-center justify-between pb-0">
                <CardTitle className="text-xs font-medium text-muted-foreground">
                  Departing Today
                </CardTitle>
                <div className="rounded-md bg-amber-100 p-1.5 text-amber-600 dark:bg-amber-950 dark:text-amber-400">
                  <LogOut className="h-3.5 w-3.5" />
                </div>
              </CardHeader>
              <CardContent>
                <span data-testid="kpi-departing-today" className="text-2xl font-bold tracking-tight">
                  {kpis.departingToday}
                </span>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="space-y-3 pb-3">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <Tabs
                  value={presetTab}
                  onValueChange={(value) => {
                    setPresetTab(value as PresetTab);
                    table.setPageIndex(0);
                  }}
                >
                  <TabsList className="flex-wrap h-auto">
                    <TabsTrigger value="all" className="text-xs">All</TabsTrigger>
                    <TabsTrigger value="arriving_today" className="text-xs">Arriving Today</TabsTrigger>
                    <TabsTrigger value="in_house" className="text-xs">In-House</TabsTrigger>
                    <TabsTrigger value="departing_today" className="text-xs">Departing Today</TabsTrigger>
                    <TabsTrigger value="upcoming" className="text-xs">Upcoming</TabsTrigger>
                    <TabsTrigger value="cancelled_no_show" className="text-xs">Cancelled / No-Show</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      placeholder="Search ID, guest, room, phone..."
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value);
                        table.setPageIndex(0);
                      }}
                      className="h-8 w-56 pl-8 text-xs"
                    />
                  </div>
                  <Select
                    value={statusFilter}
                    onValueChange={(v) => {
                      setStatusFilter(v);
                      table.setPageIndex(0);
                    }}
                  >
                    <SelectTrigger aria-label="Filter by status" className="h-8 w-36 text-xs">
                      <Filter className="mr-1.5 h-3 w-3" />
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Statuses</SelectItem>
                      {RESERVATION_STATUS_ORDER.map((statusKey) => (
                        <SelectItem key={statusKey} value={statusKey}>
                          {RESERVATION_STATUS_CONFIG[statusKey].label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    value={sourceFilter}
                    onValueChange={(v) => {
                      setSourceFilter(v);
                      table.setPageIndex(0);
                    }}
                  >
                    <SelectTrigger aria-label="Filter by source" className="h-8 w-28 text-xs">
                      <SelectValue placeholder="Source" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Sources</SelectItem>
                      <SelectItem value="ota">OTA</SelectItem>
                      <SelectItem value="direct">Direct</SelectItem>
                    </SelectContent>
                  </Select>
                  <Select
                    value={propertyFilter}
                    onValueChange={(v) => {
                      setPropertyFilter(v);
                      table.setPageIndex(0);
                    }}
                  >
                    <SelectTrigger aria-label="Filter by property" className="h-8 w-40 text-xs">
                      <SelectValue placeholder="Property" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Properties</SelectItem>
                      {properties.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3 p-0 pb-3">
              <Table>
                <TableHeader>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <TableRow key={headerGroup.id} className="border-t border-border">
                      {headerGroup.headers.map((header) => (
                        <TableHead
                          key={header.id}
                          className={`pl-4 text-xs ${header.column.getCanSort() ? "cursor-pointer select-none hover:bg-muted/50" : ""}`}
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          {header.isPlaceholder
                            ? null
                            : flexRender(
                                header.column.columnDef.header,
                                header.getContext(),
                              )}
                          {{
                            asc: " ↑",
                            desc: " ↓",
                          }[header.column.getIsSorted() as string] ?? ""}
                        </TableHead>
                      ))}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {table.getRowModel().rows.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={columns.length}
                        className="py-10 text-center text-sm text-muted-foreground"
                      >
                        No reservations found
                      </TableCell>
                    </TableRow>
                  ) : (
                    table.getRowModel().rows.map((row) => (
                      <TableRow
                        key={row.id}
                        className="cursor-pointer hover:bg-muted/40"
                        onClick={() => setSelectedReservationId(row.original.id)}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={
                              cell.column.id === "bookingCode" ? "pl-4 py-2.5" : "py-2.5"
                            }
                          >
                            {flexRender(
                              cell.column.columnDef.cell,
                              cell.getContext(),
                            )}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              <div className="flex flex-col gap-2 px-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs text-muted-foreground">
                  Page {table.getState().pagination.pageIndex + 1} of{" "}
                  {table.getPageCount() || 1} · {filtered.length} row(s)
                </p>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">Rows</span>
                  <NativeSelect
                    value={String(table.getState().pagination.pageSize)}
                    onChange={(event) => {
                      table.setPageSize(Number.parseInt(event.target.value, 10));
                    }}
                    className="h-8 w-20 text-xs"
                  >
                    <option value="15">15</option>
                    <option value="30">30</option>
                    <option value="50">50</option>
                  </NativeSelect>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1 text-xs"
                    disabled={!table.getCanPreviousPage()}
                    onClick={() => table.previousPage()}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Prev
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1 text-xs"
                    disabled={!table.getCanNextPage()}
                    onClick={() => table.nextPage()}
                  >
                    Next
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      <ReservationEditorSheet
        reservation={selectedReservation}
        properties={properties}
        rooms={rooms}
        open={selectedReservation !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedReservationId(null);
        }}
        onTaxExport={handleTaxExport}
        taxExporting={
          selectedReservation ? (taxExporting[selectedReservation.id] ?? false) : false
        }
      />

      <AlertDialog
        open={confirmRowStatus !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRowStatus(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Mark reservation as{" "}
              {confirmRowStatus
                ? RESERVATION_STATUS_CONFIG[confirmRowStatus.nextStatus].label
                : ""}
              ?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmRowStatus && (
                <>
                  This will update <strong>{confirmRowStatus.reservation.guest_name}</strong>{" "}
                  ({confirmRowStatus.reservation.booking_code ?? "No ID"}) and release its room from active occupancy.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!confirmRowStatus) return;
                const { reservation, nextStatus } = confirmRowStatus;
                setConfirmRowStatus(null);
                statusMutation.mutate({ id: reservation.id, status: nextStatus });
              }}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const sourceAccounts = ["airbnb-main", "airbnb-ruby", "airbnb-manuka22"];

type ReservationFormState = {
  guestName: string;
  guestPhone: string;
  guestEmail: string;
  bookingChannel: DirectBookingChannel;
  bookingCode: string;
  status: "pending" | "check_in_pending" | "checked_in";
  propertyId: string;
  roomId: string;
  checkIn: string;
  checkOut: string;
  adultCount: string;
  childCount: string;
  infantCount: string;
  isVip: boolean;
  notes: string;
};

const initialReservationForm: ReservationFormState = {
  guestName: "",
  guestPhone: "",
  guestEmail: "",
  bookingChannel: "direct",
  bookingCode: "",
  status: "pending",
  propertyId: "",
  roomId: "",
  checkIn: "",
  checkOut: "",
  adultCount: "1",
  childCount: "0",
  infantCount: "0",
  isVip: false,
  notes: "",
};

function SummaryPanel({ summary }: { summary: IngestSummaryResponse | null }) {
  if (!summary) return null;
  return (
    <div className="mt-4 rounded-xl border border-border bg-muted/30 p-4 text-sm">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <div><span className="text-muted-foreground">Processed</span><div className="font-semibold">{summary.processed}</div></div>
        <div><span className="text-muted-foreground">Created</span><div className="font-semibold">{summary.created}</div></div>
        <div><span className="text-muted-foreground">Updated</span><div className="font-semibold">{summary.updated}</div></div>
        <div><span className="text-muted-foreground">Skipped</span><div className="font-semibold">{summary.skipped}</div></div>
        <div><span className="text-muted-foreground">Dead letters</span><div className="font-semibold">{summary.deadLetters}</div></div>
        <div><span className="text-muted-foreground">Dry run</span><div className="font-semibold">{String(summary.dryRun)}</div></div>
      </div>
      {summary.errors.length > 0 && (
        <div className="mt-3 space-y-1 text-destructive">
          {summary.errors.map((error, index) => <div key={index}>{error.code}: {error.message}</div>)}
        </div>
      )}
    </div>
  );
}

async function submitCsv(formData: FormData): Promise<IngestSummaryResponse> {
  return repos.ingest.uploadReservations(formData);
}

function ReservationsHeader({ properties, rooms }: { properties: Property[]; rooms: Room[] }) {
  const queryClient = useQueryClient();
  const repositories = useMemo(() => createRestRepositories(), []);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [reservationForm, setReservationForm] = useState<ReservationFormState>(initialReservationForm);
  const [uploadSummary, setUploadSummary] = useState<IngestSummaryResponse | null>(null);
  const [uploadSourceAccount, setUploadSourceAccount] = useState("airbnb-main");
  const [uploadDryRun, setUploadDryRun] = useState(true);
  const [uploadingCsv, setUploadingCsv] = useState(false);

  const reservationMutation = useMutation({
    mutationFn: (input: ReservationCreateInput) => repositories.reservations.create(input),
    onSuccess: (created) => {
      setReservationForm(initialReservationForm);
      setDialogOpen(false);
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.reservations });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.rooms });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
      toast.success(
        created.booking_code
          ? `Reservation created (${created.booking_code})`
          : "Reservation created",
      );
    },
  });

  const selectedRooms = reservationForm.propertyId
    ? rooms.filter((room) => room.property_id === reservationForm.propertyId)
    : [];
  const adultCount = Number.parseInt(reservationForm.adultCount || "1", 10);
  const childCount = Number.parseInt(reservationForm.childCount || "0", 10);
  const infantCount = Number.parseInt(reservationForm.infantCount || "0", 10);
  const canSubmitReservation = Boolean(
    reservationForm.guestName.trim() &&
      reservationForm.propertyId &&
      reservationForm.checkIn &&
      reservationForm.checkOut &&
      !reservationMutation.isPending,
  );
  const reservationError = parseReservationError(
    reservationMutation.error,
    "Reservation could not be created.",
  );

  const setFormField = <K extends keyof ReservationFormState>(
    key: K,
    value: ReservationFormState[K],
  ) => {
    reservationMutation.reset();
    setReservationForm((current) => {
      if (key === "propertyId" && value !== current.propertyId) {
        return { ...current, propertyId: value as string, roomId: "" };
      }
      return { ...current, [key]: value };
    });
  };

  const onManualCreate = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const totalGuests = adultCount + childCount + infantCount;
    reservationMutation.mutate({
      property_id: reservationForm.propertyId,
      primary_room_id: reservationForm.roomId || null,
      status: reservationForm.status,
      check_in_date: reservationForm.checkIn,
      check_out_date: reservationForm.checkOut,
      guest_name: reservationForm.guestName.trim(),
      guest_phone: reservationForm.guestPhone.trim() || null,
      guest_email: reservationForm.guestEmail.trim() || null,
      adult_count: adultCount,
      child_count: childCount,
      infant_count: infantCount,
      guest_count: Math.max(totalGuests, adultCount),
      booking_channel: reservationForm.bookingChannel,
      booking_code: reservationForm.bookingCode.trim() || null,
      is_vip: reservationForm.isVip,
      guest_notes: reservationForm.notes.trim(),
    });
  };

  const onUpload = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    formData.set("dryRun", String(uploadDryRun));
    formData.set("sourceAccount", uploadSourceAccount);
    setUploadingCsv(true);
    try {
      const summary = await submitCsv(formData);
      setUploadSummary(summary);
      if (!summary.dryRun) {
        void queryClient.invalidateQueries({ queryKey: dashboardKeys.reservations });
        void queryClient.invalidateQueries({ queryKey: dashboardKeys.rooms });
        void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
        toast.success(`Imported ${summary.created} created, ${summary.updated} updated`);
      }
    } catch (err) {
      const parsed = parseReservationError(err, "CSV upload failed.");
      toast.error(parsed.message);
    } finally {
      setUploadingCsv(false);
    }
  };

  return (
    <header className="flex h-14 items-center gap-3 border-b border-border bg-card px-4">
      <SidebarTrigger className="-ml-1" />
      <Separator orientation="vertical" className="h-5" />
      <div className="flex flex-1 items-center gap-3">
        <div className="hidden md:block">
          <h2 className="text-sm font-semibold">Reservations</h2>
          <p className="text-xs text-muted-foreground">
            Manage bookings, statuses, and room assignments across properties
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogTrigger asChild>
            <Button size="sm" className="h-8 gap-1.5 text-xs bg-harbor text-harbor-foreground hover:bg-harbor-deep">
              <Plus className="h-3.5 w-3.5" />
              New Reservation
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[620px] border-none bg-background/80 backdrop-blur-xl shadow-2xl ring-1 ring-white/10 dark:ring-white/5">
            <DialogHeader>
              <DialogTitle>New Reservation</DialogTitle>
              <DialogDescription>
                Create a direct booking (auto-generates a booking code if blank) or upload a provider CSV.
              </DialogDescription>
            </DialogHeader>
            <Tabs defaultValue="manual" className="mt-2">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="manual">Direct / Manual Entry</TabsTrigger>
                <TabsTrigger value="csv">CSV Upload</TabsTrigger>
              </TabsList>
              <TabsContent value="manual" className="space-y-4 pt-4">
                <form className="space-y-4" onSubmit={onManualCreate}>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="create-guest-name">Guest Name</Label>
                      <Input
                        id="create-guest-name"
                        value={reservationForm.guestName}
                        onChange={(event) => setFormField("guestName", event.target.value)}
                        placeholder="John Doe"
                      />
                      {reservationError.fields.guest_name && (
                        <p className="text-xs text-destructive">{reservationError.fields.guest_name}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-guest-phone">Phone</Label>
                      <Input
                        id="create-guest-phone"
                        value={reservationForm.guestPhone}
                        onChange={(event) => setFormField("guestPhone", event.target.value)}
                        placeholder="+84 ..."
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-guest-email">Email</Label>
                      <Input
                        id="create-guest-email"
                        value={reservationForm.guestEmail}
                        onChange={(event) => setFormField("guestEmail", event.target.value)}
                        type="email"
                        placeholder="john@example.com"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-booking-channel">Sales Channel</Label>
                      <NativeSelect
                        id="create-booking-channel"
                        value={reservationForm.bookingChannel}
                        onChange={(event) =>
                          setFormField("bookingChannel", event.target.value as DirectBookingChannel)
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
                      <Label htmlFor="create-booking-code">Booking Code (Optional)</Label>
                      <Input
                        id="create-booking-code"
                        className="font-mono text-xs"
                        value={reservationForm.bookingCode}
                        onChange={(event) => setFormField("bookingCode", event.target.value)}
                        placeholder="Auto-generated (DIR-YYMMDD-XXXX)"
                      />
                      {reservationError.fields.booking_code && (
                        <p className="text-xs text-destructive">{reservationError.fields.booking_code}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-status">Initial Status</Label>
                      <NativeSelect
                        id="create-status"
                        value={reservationForm.status}
                        onChange={(event) =>
                          setFormField(
                            "status",
                            event.target.value as "pending" | "check_in_pending" | "checked_in",
                          )
                        }
                      >
                        <option value="pending">Pending</option>
                        <option value="check_in_pending">Arriving</option>
                        <option value="checked_in">Checked In (Walk-in)</option>
                      </NativeSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-property">Property</Label>
                      <NativeSelect
                        id="create-property"
                        value={reservationForm.propertyId}
                        onChange={(event) => setFormField("propertyId", event.target.value)}
                      >
                        <option value="">Select Property</option>
                        {properties.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </NativeSelect>
                      {reservationError.fields.property_id && (
                        <p className="text-xs text-destructive">{reservationError.fields.property_id}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-room">Room</Label>
                      <NativeSelect
                        id="create-room"
                        value={reservationForm.roomId}
                        disabled={!reservationForm.propertyId}
                        onChange={(event) => setFormField("roomId", event.target.value)}
                      >
                        <option value="">
                          {reservationForm.propertyId ? "Unassigned" : "Select property first"}
                        </option>
                        {selectedRooms.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.room_number} - {r.room_type}
                          </option>
                        ))}
                      </NativeSelect>
                      {reservationError.fields.primary_room_id && (
                        <p className="text-xs text-destructive">{reservationError.fields.primary_room_id}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-check-in">Check In</Label>
                      <Input
                        id="create-check-in"
                        value={reservationForm.checkIn}
                        onChange={(event) => setFormField("checkIn", event.target.value)}
                        type="date"
                      />
                      {reservationError.fields.check_in_date && (
                        <p className="text-xs text-destructive">{reservationError.fields.check_in_date}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-check-out">Check Out</Label>
                      <Input
                        id="create-check-out"
                        value={reservationForm.checkOut}
                        onChange={(event) => setFormField("checkOut", event.target.value)}
                        type="date"
                      />
                      {reservationError.fields.check_out_date && (
                        <p className="text-xs text-destructive">{reservationError.fields.check_out_date}</p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label>Guests (Adults / Child / Infant)</Label>
                      <div className="flex gap-2">
                        <Input
                          aria-label="Adults"
                          value={reservationForm.adultCount}
                          onChange={(event) => setFormField("adultCount", event.target.value)}
                          type="number"
                          placeholder="Adults"
                          className="w-full"
                          min="1"
                        />
                        <Input
                          aria-label="Children"
                          value={reservationForm.childCount}
                          onChange={(event) => setFormField("childCount", event.target.value)}
                          type="number"
                          placeholder="Child"
                          className="w-full"
                          min="0"
                        />
                        <Input
                          aria-label="Infants"
                          value={reservationForm.infantCount}
                          onChange={(event) => setFormField("infantCount", event.target.value)}
                          type="number"
                          placeholder="Infant"
                          className="w-full"
                          min="0"
                        />
                      </div>
                    </div>
                    <div className="flex items-end pb-1">
                      <label className="flex cursor-pointer items-center gap-2 text-xs">
                        <Switch
                          checked={reservationForm.isVip}
                          onCheckedChange={(checked) => setFormField("isVip", checked)}
                        />
                        <span>Mark as VIP guest</span>
                      </label>
                    </div>
                    <div className="col-span-2 space-y-1.5">
                      <Label htmlFor="create-notes">Guest Notes</Label>
                      <Textarea
                        id="create-notes"
                        rows={2}
                        value={reservationForm.notes}
                        onChange={(event) => setFormField("notes", event.target.value)}
                        placeholder="Special requests..."
                      />
                    </div>
                  </div>
                  {reservationMutation.isError && (
                    <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                      {reservationError.message}
                    </div>
                  )}
                  <Button className="w-full" disabled={!canSubmitReservation} type="submit">
                    {reservationMutation.isPending ? "Creating..." : "Create Reservation"}
                  </Button>
                </form>
              </TabsContent>
              <TabsContent value="csv" className="space-y-4 pt-4">
                <form className="space-y-4" onSubmit={onUpload}>
                  <div className="space-y-2">
                    <Label>Source Account</Label>
                    <NativeSelect value={uploadSourceAccount} onChange={(e) => setUploadSourceAccount(e.target.value)}>
                      {sourceAccounts.map((a) => <option key={a} value={a}>{a}</option>)}
                    </NativeSelect>
                  </div>
                  <div className="space-y-2">
                    <Label>CSV File</Label>
                    <Input name="file" type="file" accept=".csv" required />
                  </div>
                  <div className="flex items-center gap-3 pt-2">
                    <Switch checked={uploadDryRun} onCheckedChange={setUploadDryRun} />
                    <span className="text-sm">Dry run</span>
                  </div>
                  <Button type="submit" className="w-full" disabled={uploadingCsv}>
                    {uploadingCsv ? "Uploading..." : "Upload CSV"}
                  </Button>
                </form>
                <SummaryPanel summary={uploadSummary} />
              </TabsContent>
            </Tabs>
          </DialogContent>
        </Dialog>
      </div>
    </header>
  );
}
