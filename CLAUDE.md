# CLAUDE.md

## Project Overview

Gardener is a self-sufficiency garden planning application. Plan vegetables, fruit, berries, herbs, and manage livestock (chickens, ducks, rabbits, bees). Runs as a static GitHub Pages site and as a Docker container with an optional backend.

## Tech Stack

- **Frontend:** React 19 + Vite + TypeScript + Tailwind CSS 4
- **State:** Zustand with useShallow selectors + localStorage persistence (one slice per domain, `src/store/*Slice.ts`)
- **Photos:** journal photos and the map's aerial images live in IndexedDB (`lib/photoStore.ts`), never in the persisted store; image files go through `lib/image.ts` (header checks before decoding, always re-encoded)
- **Linting:** oxlint (`npm run lint`) — typescript-eslint does not support TypeScript 7 yet
- **Routing:** HashRouter (GitHub Pages compatible)
- **i18n:** react-i18next with HTTP backend — German, English, Spanish, French, Swedish
- **DnD:** @dnd-kit/core for garden planner drag-and-drop
- **Icons:** Lucide React + 71 custom plant SVGs (memoized with cache)
- **Dates:** date-fns
- **Solar:** SunCalc
- **Backend (Docker only):** Express 5 + better-sqlite3 + Zod
- **PWA:** vite-plugin-pwa with Workbox (CacheFirst for assets/translations)
- **Native (stores):** Capacitor 9 wraps the same build; native-only code lives in `lib/nativeStorage.ts` (file mirror of the store) and `lib/native.ts` (Android back button). See `docs/MOBILE.md`.

## Commands

```bash
npm run dev          # Dev server (localhost:5173)
npm run build        # TypeScript check + Vite production build
npm run lint         # oxlint (correctness + jsx-a11y + react-hooks)
npm run test         # Unit tests (Vitest)
npm run test:coverage # Unit tests with coverage report
npm run test:e2e     # E2E tests (Playwright)
npm run preview      # Preview production build

docker compose up --build  # Docker (localhost:8080)
(cd backend && npm test)   # Backend tests (node:test; also npm run typecheck / build)

npm run build:native # Web build + cap sync into android/ and ios/
npm run cap:android  # Open in Android Studio (needs JDK 21 + SDK)
npm run cap:ios      # Open in Xcode (macOS only)
```

## Project Structure

```
src/
  components/
    layout/        AppShell, Sidebar (grouped nav), TopBar, BottomNav (mobile)
    planner/       GardenPlanner (accordion+zoom), PlantPalette, PlantInfoPanel,
                   BedStats, CropRotation, GuildPicker, cell editing,
                   mobile bottom sheet for info/edit panels
    plants/        PlantList, PlantDetail, PlantCard, CustomPlantForm
    calendar/      CalendarPage (timeline + succession), SeasonTimeline,
                   SuccessionPlanner, TaskCalendar
    harvest/       HarvestLog with statistics
    journal/       Garden journal with tags
    seeds/         Seed inventory with viability tracking
    soil/          Soil tests (pH, N-P-K) + amendment tracking
    pests/         Pest & disease tracker
    livestock/     LivestockPage (animals, production, feed tracking)
    sufficiency/   Self-sufficiency calculator (plants + animals), PreservationGuide
    analytics/     Season review: planned vs actual, bed use, plan adherence, ranking
    foodplan/      Annual food plan with crop targets + animal products
    expenses/      Cost tracking (9 categories incl. animal_feed, veterinary), ROI
    weather/       Weather dashboard, alerts, SunlightWidget
    dashboard/     Dashboard (incl. livestock stats), PlantingAdvisor, OnboardingWizard,
                   GardenMap (packed plan or SiteOverview), mapPins (shared pins/labels)
    site/          Property map (/map): SiteMapPage, SiteCanvas, SiteRenderer, inspector,
                   SiteDrawLayer, image and sun flows (useSiteImageFlows, useSiteSun,
                   SunOverlay), URL state (useSiteUrlState)
    settings/      SettingsPage, DataManagement (backup/restore)
    ui/            Button, Card, Modal, Input, Toast, ErrorBoundary,
                   PlantIcon (71 SVGs, cached), PlantIconDisplay (memo)
  store/           Zustand slices (*Slice.ts): settings, garden, site, task,
                   harvest, journal, weather, customPlants, expense, seed, soil,
                   pest, water, livestock, pantry; seasonArchives in index.ts;
                   analysisPrefs is a separate persisted store
  types/           TypeScript interfaces: plant, garden, task, harvest, journal,
                   weather, expense, seed, soil, pest, animal (incl. FeedEntry)
  data/            plants.json (71 plants), plantFamilies.ts, guilds.ts
  lib/             bedRecommendation (6 strategies), placementValidation,
                   weatherAlerts, sufficiency (monthly, plants + livestock),
                   sunlight, succession, sharing, iCal, dataExport/Import, advisor, theme,
                   mediaSync (aerial images to/from the Docker backend),
                   analytics (season review, harvest attribution)
  hooks/           usePlants, usePlantName, useBackendSync, useUndo
  test/            Vitest suites (incl. i18n integrity; component tests in test/components/)
public/locales/    Translation JSON files (de/, en/, es/, fr/, sv/)
e2e/               Playwright E2E tests
backend/           Express + SQLite (Docker only): snapshot sync, /api/media
                   (site images, first write wins, 30-day GC)
```

## Key Patterns

- **Path aliases:** `@/` maps to `src/`
- **Plant data:** Static JSON at `src/data/plants.json`, accessed via `usePlants()` hook
- **Plant names:** i18n keys `plants.catalog.${id}.name`. Custom plants use `displayName`.
- **Store persistence:** Zustand persist with version 3, migration for schema changes
- **Store selectors:** ALL components use `useShallow()` — never bare `useStore()`
- **Plant icons:** SVG strings in PlantIcon.tsx, cached in Map, rendered via memo components
- **Lazy loading:** All routes lazy-loaded with retry wrapper for stale PWA cache
- **Environment-aware:** Greenhouse frost protection offsets shift all planting dates
- **Units and currency:** measured values are stored metric (cm, kg, l, °C, m²);
  `useFormat()` shows them in the user's unit system and currency (Settings), and
  numeric fields with a unit use `ui/UnitInput`. Translations never glue a unit
  or currency symbol to a placeholder (`src/test/i18n.test.ts`).
- **Property map:** `Garden.site` (`types/site.ts`) holds objects in world cm
  (beds point at planner beds via `bedId`); pure geometry, merge and limits live
  in `lib/site.ts`, shadows in `lib/siteSun.ts` + `lib/sunlight.ts`. Transient
  map state (selection, view, modes, `?sun=1`) is in the URL
  (`site/useSiteUrlState.ts`); aerial images are IndexedDB blobs (`lib/siteMedia.ts`,
  thumbnail `ref + "-t"` for Heute). Heute shows the site plan only once a bed
  is placed. Design: `docs/design/property-map.md`.
- **Plant counts and bed grids:** a bed may carry its own `cellSizeCm` and
  `layout` (squares/free), a planting a `count` density and, once cleared,
  `grownAs`. Read them only through `lib/plantCounts.ts` (`bedCellCm`,
  `plantsInPlanting`, `plantingAreaM2`, `plantsOnRows`); only `setBedGrid`
  changes grid fields (addBed and merges carry them, sanitised by
  `sanitizeBedGrid`). Classic beds give the old numbers. `Bed.replaces`
  (set only by "Create a new bed with this grid") is read only by the
  rotation checks: pass `rotationPredecessors(bed, garden.beds)` to
  `bedIssues`/`plantingIssues`/`bedRotation`. Design:
  `docs/design/plant-counts-and-free-beds.md`.
- **Bottom nav:** 5-tab mobile bar (sm:hidden), sidebar for full navigation
- **Sidebar groups:** 5 groups (Planning, Fieldwork, Livestock, Records, Analysis)
- **Data export:** Full backup includes every store collection plus settings, weatherHistory, analysisPrefs and site media (`GardenerExport` in `lib/dataExport.ts`); device-local values (sync token, siteHintDismissed) stay out

## Adding a New Plant

1. Add plant data to `src/data/plants.json`
2. Add translations to all 5 locale files under `plants.catalog.{id}`
3. Add plant family mapping in `src/data/plantFamilies.ts`
4. Add SVG icon in `src/components/ui/PlantIcon.tsx` (PLANT_SVGS record)
5. Run `npm run test` to verify data integrity

## Adding a New Page

1. Create component in `src/components/{feature}/`
2. Add lazy import + route in `src/App.tsx`
3. Add nav entry in `src/components/layout/Sidebar.tsx`
4. Add translations in all 5 locale files
5. Use `useStore(useShallow(...))` — never bare `useStore()`

## Adding a New Data Type to Export/Import

1. Add to `GardenerExport` interface in `src/lib/dataExport.ts`
2. Add to `buildExportData()` in `src/lib/dataExport.ts`
3. Add to `ImportResult.stats` in `src/lib/dataImport.ts`
4. Add to both `importOverwrite()` and `importMerge()` in `src/lib/dataImport.ts`
5. Update test helper `makeExport()` in `src/test/dataExportImport.test.ts`

## Storage Rules

- The persisted store is a single localStorage entry with a ~5 MB budget — keep
  binary data out of it. Photos and anything comparable go to IndexedDB.
- Credentials that must stay on the device (the sync token) live under their
  own key (`lib/syncToken.ts`), not in the store: never synced, never in a backup.
- Writes go through `safeLocalStorage`; a failed write surfaces as a toast
  instead of vanishing. Never bypass it with a direct `localStorage.setItem`.
- New persisted fields must be added to `PERSISTED_KEYS` in `store/index.ts`,
  otherwise they are silently dropped by `partialize`.
- On native the first store read may be asynchronous (file mirror, see
  `lib/nativeStorage.ts`); `main.tsx` gates `App` on `persist.hasHydrated()`.

## Mobile Rules

- Touch targets are at least 44 px (`min-h-11`/`min-h-14`); bottom nav and
  floating buttons respect the safe area (`pb-safe`, `bottom-safe-nav`).
- Pages with an "add" dialog expose it to the quick-add button via
  `useOpenAddOnNavigate()`; add new quick actions in `layout/QuickAdd.tsx`.
- dnd-kit needs `TouchSensor` with a delay so dragging does not fight scrolling.

## Accessibility Rules

- Icon-only buttons need an `aria-label`; `npm run lint` enforces the rest.
- Use the `Input` primitive rather than a bare `<input>` — it generates the id
  that ties label and field together.
- Dialogs go through `ui/Modal`, which is built on `<dialog>` and brings the
  focus trap, Esc handling and focus restoration with it.

## Performance Rules

- Always use `useShallow()` selectors with Zustand
- Wrap frequently-rendered components in `React.memo()`
- Use `useMemo()` for expensive calculations
- Debounce search/filter inputs (200ms)
- SVG icons are cached — don't bypass the cache

## Conventions

- UI work follows `docs/DESIGN_SYSTEM.md` (tokens, type scale, primitives,
  `useFormat()` for numbers/dates, plurals via `count`)
- Named exports (not default) for all components
- UI primitives in `src/components/ui/`
- Tailwind custom colors: `garden-*` (greens), `earth-*` (browns), `sky-*` (blues)
- Dark mode via `dark:` prefix, class strategy
- German is the default locale
- All destructive actions require confirmation dialog
- Expense categories: seeds, soil, tools, fertilizer, infrastructure, water, animal_feed, veterinary, other
