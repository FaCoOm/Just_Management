// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const replace = vi.fn();
const retry = vi.fn();
const setPrimaryTitleListing = vi.fn();
let listings: unknown[] = [];
vi.mock("@/lib/repositories", () => ({
  createRestRepositories: () => ({ rooms: { getAll: async () => [{ id: "r1", property_id: "p1", room_name: "Mocha", room_number: "9" }, { id: "r2", property_id: "p1", room_name: "Milk", room_number: "10" }] }, properties: { getAll: async () => [{ id: "p1", name: "Lounge", slug: "ll" }] } }),
  inventoryRepository: { setPrimaryTitleListing: (...args: unknown[]) => setPrimaryTitleListing(...args) },
  otaMappingsRepository: { getAll: async () => ({ listings }), replace: (...args: unknown[]) => replace(...args) },
  otaSyncRepository: { retry: (...args: unknown[]) => retry(...args) },
  OtaMappingConflict: class extends Error {},
}));
vi.mock("@/components/ui/sidebar", () => ({ SidebarTrigger: () => null }));
import { OtaMappingPage } from "./ota-mapping-page";

afterEach(() => { cleanup(); vi.clearAllMocks(); listings = []; window.history.replaceState(null, "", "/"); });
describe("OTA mapping", () => {
  it("opens a recovery listing, requires a saved mapping, and retries the original record", async () => {
    const listingId = "11111111-1111-4111-8111-111111111111";
    const deadLetterId = "22222222-2222-4222-8222-222222222222";
    window.history.replaceState(null, "", `/?listingId=${listingId}&deadLetterId=${deadLetterId}`);
    listings = [{ id: listingId, providerListingId: "123", title: "Suite", internalName: "LL - Mocha", status: "active", account: { key: "main", name: "Main" }, mappings: [], aliases: [], mappingVersion: "v1", suggestion: { propertySlug: "ll", roomNumbers: ["9"] } }];
    replace.mockResolvedValue({ mappings: [], mappingVersion: "v2" }); retry.mockResolvedValue({ syncRunId: "run", updated: 1 });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><OtaMappingPage /></QueryClientProvider>);
    const retryButton = await screen.findByRole("button", { name: "Retry listing sync" });
    expect((retryButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Apply suggestion" }));
    expect((retryButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect((retryButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retryButton);
    await waitFor(() => expect(retry).toHaveBeenCalledWith(deadLetterId, listingId));
  });
  it("applies a resolved composite suggestion and submits the versioned replacement", async () => {
    listings = [{ id: "l1", providerListingId: "123", title: "Suite", internalName: "LL - Mocha", status: "active", listingType: "entire", account: { key: "main", name: "Main" }, mappings: [], aliases: [], mappingVersion: "v1", suggestion: { propertySlug: "ll", roomNumbers: ["9", "10"] } }];
    replace.mockResolvedValue({ mappings: [], mappingVersion: "v2" });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><OtaMappingPage /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Map" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply suggestion" }));
    expect(screen.getByText(/AMBIGUOUS_LISTING_MATCH/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("l1", "v1", [{ roomId: "r1", role: "composite" }, { roomId: "r2", role: "composite" }]));
  });
  it("saves the selected eligible title source without updating other room fields", async () => {
    const room = { id: "r1", propertyId: "p1", name: "Mocha", number: "9", roomTypeId: "t1", floor: 1, status: "Vacant", displayTitleOverride: null, primaryTitleListingId: null };
    listings = [{ id: "l1", providerListingId: "123", title: "Suite", internalName: "Mocha", status: "active", account: { key: "main", name: "Main" }, mappings: [{ id: "m1", roomId: "r1", role: "full_occupancy", room: { ...room, type: "Mocha", dynamicTitleFromOta: true, property: { id: "p1", name: "Lounge" } } }], aliases: [], mappingVersion: "v1", suggestion: null }];
    setPrimaryTitleListing.mockResolvedValue({ ...room, primaryTitleListingId: "l1" });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><OtaMappingPage /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getAllByText("OTA dynamic title enabled")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Primary title listing"), { target: { value: "l1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title source" }));
    await waitFor(() => expect(setPrimaryTitleListing).toHaveBeenCalledWith("r1", "l1"));
  });
  it("reports a rejected title update without claiming it was saved", async () => {
    const room = { id: "r1", propertyId: "p1", name: "Mocha", number: "9", primaryTitleListingId: null, dynamicTitleFromOta: true, displayTitleOverride: null, property: { id: "p1", name: "Lounge" } };
    listings = [{ id: "l1", providerListingId: "123", title: "Suite", status: "active", account: { key: "main", name: "Main" }, mappings: [{ id: "m1", roomId: "r1", role: "full_occupancy", room }], aliases: [], mappingVersion: "v1", suggestion: null }];
    setPrimaryTitleListing.mockRejectedValue(new Error("PRIMARY_TITLE_LISTING_INELIGIBLE"));
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><OtaMappingPage /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Primary title listing"), { target: { value: "l1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title source" }));
    expect(await screen.findByText("PRIMARY_TITLE_LISTING_INELIGIBLE")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save title source" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
