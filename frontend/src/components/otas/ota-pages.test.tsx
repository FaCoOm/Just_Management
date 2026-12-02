// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const save = vi.fn();
const propose = vi.fn();
const proposeContent = vi.fn();
const getProfiles = vi.fn(async (offset: number) => offset === 0 ? { profiles: [profile], nextOffset: 1 } : { profiles: [{ ...profile, id: "p2", mainTitle: "Second" }], nextOffset: null });
const getRevisions = vi.fn(async (_id: string, offset: number) => offset === 0 ? { revisions: [{ id: "r1", source: "extension_sync", createdAt: "2026-01-01T00:00:00Z", snapshot: { mainTitle: "Previous" } }], nextOffset: 1 } : { revisions: [{ id: "r2", source: "operator_edit", createdAt: "2025-01-01T00:00:00Z", snapshot: { mainTitle: "Older" } }], nextOffset: null });
const profile = { id: "p1", profileKey: "Suite", sourceAccount: "main", providerListingId: "123", channelListingId: "l1", scope: "full", mainTitle: "Old", internalName: null, maxGuests: 2, descriptions: {}, amenities: [], arrivalGuide: {}, contentHash: "hash", sourceUpdatedAt: null, lastSyncedAt: "2026-01-01T00:00:00Z" };
vi.mock("@/components/ui/sidebar", () => ({ SidebarTrigger: () => null }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a href="/otas/mapping">{children}</a> }));
vi.mock("@/lib/repositories", () => ({
  otaProfilesRepository: { getAll: (offset: number) => getProfiles(offset), get: async () => ({ profile }), revisions: (id: string, offset: number) => getRevisions(id, offset), save: (...args: unknown[]) => save(...args) },
  proposeBrowserTitle: (...args: unknown[]) => propose(...args),
  proposeBrowserContent: (...args: unknown[]) => proposeContent(...args),
  otaSyncRepository: { approvals: async () => ({ approvals: [{ id: "a1", source_account: "main", listing_id: "123", status: "pending", created_at: "2026-01-01T00:00:00Z", proposal: { section: "guests" } }] }), runs: async () => ({ runs: [{ id: "run1", started_at: "2026-01-01T00:00:00Z", source_account: "main", source_type: "airbnb", endpoint: "listings", status: "partial", is_dry_run: false, processed_count: 1, created_count: 0, updated_count: 0, skipped_count: 0, dead_letter_count: 1 }] }), deadLetters: async () => ({ deadLetters: [{ id: "d1", failure_code: "UNRESOLVED_LISTING", source_row_number: 5, created_at: "2026-01-01T00:00:00Z", resolvable: true }, { id: "d2", failure_code: "OTHER", source_row_number: 6, created_at: "2026-01-01T00:00:00Z", resolvable: false }] }) },
}));
import { OtaProfilesPage } from "./ota-profiles-page";
import { OtaSyncLogsPage } from "./ota-sync-logs-page";

const mount = (child: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{child}</QueryClientProvider>);
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("saves a versioned edit and queues a separate title proposal", async () => {
  save.mockResolvedValue({ profile }); propose.mockResolvedValue({ request: { id: "approval" } });
  mount(<OtaProfilesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /Old/ }));
  fireEvent.change(await screen.findByLabelText("Main title"), { target: { value: "New" } });
  fireEvent.change(screen.getByLabelText("Compare current draft with"), { target: { value: "r1" } });
  expect(screen.getByText(/Previous/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Propose title for approval" }));
  await waitFor(() => expect(propose).toHaveBeenCalledWith({ sourceAccount: "main", listingId: "123", title: "New" }));
  expect(await screen.findByText(/has not been applied live/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith("p1", "hash", expect.objectContaining({ mainTitle: "New" })));
});

it("shows approval status and permits triage only for resolvable letters", async () => {
  mount(<OtaSyncLogsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  expect(await screen.findByText("UNRESOLVED_LISTING")).toBeTruthy();
  expect(screen.getByText("Source row 5")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Resolve in mapping" })).toHaveLength(1);
  expect(await screen.findByText("pending")).toBeTruthy();
});

it("queues supported content separately from profile saving", async () => {
  proposeContent.mockResolvedValue({ request: { id: "approval" } });
  mount(<OtaProfilesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /Old/ }));
  fireEvent.change(await screen.findByLabelText("Listing Description"), { target: { value: "New copy" } });
  fireEvent.click(screen.getByRole("button", { name: "Propose descriptions" }));
  await waitFor(() => expect(proposeContent).toHaveBeenCalledWith({ sourceAccount: "main", listingId: "123", section: "description", profile: { descriptions: { listingDescription: "New copy" } } }));
  expect(save).not.toHaveBeenCalled();
});

it("loads additional profile and revision pages", async () => {
  mount(<OtaProfilesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Load more profiles" }));
  expect(await screen.findByRole("button", { name: /Second/ })).toBeTruthy();
  expect(getProfiles).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByRole("button", { name: /Old/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Load more revisions" }));
  await waitFor(() => expect(getRevisions).toHaveBeenCalledWith("p1", 1));
  fireEvent.change(screen.getByLabelText("Compare current draft with"), { target: { value: "r2" } });
  expect(await screen.findByText(/Older/)).toBeTruthy();
});

it("queues single-field arrival-guide proposals without saving the profile", async () => {
  proposeContent.mockResolvedValue({ request: { id: "approval" } });
  mount(<OtaProfilesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /Old/ }));
  fireEvent.change(await screen.findByLabelText("Directions"), { target: { value: "Turn left at the cafe" } });
  fireEvent.change(screen.getByLabelText("House Manual"), { target: { value: "No shoes inside" } });
  fireEvent.change(screen.getByLabelText("Checkout Time"), { target: { value: "11:00" } });

  fireEvent.click(screen.getByRole("button", { name: "Propose directions" }));
  await waitFor(() => expect(proposeContent).toHaveBeenCalledWith({
    sourceAccount: "main",
    listingId: "123",
    section: "arrival-directions",
    profile: { arrivalGuide: { directions: "Turn left at the cafe" } },
  }));

  fireEvent.click(screen.getByRole("button", { name: "Propose house manual" }));
  await waitFor(() => expect(proposeContent).toHaveBeenCalledWith({
    sourceAccount: "main",
    listingId: "123",
    section: "arrival-house-manual",
    profile: { arrivalGuide: { houseManual: "No shoes inside" } },
  }));

  fireEvent.click(screen.getByRole("button", { name: "Propose checkout time" }));
  await waitFor(() => expect(proposeContent).toHaveBeenCalledWith({
    sourceAccount: "main",
    listingId: "123",
    section: "arrival-checkin-out",
    profile: { arrivalGuide: { checkoutTime: "11:00" } },
  }));

  expect(save).not.toHaveBeenCalled();
});
