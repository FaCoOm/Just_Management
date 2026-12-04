/**
 * REST API implementation of repository interfaces for the current runtime.
 * Calls the Express/Prisma backend instead of Supabase.
 */
import type {
  PropertyRepository,
  DashboardRepository,
  RoomRepository,
  ReservationRepository,
  GuestRequestRepository,
  StayExperienceRepository,
  FolioRepository,
  CheckInOutRepository,
  TenantRepository,
  StayRegistrationRepository,
  MaintenanceRepository,
  ChannelRepository,
  DiningEventRepository,
  IngestRepository,
  AuthGrant,
  IntegrationRepository,
  RateRepository,
  RepositoryFactory,
  SecurityAuditRepository,
  StatsRepository,
  StaffRepository,
  TaxExportRepository,
} from "./types";
import type { ReservationCreateInput, RoomStatus } from "@/types/database";
import type { InventoryAdapter, InventoryRoom, InventoryRoomType, RoomDependencyPreflight } from "@/components/rooms/inventory-adapter";

type FetchFn = typeof fetch;

export interface OtaMapping {
  id: string; roomId: string; role: "full_occupancy" | "composite"; sortOrder: number; notes: string | null;
  room: { id: string; propertyId: string; number: string; name: string; type: string; property: { id: string; name: string; slug: string }; dynamicTitleFromOta: boolean; primaryTitleListingId: string | null; displayTitleOverride: string | null };
}
export interface OtaAlias { id: string; value: string; type: string; status: "active" | "archived" }
export interface OtaSuggestion { roomNumbers: string[]; propertySlug?: string; driftType?: string; errorCode?: string; error?: string }
export interface OtaListing {
  id: string; providerListingId: string; title: string | null; internalName: string | null; listingType: string | null; status: string;
  publicUrl: string | null; hostEditorUrl: string | null; lastSyncedAt: string | null;
  account: { id: string; key: string; name: string }; mappings: OtaMapping[]; aliases: OtaAlias[];
  mappingVersion: string; suggestion: OtaSuggestion | null;
}
export class OtaMappingConflict extends Error {}

async function otaRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await apiFetch(apiUrl(path), {
    method, credentials: "include", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 409) throw new OtaMappingConflict(path.startsWith("/api/sync-dead-letters/") ? "Resolution conflicts with the current listing or mapping. Reload and review it before retrying." : "This record changed elsewhere. Reload before saving.");
  if (response.status === 404 && path.startsWith("/api/sync-dead-letters/")) throw new Error("This dead letter is no longer recoverable. Reload the sync run and review the source.");
  if (!response.ok) throw new Error(`Request failed (${response.status}) for ${path}`);
  return response.json() as Promise<T>;
}

export const otaMappingsRepository = {
  getAll: () => otaRequest<{ listings: OtaListing[] }>("/api/otas/mappings"),
  replace: (id: string, mappingVersion: string, mappings: { roomId: string; role: "full_occupancy" | "composite"; notes?: string }[]) =>
    otaRequest<{ mappings: OtaMapping[]; mappingVersion: string }>(`/api/channel-listings/${encodeURIComponent(id)}/mappings`, "PUT", { mappingVersion, mappings }),
  addAlias: (id: string, value: string) => otaRequest<unknown>(`/api/channel-listings/${encodeURIComponent(id)}/aliases`, "POST", { value }),
  setAliasStatus: (id: string, aliasId: string, status: "active" | "archived") => otaRequest<unknown>(`/api/channel-listings/${encodeURIComponent(id)}/aliases/${encodeURIComponent(aliasId)}`, "PATCH", { status }),
};

export interface OtaProfileContent {
  mainTitle: string | null; internalName: string | null; maxGuests: number | null;
  descriptions: Record<string, string>; amenities: string[]; arrivalGuide: Record<string, string>;
}
export interface OtaProfile extends OtaProfileContent {
  id: string; sourceAccount: string; channelListingId: string | null; providerListingId: string | null;
  profileKey: string; scope: string; contentHash: string; sourceUpdatedAt: string | null; lastSyncedAt: string;
}
export interface OtaRevision { id: string; source: string; snapshot: OtaProfileContent; contentHash: string; createdBy: string | null; createdAt: string }
export interface SyncRun { id: string; source_type: string; source_account: string; endpoint: string; is_dry_run: boolean; status: string; processed_count: number; created_count: number; updated_count: number; skipped_count: number; dead_letter_count: number; started_at: string; finished_at: string | null }
export interface SyncDeadLetter { id: string; failure_code: string; source_row_number: number | null; created_at: string; resolved_at: string | null; resolution_sync_run_id: string | null; resolvable: boolean }
export interface BrowserApproval { id: string; source_account: string; listing_id: string; status: string; created_at: string; proposal: { section?: string } }
export const otaProfilesRepository = {
  getAll: (offset = 0) => otaRequest<{ profiles: OtaProfile[]; nextOffset: number | null }>(`/api/otas/profiles?offset=${offset}`),
  get: (id: string) => otaRequest<{ profile: OtaProfile }>(`/api/otas/profiles/${encodeURIComponent(id)}`),
  revisions: (id: string, offset = 0) => otaRequest<{ revisions: OtaRevision[]; nextOffset: number | null }>(`/api/otas/profiles/${encodeURIComponent(id)}/revisions?offset=${offset}`),
  save: (id: string, contentHash: string, content: OtaProfileContent) => otaRequest<{ profile: OtaProfile }>(`/api/otas/profiles/${encodeURIComponent(id)}`, "PUT", { contentHash, ...content }),
};
export const otaSyncRepository = {
  runs: () => otaRequest<{ runs: SyncRun[] }>("/api/sync-runs"),
  deadLetters: (id: string) => otaRequest<{ deadLetters: SyncDeadLetter[] }>(`/api/sync-runs/${encodeURIComponent(id)}/dead-letters`),
  prepare: (id: string) => otaRequest<{ listingId: string }>(`/api/sync-dead-letters/${encodeURIComponent(id)}/prepare`, "POST"),
  retry: (id: string, listingId: string) => otaRequest<{ syncRunId: string; updated: number }>(`/api/sync-dead-letters/${encodeURIComponent(id)}/retry`, "POST", { listingId }),
  approvals: () => otaRequest<{ approvals: BrowserApproval[] }>("/api/operator/browser-approvals"),
};

export function proposeBrowserContent(input: {
  sourceAccount: string;
  listingId: string;
  section: "guests" | "description" | "amenities" | "arrival-directions" | "arrival-house-manual" | "arrival-checkin-out";
  profile: Record<string, unknown>;
}): Promise<{ request: { id: string } }> {
  return otaRequest('/api/operator/browser-approvals', 'POST', input);
}

export async function proposeBrowserTitle(input: { sourceAccount: string; listingId: string; title: string }): Promise<{ request: { id: string } }> {
  return otaRequest('/api/operator/browser-approvals', 'POST', {
    sourceAccount: input.sourceAccount, listingId: input.listingId,
    section: 'title', profile: { titleSection: { mainTitle: input.title } },
  });
}

// Use the global fetch API (Node 18+ or browser).
// In Vite dev, calls are proxied; in production, point at the deployed API.
let getAccessToken: (() => Promise<string | null>) | undefined;

export function setAccessTokenGetter(getter: (() => Promise<string | null>) | undefined) {
  getAccessToken = getter;
}

export const apiFetch: FetchFn = async (input, init) => {
  const token = await getAccessToken?.();
  if (!token) return init === undefined ? fetch(input) : fetch(input, init);
  const target = new URL(input instanceof Request ? input.url : input.toString(), window.location.href);
  const apiOrigin = new URL(import.meta.env.VITE_TRACK_B_API_URL || window.location.origin, window.location.href).origin;
  if (target.origin !== apiOrigin) throw new Error("Refusing to send credentials to an unconfigured API origin");
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(input, { ...init, headers, credentials: init?.credentials ?? "include" });
};

export async function downloadTaxExport(url: string): Promise<void> {
  const response = await apiFetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = "tax-export.xlsx";
  link.click();
  URL.revokeObjectURL(objectUrl);
}

export function apiUrl(path: string): string {
  const base = import.meta.env.VITE_TRACK_B_API_URL ?? "";
  return `${base}${path}`;
}

async function inventoryRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await apiFetch(apiUrl(`/api/inventory${path}`), {
    method,
    credentials: "include",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const code = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string" ? payload.error : null;
    throw new Error(code ? `Inventory request failed (${response.status}): ${code}` : `Inventory request failed (${response.status}).`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const inventoryRepository: InventoryAdapter = {
  bulkUpdateStatus: (roomIds, status) => inventoryRequest<{ updated: number }>("/rooms/bulk-status", "POST", { roomIds, status }),
  listRooms: async () => (await inventoryRequest<{ rooms: InventoryRoom[] }>("/rooms")).rooms,
  listRoomTypes: async () => (await inventoryRequest<{ roomTypes: InventoryRoomType[] }>("/room-types")).roomTypes,
  createRoom: async (input) => (await inventoryRequest<{ room: InventoryRoom }>("/rooms", "POST", input)).room,
  updateRoom: async (id, input) => (await inventoryRequest<{ room: InventoryRoom }>(`/rooms/${encodeURIComponent(id)}`, "PATCH", input)).room,
  setPrimaryTitleListing: async (id, primaryTitleListingId) => (await inventoryRequest<{ room: InventoryRoom }>(`/rooms/${encodeURIComponent(id)}/primary-title-listing`, "PATCH", { primaryTitleListingId })).room,
  preflightRoomRemoval: (id) => inventoryRequest<RoomDependencyPreflight>(`/rooms/${encodeURIComponent(id)}/removal-preflight`),
  removeRoom: (id) => inventoryRequest<{ removal: "delete" | "archive" }>(`/rooms/${encodeURIComponent(id)}`, "DELETE"),
  createRoomType: async (input) => (await inventoryRequest<{ roomType: InventoryRoomType }>("/room-types", "POST", input)).roomType,
  updateRoomType: async (id, input) => (await inventoryRequest<{ roomType: InventoryRoomType }>(`/room-types/${encodeURIComponent(id)}`, "PATCH", input)).roomType,
  archiveRoomType: (id) => inventoryRequest<void>(`/room-types/${encodeURIComponent(id)}`, "DELETE"),
  reassignRoomType: async (id, targetTypeId) => { await inventoryRequest<{ reassigned: number }>(`/room-types/${encodeURIComponent(id)}/reassign`, "POST", { targetTypeId }); },
};

function withQuery(
  path: string,
  params: Record<string, string | number | undefined>
) {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }

  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await apiFetch(apiUrl(path));
  if (!res.ok) {
    throw new Error(`Request failed (${res.status}) for ${path}`);
  }
  return res.json();
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(apiUrl(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

async function putJson<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(apiUrl(path), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

async function patchJson<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(apiUrl(path), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

async function postEmpty<T>(path: string): Promise<T> {
  const res = await apiFetch(apiUrl(path), { method: "POST" });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

function firstOrNull<T>(items: T[]): T | null {
  return items[0] ?? null;
}

async function deleteJson<T>(path: string): Promise<T> {
  const res = await apiFetch(apiUrl(path), { method: "DELETE" });
  if (!res.ok) {
    throw new Error(`Request failed (${res.status}) for ${path}`);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  return text ? JSON.parse(text) as T : undefined as T;
}

async function postForm<T>(path: string, body: FormData): Promise<T> {
  const res = await apiFetch(apiUrl(path), { method: "POST", body });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

// Property repository implementation
const dashboardRepo: DashboardRepository = {
  async getSummary(date, days, propertyId) {
    return getJson(
      withQuery("/api/dashboard/summary", {
        date,
        days,
        property_id: propertyId,
      })
    );
  },
};

// Property repository implementation
const propertyRepo: PropertyRepository = {
  async getAll() {
    return getJson("/api/properties");
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/properties/${id}`));
    return res.ok ? res.json() : null;
  },
};

// Room repository implementation
const roomRepo: RoomRepository = {
  async getAll() {
    return getJson("/api/rooms");
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/rooms/${id}`));
    return res.ok ? res.json() : null;
  },
  async getByPropertyId(propertyId) {
    return getJson(`/api/rooms?property_id=${propertyId}`);
  },
  async updateStatus(roomId: string, status: RoomStatus) {
    return patchJson(`/api/rooms/${roomId}/status`, { status });
  },
};

// Reservation repository implementation
const reservationRepo: ReservationRepository = {
  async create(input: ReservationCreateInput) {
    return postJson("/api/reservations", input);
  },
  async getAll() {
    return getJson("/api/reservations");
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/reservations/${id}`));
    return res.ok ? res.json() : null;
  },
  async getByPropertyId(propertyId) {
    return getJson(`/api/reservations?property_id=${propertyId}`);
  },
  async getByDateRange(startDate, endDate) {
    return getJson(`/api/reservations?start_date=${startDate}&end_date=${endDate}`);
  },
  async getByStatus(statuses) {
    // Pass first status as primary filter; backend can be extended for multi-status
    return getJson(`/api/reservations?status=${statuses[0]}`);
  },
  async getByCheckInDate(date) {
    return getJson(withQuery("/api/reservations", { check_in_date: date }));
  },
  async getByCheckOutDate(date) {
    return getJson(withQuery("/api/reservations", { check_out_date: date }));
  },
};

// Guest request repository implementation
const guestRequestRepo: GuestRequestRepository = {
  async getAll() {
    return getJson("/api/guest-requests");
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/guest-requests/${id}`));
    return res.ok ? res.json() : null;
  },
  async getByPropertyId(propertyId) {
    return getJson(`/api/guest-requests?property_id=${propertyId}`);
  },
  async create(input) {
    return postJson("/api/guest-requests", input);
  },
  async update(id, input) {
    return patchJson(`/api/guest-requests/${id}`, input);
  },
  async transitionStatus(id, status, assigned_to) {
    return patchJson(`/api/guest-requests/${id}/status`, { status, assigned_to });
  },
  async delete(id) {
    await deleteJson(`/api/guest-requests/${id}`);
  },
};

const tenantRepo: TenantRepository = {
  async getAll(propertyId, filters) {
    return getJson(withQuery("/api/tenants", {
      property_id: propertyId,
      status: filters?.status,
    }));
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/tenants/${id}`));
    return res.ok ? res.json() : null;
  },
  async create(input) {
    return postJson("/api/tenants", input);
  },
  async update(id, input) {
    return putJson(`/api/tenants/${id}`, input);
  },
  async delete(id) {
    await deleteJson(`/api/tenants/${id}`);
  },
};

const stayRegistrationRepo: StayRegistrationRepository = {
  async getAll(propertyId, filters) {
    return getJson(withQuery("/api/stay-registrations", {
      property_id: propertyId,
      tenant_id: filters?.tenant_id ?? undefined,
      room_id: filters?.room_id ?? undefined,
    }));
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/stay-registrations/${id}`));
    return res.ok ? res.json() : null;
  },
  async create(input) {
    return postJson("/api/stay-registrations", input);
  },
  async update(id, input) {
    return putJson(`/api/stay-registrations/${id}`, input);
  },
  async delete(id) {
    await deleteJson(`/api/stay-registrations/${id}`);
  },
};

const stayExperienceRepo: StayExperienceRepository = {
  async getAll(propertyId, filters) {
    return getJson(withQuery("/api/stay-experiences", {
      property_id: propertyId,
      reservation_id: filters?.reservation_id,
      stay_type: filters?.stay_type,
    }));
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/stay-experiences/${id}`));
    return res.ok ? res.json() : null;
  },
  async create(input) {
    return postJson("/api/stay-experiences", input);
  },
  async update(id, input) {
    return patchJson(`/api/stay-experiences/${id}`, input);
  },
  async delete(id) {
    await deleteJson(`/api/stay-experiences/${id}`);
  },
};

const folioRepo: FolioRepository = {
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/folios/${id}`));
    return res.ok ? res.json() : null;
  },
  async getByReservationId(reservationId) {
    return firstOrNull(await getJson(withQuery("/api/folios", { reservation_id: reservationId })));
  },
  async getByPropertyId(propertyId) {
    return getJson(withQuery("/api/folios", { property_id: propertyId }));
  },
  async addLineItem(folioId, input) {
    return postJson(`/api/folios/${folioId}/line-items`, input);
  },
  async recordPayment(folioId, input) {
    return postJson(`/api/folios/${folioId}/payments`, input);
  },
};

const checkInOutRepo: CheckInOutRepository = {
  async checkIn(reservationId) {
    return postEmpty(`/api/reservations/${reservationId}/check-in`);
  },
  async checkOut(reservationId) {
    return postEmpty(`/api/reservations/${reservationId}/check-out`);
  },
};

// Maintenance repository implementation
const maintenanceRepo: MaintenanceRepository = {
  async create(input) {
    return postJson("/api/maintenance", input);
  },
  async getAll() {
    return getJson("/api/maintenance");
  },
  async getById(id) {
    const res = await apiFetch(apiUrl(`/api/maintenance/${id}`));
    return res.ok ? res.json() : null;
  },
  async getByPropertyId(propertyId) {
    return getJson(`/api/maintenance?property_id=${propertyId}`);
  },
  async getOpenIssues() {
    return getJson("/api/maintenance?status=Open");
  },
};

const channelRepo: ChannelRepository = {
  async getAll() {
    return getJson("/api/channels");
  },
};

const diningEventRepo: DiningEventRepository = {
  async getAll() {
    return getJson("/api/dining-events");
  },
  async getByPropertyId(propertyId) {
    return getJson(withQuery("/api/dining-events", { property_id: propertyId }));
  },
  async create(input) {
    return postJson("/api/dining-events", input);
  },
};

const staffRepo: StaffRepository = {
  async getAll() {
    return getJson("/api/staff");
  },
  async create(input) {
    return postJson("/api/staff", input);
  },
};

const securityAuditRepo: SecurityAuditRepository = {
  async getAll() {
    return getJson("/api/security/audit");
  },
};

const rateRepo: RateRepository = {
  async getByDateRange(startDate, endDate, propertyId) {
    return getJson(withQuery("/api/rates", {
      start_date: startDate,
      end_date: endDate,
      property_id: propertyId,
    }));
  },
};

const taxExportRepo: TaxExportRepository = {
  async getPreview(date) {
    return getJson(withQuery("/api/tax-export/preview", { date }));
  },
  async getJobs() {
    return getJson("/api/tax-export/jobs");
  },
  async getSettings() {
    return getJson("/api/tax-export/settings");
  },
  async getJob(jobId) {
    return getJson(`/api/tax-export/jobs/${jobId}`);
  },
  async patchItem(id, body) {
    return patchJson(`/api/tax-export/items/${id}`, body);
  },
  async run(body) {
    return postJson("/api/tax-export/run", body);
  },
  async updateSettings(settings) {
    return putJson("/api/tax-export/settings", settings);
  },
  getDownloadUrl(params) {
    if (params.jobId) {
      return apiUrl(withQuery("/api/tax-export/download", { job_id: params.jobId }));
    }

    return apiUrl(withQuery("/api/tax-export/download", { date: params.date }));
  },
};

const integrationRepo: IntegrationRepository = {
  async getStatus() {
    return getJson("/api/integrations/status");
  },
  async getOperatorSession() {
    return getJson("/api/one/operator-session");
  },
  async loginOperator(password) {
    const res = await apiFetch(apiUrl("/api/one/operator-session"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error("Invalid operator password.");
      }
      if (res.status === 500) {
        throw new Error("Server error or CORS rejection. Please check backend configuration.");
      }
      throw new Error(`Authentication failed (${res.status}).`);
    }
  },
  async logoutOperator() {
    const res = await apiFetch(apiUrl("/api/one/operator-session"), { method: "DELETE" });
    if (!res.ok) throw new Error(`Logout failed: ${res.status}`);
  },
  async mintAuthGrant() {
    const res = await apiFetch(apiUrl("/api/one/auth-grant"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = (await res.json()) as AuthGrant;
    if (!res.ok) throw new Error(`Auth grant failed: ${res.status}`);
    return data;
  },
  async getConnections() {
    const res = await apiFetch(apiUrl("/api/one/connections"));
    const data = await res.json() as { connections: Awaited<ReturnType<IntegrationRepository["getConnections"]>> };
    if (!res.ok) throw new Error(`Connections failed: ${res.status}`);
    return data.connections;
  },
  async persistConnection(payload) {
    const res = await apiFetch(apiUrl("/api/one/connections"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identityType: "user", ...payload }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Persist connection failed: ${res.status}`);
    return data;
  },
  async disconnect(connectionKey) {
    const res = await apiFetch(apiUrl(`/api/one/connections/${encodeURIComponent(connectionKey)}`), {
      method: "DELETE",
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Disconnect failed: ${res.status}`);
    return data;
  },
};

const ingestRepo: IngestRepository = {
  async getPipelineStatus() {
    return getJson("/api/ingest/pipeline/status");
  },

  async runBuiltInListingsSync() {
    return postJson("/api/ingest/pipeline/run", {
      mode: "built-in",
      targetKind: "listings",
      dryRun: false,
    });
  },

  async uploadReservations(formData) {
    return postForm("/api/ingest/reservations", formData);
  },
};

const statsRepo: StatsRepository = {
  async getOccupancy(days, endDate, propertyId) {
    return getJson(
      withQuery("/api/stats/occupancy", {
        days,
        end_date: endDate,
        property_id: propertyId,
      })
    );
  },
};

// Repository factory for the current REST API runtime
export const createRestRepositories = (): RepositoryFactory => ({
  dashboard: dashboardRepo,
  properties: propertyRepo,
  rooms: roomRepo,
  reservations: reservationRepo,
  guestRequests: guestRequestRepo,
  tenantRepository: tenantRepo,
  stayRegistrationRepository: stayRegistrationRepo,
  stayExperiences: stayExperienceRepo,
  folios: folioRepo,
  checkInOut: checkInOutRepo,
  maintenance: maintenanceRepo,
  stats: statsRepo,
  channels: channelRepo,
  taxExport: taxExportRepo,
  integrations: integrationRepo,
  ingest: ingestRepo,
  diningEvents: diningEventRepo,
  staff: staffRepo,
  securityAudit: securityAuditRepo,
  rates: rateRepo,
});
