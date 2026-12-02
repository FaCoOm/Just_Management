-- Do not choose winners or discard historical rows. Resolve duplicate active
-- identities manually, then retry this migration.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "rooms" WHERE "is_active" GROUP BY "property_id", "room_number" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate active room numbers exist within a property; resolve them before applying inventory identity migration';
  END IF;
END;
$$;
CREATE UNIQUE INDEX "rooms_active_property_number_key"
  ON "rooms" ("property_id", "room_number") WHERE "is_active";

ALTER TABLE "rooms" ADD COLUMN "primary_title_listing_id" UUID;
CREATE INDEX "rooms_primary_title_listing_id_idx" ON "rooms"("primary_title_listing_id");
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_primary_title_listing_id_fkey"
  FOREIGN KEY ("primary_title_listing_id") REFERENCES "channel_listings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Legacy writers can still supply only room_type. Link an exact active title;
-- retain unrecognized strings and null FK instead of guessing a type.
CREATE FUNCTION "inventory_bind_legacy_room_type"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE should_bind BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    should_bind := NEW."room_type_id" IS NULL;
  ELSE
    should_bind := NEW."room_type_id" IS NULL AND OLD."room_type_id" IS NULL AND NEW."room_type" IS DISTINCT FROM OLD."room_type";
  END IF;
  IF should_bind THEN
    SELECT "id" INTO NEW."room_type_id" FROM "room_types"
      WHERE "title" = NEW."room_type" AND "is_active" FOR SHARE;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "inventory_bind_legacy_room_type"
  BEFORE INSERT OR UPDATE OF "room_type", "room_type_id" ON "rooms"
  FOR EACH ROW EXECUTE FUNCTION "inventory_bind_legacy_room_type"();

UPDATE "rooms" AS r SET "room_type_id" = t."id"
FROM "room_types" AS t
WHERE r."room_type_id" IS NULL AND r."room_type" = t."title" AND t."is_active";
