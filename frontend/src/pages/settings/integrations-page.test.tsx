import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { IngestSummaryResponse } from "@/hooks/use-pipeline-status";
import { setAccessTokenGetter } from "@/lib/repositories/rest-repositories";
import {
  SummaryPanel,
  parseIngestSummaryResponse,
  runPipeline,
  submitForm,
} from "./integrations-page";

afterEach(() => {
  setAccessTokenGetter(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("integrations-page ingest response normalization", () => {
  it("normalizes 401 { error } responses with zeroed counters and HTTP_401 code", async () => {
    const response = new Response(JSON.stringify({ error: "operator session required" }), {
      status: 401,
      statusText: "Unauthorized",
      headers: { "Content-Type": "application/json" },
    });

    await expect(parseIngestSummaryResponse(response, true)).resolves.toEqual({
      syncRunId: "",
      dryRun: true,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "HTTP_401", message: "operator session required" }],
    });
  });

  it("normalizes 403 { error } responses", async () => {
    const response = new Response(JSON.stringify({ error: "origin not allowed" }), {
      status: 403,
      statusText: "Forbidden",
      headers: { "Content-Type": "application/json" },
    });

    await expect(parseIngestSummaryResponse(response, false)).resolves.toEqual({
      syncRunId: "",
      dryRun: false,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "HTTP_403", message: "origin not allowed" }],
    });
  });

  it("normalizes non-JSON 500 responses without throwing", async () => {
    const response = new Response("<html><body>Internal Error</body></html>", {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "Content-Type": "text/html" },
    });

    await expect(parseIngestSummaryResponse(response, false)).resolves.toEqual({
      syncRunId: "",
      dryRun: false,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "HTTP_500", message: "Internal Server Error" }],
    });
  });

  it("preserves valid 200 and structured 409 IngestSummaryResponse payloads", async () => {
    const okPayload: IngestSummaryResponse = {
      syncRunId: "run-1",
      dryRun: true,
      processed: 3,
      created: 1,
      updated: 2,
      skipped: 0,
      deadLetters: 0,
      errors: [],
    };
    const conflictPayload: IngestSummaryResponse = {
      syncRunId: "run-2",
      dryRun: false,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [
        {
          code: "REPLACE_BLOCKED_BY_TAX_EXPORT",
          field: "replaceMode",
          message: "Replace blocked by existing tax export items.",
        },
      ],
    };

    await expect(
      parseIngestSummaryResponse(
        new Response(JSON.stringify(okPayload), { status: 200 }),
        false,
      ),
    ).resolves.toEqual(okPayload);

    await expect(
      parseIngestSummaryResponse(
        new Response(JSON.stringify(conflictPayload), { status: 409 }),
        true,
      ),
    ).resolves.toEqual(conflictPayload);
  });

  it("sends credentials in submitForm and runPipeline and normalizes 401 errors", async () => {
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "operator session required" }), {
          status: 401,
          statusText: "Unauthorized",
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const formData = new FormData();
    formData.set("dryRun", "true");
    formData.set("sourceAccount", "airbnb-main");

    const uploadResult = await submitForm("/api/ingest/listings", formData);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/ingest/listings", {
      method: "POST",
      body: formData,
      credentials: "include",
    });
    expect(uploadResult.errors).toEqual([{ code: "HTTP_401", message: "operator session required" }]);
    expect(uploadResult.dryRun).toBe(true);

    const pipelineResult = await runPipeline({ mode: "built-in", targetKind: "listings", dryRun: false });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/ingest/pipeline/run", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "built-in", targetKind: "listings", dryRun: false }),
    });
    expect(pipelineResult.errors).toEqual([{ code: "HTTP_401", message: "operator session required" }]);
    expect(pipelineResult.dryRun).toBe(false);
  });

  it("sends both ingestion requests to the configured API origin with the session token", async () => {
    vi.stubEnv("VITE_TRACK_B_API_URL", "https://api.example.test");
    setAccessTokenGetter(async () => "session-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "denied" }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await submitForm("/api/ingest/listings", new FormData());
    await runPipeline({ dryRun: true });
    for (const [index, path] of ["/api/ingest/listings", "/api/ingest/pipeline/run"].entries()) {
      const [url, options] = fetchMock.mock.calls[index] as [string, RequestInit];
      expect(url).toBe(`https://api.example.test${path}`);
      expect(new Headers(options.headers).get("Authorization")).toBe("Bearer session-token");
      expect(options.credentials).toBe("include");
    }
  });

  it("renders normalized error rows and guards against missing errors arrays in SummaryPanel", () => {
    const { rerender } = render(
      <SummaryPanel
        summary={{
          syncRunId: "",
          dryRun: true,
          processed: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          deadLetters: 0,
          errors: [{ code: "HTTP_401", message: "operator session required" }],
        }}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("HTTP_401: operator session required");

    const malformedSummary = {
      syncRunId: "",
      dryRun: false,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
    } as unknown as IngestSummaryResponse;

    expect(() => rerender(<SummaryPanel summary={malformedSummary} />)).not.toThrow();
  });

  it("normalizes fetch network rejections and malformed summary payloads without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Connection refused")));

    const formData = new FormData();
    formData.set("dryRun", "true");
    await expect(submitForm("/api/ingest/listings", formData)).resolves.toEqual({
      syncRunId: "",
      dryRun: true,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "NETWORK_ERROR", message: "Connection refused" }],
    });

    await expect(runPipeline({ mode: "built-in", targetKind: "listings", dryRun: false })).resolves.toEqual({
      syncRunId: "",
      dryRun: false,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "NETWORK_ERROR", message: "Connection refused" }],
    });

    const malformedErrorsResponse = new Response(
      JSON.stringify({
        syncRunId: "run-1",
        dryRun: true,
        processed: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        deadLetters: 0,
        errors: [null],
      }),
      { status: 500, statusText: "Internal Server Error" },
    );
    await expect(parseIngestSummaryResponse(malformedErrorsResponse, true)).resolves.toEqual({
      syncRunId: "",
      dryRun: true,
      processed: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      deadLetters: 0,
      errors: [{ code: "HTTP_500", message: "Internal Server Error" }],
    });
  });
});
