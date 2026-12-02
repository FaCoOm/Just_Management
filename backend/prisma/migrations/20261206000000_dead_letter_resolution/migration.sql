ALTER TABLE "sync_dead_letters"
  ADD COLUMN "resolved_at" TIMESTAMPTZ(6),
  ADD COLUMN "resolution_sync_run_id" UUID,
  ADD COLUMN "resolution_listing_id" UUID;
