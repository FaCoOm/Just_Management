CREATE TABLE "ota_profile_credentials" (
    "profile_id" UUID NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ota_profile_credentials_pkey" PRIMARY KEY ("profile_id"),
    CONSTRAINT "ota_profile_credentials_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "ota_listing_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
