import type { RoomStatus } from "@/types/database";

/** Contract for the guarded inventory repository; transport belongs in rest-repositories. */
export interface InventoryRoom {
  id: string;
  propertyId: string;
  name: string;
  number: string;
  roomTypeId: string | null;
  floor: number;
  status: string;
  displayTitleOverride: string | null;
  primaryTitleListingId: string | null;
}

export interface InventoryRoomInput {
  propertyId: string;
  name: string;
  number: string;
  roomTypeId: string | null;
  floor: number;
  status: string;
  displayTitleOverride: string | null;
  primaryTitleListingId?: string | null;
  /** Omitted means unchanged; credentials must not be included in list responses. */
  passcode?: string | null;
}

export interface InventoryRoomTypeInput {
  code: string;
  family: string;
  title: string;
  otaName: string | null;
  maxOccupancy: number;
  dynamicTitleFromOta: boolean;
}

export interface InventoryRoomType extends InventoryRoomTypeInput {
  id: string;
}

export interface RoomDependencyPreflight {
  listingRoomMappings: number;
  reservationRoomAllocations: number;
  primaryReservations: number;
  maintenanceIssues: number;
  guestRequests: number;
  guests: number;
  stayRegistrations: number;
  /** Informational only: the server must recheck dependencies atomically at removal. */
  removal: "delete" | "archive";
}

/** All methods reject on authorization, validation, conflict, and transport errors. */
export interface InventoryAdapter {
  bulkUpdateStatus(roomIds: string[], status: RoomStatus): Promise<{ updated: number }>;
  listRooms(): Promise<InventoryRoom[]>;
  listRoomTypes(): Promise<InventoryRoomType[]>;
  createRoom(input: InventoryRoomInput): Promise<InventoryRoom>;
  updateRoom(id: string, input: InventoryRoomInput): Promise<InventoryRoom>;
  setPrimaryTitleListing(id: string, primaryTitleListingId: string | null): Promise<InventoryRoom>;
  preflightRoomRemoval(id: string): Promise<RoomDependencyPreflight>;
  removeRoom(id: string): Promise<{ removal: "delete" | "archive" }>;
  createRoomType(input: InventoryRoomTypeInput): Promise<InventoryRoomType>;
  updateRoomType(id: string, input: InventoryRoomTypeInput): Promise<InventoryRoomType>;
  /** Must reject while active rooms still refer to the type. */
  archiveRoomType(id: string): Promise<void>;
  /** Reassign all active references atomically; archive remains a separate action. */
  reassignRoomType(id: string, targetTypeId: string): Promise<void>;
}
