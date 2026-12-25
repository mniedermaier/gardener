# Design: IoT sensors (issue #125 item 6, roadmap Phase 7)

Status: proposal, revised after review round 1 · Base: `main` at `9ad5e8e` (property map PR 0–6 and the sync-token fix #153 merged) · Target file: `docs/design/iot.md`

Issue #125 asks for "MQTT, ESPHome and Home Assistant integration for environmental monitoring, including soil moisture, temperature, humidity, rainfall and irrigation". This document designs that as a read-only feature of the Docker backend and splits it into six independently mergeable PRs (§17). The first source is **Home Assistant's WebSocket API**: it needs no runtime dependency and already normalizes ESPHome (native API), ZHA, Zigbee2MQTT and Bluetooth plant sensors into entities with a `device_class` and a unit. Plain MQTT with discovery follows in PR 4.

**Changes in round 3:** sensor alerts render independently of the weather card (§10.7); Home Assistant sensors default to on-change (§4.1); silent rule and staleness for drifting on-change sensors (§10.2); first reading after accept (§5.3); NULL-safe hourly upsert; grouped dismissal (§10.4); purge resets in-memory state; `expected_interval_s` persisted (§5.3); tests moved and added (§15).

**Changes in round 2:** PR order (Home Assistant first, PR 1 usable without curl), YAGNI cuts (no assignment history, no HA backfill, no per-topic buckets, no DB size cap, no illuminance/conductivity, `get_states` on demand), measured frost folded into the forecast card instead of suppressing it, time-weighted hourly aggregates with carry-forward, server-side "silent" detection, counter reset rule with a persisted baseline, corrected size budget with a heartbeat, unknown targets accepted as orphans, a purge endpoint, "Not today" for weather alerts too, and the MQTT details for PR 4 (§4.6).

## 0. Where things stand (what I read)

- **Backend** (`backend/src/`):
  - `app.ts` `createApp(opts)` builds the Express 5 app without listening (tests start it on a free port, `test/server.ts`). Options: `token`, `allowedOrigins`, an injectable clock `now`, `mediaTotalBytes`, `trustProxy`. Order: CORS, one `express-rate-limit` limiter (100/min per client) on `/api/`, then `createAuth(token)`, then the routers, each behind its own `express.json` with the cap of `BODY_LIMITS` (`limits.ts`; sensors 16 KiB), `notFound`, `errorHandler`.
  - `index.ts` reads the env (`GARDENER_TOKEN`, `ALLOWED_ORIGINS`, `TRUST_PROXY` via `parseTrustProxy`, which throws a message naming the variable for a bad value) and handles SIGTERM/SIGINT: close the server, `closeDb()`, exit 0 (the CI smoke test checks the exit code).
  - `db.ts`: one `better-sqlite3` connection, `journal_mode = WAL`, schema by `CREATE TABLE IF NOT EXISTS` in `migrate()`. There is **no schema version** (`user_version` unused) and `synchronous` is the default `FULL`. `getDb()` reopens after `closeDb()`; `DB_PATH` is read when the database opens (`:memory:` in tests).
  - `routes/sync.ts` stores one snapshot (`state_snapshot`) plus every garden again in `gardens`; after each push it touches media refs and runs the media GC in the same transaction (`media.ts` `extractMediaIds`, `createMediaGc`).
  - `routes/media.ts` is the model for a hardened route: an id regex checked before the body is read, Zod `.strict()` bodies, its own extra limiter for expensive requests, `{ error }` JSON bodies with precise 4xx codes. Limits live in `limits.ts` (no imports).
  - `middleware/auth.ts`: optional bearer token, constant-time compare, `/api/health` open.
  - Dependencies: `better-sqlite3`, `cors`, `express`, `express-rate-limit`, `zod`. Tests: `node --test` with `tsx`, a fake clock (`test/server.ts` `fakeClock`).
- **Docker**: one image (`Dockerfile`): nginx serves `dist/` and proxies `/api/` to Node on 127.0.0.1:3001 (`docker/nginx.conf`). `docker-compose.yml` has one service and a `gardener-data` volume. Node 26 in the image and in CI, so the global `WebSocket` client (undici) is available without a dependency.
- **Client and backend** (`src/lib/backendFetch.ts`, `src/lib/syncToken.ts`, `src/hooks/useBackendSync.ts`):
  - The backend is used only when `backendUrl` is set in Settings. `useBackendAvailable` probes the same origin only to decide whether Settings shows the sync section.
  - `backendFetch(serverUrl, path, init)` is the one way to talk to the backend: it adds the token entered for exactly that URL, never on `/api/health`, records 401s per URL + token, and `isBackendAuthBlocked(url)` pauses sync and media sync until the token changes (#153).
  - The sync pushes the whole store snapshot with a 2 s debounce; health is polled every 30 s.
- **Store**: `PERSISTED_KEYS` in `store/index.ts`; `alerts: AlertConfig` (`frostAlertEnabled`, `frostThresholdC`, `wateringReminders`, `greenhouseAlerts`, `weeklyDigest`) is persisted and synced as one object, replaced wholesale by persist hydration and by `applySnapshot`, so a new key is `undefined` on data from older builds. `siteHintDismissed` shows the pattern for device-only flags.
- **Garden model** (`src/types/garden.ts`): `Bed.environmentType` (`greenhouse`, `polytunnel`, `cold_frame`, … with `greenhouseConfig`), `Bed.cells` derived from `plantings`; `Garden.site` with `SiteObject` kinds incl. `greenhouse`, `irrigation`, `water` (`types/site.ts`). Plants carry `waterNeed: "low" | "medium" | "high"` (`types/plant.ts`). Bed ids are created on the device and reach the server only with the next push.
- **Water** (`types/water.ts`, `store/waterSlice.ts`, `components/water/WaterTracker.tsx`): manual `WaterEntry { bedId, gardenId, date, liters, method, duration? }`, synced and exported.
- **Weather alerts** (`lib/weatherAlerts.ts`): pure functions returning `WeatherAlert { id, type, severity, titleKey, descriptionKey, titleParams?, descriptionParams?, date? }`. `detectGreenhouseAlerts` keys its alerts by bed (`gh-cold-<bedId>`, `gh-hot-<bedId>`); `TYPE_RANK` orders types; `groupAlerts` folds them into cards. `components/weather/alerts.ts` `useWeatherAlerts` / `useAlertText` / `ALERT_ICON`; `components/weather/frost.tsx` `FrostTaskButton` creates a deduplicated task or links to the existing one. Weather alerts have **no dismiss** today.
- **Heute** (`components/dashboard/Dashboard.tsx`): `TodayTasks`, `PlannedThisWeek`, `WeatherCard` (alerts via `useWeatherAlerts`), harvest/sow tabs, key figures, `GardenMap` / `SiteOverview`. `WeatherCard` returns early with an empty state for `unconfigured`/`error` and a skeleton for `loading` (`WeatherCard.tsx` l.66–90): its alert list exists only when a forecast is loaded.
- **Charts** (`components/ui/charts/`): `Sparkline` (values only, no gaps, no axis), `BarChart`, `Meter`, `KeyFigures`, `scale.ts` (`niceScale`, `useElementWidth`, `SERIES_*`). Plain SVG, no chart library.
- **Formatting** (`lib/format.ts`, `hooks/useFormat`): `formatTemperature`, `formatVolume`, `formatLength`, `formatPercent`, `formatNumber`, `formatTime`; `lib/units.ts` converts metric storage to imperial display. No flow or rain-depth formatter yet.
- **Locales**: de (default), en, es, fr, sv, checked by `src/test/i18n.test.ts`.
- **E2E** (`e2e/`, Playwright against `npm run preview`, no backend): specs seed `localStorage` and stub network with `page.route`.

## 1. Goals and non-goals

### Goals
1. The Docker backend **collects sensor readings** from Home Assistant (WebSocket API, long-lived token) and, from PR 4, from an MQTT broker (Home Assistant MQTT discovery as published by ESPHome and Zigbee2MQTT, plain topics with a manual mapping).
2. Readings are stored compactly in SQLite with **downsampling and retention**, within a measured size budget.
3. The user **accepts** sensors in the app (no curl) and **assigns** them to a bed, a site object (greenhouse) or a whole garden.
4. Readings show up where they matter: the bed (planner panel, map), the weather page, the water page, with sparklines and a detail chart.
5. **Alerts on "Heute"**: dry soil per bed, measured frost in a greenhouse, irrigation ran / failed, sensor silent; each can become a task.
6. Invisible and request-free in the static Pages build, in the store apps without a backend URL, and against an older backend.

### Non-goals (Phase 7)
- **Controlling anything.** No MQTT publish, no Home Assistant service calls (§11.4, Q1).
- Push notifications and therefore quiet hours (§10.6, Q2).
- ESPHome's native API directly; ESPHome is reached through Home Assistant or MQTT.
- Readings in the Zustand store, the sync snapshot or the JSON backup (Q5).
- Streaming to the browser (SSE); polling is enough (§9.4).
- Illuminance and conductivity (Mi Flora and others report them; no view or alert uses them yet, Q9). Rain detectors (binary wet/dry).
- Assignment history, history backfill from Home Assistant, sensor positions as site objects (Q3, Q10).

## 2. Decisions at a glance

| Question | Decision |
|---|---|
| Where it runs | Backend only, an `IotService` started by `index.ts`, passed to `createApp({ iot })`. Without `HA_URL` and `MQTT_URL` nothing starts; `GET /api/sensors` answers `{ sources: [], sensors: [], limits }`. |
| First source | **Home Assistant WebSocket** with Node's global `WebSocket` (no dependency): `auth`, `subscribe_entities` for accepted entities, `get_states` **only on demand** (at connect and while Settings → Sensors is open). |
| Second source (PR 4) | **mqtt.js** v5, loaded by `await import("mqtt")` only when `MQTT_URL` is set, behind a `MqttTransport` interface without `publish`. HA MQTT discovery incl. device discovery, a safe `value_template` subset, plain topics. |
| Consent | Found sensors start **`pending`** (value shown, nothing stored). Accept → recorded. |
| Kinds | `soil_moisture`, `temperature` (+ medium air/soil/water), `humidity`, `rain`, `rain_rate`, `battery`, `water_volume`, `water_flow`, `valve`. |
| Units | Stored in canonical metric units; unknown units refused. Display through `useFormat` (new `formatRain`, `formatFlow`). |
| Storage | `sensors`, `readings_raw` (14 days, written on change + 15-min heartbeat), `readings_hourly` (3 years, **time-weighted** with carry-forward), later `sensor_assignments`, `irrigation_runs`. `WITHOUT ROWID`, batched writes every 10 s. `synchronous = NORMAL`, `PRAGMA user_version` steps per PR. |
| Days | Aggregated at query time from hourly rows in the client's IANA zone (exact for whole-hour offsets, approximated to the hour for :30/:45 zones). |
| Counters | Reset only when a value drops below 50 % of the previous one; smaller drops are jitter. The baseline is persisted in the flush transaction. Rain without a `total`/`total_increasing` state class needs the user's choice. |
| Silent sensors | Computed on the **server** (`lastSeenAt`, `expectedIntervalS` persisted, `silent`, `staleAfter` in `SensorDto`). HA sensors are on-change by default; drifting kinds are silent after 36 h without a message. Stale values never drive an alert. |
| Assignments | Backend DB, **one current row per sensor**. Unknown garden/bed ids (not yet pushed) are accepted with `orphaned_at` and cleared by the next sync. |
| Alerts | Client-side, pure `lib/sensorAlerts.ts`, stateless hysteresis, shown in a forecast-independent `SensorCard`. Measured greenhouse frost is **folded into** the forecast card of the same bed only when that card renders, never suppressing it. "Not today" for sensor **and** weather alerts. |
| API | `GET /api/sensors`, `GET /api/sensors/readings`, `PATCH /api/sensors/:id`, `POST /api/sensors/purge`, later assignment, manual topic and runs routes. `GARDENER_TOKEN`, shared limiter, `{ error, code }`. |
| Security | Secrets only in env (`*_FILE` for Docker secrets). Read-only by construction. Payload and string length caps at ingest, one global ingest rate limit. |

## 3. Sensor kinds and normalization

### 3.1 Kinds

```ts
// backend/src/iot/types.ts and src/types/sensor.ts (same literal unions; parity test §15)
export type SensorKind =
  | "soil_moisture"   // %, the sensor's own 0–100 scale
  | "temperature"     // °C; medium says where
  | "humidity"        // % relative humidity
  | "rain"            // mm; counter or amount per message (value mode chosen, §3.3)
  | "rain_rate"       // mm/h
  | "battery"         // %
  | "water_volume"    // l; counter of a water meter
  | "water_flow"      // l/min
  | "valve";          // 0 = closed, 1 = open

export type SensorMedium = "air" | "soil" | "water";
export type SensorValueMode = "gauge" | "counter" | "amount";
// gauge: a level, time-weighted means. counter: total since a reset, hourly rows hold deltas.
// amount: each message is a quantity that fell since the previous one (summed per hour).
```

`medium` is set by the user, suggested from the name (`/soil|boden|sol|suelo|jord/i` → soil).

### 3.2 Canonical units and accepted input units

| Kind | Stored | Accepted unit (converted on ingest) | Physical range (else dropped) |
|---|---|---|---|
| soil_moisture, humidity, battery | % | `%` | 0 … 100 |
| temperature | °C | `°C`, `°F`, `K` (also `C`, `F`, `ºC`) | −60 … 90 |
| rain | mm | `mm`, `cm`, `in` | 0 … 10⁶ (counter) / 0 … 500 (amount) |
| rain_rate | mm/h | `mm/h`, `in/h` | 0 … 500 |
| water_volume | l | `L`, `l`, `mL`, `m³`, `gal` (US), `ft³` | 0 … 10⁹ |
| water_flow | l/min | `L/min`, `L/h`, `m³/h`, `gal/min` | 0 … 1,000 |
| valve | 0/1 | HA states `open/closed/opening/closing`, `on/off`; MQTT payloads per §4.6 | – |

- A sensor with an unknown unit stays `pending` with `problem: "unit"` until the user picks a unit from the kind's list.
- `unavailable`, `unknown`, `nan`, `None`, empty payloads are **gaps**, never zero; `unavailable` also sets `available: false`.
- Values are rounded on ingest (0.1 % / 0.01 °C / 0.1 mm / 0.01 l) so the change detection in §5.3 is stable.

### 3.3 Value mode of rain and water

- HA `state_class: total_increasing` or `total` → `counter`. Water meters (`device_class: water` / `volume`) without a state class → `counter` (a meter only goes up).
- Rain (`precipitation`) **without** `total`/`total_increasing` is ambiguous: a daily total that resets at midnight, a per-event amount, or a "last hour" measurement. It gets `problem: "value_mode"` and the accept dialog asks: "Total that resets (e.g. daily)" → `counter`, "Amount per message" → `amount`. A daily-reset total is a counter whose reset the rule in §5.3 detects (a drop to 0 is below 50 %).

### 3.4 Display (client)

- `f.formatTemperature`; new `formatFlow(lPerMin)` (l/min ↔ gal/min) and `formatRain(mm)` (mm ↔ in, two decimals in imperial) in `lib/format.ts` + `createFormatter`, with `MetricUnit` gaining `"mm"` and `"lmin"` in `lib/units.ts` (`toDisplay`, `fromDisplay`, `unitSymbol`); volume `formatVolume`; percentages `formatPercent(v / 100)`.
- Tests extend `src/test/format.test.ts` and `units.test.ts`.

## 4. Sources

### 4.1 Home Assistant WebSocket (PR 1)

`backend/src/iot/homeassistant.ts`:
- `HA_URL` (`http(s)://host:8123`, converted to `ws(s)://…/api/websocket`), `HA_TOKEN` or `HA_TOKEN_FILE` (long-lived access token).
- Handshake: `auth_required` → `{type:"auth", access_token}` → `auth_ok`. `auth_invalid` → `state: "auth_failed"`, retry after 5 minutes.
- **Subscriptions**: `subscribe_entities` with `entity_ids` = the **accepted** entities only, re-issued (unsubscribe + subscribe) when that set changes. Pending entities are not subscribed.
- **Discovery on demand**: `get_states` once after connect, then only while Settings → Sensors is open: the client calls `GET /api/sensors?discover=1` when the section mounts and every 60 s while it stays open; the service runs `get_states` at most once per 30 s and refreshes the in-memory candidate list (values included, so pending rows show a current value). A large HA instance is parsed a few times per settings visit, not periodically forever.
- Relevance (`backend/src/iot/classify.ts`, shared with MQTT discovery in PR 4): domains `sensor`, `valve`, `switch`; `sensor` with `device_class` ∈ {`moisture`, `temperature`, `humidity`, `precipitation`, `precipitation_intensity`, `battery`, `water`, `volume`, `volume_flow_rate`}, or without a device class but with `%` and a name matching `/soil|moist|feucht|humed|humid|fukt/i` (candidate with `suggestedKind`); `valve` always; `switch` only when its name matches `/valve|irrigation|sprinkler|ventil|bewässer|riego|arros|bevattn/i`. Battery entities of the same device are linked to the main sensor. At most **2,000** candidates are kept; the status reports when more were skipped.
- **Initial snapshot**: the first `subscribe_entities` event (`a`, all subscribed entities with their current state) updates `latest` only. It is written as a reading only when its `lu` (last updated) is **newer than the last stored `ts`** of that sensor, with that time; otherwise a reconnect would add a duplicate point at the reconnect time. Later `c` (change) events are readings with `lu` as their time, clamped to [max(`accepted_at`, service start, now − 1 h), now + 1 min] (the lower bound corrected in PR 1: a time before the accept or before the process started would write a reading for a period nobody recorded).
- **Seen vs changed: HA sensors are on-change by default** (`reports_unchanged = 0`). HA sends an update only when the state or attributes change; an unchanged report fires HA's `state_reported` event, which `subscribe_entities` most likely does **not** stream (it diffs states for the frontend). So the default is on-change, with the carry-forward limit (§5.3) and the silent rule (§10.2) for on-change sensors. A branch that used a reported time (`lr`, `last_reported`, 2024.3+) to set `reports_unchanged = 1` was to be verified in PR 1. **Verified against the HA source (2027.1, `homeassistant/components/websocket_api/commands.py` and `homeassistant/core.py` `_as_compressed_state`): not sent.** `subscribe_entities` listens to `state_changed` only; the compressed state carries `s`, `a`, `c`, `lc` and `lu` (`lu` left out when it equals `lc`), never `lr`. The branch is not built; HA sensors stay on-change.
- **Allowed outgoing message types**: `auth`, `get_states`, `subscribe_entities`, `unsubscribe_events`, `ping`. A test asserts nothing else is ever sent.
- **Message size**: Node's global `WebSocket` (undici) has no option to cap an incoming message before it is buffered. The client checks the size of every message and drops (and logs) anything over **16 MB** before `JSON.parse`; a `get_states` answer of a big instance (thousands of entities) stays well below that. The check bounds parsing, not memory: HA is a peer the admin configured.
- HA has no read-only tokens. The README recommends a **dedicated non-admin HA user** and states that the token can control the HA instance if it leaks; it lives only in the backend env.
- Reconnect: 1, 2, 4 … 60 s with ±20 % jitter, reset after 5 minutes connected; after a reconnect the subscriptions are issued again.

### 4.2 Configuration (env)

| Variable | Default | PR | Meaning |
|---|---|---|---|
| `HA_URL`, `HA_TOKEN` / `HA_TOKEN_FILE` | – | 1 | Home Assistant source. Use an IP or a DNS name; `*.local` (mDNS) does not resolve inside a container by default. |
| `IOT_RAW_DAYS` / `IOT_HOURLY_DAYS` | `14` / `1095` | 1 | Retention, bounded 1–90 and 30–3,650. |
| `IOT_MAX_SENSORS` | `100` | 1 | Accepted sensors at most. |
| `MQTT_URL` | – | 4 | `mqtt(s)://`, `ws(s)://`. A URL with userinfo is refused at start. |
| `MQTT_USERNAME`, `MQTT_PASSWORD` / `MQTT_PASSWORD_FILE` | – | 4 | Broker credentials; both password forms set is an error. |
| `MQTT_CLIENT_ID` | `gardener-<hex>` (stored in `kv`) | 4 | Client id. |
| `MQTT_CA_FILE`, `MQTT_CERT_FILE`, `MQTT_KEY_FILE`, `MQTT_TLS_INSECURE` | –, `false` | 4 | TLS. |
| `MQTT_PROTOCOL` | `4` | 4 | `4` (3.1.1) or `5`. |
| `MQTT_DISCOVERY` / `MQTT_DISCOVERY_PREFIX` | `true` / `homeassistant` | 4 | HA MQTT discovery. |
| `MQTT_TOPICS` | – | 4 | Allowlist for manual topics and, when set, for discovered state topics. |

`backend/src/iot/config.ts` `parseIotConfig(env)` validates with Zod and throws a message naming the variable (like `parseTrustProxy`); a secret's value never appears in a message.

### 4.3 MQTT client: mqtt.js (PR 4), decided

- **mqtt.js v5**: the standard Node client, MIT, pure JavaScript (no native build), MQTT 3.1.1 and 5, TLS, WebSockets. Cost: about two dozen transitive packages; the PR lists `npm ls --omit=dev` before/after and runs `npm audit --audit-level=high` (CI does for `backend/`). Rejected: our own client on `mqtt-packet` (keep-alive, QoS 1, TLS, reconnect become our code) and an embedded broker.
- `backend/src/iot/mqtt.ts` defines `MqttTransport { subscribe, unsubscribe, onMessage(topic, payload, retained), onStatus, close }` with **no `publish`**; a test greps `iot/` for `.publish(`. Only the adapter imports `mqtt`, lazily.
- Options: `clean: true` (no backlog replay after downtime), `keepalive: 60`, `reconnectPeriod: 0` (own backoff as §4.1; CONNACK "bad credentials"/"not authorized" → 5 minutes, `auth_failed`), `connectTimeout: 15 s`.
- **Resubscribe on every `connect`**: with a clean session the broker forgets subscriptions, so the full filter set is subscribed again after each (re)connect.
- Subscription options: QoS 1 for discovery, QoS 0 for states; with MQTT 5 `rap: false` (retain-as-published off) and `rh: 0` (send retained on subscribe), so the retain flag means "replayed on subscribe" in both protocol versions (3.1.1 clears it on live forwards by spec). Retained state messages update `latest` but are never readings (their time is unknown).

### 4.4 Topics and the allowlist (PR 4)

Gardener never subscribes to `#`. It subscribes to the discovery filters (`<prefix>/+/+/config`, `<prefix>/+/+/+/config`; device discovery's `<prefix>/device/+/config` is already covered by the first), the state and availability topics of **accepted** entities, the state topics of pending entities only while Settings → Sensors is open (same on-demand signal as §4.1, at most 500), and manual topics matching `MQTT_TOPICS`. A state topic from a discovery config is used only if it has no wildcard, is ≤ 256 bytes, and matches `MQTT_TOPICS` when that is set; availability topics follow the same rule (one outside the allowlist is dropped, the entity stays).

### 4.5 Plain topics (PR 4)

`POST /api/sensors` creates an accepted sensor from `{ topic, kind, medium?, unit, valuePath?, name, valueMode? }`. `valuePath` uses the path syntax of §4.6 (`a.b`, `a[0]`); absent = the payload is the number. Covers ESPHome without discovery (`<node>/sensor/<name>/state`), Tasmota (`tele/<dev>/SENSOR`, `AM2301.Temperature`) and custom code.

### 4.6 MQTT discovery details (PR 4)

`backend/src/iot/discovery.ts` `parseDiscovery(topic, payload)`, pure:
- Payload ≤ 16 KB, JSON object.
- **Abbreviations** expanded for the keys read: entity keys (`stat_t`, `dev_cla`, `unit_of_meas`, `val_tpl`, `uniq_id`, `avty_t`, `avty`, `avty_mode`, `pl_avail`, `pl_not_avail`, `pl_on`, `pl_off`, `stat_open`, `stat_clsd`, `stat_cla`, `dev`), device keys (`ids`, `name`, `mf`, `mdl`, `sw`, `cns`) and origin keys (`o`: `name`, `sw`, `url`).
- **`~` substitution**: when the config has `~`, every topic value that starts or ends with `~` gets it replaced by the `~` value (HA's rule), before the topic checks of §4.4.
- **Device discovery** (`<prefix>/device/<id>/config`, HA 2024.11+, a `cmps` map of components with shared `dev` and `o`): supported; each component is parsed like a single-entity config with the device's fields merged in; an empty payload removes all its components. Zigbee2MQTT and ESPHome are moving towards it, so ignoring it would lose devices.
- An **empty retained payload** removes the entity (`removed_at`; data kept).
- Components: `sensor`, `valve`, `switch` with the relevance rules of §4.1 (`classify.ts`). `binary_sensor` is ignored in Phase 7: rain detectors only say wet/dry (non-goal), and valves are reported as `valve` or `switch`.
- Availability: `availability` list or `availability_topic`, `payload_available`/`payload_not_available` (default `online`/`offline`), `availability_mode` `all|any|latest`.
- **`value_template` subset**, a tokenizer and a small precedence parser, never a template engine:
  - operands: `value`, `value_json` with `.key`, `['key']`, `["key"]`, `[0]` (depth ≤ 4, key ≤ 64 chars, `__proto__`/`prototype`/`constructor` refused), numeric literals;
  - filters: `float`, `float(0)`, `float(default=0)`, `int`, `int(default=0)`, `round(n)`, `default(x)` with a numeric `x`;
  - operators `*` and `/` (and unary `-`, which as in Jinja negates before a filter: `-x | float` is `(-x) | float`), parentheses;
  - **precedence as in Jinja**: a filter binds tighter than arithmetic, so `value_json.x | float * 100` is `(value_json.x | float) * 100`, and `(value | float * 0.1) | round(1)` applies `round` to the product;
  - a **missing key** is a gap (HA renders an error or an undefined value there), unless a `default` filter supplies a value; a non-numeric result is a gap;
  - anything else (`if`, `states(...)`, `is_state`, `~` string concatenation inside templates, other filters) → `problem: "template"`; the user can set a `valuePath` manually.
  - Fixtures: real configs from ESPHome, Zigbee2MQTT (`{{ value_json.soil_moisture }}`), Tasmota, Shelly, plus precedence and missing-key cases.

## 5. Storage

### 5.1 Ingest pipeline

```
HaClient / MqttTransport → IngestEvent { key, ts, raw, kind: "value" | "seen" | "snapshot" }
  → global limiter + caps (§11.3) → normalize (unit, range, rounding) → latest/lastSeen (memory; sensors row every 5 min)
  → if accepted: raw writer (change or heartbeat) + hourly accumulator (time-weighted) + counter state
  → buffer → flush every 10 s or 1,000 rows in ONE transaction (raw, hourly upserts, counter baselines, last_seen)
  → run detector (valves, PR 5)
```

All in `backend/src/iot/` (`service.ts`, `ingest.ts`, `normalize.ts`, `classify.ts`, `store.ts`, `limiter.ts`); everything except the transports takes `db` and `now`, so tests drive it without a broker or HA.

### 5.2 Schema and steps

`db.ts` keeps its `IF NOT EXISTS` block and adds numbered steps keyed by `PRAGMA user_version`:

**Step 1 (PR 1):**
```sql
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE sensors (
  sid INTEGER PRIMARY KEY,                 -- compact key for the readings tables
  id TEXT NOT NULL UNIQUE,                 -- public id: "ha-" | "mq-" | "tp-" + 16 hex of sha256(source key)
  source TEXT NOT NULL,                    -- "ha" | "mqtt" | "topic"
  source_key TEXT NOT NULL UNIQUE,         -- entity_id, "mqtt:<unique_id or config topic>", "topic:<topic>[#<path>]"
  status TEXT NOT NULL DEFAULT 'pending',  -- "pending" | "accepted" | "ignored"
  kind TEXT, medium TEXT, value_mode TEXT NOT NULL DEFAULT 'gauge',
  name TEXT NOT NULL, device_name TEXT, device_key TEXT,
  config TEXT NOT NULL,                    -- JSON: unit, mapping (topic, template/path, payloads, availability)
  overrides TEXT,                          -- JSON: user's kind/unit/path/name/value mode
  battery_sid INTEGER,
  reports_unchanged INTEGER NOT NULL,      -- set per source at insert: HA 0 (on-change, §4.1), MQTT 1 (periodic publishers), manual topics 1
  expected_interval_s INTEGER,             -- median gap between seen times, recomputed hourly and persisted (§5.3)
  last_value REAL, last_ts INTEGER, last_seen INTEGER, available INTEGER,
  counter_base REAL,                       -- last counter value (counter mode), written in the flush transaction
  problem TEXT,                            -- "unit" | "value_mode" | "template" | "range" | null
  discovered_at INTEGER NOT NULL, accepted_at INTEGER, removed_at INTEGER, ignored_at INTEGER
);

CREATE TABLE readings_raw (
  sid INTEGER NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,   -- ts: unix seconds
  PRIMARY KEY (sid, ts)
) WITHOUT ROWID;

CREATE TABLE readings_hourly (
  sid INTEGER NOT NULL, hour INTEGER NOT NULL,   -- unix seconds / 3600 (UTC)
  wsum REAL NOT NULL,      -- Σ value × seconds (gauge); Σ deltas (counter) or amounts (amount)
  secs INTEGER NOT NULL,   -- seconds of the hour covered by a known value (gauge)
  min REAL, max REAL, last REAL,
  n INTEGER NOT NULL,      -- samples received in the hour
  PRIMARY KEY (sid, hour)
) WITHOUT ROWID;
```
**Step 2 (PR 2):** `sensor_assignments` (§6). **Step 3 (PR 5):** `irrigation_runs` (§8). PR 4 (MQTT) needs no step: its mapping lives in `sensors.config`. Older databases get the steps they lack; nothing existing changes, and an older image ignores the new tables.

- **Primary keys are the indexes**: every query is "one sensor, a time range", retention deletes per sensor.
- **Pragmas**: `synchronous = NORMAL` (safe with WAL: a power cut can lose the last commit, never corrupt the file; the client re-pushes sync snapshots anyway). With `FULL`, a commit every 10 s fsyncs twice on an SD card.

### 5.3 Writing, aggregation and carry-forward

**Raw rows** (accepted sensors):
- Written when the value differs from the last written one by at least the kind's step (1 % moisture/humidity/battery, 0.2 °C, 0.1 mm, 0.1 l, 0.1 l/min, any valve change), with ≥ 10 s spacing (a change in the same second replaces the row; one 1–9 s later is held and written 10 s after the last row, unless a newer value replaces it first), or as a **heartbeat** when 15 minutes passed since the last written row and the sensor was seen meanwhile (unchanged value). The raw series is a step function: a value holds until the next row.
- **Same-second collisions**: `INSERT OR REPLACE` on `(sid, ts)`; the last value of that second wins in raw.

**Hourly rows (time-weighted, gauges)**: per sensor the accumulator keeps `cur = { value, since }`.
- On a new value at `t`, the segment `[since, t)` with `cur.value` is added: clipped to the **staleness limit**, split at hour boundaries; each part adds `value × seconds` to `wsum`, seconds to `secs`, and `value` to min/max of its hour. Then the new value enters min/max/last of its own hour and `n` counts it.
- **Staleness limit**: for sensors that report unchanged values (MQTT periodic publishers): `max(3 × expected_interval_s, 1 h)`; for on-change sensors (Home Assistant by default): 24 h while `available`. A value is not carried past it; the rest is uncovered (a gap). The 1 h floor only bounds how long a value is *drawn*; alerts use their own, longer floor (2 h, §10.2), so a sensor that publishes every 20 minutes and misses a few messages shows a gap in the chart before it is called silent.
- The maintenance tick shortly after every full hour carries each `cur` up to the boundary (within the limit) and advances `since`, so closed hours are complete for a sensor that did not change. A `seen` event without a new value extends nothing by itself; it only keeps the sensor inside its staleness limit (its `lastSeen` moves).
- Same-second samples add a 0-second segment: they count for min/max (so an hourly min/max can name a value raw replaced), never for the mean. This is the documented rule.
- **Restart**: `cur` is restored from the last raw row with `since = start time`; downtime is never carried (it is a gap).
- **First reading after accept**: accepting starts the accumulator at `accepted_at` (`cur` unset, nothing before it is carried or written). The first reading's time is `max(lu, accepted_at)`, so the latest value of a sensor that last changed three days before accept is written at the accept time and never backdated into hours before the user's consent.
- **`expected_interval_s`** (the median gap between seen times over 24 h, needed by the staleness limit and the silent rule) is recomputed by the hourly tick and **persisted on the sensor row**, so a restart keeps the verdicts. The fallback applies only to sensors that **report unchanged values** and have no interval yet (accepted less than a day ago): 1 h staleness limit and no interval-based silent verdict for their first 24 h. On-change sensors need no interval: their rules (24 h staleness, 36 h / 7 days / unavailable for over 1 h, §10.2) apply from the moment of accept.
- **Purge** (§7.2) also resets the in-memory state of the purged sensors in the same call: the accumulator (`cur` restarts at the purge time), buffered unflushed rows, `counter_base` (the next value only sets the base), and an open irrigation run (PR 5) is dropped. Otherwise the next flush would write a segment or delta that reaches back before the purge.
- Query: hourly mean = `wsum / secs`; a bucket with `secs = 0` is a gap; the response carries the coverage so the chart can show thin hours. For raw series the response starts with the last value before `from` when it is within the staleness limit, so a flat sensor is not drawn as empty.

**Counters**: per sensor `counter_base` = last counter value.
- `delta = value − base` when `value ≥ base`. When `value < base`: if `value < 0.5 × base` it is a **reset** and `delta = value`; otherwise it is **jitter** (a meter or HA rounding going back slightly): `delta = 0` and `base` stays at the higher value.
- `base` is written to `sensors.counter_base` **in the same flush transaction** as the hourly delta, so a restart neither loses nor double-counts a delta. The first value after accept only sets the base.
- Deltas go into the hour in which the new value arrives. `amount` mode sums values per hour.

**Batching**: a flush of ≤ 1,000 rows plus upserts in one prepared-statement transaction takes milliseconds on a Raspberry Pi 4. Hourly upsert (SQLite's two-argument `min`/`max` return NULL when either side is NULL, and a counter row or a carry-only segment can bring NULL min/max, hence both `coalesce`s): `INSERT … ON CONFLICT(sid, hour) DO UPDATE SET wsum = wsum + excluded.wsum, secs = secs + excluded.secs, min = min(coalesce(min, excluded.min), coalesce(excluded.min, min)), max = max(coalesce(max, excluded.max), coalesce(excluded.max, max)), last = coalesce(excluded.last, last), n = n + excluded.n`. On SIGTERM `index.ts` calls `await iot.stop()` (close sources, carry `cur` to now, flush) before `closeDb()`, within the existing 5 s guard. A failing flush is retried 3 times, then dropped with one log line and `storage_error` in the status.

### 5.4 Retention and size budget

- The hourly tick deletes, per sensor, raw rows older than `IOT_RAW_DAYS` and hourly rows older than `IOT_HOURLY_DAYS`, in chunks of 5,000 rows per statement. Ignored sensors keep their readings for 7 days (an accidental "Ignore" is reversible), then lose them; **purge** (§7.2) deletes at once.
- Estimate per accepted sensor (SQLite `WITHOUT ROWID`, integers in 1–4 bytes, reals in 8, pages ~75 % full):

| | Rows | ≈ bytes/row | Typical (a few changes per hour + 15-min heartbeat ⇒ ~110 rows/day) | Worst (changes every minute) |
|---|---|---|---|---|
| raw, 14 days | 1,540 … 20,160 | ≈ 28 | 0.04 MB | 0.6 MB |
| hourly, 3 years | 26,280 | ≈ 65 | 1.7 MB | 1.7 MB |
| **per sensor** | | | **≈ 1.8 MB** | **≈ 2.3 MB** |

A typical garden (6 soil sensors, a weather station with 3 values, a valve, a flow meter ≈ 11 sensors): ≈ 20 MB after three years; at `IOT_MAX_SENSORS` = 100: ≈ 230 MB worst case. The hourly table dominates, so `IOT_HOURLY_DAYS` is the lever.
- **Test** (`backend/src/iot/store.test.ts`): a **temp file database** (not `:memory:`), a fake clock writing 15 days of minute data (worst) and of typical data for 3 sensors plus 3 years of hourly rows; after retention and `wal_checkpoint(TRUNCATE)` it asserts row counts and `page_count × page_size` ≤ the budget × 1.25.

## 6. Assignments (PR 2)

### 6.1 Backend DB, not the synced garden state, decided

| | Backend DB | Synced garden state |
|---|---|---|
| Without a backend | Does not exist (has no meaning there) | Dead data in the Pages build and backups |
| Merge semantics | None | New field in `mergeGarden` / `normalizeGardens`, export, size budget |
| Server-side derivations (runs per bed) | Possible | Server would parse snapshots |
| Bed deleted | Detected from the pushed snapshot | Same object |

### 6.2 Table and rules

```sql
-- step 2
CREATE TABLE sensor_assignments (
  sid INTEGER PRIMARY KEY,                       -- one current assignment per sensor
  garden_id TEXT NOT NULL, bed_id TEXT, site_object_id TEXT,
  assigned_at INTEGER NOT NULL,                  -- the bed view shows the sensor's series from here on
  dry_below_pct REAL,
  orphaned_at INTEGER
);
```

- Target is exactly one of `{ gardenId }`, `{ gardenId, bedId }`, `{ gardenId, siteObjectId }`. Re-assigning replaces the row and resets `assigned_at`; no history (readings belong to the sensor; the bed view starts at `assigned_at`).
- **Fresh beds, decided: accept unknown ids as orphans.** A bed created a second ago exists only on the device until the debounced push. The server checks the ids against the latest snapshot; an unknown garden/bed/site object is **stored with `orphaned_at = now`**, and the next `POST /api/sync` clears it when the target is present. The alternative (the client flushes a pending push before assigning) couples the assignment to sync state: it fails while sync is paused (401, a pull not finished, a both-changed merge) and adds a cross-module dependency for a case the orphan rule already handles. Ids are validated by form only (`^[\w-]{1,64}$`).
- After each `POST /api/sync` (same transaction as `touchMedia`): assignments whose target is missing get `orphaned_at = now` (if not set), present ones get `orphaned_at = NULL`; orphans older than 30 days are deleted. The client shows an assignment whenever the target exists **locally**, so a fresh bed shows its sensor at once and a deleted bed hides it at once.
- `dry_below_pct` is the optional override for soil moisture (§10.2).
- Ignoring a sensor keeps its assignment (ignoring is reversible, like its readings for 7 days); the bed shows accepted sensors only. Purge keeps it too.

## 7. API

All routes under `/api/sensors`, mounted when `opts.iot` is given; without it `GET /api/sensors` answers `200 { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } }`, so the client tells "backend without IoT" from "older backend" (404). Behind the shared limiter and `createAuth`. Zod `.strict()` bodies with string caps (names ≤ 100, topics ≤ 256, paths ≤ 128). Errors are `{ error: string, code: string }` (`code` is new and stable; existing routes keep `{ error }`).

### 7.1 Types (`src/types/sensor.ts` and `backend/src/iot/types.ts`)

```ts
export interface SourceStatus {
  kind: "ha" | "mqtt";
  state: "connecting" | "connected" | "backoff" | "auth_failed" | "error";
  since: string;              // ISO
  detail?: string;            // fixed key ("tls", "dns", "refused", "too_many_entities", "storage_error"), never a raw error text
  dropped?: number;           // messages of this source dropped by the ingest limit in the last hour
  skipped?: number;           // candidates over the 2,000 cap (PR 1)
  topics?: string[];          // MQTT only: the MQTT_TOPICS filters (PR 4)
}

export interface SensorDto {
  id: string;                 // ^(ha|mq|tp)-[0-9a-f]{16}$
  source: "ha" | "mqtt" | "topic";
  status: "pending" | "accepted" | "ignored";
  kind: SensorKind | null;
  suggestedKind?: SensorKind;
  medium?: SensorMedium;
  valueMode: SensorValueMode;
  name: string;
  device?: { name: string; key: string };
  origin: string;             // entity id or state topic
  unit: string;               // canonical unit (§3.2)
  latest?: { value: number; at: string; retained?: true };  // retained: an MQTT replay, time unknown (PR 4)
  lastSeenAt?: string;        // last message of any kind (for on-change HA sensors: the last change)
  staleAfter?: string;        // latest + staleness limit (§5.3): past it the value is shown with its age and ignored by alerts
  expectedIntervalS?: number; // persisted median gap between seen times (§5.3); absent until known
  reportsUnchanged: boolean;
  available?: boolean;
  silent: boolean;            // server-side rule, §10.2
  battery?: { value: number; at: string };
  problem?: "unit" | "value_mode" | "template" | "range";
  assignment?: AssignmentDto;
  removed?: boolean;
}

export interface AssignmentDto {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  assignedAt: string;
  dryBelowPct?: number;
  orphaned?: boolean;
}

export type Resolution = "raw" | "hour" | "day";
export interface SeriesDto {
  id: string;
  resolution: Resolution;
  valueMode: SensorValueMode;
  /** raw: [t, value] (step function; the first point may be the last value before `from`, §5.3).
   *  hour/day gauge: [t, mean, min, max, coverage 0..1]. hour/day counter/amount: [t, sum].
   *  t = ISO bucket start; gaps are absent buckets. */
  points: readonly (readonly (string | number)[])[];
}
```

### 7.2 Routes

| Route | PR | Request | Response | Errors |
|---|---|---|---|---|
| `GET /api/sensors` | 1 | `?status=pending,accepted` (default all but `ignored`), `?discover=1` (§4.1; a GET with a side effect: it may trigger a `get_states` refresh, throttled to once per 30 s across all clients, so repeating it costs nothing; the answer carries the candidates of the last refresh) | `{ sources, sensors, limits: { maxSensors, accepted } }` | – |
| `GET /api/sensors/readings` | 1 | `?ids=a,b` (≤ 20) `&from&to` (ISO) `&resolution=raw\|hour\|day\|auto` `&tz=Europe/Berlin` (defaults: the last 24 h, `auto`, `UTC`) | `{ series: SeriesDto[] }` | 400 `bad_range` (from ≥ to, > 3 years), 400 `bad_tz`, 400 `too_many_points` (explicit `raw`/`hour`/`day` over 20,000 points in total), 404 `unknown_sensor` |
| `PATCH /api/sensors/:id` | 1 | `{ status?, kind?, medium?, unit?, valueMode?, name?, valuePath? (PR 4) }` | `SensorDto` | 400 `invalid`, 404 `not_found`, 409 `limit` (past `IOT_MAX_SENSORS`), 409 `locked` (kind, unit or value mode changed on an accepted sensor; ignore it first, PR 1), 422 `unit`, 422 `unresolved` (accept while `problem` is set and not resolved in the same request) |
| `POST /api/sensors/purge` | 1 | `{ ids: string[] }` (≤ 200) or `{ all: true }` | `{ deletedReadings: number }`; raw and hourly rows (and runs from PR 5) deleted **immediately** in one transaction; the in-memory accumulator, buffer, counter base and open run of those sensors are reset in the same call (§5.3); sensors and their status stay | 400, 404 `not_found` (an unknown id) |
| `PUT /api/sensors/:id/assignment` | 2 | `{ gardenId, bedId?, siteObjectId?, dryBelowPct? }` | `AssignmentDto` (`orphaned: true` for a target not yet synced) | 400 `invalid` (none or two targets, bad id form, `dryBelowPct` outside 1–99 or on a non-moisture sensor), 404 `not_found`, 409 `not_accepted` (a pending or ignored sensor) |
| `DELETE /api/sensors/:id/assignment` | 2 | – | 204, also when there was none (idempotent) | 400 `invalid` (id form), 404 `not_found` (unknown sensor) |
| `POST /api/sensors` | 4 | `{ topic, kind, unit, name, medium?, valuePath?, valueMode? }` | `201 SensorDto` | 400, 403 `topic_not_allowed`, 409 `exists`, 409 `limit`, 503 `no_mqtt` |
| `DELETE /api/sensors/:id` | 4 | – | 204; a manual sensor is deleted with its readings, a discovered one becomes `ignored` with its readings purged | 404 |
| `GET /api/sensors/runs` | 5 | `?from&to` (ISO; default the last 14 days, ≤ 92 days) `&gardenId?` (only runs of valves assigned in that garden) | `{ runs: IrrigationRunDto[] }`: every run **overlapping** the range, open ones with their liters so far, ≤ 2,000, newest first; `Cache-Control: no-store` | 400 `bad_range` (unparsable, from ≥ to, > 92 days), 400 `invalid` (`gardenId` form) |

- **`resolution=auto`** never fails on size: ≤ 2 days → raw (if within retention), ≤ 92 days → hour, else day; when the chosen level would exceed 20,000 points over all ids it **falls back to the next coarser level** (raw → hour → day). Only an explicit resolution can answer `too_many_points`.
- `day` buckets come from hourly rows grouped by local day in `tz` (validated against `Intl.supportedValuesOf("timeZone")`), in JS over ≤ 3 × 8,760 rows per sensor. DST days have 23/25 hours, correctly. In zones with a :30 or :45 offset (India, Nepal, parts of Australia) an hourly row is assigned to the day of its **start**, so the day boundary is off by up to 45 minutes; documented and accepted (Q8).
- The sensor list carries `latest` for every sensor: Heute and the bed panel need one request for current values.
- **Rate limits**: the shared 100/min is enough for the client (§9.4); `GET /api/sensors/readings` and `POST /api/sensors/purge` get an extra limiter (30/min) as the expensive requests.

## 8. Irrigation runs (PR 5)

`backend/src/iot/runs.ts`, a pure state machine fed by accepted `valve` sensors, with `water_flow` / `water_volume` sensors of the **same assignment target or device** as optional companions:

```sql
-- step 3
CREATE TABLE irrigation_runs (
  sid INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER,
  liters REAL, outcome TEXT NOT NULL,       -- "running" | "ok" | "no_flow" | "too_long" | "offline"
  PRIMARY KEY (sid, started)
) WITHOUT ROWID;
```

```ts
export interface IrrigationRunDto {
  sensorId: string;
  started: string;
  ended?: string;
  liters?: number;
  outcome: "running" | "ok" | "no_flow" | "too_long" | "offline";
}
```

- A run starts at an **observed live** valve `0 → 1` and ends at `1 → 0` (details and what never starts a run: §17 PR 5). `liters` = the volume counter's delta over the run (§5.3 rules), plus the meter's first report within 2 minutes after the end, else the flow integrated over its step function, else null.
- Outcomes: `ok`; `no_flow` when a flow companion stays < 0.1 l/min for the first 3 minutes of an open valve; `too_long` after 4 hours open (shown as running + too long; the first problem stays the outcome); `offline` when the valve becomes unavailable, unknown, removed or silent during a run, or is ignored.
- Written with the flush (in its transaction) while running and at the end; a restart mid-run restores the open run from the last raw valve row.
- Water page: each finished run is a suggestion "42 l erfassen"; one tap adds a `WaterEntry` with `method: "drip"`, `liters`, `duration` (minutes), the run's day and the new optional `irrigationRunId` (`<sensorId>@<started>`), with undo; without an amount, or when the valve waters no bed of this device, the water dialog opens prefilled instead. Once an entry with that id exists the row says "Erfasst" (the suggestion is gone, the run stays in the list).

## 9. Frontend

### 9.1 Availability and the client module (PR 1)

- `src/lib/sensors.ts`: the API client (`fetchSensors`, `fetchReadings`, `patchSensor`, `purgeReadings`, later `assignSensor`) on `backendFetch`, a small cache store (`useSyncExternalStore`, like `backendFetch.ts`) and pure helpers (`sensorsForBed`, `latestFor`).
- `useSensorsAvailable()`: true only when `backendUrl` is set, `!isBackendAuthBlocked(backendUrl)`, and the last `GET /api/sensors` answered 200 with at least one source or sensor. A 404 is remembered per URL for the session. The same-origin probe is **not** used (consistent with #153). The Pages build and the store apps without a backend URL send no request and render nothing.
- Nothing about sensors goes into the Zustand store except the fields of §13.

### 9.2 Settings → "Sensors"

**PR 1 (minimal, so the feature is usable without curl):** a `Section id="settings-sensors"` after `settings-sync`, shown when `useSensorsAvailable()`:
- source status chips ("Home Assistant connected", "Home Assistant: token rejected") from the fixed `detail` keys;
- lists "New" (pending) and "In use" (accepted), a collapsed "Ignored"; rows by device with name, origin (truncated, full in `title`), kind icon, current value with relative time, battery, problem chip;
- **Use** opens a small dialog (`ui/Modal`) for what the server cannot decide: kind if unclassified, medium for temperature, unit for `problem: "unit"`, value mode for `problem: "value_mode"`; **Ignore**; a `Menu` with *Rename* and *Delete data on the server* (purge, confirmed);
- "Delete all sensor data on the server" (confirm, `POST /api/sensors/purge { all: true }`);
- while the section is open it polls `GET /api/sensors?discover=1` every 60 s.

**PR 2:** the assignment step in the same dialog (garden → "Whole garden" / beds / site objects of kind `greenhouse` or `water`), reachable from the bed panel too. **PR 3:** the dry threshold field with the crop-based suggestion as placeholder ("From the crops: 35 %"). **PR 4:** "Add topic" (only when `MQTT_TOPICS` is set) and *JSON path* for `problem: "template"`; no live preview of raw payloads (it would echo broker content before validation).

### 9.3 Where readings appear

- **Bed panel** (PR 2; `planner/BedOverviewCard.tsx` and the planner's bed panel in `GardenPlanner.tsx` / mobile sheet): `BedSensorStrip` with a chip per kind (moisture as `Meter` against the threshold, soil temperature, battery warning) that always shows the value's **age** ("vor 3 Std.") and greys out past `staleAfter`, a 7-day `Sparkline`, and "Assign sensor". Several moisture sensors show the **minimum** of their fresh values (the driest spot decides; a stale value only when none is fresh) with "2 sensors". `Sparkline` gains gaps (`values: (number | null)[]`, path split at `null`), backwards compatible.
- **Detail chart** (PR 6): `ui/charts/LineChart.tsx`, SVG on `scale.ts`: mean line with min–max band (hour/day), step line for raw, dashed threshold, gaps, thin-coverage hours lighter, time axis via `formatTime` / `formatDate`, range `SegmentedControl` (24 h / 7 d / 30 d / 1 y, `resolution=auto`), "Show as table" with a real `<table>`.
- **Weather page** (PR 6): "Measured in the garden" for garden-level sensors (air temperature and humidity with 24 h min/max, rain today and over 7 days next to the forecast's `precipitation`). `generateWateringAdvice` takes an optional `measuredRainMm24h`; ≥ 5 mm replaces "rain expected" with "x mm fell".
- **Water page** (PR 5): "Automatische Bewässerung" card with the runs of 14 days and the log suggestion (§8), above the log and also before the first entry.
- **Bed panel, valves** (PR 5): the valve chip of `BedSensorStrip` shows the latest run ("Bewässerung läuft seit 06:10 · 12 l", "Letzte Bewässerung heute, 06:10 · 25 Min. · 42 l") and a failed run's problem as a badge; the compact strip shows none.
- **Property map** (PR 6): a badge per bed or site object with sensors on the editor map (`SiteCanvas`) and in Heute's site plan (value + kind icon, the alert's tone and triangle with an open warning), derived from assignments; hidden at the zoom where bed labels hide unless it carries an alert. Garden-level sensors in a corner legend.

### 9.4 Polling and performance

- `GET /api/sensors` every 60 s while the document is visible and at least one consumer is mounted (reference-counted); at once on mount when the cache is older than 60 s. Series cached per `(ids, range, resolution)` for 5 minutes. Heute asks for the 24 h hourly series of all assigned moisture and greenhouse temperature sensors in **one** request.
- Budget ≤ 3 requests per minute per open device. A 401 pauses polling until the token changes (like sync); network errors keep the last data ("as of 12:04") and back off to 5 minutes.
- `BedSensorStrip` and badges are `memo` components with `useShallow` selectors; point conversion in `useMemo`.

### 9.5 i18n, a11y, mobile

- Keys under `sensors.*` and `alerts.sensor*` in all five locales; plurals via `count`; units from the formatters, never in strings.
- Glossary: "Bodenfeuchte / soil moisture / humedad del suelo / humidité du sol / markfuktighet"; "Sensor / sensor / sensor / capteur / sensor"; "Bewässerung / irrigation / riego / arrosage / bevattning".
- Sparklines and badges carry an `aria-label` summary ("Bodenfeuchte Beet 2: 23 %, Schwelle 35 %, vor 4 Minuten"); live values are not `aria-live`; alerts reuse the weather alert markup.
- Touch targets ≥ 44 px; dialogs are `ui/Modal` (`<dialog>`), so Android back closes them.

## 10. Alerts (PR 3; run alerts in PR 5)

### 10.1 Engine: client-side, pure, decided

`src/lib/sensorAlerts.ts` `getSensorAlerts(input, now): WeatherAlert[]`:
```ts
interface SensorAlertInput {
  sensors: SensorDto[];                  // latest, silent, assignment
  series: Map<string, SeriesDto>;        // 24 h hourly (moisture, greenhouse air temperature)
  runs?: IrrigationRunDto[];             // the cached 14 days, newest first (PR 5)
  gardens: Garden[];                     // beds, environment types, growing crops
  plants: Map<string, Plant>;            // waterNeed
  config: AlertConfig;                   // frostThresholdC, greenhouseAlerts, sensorAlerts
}
```
Why the client: Heute is rendered there, thresholds come from the plant catalog (the backend cannot import `src/`: the Docker stage copies `backend/` only), and with no push channel there is nobody to tell when no app is open. What needs continuous data is server-side: runs (§8) and the silent rule.

The result uses the existing `WeatherAlert` shape (`id`, `type`, `severity`, `titleKey`, `descriptionKey`, `titleParams`, `descriptionParams`, `date`). `WeatherAlert["type"]` gains `soil_dry`, `greenhouse_frost_measured`, `irrigation_done`, `irrigation_failed`, `sensor_silent`; `TYPE_RANK`, `ALERT_ICON` and `useAlertText` (temperatures and percentages in params formatted) extend accordingly.

### 10.2 Rules and thresholds

| Alert | Condition | Severity | Id |
|---|---|---|---|
| `soil_dry` | The bed's driest moisture sensor below its threshold (hysteresis) | warning; danger 10 points below | `sensor-dry-<bedId>` |
| `greenhouse_frost_measured` | Air temperature of a sensor on a protected bed (`PROTECTED_ENVIRONMENTS`) or a `greenhouse` site object ≤ `frostThresholdC` within the last 12 h | danger at ≤ 0 °C, else warning | `sensor-frost-<bedId or siteObjectId>` |
| `irrigation_failed` (PR 5) | A run with outcome `no_flow`, `too_long` or `offline` in the last 24 h | danger | `sensor-run-<sensorId>-<started>` |
| `irrigation_done` (PR 5) | The last `ok` run of today per valve | info | `sensor-run-<sensorId>-<day>` |
| `sensor_silent` | `SensorDto.silent` of an assigned sensor; battery ≤ 10 % as the same alert with a battery text | info | `sensor-silent-<sensorId>` |

- **Silent (server-side, in `SensorDto`)**:
  - sensors that report unchanged values: `now − lastSeenAt > max(3 × expected_interval_s, 2 h)`. The 2 h floor (above the 1 h staleness floor of §5.3) keeps a sensor with a short interval from being called silent after a brief broker or Wi-Fi hiccup; the chart already shows the gap;
  - on-change sensors whose value always drifts (`soil_moisture`, `temperature`, `humidity`, `battery`: a working sensor of these kinds changes within hours): silent after **36 h** without any message (between the 24 h staleness limit and two days, so one quiet night is not enough), or `available: false` for over 1 h. Between 24 h and 36 h, Heute already shows "no data for N h" (§10.7);
  - other on-change sensors (`valve`, counters, `rain_rate`: legitimately quiet for days): only `available: false` for over 1 h, or 7 days without any message;
  - `expected_interval_s` is persisted (§5.3); a sensor that reports unchanged values gets no interval-based verdict in its first 24 h after accept (the unavailable rule applies at once); on-change sensors use their rules from accept on.
- **Stale values never drive an alert**: a moisture or temperature value past `staleAfter` is ignored by every rule; `soil_dry` neither opens nor stays open on it. Gaps are treated by position: an **interior gap** (missing hours inside the 24 h, followed by fresh values) keeps the replay state, so an open alert stays open and a closed one stays closed across it; only a **trailing gap** (the current value is past `staleAfter`) closes an open `soil_dry`, because there is no current value to judge. The situation is then shown as "no data" (§10.7) and, later, as `sensor_silent`.
- **Default dry threshold** per bed = max over its growing crops of `{ low: 20, medium: 30, high: 40 }[waterNeed]` %; no crops → no alert. `dryBelowPct` overrides it. Capacitive sensors differ, so the default is a starting point and the bed's `Meter` shows it (calibration: Q4).
- **Hysteresis, stateless**: the engine replays the 24 h hourly `min` series plus `latest` in order; the alert opens below the threshold and closes only at ≥ threshold + 5 points (moisture) / + 2 °C (frost). Same input, same output on every device; no flapping at the threshold.
- `alerts.sensorAlerts` (new `AlertConfig` key, read as `!== false`) toggles all sensor alerts; `greenhouseAlerts` also gates measured frost.

### 10.3 Measured and forecast frost together

Measured frost does **not** suppress the forecast. A hook `useGardenAlerts(weatherStatus)` combines `useWeatherAlerts` and the sensor alerts and merges **by bed**: when a bed has both a forecast `greenhouse_cold` (`gh-cold-<bedId>`) and a `greenhouse_frost_measured`, they become **one card** keyed by the bed: the forecast's title and text plus a line "Measured: 0.8 °C at 05:10" (`descriptionParams.measured`, `measuredAt`), severity = the higher of both. A measured alert without a forecast alert, or while the forecast card shows no alerts (unconfigured, error, loading), stands alone in `SensorCard` (§10.7). Both facts stay visible, without two cards about the same greenhouse.

### 10.4 Dismissal, the same for weather and sensor alerts

- Weather alerts have no dismiss today. Sensor alerts need one, and two alert lists behaving differently on one card would confuse, so PR 3 adds **"Not today"** to both (decided): a device-local `alertsDismissed: Record<alertId, isoDay>` (in `PERSISTED_KEYS`, not in `SETTINGS_KEYS`, not exported, like `siteHintDismissed`), pruned to 7 days on write. An alert is hidden for the rest of that day.
- **Grouped and merged cards**: `groupAlerts` folds several alerts into one card ("Frost in 4 Nächten"), and §10.3 merges forecast and measured frost. Dismissing such a card stores **every member id** with today's date; the card stays hidden only while all of its current members are dismissed, so a **new member** (another frost night appears in the forecast, a measured value joins a forecast card) shows the card again. This is intended: the dismissal covered what the user saw, not what came later.
- Ids are deterministic, so a condition is one alert across reloads and devices.

### 10.5 Link to tasks

`SensorTaskButton` on `soil_dry`, modelled on `FrostTaskButton`: "Water bed X" creates `Task { type: "water", bedId, gardenId, dueDate: today, title: t("alerts.sensorWaterTask", { bed }) }`, or links to an open `water` task for that bed due today ("Watering planned"). The alert closes when moisture recovers, never by completing the task; tasks are never completed automatically. `irrigation_failed` offers "Check irrigation" as a `custom` task the same way. While a valve on the dry bed waters it, and for 2 hours after an `ok` run ended, no water task is offered (PR 5).

### 10.6 Quiet hours and notifications

In-app alerts do not interrupt, so quiet hours do not apply in Phase 7. Notifications would need the rules on the server, stored episode state, quiet hours and a channel; the recommendation is to let **Home Assistant** notify (Q2).

### 10.7 Placement on Heute

Sensor alerts must not depend on the forecast: `WeatherCard` renders no alert list while the weather is unconfigured, failing or loading (§0). So:
- **`SensorCard`** (`components/dashboard/SensorCard.tsx`, below `TodayTasks`, rendered when at least one sensor is assigned) is the **forecast-independent** home of sensor alerts: `soil_dry`, `irrigation_*`, `sensor_silent`, and a measured greenhouse frost **that is not merged** into a forecast card. Below the alerts it shows the key values per garden (driest bed with its age, greenhouse now / overnight min, rain today) and links to the bed or the weather page. An assigned moisture sensor whose value is past `staleAfter` gets a line "Bed 2: no data for 26 h" (info, not an alert, not dismissable), so the window between the closed `soil_dry` (trailing gap, 24 h) and `sensor_silent` (36 h) is never silent on Heute.
- **Merging (§10.3) happens only when the forecast card renders**: `useGardenAlerts(glance.status)` merges a measured frost into `gh-cold-<bedId>` only when the weather status is `ready` and that forecast alert exists; then `SensorCard` leaves it out, so it appears once. In every other state the measured frost stays in `SensorCard`.
- Without assignments Heute is unchanged.

## 11. Security

### 11.1 Credentials

- `HA_*` and `MQTT_*` secrets are read once in `parseIotConfig`, kept in the service closure, never stored in the database, never in a response or a log line (errors map to fixed `detail` keys; a test asserts no response or captured log contains the configured token/password).
- `MQTT_URL` with userinfo is refused. `*_FILE` variants support Docker secrets.

### 11.2 What the client can do

- Read sensors and readings, accept/ignore/rename, purge readings, assign, map a topic within `MQTT_TOPICS` (PR 4). Nothing else; nothing that reaches HA or the broker.
- Everything behind `GARDENER_TOKEN`, sent by `backendFetch` to the configured URL only. The README states that without a token anyone on the network can read sensor data (as with garden data today).

### 11.3 Payloads, strings and floods

- **Length caps at ingest** for every string from HA or a discovery config, before anything is stored or shown: names and device names ≤ 100 chars (truncated), entity ids / unique ids ≤ 255 (longer: entity skipped), units ≤ 16 (longer: `problem: "unit"`), topics ≤ 256 (longer: skipped), device keys ≤ 128 (longer: hashed); control characters stripped. The client renders them as text only.
- MQTT payloads: states > 4 KB and configs > 16 KB dropped before decoding; UTF-8 decoded with `fatal: true`; JSON only when the mapping needs `value_json`. HA messages: 16 MB cap (§4.1).
- Values must be finite and inside §3.2's range; 10 out-of-range values in a row set `problem: "range"`.
- Paths walk own properties only (`Object.hasOwn`) and refuse `__proto__`, `constructor`, `prototype`.
- **Ingest limits** (`limiter.ts`, token buckets): 200 messages/s with a burst of 1,000 per source (Home Assistant, MQTT states), and for MQTT discovery configs a bucket charged by payload bytes (at least 256 a message), 256 KiB/s with a burst of 8 MiB (a broker replays every retained config at once on connect); above a bucket messages are dropped, counted per source (`SourceStatus.dropped`) and one warning per minute is logged. One bucket per source, so a flooding broker cannot starve Home Assistant (PR 4; PR 1 had one shared bucket). MQTT topics are classified by name before any decoding, and a topic Gardener does not read takes no token. Accepted sensors are bounded by `IOT_MAX_SENSORS`, candidates by 2,000, and HA only streams accepted entities, so per-topic buckets add nothing. With `MQTT_PROTOCOL=5`, `maximumPacketSize: 65536` is requested from the broker (3.1.1 has no such option).
- A broker or HA instance others can write to can feed fake readings; Gardener cannot authenticate devices. The broker override (§14) disables anonymous access.

### 11.4 Read-only, and why irrigation control is out of scope

- No publish in the transport interface, no outgoing HA message beyond §4.1's list; both enforced by tests.
- Control could flood a garden or run a pump dry: it needs confirmation, authorization stronger than one shared token, failure handling and an audit trail. Home Assistant does this already (Q1).

### 11.5 Consistency with #153

Requests only through `backendFetch`; polling pauses on 401 like sync and media sync; no token on `/api/health`; no sensor request from the same-origin probe; a changed token restarts polling at once (`subscribeSyncToken`).

## 12. Privacy

- Readings stay on the user's server; the app sends nothing to third parties.
- Readings are not in the browser store, the native mirror or the JSON backup. "Delete all data" in the app does not touch the server (as for the sync snapshot today); Settings → Sensors offers the purge (§7.2), which deletes immediately.
- Retention defaults (14 days raw, 3 years hourly) are documented in the README.

## 13. Migration and compatibility

- **Persist version: no bump.** New optional fields: `AlertConfig.sensorAlerts?` (synced with `alerts`, read as `!== false`), `alertsDismissed` (device-local, PR 3), `WaterEntry.irrigationRunId?` (synced and exported with `waterEntries`, PR 5; an import test pins the pass-through).
- Backend database: `user_version` steps 1–3 add tables only; an older image ignores them.
- Newer app + older backend: 404 → hidden. Older app + newer backend: unaffected. Backend without IoT env: empty lists → hidden.
- Native apps with a backend URL work as for sync (CORS via `ALLOWED_ORIGINS`).
- Sync payload unchanged; `routes/sync.ts` gains the orphan update (PR 2).

## 14. Docker

Two compose overrides, so the default stays one service and `depends_on` never names a service that is not started:

`docker-compose.iot.yml` (environment only, PR 1):
```yaml
services:
  gardener:
    environment:
      # Home Assistant. Use an IP or DNS name: *.local (mDNS) does not resolve inside containers by default.
      - HA_URL=http://192.168.1.20:8123
      - HA_TOKEN_FILE=/run/secrets/ha_token
      # MQTT (PR 4), to an existing broker such as Home Assistant's Mosquitto add-on:
      # - MQTT_URL=mqtt://192.168.1.20:1883
      # - MQTT_USERNAME=gardener
      # - MQTT_PASSWORD_FILE=/run/secrets/mqtt_password
      # - MQTT_TOPICS=garden/#,tele/+/SENSOR
    secrets: [ha_token]
secrets:
  ha_token:
    file: ./secrets/ha_token
```

`docker-compose.broker.yml` (PR 4, only for users without a broker):
```yaml
services:
  gardener:
    environment:
      - MQTT_URL=mqtt://mosquitto:1883
      - MQTT_USERNAME=gardener
      - MQTT_PASSWORD_FILE=/run/secrets/mqtt_password
    secrets: [mqtt_password]
    depends_on: [mosquitto]
  mosquitto:
    image: eclipse-mosquitto:2.1.4-alpine
    volumes:
      - ./docker/mosquitto/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro
      - ./docker/mosquitto/passwd:/mosquitto/config/passwd:ro
      - mosquitto-data:/mosquitto/data
    # ports: ["1883:1883"]  # only if devices outside this project publish here
secrets:
  mqtt_password:
    file: ./secrets/mqtt_password
volumes:
  mosquitto-data:
```

`docker/mosquitto/mosquitto.conf`: `listener 1883`, `allow_anonymous false`, `password_file /mosquitto/config/passwd`, `max_packet_size 65536`, `persistence true`. The README shows `mosquitto_passwd -c`, an ACL hint (Gardener needs read on `homeassistant/#` and the device topics), the `.local` note, and the commands (`docker compose -f docker-compose.yml -f docker-compose.iot.yml up -d`; add `-f docker-compose.broker.yml` for the bundled broker). nginx needs no change.

## 15. Testing

- **Backend unit tests** (`node --test`):
  - `classify.test.ts`: device classes, name heuristics, switches by name, battery linking, 2,000 cap, string length caps (§11.3).
  - `normalize.test.ts`: every unit of §3.2, ranges, gaps, rounding, the `value_mode` problem for rain without a state class.
  - `store.test.ts`: change + heartbeat writing; **flat on-change sensor** (one value, then nothing for 5 h: hourly rows carry it with full coverage within the 24 h limit; a periodic sensor stops at its limit; a raw query starts with the carried value); **same-second collision** (raw keeps the last, hourly min/max include both, mean unaffected); **counter jitter vs reset** (1000 → 998 is jitter, delta 0, base 1000; 1000 → 3 is a reset, delta 3); **restart baseline** (close and reopen the service between two counter values: the delta is counted once, the downtime is a gap); hourly upserts against a brute-force reference; retention chunks; day buckets across DST in `Europe/Berlin` and `America/New_York` and the :30 approximation in `Asia/Kolkata`; the size budget on a **temp file database** (`page_count × page_size`, §5.4).
  - **first reading after accept** (a value last changed 3 days before accept is written at `accepted_at`, nothing earlier); **NULL-safe upsert** (a counter row and a gauge row with NULL min/max merged with a non-NULL one keep the non-NULL extremes); **purge resets the accumulator** (purge mid-hour, next value: no segment or counter delta reaches back before the purge, a buffered row from before the purge is not written); `expected_interval_s` survives a restart.
  - `silent.test.ts` (PR 1): periodic sensor silent after max(3 × interval, 2 h) and not before; HA on-change moisture sensor not silent at 30 h, silent at 36 h; on-change valve not silent after 5 quiet days, silent when `unavailable` for over 1 h; an on-change HA sensor **unavailable for over 1 h on its first day** after accept is silent (no 24 h grace for on-change rules); a periodic sensor gets no interval-based verdict in its first 24 h; verdict unchanged across a restart.
  - `limiter.test.ts`, `config.test.ts` (every variable, `*_FILE`, userinfo refused, messages never contain secrets).
  - `iot/runs.test.ts` (PR 5, pure): start/end, unknown states never start a run, a gap ends it `offline`, Home Assistant's end time, flapping merged within 60 s (never into an offline run), the daily cap, meter liters with jitter, settle, reset and rollover, an unknown meter, flow integration, `no_flow` variants, `too_long`, a restored run, silent and ignored valves, `pending`/`written`, purge. `test/runs.test.ts` (service and API): an HA run with meter liters, a snapshot never starts a run, unavailable → offline, restart mid-run (restored, ended at HA's time, downtime water counted), `restoreValve` closing rows, companions by place, purge and retention, a **retained MQTT valve state starts no run**, the route's defaults, range, garden filter and errors.
- **Home Assistant integration** (PR 1): a fake HA WebSocket server with `ws` (devDependency only) scripting `auth_required` / `auth_ok` / `auth_invalid`, `get_states`, `subscribe_entities` `a`/`c`/`r` events: new HA sensors are stored with `reports_unchanged = 0`; the **initial snapshot** is latest-only unless newer than the last stored `ts`; (the `lr` case is not tested: HA does not send it, §4.1); reconnect re-subscribes; `?discover=1` throttles `get_states` to once per 30 s; the outgoing message allowlist; a 17 MB message is dropped before parsing.
- **MQTT integration** (PR 4): **aedes** in-process (`net.createServer(aedes.handle)`) with mqtt.js: retained discovery and states (retained never recorded), `~` substitution, abbreviations incl. device keys, device discovery with `cmps` and its removal, **template precedence** fixtures (`value_json.x | float * 100`, `(value | float * 0.1) | round(1)`, `float(default=0)` on a missing key, missing key → gap), resubscribe after a broker restart, `auth_failed` via an aedes `authenticate` hook, a 10,000-message flood bounded by the global limit, and no publish from Gardener (aedes `publish` hook).
- Time comes from the injectable `now` (`fakeClock`); flush and maintenance ticks from an injectable scheduler, so no test sleeps.
- **API tests** (`startServer({ iot })`): every route's success and error codes, 401 with `GARDENER_TOKEN`, `auto` falling back instead of 400, explicit `too_many_points`, `tz` validation, purge deletes at once; PR 2: **assigning a fresh bed** (target not in the snapshot → `orphaned: true`; the next `POST /api/sync` containing the bed clears it; a sync without it keeps it; 30 days later it is gone).
- **Frontend (Vitest)**: `sensorAlerts.test.ts` (thresholds from crops, override, hysteresis no-flap fixture, one alert per bed, silent passthrough, a value past `staleAfter` neither opens nor keeps `soil_dry`; fixture with an **interior gap**: dry at 02:00, no data 03:00–07:00, still dry at 08:00 → the alert stays open through the gap, and a recovered-then-gap series stays closed; a **trailing gap** closes it), a `SensorCard` "no data for N h" line for a stale assigned moisture sensor, `gardenAlerts.test.ts` (forecast + measured frost merged into one card per bed only with weather `ready`, measured alone otherwise, severity), a `SensorCard` component test (**alerts visible with the weather `unconfigured`, `error` and `loading`**, no duplicate when merged), **grouped dismissal** (dismissing a 3-night frost card stores 3 ids; a 4th night shows the card again; a merged card re-shows when the measured member joins), dismissal for weather and sensor alerts, `sensors.test.ts` (availability, 404 memo per URL, 401 pause, polling only while visible, batched readings), format/units, component tests for the settings section and `BedSensorStrip` (aria-labels), i18n integrity, `waterSlice`/import with `irrigationRunId`, and in **PR 1** the type parity test (`src/test/sensorTypesParity.test.ts` loads `backend/src/iot/types.ts`, which has no imports, as `imageParity.test.ts` does), since PR 1 already ships both sides.
- **E2E** (`e2e/sensors.spec.ts`): seeded `localStorage` with `backendUrl`; `page.route` stubs `/api/health`, `/api/sync`, `/api/sensors*`. PR 1: accept a pending sensor (with the value-mode question) and ignore another; "no backend URL → no sensor UI and no `/api/sensors` request" (request listener). PR 2: assign to a bed, chip in the planner. PR 3: dry alert on Heute → water task, also with the weather API stubbed to fail; "Not today" hides a weather alert and a sensor alert. PR 5: log a run on the water page in one tap (stays "Logged" after a reload, only GETs to the sensor API); a failed run on Heute with its check task; a dry bed being watered offers no water task.
- **CI**: *Backend Tests* runs all of it (`ws`, `aedes` are devDependencies). The *Docker Image* smoke test gains, in PR 1, a fake HA container: `node:26-alpine` with `backend/` mounted read-only at `/src`; the container copies it to a writable `/work` (`mkdir -p /work && cp -r /src/. /work`, without any host `node_modules`) and runs `npm ci --ignore-scripts` there (which installs the devDependencies, so `ws` is there; the production image never contains it, and the read-only mount keeps the checkout untouched) and then the fake server script `backend/src/test/fakeHa.ts` via `tsx`, on a user-defined network with the Gardener container; the step checks a sensor appears, can be accepted, records a reading, and `docker stop` still exits 0 with the connection open; PR 4 adds the same with `eclipse-mosquitto:2.1.4-alpine` and `mosquitto_pub -r`.

## 16. Edge cases

| Case | Behaviour |
|---|---|
| HA or broker down at start | Backend starts, status `backoff`, stored data served. |
| Entity renamed in HA | Same entity id → same sensor; the name follows unless the user renamed it. Entity id changed in HA → a new pending sensor; the old one becomes silent (the user ignores it). |
| Same sensor via HA and MQTT | Two sensors; the list marks equal device names; the user ignores one. |
| HA timestamps skewed | Clamped (§4.1). MQTT uses receive time. |
| Water meter replaced | Drop below 50 % → reset, the new value is the delta. |
| Valve flaps (open 10 s, closed 20 s, open) | One run: reopening within 60 s of a run the valve closed continues it. More than 200 runs a day: the rest are not recorded, one log line. |
| Valve already open when Gardener starts or accepts it | No run: its start is unknown. The next `0 → 1` starts one. |
| Gardener restarts during a run | Restored from the last raw valve row; ends at the valve's own time; the meter's base carries over, so the water of the downtime counts. |
| Valve goes unavailable during a run | The run ends `offline` at that moment; its water so far stays. |
| Daily rain total | Counter with a reset at midnight. |
| Bed deleted, then undone | Orphan mark set and cleared by the next pushes. |
| Sensor assigned to a bed created a second ago | Stored as an orphan, cleared by the next push; the app shows it at once (§6.2). |
| Garden duplicated | Assignments stay with the original (sensors are physical). |
| More than `IOT_MAX_SENSORS` | Accept answers 409 `limit`; the UI points to ignoring unused ones. |
| Disk full | Flush fails 3 times → dropped, `storage_error` in the status, latest values still served. |
| Token rotated on the Gardener server | Polling pauses with the sync status message. |

## 17. Implementation plan (independently mergeable PRs)

Ordered by value; PR 1 is usable on its own. Each PR keeps lint, type check, unit tests (app and backend), build, E2E and the Docker smoke test green, and adds translations in all five locales where it adds UI.

### PR 1: Home Assistant source, storage, read API, minimal Settings
- **Scope:** `iot/config.ts`, `iot/homeassistant.ts` (handshake, `subscribe_entities` for accepted ids, on-demand `get_states`, initial snapshot rule, `lr` only if verified (§4.1), backoff, outgoing allowlist, 16 MB cap), `iot/classify.ts`, `iot/normalize.ts`, `iot/limiter.ts`, `iot/ingest.ts`, `iot/store.ts` (change + heartbeat raw, time-weighted hourly with carry-forward, counters with persisted baseline, retention), `iot/service.ts` (start/stop, status, silent rule, purge resets); `db.ts` (`user_version` step 1, `synchronous = NORMAL`); `routes/sensors.ts` (`GET /api/sensors`, `GET /api/sensors/readings`, `PATCH /api/sensors/:id`, `POST /api/sensors/purge`); `app.ts` (`iot` option, extra limiter); `index.ts` (start, `await iot.stop()` before `closeDb()`); client `src/types/sensor.ts`, `src/lib/sensors.ts`, Settings → Sensors (status, accept with kind/medium/unit/value mode, ignore, rename, purge); `docker-compose.iot.yml`; README "Sensors (Home Assistant)"; CI smoke step.
- **Files:** `backend/src/iot/*` (new), `backend/src/routes/sensors.ts` (new), `backend/src/db.ts`, `backend/src/app.ts`, `backend/src/index.ts`, `backend/src/limits.ts`, `backend/package.json` / lockfile (dev `ws`), `src/types/sensor.ts` (new), `src/lib/sensors.ts` (new), `src/hooks/useSensors.ts` (new), `src/components/settings/SensorSettings.tsx` + `SensorAcceptDialog.tsx` (new), `SettingsPage.tsx`, `public/locales/*/translation.json`, `e2e/sensors.spec.ts` (new), `docker-compose.iot.yml`, `.github/workflows/ci.yml`, `README.md`.
- **Tests:** backend unit tests for these modules incl. `silent.test.ts`, the fake HA suite, API tests, `sensors.test.ts`, the type parity test, settings component test, E2E accept/ignore and "no backend → no requests", the smoke step.
- **Risk:** medium. A long-lived connection in the server process and the aggregation rules; no runtime dependency, and nothing runs without `HA_URL`.
- **Decided while implementing PR 1:**
  - **Home Assistant protocol, checked against the HA source (2027.1).** No `lr` (§4.1): HA sensors are on-change, the `lr` branch is not built. `lu` is left out of a compressed state when it equals `lc`, so the reading time is `lu ?? lc`. An empty `entity_ids` list subscribes to *every* entity, so the client never sends one: with nothing accepted it holds no subscription. A re-subscription after a change of the accepted set first sends `unsubscribe_events` for the old one. `get_states` is sent once after `auth_ok` and then only for `?discover=1`. `binaryType = "arraybuffer"`; the 16 MB cap counts characters of a text frame (bytes of a binary one) and is checked before `JSON.parse`.
  - **Pending sensors live in memory.** The candidates of the last `get_states` are held by the service and never written; a `sensors` row is inserted only when the user acts (accept, ignore, rename), with `discovered_at` set then. A restart forgets pending candidates until the next `get_states`, which runs at connect anyway. Accepted rows that a later `get_states` no longer lists get `removed_at`; a `subscribe_entities` removal (`r`) is a gap with `available = false`.
  - **Battery linking** by the entity-id stem (`sensor.beet_1_moisture` ↔ `sensor.beet_1_battery`, a fixed suffix list), not by the device registry: that would need another message type and widen the allowlist. A linked battery of an accepted sensor is streamed too and only its latest value is kept (in memory, `battery` in the DTO); the battery is not recorded unless it is accepted itself.
  - **Time clamp.** Reading times are clamped to [max(`accepted_at`, service start, now − 1 h), now + 1 min] (§4.1 corrected). With the snapshot rule this gives the first reading at `max(lu, accepted_at)`.
  - **Accounted time** (review round 1). The recorder keeps, per sensor, the time up to which hourly seconds are accounted (a carry at the tick, a restart, a purge). A new segment starts at max(reading time, that time): a value timed behind it (HA's clock behind the host, a change arriving after the tick carried the old value) would otherwise count those seconds twice.
  - **Snapshot rule compares with what was heard** (review round 1): a snapshot is a reading only when its `lu` is newer than max(last value time, `last_seen`). An attribute-only update moves `lu` without a value, so comparing with the value time alone made the next reconnect's snapshot a new reading. `last_seen` is persisted, so this holds across restarts.
  - **Errors in socket handlers and timers** (review round 1) never reach `uncaughtException`: the service guards its ingest handlers and timer callbacks (logged once per failure streak, `storage_error` until a flush succeeds; the next message, flush or tick retries), and the HA client catches anything a handler still throws.
  - **Connection detail.** Node's WebSocket reports no cause for a failed connection, so after a failure without one the client probes the host once per attempt (DNS lookup, TCP or TLS connect, closed at once, nothing sent) and reports `dns`, `refused` or `tls` during that backoff.
  - **Day buckets** (review round 1): the local midnights of the range are computed once per zone and range (cached) and the sorted hourly rows are walked against them; counting day points walks the hour column the same way. 20 sensors × 3 years: about 0.4 s instead of 5 s.
  - **Shutdown.** `index.ts` runs one shutdown for both paths (server closed, 5 s guard): `iot.stop()` (idempotent) before `closeDb()`.
  - **Raw spacing.** A change in the same second as the last written row replaces it (`INSERT OR REPLACE`); one 1–9 s later is held and written at last + 10 s unless a newer value replaces it. Hourly rows see every value either way.
  - **Counters.** The first value after accept or purge only sets the base (no hourly row from it). The `water_volume` change step is 0.1 l. The canonical volume unit is `L` (as HA's `UnitOfVolume.LITERS`), flow `L/min`.
  - **Valve states:** `open`, `opening`, `closing`, `on` = 1; `closed`, `off` = 0.
  - **Range strikes.** 10 values in a row out of range set `problem: "range"`; the next valid value clears it.
  - **Silent** counts from `accepted_at` at the earliest (a sensor quiet for days before accept is not silent at once). `staleAfter`: for an unavailable sensor `lastSeenAt` itself; else the later of the latest value and (periodic) `lastSeenAt`, plus the staleness limit of §5.3.
  - **PATCH rules.** Kind, unit and value mode cannot change while a sensor is accepted (409 `locked`, a new code): the stored readings are in the old meaning. Ignore it first (readings kept 7 days), or purge. An empty `name` resets to Home Assistant's name. 404 answers carry `code: "not_found"`; `unknown_sensor` stays for the readings route.
  - **Readings defaults:** `from`/`to` default to the last 24 h, `tz` to `UTC`. A pending candidate's series is empty (nothing is stored).
  - **Config bounds:** `IOT_RAW_DAYS` 1–90, `IOT_HOURLY_DAYS` 30–3650, `IOT_MAX_SENSORS` 1–1000; `HA_URL` http(s) only, a path prefix kept, a trailing `/api/websocket` accepted; a token with spaces is refused.
  - **DTO additions** (both type files, checked by the parity test): `SourceStatus.skipped` (candidates over the 2,000 cap, shown as `too_many_entities`) and `SensorDto.sourceUnit` (the unit HA reports, for the unit question).
  - **Client.** The settings section asks for every status, ignored included (a collapsed "Ignored" list); polling with `discover=1` only while the section is mounted and the page visible; a poll asked for while one is in flight runs once after it. Rows of one device (two or more in a row) are a nested list named by a device line (`aria-labelledby`). On phones the actions of a new sensor (*Use*, *Ignore*, menu) go on their own line below the text (`ListRow` `stackActions`), so titles keep two lines and badges their text. The `Section` component of `SettingsPage` moved to `settings/Section.tsx`, with a `minmax(0, 1fr)` column on phones (long content had widened the page). `formatAgo`, `formatRain`, `formatRainRate` and `formatFlow` came into `lib/format.ts` in PR 1 (the Settings rows need them); the `MetricUnit` additions stay in PR 2.
  - **Size budget measured** (`store.test.ts`, temp file, 3 worst + 3 typical sensors, 15 days raw, 3 years hourly): 10.9 MB, ≈ 1.8 MB per sensor, inside the §5.4 budget (12.3 MB).

### PR 2: assignments and the bed panel
- **Scope:** step 2 `sensor_assignments`, `PUT/DELETE /api/sensors/:id/assignment`, orphan update in `routes/sync.ts`; the assignment step in the dialog; `BedSensorStrip` in `BedOverviewCard` and the planner's bed panel; `Sparkline` gaps; `formatRain`, `formatFlow`, `MetricUnit` additions.
- **Files:** `backend/src/db.ts`, `backend/src/routes/sensors.ts`, `backend/src/routes/sync.ts`, `src/lib/sensors.ts`, `src/components/settings/SensorAcceptDialog.tsx`, `src/components/planner/BedSensorStrip.tsx` (new), `BedOverviewCard.tsx`, `GardenPlanner.tsx`, `src/components/ui/charts/Sparkline.tsx`, `src/lib/format.ts`, `src/lib/units.ts`, `src/hooks/useFormat.ts`, locales, `e2e/sensors.spec.ts`.
- **Tests:** assignment API incl. the fresh-bed orphan flow through `/api/sync`; format/units; `BedSensorStrip` component test (age, stale styling); E2E assign → chip.
- **Risk:** low–medium; touches the sync transaction (covered by the existing sync tests plus new ones).
- **Decided while implementing PR 2:**
  - **Target check.** `PUT` checks the target against the `gardens` table (sync keeps it in step with the snapshot), so one garden is parsed, not the whole snapshot. Bed ids and site object ids are separate: `bedId` must be a bed of the garden, `siteObjectId` an object of its site (a bed's map placement `so-bed-…` is not a bed target).
  - **Orphan times.** A sync without the target keeps the first `orphaned_at`; a target that comes back clears it, and one that goes missing again starts a new 30 days. "Older than 30 days" is strictly more than 30 × 86,400 s. Orphans are deleted only by a sync (no timer): without a sync nothing changes on the server, and the app hides an assignment whose target it does not have anyway.
  - **Without a sensor source** the step-2 table exists all the same and `POST /api/sync` runs the orphan rule; the assignment routes answer 404 there (no IoT router), like the other sensor routes.
  - **Codes.** A pending candidate (no row yet) or an ignored sensor answers 409 `not_accepted` (new code in both type files); an unknown id 404 `not_found`. `DELETE` is idempotent (204 without an assignment), so a double tap is no error. `PUT` replaces the row wholly; every move (Settings and the bed panel) goes through one helper (`moveInput`) that sends the sensor's `dryBelowPct` along, so the override (PR 3) survives it. *Change place* cannot send the place the sensor already has (the button stays disabled): a `PUT` would restart `assigned_at` and gap the trend for nothing.
  - **Remove place asks first** (a confirmation naming the sensor and the place), rather than offering an undo: an undo would be a new `PUT`, which restarts `assigned_at`, so the place's trend before it would be lost all the same. The server does not take an `assignedAt` from the client (it would let a client rewrite when a sensor started measuring somewhere).
  - **Types.** The request body is `AssignmentRequest` in both type files (parity test).
  - **Where to assign.** *Use* without open questions still accepts at once (PR 1); when the accept dialog opens anyway it ends with an optional *Place* ("No place"). An in-use sensor without a place gets an *Assign* button in its row (on phones the actions go below the text), one with a place names it in the meta line and offers *Change place* / *Remove place* in its menu; a place this device does not have reads "Place not on this device". From the bed, *Assign sensor* lists the sensors in use (except those already on this bed) with their current place; choosing one moves it. With none in use the dialog points to Settings › Sensors. Places: the whole garden, its beds, site objects of kind `greenhouse` and `water` (their name and kind).
  - **Accept and assign are two requests**: the accept first, then the `PUT`. A failed `PUT` keeps the dialog open with the reason ("The sensor is in use, but its place was not saved"); a retry repeats both (accepting an accepted sensor changes nothing).
  - **The planner's bed panel** is the bed card (`BedEditor`), not the palette aside or the phone sheet: the strip sits in its side pane above the key figures, on desktop and phone (slot `sensors`, filled by `GardenPlanner` with the bed as it stands today, so its current crops set the threshold in a plan view too). `BedOverviewCard` shows a compact line per chip (value, age, *Dry*, *Outdated*), no trend, no request for readings, no actions (the card opens the bed).
  - **Chips.** All moisture sensors of a bed form one chip; every other sensor has its own (temperature labelled by medium), ordered moisture, temperature (soil first), humidity, the rest. The moisture `Meter` runs 0–100 % with the dry threshold as its tick (the assignment's `dryBelowPct`, else the crops' default of §10.2; no crops, no tick) and "Dry below 40 %" under it. *Dry* (a `warning` badge) marks a fresh value below the threshold: a hint in the panel, not an alert (PR 3). Past `staleAfter` the value, icon and meter turn grey with an *Outdated* badge (*No data* when `silent`), so the state is not colour-only. A linked battery at ≤ 10 % shows "Battery 8 %".
  - **Trend.** The sparkline is the last 7 days in hourly slots from the start of the hour 167 h ago: one `resolution=hour` request for every gauge sensor of the bed (ids sorted, cached 5 minutes per ids and range, refreshed when the polled list updates, so never while the page is hidden, and never while the token is refused or the API is absent). Hours before `assigned_at` are gaps (the bed view starts there, §6.2), missing buckets too; several moisture sensors draw the per-hour minimum. `Sparkline` takes `(number | null)[]` (a lone value between gaps is a dot) and `baseline="data"` for levels; its label is "Soil moisture, last 7 days: 21 % to 30 %".
  - **Ages** are rendered as of the list's fetch time (pure render), as in Settings. A poll brings new sensor objects every minute; the strip keeps each group's identity while its content is the same and hands the chip only primitives (age text, stale, dry, threshold, battery), so a chip re-renders only when what it shows changes.
  - **Series cache.** Every write drops entries past the 5-minute TTL that no mounted strip shows (a use count per key), so browsing many beds keeps only what is on screen.
  - **First focus** in the accept dialog (with a mouse) is the first open question (kind, unit, how rain counts, else the medium), never the optional *Place* after it.
  - **Units.** `MetricUnit` gained `mm` (↔ in) and `lmin` (↔ US gal/min) in `toDisplay`, `fromDisplay`, `intlUnit` and `unitSymbol`; `formatRain`, `formatRainRate` and `formatFlow` convert through them. Intl writes the imperial flow unit "US gal/min" in English, as it writes "US gal".

### PR 3: alerts on Heute, tasks, "Not today" for all alerts
- **Scope:** `lib/sensorAlerts.ts`, new alert types (`TYPE_RANK`, `ALERT_ICON`, `useAlertText`), `useGardenAlerts` (merge by bed, §10.3), "Not today" for weather and sensor alerts (`alertsDismissed`), `SensorTaskButton`, `SensorCard`, `alerts.sensorAlerts` toggle, threshold field (`dryBelowPct`).
- **Files:** `src/lib/sensorAlerts.ts` (new), `src/lib/weatherAlerts.ts`, `src/components/weather/alerts.ts`, `src/hooks/useGardenAlerts.ts` (new), `src/components/dashboard/WeatherCard.tsx`, `src/components/weather/WeatherDashboard.tsx` (dismiss), `src/components/dashboard/SensorCard.tsx` (new), `Dashboard.tsx`, `src/store/settingsSlice.ts`, `src/store/index.ts`, `SettingsPage.tsx`, `SensorAcceptDialog.tsx`, locales, `e2e/sensors.spec.ts`; as built also `src/components/weather/NotTodayButton.tsx`, `MeasuredLines.tsx`, `src/components/sensors/SensorTaskButton.tsx` (new), `SensorAssignDialog.tsx`, `SensorSettings.tsx`, `src/lib/sensors.ts`, `BedSensorStrip.tsx`, `backend/src/iot/assignments.ts`.
- **Tests:** `sensorAlerts.test.ts`, `gardenAlerts.test.ts`, `SensorCard` with weather unconfigured/error/loading, grouped dismissal, store test for `alertsDismissed` and the `!== false` default, E2E.
- **Risk:** low; pure functions and UI; weather alerts gain a dismiss, a small change to existing UI (E2E covers it).
- **Decided while implementing PR 3:**
  - **Same place, new threshold.** A `PUT` with the target the sensor already has only updates `dry_below_pct` and keeps `assigned_at` and `orphaned_at`, so editing the threshold never gaps the trend. This replaces PR 2's rule that *Change place* cannot send the current place: the dialog allows it when the dry value differs, and its button then reads *Save* (*Assign* for a new place). With the current place chosen, the place hint reads "The current place: its readings so far stay." instead of "from now on". Every moisture sensor on a bed gets a *Dry threshold* menu item that opens the same dialog.
  - **Threshold field** (assign and accept dialogs): only for `soil_moisture` on a bed place. Label "Dry below (%)", optional, 1–99 with one decimal (comma accepted). The crops' value goes in the hint ("Empty: the crops' value, 40 %") and as the placeholder number, not as a prefilled value, so empty keeps following the crops.
  - **Several sensors on one bed**: the bed's threshold is the **highest** override among them, else the crops' default (`bedMoistureThreshold` in `lib/sensors.ts`, shared by the bed strip and the alerts). The driest fresh value is judged against it.
  - **Frost replay**: hysteresis episodes over the 24 h hourly minima plus the fresh latest value. The alert shows when an episode was open at any moment in the last 12 h. An hourly bucket is a span: it counts when any part of its hour reaches into the window (one straddling the window start is in), while a bucket that closes the episode was clear for its whole hour and does not count. `measured` is the lowest point of the episodes open in the window (also when it fell just before the window, so the text never says "down to 5 °C"), and `measuredAt` is the start of its hour (or the latest value's time; on a tie the most recent). A fresh latest value is a span up to now, so an on-change value read 14 h ago that still stands counts in the 12 h window. Past hourly values count even when the latest value is stale; a stale latest value itself is never used. Only `medium: air` (or no medium) temperature sensors count. The greenhouse row's "low in 12 h" uses the same buckets.
  - **The dry text while recovering**: an alert still open with the value between the threshold and threshold + 5 says so ("Soil moisture 32 %, back above 30 %. The warning ends from 35 %.") instead of claiming the soil is below the threshold.
  - **Dry replay from fresh sensors only**: a bed's replay uses the hourly history of the sensors that have a current value; a stale sensor's dry past does not keep the bed's alert open while another sensor reads moist.
  - **Sensor alerts wait for the first series answer**: until the 24 h readings arrive for the first time, only `sensor_silent` (which needs no series) is computed, so no alert flashes open and closed on the first render. When the series ids change later (a sensor assigned, a bed's environment changed) the last answered series of the backend is kept while the new one loads, so the alerts do not vanish meanwhile.
  - **The merge has no weather-status flag**: `mergeMeasuredFrost(weather, sensor)` folds only into an existing forecast cold warning, and those exist only while the forecast is loaded, so a separate "forecast shown" gate was redundant.
  - **The no-data line** is per bed with no fresh moisture value ("Kräuter: no data for 26 hours", or "no data yet"). It is left out when sensor alerts are on and every moisture sensor of the bed is silent, because the `sensor_silent` alert already says it.
  - **Key values**: greenhouse now plus "low in 12 h" (rather than "overnight": the same window as the frost rule, the hours a parameter from `FROST_WINDOW_HOURS`), rain today summed from the hourly series of whole-garden rain sensors since local midnight (the highest sensor if there are several), driest bed with its age. Rows link to the bed (`/planner?bed=`) or the weather page.
  - **"Not today"** is a ghost button labelled "Not today: <alert title>" with an undo toast ("Hidden until tomorrow"). After a dismissal the focus goes to the card or section, not to the body. `alertsDismissed` is in `PERSISTED_KEYS` only (device-local, not synced, not exported), as in §10.4. The frost box on Heute counts its `frost-<date>` members plus the greenhouse cold warnings folded into it, and these member ids are used even when frost alerts are switched off.
  - **Water task**: the button reads "Add watering task" (as the fleece button: "Vlies-Aufgabe hinzufügen") and the task's title is "Water · <bed>" (middle dot, glossary rule), instead of "Water bed X". It deduplicates on an open `water` task for the bed due today, which turns the button into "Watering planned for today" (a link to the task). An undo toast follows the add.
  - **SensorCard is no live region**: a poll every minute would announce the same alerts again. The alerts are a labelled list in a labelled region; the toasts announce what the user did.
  - **Settings switch** "Sensor alerts" shows only when the backend has sensors (`useSensorsAvailable`); `sensorAlerts` is synced and exported with the other `alerts` keys.
  - **PR 5 hooks**: `irrigation_done` and `irrigation_failed` are in the type union, `TYPE_RANK` and `ALERT_ICON`, and `getSensorAlerts` has a marked place for runs. No run input and no `IrrigationRunDto` yet (the type parity test would need it in both type files at once, with the route).

### PR 4: MQTT source with discovery and plain topics
- **Scope:** `iot/mqtt.ts` (transport, mqtt.js adapter, resubscribe on connect, `rap: false`), `iot/discovery.ts` (abbreviations, `~`, device discovery), `iot/template.ts` (subset with precedence), manual topics (`POST /api/sensors`, `DELETE /api/sensors/:id`), `MQTT_*` config, settings additions ("Add topic", JSON path), `docker-compose.broker.yml`, `docker/mosquitto/*`, README.
- **Files:** `backend/src/iot/mqtt.ts`, `discovery.ts`, `template.ts` (new), `backend/src/iot/config.ts`, `service.ts`, `backend/src/routes/sensors.ts`, `backend/package.json` / lockfile (`mqtt`; dev `aedes`), `src/components/settings/*`, locales, `docker-compose.broker.yml`, `docker/mosquitto/*`, `.github/workflows/ci.yml`, `README.md`.
- **Tests:** aedes suite and template fixtures (§15), API tests for the topic routes, smoke step with Mosquitto.
- **Risk:** medium; a new runtime dependency (lazy-loaded, behind the transport interface) and template parsing (fixture-tested).

- **Decided while implementing PR 4:**
  - **Source keys** stay globally unique across sources: an HA entity id, `mqtt:<unique_id>` (or `mqtt:<config topic>` without one), `topic:<topic>` plus `#<path>` for a manual topic with a JSON path (`#` cannot occur in a topic name), so one topic can feed several sensors through different paths. Ids are `ha-`/`mq-`/`tp-` plus 16 hex of a SHA-256 of the key. The origin shown is the state topic, for a manual topic with a path "topic › path".
  - **Discovery filters**: two, not three; `<prefix>/device/+/config` is matched by `<prefix>/+/+/config` (fixed in §4.4).
  - **Retained states** are *latest only*: kept in memory and shown as the row's latest value, never recorded, and they do not count as "seen" for the silent rule, so a dead device with a retained state still turns silent. Every MQTT and topic row has `reports_unchanged = 1` (§5.3), as devices publish on an interval.
  - **Availability topics** fall under `MQTT_TOPICS` like state topics; a dropped one leaves the entity without availability rather than skipping it. Becoming unavailable writes a gap. Availability templates use the same subset.
  - **Template subset, details**: unary minus as in Jinja's parser (`-x | float` is `(-x) | float`, so `-value | float` on a string payload is a gap; fixed in §4.6); `value_json.a.b | default(0)` gives 0 when `a` is missing (HA errors on the attribute of an undefined, the subset is lenient there); arithmetic on a string is a gap (Jinja would repeat or concatenate); `round` uses Python's ties-to-even on exact binary ties; booleans render as `True`/`False`, so a `switch` with `{{ value_json.state }}` and `state_on: "True"` works. A JSON path uses the same accessors without `value_json` (`a.b`, `a[0]`, `['temperature:0'].tC`), ≤ 128 chars.
  - **JSON path precedence** when reading: a user `valuePath` (PATCH) over the discovery's own path mapping over the template over the raw payload. `valuePath` is accepted only for `source: "mqtt"` sensors (400 otherwise) and counts as a change of meaning: on an accepted sensor it is `409 locked` like kind and unit.
  - **Manual topics need `MQTT_TOPICS`**: without an allowlist `POST /api/sensors` answers `403 topic_not_allowed`, and the app hides "Add MQTT topic" (`SourceStatus.topics` carries the filters for the button and the dialog's early check; §7.1). New error codes `topic_not_allowed`, `exists`, `no_mqtt` in both type files, and `TopicRequest` for the body.
  - **`DELETE /api/sensors/:id`**: a manual topic goes with its readings, assignment and buffers; a discovered sensor (HA or MQTT) is ignored and purged, because the next discovery would bring it back. The app offers *Delete sensor* only for manual topics.
  - **Rediscovery** updates name (unless renamed), device and the mapping, and sets or clears `removed_at`; a changed unit is not followed (as with HA, the unit question decides once).
  - **Ingest buckets per source** (review): HA, MQTT states and MQTT discovery each have their own token bucket (§11.3), so the retained configs replayed on connect are not dropped and MQTT cannot starve HA; `dropped` is counted per source. The topic is classified (`classify`: discovery of a usable component or device / routed state / nothing) before decoding, and other topics take no token; `parseDiscovery` also refuses components other than `sensor`, `valve`, `switch` and `device` from the topic before parsing.
  - **Discovery cost** (review round 2): per-message work is bounded and the burst is sized from measurements (Node 26, this machine):
    - a device config is read up to **200 components**; the rest, and components of a full candidate list (checked on the unique id before the component is expanded), count as skipped without being parsed;
    - `skipped` is a **running count per config topic** (no keys stored), at most 10,000 topics (past that the count is a lower bound), O(1) to read: 12,000 16 KB device configs with 360 components each took +219 MB and a 1.1 s getter before, +1 MB and ~1 ms after;
    - a config that **changes nothing** returns before battery linking, the hook and `refresh()`: replayed bytes are recognised by a hash per config topic before parsing (1,000 unchanged 12 KB replays: 870 ms before, 9 ms after), other unchanged content by a fingerprint per entity; the owner of a key is a map lookup, not a scan of all config topics;
    - measured: 16 KB configs over a full list ~0.27 ms each (5,000 took 10.3 s before, 1.4 s after); 12 KB device configs whose 110 components all change ~1.6 ms each (~0.13 ms per KB, the worst case found);
    - so discovery is charged **by bytes**: a burst of **8 MiB** is at worst ~690 changing 12 KB configs ≈ 1.1 s CPU (520 full-list 16 KB configs ≈ 0.14 s), the refill of **256 KiB/s** at worst ~35 ms CPU a second. Typical retained replays fit easily (1,800 single configs of ~300 bytes ≈ 0.5 MiB).
  - **Number parsing** (review): states and the `float`/`int` filters share one unambiguous number pattern (`parseNumberText` in `normalize.ts`), checked only on texts up to 64 characters, so a 4 KB run of digits with junk is linear (it was quadratic backtracking, ~15 ms a message).
  - **Bounded caches** (review): compiled templates and paths are pruned on every refresh to those a candidate or accepted sensor uses; `skipped` counts distinct keys over the cap per config topic (a removed or later admitted key leaves the count); the accepted MQTT list is rebuilt with the accepted rows, not per discovery message.
  - **Retained values in the DTO** (review): `latest.retained: true` (both type files) marks a value replayed on subscribe; the app shows it as "last reported value" without an age, and `isStale` treats it as never fresh, so alerts and the bed's lead sensor ignore it.
  - **Topic length in bytes**: the "Add MQTT topic" dialog checks the UTF-8 byte length (256) with its own message, like the server; a parity test runs the app's and the server's topic matchers on the same fixtures.
  - **Config validation**: `MQTT_TOPICS` up to 50 filters, each a valid filter ≤ 256 bytes (deduplicated); `MQTT_CLIENT_ID` printable ASCII up to 64; any `MQTT_*` without `MQTT_URL` and a password without `MQTT_USERNAME` are errors; TLS file options need `mqtts://` or `wss://`, cert and key go together; a path in `MQTT_URL` only for WebSockets. The URL's userinfo is refused before anything else, so the message never echoes it. The generated client id is `gardener-` plus 12 hex, stored in `kv` (`mqtt_client_id`).
  - **Transport details**: a fresh mqtt.js client per attempt (its own reconnect off), so the backoff (1–60 s ±20 %, reset after 5 minutes connected) and the auth backoff (5 minutes; CONNACK 4/5 in 3.1.1, 134/135/140 in MQTT 5) are ours alone; status details reuse HA's fixed keys (`tls`, `dns`, `refused`). If `import("mqtt")` fails the source shows `error` and logs one line. State payloads over 4 KB are dropped with one log line a minute; the MQTT handler flushes the write buffer at 1,000 rows.
  - **Settings wording per source**: the chip and its detail lines use MQTT texts where HA's would mislead ("MQTT: login rejected", "Is the broker running at MQTT_URL?", the MQTT_USERNAME/MQTT_PASSWORD hint, the unit hint "The device reports …"), with the shared texts as fallback; a removed MQTT sensor reads "No longer announced". The section's description names both sources.
  - **Mosquitto config** adds `persistence_location /mosquitto/data/` (the image's volume), `max_packet_size 65536` (for 3.1.1 clients, which cannot ask for a limit) and a commented `acl_file`; the broker override adds `restart: unless-stopped`. The image is pinned to a patch release (`eclipse-mosquitto:2.1.4-alpine`, what `2` resolved to) in the override and the CI step, checked by a test.
  - **Dependency cost**: `npm ls --omit=dev --all` grew from 137 to 204 lines (about 44 new packages, all under mqtt 5.18.1, pinned exactly); `npm audit` reports 0 vulnerabilities.

### PR 5: irrigation runs and the water page
- **Scope:** step 3 `irrigation_runs`, `iot/runs.ts`, `GET /api/sensors/runs`, run alerts, "Irrigation" card with "Log as watering" (`WaterEntry.irrigationRunId`).
- **Files:** `backend/src/iot/runs.ts` (new), `backend/src/iot/service.ts` (there is no `ingest.ts`), `backend/src/iot/store.ts`, `backend/src/db.ts`, `backend/src/routes/sensors.ts`, `src/types/water.ts`, `src/components/water/WaterTracker.tsx` + `IrrigationRuns.tsx` (new), `src/lib/sensorAlerts.ts`, locales.
- **Tests:** `runs.test.ts` (ok / no_flow / too_long / offline, restart mid-run), API test, alert cases, import pass-through, E2E log a run.
- **Risk:** low; isolated derivation.

- **Decided while implementing PR 5:**
  - **What starts a run**: only an observed live `0 → 1`. The first value after accept, a value after a gap (unavailable, unknown, removed, the source down), Home Assistant's initial snapshot (also a newer one: its `lu` is the last change, but whether the valve was closed before it is unknown) and a retained MQTT state never start one. A run ends at `1 → 0` at Home Assistant's `lc` (the state's own change; a snapshot's `lu` moves with later attribute updates, so `IngestEvent` carries `lc` separately), bounded by the start and now + 1 min, at MQTT's receive time otherwise.
  - **Ending without a close**: unavailable, unknown or removed during a run, MQTT availability false, a valve the silent rule judges (at the tick, at the verdict time) and ignoring the valve end it as `offline`.
  - **Flapping**: reopening within **60 s** of a run that the valve closed continues that run (an `offline` or otherwise ended run is never continued). At most **200 runs per valve per rolling 24 h** (`IOT_LIMITS.runsPerDay`), one warning; the rest are not recorded.
  - **Companions** (§8 "same assignment target or device"): the same device first (the HA entity-id stem: `valve.beet_1_valve`, `sensor.beet_1_water`, `sensor.beet_1_flow` share `beet_1`; MQTT's device key), then exactly the same assignment target; several qualifying: the lowest sid. Several valves may resolve to one companion (a 2-zone controller with one meter, same device stem). **Overlap rule** (review round 2): a run keeps the companion's liters unless another valve's run on the same companion overlaps it, open or still waiting for its settle report (120 s); then both runs get no liters and no no-flow verdict, rather than the same 40 l each. A zone that runs alone keeps its liters. Runs restored open at a restart are checked against each other once all valves are tracked. A garden-level meter for bed-level valves is **not** used: its runs would overlap on several beds most of the time.
  - **Liters**: the meter's counter deltas with the §5.3 rule (below 50 % of the base = reset, a smaller drop = jitter), plus the first meter report within **120 s** after the end (meters often report late); else the flow integrated over its step function; else none. A meter that is unavailable or (periodic) past its staleness limit is unknown; a run started while it was unknown gets its liters from the flow, or none. Liters so far are written while the run is open and are in its DTO.
  - **no_flow** needs a known flow for the whole first 180 s below 0.1 l/min; shorter runs are not judged; a run that ends after the window but before a tick is judged at its end. **too_long** at 4 h, shown as a running run with that outcome. The first problem stays the outcome.
  - **Retained valve states** (MQTT) are observations that never start a run: a retained `1` confirms an open (restored) run and sets the state to open; a retained `0` ends an open run `offline` at the valve's last live message and sets the state to closed, so the next live `1` starts a new run. **Safety net**: when a source (re)connects, **every** open run of its valves, restored or live, must be confirmed by a message of the valve (live, retained, a snapshot, an attribute update) within 10 minutes (`RESTORE_CONFIRM_S`), else it ends `offline` and the valve's state becomes unknown; without it a valve that closed while the connection was down, on a device that never replays its state, would hold the run, and a dry bed's water task, forever. Home Assistant always sends a snapshot on connect; an MQTT valve that publishes only on change and without retain loses a run that spans a broker reconnect (accepted). An unwitnessed end (this, or a retained `0`) is the valve's last message or a later companion report during the run (water flowed then), whichever is later; when that is still the start, `IrrigationRunDto.endUnknown: true` (both type files) and the app shows no end time and no duration (the liters stay when water was reported, none rather than 0 l when nothing was; a logged entry gets no duration).
  - **Restart**: the forced flush at stop also writes raw changes still deferred by the 10 s spacing (a valve closed 4 s after it opened would otherwise lose its last state; fixed in `Recorder.flush`). An open run is restored only if the last raw valve row is 1, at or after its start, and the sensor is available; otherwise it is closed at the first 0 row after its start (`ok`, or `too_long` at ≥ 4 h), or at `last_seen` bounded by the next run (`offline`). A restored run becomes `too_long` only once the valve is heard again; the meter's base carries over, so water used during the downtime counts.
  - **Storage**: runs are written in the flush transaction (§5.3) and kept like the hourly rows (`IOT_HOURLY_DAYS`, cut on `started`, in chunks); ignored sensors lose theirs after 7 days, purge deletes them at once and drops the open run (they are not counted in `deletedReadings`). `GET /api/sensors/runs` overlays the open runs held in memory, so an answer is never a flush behind; it is on the shared limiter only (one small query).
  - **Client cache**: one request per backend for the last 14 days, only with an accepted valve; again when a valve's state or availability changes, every list poll (≥ 30 s apart) while a valve is open, else after 5 minutes, never while hidden. Heute waits for the first runs answer before judging (like the series), so a dry bed's task button does not flash while its valve runs.
  - **Alerts only for assigned valves**; `irrigation_failed` names the valve and when it opened (and the 4 h limit or how long); `irrigation_done` with time range, duration and liters. The `soil_dry` alert **stays** while the bed is watered (it closes with the moisture, §10.5) and carries `irrigation` (running, or watered today), rendered as an extra line "Bewässerung läuft seit 06:10." / "Heute bewässert, 06:10–06:35, 42 l."; the water task is held while the run is on and for 2 hours after it, **also across midnight**: a run that ended at 23:30 still holds it at 00:15 and is shown as "Zuletzt bewässert gestern, 23:55 (40 l)." (`irrigation.state: "earlier"`), never as "Heute". While the task is held the dry text drops "Heute gießen." (`sensorDryWateredDesc`). Times in run texts may be "gestern, 22:00", so the texts never put a clock preposition before them ("hat geöffnet (gestern, 22:00)", ranges as "(22:00 – 02:00, 4 Std.)"); an i18n test guards all locales. Tasks are never completed automatically, and no run is logged without a tap.
  - **One entry per run**: a sync merge and a merge import keep one `WaterEntry` per `irrigationRunId` (roughly the older, by the creation counter in its id, which starts at the device's clock; ties and ids without a counter go to the smaller id, so every device keeps the same entry; `lib/waterEntries.ts`), so a run logged on two devices counts once.
  - **One place resolver** (`resolveSensorPlace` in `lib/sensors.ts`) for the alerts, the water page and the bed panel: bed (with the garden's name when there are several), map object (an unnamed one by its kind), garden; null for a place not on this device.
  - **"Prüfaufgabe hinzufügen"** on `irrigation_failed`: a `custom` task "Bewässerung prüfen · <place>" due today with the alert's text, deduplicated by title and day, with undo.
  - **Water page card** "Automatische Bewässerung" (not "Irrigation": the page itself is called "Bewässerung"), above the log and also before the first entry; rows with place (or the valve name for a place this device does not have), valve, time range, duration ("bisher 10 Min." while open), liters and a badge for running or a problem; running and `no_flow` runs offer nothing to log; 5 rows, then "Mehr anzeigen". Durations use the new `formatDuration` (`useFormat`, whole minutes, "1 Std. 5 Min.").
  - **Not done here**: logging runs automatically (Q11 stays), a garden-level meter split across beds, runs on the property map (PR 6).

### PR 6: detail chart, weather page, property map badges
- **Scope:** `ui/charts/LineChart.tsx` with table fallback, `SensorDetail`, "Measured in the garden", `measuredRainMm24h` in `generateWateringAdvice`, badges in `SiteRenderer` / `SiteOverview`.
- **Files:** `src/lib/sensorSeries.ts` (new: shaping, zone helpers, ticks), `src/components/ui/charts/LineChart.tsx` (new), `scale.ts` (`niceRange`), `Legend.tsx` (`stroke` / `dashed` swatches), `src/components/ui/charts/index.ts`, `src/lib/sensors.ts` (`useSensorChart`), `src/components/sensors/SensorDetail.tsx` (new), `src/components/planner/BedSensorStrip.tsx` ("History" per chip), `src/lib/measuredWeather.ts` + `src/components/weather/MeasuredWeather.tsx` (new), `src/components/weather/WeatherDashboard.tsx`, `src/components/dashboard/WeatherCard.tsx`, `src/lib/weatherAlerts.ts`, `src/components/weather/alerts.ts`, `src/lib/sensorAlerts.ts` (`rain24h`), `src/hooks/useGardenAlerts.ts`, `src/lib/sensorBadges.ts` + `src/hooks/useSensorBadges.ts` + `src/components/site/SensorBadges.tsx` (new), `src/components/site/SiteCanvas.tsx`, `SiteMapPage.tsx`, `useSiteUrlState.ts`, `useSiteViewport.ts`, `src/components/dashboard/SiteOverview.tsx` + `GardenMap.tsx`, locales, `docs/DESIGN_SYSTEM.md`, README. (The editor's map is `SiteCanvas`, not `SiteRenderer`, which holds only the shared defs.)
- **Tests:** `sensorSeries.test.ts` (raw staleness gaps, hourly gaps and thin buckets, DST days of 23/25 h, ticks in the zone, summary), `lineChart.test.tsx` (gaps, steps, band, bars, threshold, legend, keyboard, accessible summary, table with gap rows), `sensorBadges.test.ts` (one per place, alert group and priority, info and dismissed alerts, counters, collapse, the bed-name zoom), `siteSensorBadges.test.tsx` (map layer, legend, tap and Enter open the history without selecting, Not today, `?sensors=0`, Heute's pill), `sensorDetail.test.tsx` (7 days by default, auto resolution and zone, range switch once then cached, retry), `measuredWeather.test.tsx` (pure picker, the weather page card, measured rain in the advice, Heute's line), measured-rain advice cases; E2E: a map badge tap opens the chart, a range switch asks for the new window, table, layer switch; the weather page's measured values.
- **Risk:** low; read-only presentation.

- **Decided while implementing PR 6:**
  - **Garden time zone** = the device's IANA zone (`gardenTimeZone()`); the app has no zone per garden (as for the sun layer). Every chart request sends it as `tz`; ticks, day buckets and labels use it, so DST days have 23 or 25 hours.
  - **Ranges** 24 h (exactly, raw), 7 and 30 days (whole hours, the current one included, like the bed's trend), 1 year (whole local days, today included), all `resolution=auto` except **counters over 24 h, which ask for `resolution=hour`** (raw counter rows are running totals, "3,620.4 mm"; a bar per hour is the hour's sum; should raw rows of a sum still arrive, `shapeSeries` turns a counter's into what fell between rows by the server's counter rule and keeps an amount's as they are); **7 days** is the default. Each (sensor, range) is cached for 5 minutes like the bed's trend, refreshed with the polled list after that, never while hidden; a poll that brings nothing new keeps the same entry, and an unchanged sensor list keeps the same object (`fetchSensors` compares the body), so the chart does not re-render. Day labels name the year (the year range always crosses one); "last 12 months", not "last year".
  - **Raw gaps** mirror the server's staleness limit (`stalenessLimitS`: a day for on-change sensors, 3 intervals but at least an hour for periodic ones): a value holds until the next one, never longer than the limit, never past now and, for the last value, never past `staleAfter`. Hourly and daily buckets: a missing bucket is a gap; the current hour (day) is no gap until it has ended.
  - **Sums are bars** (rain, water meters): an hour without a row is empty, not a gap (a rain gauge reports only when it rains). **Valves**: open/closed per value, raw with exactly two ticks (`yTicks`); hourly and daily means read as the share of the time open (0–100 %).
  - **Thin buckets** (coverage < 50 %) are dashed, named in the legend; gaps are hatched muted bands, named "No data" in the legend and listed as rows in the table, so nothing is told by colour alone. The chart starts at the assignment's `assignedAt` (§6.2): the time before is not a gap.
  - **Text alternative**: the chart's accessible name is a summary (range, lowest and highest, latest or total, number of gaps, the dry threshold; "latest" is the sensor's current value for levels while it is fresh, the last bucket otherwise), the keyboard walks the points (arrows in both axes; Escape leaves a shown point and otherwise belongs to the dialog) (aria-valuetext with the time, the value, min–max, "partly measured"), and a visible **Show as table** button opens a real table (every point and gap) for everyone, not only screen readers.
  - **SensorDetail** is a dialog (`ui/Modal`, Android back closes it) with the current value and its age, a sensor picker when a chip groups several, the range switch and the chart; opened from a **History** button in each bed chip, from a map badge and from the weather page's rows. A failed request keeps the last answer ("As of 12:04") or offers a retry.
  - **Measured rain in the advice**: when the hot-dry rule does not apply, ≥ 5 mm in the last 24 hourly buckets of a whole-garden rain sensor (the wettest garden) give `watering-rain` with "x mm fell" (`wateringRainFell`, and a covered-beds variant). It also replaces the high-need reminder ("no rain forecast") — the beds were watered. Hot, dry days ahead still win: 5 mm do not last them. The id stays `watering-rain`, so a "Not today" covers both texts.
  - **Weather page card** "Measured in the garden" shows whole-garden sensors only (air temperature, humidity, rain counters); bed and greenhouse sensors are the sensor card's. 24 h low/high come from the hourly extremes plus the current value; rain today from the garden's local midnight (`sensorSeries.localMidnight` with `gardenTimeZone()`, the one helper for every "today") and over 7 days, the row greyed with "No data" / "Stale" when its sensor is, beside the forecast's chance of rain for today (the forecast has no amount). One request for the 7-day hourly series of these sensors. The card also shows while the forecast fails.
  - **Heute's weather card** gets one line, "Im Garten gemessen: Luft 12 °C · Feuchte 64 % · vor 4 Min.", for the active garden's whole-garden air temperature and humidity (fresh values only; another garden's are never shown instead); rain today, greenhouses and the driest bed stay in the sensor card, so nothing is said twice.
  - **Map badges**: one per bed or map object (not per sensor: a bed with moisture, soil temperature and battery would carry three pills), showing the group an open warning is about, else the first by kind (moisture, temperature, humidity …), with "+n" for the others; counters get none. The tone and the triangle come only from warnings and dangers of the **same sensor alerts as Heute's sensor card, without those hidden by "Not today"** (same groups, same dismissal); info alerts and a stale value never tint. Whole-garden sensors go to a corner legend (bottom left, above the scale bar), each a button to its history.
  - **Clutter**: placed per zoom bucket (not every wheel tick), at the bucket's smallest scale (the places shrink within it while the pills keep their size, so what is apart there is apart over the whole bucket; the bed-name rule uses the bucket's own scale), and only again when the badges' content changes (compared by value; the ages are a separate input), in priority order — danger, warning, then by kind, larger places first; a badge that would cover a placed one or a bed name is left out, and so is one on a place narrower than a bed name needs (`MAP_NAME_MIN_PX`) unless it carries an alert; the legend counts them ("2 sensors hidden at this zoom").
  - **Interaction**: a tap, Enter or Space opens the history; the viewport treats `[data-site-badge]` like an object (no background tap, no deselect; a drag pans, with the mouse too, since a badge cannot be dragged; a double tap does not zoom). The badges are hidden while drawing, calibrating, aligning or setting north, and switched off with the **Sensors** toolbar toggle (`?sensors=0`, a replace like `?sun=1`; shown only when the garden has badges).
  - **Heute's site plan**: the same pill in the bed's pin row (180 px wide when the bed has a badge, 120 px otherwise), part of the bed's link (a tap opens the planner, as for the pins); the link's name gains the badge's words. The packed plan (gardens without a map) shows none.
  - **No new persisted setting**: the layer switch lives in the URL.
  - **Review round 1**: `rain24h` is exactly the 24 latest hourly buckets; the sensor rules run once per poll for all of Heute's cards (the last result is shared when the inputs are the same objects; `usePlantMap` hands every caller the same map). Fixed on the way: the high-need watering reminder is gated by rain that reaches the beds (all covered: the reminder stays and says the rain does not reach them, `wateringHighNeedPlantsCovered`).

## 18. Open questions (with recommendations)

1. **Irrigation control?** Not in Phase 7 (§11.4). Later, if asked: an opt-in list of HA scripts (`HA_ALLOWED_SCRIPTS`) with a confirmation, never raw MQTT publish.
2. **Push notifications and quiet hours?** Delegate to Home Assistant; if Gardener notifies itself one day, move the rules to the server and add quiet hours then.
3. **Sensor positions on the map?** Derived from assignments in Phase 7; a `sensor` site object needs its own design (synced site vs server sensor).
4. **Soil-moisture calibration?** An optional two-point calibration per sensor after PR 3, in `overrides`; until then the per-bed threshold carries the difference.
5. **Readings in the JSON backup?** No; back up the Docker volume. A CSV export per sensor is a cheap follow-up.
6. **SSE live updates?** No; 60 s polling fits garden time scales.
7. **Retention defaults?** 14 days raw / 3 years hourly (year-over-year comparisons later, ≈ 1.8 MB per sensor).
8. **Exact day buckets in :30/:45 zones?** Accept the approximation; exact buckets would need 15-minute rows (4× the hourly table) for a few zones.
9. **Illuminance and conductivity?** Add the kinds when a view uses them (light hours per bed next to the sun layer, fertiliser hints); the ingest path makes that a table entry plus units.
10. **History backfill from HA on accept?** A possible follow-up via `GET /api/history/period` (bounded, written into hourly rows); not needed for the first version, since recording starts at accept.
11. **Log irrigation runs automatically?** Manual one-tap in PR 5; an automatic option only if users ask (the run id makes dedupe across devices possible).

### Pre-existing issues found while designing (follow-ups, not part of Phase 7)
12. **No schema version in `db.ts`.** PR 1 introduces `user_version`.
13. **`express.json({ limit: "5mb" })` for every route.** Recommend the 5 MB parser on `/api/sync` only and 64 KB elsewhere (small independent PR).
14. **The final Docker stage runs Node as root** (no `USER`). With long-lived outbound connections, recommend a non-root user for Node (independent hardening PR).

### Critical files for implementation
- backend/src/db.ts, backend/src/app.ts, backend/src/index.ts, backend/src/routes/sync.ts (orphan update), new backend/src/iot/* and backend/src/routes/sensors.ts
- src/lib/backendFetch.ts and src/lib/syncToken.ts (transport and pause rules), new src/lib/sensors.ts, src/types/sensor.ts
- src/lib/weatherAlerts.ts (`detectGreenhouseAlerts` ids, `TYPE_RANK`), src/components/weather/alerts.ts, src/components/weather/frost.tsx (`FrostTaskButton`), new src/lib/sensorAlerts.ts and src/hooks/useGardenAlerts.ts
- src/components/dashboard/Dashboard.tsx and WeatherCard.tsx, src/components/settings/SettingsPage.tsx, src/components/planner/BedOverviewCard.tsx, src/components/water/WaterTracker.tsx, src/components/site/SiteRenderer.tsx
- src/components/ui/charts/Sparkline.tsx and scale.ts, src/lib/format.ts, src/lib/units.ts
- src/store/settingsSlice.ts and src/store/index.ts (`AlertConfig.sensorAlerts`, `alertsDismissed`), src/types/water.ts
- docker-compose.yml, Dockerfile, .github/workflows/ci.yml
