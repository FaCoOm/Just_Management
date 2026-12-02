import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createRestRepositories, inventoryRepository, otaMappingsRepository, otaSyncRepository, OtaMappingConflict, type OtaListing } from "@/lib/repositories";

const repos = createRestRepositories();
const key = ["ota-mappings"];
type Filter = "All" | "Unmapped" | "Mapped (1:1)" | "Multi-Room / Composite" | "Needs Attention";
const filters: Filter[] = ["All", "Unmapped", "Mapped (1:1)", "Multi-Room / Composite", "Needs Attention"];

export function OtaMappingPage() {
  const query = useQuery({ queryKey: key, queryFn: async () => {
    const [result, rooms, properties] = await Promise.all([otaMappingsRepository.getAll(), repos.rooms.getAll(), repos.properties.getAll()]);
    return { listings: result.listings, rooms, properties };
  } });
  const [filter, setFilter] = useState<Filter>("All");
  const [search, setSearch] = useState("");
  const [account, setAccount] = useState("");
  const [property, setProperty] = useState("");
  const [status, setStatus] = useState("");
  const [recovery] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const listingId = params.get("listingId"); const deadLetterId = params.get("deadLetterId");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return listingId && deadLetterId && uuid.test(listingId) && uuid.test(deadLetterId) ? { listingId, deadLetterId } : null;
  });
  const [selected, setSelected] = useState<string | null>(recovery?.listingId ?? null);
  const [recoveryDone, setRecoveryDone] = useState(false);
  const listings = query.data?.listings ?? [];
  const mapped = listings.filter((l) => l.mappings.length > 0).length;
  const visible = listings.filter((l) => {
    const count = l.mappings.length;
    const attention = count > 1 || count === 0;
    return (filter === "All" || (filter === "Unmapped" && count === 0) || (filter === "Mapped (1:1)" && count === 1) || (filter === "Multi-Room / Composite" && count > 1) || (filter === "Needs Attention" && attention))
      && (!account || l.account.key === account) && (!status || l.status === status)
      && (!property || l.mappings.some((m) => m.room.propertyId === property))
      && [l.title, l.internalName, l.providerListingId].some((v) => v?.toLowerCase().includes(search.toLowerCase()));
  });
  const listing = listings.find((l) => l.id === selected);
  return <div className="flex h-full max-h-svh flex-col">
    <header className="flex h-14 items-center gap-3 border-b bg-card px-4"><SidebarTrigger /><div><h1 className="text-sm font-semibold">OTA Mapping</h1><p className="text-xs text-muted-foreground">Connect channel listings to physical rooms</p></div></header>
    <main className="flex-1 space-y-4 overflow-y-auto p-4">
      {query.isPending ? <p>Loading mappings...</p> : query.isError ? <Alert variant="destructive"><AlertTitle>Unable to load mappings</AlertTitle><AlertDescription>{query.error.message} Check your operator session and try again.</AlertDescription><Button variant="outline" onClick={() => void query.refetch()}>Retry</Button></Alert> : <>
        <Card><CardContent className="space-y-4"><div className="flex flex-wrap items-end justify-between gap-4"><div><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Mapping coverage</p><h2 className="font-serif text-3xl">{mapped} / {listings.length}</h2><p className="text-sm text-muted-foreground">synced listings mapped</p></div><div className="w-full max-w-sm"><Progress value={listings.length ? mapped / listings.length * 100 : 0} aria-label="Mapping coverage" /></div></div>
          <div className="flex flex-wrap gap-2">{filters.map((f) => <Button key={f} size="sm" variant={filter === f ? "default" : "outline"} onClick={() => setFilter(f)} aria-pressed={filter === f}>{f}</Button>)}</div></CardContent></Card>
        <div className="grid gap-2 md:grid-cols-4"><Input aria-label="Search listings" placeholder="Search title, name or listing ID" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select aria-label="Source account" className="h-9 rounded-md border bg-background px-3 text-sm" value={account} onChange={(e) => setAccount(e.target.value)}><option value="">All accounts</option>{Array.from(new Set(listings.map((l) => l.account.key))).map((v) => <option key={v}>{v}</option>)}</select>
          <select aria-label="Property" className="h-9 rounded-md border bg-background px-3 text-sm" value={property} onChange={(e) => setProperty(e.target.value)}><option value="">All properties</option>{query.data?.properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
          <select aria-label="Listing status" className="h-9 rounded-md border bg-background px-3 text-sm" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All statuses</option>{Array.from(new Set(listings.map((l) => l.status))).map((v) => <option key={v}>{v}</option>)}</select></div>
        <Card><CardContent><Table><TableHeader><TableRow><TableHead>Synced listing</TableHead><TableHead>Account & type</TableHead><TableHead>Mapped rooms / relationship</TableHead><TableHead>Last synced</TableHead><TableHead>Action</TableHead></TableRow></TableHeader><TableBody>{visible.map((l) => <TableRow key={l.id}><TableCell><div className="font-medium">{l.title || l.internalName || l.providerListingId}</div><div className="text-xs text-muted-foreground">{l.internalName} · {l.providerListingId}</div><div className="flex gap-2">{l.publicUrl && <a className="text-xs text-harbor underline" href={l.publicUrl} target="_blank" rel="noreferrer">Listing</a>}{l.hostEditorUrl && <a className="text-xs text-harbor underline" href={l.hostEditorUrl} target="_blank" rel="noreferrer">Editor</a>}</div></TableCell><TableCell>{l.account.name}<div className="text-xs text-muted-foreground">{l.listingType} · {l.status}</div></TableCell><TableCell>{l.mappings.length ? l.mappings.map((m) => <div key={m.id}>{m.room.property.name} · {m.room.name} <Badge variant="outline">{m.role}</Badge> {m.room.dynamicTitleFromOta && <Badge variant="secondary">OTA dynamic title enabled</Badge>}</div>) : <span className="text-muted-foreground">Unmapped</span>}</TableCell><TableCell>{l.lastSyncedAt ? new Date(l.lastSyncedAt).toLocaleDateString() : "Never"}</TableCell><TableCell><Button size="sm" variant="outline" onClick={() => setSelected(l.id)}>{l.mappings.length ? "Edit" : "Map"}</Button></TableCell></TableRow>)}</TableBody></Table>{visible.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">No listings match these filters.</p>}</CardContent></Card>
      </>}
    </main>
    {recovery && !recoveryDone && !query.isPending && !query.isError && !listing && <Alert variant="destructive"><AlertTitle>Listing unavailable</AlertTitle><AlertDescription>The recovery listing was not found. Return to the sync log and prepare it again.</AlertDescription></Alert>}
    {listing && query.data && <MappingDrawer key={listing.id} listing={listing} listings={listings} rooms={query.data.rooms} properties={query.data.properties} deadLetterId={!recoveryDone && recovery?.listingId === listing.id ? recovery.deadLetterId : undefined} onClose={() => { setSelected(null); setRecoveryDone(true); if (recovery) window.history.replaceState(window.history.state, "", window.location.pathname); }} />}
  </div>;
}

function MappingDrawer({ listing, listings, rooms, properties, deadLetterId, onClose }: { listing: OtaListing; listings: OtaListing[]; rooms: Awaited<ReturnType<typeof repos.rooms.getAll>>; properties: Awaited<ReturnType<typeof repos.properties.getAll>>; deadLetterId?: string; onClose: () => void }) {
  const client = useQueryClient();
  const [roomIds, setRoomIds] = useState(listing.mappings.map((m) => m.roomId));
  const [alias, setAlias] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [mappingVersion, setMappingVersion] = useState(listing.mappingVersion);
  const [savedRoomIds, setSavedRoomIds] = useState(listing.mappings.map((m) => m.roomId));
  const [primaryChoices, setPrimaryChoices] = useState<Record<string, string>>({});
  const suggestion = listing.suggestion;
  const suggestedProperty = properties.filter((p) => p.slug === suggestion?.propertySlug);
  const suggestedRooms = suggestion?.roomNumbers.map((name) => rooms.filter((room) => suggestedProperty.length === 1 && room.property_id === suggestedProperty[0].id && room.room_number === name)) ?? [];
  const canApplySuggestion = !!suggestion && !suggestion.errorCode && suggestedRooms.length > 0 && suggestedRooms.every((matches) => matches.length === 1) && new Set(suggestedRooms.map((matches) => matches[0].id)).size === suggestedRooms.length;
  async function run(action: () => Promise<unknown>, close = false) {
    setBusy(true); setError("");
    try { await action(); await client.invalidateQueries({ queryKey: key }); if (close) onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : "Request failed"); if (e instanceof OtaMappingConflict) setConflict(true); }
    finally { setBusy(false); }
  }
  return <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}><SheetContent className="w-full overflow-y-auto sm:max-w-xl"><SheetHeader><SheetTitle>Map listing</SheetTitle><SheetDescription>{listing.title || listing.internalName} · {listing.providerListingId}</SheetDescription></SheetHeader>
    <div className="space-y-6 px-4 pb-6"><section className="space-y-2"><h3 className="font-semibold">Synced facts</h3><p className="text-sm text-muted-foreground">{listing.account.name} · {listing.internalName || "No internal name"} · {listing.status}</p>{suggestion && <div className="space-y-2"><p className="text-sm">Suggestion: {suggestion.propertySlug || "Unknown property"} · {suggestion.roomNumbers.join(", ") || "No matching room"}{suggestion.driftType && ` (${suggestion.driftType})`}</p>{!canApplySuggestion && <p className="text-sm text-muted-foreground">{suggestion.error || "The suggested rooms could not be uniquely matched to current inventory."}{suggestion.errorCode && ` (${suggestion.errorCode})`}</p>}<Button size="sm" variant="outline" disabled={!canApplySuggestion} onClick={() => setRoomIds(suggestedRooms.map((matches) => matches[0].id))}>Apply suggestion</Button></div>}</section>
      <section className="space-y-3"><h3 className="font-semibold">Rooms & relationship</h3><p className="text-sm text-muted-foreground">Select rooms to map. Saving replaces the current mapping; prior mappings are archived.</p>{properties.map((p) => <fieldset key={p.id} className="space-y-2"><legend className="text-sm font-medium">{p.name}</legend>{rooms.filter((r) => r.property_id === p.id).map((r) => <label key={r.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={roomIds.includes(r.id)} onChange={(e) => setRoomIds((ids) => e.target.checked ? [...ids, r.id] : ids.filter((id) => id !== r.id))} />{r.room_name} · {r.room_number}</label>)}</fieldset>)}
        {roomIds.length > 1 && <Alert><AlertTitle>Manual allocation required</AlertTitle><AlertDescription>Composite listings require manual room allocation for incoming reservations (AMBIGUOUS_LISTING_MATCH).</AlertDescription></Alert>}
        <Button disabled={busy || conflict} onClick={() => void run(async () => {
          const result = await otaMappingsRepository.replace(listing.id, mappingVersion, roomIds.map((roomId) => ({ roomId, role: roomIds.length > 1 ? "composite" : "full_occupancy", ...(listing.mappings.find((m) => m.roomId === roomId)?.notes ? { notes: listing.mappings.find((m) => m.roomId === roomId)!.notes! } : {}) })));
          setMappingVersion(result.mappingVersion); setSavedRoomIds(roomIds);
        }, !deadLetterId)}>Save mapping</Button>
        {deadLetterId && <div className="space-y-2"><p className="text-sm text-muted-foreground">Save a mapping, then retry the original listing observation.</p><Button disabled={busy || conflict || !savedRoomIds.length || roomIds.length !== savedRoomIds.length || roomIds.some((id, index) => id !== savedRoomIds[index])} onClick={() => void run(() => otaSyncRepository.retry(deadLetterId, listing.id), true)}>Retry listing sync</Button></div>}
      </section>
      {listing.mappings.length > 0 && <section className="space-y-3"><h3 className="font-semibold">OTA title source</h3><p className="text-sm text-muted-foreground">Select an eligible single-room listing for each mapped room. Automatic selection uses the server's fallback.</p>{listing.mappings.map(({ room }) => {
        const candidates = listings.filter((item) => item.mappings.length === 1 && item.mappings[0].roomId === room.id && item.mappings[0].role === "full_occupancy" && !!item.title?.trim());
        const selected = primaryChoices[room.id] ?? room.primaryTitleListingId ?? "";
        return <div key={room.id} className="space-y-2 rounded-md border p-3"><div className="flex flex-wrap items-center gap-2"><span className="text-sm font-medium">{room.property.name} · {room.name}</span><Badge variant={room.dynamicTitleFromOta ? "default" : "outline"}>{room.dynamicTitleFromOta ? "OTA dynamic title enabled" : "OTA dynamic title off"}</Badge>{room.displayTitleOverride && <Badge variant="outline">Manual title override</Badge>}</div><label className="block text-sm" htmlFor={`primary-title-${room.id}`}>Primary title listing</label><select id={`primary-title-${room.id}`} className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={selected} onChange={(event) => setPrimaryChoices((choices) => ({ ...choices, [room.id]: event.target.value }))}><option value="">Automatic</option>{room.primaryTitleListingId && !candidates.some((candidate) => candidate.id === room.primaryTitleListingId) && <option value={room.primaryTitleListingId}>Previously selected listing (not eligible)</option>}{candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.title} · {candidate.account.name}</option>)}</select><Button size="sm" variant="outline" disabled={busy || selected === (room.primaryTitleListingId ?? "") || (!!selected && !candidates.some((candidate) => candidate.id === selected))} onClick={() => void run(async () => {
          await inventoryRepository.setPrimaryTitleListing(room.id, selected || null);
          setPrimaryChoices((choices) => { const next = { ...choices }; delete next[room.id]; return next; });
        })}>Save title source</Button></div>;
      })}</section>}
      <section className="space-y-3"><h3 className="font-semibold">Aliases</h3>{listing.aliases.map((a) => <div key={a.id} className="flex items-center justify-between gap-2 text-sm"><span>{a.value} <Badge variant="outline">{a.status}</Badge></span><Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => otaMappingsRepository.setAliasStatus(listing.id, a.id, a.status === "active" ? "archived" : "active"))}>{a.status === "active" ? "Archive" : "Restore"}</Button></div>)}<div className="flex gap-2"><Input aria-label="New alias" value={alias} onChange={(e) => setAlias(e.target.value)} /><Button disabled={busy || !alias.trim()} onClick={() => void run(async () => { await otaMappingsRepository.addAlias(listing.id, alias.trim()); setAlias(""); })}>Add</Button></div></section>
      {error && <Alert variant="destructive"><AlertTitle>Unable to save</AlertTitle><AlertDescription>{error}</AlertDescription>{conflict && <Button variant="outline" onClick={() => { onClose(); void client.invalidateQueries({ queryKey: key }); }}>Reload mapping</Button>}</Alert>}
    </div></SheetContent></Sheet>;
}
