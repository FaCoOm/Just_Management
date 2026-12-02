/**
 * Merge surplus rooms inside SoT properties.
 *
 * Default mode is `--check`, which is read-only and prints the merge/delete
 * plan for the known surplus rooms.
 *
 * Apply mode is disabled until merges preserve operator data and titles.
 *
 * Run:
 *   npm --prefix backend run merge:surplus-rooms          # equivalent to --check
 *   npm --prefix backend run merge:surplus-rooms -- --check
 */

import process from "node:process";
import { PrismaClient } from "@prisma/client";
import { findPropertyBySlug } from "../src/lib/rooms-source-of-truth";

const prisma = new PrismaClient();

interface RunOptions {
  apply: boolean;
  check: boolean;
}

interface RoomReferenceSummary {
  listingRoomMappings: number;
  reservationRoomAllocations: number;
  reservationPrimaryRoomRefs: number;
  guestRefs: number;
  guestRequestRefs: number;
  maintenanceIssueRefs: number;
}

interface PropertyRow {
  id: string;
  slug: string;
  name: string;
}

interface RoomRow {
  id: string;
  property_id: string;
  room_number: string;
  property: { slug: string };
}

interface MergeRoomSpec {
  kind: "merge";
  surplusPropertySlug: string;
  surplusRoomNumber: string;
  canonicalPropertySlug: string;
  canonicalRoomNumber: string;
}

interface DeleteOnlyRoomSpec {
  kind: "delete-only";
  surplusPropertySlug: string;
  surplusRoomNumber: string;
}

type SurplusRoomSpec = MergeRoomSpec | DeleteOnlyRoomSpec;

interface PlannedRoomMutationBase {
  spec: SurplusRoomSpec;
  surplusProperty: PropertyRow;
  surplusRoom: RoomRow;
  references: RoomReferenceSummary;
}

interface PlannedMergeRoomMutation extends PlannedRoomMutationBase {
  spec: MergeRoomSpec;
  canonicalProperty: PropertyRow;
  canonicalRoom: RoomRow;
}

interface PlannedDeleteOnlyRoomMutation extends PlannedRoomMutationBase {
  spec: DeleteOnlyRoomSpec;
}

type PlannedRoomMutation = PlannedMergeRoomMutation | PlannedDeleteOnlyRoomMutation;

interface CountedReference {
  table: string;
  count: number;
}

const SURPLUS_ROOM_SPECS: SurplusRoomSpec[] = [
  {
    kind: "merge",
    surplusPropertySlug: "tc",
    surplusRoomNumber: "8.05",
    canonicalPropertySlug: "tc",
    canonicalRoomNumber: "C 8.05",
  },
  {
    kind: "merge",
    surplusPropertySlug: "tc",
    surplusRoomNumber: "C12.02",
    canonicalPropertySlug: "tc",
    canonicalRoomNumber: "C 12.02",
  },
  {
    kind: "merge",
    surplusPropertySlug: "ll",
    surplusRoomNumber: "coffee 3",
    canonicalPropertySlug: "ll",
    canonicalRoomNumber: "Coffee 3",
  },
  {
    kind: "merge",
    surplusPropertySlug: "ll",
    surplusRoomNumber: "Latte 1",
    canonicalPropertySlug: "ll",
    canonicalRoomNumber: "Latte",
  },
  {
    kind: "merge",
    surplusPropertySlug: "cc",
    surplusRoomNumber: "303 (301 cÅ©)",
    canonicalPropertySlug: "cc",
    canonicalRoomNumber: "303",
  },
  {
    kind: "merge",
    surplusPropertySlug: "cc",
    surplusRoomNumber: "303 (301 cu)",
    canonicalPropertySlug: "cc",
    canonicalRoomNumber: "303",
  },
  {
    kind: "merge",
    surplusPropertySlug: "ta",
    surplusRoomNumber: "The Alley 1",
    canonicalPropertySlug: "ta",
    canonicalRoomNumber: "Alley 1",
  },
  {
    kind: "delete-only",
    surplusPropertySlug: "ll",
    surplusRoomNumber: "C2-M2",
  },
];

function parseOptions(argv: string[]): RunOptions {
  const apply = argv.includes("--apply");
  if (apply && argv.includes("--check")) throw new Error("Choose either --check or --apply, not both.");
  const check = argv.includes("--check") || !apply;
  return { apply, check };
}

function roomKey(propertySlug: string, roomNumber: string): string {
  return `${propertySlug}::${roomNumber}`;
}

function isMergePlanEntry(entry: PlannedRoomMutation): entry is PlannedMergeRoomMutation {
  return entry.spec.kind === "merge";
}

function isDeleteOnlyPlanEntry(entry: PlannedRoomMutation): entry is PlannedDeleteOnlyRoomMutation {
  return entry.spec.kind === "delete-only";
}

function collectUnexpectedRoomReferences(references: RoomReferenceSummary): CountedReference[] {
  return [
    { table: "guests", count: references.guestRefs },
    { table: "guest_requests", count: references.guestRequestRefs },
    { table: "maintenance_issues", count: references.maintenanceIssueRefs },
  ].filter((entry) => entry.count > 0);
}

export function validateSpecsAgainstSoT(): void {
  for (const spec of SURPLUS_ROOM_SPECS) {
    const surplusProperty = findPropertyBySlug(spec.surplusPropertySlug);
    if (!surplusProperty) {
      throw new Error(`Unknown surplus property slug in merge script: ${spec.surplusPropertySlug}`);
    }

    if (spec.kind === "merge") {
      const canonicalProperty = findPropertyBySlug(spec.canonicalPropertySlug);
      if (!canonicalProperty) {
        throw new Error(`Unknown canonical property slug in merge script: ${spec.canonicalPropertySlug}`);
      }

      const canonicalRoomExists = canonicalProperty.rooms.some(
        (room) => room.roomName === spec.canonicalRoomNumber,
      );
      if (!canonicalRoomExists) {
        throw new Error(
          `Canonical room not present in SoT: ${spec.canonicalPropertySlug} / "${spec.canonicalRoomNumber}"`,
        );
      }
    }
  }
}

async function countRoomReferences(roomId: string): Promise<RoomReferenceSummary> {
  const [
    listingRoomMappings,
    reservationRoomAllocations,
    reservationPrimaryRoomRefs,
    guestRefs,
    guestRequestRefs,
    maintenanceIssueRefs,
  ] = await prisma.$transaction([
    prisma.listing_room_mappings.count({ where: { room_id: roomId } }),
    prisma.reservation_room_allocations.count({ where: { room_id: roomId } }),
    prisma.reservations.count({ where: { primary_room_id: roomId } }),
    prisma.guests.count({ where: { room_id: roomId } }),
    prisma.guest_requests.count({ where: { room_id: roomId } }),
    prisma.maintenance_issues.count({ where: { room_id: roomId } }),
  ]);

  return {
    listingRoomMappings,
    reservationRoomAllocations,
    reservationPrimaryRoomRefs,
    guestRefs,
    guestRequestRefs,
    maintenanceIssueRefs,
  };
}

function expectProperty(propertiesBySlug: Map<string, PropertyRow>, slug: string): PropertyRow {
  const property = propertiesBySlug.get(slug);
  if (!property) {
    throw new Error(`Property not found in DB: ${slug}`);
  }
  return property;
}

function expectSingleRoom(roomsByKey: Map<string, RoomRow[]>, propertySlug: string, roomNumber: string): RoomRow {
  const matches = roomsByKey.get(roomKey(propertySlug, roomNumber)) ?? [];
  if (matches.length === 0) {
    throw new Error(`Room not found in DB: ${propertySlug} / "${roomNumber}"`);
  }
  if (matches.length > 1) {
    throw new Error(`Room lookup ambiguous in DB: ${propertySlug} / "${roomNumber}" (${matches.length} rows)`);
  }
  return matches[0];
}

async function buildPlan(): Promise<PlannedRoomMutation[]> {
  const propertySlugs = Array.from(
    new Set(
      SURPLUS_ROOM_SPECS.flatMap((spec) =>
        spec.kind === "merge"
          ? [spec.surplusPropertySlug, spec.canonicalPropertySlug]
          : [spec.surplusPropertySlug],
      ),
    ),
  );

  const [properties, rooms] = await Promise.all([
    prisma.properties.findMany({
      where: { slug: { in: propertySlugs } },
      select: { id: true, slug: true, name: true },
    }),
    prisma.rooms.findMany({
      where: { property: { slug: { in: propertySlugs } } },
      select: {
        id: true,
        property_id: true,
        room_number: true,
        property: { select: { slug: true } },
      },
    }),
  ]);

  const propertiesBySlug = new Map(properties.map((property) => [property.slug, property]));
  const roomsByKey = new Map<string, RoomRow[]>();
  for (const room of rooms) {
    const key = roomKey(room.property.slug, room.room_number);
    const existing = roomsByKey.get(key) ?? [];
    existing.push(room);
    roomsByKey.set(key, existing);
  }

  const plan: PlannedRoomMutation[] = [];

  for (const spec of SURPLUS_ROOM_SPECS) {
    const surplusProperty = expectProperty(propertiesBySlug, spec.surplusPropertySlug);
    const surplusKey = roomKey(spec.surplusPropertySlug, spec.surplusRoomNumber);
    const surplusMatches = roomsByKey.get(surplusKey) ?? [];
    if (surplusMatches.length === 0) {
      console.log(`  [SKIP]  Surplus room ${spec.surplusPropertySlug} / "${spec.surplusRoomNumber}" not found in DB; skipping.`);
      continue;
    }
    const surplusRoom = surplusMatches[0];
    const references = await countRoomReferences(surplusRoom.id);

    if (spec.kind === "delete-only") {
      plan.push({
        spec,
        surplusProperty,
        surplusRoom,
        references,
      });
      continue;
    }

    const canonicalProperty = expectProperty(propertiesBySlug, spec.canonicalPropertySlug);
    const canonicalRoom = expectSingleRoom(roomsByKey, spec.canonicalPropertySlug, spec.canonicalRoomNumber);

    if (canonicalRoom.id === surplusRoom.id) {
      throw new Error(
        `Canonical room resolves to same row as surplus room: ${spec.surplusPropertySlug} / "${spec.surplusRoomNumber}"`,
      );
    }

    plan.push({
      spec,
      surplusProperty,
      surplusRoom,
      canonicalProperty,
      canonicalRoom,
      references,
    });
  }

  return plan;
}

function printPlan(plan: PlannedRoomMutation[], opts: RunOptions): void {
  const mergeCount = plan.filter(isMergePlanEntry).length;
  const deleteOnlyCount = plan.length - mergeCount;

  console.log("Merge surplus rooms");
  console.log(`  Mode: ${opts.apply ? "APPLY" : "CHECK"}`);
  console.log(`  Configured surplus rooms: ${SURPLUS_ROOM_SPECS.length}`);
  console.log(`  Planned surplus rooms: ${plan.length}`);
  console.log(`  Merge targets: ${mergeCount}`);
  console.log(`  Delete-only targets: ${deleteOnlyCount}`);
  console.log("\n=== Historical room actions (hypothetical; apply disabled) ===");

  for (const entry of plan) {
    if (isMergePlanEntry(entry)) {
      console.log(
        `  MERGE   ${entry.spec.surplusPropertySlug} / "${entry.spec.surplusRoomNumber}"  id=${entry.surplusRoom.id}` +
          `  ->  ${entry.spec.canonicalPropertySlug} / "${entry.spec.canonicalRoomNumber}"  id=${entry.canonicalRoom.id}`,
      );
    } else {
      console.log(
        `  DELETE  ${entry.spec.surplusPropertySlug} / "${entry.spec.surplusRoomNumber}"  id=${entry.surplusRoom.id}` +
          "  (delete-only composite; mappings/allocations would have been dropped)",
      );
    }

    console.log(
      `          refs  listing_room_mappings=${entry.references.listingRoomMappings}` +
        `  reservation_room_allocations=${entry.references.reservationRoomAllocations}` +
        `  reservations.primary_room_id=${entry.references.reservationPrimaryRoomRefs}`,
    );

    const unexpectedRefParts = collectUnexpectedRoomReferences(entry.references);

    if (unexpectedRefParts.length > 0) {
      console.log(
        `          BLOCK unexpected refs: ${unexpectedRefParts
          .map((part) => `${part.table}=${part.count}`)
          .join(" ")}`,
      );
    }

    if (isDeleteOnlyPlanEntry(entry) && entry.references.reservationPrimaryRoomRefs > 0) {
      console.log(
        '          BLOCK delete-only special case: reservations.primary_room_id must be 0 before deleting ll / "C2-M2"',
      );
    }
  }
}


export function reportRetiredRooms(): void {
  console.log('\n  UNRESOLVED / MANUAL: theo / "B20.12A Main" and retired "B20.12A" have no canonical target in the 43-room source of truth. No replacement is inferred.');
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  if (opts.apply) {
    throw new Error("Room mutations refused: preserving operator mappings, selections, and reservation history cannot be guaranteed. Resolve each case manually; no changes were made.");
  }
  validateSpecsAgainstSoT();
  const plan = await buildPlan();
  printPlan(plan, opts);
  reportRetiredRooms();
  console.log("\nCHECK mode complete. Apply is disabled; this check makes no changes.");
}

if (require.main === module) main()
  .then(() => prisma.$disconnect())
  .catch((err: unknown) => {
    console.error("merge-surplus-rooms failed:", err);
    process.exitCode = 1;
    return prisma.$disconnect();
  });
