import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";

it.each([
  "postgresql://invalid:invalid@127.0.0.1:1/disposable?connect_timeout=1",
  "postgresql://invalid:invalid@invalid.postgres.database.azure.com:1/production?connect_timeout=1",
])("refuses write-enabled verification before connecting to %s", (databaseUrl) => {
  const result = spawnSync(process.execPath, ["--import", "tsx", path.resolve("scripts/verify-ingestion.ts")], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl, VERIFY_ALLOW_DB_WRITES: "true" },
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Direct write-enabled verification refused");
  expect(result.stdout).not.toContain("[SERVER]");
});

it("rejects a remote Docker override before creating resources", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", path.resolve("scripts/verify-ingestion.ts"), "--disposable"], {
    cwd: process.cwd(),
    env: { ...process.env, DOCKER_HOST: "tcp://127.0.0.1:1", VERIFY_ALLOW_DB_WRITES: "false" },
    encoding: "utf8", timeout: 15000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Docker endpoint overrides are not permitted");
  expect(result.stdout).not.toContain("Disposable database verified empty");
});

