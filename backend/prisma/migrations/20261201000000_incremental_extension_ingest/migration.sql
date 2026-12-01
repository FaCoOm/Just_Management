-- Preserve ambiguous source observations without inventing booking dates.
ALTER TABLE "provider_reservation_import_rows"
  ALTER COLUMN "check_in_date" DROP NOT NULL,
  ALTER COLUMN "check_out_date" DROP NOT NULL;

ALTER TABLE "sync_runs"
  ADD COLUMN "idempotency_key" TEXT,
  ADD COLUMN "request_hash" TEXT,
  ADD COLUMN "response_summary" JSONB;

CREATE UNIQUE INDEX "sync_runs_idempotency_unique"
  ON "sync_runs" ("source_account", "endpoint", "idempotency_key");

-- Existing duplicate identifiers must be reconciled by an operator before deployment.
-- Do not silently delete bookings or external references during this migration.
CREATE UNIQUE INDEX "refs_provider_res_unique"
  ON "reservation_external_refs" ("channel_id", "external_account_id", "provider_reservation_id");
CREATE UNIQUE INDEX "refs_confirmation_unique"
  ON "reservation_external_refs" ("channel_id", "external_account_id", "confirmation_code");
DROP INDEX "refs_provider_res_idx";
DROP INDEX "refs_confirmation_idx";
