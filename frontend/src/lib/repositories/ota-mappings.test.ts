import { afterEach, describe, expect, it, vi } from "vitest";
import { otaMappingsRepository, OtaMappingConflict } from "./rest-repositories";

afterEach(() => vi.unstubAllGlobals());
describe("OTA mapping transport", () => {
  it("sends a credentialed versioned replacement", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ mappings: [], mappingVersion: "next" }) });
    vi.stubGlobal("fetch", fetchMock);
    await otaMappingsRepository.replace("a/b", "old", [{ roomId: "r1", role: "full_occupancy" }]);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/channel-listings/a%2Fb/mappings"), expect.objectContaining({ method: "PUT", credentials: "include", body: JSON.stringify({ mappingVersion: "old", mappings: [{ roomId: "r1", role: "full_occupancy" }] }) }));
  });
  it("reports a stale mapping conflict", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409 }));
    await expect(otaMappingsRepository.replace("a", "old", [])).rejects.toBeInstanceOf(OtaMappingConflict);
  });
});
