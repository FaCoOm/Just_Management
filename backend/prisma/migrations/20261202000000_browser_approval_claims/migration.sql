CREATE TABLE "browser_approvals" (
  "id" UUID NOT NULL,
  "source_account" TEXT NOT NULL,
  "listing_id" TEXT NOT NULL,
  "proposal" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "claim_hash" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "browser_approvals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "browser_approvals_status_check" CHECK ("status" IN ('pending', 'claimed', 'completed', 'rejected'))
);
CREATE INDEX "browser_approvals_source_account_status_idx" ON "browser_approvals"("source_account", "status");
