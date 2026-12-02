import { createContext, useContext, useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { inventoryRepository, otaMappingsRepository } from "@/lib/repositories/rest-repositories";
import type { InventoryAdapter, InventoryRoom, InventoryRoomInput, InventoryRoomType, InventoryRoomTypeInput, RoomDependencyPreflight } from "./inventory-adapter";

/** The application integration supplies the guarded REST repository here. */
export const InventoryAdapterContext = createContext<InventoryAdapter | null>(inventoryRepository);

const emptyRoom: InventoryRoomInput = { propertyId: "", name: "", number: "", roomTypeId: null, floor: 0, status: "Vacant", displayTitleOverride: null };
const emptyType: InventoryRoomTypeInput = { code: "", family: "", title: "", otaName: null, maxOccupancy: 2, dynamicTitleFromOta: false };
const selectClass = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";
const errorText = (error: unknown) => error instanceof Error ? error.message : "The request failed.";

export function InventoryManagement({ mode, adapter: suppliedAdapter, properties }: {
  mode: "rooms" | "types";
  adapter?: InventoryAdapter | null;
  properties: Array<{ id: string; name: string }>;
}) {
  const contextAdapter = useContext(InventoryAdapterContext);
  const adapter = suppliedAdapter === undefined ? contextAdapter : suppliedAdapter;
  const [rooms, setRooms] = useState<InventoryRoom[]>([]);
  const [types, setTypes] = useState<InventoryRoomType[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [property, setProperty] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [syncFilter, setSyncFilter] = useState("all");
  const [mappedRooms, setMappedRooms] = useState<Set<string> | null>(null);
  const [mappingError, setMappingError] = useState("");
  const [search, setSearch] = useState("");
  const [roomForm, setRoomForm] = useState<InventoryRoomInput | null>(null);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [typeForm, setTypeForm] = useState<InventoryRoomTypeInput | null>(null);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<{ room: InventoryRoom; dependencies: RoomDependencyPreflight } | null>(null);
  const [reassign, setReassign] = useState<{ type: InventoryRoomType; target: string } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!adapter) return;
    let active = true;
    setLoading(true);
    setError("");
    Promise.all([adapter.listRooms(), adapter.listRoomTypes()]).then(([nextRooms, nextTypes]) => {
      if (active) { setRooms(nextRooms); setTypes(nextTypes); }
    }).catch((err: unknown) => { if (active) setError(errorText(err)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [adapter, revision]);

  useEffect(() => {
    if (mode !== "rooms") return;
    let active = true;
    otaMappingsRepository.getAll().then(({ listings }) => {
      if (active) setMappedRooms(new Set(listings.flatMap((listing) => listing.mappings.map((mapping) => mapping.roomId))));
    }).catch((err: unknown) => { if (active) setMappingError(errorText(err)); });
    return () => { active = false; };
  }, [mode, revision]);

  async function perform(action: () => Promise<void | string>, message: string) {
    setBusy(true); setError(""); setNotice("");
    try { const result = await action(); setNotice(result ?? message); setRevision((value) => value + 1); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  if (!adapter) return <Card><CardContent className="py-4 text-sm text-muted-foreground">Inventory management is unavailable until the guarded repository is connected.</CardContent></Card>;
  const filteredRooms = rooms.filter((room) => (property === "all" || room.propertyId === property) && (typeFilter === "all" || room.roomTypeId === typeFilter) && (syncFilter === "all" || (mappedRooms !== null && mappedRooms.has(room.id) === (syncFilter === "mapped"))) && `${room.name} ${room.number}`.toLowerCase().includes(search.trim().toLowerCase()));
  const filteredTypes = types.filter((type) => `${type.code} ${type.family} ${type.title}`.toLowerCase().includes(search.trim().toLowerCase()) && (property === "all" || rooms.some((room) => room.propertyId === property && room.roomTypeId === type.id)));

  function submitRoom(event: FormEvent) {
    event.preventDefault(); if (!roomForm) return;
    void perform(async () => { if (roomId) await adapter!.updateRoom(roomId, roomForm); else await adapter!.createRoom(roomForm); setRoomForm(null); }, "Room saved.");
  }
  function submitType(event: FormEvent) {
    event.preventDefault(); if (!typeForm) return;
    void perform(async () => { if (typeId) await adapter!.updateRoomType(typeId, typeForm); else await adapter!.createRoomType(typeForm); setTypeForm(null); }, "Room type saved.");
  }

  return <Card>
    <CardHeader><CardTitle className="text-sm">{mode === "rooms" ? "Manage physical rooms" : "Room type catalog"}</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="text-sm text-foreground">{notice}</p>}
      {mode === "rooms" && mappingError && <p role="alert" className="text-sm text-destructive">OTA mapping filter unavailable: {mappingError}</p>}
      <div className="flex flex-wrap gap-2">
        <Input aria-label="Search inventory" placeholder="Search inventory" value={search} onChange={(event) => setSearch(event.target.value)} className="w-full sm:w-48" />
        <select aria-label="Filter by property" className={`${selectClass} sm:w-48`} value={property} onChange={(event) => setProperty(event.target.value)}><option value="all">All properties</option>{properties.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
        {mode === "rooms" && <select aria-label="Filter by room type" className={`${selectClass} sm:w-48`} value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}><option value="all">All types</option>{types.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select>}
        {mode === "rooms" && <select aria-label="Filter by OTA mapping" className={`${selectClass} sm:w-48`} value={syncFilter} disabled={!mappedRooms} onChange={(event) => setSyncFilter(event.target.value)}><option value="all">All OTA mappings</option><option value="mapped">OTA mapped</option><option value="unmapped">No OTA mapping</option></select>}
        <Button type="button" onClick={() => { if (mode === "rooms") { setRoomId(null); setRoomForm({ ...emptyRoom }); } else { setTypeId(null); setTypeForm({ ...emptyType }); } }} disabled={busy || loading}>{mode === "rooms" ? "Add room" : "Add room type"}</Button>
      </div>
      {loading ? <p role="status" className="text-sm text-muted-foreground">Loading inventory...</p> : mode === "rooms" ? <div className="space-y-2">{filteredRooms.length === 0 && <p className="text-sm text-muted-foreground">No rooms match the filters.</p>}{filteredRooms.map((room) => <div key={room.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"><div><p className="text-sm font-medium">{room.name} · {room.number}</p><p className="text-xs text-muted-foreground">{properties.find((item) => item.id === room.propertyId)?.name ?? room.propertyId} · {types.find((item) => item.id === room.roomTypeId)?.title ?? "No type"} · Floor {room.floor} · {room.status}</p></div><div className="flex gap-2"><Button size="sm" variant="outline" disabled={busy} onClick={() => { setRoomId(room.id); setRoomForm({ propertyId: room.propertyId, name: room.name, number: room.number, roomTypeId: room.roomTypeId, floor: room.floor, status: room.status, displayTitleOverride: room.displayTitleOverride }); }}>Edit</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => { setPreflight(null); void perform(async () => { const dependencies = await adapter.preflightRoomRemoval(room.id); setPreflight({ room, dependencies }); }, "Dependency check complete."); }}>Remove</Button></div></div>)}</div> : <div className="space-y-2">{filteredTypes.length === 0 && <p className="text-sm text-muted-foreground">No room types match the filters.</p>}{filteredTypes.map((type) => <div key={type.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"><div><p className="text-sm font-medium">{type.title} · {type.code}</p><p className="text-xs text-muted-foreground">{type.family} · Max {type.maxOccupancy} guests · {rooms.filter((room) => room.roomTypeId === type.id).length} rooms{type.dynamicTitleFromOta ? " · OTA title sync" : ""}</p></div><div className="flex gap-2"><Button size="sm" variant="outline" disabled={busy} onClick={() => { setTypeId(type.id); setTypeForm({ code: type.code, family: type.family, title: type.title, otaName: type.otaName, maxOccupancy: type.maxOccupancy, dynamicTitleFromOta: type.dynamicTitleFromOta }); }}>Edit</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => setReassign({ type, target: "" })}>Archive</Button></div></div>)}</div>}
      {roomForm && <form onSubmit={submitRoom} className="space-y-3 rounded-md border p-4"><h3 className="text-sm font-semibold">{roomId ? "Edit room" : "Create room"}</h3><div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">Property<select required className={selectClass} value={roomForm.propertyId} onChange={(event) => setRoomForm({ ...roomForm, propertyId: event.target.value })}><option value="">Select property</option>{properties.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className="space-y-1 text-sm">Room type<select className={selectClass} value={roomForm.roomTypeId ?? ""} onChange={(event) => setRoomForm({ ...roomForm, roomTypeId: event.target.value || null })}><option value="">No type</option>{types.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
        <label className="space-y-1 text-sm">Name<Input required value={roomForm.name} onChange={(event) => setRoomForm({ ...roomForm, name: event.target.value })} /></label>
        <label className="space-y-1 text-sm">Room number<Input required value={roomForm.number} onChange={(event) => setRoomForm({ ...roomForm, number: event.target.value })} /></label>
        <label className="space-y-1 text-sm">Floor<Input required type="number" step="1" value={roomForm.floor} onChange={(event) => setRoomForm({ ...roomForm, floor: Number(event.target.value) })} /></label>
        <label className="space-y-1 text-sm">Status<select className={selectClass} value={roomForm.status} onChange={(event) => setRoomForm({ ...roomForm, status: event.target.value })}>{["Vacant", "Occupied", "Needs Attention", "Checked In", "Checked Out", "Check-In Pending", "Check-Out Pending"].map((status) => <option key={status}>{status}</option>)}</select></label>
        <label className="space-y-1 text-sm">Display title override<Input value={roomForm.displayTitleOverride ?? ""} onChange={(event) => setRoomForm({ ...roomForm, displayTitleOverride: event.target.value || null })} /></label>
        <label className="space-y-1 text-sm">New passcode (leave blank to keep unchanged)<Input type="password" autoComplete="new-password" value={roomForm.passcode ?? ""} onChange={(event) => setRoomForm({ ...roomForm, passcode: event.target.value || undefined })} /></label>
      </div><div className="flex gap-2"><Button disabled={busy}>Save room</Button><Button type="button" variant="outline" disabled={busy} onClick={() => setRoomForm(null)}>Cancel</Button></div></form>}
      {typeForm && <form onSubmit={submitType} className="space-y-3 rounded-md border p-4"><h3 className="text-sm font-semibold">{typeId ? "Edit room type" : "Create room type"}</h3><div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">Code<Input required value={typeForm.code} onChange={(event) => setTypeForm({ ...typeForm, code: event.target.value })} /></label><label className="space-y-1 text-sm">Family<Input required value={typeForm.family} onChange={(event) => setTypeForm({ ...typeForm, family: event.target.value })} /></label><label className="space-y-1 text-sm">Title<Input required value={typeForm.title} onChange={(event) => setTypeForm({ ...typeForm, title: event.target.value })} /></label><label className="space-y-1 text-sm">OTA name<Input value={typeForm.otaName ?? ""} onChange={(event) => setTypeForm({ ...typeForm, otaName: event.target.value || null })} /></label><label className="space-y-1 text-sm">Maximum guests<Input required type="number" min="1" step="1" value={typeForm.maxOccupancy} onChange={(event) => setTypeForm({ ...typeForm, maxOccupancy: Number(event.target.value) })} /></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={typeForm.dynamicTitleFromOta} onChange={(event) => setTypeForm({ ...typeForm, dynamicTitleFromOta: event.target.checked })} />Derive title from OTA</label>
      </div><div className="flex gap-2"><Button disabled={busy}>Save room type</Button><Button type="button" variant="outline" disabled={busy} onClick={() => setTypeForm(null)}>Cancel</Button></div></form>}
      {preflight && <section className="space-y-3 rounded-md border p-4" aria-label="Removal dependency check"><h3 className="text-sm font-semibold">Remove {preflight.room.name}</h3><p className="text-sm">{preflight.dependencies.removal === "archive" ? "This room will be archived to preserve history." : "No dependencies found; this room may be permanently deleted."} The server checks again when you confirm.</p><ul className="grid gap-1 text-sm text-muted-foreground sm:grid-cols-2">{Object.entries(preflight.dependencies).filter(([key]) => key !== "removal").map(([key, value]) => <li key={key}>{key.replace(/([A-Z])/g, " $1")}: {value}</li>)}</ul><div className="flex gap-2"><Button variant="destructive" disabled={busy} onClick={() => void perform(async () => { const result = await adapter.removeRoom(preflight.room.id); setPreflight(null); return result.removal === "archive" ? "Room archived." : "Room deleted."; }, "Room removal completed.")}>Confirm removal</Button><Button variant="outline" disabled={busy} onClick={() => setPreflight(null)}>Cancel</Button></div></section>}
      {reassign && <section className="space-y-3 rounded-md border p-4" aria-label="Archive room type"><h3 className="text-sm font-semibold">Archive {reassign.type.title}</h3><p className="text-sm">{rooms.filter((room) => room.roomTypeId === reassign.type.id).length} active rooms use this type. Reassign them before archiving.</p><label className="block space-y-1 text-sm">Reassign to<select className={selectClass} value={reassign.target} onChange={(event) => setReassign({ ...reassign, target: event.target.value })}><option value="">Select another type</option>{types.filter((item) => item.id !== reassign.type.id).map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label><div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy || !reassign.target} onClick={() => void perform(async () => { await adapter.reassignRoomType(reassign.type.id, reassign.target); setReassign({ ...reassign, target: "" }); }, "Rooms reassigned. You can now archive the type.")}>Reassign rooms</Button><Button variant="destructive" disabled={busy} onClick={() => void perform(async () => { await adapter.archiveRoomType(reassign.type.id); setReassign(null); }, "Room type archived.")}>Archive type</Button><Button variant="outline" disabled={busy} onClick={() => setReassign(null)}>Cancel</Button></div></section>}
    </CardContent>
  </Card>;
}
