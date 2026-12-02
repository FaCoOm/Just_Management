import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

function run(script: string, args: string[], databaseUrl: string, optIn?: string) {
  return spawnSync(process.execPath, ["--import", "tsx", path.resolve("scripts", script), ...args], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl, JM_LISTINGS_SOT_AZURE_OK: optIn },
    encoding: "utf8", timeout: 15000,
  });
}

const local = "postgresql://invalid:invalid@127.0.0.1:1/invalid?connect_timeout=1";
const azure = "postgresql://invalid:invalid@invalid.postgres.database.azure.com:1/invalid?connect_timeout=1";

describe("maintenance apply guards", () => {
  for (const script of ["seed-listings-sot.ts", "seed-rooms-sot.ts", "merge-surplus-rooms.ts"]) {
    it(`${script} rejects conflicting mode flags before connecting`, () => {
      const result = run(script, ["--check", "--apply"], local, "1");
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Choose either --check or --apply");
    });
  }

  it.each(["merge-surplus-rooms.ts", "seed-rooms-sot.ts"])("%s refuses room apply without accessing a database", script => {
    const result = run(script, ["--apply", "--strict"], local, "1");
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Room mutations refused");
  });

  it.each([undefined, "0"])("refuses Azure apply without explicit opt-in (%s)", optIn => {
    const result = run("seed-listings-sot.ts", ["--apply"], azure, optIn);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("JM_LISTINGS_SOT_AZURE_OK=1");
  });
});
