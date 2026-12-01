import type { Request, Response, Router } from "express";
import { createEmptyIngestSummary, type IngestValidationError } from "./contracts";
import { IdempotencyConflict, processJsonIngest, type JsonIngestInput } from "./services/json";

export function validateExtensionIngest(body: unknown, key?: string): IngestValidationError[] {
  const errors: IngestValidationError[] = [];
  const data = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const invalid = (field: string, message: string) => errors.push({ code: "MALFORMED_FILE", field, message });
  if (typeof data.dryRun !== "boolean") errors.push({ code: "MISSING_DRY_RUN", field: "dryRun", message: "dryRun must be a boolean." });
  if (data.schemaVersion !== 1) invalid("schemaVersion", "schemaVersion must be 1.");
  if (data.channel !== "airbnb" || data.sourceType !== "json") invalid("sourceType", "Only airbnb JSON ingestion is supported.");
  if (typeof data.sourceAccount !== "string" || !data.sourceAccount.trim()) invalid("sourceAccount", "sourceAccount must be a non-empty string.");
  if (data.replaceMode !== false) invalid("replaceMode", "JSON captures must use replaceMode:false.");
  if (!Array.isArray(data.records) || data.records.some(row => !row || typeof row !== "object" || Array.isArray(row))) invalid("records", "records must be an array of objects.");
  else if (data.records.some(row => Object.entries(row).some(([field, value]) => /^(id|listingid|providerlistingid|providerreservationid|reservationid)$/i.test(field.replace(/[_\s]/g, "")) && typeof value === "number" && !Number.isSafeInteger(value)))) invalid("records", "Provider identifiers beyond safe integer precision must be strings.");
  if ((!data.dryRun || key !== undefined) && (!key || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))) invalid("Idempotency-Key", "A UUID Idempotency-Key header is required for real runs.");
  return errors;
}

export function jsonIngestHandler(kind: "listings" | "reservations", extension = true) {
  return async (req: Request, res: Response, next: (error?: unknown) => void) => {
    const key = req.get("Idempotency-Key");
    const body = extension ? req.body : { schemaVersion: 1, channel: "airbnb", sourceType: "json", replaceMode: false, ...req.body };
    const errors = validateExtensionIngest(body, key);
    if (errors.length) { res.status(400).json(createEmptyIngestSummary(kind, req.body?.dryRun === true, errors)); return; }
    try { res.json(await processJsonIngest(kind, body as JsonIngestInput, key)); }
    catch (error) {
      if (error instanceof IdempotencyConflict) { res.status(409).json(createEmptyIngestSummary(kind, false, [{ code: "IDEMPOTENCY_CONFLICT", message: error.message }])); return; }
      next(error);
    }
  };
}

export function registerExtensionIngestRoutes(router: Router): void {
  for (const kind of ["listings", "reservations"] as const) router.post(`/ingest/${kind}`, jsonIngestHandler(kind));
}
