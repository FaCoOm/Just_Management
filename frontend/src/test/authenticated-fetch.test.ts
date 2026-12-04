import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, setAccessTokenGetter } from "@/lib/repositories/rest-repositories";

afterEach(() => {
  setAccessTokenGetter(undefined);
  vi.unstubAllGlobals();
});

describe("authenticated API requests", () => {
  it("attaches a fresh bearer token while preserving request headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    setAccessTokenGetter(async () => "session-token");
    await apiFetch("/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" } });
    const options = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer session-token");
    expect(new Headers(options.headers).get("Content-Type")).toBe("application/json");
    expect(options.credentials).toBe("include");
  });

  it("does not send a session token to an unrelated origin", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    setAccessTokenGetter(async () => "session-token");
    await expect(apiFetch("https://unrelated.example/api/rooms")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
