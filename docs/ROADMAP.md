# Gardener roadmap (from 2026-12-24)

## Status (2026-12-25)

Phases 0–7 are done. The plan below is kept as it was written.

| Phase | Merged pull requests |
|---|---|
| 0 Open pull requests | #124, #123, #119, #122, #126 (replaced the 13 Dependabot PRs) |
| 1 Harvest-window consistency | #128 |
| 2 Units and currency | #129, follow-up #149 |
| 3 Seasonal bed planning | #130, #131, #132, #133, #134 |
| 4 Forecasts and lifecycle tasks | #135, #136 |
| 5 Season analytics | #137 |
| 6 Property map | design #142; #145, #146, #147, #148, #150, #151, #152 (media sync); follow-ups #153 (sync token), #154 |
| 7 IoT | design #155; #156, #157, #158, #160, #161, #162 |

Alongside: the roadmap itself (#127), dependency majors (#144), planner and
tablet fixes (#143, #159), UI leftovers and build chunks (#163).

### Next

- **Free beds and square-grid beds.** Square-grid beds with a plant count per
  square (#141) and free beds, where a planting is a rectangle on a fine grid
  sized from the crop's spacing, with several plants per station (proposed by
  jc-23 in #125). One design covers both:
  [plant-counts-and-free-beds.md](design/plant-counts-and-free-beds.md). It
  adds a plant count to `Planting`, a cell size and layout per bed, and one
  helper for plant numbers and areas. PR 1 (shared model, no visible change)
  comes first; square beds (PR 2) and free beds (PR 3) can follow in parallel.
- **Known follow-ups:**
  - [x] Plant-guild cards cut their text at 1440 px (#163).
  - [x] The month stepper in `PlanningTimeBar` wraps at 1280 px (#163).
  - [x] The production build warns about chunk sizes (#163).
  - [x] JSON body limits per route group instead of 5 MB on every route
    (`backend/src/limits.ts` `BODY_LIMITS`; branch `chore/backend-hardening`).
  - [x] The Docker image runs the backend as `node` instead of root; old
    root-owned volumes are handed over on the first start (same branch).

This plan covers the open pull requests, issue #125 (extended features) and
issue #94 (imperial units). Every step is its own pull request. A reviewer
scores each one in seven disciplines (correctness, tests, code quality,
conventions, security, performance, UX/a11y/i18n), and a step is merged only
once every score is at least 9/10 and lint, type check, unit tests, build and
E2E tests pass.

## Phase 0: open pull requests (now)

| PR | What | Decision |
|---|---|---|
| #124 | Planner overview: a click on a plant in the miniature opens the bed | Merge, with a sturdier E2E selector (`data-mini-grid`) |
| #123 | Harvest windows that end before they start | Merge, with an explicit `frostCut` flag, a 14-day minimum window before the frost may cut, and three boundary tests |
| #119 | Swedish localization, shared `LanguagePicker` | Merge after the reviewer's language and key-parity checks |
| #122 | Docker hardening, lockfile refresh | Merge after a Docker build and smoke test |
| #96–#121 (13 Dependabot) | Dependency bumps | Replaced by #126, one combined in-range update (`npm update` in the root and in `backend/`). Close them after it is merged. |

CI note: `npm audit --audit-level=high` fails on `main` because of the
`parse5` advisory, so every open PR shows a red "Lint & Type Check". #122 fixes
it with `npm audit fix`.

## Phase 1: harvest-window consistency (follow-up to #123)

In review as #128.

The reviewer found places that compute harvest windows differently:

1. The calendar's "Jetzt dran" (`SeasonTimeline.tsx`) and the frost alerts
   (`weatherAlerts.ts`) give continuous croppers 21 days of grace after the
   frost. "Heute" gives them none, so the views disagree by three weeks.
2. `sufficiency.getHarvestMonths` and `metrics.harvestWindow` (the forecasts)
   ignore the frost rule for continuous croppers.
3. `getHarvestReady` uses this year's frost for a continuous cropper planted
   in an earlier year and never cleared.
4. Add a catalog field `frostHardy` (leek, kale, chard, parsley …), so that
   tender crops such as pumpkin or courgette always end at the frost and only
   hardy crops may run past it. This settles the trade-off #123 states.

Result: one function, `harvestWindowFor(plant, plantedDate, ctx)`, that every
view uses, with tests that check all views agree.

## Phase 2: units and currency (#94)

In review as #129.

Today the app is metric with euros everywhere. `format.ts` is already the single
place that formats numbers, which makes the switch feasible.

- Settings: `unitSystem: "metric" | "imperial"` (default from the locale:
  en-US means imperial) and `currency` (default from the locale; EUR stays the
  default for de/fr/es/sv). Add both to `PERSISTED_KEYS`, export/import and
  the backend schema.
- Storage stays metric (cm, g, m², l, °C). Values are converted only when shown
  and when entered, so existing data, backups and sync keep working.
- `format.ts`: `formatLength` (cm ↔ in/ft), `formatArea` (m² ↔ sq ft),
  `formatWeight` (g/kg ↔ oz/lb), `formatVolume` (l ↔ gal), `formatTemp`
  (°C ↔ °F), `formatCurrency` with the chosen currency.
- Inputs: a `UnitInput` primitive. It shows and accepts the user's unit and
  stores metric. Grid cell sizes get sensible imperial presets (6/12/18 in).
- Translations: remove the hard-coded units from about 60 strings
  (`"{{size}} cm each"` becomes `"{{size}} each"`, with the formatted value
  carrying its unit), in all 5 locales.
- Add an `en-US` regional variant (US date order, °F, lb, $), shown as
  "English (US)" in the language picker.
- Tests: conversions with rounding, a round trip input → store → display, and
  i18n integrity (no unit literals left next to placeholders).
- Ask @jseadragon on #94 whether he has started on this, so the work is not
  done twice.

## Phase 3: seasonal bed planning (#125 item 2): the core model change

The full design, reviewed in four rounds, is in
[design/seasonal-planning.md](design/seasonal-planning.md). It recommends planting
blocks per bed with a derived `cells` view and splits the work into five PRs.
The sketch below is the short version.

All five PRs are in review, stacked in this order:
- #130: planting model, migration, export v2.
- #131: occupancy and conflict engine, per-planting merge.
- #132: planner time navigation and planned crops.
- #133: mark planted, clear, end season, seasons list from history.
- #134: crop rotation across seasons, bed timeline, past years in the calendar.

Today a cell holds exactly one `CellPlanting`. A future `plantedDate` works as
a plan, but there is only one crop per cell at a time.

- Data model (store version 5 with a migration): a cell holds a list of
  plantings over time. Each one has `plannedDate`, `plantedDate?` and
  `clearedDate?`, and its status (planned, growing, cleared) follows from those
  dates. The current `cells` array becomes the plantings active today, derived
  by a selector, so existing components keep working.
- Planner: a time slider or season switch (this season / next season / year)
  above the bed grid. Planning for a later date never changes what is
  currently growing.
- Overlap check: a warning when the expected harvest end of one planting
  (Phase 1 function) runs past the planting date of the next one in the same
  cell, and for crop-rotation conflicts across seasons (reuses
  `CropRotation`).
- Season archive: replaced by the history in the same model. The existing
  archives are migrated.
- Export/import: new format version, and old backups still import.

## Phase 4: forecasts and lifecycle tasks (#125 items 3 and 4)

- Harvest forecast (`metrics.ts`, `sufficiency.ts`): include planned plantings
  in monthly quantities (yield × area × window), shown separately as
  "planned".
- Generated tasks: from each planting, create sowing (indoors/outdoors),
  hardening off, transplanting, feeding (heavy feeders every 3–4 weeks),
  successive harvest and clearing tasks. They are marked `source: "plan"`,
  update when the plan moves, and are never duplicated or overwritten once a
  user edits them.
- Option in settings: generate automatically / suggest only.

In review: #135 (generated tasks) and #136 (forecast of planned crops), both stacked on #134.

## Phase 5: season analytics (#125 item 5)

- Planned against actual per crop, per bed and per season (kg, and kg/m²).
- Bed use: the share of cell-days that were planted, per month.
- Productivity ranking across years. Charts follow the existing chart
  primitives (`ui/charts`).

In review as #137 ("Season review" tab), stacked on #136.

## Phase 6: property map (#125 item 1)

Done. Designed in `docs/design/property-map.md` (#142) and implemented in the
PRs of its §18: PR 0 (#145), PR 1 site model (#146), PR 2 map page (#147), PR 3
direct manipulation (#148), PR 4 aerial image (#150), PR 5 sun layer and
dashboard overview (`feat/site-sun`) and PR 6 media sync for the Docker backend
(`feat/site-media-sync`, §15.3).

- A new "site" layer per garden: a scaled canvas (m or ft from Phase 2) with
  beds placed by their real size (the bed's `x`/`y` already exists). Further
  objects: pots, fruit trees, greenhouse, buildings, paths, water and irrigation
  lines.
- Aerial image: imported into IndexedDB (like journal photos, never into
  localStorage), scaled from two reference points with a known distance.
- Drag and drop with dnd-kit (mouse, touch with delay, keyboard), snapping and
  rotation. A click on a bed opens it in the planner.
- Sun and shade: the sun's path for a date, a time slider and the shadows of
  objects with a height (PR 5; the hours of sun per bed are a later step, §9.3).
- Heute shows the site plan once a bed is placed on the map; gardens without
  one keep the packed plan.
- With the Docker backend, aerial images sync between devices (`/api/media`,
  first write wins, unreferenced images removed after 30 days).

## Phase 7: IoT (#125 item 6)

The full design is in [design/iot.md](design/iot.md) (six PRs in its §17, Home Assistant first).

The static GitHub Pages build cannot talk MQTT, so this is a Docker backend
feature:

- Backend: MQTT subscriber (Home Assistant / ESPHome discovery topics). It
  stores readings in SQLite (soil moisture, temperature, humidity, rain,
  irrigation runs) and serves them at `/api/sensors`.
- Frontend: assign sensors to beds. Readings appear in the weather, water and
  bed views, and alerts (dry soil, frost in the greenhouse) appear in "Heute".
- Home Assistant WebSocket API with a long-lived token (the first source in
  the design: no dependency, covers ESPHome, ZHA and Bluetooth sensors);
  MQTT follows for setups without Home Assistant.
- Lowest priority: valuable, but only for the Docker installation.

## Order and effort

| Phase | Effort | Depends on |
|---|---|---|
| 0 Pull requests | hours | – |
| 1 Harvest consistency | ½ day | 0 |
| 2 Units/currency | 2–3 days | 0 |
| 3 Seasonal planning | 4–6 days | 1 |
| 4 Forecast/tasks | 2–3 days | 3 |
| 5 Analytics | 2 days | 3, 4 |
| 6 Property map | 4–5 days | 2 |
| 7 IoT | 3–4 days | backend |
