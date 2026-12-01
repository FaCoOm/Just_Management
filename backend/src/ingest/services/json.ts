import { createHash, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { IngestSummaryResponse } from "../contracts";
import { prisma } from "../../lib/prisma";
import { processListingSync } from "./listings";
import { processReservationSync } from "./reservations";

export interface JsonIngestInput {
  schemaVersion: 1;
  channel: "airbnb";
  sourceType: "json";
  sourceAccount: string;
  replaceMode: false;
  dryRun: boolean;
  records: Record<string, unknown>[];
}

export class IdempotencyConflict extends Error {}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export async function processJsonIngest(
  kind: "listings" | "reservations", input: JsonIngestInput, idempotencyKey?: string, db: PrismaClient = prisma,
): Promise<IngestSummaryResponse> {
  const run = kind === "listings" ? processListingSync : processReservationSync;
  const buffer = Buffer.from(JSON.stringify(input.records));
  if (input.dryRun) return run(buffer, "application/json", input.sourceAccount, true, "extension-json", { client: db, sourceType: "extension-json" });
  const endpoint = `/api/sync/v1/ingest/${kind}`;
  const hash = createHash("sha256").update(stableJson(input)).digest("hex");
  return db.$transaction(async tx => {
    // The lock covers replay lookup and all writes. A crash rolls back the ledger and bookings together.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`airbnb:${input.sourceAccount}`}, 0))`;
    const previous = await tx.sync_runs.findUnique({ where: { source_account_endpoint_idempotency_key: {
      source_account: input.sourceAccount, endpoint, idempotency_key: idempotencyKey!,
    } } });
    if (previous) {
      if (previous.request_hash !== hash) throw new IdempotencyConflict("Idempotency key already belongs to another payload.");
      return previous.response_summary as unknown as IngestSummaryResponse;
    }
    const syncRunId = randomUUID();
    await tx.sync_runs.create({ data: { id: syncRunId, source_type: "extension-json", source_account: input.sourceAccount,
      endpoint, is_dry_run: false, idempotency_key: idempotencyKey!, request_hash: hash } });
    const summary = await run(buffer, "application/json", input.sourceAccount, false, "extension-json", { client: tx, syncRunId, sourceType: "extension-json" });
    await tx.sync_runs.update({ where: { id: syncRunId }, data: { response_summary: summary as unknown as Prisma.InputJsonValue } });
    return summary;
  }, { maxWait: 30_000, timeout: 60_000 });
}
