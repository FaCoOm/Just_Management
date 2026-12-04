# Frontend Components Guide

## OVERVIEW
Feature-grouped domain pages (`src/components/<feature>/*-page.tsx`) and 55 generic shadcn/ui primitives (`src/components/ui/`).

## STRUCTURE
- `ui/` — Radix + Tailwind v4 primitives (`new-york` style in `components.json`); zero domain coupling.
- `dashboard/`, `reservations/`, `check-in-out/`, `guests/`, `rooms/`, `housekeeping/`, `dining-events/`, `revenue/`, `channels/`, `otas/`, `admin/`, `maintenance/`, `tax-export/`, `integrations/` — feature modules.
- `theme-provider.tsx` — `light`/`dark`/`system` + global `d` hotkey outside editable inputs.

## CONVENTIONS
- Keep dashboard panels props-driven and feature pages thin over hooks (`use*PageData`, `useCheckInOut`, `useFolioData`).
- Use semantic theme tokens (`bg-background`, `bg-card`, `--harbor`, `--brass` in `src/index.css`) and `Plus Jakarta Sans` (`tabular-nums`) / `Newsreader` headings per `DESIGN.md`.
- Default Room Calendar (`rooms/availability-page.tsx`) to a 45-day window; pre-index `rooms`/`properties` into `Map`s instead of per-row `.find()` in TanStack Table columns.
- Use `InventoryAdapterContext` (`rooms/inventory-adapter.ts`) for `InventoryManagement` (`mode="rooms" | "types"`).

## ANTI-PATTERNS & GOTCHAS
- **Do NOT** reduce interactive tap targets `<40px`, use pure black shadows, use brass+white for small text, or omit accessible labels on icon-only controls (`DESIGN.md`).
- **Do NOT** hardcode light-only backgrounds or copy `tax-export-page.tsx` / `reservations-page.tsx` / `maintenance-page.tsx` monolithic `useState`+direct-repo patterns into new pages.
- **Note**: `guests/vip-guests-page.tsx` is unwired in `router.tsx`; `dashboard/revenue-overview.tsx` is a placeholder; `tax-export-page.tsx` `TableRow key={item.reservation_id}` collides on multi-line folios.
