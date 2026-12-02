CREATE TABLE "room_types" (
  "id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "family" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "ota_name" TEXT,
  "max_occupancy" INTEGER NOT NULL DEFAULT 2,
  "dynamic_title_from_ota" BOOLEAN NOT NULL DEFAULT false,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "archived_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "room_types_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "room_types_occupancy_check" CHECK ("max_occupancy" > 0),
  CONSTRAINT "room_types_archive_check" CHECK ("is_active" = ("archived_at" IS NULL))
);
CREATE UNIQUE INDEX "room_types_code_key" ON "room_types"("code");
CREATE UNIQUE INDEX "room_types_title_key" ON "room_types"("title");

ALTER TABLE "rooms" ADD COLUMN "room_type_id" UUID,
  ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "archived_at" TIMESTAMPTZ(6),
  ADD COLUMN "display_title_override" TEXT,
  ADD CONSTRAINT "rooms_archive_check" CHECK ("is_active" = ("archived_at" IS NULL));
CREATE INDEX "rooms_room_type_id_idx" ON "rooms"("room_type_id");
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_room_type_id_fkey"
  FOREIGN KEY ("room_type_id") REFERENCES "room_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
INSERT INTO "room_types" ("id", "code", "family", "title", "ota_name", "max_occupancy", "dynamic_title_from_ota") VALUES
  (gen_random_uuid(), '1', 'Master', 'Master', 'Master Room with Balcony & Kitchen', 2, false),
  (gen_random_uuid(), '2', 'Standard', 'Standard', 'Standard Room', 2, false),
  (gen_random_uuid(), '3', 'Twin Room', 'Double Beds', 'Double-Bed Room with Kitchen', 3, false),
  (gen_random_uuid(), '3.2', 'Twin Room', 'Master (Queen + Single)', 'Master Room — Queen + Single', 3, false),
  (gen_random_uuid(), '3.3', 'Twin Room', 'Master (Queen + Single, Larger)', 'Master Room — Queen + Single (Spacious)', 3, false),
  (gen_random_uuid(), '4', 'Deluxe Queen', 'Deluxe Queen', 'Deluxe Queen — Balcony, Kitchen & Bathtub', 2, false),
  (gen_random_uuid(), '4.2', 'Deluxe Queen', 'Deluxe Queen (Larger)', 'Deluxe Queen (Spacious)', 2, false),
  (gen_random_uuid(), '5', 'Double Room (Balcony)', 'Double Room (Balcony)', 'Double Room — Two Queens, Balcony & Kitchen', 4, false),
  (gen_random_uuid(), '6', 'Double Room (Bathtub)', 'Double Room (Bathtub)', 'Double Room — Two Queens, Kitchen & Bathtub', 4, false),
  (gen_random_uuid(), '7', 'Deluxe Queen (Compact)', 'Deluxe Queen (Compact)', 'Deluxe Queen Studio with Kitchen', 2, false),
  (gen_random_uuid(), '8', 'Luxury Apartment', 'Luxury Apartment', 'Two-Bedroom Luxury Apartment', 4, false),
  (gen_random_uuid(), '9', 'Mocha', 'Mocha', 'Airbnb', 2, true);

-- Existing rooms store type titles, not codes. Unrecognized legacy values stay
-- nullable and retain their original text rather than being guessed or deleted.
UPDATE "rooms" AS r SET "room_type_id" = t."id"
FROM "room_types" AS t WHERE r."room_type" = t."title";

UPDATE "properties" AS p SET "total_rooms" = (
  SELECT count(*) FROM "rooms" AS r WHERE r."property_id" = p."id" AND r."is_active"
);
CREATE FUNCTION "inventory_count_rooms"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD."is_active" THEN
    UPDATE "properties" SET "total_rooms" = "total_rooms" - 1 WHERE "id" = OLD."property_id";
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."is_active" THEN
    UPDATE "properties" SET "total_rooms" = "total_rooms" + 1 WHERE "id" = NEW."property_id";
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "inventory_count_rooms" AFTER INSERT OR DELETE OR UPDATE OF "property_id", "is_active"
ON "rooms" FOR EACH ROW EXECUTE FUNCTION "inventory_count_rooms"();

CREATE FUNCTION "inventory_guard_active_type"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE type_active BOOLEAN;
BEGIN
  IF NEW."is_active" AND NEW."room_type_id" IS NOT NULL THEN
    SELECT "is_active" INTO type_active FROM "room_types" WHERE "id" = NEW."room_type_id" FOR SHARE;
    IF type_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Cannot assign an inactive room type' USING ERRCODE = '23514', CONSTRAINT = 'rooms_active_type';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "rooms_active_type" BEFORE INSERT OR UPDATE OF "room_type_id", "is_active"
ON "rooms" FOR EACH ROW EXECUTE FUNCTION "inventory_guard_active_type"();

-- Serialize assignment against archival even for legacy mapping writers.
CREATE FUNCTION "inventory_guard_active_mapping"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE room_active BOOLEAN;
BEGIN
  IF NEW."status" = 'active' AND NEW."archived_at" IS NULL THEN
    SELECT "is_active" INTO room_active FROM "rooms" WHERE "id" = NEW."room_id" FOR SHARE;
    IF room_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Cannot map an inactive room' USING ERRCODE = '23514', CONSTRAINT = 'listing_mapping_active_room';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "listing_mapping_active_room" BEFORE INSERT OR UPDATE OF "room_id", "status", "archived_at"
ON "listing_room_mappings" FOR EACH ROW EXECUTE FUNCTION "inventory_guard_active_mapping"();
