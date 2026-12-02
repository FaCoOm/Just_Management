import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyIngestSummary } from "./contracts";

const mocks = vi.hoisted(() => ({
  reservation: vi.fn(), watchedFind: vi.fn(), watchedUpdate: vi.fn(), readFile: vi.fn(), mkdir: vi.fn(), rename: vi.fn(),
  emailFind: vi.fn(), emailUpsert: vi.fn(), emailUpdate: vi.fn(),
  listMessages: vi.fn(), getMessage: vi.fn(), getAttachment: vi.fn(), fetchValues: vi.fn(),
  sheetValues: vi.fn(),
}));
vi.mock("./services/reservations", () => ({ processReservationSync: mocks.reservation }));
vi.mock("../lib/prisma", () => ({ prisma: { watched_files: { findMany: mocks.watchedFind, update: mocks.watchedUpdate } } }));
vi.mock("node:fs/promises", () => ({ default: { readFile: mocks.readFile, mkdir: mocks.mkdir, rename: mocks.rename } }));
vi.mock("@prisma/client", () => ({ PrismaClient: class { email_import_messages = { findUnique: mocks.emailFind, upsert: mocks.emailUpsert, updateMany: mocks.emailUpdate }; } }));
vi.mock("../integrations/one/google/gmail.js", () => ({
  listMessages: mocks.listMessages, getMessage: mocks.getMessage, getAttachment: mocks.getAttachment,
  findAttachmentParts: () => [{ filename: "bookings.csv", body: { attachmentId: "attachment" } }], getHeader: () => "",
}));
vi.mock("../integrations/one/google/sheets.js", () => ({ fetchSheetValues: mocks.fetchValues }));
vi.mock("node:fs", () => ({ default: { existsSync: () => true } }));
vi.mock("googleapis", () => ({ google: { auth: { GoogleAuth: class {} }, sheets: () => ({ spreadsheets: { values: { get: mocks.sheetValues } } }) } }));

import { handlePipelineRun } from "./pipeline-run-route";
import { processEmailSync } from "./services/email";
import { processGoogleSheetsSync as oneSheets } from "./services/sheets-one";
import { processGoogleSheetsSync as googleSheets } from "./services/sheets";

afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

describe("automatic reservation imports", () => {
  it.each([false, true])("dispatches every importer incrementally (dryRun=%s)", async (dryRun) => {
    vi.stubEnv("M_MANAGEMENT_IMPORT_ROOT", "C:/imports");
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_FILE", "credentials.json");
    mocks.reservation.mockResolvedValue({ ...createEmptyIngestSummary("reservations", dryRun), processed: 1, updated: 1 });
    mocks.watchedFind.mockResolvedValue([{ id: "file", relative_path: "reservations/seen/bookings.csv" }]);
    mocks.readFile.mockResolvedValue(Buffer.from("csv"));
    mocks.mkdir.mockResolvedValue(undefined); mocks.rename.mockResolvedValue(undefined);
    mocks.listMessages.mockResolvedValue({ messages: [{ id: "message" }] });
    mocks.getMessage.mockResolvedValue({ payload: {}, threadId: "thread" });
    mocks.getAttachment.mockResolvedValue({ data: Buffer.from("csv").toString("base64url") });
    mocks.emailFind.mockResolvedValue(null);
    mocks.fetchValues.mockResolvedValue([["name"], ["value"]]);
    mocks.sheetValues.mockResolvedValue({ data: { values: [["name"], ["value"]] } });
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await handlePipelineRun({ body: { mode: "folder-watch", targetKind: "reservations", sourceAccount: "account", dryRun } } as never, res as never);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ updated: 1, errors: [] }));
    const email = await processEmailSync("connection", "reservations", "account", dryRun);
    const one = await oneSheets("sheet", "Tab", "reservations", "account", dryRun, "connection");
    const google = await googleSheets("sheet", "Tab", "reservations", "account", dryRun);
    expect([email.updated, one.updated, google.updated]).toEqual([1, 1, 1]);
    expect(mocks.reservation).toHaveBeenCalledTimes(4);
    for (const args of mocks.reservation.mock.calls) {
      expect(args[3]).toBe(dryRun);
      expect(args[5]?.replaceMode).not.toBe(true);
    }
    if (!dryRun) {
      expect(mocks.watchedUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "processed" }) }));
      expect(mocks.emailUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "processed" }) }));
    }
  });
});
