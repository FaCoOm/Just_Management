import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import express from "express";
import { runDisposableVerification } from "../scripts/verify-ingestion-disposable";
import { createPrivateApiBoundary } from "../src/operator-auth";
import { createOtaProfilesRouter } from "../src/routes/ota-profiles";
import { registerSyncRoutes } from "../src/sync/routes";
import { createClerkTestFixture } from "./helpers/clerk-test-auth";

async function main() {
  await runDisposableVerification(async () => {
    const db = new PrismaClient();
    const scopedKey = randomBytes(32).toString("hex");
    const ordinaryKey = randomBytes(32).toString("hex");
    const previousKey = process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY;
    const previousKeys = process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS;
    const previousClerk = {
      CLERK_AUTH_ENABLED: process.env.CLERK_AUTH_ENABLED,
      CLERK_OPERATOR_USER_ID: process.env.CLERK_OPERATOR_USER_ID,
      CLERK_PUBLISHABLE_KEY: process.env.CLERK_PUBLISHABLE_KEY,
      CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
      CLERK_JWT_KEY: process.env.CLERK_JWT_KEY,
    };
    const fixture = createClerkTestFixture("user_disposable_operator");
    process.env.PROFILE_CREDENTIALS_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    delete process.env.PROFILE_CREDENTIALS_PREVIOUS_KEYS;
    process.env.CLERK_AUTH_ENABLED = "true";
    process.env.CLERK_OPERATOR_USER_ID = fixture.operatorUserId;
    process.env.CLERK_PUBLISHABLE_KEY = fixture.publishableKey;
    process.env.CLERK_SECRET_KEY = fixture.secretKey;
    process.env.CLERK_JWT_KEY = fixture.jwtKey;
    const app = express();
    app.use("/api/sync/v1", registerSyncRoutes(db, () => {}, { origin: `chrome-extension://${"a".repeat(32)}`, credentials: [
      { key: scopedKey, scopes: ["ingest:listing-profiles", "profiles:sensitive"], sourceAccounts: ["fixture"] },
      { key: ordinaryKey, scopes: ["ingest:listing-profiles"], sourceAccounts: ["fixture"] },
    ] }));
    app.use("/api", createPrivateApiBoundary());
    app.use("/api", createOtaProfilesRouter(db, () => false));
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const content = { profileKey: "fixture", scope: "full" };
      const contentHash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
      const credential = randomBytes(24).toString("hex");
      const ingest = await fetch(`${base}/api/sync/v1/ingest/listing-profiles`, { method: "POST", headers: { "Content-Type": "application/json", "X-Sync-Api-Key": scopedKey, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ schemaVersion: 1, profileMergeVersion: 1, sourceAccount: "fixture", dryRun: false, includeSensitive: true, profiles: [{ ...content, contentHash, credentials: { wifiPass: credential } }] }) });
      assert.equal(ingest.status, 200);
      const profile = await db.ota_listing_profiles.findFirstOrThrow({ where: { profile_key: "fixture" } });
      const url = `${base}/api/sync/v1/listing-profiles/${profile.id}/credentials?sourceAccount=fixture`;
      const get = (key: string, optIn: string) => fetch(`${url}${optIn}`, { headers: { "X-Sync-Api-Key": key } });
      const denied = await get(ordinaryKey, "&includeSensitive=true");
      assert.equal(denied.status, 403);
      assert.deepEqual(await denied.json(), { error: "SYNC_SCOPE_DENIED", scope: "profiles:sensitive" });
      const missing = await get(scopedKey, "");
      assert.equal(missing.status, 400);
      assert.deepEqual(await missing.json(), { error: "SENSITIVE_READ_OPT_IN_REQUIRED" });
      const allowed = await get(scopedKey, "&includeSensitive=true");
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get("cache-control"), "no-store");
      assert.deepEqual(await allowed.json(), { schemaVersion: 1, credentials: { wifiPass: credential } });
      const authorization = `Bearer ${fixture.signToken()}`;
      for (const path of [`/api/otas/profiles/${profile.id}`, `/api/otas/profiles/${profile.id}/revisions`, "/api/otas/profiles"]) {
        const response = await fetch(base + path, { headers: { Authorization: authorization } });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(!body.includes(credential) && !body.includes("wifiPass") && !body.includes("credentials"));
      }
      console.log("PASS real HTTP: scope, explicit opt-in, sensitive read, and default profile/revision exclusion");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await db.$disconnect();
      for (const [key, value] of [
        ["PROFILE_CREDENTIALS_ENCRYPTION_KEY", previousKey],
        ["PROFILE_CREDENTIALS_PREVIOUS_KEYS", previousKeys],
        ["CLERK_AUTH_ENABLED", previousClerk.CLERK_AUTH_ENABLED],
        ["CLERK_OPERATOR_USER_ID", previousClerk.CLERK_OPERATOR_USER_ID],
        ["CLERK_PUBLISHABLE_KEY", previousClerk.CLERK_PUBLISHABLE_KEY],
        ["CLERK_SECRET_KEY", previousClerk.CLERK_SECRET_KEY],
        ["CLERK_JWT_KEY", previousClerk.CLERK_JWT_KEY],
      ] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
