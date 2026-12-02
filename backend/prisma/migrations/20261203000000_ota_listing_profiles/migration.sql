CREATE TABLE "ota_listing_profiles" (
  "id" UUID NOT NULL,
  "external_account_id" UUID NOT NULL,
  "channel_listing_id" UUID,
  "provider_listing_id" TEXT,
  "profile_key" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "scraped_section" TEXT,
  "main_title" TEXT,
  "internal_name" TEXT,
  "max_guests" INTEGER,
  "descriptions" JSONB NOT NULL,
  "amenities" JSONB NOT NULL,
  "arrival_guide" JSONB NOT NULL,
  "content_hash" TEXT NOT NULL,
  "source_updated_at" TIMESTAMPTZ(6),
  "last_synced_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archived_at" TIMESTAMPTZ(6),
  CONSTRAINT "ota_listing_profiles_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ota_listing_profiles_scope_check" CHECK ("scope" IN ('full', 'space', 'arrival')),
  CONSTRAINT "ota_listing_profiles_external_account_id_fkey" FOREIGN KEY ("external_account_id") REFERENCES "external_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ota_listing_profiles_channel_listing_id_external_account_i_fkey" FOREIGN KEY ("channel_listing_id", "external_account_id") REFERENCES "channel_listings"("id", "external_account_id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ota_listing_profiles_external_account_id_profile_key_key" ON "ota_listing_profiles"("external_account_id", "profile_key");
CREATE INDEX "ota_listing_profiles_channel_listing_id_external_account_id_idx" ON "ota_listing_profiles"("channel_listing_id", "external_account_id");

CREATE TABLE "ota_listing_profile_revisions" (
  "id" UUID NOT NULL,
  "profile_id" UUID NOT NULL,
  "source" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "content_hash" TEXT NOT NULL,
  "created_by" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ota_listing_profile_revisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ota_listing_profile_revisions_source_check" CHECK ("source" IN ('extension_sync', 'operator_edit', 'browser_apply')),
  CONSTRAINT "ota_listing_profile_revisions_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "ota_listing_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ota_listing_profile_revisions_profile_id_created_at_idx" ON "ota_listing_profile_revisions"("profile_id", "created_at");
