import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyIngestSummary } from "./contracts.js";
import { registerIngestRoutes } from "./routes.js";

const { processReservationSyncMock } = vi.hoisted(() => ({
  processReservationSyncMock: vi.fn(),
}));

vi.mock("./services/reservations.js", () => ({
  processReservationSync: processReservationSyncMock,
}));

const app = express();
app.use(express.json());
registerIngestRoutes(app);

let server: ReturnType<typeof app.listen>;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  processReservationSyncMock.mockReset();
});

function buildReservationsMultipartForm(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    formData.append(key, value);
  }
  const csv = "Confirmation code,Guest name,Start date,End date,Listing\nHMX123,Alice,2026-12-01,2026-12-03,Studio\n";
  formData.append("file", new Blob([csv], { type: "text/csv" }), "reservations.csv");
  return formData;
}

describe("POST /api/ingest/reservations multipart replaceMode", () => {
  it("defaults replaceMode to false when omitted", async () => {
    processReservationSyncMock.mockResolvedValue({
      ...createEmptyIngestSummary("reservations", false),
      processed: 1,
      created: 1,
    });

    const response = await fetch(`${baseUrl}/api/ingest/reservations`, {
      method: "POST",
      body: buildReservationsMultipartForm({
        sourceAccount: "airbnb-main",
        dryRun: "false",
      }),
    });

    expect(response.status).toBe(200);
    expect(processReservationSyncMock).toHaveBeenCalledTimes(1);
    expect(processReservationSyncMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      "text/csv",
      "airbnb-main",
      false,
      "reservations.csv",
      { replaceMode: false },
    );
  });

  it("blocks replaceMode=true when combined with dryRun=true with HTTP 400", async () => {
    const response = await fetch(`${baseUrl}/api/ingest/reservations`, {
      method: "POST",
      body: buildReservationsMultipartForm({
        sourceAccount: "airbnb-main",
        dryRun: "true",
        replaceMode: "true",
      }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ field?: string; code: string }> };
    expect(body.errors[0]?.field).toBe("replaceMode");
    expect(processReservationSyncMock).not.toHaveBeenCalled();
  });

  it("returns HTTP 409 when replaceMode=true is blocked by REPLACE_BLOCKED_BY_TAX_EXPORT", async () => {
    processReservationSyncMock.mockResolvedValue(
      createEmptyIngestSummary("reservations", false, [
        {
          code: "REPLACE_BLOCKED_BY_TAX_EXPORT",
          field: "replaceMode",
          message: "Replace blocked by existing tax export items.",
        },
      ]),
    );

    const response = await fetch(`${baseUrl}/api/ingest/reservations`, {
      method: "POST",
      body: buildReservationsMultipartForm({
        sourceAccount: "airbnb-main",
        dryRun: "false",
        replaceMode: "true",
      }),
    });

    expect(response.status).toBe(409);
    expect(processReservationSyncMock).toHaveBeenCalledWith(
      expect.any(Buffer),
      "text/csv",
      "airbnb-main",
      false,
      "reservations.csv",
      { replaceMode: true },
    );
  });
});
