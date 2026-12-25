# Design: IoT sensors (issue #125 item 6, roadmap Phase 7)

Status: proposal · Base: `main` at `9ad5e8e` (property map PR 0–6 and the sync-token fix #153 merged) · Target file: `docs/design/iot.md`

Issue #125 asks for "MQTT, ESPHome and Home Assistant integration for environmental monitoring, including soil moisture, temperature, humidity, rainfall and irrigation". This document designs that as a feature of the Docker backend, read-only, and splits it into six independently mergeable PRs (§17).

## 0. Where things stand (what I read)

- **Backend** (`backend/src/`):
  - `app.ts` `createApp(opts)` builds the Express 5 app without listening (tests start it on a free port, `test/server.ts`). Options: `token`, `allowedOrigins`, an injectable clock `now`, `mediaTotalBytes`, `trustProxy`. Order: CORS, `express.json({ limit: "5mb" })` for **every** route, one `express-rate-limit` limiter (100/min per client) on `/api/`, then `createAuth(token)`, then the routers, `notFound`, `errorHandler`.
  - `index.ts` reads the env (`GARDENER_TOKEN`, `ALLOWED_ORIGINS`, `TRUST_PROXY` via `parseTrustProxy`, which throws a message naming the variable for a bad value) and handles SIGTERM/SIGINT: close the server, `closeDb()`, exit 0 (the CI smoke test checks the exit code).
  - `db.ts`: one `better-sqlite3` connection, `journal_mode = WAL`, schema by `CREATE TABLE IF NOT EXISTS` in `migrate()`. There is **no schema version** (`user_version` unused) and `synchronous` is the default `FULL`. `getDb()` reopens after `closeDb()`; `DB_PATH` is read when the database opens (`:memory:` in tests).
  - `routes/sync.ts` stores one snapshot (`state_snapshot`) plus every garden again in `gardens`; after each push it touches media refs and runs the media GC in the same transaction (`media.ts` `extractMediaIds`, `createMediaGc`).
  - `routes/media.ts` is the model for a hardened route: an id regex checked before the body is read, Zod `.strict()` bodies, its own extra limiter for expensive requests, `{ error }` JSON bodies with precise 4xx codes. Limits live in `limits.ts` (no imports).
  - `middleware/auth.ts`: optional bearer token, constant-time compare, `/api/health` open.
  - Dependencies: `better-sqlite3`, `cors`, `express`, `express-rate-limit`, `zod`. Tests: `node --test` with `tsx`, a fake clock (`test/server.ts` `fakeClock`).
- **Docker**: one image (`Dockerfile`): nginx serves `dist/` and proxies `/api/` to Node on 127.0.0.1:3001 (`docker/nginx.conf`, `client_max_body_size 8m`, `X-Forwarded-For`). `docker-compose.yml` has one service and a `gardener-data` volume. Node 26 in the image and in CI, so the global `WebSocket` client is available without a dependency.
- **Client and backend** (`src/lib/backendFetch.ts`, `src/lib/syncToken.ts`, `src/hooks/useBackendSync.ts`):
  - The backend is used only when `backendUrl` is set in Settings (persisted, device-local). `useBackendAvailable` probes the same origin only to decide whether Settings shows the sync section.
  - `backendFetch(serverUrl, path, init)` is the one way to talk to the backend: it adds the token entered for exactly that URL, never on `/api/health`, records 401s per URL + token, and `isBackendAuthBlocked(url)` pauses sync and media sync until the token changes (#153).
  - The sync pushes the whole store snapshot (collections + `SETTINGS_KEYS`) with a 2 s debounce; health is polled every 30 s.
- **Store**: `PERSISTED_KEYS` in `store/index.ts`; `alerts: AlertConfig` (`frostAlertEnabled`, `frostThresholdC`, `wateringReminders`, `greenhouseAlerts`, `weeklyDigest`) is persisted and synced as one object, replaced wholesale by persist hydration and by `applySnapshot`, so a new key is `undefined` on data from older builds. `siteHintDismissed` shows the pattern for device-only flags.
- **Garden model** (`src/types/garden.ts`): `Garden.beds[]`, `Bed.environmentType` (`greenhouse`, `polytunnel`, `cold_frame`, … with `greenhouseConfig`), `Bed.cells` derived from `plantings`; `Garden.site` with `SiteObject` kinds incl. `greenhouse`, `irrigation`, `water` (`types/site.ts`). Plants carry `waterNeed: "low" | "medium" | "high"` (`types/plant.ts`).
- **Water** (`types/water.ts`, `store/waterSlice.ts`, `components/water/WaterTracker.tsx`): manual `WaterEntry { bedId, gardenId, date, liters, method: manual|hose|drip|sprinkler|rain, duration? }`, synced and exported.
- **Weather alerts** (`lib/weatherAlerts.ts`): pure functions (`detectFrostAlerts`, `summarizeFrost`, `frostRiskByBed`, `detectGreenhouseAlerts`, `generateWateringAdvice`, `getAllAlerts`, `groupAlerts`) returning `WeatherAlert { id, type, severity, titleKey, descriptionKey, params }`; `components/weather/alerts.ts` `useWeatherAlerts` / `useAlertText` / `ALERT_ICON`; `components/weather/frost.tsx` `FrostTaskButton` creates a deduplicated task (same title and due date) or links to the existing one.
- **Heute** (`components/dashboard/Dashboard.tsx`): `TodayTasks`, `PlannedThisWeek`, `WeatherCard` (alerts via `useWeatherAlerts`), harvest/sow tabs, key figures, `GardenMap` / `SiteOverview` (property map from Phase 6).
- **Charts** (`components/ui/charts/`): `Sparkline` (values only, no gaps, no axis), `BarChart`, `Meter`, `KeyFigures`, `HowCalculated`, `scale.ts` (`niceScale`, `useElementWidth`, `SERIES_*`). Plain SVG, no chart library.
- **Formatting** (`lib/format.ts`, `hooks/useFormat`): `formatTemperature`, `formatTemperatureDelta`, `formatVolume`, `formatLength`, `formatPercent`, `formatNumber`, `formatTime`, `formatDate(…, "relative")`; `lib/units.ts` converts metric storage to imperial display. No flow, rain-depth or illuminance formatter yet.
- **Locales**: de (default), en, es, fr, sv (`public/locales/*/translation.json`), checked by `src/test/i18n.test.ts`.
- **E2E** (`e2e/`, Playwright against `npm run preview`, no backend): specs seed `localStorage` and stub network with `page.route` (e.g. `site-aerial.spec.ts`).

## 1. Goals and non-goals

### Goals
1. The Docker backend **collects sensor readings** from an MQTT broker (Home Assistant MQTT discovery, ESPHome and Zigbee2MQTT through the same discovery, plain topics with a manual mapping) and, as an alternative, from **Home Assistant's WebSocket API** with a long-lived token.
2. Readings are stored compactly in SQLite with **downsampling and retention**, within a stated size budget.
3. The user **accepts** discovered sensors and **assigns** them to a bed, a site object (greenhouse) or a whole garden.
4. Readings show up where they matter: the **bed** (planner panel, map), the **weather** page (measured rain, air temperature), the **water** page (irrigation runs), with sparklines and a detail chart.
5. **Alerts on "Heute"**: dry soil per bed (threshold from the crops, overridable), measured frost in a greenhouse, irrigation ran / failed, sensor silent; each can become a task ("Water bed X").
6. Invisible and request-free in the static Pages build, in the store apps without a backend URL, and against an older backend.

### Non-goals (Phase 7)
- **Controlling anything.** No MQTT publish, no Home Assistant service calls, no valve switching (§11.4, Q1).
- Push notifications (and therefore quiet hours for them); alerts are shown in the app (§10.5, Q2).
- ESPHome's native API (protobuf + Noise encryption) directly; ESPHome devices are reached through MQTT or through Home Assistant.
- Readings in the Zustand store, the sync snapshot or the JSON backup. They are server data; the backup is the Docker volume (Q5).
- Real-time streaming (SSE/WebSocket to the browser). Garden data changes over minutes; polling is enough (§9.4).
- Sensor positions as their own site objects on the map (Q3).

## 2. Decisions at a glance

| Question | Decision |
|---|---|
| Where it runs | Backend only, a long-lived `IotService` started by `index.ts` (not by `createApp`), passed to `createApp({ iot })` for the routes. Without `MQTT_URL` and `HA_URL` nothing starts and `/api/sensors` answers `{ sources: [] }`. |
| MQTT library | **mqtt.js** (`mqtt` v5), loaded by `await import("mqtt")` only when `MQTT_URL` is set, behind a small `MqttTransport` interface (§4.1). |
| Home Assistant | WebSocket API with Node's global `WebSocket` (no dependency): `auth`, `get_states`, `subscribe_entities` filtered to accepted/candidate entity ids. REST only for an optional 10-day history backfill when a sensor is accepted (PR 4). |
| Discovery | HA MQTT discovery configs (`<prefix>/<component>/[<node>/]<object>/config`, retained) are the one discovery format: ESPHome (`mqtt: discovery: true`, the default) and Zigbee2MQTT publish them too. `value_template` is supported as a **small, safe subset**, never evaluated as Jinja (§4.3). Plain topics via a manual mapping. |
| Consent | Discovered sensors start **`pending`**: latest value in memory only, nothing written to the readings tables. The user accepts a sensor → it records. Bounds storage and makes the topic allowlist explicit. |
| Units | Stored in canonical metric units (°C, %, mm, mm/h, lx, l, l/min, µS/cm); unknown units are refused, not guessed. Display through `useFormat` (new `formatRain`, `formatFlow`, `formatIlluminance`). |
| Storage | `sensors`, `readings_raw` (14 days), `readings_hourly` (3 years), `irrigation_runs`, `sensor_assignments`, `kv`. `WITHOUT ROWID` tables keyed by `(sid INTEGER, ts INTEGER)`. Batched writes every 10 s in one transaction. `synchronous = NORMAL` (WAL). `PRAGMA user_version` introduced. |
| Days | No daily table: `resolution=day` is aggregated at query time from hourly rows in the client's IANA time zone. |
| Assignments | In the **backend DB** (`sensor_assignments`), with validity intervals, not in the synced garden state (§6.1). Orphans (bed deleted) are detected from the pushed snapshot and pruned after 30 days. |
| Alerts | Evaluated on the **client** in a pure `lib/sensorAlerts.ts` (like `weatherAlerts.ts`, uses the plant catalog), stateless hysteresis by replaying the last 24 h. Irrigation runs are derived on the **server** (they need continuous data). |
| Thresholds | Default dry threshold from the bed's growing crops (`waterNeed`), optional per-assignment override `dryBelowPct` stored with the assignment; greenhouse frost uses `alerts.frostThresholdC`. |
| API | `GET /api/sensors` (list + latest + source status), `GET /api/sensors/readings?ids&from&to&resolution&tz` (batched, point-capped), `PATCH /api/sensors/:id`, `POST /api/sensors` (manual topic), `PUT/DELETE /api/sensors/:id/assignment`, `GET /api/sensors/runs`. Behind `GARDENER_TOKEN` and the shared limiter; errors `{ error, code }`. |
| Client transport | `backendFetch` only; paused by `isBackendAuthBlocked`; polling 60 s while visible and a consumer is mounted; never on the same-origin probe. |
| Security | Broker and HA credentials only in env (or `*_FILE` for Docker secrets), never in an API response or log. Read-only by construction (the transport interface has no publish). Payload caps, finite/physical-range checks, prototype-safe JSON paths, per-topic and global rate limits. |
| Irrigation control | Out of scope for Phase 7 (Q1). |

## 3. Sensor kinds and normalization

### 3.1 Kinds

```ts
// backend/src/iot/types.ts and src/types/sensor.ts (same literal unions; parity test §15)
export type SensorKind =
  | "soil_moisture"   // %, volumetric or the sensor's own 0–100 scale
  | "temperature"     // °C; medium says where (air / soil / water)
  | "humidity"        // % relative humidity
  | "rain"            // mm; a counter (total_increasing) or an amount per message
  | "rain_rate"       // mm/h
  | "illuminance"     // lx
  | "conductivity"    // µS/cm (Mi Flora and similar plant sensors)
  | "battery"         // %
  | "water_volume"    // l; counter of an irrigation water meter
  | "water_flow"      // l/min
  | "valve";          // 0 = closed, 1 = open (irrigation valve or relay)

export type SensorMedium = "air" | "soil" | "water";
export type SensorValueMode = "gauge" | "counter";  // counter: hourly rows hold deltas, resets handled (§5.3)
```

`temperature` has no soil/air split in HA, so `medium` is set by the user, suggested from the name (`/soil|boden|sol|suelo|jord/i` → soil). `rain` and `water_volume` are `counter` when the discovery says `state_class: total_increasing | total`, otherwise `gauge` (an amount per message, summed per hour).

### 3.2 Canonical units and accepted input units

| Kind | Stored | Accepted `unit_of_measurement` (converted on ingest) | Physical range (else dropped) |
|---|---|---|---|
| soil_moisture, humidity, battery | % | `%` | 0 … 100 |
| temperature | °C | `°C`, `°F`, `K` (also `C`, `F`, `ºC`) | −60 … 90 |
| rain | mm | `mm`, `cm`, `in` | 0 … 10⁶ (counter) / 0 … 500 per message |
| rain_rate | mm/h | `mm/h`, `in/h` | 0 … 500 |
| illuminance | lx | `lx`, `klx`, `fc` | 0 … 200,000 |
| conductivity | µS/cm | `µS/cm`, `uS/cm`, `mS/cm` | 0 … 20,000 |
| water_volume | l | `L`, `l`, `mL`, `m³`, `gal` (US), `ft³` | 0 … 10⁹ |
| water_flow | l/min | `L/min`, `L/h`, `m³/h`, `gal/min` | 0 … 1,000 |
| valve | 0/1 | payloads `ON/OFF`, `open/closed/opening/closing`, `1/0`, `true/false` (or the discovery's `payload_on/off`, `state_open/closed`) | – |

- A discovered sensor with an unknown unit stays `pending` with `problem: "unit"` and cannot be accepted until the user picks a unit from the kind's list (manual override, `PATCH`).
- `unavailable`, `unknown`, `nan`, `None`, empty payloads are **gaps**, never zero.
- Values are rounded on ingest to the kind's resolution (0.1 % / 0.01 °C / 0.1 mm / 1 lx / 0.01 l) so the dedupe in §5.2 is stable.

### 3.3 Display (client)

- Temperature: `f.formatTemperature`; flow: new `formatFlow(lPerMin)` (l/min ↔ gal/min) and rain depth: new `formatRain(mm)` (mm ↔ in, two decimals in imperial) in `lib/format.ts` + `createFormatter`, with `MetricUnit` gaining `"mm"` and `"lmin"` in `lib/units.ts` (`toDisplay`, `fromDisplay`, `unitSymbol`) so `UnitInput` can edit thresholds; volume: `formatVolume`; percentages: `formatPercent(v / 100)`; illuminance: new `formatIlluminance(lx)` (`12,3 klx` above 10,000), conductivity: `formatNumber` + "µS/cm" (no imperial form).
- Tests extend `src/test/format.test.ts` and `units.test.ts` (round trips, rounding, imperial).

## 4. Sources

### 4.1 MQTT client: mqtt.js, decided

Options considered:
- **mqtt.js v5** (`mqtt`): the standard Node client, MIT, pure JavaScript (no native build, works on the Alpine image and on 32-bit ARM where `better-sqlite3` already needs a compile), MQTT 3.1.1 and 5, TLS, `mqtt(s)://` and `ws(s)://`. Cost: about two dozen transitive packages (some only for its CLI). The PR lists `npm ls --omit=dev` before/after, runs `npm audit --audit-level=high` (CI already does for `backend/`), and pins the major (`^5`).
- `mqtt-packet` + our own `net`/`tls` socket: fewer packages, but keep-alive, reconnect, QoS 1 acks, TLS options and MQTT 5 properties become our code. Rejected: more risk than the packages save.
- A broker-embedded approach (aedes inside Gardener): rejected, users already run Mosquitto or the HA add-on.

To contain the dependency:
- `backend/src/iot/mqtt.ts` defines
  ```ts
  export interface MqttTransport {
    subscribe(filters: string[]): Promise<void>;
    unsubscribe(filters: string[]): Promise<void>;
    onMessage(handler: (topic: string, payload: Buffer, retained: boolean) => void): void;
    onStatus(handler: (s: SourceStatus) => void): void;
    close(): Promise<void>;
  }
  ```
  There is deliberately **no `publish`** (read-only by construction; a test greps the `iot/` sources for `.publish(`). The mqtt.js adapter is the only file that imports `mqtt`, via `await import("mqtt")` when `MQTT_URL` is set, so the dependency is not even loaded otherwise.
- Connection options: `clean: true` (no queued backlog flood after downtime), `keepalive: 60`, `reconnectPeriod: 0` (our own backoff below), `connectTimeout: 15 s`, `protocolVersion: 4` by default (`MQTT_PROTOCOL=5` optional), TLS from `MQTT_CA_FILE` / `MQTT_CERT_FILE` / `MQTT_KEY_FILE`, `rejectUnauthorized` true unless `MQTT_TLS_INSECURE=true` (logged as a warning at start).
- **Backoff**: on `close`/`error`, reconnect after 1, 2, 4 … 60 s with ±20 % jitter; reset after 5 minutes connected. A CONNACK refusal for bad credentials or "not authorized" (3.1.1 codes 4/5, MQTT 5 `0x86`/`0x87`) waits 5 minutes and shows `state: "auth_failed"` in `/api/sensors` (§7.2); credentials are never part of the status.
- **Client id**: `MQTT_CLIENT_ID`, default `gardener-<8 hex>` generated once and stored in `kv`, so a second Gardener container (or a restart racing the old session) does not kick the first one off the broker.
- QoS 0 subscriptions for states, QoS 1 for discovery configs.

### 4.2 Topics and the allowlist

The service never subscribes to `#`. It subscribes to:
1. Discovery: `<MQTT_DISCOVERY_PREFIX>/+/+/config` and `<prefix>/+/+/+/config` (default prefix `homeassistant`), only when `MQTT_DISCOVERY` is not `false`.
2. The `state_topic` (and `availability_topic`s) of **relevant** discovered entities (§4.3) — accepted ones always; pending ones up to 500 topics, so the settings list can show a live value.
3. Manually mapped topics (§4.4), which must match one of the filters in `MQTT_TOPICS` (comma-separated, wildcards allowed, default empty = no manual topics). A manual topic itself may not contain wildcards.

A state topic named in a discovery config is subscribed only if it has no wildcard, is ≤ 256 bytes, and (when `MQTT_TOPICS` is set) matches it, so a crafted discovery config cannot make Gardener subscribe to `#` or to another tenant's tree on a shared broker.

### 4.3 Home Assistant MQTT discovery (also ESPHome and Zigbee2MQTT)

`backend/src/iot/discovery.ts` `parseDiscovery(topic, payload): DiscoveredEntity | Removal | null`, pure:
- Payload ≤ 16 KB, JSON object, abbreviations expanded for the keys we read (`stat_t`, `dev_cla`, `unit_of_meas`, `val_tpl`, `uniq_id`, `avty_t`, `avty`, `pl_avail`, `pl_not_avail`, `stat_cla`, `dev`, `json_attr_t` ignored). An **empty retained payload** is a removal: the sensor gets `removed_at`, its data stays.
- Components read: `sensor`, `binary_sensor`, `valve`, `switch`. Relevance:
  - `sensor` with `device_class` ∈ {`moisture`, `temperature`, `humidity`, `precipitation`, `precipitation_intensity`, `illuminance`, `conductivity`, `battery`, `water`, `volume`, `volume_flow_rate`} → the kind of §3.1;
  - `sensor` **without** `device_class` (common for ESPHome soil-moisture lambdas) but with a unit of §3.2 and a name matching the kind heuristics (`/soil|moist|feucht|humid|humed|fukt/i` for `%`) → candidate with `suggestedKind`;
  - `binary_sensor` with `device_class: moisture` (rain detector, kind `rain` as wet/dry is not supported in Phase 7, ignored) or `running`/`opening` named like a valve → `valve`;
  - `valve` (HA 2024.1+) → `valve`; `switch` only when its name matches `/valve|irrigation|sprinkler|ventil|bewässer|riego|arros|bevattn/i` → candidate `valve`.
  - Everything else is ignored and not stored. At most **2,000** discovered entities are tracked; beyond that new ones are ignored and the status says so.
- **Battery** entities of the same `device.identifiers` are linked to the main sensor (`batterySid`), not offered as their own row unless the user expands the device.
- **`value_template` subset**, parsed by a tiny tokenizer, never `eval` or a template engine:
  - `{{ value }}`, `{{ value_json.a }}`, `{{ value_json.a.b }}`, `{{ value_json['a'] }}`, `{{ value_json["a"][0] }}` (max depth 4, key length ≤ 64, keys `__proto__`, `prototype`, `constructor` refused);
  - optional filters `| float`, `| float(0)`, `| int`, `| round(n)`, `| default(x)` (numeric x), and one multiplication or division by a numeric literal (`* 100`, `/ 1000`), which covers Zigbee2MQTT and most ESPHome configs;
  - anything else (`if`, `states(...)`, `is_state`, filters not listed) → `problem: "template"`; the user can set a JSON path manually (§4.4).
- `availability` / `availability_topic`: `payload_available` / `payload_not_available` (default `online` / `offline`), `availability_mode` `all|any|latest`; stored as `available` on the sensor.
- **Retained state messages** (the broker replays them on connect, without a timestamp) update the in-memory latest value with `retained: true` but are **never written as readings**: their time is unknown and a reconnect would otherwise add a fake point at the reconnect time.

### 4.4 Plain topics (manual mapping)

`POST /api/sensors` creates a sensor from `{ topic, kind, medium?, unit, valuePath?, name, valueMode? }`. `valuePath` is the same safe path syntax as the template subset (`a.b`, `a[0]`), absent = the payload is the number. This covers ESPHome without discovery (`<node>/sensor/<name>/state`), Tasmota (`tele/<dev>/SENSOR` with `valuePath: "AM2301.Temperature"`) and custom microcontroller code.

### 4.5 Home Assistant WebSocket API (PR 4)

For setups without MQTT (ESPHome via the native API, ZHA, Bluetooth plant sensors), `backend/src/iot/homeassistant.ts`:
- `HA_URL` (`http(s)://host:8123`, converted to `ws(s)://…/api/websocket`), `HA_TOKEN` or `HA_TOKEN_FILE` (a long-lived access token).
- Flow: `auth_required` → `{type:"auth", access_token}` → `auth_ok` (an `auth_invalid` → `state: "auth_failed"`, retry after 5 minutes); `get_states` every 10 minutes for discovery (same relevance rules as §4.3 on `attributes.device_class`, `unit_of_measurement`, `state_class`, `friendly_name`); `subscribe_entities` with `entity_ids` = accepted ids + up to 500 candidates, re-issued when the set changes. Unlike `subscribe_events state_changed`, this does not stream every power meter of the house through Gardener.
- Reading time = the entity's `lu`/`last_updated` (clamped to [now − 1 h, now + 1 min]), better than receive time.
- **Allowed outgoing message types** are `auth`, `get_states`, `subscribe_entities`, `unsubscribe_events`, `ping`. A test asserts nothing else is ever sent (no `call_service`, no `fire_event`).
- HA has no read-only tokens. The README recommends a **dedicated non-admin HA user** for Gardener's token and states that the token can control the HA instance if it leaks; it lives only in the backend env.
- Backfill: when a HA sensor is accepted, `GET /api/history/period/<now−10d>?filter_entity_id=<id>&minimal_response&no_attributes` once, written straight into hourly aggregates (and raw for the last 14 days at most), capped at 20,000 states.
- Same reconnect/backoff as §4.1; same ingest pipeline from `IngestEvent` on (§5.1), so both sources share normalization, limits and storage.

### 4.6 Configuration (env)

| Variable | Default | Meaning |
|---|---|---|
| `MQTT_URL` | – | `mqtt://`, `mqtts://`, `ws://`, `wss://` broker URL. Unset = no MQTT. A URL with credentials in it is refused at start (use the variables below). |
| `MQTT_USERNAME`, `MQTT_PASSWORD` / `MQTT_PASSWORD_FILE` | – | Broker credentials. `*_FILE` reads a Docker secret; setting both forms is an error. |
| `MQTT_CLIENT_ID` | `gardener-<hex>` (stored) | Client id. |
| `MQTT_CA_FILE`, `MQTT_CERT_FILE`, `MQTT_KEY_FILE` | – | TLS trust and client certificate. |
| `MQTT_TLS_INSECURE` | `false` | Skip certificate verification (warning at start). |
| `MQTT_PROTOCOL` | `4` | `4` (3.1.1) or `5`. |
| `MQTT_DISCOVERY` / `MQTT_DISCOVERY_PREFIX` | `true` / `homeassistant` | HA discovery. |
| `MQTT_TOPICS` | – | Allowlist of filters for manual topics and, when set, for discovered state topics. |
| `HA_URL`, `HA_TOKEN` / `HA_TOKEN_FILE` | – | Home Assistant WebSocket source. |
| `IOT_RAW_DAYS` / `IOT_HOURLY_DAYS` | `14` / `1095` | Retention (§5.4); bounded 1–90 and 30–3,650. |
| `IOT_MAX_SENSORS` | `100` | Accepted sensors at most. |
| `IOT_MAX_DB_MB` | `1024` | Above this database size, raw inserts stop (hourly continue) and the status says so. |

`backend/src/iot/config.ts` `parseIotConfig(env)` validates everything with Zod and throws a message naming the variable (as `parseTrustProxy` does); `index.ts` fails fast at start. A secret's value never appears in a message.

## 5. Storage

### 5.1 Ingest pipeline

```
MqttTransport / HaClient → IngestEvent { key, ts, raw, retained }
  → limiter (§11.3) → normalize (kind, unit, range, rounding) → latest (memory + sensors row every 5 min)
  → if accepted and not retained: dedupe (§5.2) → write buffer → flush every 10 s or 1,000 rows (one transaction)
  → rollup (hourly upsert in the same transaction) → run detector (valves/flow, §8)
```

All of it lives in `backend/src/iot/` (`service.ts`, `ingest.ts`, `normalize.ts`, `store.ts`, `runs.ts`, `limiter.ts`); everything except the transports is pure or takes `db` and `now`, so tests drive it without a broker.

### 5.2 Schema (`db.ts` `migrate`, `PRAGMA user_version` 0 → 1)

```sql
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sensors (
  sid INTEGER PRIMARY KEY,                 -- compact key for the readings tables
  id TEXT NOT NULL UNIQUE,                 -- public id: "mq-" | "ha-" | "tp-" + 16 hex of sha256(source key)
  source TEXT NOT NULL,                    -- "mqtt" | "ha" | "topic"
  source_key TEXT NOT NULL UNIQUE,         -- unique_id, entity_id or topic (shown as the origin, §11.2)
  status TEXT NOT NULL DEFAULT 'pending',  -- "pending" | "accepted" | "ignored"
  kind TEXT, medium TEXT, value_mode TEXT NOT NULL DEFAULT 'gauge',
  name TEXT NOT NULL, device_name TEXT, device_key TEXT,
  config TEXT NOT NULL,                    -- JSON: state topic, template/path, unit, payload_on/off, availability
  overrides TEXT,                          -- JSON: user's kind/unit/path/name
  battery_sid INTEGER,
  last_value REAL, last_ts INTEGER, available INTEGER,
  problem TEXT,                            -- "unit" | "template" | "range" | null
  discovered_at INTEGER NOT NULL, accepted_at INTEGER, removed_at INTEGER
);

CREATE TABLE IF NOT EXISTS readings_raw (
  sid INTEGER NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,   -- ts: unix seconds
  PRIMARY KEY (sid, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS readings_hourly (
  sid INTEGER NOT NULL, hour INTEGER NOT NULL,                       -- unix seconds / 3600
  n INTEGER NOT NULL, sum REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, last REAL NOT NULL,
  PRIMARY KEY (sid, hour)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS irrigation_runs (
  sid INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER,
  liters REAL, outcome TEXT NOT NULL,                                -- "running" | "ok" | "no_flow" | "too_long" | "offline"
  PRIMARY KEY (sid, started)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sensor_assignments (
  sid INTEGER NOT NULL, since INTEGER NOT NULL, until INTEGER,
  garden_id TEXT NOT NULL, bed_id TEXT, site_object_id TEXT,         -- one target: garden, bed or site object
  dry_below_pct REAL, orphaned_at INTEGER,
  PRIMARY KEY (sid, since)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sensor_assignments_open ON sensor_assignments (until, garden_id);
```

- **Primary keys are the indexes.** Every query is "one sensor, a time range" (`WHERE sid = ? AND ts BETWEEN ? AND ?`), retention deletes per sensor (`WHERE sid = ? AND ts < ?`), so no secondary index is needed on readings.
- **Dedupe before write** (raw only): a value is written when ≥ 60 s have passed since the last written one for that sensor, or when it differs by at least the kind's step (1 % moisture/humidity, 0.2 °C, 0.1 mm, 5 % of the last illuminance, any valve change), with ≥ 10 s spacing. Valve changes are always written. Every accepted value (written or not) still feeds the hourly aggregate, so min/max stay exact.
- **Counters** (`value_mode = counter`): the hourly row's `sum` is the sum of deltas within the hour; a value lower than the previous one is a reset and counts as `delta = value`. Raw keeps the counter itself.
- **Pragmas**: `synchronous = NORMAL` (safe with WAL: a power cut can lose the last commit, never corrupt; sync snapshots are re-pushed by the client anyway), `wal_autocheckpoint` default. Rationale: a write every 10 s with `FULL` fsyncs twice per commit on an SD card.
- `user_version` is new: `migrate()` keeps its `IF NOT EXISTS` statements and adds numbered steps after them, so later column changes have a place to go. Older databases (version 0) get the IoT tables; nothing existing changes.

### 5.3 Write batching and the event loop

- `better-sqlite3` is synchronous. A flush of ≤ 1,000 rows in one prepared-statement transaction takes a few milliseconds on a Raspberry Pi 4; the 10 s interval keeps the loop free for HTTP.
- Hourly rollup in the same transaction: `INSERT INTO readings_hourly … ON CONFLICT(sid, hour) DO UPDATE SET n = n + excluded.n, sum = sum + excluded.sum, min = min(min, excluded.min), max = max(max, excluded.max), last = excluded.last`.
- On SIGTERM the service closes the transports and flushes the buffer **before** `closeDb()` (`index.ts` gains `await iot.stop()` in the handler, within the existing 5 s guard).
- If a flush throws (disk full), the buffer is dropped after 3 attempts with one log line, and the status shows `storage: "error"`; ingest goes on (latest values in memory).

### 5.4 Retention and size budget

- A maintenance tick every hour deletes, per sensor, raw rows older than `IOT_RAW_DAYS` and hourly rows older than `IOT_HOURLY_DAYS`, in chunks of 5,000 rows per statement so no lock is long. `ignored` sensors lose their readings at the next tick (with a 7-day grace, so an accidental "ignore" is reversible). `PRAGMA incremental_vacuum` is not used; the freed pages are reused.
- Size per accepted sensor, worst case (one value per minute, every value changes):

| Table | Rows | ≈ bytes/row (SQLite, WITHOUT ROWID) | ≈ size |
|---|---|---|---|
| raw, 14 days | 20,160 | 30 | 0.6 MB |
| hourly, 3 years | 26,280 | 55 | 1.4 MB |
| runs (valves, 4 runs/day, 3 years) | 4,400 | 40 | 0.2 MB |
| **per sensor** | | | **≈ 2 MB** |

Typical garden (6 soil sensors, a weather station with 4 values, 1 valve + 1 flow meter = 12 sensors): ≈ 25 MB after three years. At the cap of 100 accepted sensors: ≈ 200 MB. `IOT_MAX_DB_MB` (default 1 GB) stops raw inserts above the cap as a last guard.
- **Test** (`backend/src/iot/store.test.ts`): a fake clock writes 15 days of minute data for 3 sensors and 400 days of hourly data, asserts row counts after retention and that the database file stays under the budget × 1.25.

## 6. Assignments

### 6.1 Backend DB, not the synced garden state, decided

| | Backend DB | Synced garden state |
|---|---|---|
| Exists without a backend | No, and it has no meaning without one | Yes, dead data in the Pages build and in backups |
| Merge semantics | None (one server, one row per change) | New field in `mergeGarden` / `normalizeGardens`, persist and export paths, size budget |
| Server-side derivations (runs per bed, future notifications) | Possible | The server would have to parse the snapshot |
| History ("this sensor was in bed A until June") | Validity intervals | Only the current state |
| Bed deleted | Detected from the pushed snapshot (§6.2) | Same garden object |

The garden state stays untouched by Phase 7 except two optional fields (§13). The backend already reads snapshots for media refs, so reading bed ids is the same pattern.

### 6.2 Rules

- A sensor has **at most one open assignment** (`until IS NULL`); a bed, a site object or a garden can have many sensors. Re-assigning closes the open row (`until = now`) and opens a new one, so readings stay attributable.
- Target is exactly one of: `{ gardenId }` (weather station, garden-wide rain), `{ gardenId, bedId }`, `{ gardenId, siteObjectId }` (a greenhouse or water object on the map without a bed). The server checks the ids against the **latest snapshot** (`gardens` table): unknown garden or bed → 409 `unknown_target`.
- After each `POST /api/sync` (same transaction, like `touchMedia`), open assignments whose garden/bed/site object is missing from the snapshot get `orphaned_at = now` (and lose it again if the target reappears, e.g. undo of a delete); orphans older than 30 days are closed (`until = orphaned_at`). The client hides orphaned assignments immediately.
- `dry_below_pct` is the optional override for soil-moisture assignments (§10.2).

## 7. API

All routes under `/api/sensors`, mounted in `createApp` only when `opts.iot` is given (otherwise `GET /api/sensors` answers `200 { sources: [], sensors: [] }` so the client can tell "backend without IoT" from "older backend" = 404). Behind the shared limiter and `createAuth`. JSON bodies are tiny; Zod schemas are `.strict()` with string caps (names ≤ 100, topics ≤ 256, paths ≤ 128). Errors are `{ error: string, code: string }` (`code` is new and stable for the client; existing routes keep `{ error }`).

### 7.1 Types (shared shape; `src/types/sensor.ts` and `backend/src/iot/types.ts`)

```ts
export interface SourceStatus {
  kind: "mqtt" | "ha";
  state: "connecting" | "connected" | "backoff" | "auth_failed" | "error";
  since: string;              // ISO
  detail?: string;            // a fixed message key ("tls", "dns", "refused", "limit_entities"), never a raw error with hosts or credentials
}

export interface SensorDto {
  id: string;                 // ^(mq|ha|tp)-[0-9a-f]{16}$
  source: "mqtt" | "ha" | "topic";
  status: "pending" | "accepted" | "ignored";
  kind: SensorKind | null;    // null: not classified yet (suggestedKind set)
  suggestedKind?: SensorKind;
  medium?: SensorMedium;
  valueMode: SensorValueMode;
  name: string;
  device?: { name: string; key: string };
  origin: string;             // state topic or entity id, shown in the UI to tell sensors apart
  unit: string;               // canonical unit of §3.2
  latest?: { value: number; at: string; retained?: boolean };
  available?: boolean;
  battery?: { value: number; at: string };
  problem?: "unit" | "template" | "range";
  assignment?: AssignmentDto;
  removed?: boolean;
}

export interface AssignmentDto {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  since: string;
  dryBelowPct?: number;
  orphaned?: boolean;
}

export type Resolution = "raw" | "hour" | "day";
export interface SeriesDto {
  id: string;
  resolution: Resolution;
  valueMode: SensorValueMode;
  /** raw: [t, value]; hour/day gauge: [t, mean, min, max]; hour/day counter: [t, delta]. t = ISO bucket start. */
  points: (readonly [string, number] | readonly [string, number, number, number])[];
}

export interface IrrigationRunDto {
  sensorId: string;
  started: string;
  ended?: string;
  liters?: number;
  outcome: "running" | "ok" | "no_flow" | "too_long" | "offline";
}
```

### 7.2 Routes

| Route | Request | Response | Errors |
|---|---|---|---|
| `GET /api/sensors` | `?status=pending,accepted` (default all but `ignored`) | `{ sources: SourceStatus[], sensors: SensorDto[], limits: { maxSensors, accepted } }` | – |
| `GET /api/sensors/readings` | `?ids=a,b` (≤ 20) `&from&to` (ISO) `&resolution=raw\|hour\|day\|auto` `&tz=Europe/Berlin` (for `day`) | `{ series: SeriesDto[] }` | 400 `bad_range` (from ≥ to, > 3 years), 400 `bad_tz`, 400 `too_many_points` (> 20,000 points over all ids), 404 `unknown_sensor` |
| `PATCH /api/sensors/:id` | `{ status?, kind?, medium?, unit?, valuePath?, name?, valueMode? }` | `SensorDto` | 400 `invalid`, 404, 409 `limit` (accepting past `IOT_MAX_SENSORS`), 422 `unit` (unit not valid for the kind), 422 `unresolved` (accept while `problem` is set) |
| `POST /api/sensors` | `{ topic, kind, unit, name, medium?, valuePath?, valueMode? }` | `201 SensorDto` (accepted) | 400 `invalid`, 403 `topic_not_allowed` (not in `MQTT_TOPICS`), 409 `exists`, 409 `limit`, 503 `no_mqtt` |
| `DELETE /api/sensors/:id` | – | `204`; deletes the sensor and its readings (manual ones), or sets `ignored` (discovered ones, so discovery does not bring them back) | 404 |
| `PUT /api/sensors/:id/assignment` | `{ gardenId, bedId?, siteObjectId?, dryBelowPct? }` | `AssignmentDto` | 400 (none or two targets, `dryBelowPct` outside 1–99 or on a non-moisture sensor), 404, 409 `unknown_target`, 409 `not_accepted` |
| `DELETE /api/sensors/:id/assignment` | – | `204` (closes the open row) | 404 |
| `GET /api/sensors/runs` | `?from&to` (≤ 92 days) `&gardenId?` | `{ runs: IrrigationRunDto[] }` (≤ 2,000, newest first) | 400 `bad_range` |

- `resolution=auto`: ≤ 2 days → raw (within `IOT_RAW_DAYS`), ≤ 92 days → hour, else day. `raw` beyond the raw retention returns what exists (the client shows a gap), not an error.
- `day` buckets come from hourly rows grouped by local day in `tz` (validated with `Intl.supportedValuesOf("timeZone")`), done in JS over at most 3 × 8,760 rows per sensor; DST days have 23/25 hours, which is correct.
- The sensor list carries `latest` for every sensor, so Heute and the bed panel need **one** request for current values.
- **Rate limits**: the shared 100/min limiter is enough for the client's budget (§9.4: ≤ 3 requests/min per open device); `GET /api/sensors/readings` gets its own extra limiter (30/min) because it is the expensive query, like media `PUT`.

## 8. Irrigation runs (server-side, PR 5)

`backend/src/iot/runs.ts`, a pure state machine fed from the ingest of accepted `valve` sensors, with the garden's `water_flow` / `water_volume` sensors of the **same assignment target or device** as optional companions:
- A run starts at a valve `0 → 1`, ends at `1 → 0`. `liters` = the volume counter's delta over the run, else the flow integrated (trapezoid over raw values), else null.
- Outcomes: `ok`; `no_flow` when a flow companion exists and stays < 0.1 l/min for the first 3 minutes of an open valve (pipe empty, pump off, tap closed); `too_long` after 4 hours open (a stuck valve; the run stays open and is shown as `running` + `too_long`); `offline` when the valve becomes unavailable during a run.
- Runs are written when they start and updated when they end. A Gardener restart mid-run reconstructs the open run from the last raw valve value.
- Water page (client): each run becomes a suggestion "Log 42 l (drip, bed X)" with one tap that adds a `WaterEntry` with `method: "drip"`, `liters`, `duration`, and the new optional `irrigationRunId` (dedupe: the button is gone once an entry with that id exists). No automatic logging in Phase 7 (Q8).

## 9. Frontend

### 9.1 Availability and the client module

- `src/lib/sensors.ts`: types re-exported from `src/types/sensor.ts`, the API client (`fetchSensors`, `fetchReadings`, `patchSensor`, `assignSensor`, …) built on `backendFetch`, a small cache store (`useSyncExternalStore`, like `backendFetch.ts`), and pure helpers (`sensorsForBed`, `latestFor`, `formatReading`).
- `useSensorsAvailable()`: true only when `backendUrl` is set, `!isBackendAuthBlocked(backendUrl)`, and the last `GET /api/sensors` answered 200 with at least one source or one sensor. A 404 (older backend) is remembered per URL for the session; the same-origin probe is **not** used (consistent with #153: the token goes only to the URL it was entered for, and sensors need the configured URL anyway). The Pages build and the store apps without a backend URL never send a request and render nothing.
- Nothing about sensors goes into the Zustand store except two flags (§13): readings and the sensor list live in memory, so the localStorage budget and the sync payload are unchanged.

### 9.2 Discovery and assignment UI (Settings → "Sensors", PR 2)

- A new `Section id="settings-sensors"` after `settings-sync` (`SettingsPage.tsx`), shown when `useSensorsAvailable()`; a link to it from the sync section when the backend has sources but nothing is accepted yet.
- Header: source status chips ("MQTT connected", "Home Assistant: token rejected"), using the fixed `detail` keys.
- Lists grouped "New" (pending) / "In use" (accepted) / collapsed "Ignored", rows by device. Each row: name, origin (topic or entity id, truncated, full in `title`), kind icon, live value with relative time, battery, problem chip. Actions: **Use** (accept; opens the assignment dialog), **Ignore**, and a `Menu` with *Rename*, *Change kind/unit/medium*, *JSON path* (when `problem: "template"`), *Delete*.
- Assignment dialog (`ui/Modal`): `Select` for garden, then "Whole garden" / beds (by name, with environment icon) / site objects of kind `greenhouse`/`water` when the garden has a map; for soil moisture the threshold field (§10.2) with the suggested value shown as placeholder ("From the crops: 35 %"). The same dialog is reachable from the bed panel.
- "Add topic" (only when the status reports `MQTT_TOPICS` is set): topic, kind, unit, JSON path, name; a live preview of the last payload is **not** offered (it would echo arbitrary broker content into the UI before validation; the value appears once mapped).
- Destructive actions (Delete, Ignore with data) use the existing confirm pattern (`useConfirmDelete`).

### 9.3 Where readings appear

- **Bed panel** (`planner/BedOverviewCard.tsx` and the planner's bed info / mobile sheet): a `BedSensorStrip` with one chip per kind (moisture as `Meter` against the threshold, soil temperature, battery warning), a 7-day `Sparkline`, and "Assign sensor" when none is assigned. Several moisture sensors in one bed show the **minimum** (the driest spot decides) with "2 sensors" and both in the detail.
- **Detail chart** (PR 6): new `ui/charts/LineChart.tsx`, SVG on `scale.ts` (`niceScale`, `useElementWidth`), mean line with a min–max band for hour/day, a dashed threshold line, gaps where data is missing, time axis via `formatTime` / `formatDate`, range `SegmentedControl` (24 h / 7 d / 30 d / 1 y). `Sparkline` gains optional gaps (`values: (number | null)[]`, path split at `null`), backwards compatible.
- **Weather page** (`weather/WeatherDashboard.tsx`, PR 6): a "Measured in the garden" card for garden-level sensors: air temperature and humidity now with min/max of the last 24 h, rain today / 7 days (counter deltas) next to the forecast's `precipitation`. `generateWateringAdvice` takes an optional `measuredRainMm24h`; ≥ 5 mm replaces the "rain expected" reasoning with "x mm fell" (pure, tested).
- **Water page** (PR 5): "Irrigation" card with runs of the last 14 days (time, duration, litres, outcome) and the log suggestion of §8.
- **Property map** (PR 6): assigned sensors render as a small badge on their bed or site object in `SiteRenderer` (value + kind icon, red when its alert is open), derived from assignments; no new `SiteObjectKind`. Badges hide below the zoom where bed labels hide (existing level-of-detail rules). Garden-level sensors show in a corner legend.
- **Heute**: §10.

### 9.4 Polling and performance

- `GET /api/sensors` every 60 s while `document.visibilityState === "visible"` and at least one consumer is mounted (reference-counted in the cache store); immediately on mount if the cached copy is older than 60 s. Series are cached per `(ids, range, resolution)` for 5 minutes. Heute asks for the 24 h hourly series of all assigned moisture and greenhouse temperature sensors in **one** batched request.
- Budget: ≤ 3 requests per minute per open device, far under the shared 100/min.
- A 401 pauses polling (`isBackendAuthBlocked`) until the token changes, exactly like sync; network errors keep the last data with "as of 12:04" and back off to 5 minutes.
- Rendering: `BedSensorStrip` and badges are `memo` components with `useShallow` selectors for the store parts they read; series → points conversion in `useMemo`.

### 9.5 i18n, a11y, mobile

- Keys under `sensors.*` (kinds, media, statuses, problems, source details, alerts, run outcomes, settings) and `alerts.sensor*` in all five locales; plurals via `count`; units always from the formatters, never in strings (DESIGN_SYSTEM rule, guarded by the existing i18n test).
- Glossary: "Bodenfeuchte / soil moisture / humedad del suelo / humidité du sol / markfuktighet"; "Sensor / sensor / sensor / capteur / sensor"; "Bewässerung / irrigation / riego / arrosage / bevattning".
- Sparklines and badges carry an `aria-label` summary ("Bodenfeuchte Beet 2: 23 %, Schwelle 35 %, vor 4 Minuten"); `LineChart` has a "Show as table" toggle with a real `<table>`; live values are not `aria-live` (they would chatter); alerts reuse the weather alert markup.
- Touch targets ≥ 44 px in the settings rows and dialog; the assignment dialog is a `<dialog>` (`ui/Modal`), so Android back closes it (`lib/native.ts`).

## 10. Alerts

### 10.1 Engine: client-side, pure, decided

`src/lib/sensorAlerts.ts` `getSensorAlerts(input, now): SensorAlert[]` with
```ts
interface SensorAlertInput {
  sensors: SensorDto[];                       // with latest + assignment
  series: Map<string, SeriesDto>;             // 24 h hourly (moisture, greenhouse temperature)
  runs: IrrigationRunDto[];                   // last 24 h
  gardens: Garden[];                          // beds, environment types, growing crops
  plants: Map<string, Plant>;                 // waterNeed
  config: AlertConfig;                        // frostThresholdC, sensorAlerts
}
```
Why the client: Heute is rendered there, the thresholds come from the plant catalog (the backend cannot import `src/`, the Docker stage copies `backend/` only, see property-map.md PR 6), it matches `weatherAlerts.ts`, and with no push channel in Phase 7 there is nobody to tell when no app is open. What does need continuous evaluation (runs) is server-side (§8).

`SensorAlert` reuses the `WeatherAlert` shape (id, type, severity, title/description keys and params) with new types `soil_dry`, `greenhouse_frost_measured`, `irrigation_done`, `irrigation_failed`, `sensor_silent`, so `groupAlerts`, `useAlertText` and `ALERT_ICON` extend instead of duplicate (`ALERT_ICON` gains `Droplets`, `Snowflake`, `Waves`, `TriangleAlert`, `WifiOff`; `TYPE_RANK` puts measured frost first).

### 10.2 Rules and thresholds

| Alert | Condition | Severity | Id (dedupe) |
|---|---|---|---|
| `soil_dry` | A bed's driest moisture sensor below its threshold (with hysteresis) | warning; danger 10 points below | `sensor-dry-<bedId>` (one per bed, however many sensors) |
| `greenhouse_frost_measured` | Air temperature of a sensor assigned to a protected bed (`PROTECTED_ENVIRONMENTS`) or a `greenhouse` site object ≤ `frostThresholdC` within the last 12 h | danger at ≤ 0 °C, else warning | `sensor-frost-<target>` |
| `irrigation_failed` | A run with outcome `no_flow`, `too_long` or `offline` in the last 24 h | danger | `sensor-run-<sensorId>-<started>` |
| `irrigation_done` | The last completed `ok` run of today per valve | info | `sensor-run-<sensorId>-<day>` |
| `sensor_silent` | An assigned, accepted sensor without a reading for max(3 × its median interval of the last day, 2 h), or `available: false` for 1 h; battery ≤ 10 % as the same alert with a battery text | info | `sensor-silent-<sensorId>` |

- **Default dry threshold** per bed = max over its growing crops of `{ low: 20, medium: 30, high: 40 }[plant.waterNeed]` %; no crops → no alert (an empty bed may dry out). `dryBelowPct` on the assignment overrides it. Capacitive sensors are not calibrated alike, so the dialog shows the default as a starting point and the bed panel's `Meter` makes the threshold visible; two-point calibration is Q4.
- **Hysteresis**, stateless: the engine replays the 24 h hourly `min` series (plus `latest`) in order; the alert opens when a value is < threshold and closes only once a value is ≥ threshold + 5 points (moisture) / + 2 °C (frost). Same input → same output on every device, no stored state, and a reading that wobbles at the threshold does not flap.
- `alerts.sensorAlerts` (new `AlertConfig` key, read as `!== false` so data from older builds counts as on) toggles all of them; `greenhouseAlerts` also gates measured frost.

### 10.3 Dedupe and dismissal

- Ids are deterministic, so the same condition is one alert across reloads and devices; `soil_dry` aggregates all sensors of a bed; measured greenhouse frost **suppresses** the forecast-based `greenhouse_cold` alert for the same bed (`getAllAlerts` filters it when a measured one exists, so the user does not get "might freeze" next to "is freezing").
- Dismiss ("Not today") stores `{ [alertId]: isoDay }` in a device-local `sensorAlertsDismissed` (not synced, not exported, like `siteHintDismissed`), pruned to the last 7 days on write.

### 10.4 Link to tasks

`SensorTaskButton` on `soil_dry`, modelled on `FrostTaskButton`: "Water bed X" creates `Task { type: "water", bedId, gardenId, dueDate: today, title: t("alerts.sensorWaterTask", { bed }) }`; when an open task of type `water` for that bed due today exists, the button links to it instead ("Watering planned"). The alert closes when moisture recovers (hysteresis), never by completing the task, and the task is never completed automatically (tasks belong to the user). `irrigation_failed` offers "Check irrigation" as a `custom` task the same way.

### 10.5 Quiet hours and notifications

In-app alerts do not interrupt, so quiet hours do not apply in Phase 7. If notifications come later (Q2), they need a server-side engine (the same rules over `readings_hourly`), stored episode state, quiet hours per user and a channel; the recommendation is to let **Home Assistant** notify (it already has the phone apps and automations) rather than to build a channel into Gardener.

### 10.6 Placement on Heute

A `SensorCard` (`components/dashboard/SensorCard.tsx`) below `TodayTasks`, rendered only when at least one sensor is assigned: open alerts first (max 3, then "n more"), then one line per garden with the key values (driest bed, greenhouse now/min overnight, rain today). It links to the weather page or the bed. Without assignments Heute is unchanged.

## 11. Security

### 11.1 Credentials

- `MQTT_*` and `HA_*` secrets are read once in `parseIotConfig`, kept in the service closure, never in the database, never in an API response, never in a log line (errors are mapped to fixed `detail` keys; a test asserts no response or log contains the configured password/token).
- `MQTT_URL` with userinfo is refused (it would end up in logs).
- `*_FILE` variants support Docker secrets; files are read at start only.

### 11.2 What the client can do

- Read sensors and readings, accept/ignore/rename/delete sensors, map a topic within `MQTT_TOPICS`, assign. Nothing else. The origin (topic, entity id) is shown to the user to tell sensors apart; it is not secret within a single-user deployment.
- Everything behind `GARDENER_TOKEN`, sent by `backendFetch` to the configured URL only. The README states that without a token anyone on the network can read the sensor data (as with the garden data today).

### 11.3 Payloads and floods

- MQTT: state payloads > 4 KB and config payloads > 16 KB are dropped before decoding; strings decoded as UTF-8 with `fatal: true`; JSON parsed only when the mapping needs `value_json`; numbers must be finite and within §3.2's range (out of range → dropped, counted, `problem: "range"` after 10 in a row).
- JSON paths walk own properties only (`Object.hasOwn`) and refuse `__proto__` / `constructor` / `prototype`.
- Limits (`limiter.ts`, token buckets, all counted in `GET /api/sensors` status as dropped counts): per topic 5 messages/s burst 20; all topics 500 messages/s; discovery configs 50/s with at most 2,000 entities; pending live subscriptions 500. Above a limit, messages are dropped and one warning per minute is logged. mqtt.js itself cannot cap incoming packet size under MQTT 3.1.1; with `MQTT_PROTOCOL=5` `maximumPacketSize: 65536` is requested from the broker.
- HA: messages > 1 MB close the connection (the `get_states` answer of a large instance can be a few hundred KB; it is parsed only every 10 minutes).
- A broker reachable by others can feed fake readings: Gardener cannot authenticate devices; the broker's ACLs can. The compose example (§14) disables anonymous access.

### 11.4 Read-only, and why irrigation control is out of scope

- No publish in the transport interface, no outgoing HA message beyond §4.5's list; both enforced by tests.
- Control would turn a garden planner into something that can flood a garden or burn a pump: it needs a confirmation flow, per-action authorization stronger than one shared token, failure handling (valve never closes), and audit. Home Assistant already does this well. Q1 recommends a later, opt-in "run this HA script" with an allowlist if users ask.

### 11.5 Consistency with #153

- Requests only through `backendFetch`; sensor polling pauses on 401 like sync and media sync; no token on `/api/health`; no sensor request from the same-origin probe; a changed token restarts polling at once (`subscribeSyncToken`).

## 12. Privacy

- Readings stay on the user's server; nothing goes to third parties. The app sends sensor data only to the configured backend.
- Readings are not in the browser's persisted store, the native file mirror or the JSON backup. "Delete all data" in the app does not touch the server (as with the sync snapshot today); Settings → Sensors gets a "Delete all sensor data on the server" action (confirm, `DELETE` per sensor) in PR 2.
- Retention defaults (14 days raw, 3 years hourly) are documented in the README.

## 13. Migration and compatibility

- **Persist version: no bump.** New optional fields only: `AlertConfig.sensorAlerts?` (synced with `alerts`), `sensorAlertsDismissed` (device-local, in `PERSISTED_KEYS`, not in `SETTINGS_KEYS`, not exported), `WaterEntry.irrigationRunId?` (synced and exported as part of `waterEntries`; `dataImport` passes unknown fields through, an import test pins it).
- Backend database: `user_version` 0 → 1 adds tables only; downgrade to an older image ignores them.
- Newer app, older backend: `GET /api/sensors` → 404 → hidden. Older app, newer backend: unaffected. Backend without IoT env: `{ sources: [] }` → hidden.
- Native apps with a backend URL: work as for sync (CORS via `ALLOWED_ORIGINS`).
- Sync payload: unchanged (assignments live in the backend); the snapshot handler gains the orphan check (§6.2), a no-op without IoT tables in use.

## 14. Docker

`docker-compose.iot.yml` (an override, so the default stays one service), documented in the README:

```yaml
services:
  gardener:
    environment:
      - MQTT_URL=mqtt://mosquitto:1883
      - MQTT_USERNAME=gardener
      - MQTT_PASSWORD_FILE=/run/secrets/mqtt_password
      # - MQTT_TOPICS=garden/#,tele/+/SENSOR
      # - HA_URL=http://homeassistant.local:8123
      # - HA_TOKEN_FILE=/run/secrets/ha_token
    secrets: [mqtt_password]
    depends_on: [mosquitto]

  mosquitto:              # optional: leave out when Home Assistant's Mosquitto add-on or another broker exists
    image: eclipse-mosquitto:2
    profiles: ["broker"]
    volumes:
      - ./docker/mosquitto/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro
      - ./docker/mosquitto/passwd:/mosquitto/config/passwd:ro
      - mosquitto-data:/mosquitto/data
    # ports: ["1883:1883"]  # only if devices outside this compose project publish here

secrets:
  mqtt_password:
    file: ./secrets/mqtt_password

volumes:
  mosquitto-data:
```

`docker/mosquitto/mosquitto.conf`: `listener 1883`, `allow_anonymous false`, `password_file /mosquitto/config/passwd`, `persistence true`. The README shows `mosquitto_passwd -c` and an ACL hint (Gardener's user needs read on `homeassistant/#` and the device topics only). Usage: `docker compose -f docker-compose.yml -f docker-compose.iot.yml --profile broker up -d`. nginx needs no change (sensor responses are small, no streaming).

## 15. Testing

- **Backend unit tests** (`node --test`, pure modules): `discovery.test.ts` (abbreviations, components, relevance, removal by empty payload, 2,000-entity cap, wildcard and oversized state topics refused), `template.test.ts` (the subset, prototype keys refused, everything else → `template` problem; a table of real ESPHome / Zigbee2MQTT / Tasmota configs as fixtures), `normalize.test.ts` (every unit of §3.2, ranges, gaps, rounding), `store.test.ts` (dedupe, hourly upsert exactness, counter resets, retention chunks, size budget §5.4, day buckets across a DST change in `Europe/Berlin` and `America/New_York`), `runs.test.ts` (ok / no_flow / too_long / offline, restart mid-run), `limiter.test.ts`, `config.test.ts` (every variable, `*_FILE`, URL with credentials refused, messages never contain secrets).
- **MQTT integration**: **aedes** (devDependency) in-process on a free port (`net.createServer(aedes.handle)`), mqtt.js connecting to it: retained discovery + states, retained states not recorded, reconnect after the broker restarts (backoff with a fake timer), auth failure with an aedes `authenticate` hook → `auth_failed`, flood of 10,000 messages → bounded processing and drop counts, the service never publishes (aedes `publish` hook sees no client publish from Gardener). Time comes from the injectable `now` (`fakeClock`) and the flush/maintenance ticks are driven by an injectable scheduler, so no test sleeps.
- **HA integration** (PR 4): a fake HA WebSocket server with `ws` (devDependency only) scripting `auth_required` / `auth_ok` / `auth_invalid`, `get_states`, `subscribe_entities` events; asserts the outgoing message types allowlist.
- **API tests** (`startServer({ iot: fakeService })`): every route's success and error codes, 401 with `GARDENER_TOKEN`, point caps, `tz` validation, assignment rules and orphan detection through a real `POST /api/sync`.
- **Frontend (Vitest)**: `sensorAlerts.test.ts` (thresholds from crops, override, hysteresis no-flap fixture, dedupe per bed, measured frost suppresses forecast `greenhouse_cold`, silent detection with a fake `now`), `sensors.test.ts` (client: availability, 404 memo per URL, 401 pause, polling only while visible, batched readings), format/units tests (§3.3), component tests for the settings section and `BedSensorStrip` (aria-labels), i18n integrity (existing), `waterSlice`/import with `irrigationRunId`.
- **E2E** (`e2e/sensors.spec.ts`): seeded `localStorage` with `backendUrl` and a garden; `page.route` stubs `/api/health`, `/api/sync` and `/api/sensors*` with fixtures (pending + accepted sensors, a dry bed series); flows: accept and assign a sensor in Settings, see the dry alert on Heute, create the water task, see the bed chip in the planner; plus "no backend URL → no sensor UI and no `/api/sensors` request" (request listener).
- **CI**: the *Backend Tests* job runs the new tests (aedes and ws are devDependencies; no external broker). The *Docker Image* smoke test gains an IoT step: run `eclipse-mosquitto:2` with an anonymous test config on a user-defined network, start the image with `MQTT_URL`, `mosquitto_pub -r` a discovery config + a state, `PATCH` accept, publish another state, poll `GET /api/sensors` until `latest` matches, and check `docker stop` still exits 0 with the MQTT connection open.

## 16. Edge cases

| Case | Behaviour |
|---|---|
| Broker down at start | Backend starts, status `backoff`, API works with stored data. |
| Device renamed in HA / ESPHome | Same `unique_id` → same sensor; the name updates unless the user renamed it (override wins). |
| Discovery config without `unique_id` | Keyed by state topic; a topic change creates a new pending sensor (the old one shows "removed" once its config is cleared). |
| Same physical sensor via MQTT and HA | Two sensors; the settings list marks equal device names "also via Home Assistant"; the user ignores one. |
| Clock skew on HA timestamps | Clamped (§4.5). MQTT uses receive time. |
| Counter replaced (new water meter) | Reset handling counts the new value as the delta; a manual "reset" is not needed. |
| Bed deleted, then undone | Orphan mark set and cleared by the next pushes; nothing lost. |
| Garden duplicated | Assignments stay with the original (sensors are physical). |
| `gridCellSizeCm` / bed resize | Irrelevant: assignments are per bed. |
| More than `IOT_MAX_SENSORS` | Accept answers 409 `limit`; the UI explains and points to ignoring unused ones. |
| Accepting a sensor with a `problem` | 422 `unresolved` until a unit/path is set. |
| Database over `IOT_MAX_DB_MB` | Raw inserts stop, hourly continue, status `storage: "full"`, Settings shows it. |
| Token rotated on the server | Polling pauses with the sync status message (#153 behaviour). |
| Static build with a backup containing `irrigationRunId` | Field kept, no UI. |

## 17. Implementation plan (independently mergeable PRs)

Ordered by value: data is recorded from the first PR on, so history exists by the time the UI arrives. Each PR keeps lint, type check, unit tests (app and backend), build, E2E and the Docker smoke test green, and adds translations in all five locales where it adds UI.

### PR 1: backend ingest and storage (MQTT, discovery, read API)
- **Scope:** `iot/config.ts`, `iot/mqtt.ts` (transport + mqtt.js adapter, backoff, client id in `kv`), `iot/discovery.ts`, `iot/template.ts`, `iot/normalize.ts`, `iot/limiter.ts`, `iot/ingest.ts`, `iot/store.ts` (dedupe, batching, hourly rollup, retention), `iot/service.ts` (start/stop, status); `db.ts` (`user_version`, tables, `synchronous = NORMAL`); `routes/sensors.ts` with `GET /api/sensors`, `GET /api/sensors/readings`, `PATCH /api/sensors/:id` (accept/ignore/overrides), `POST`/`DELETE`; `app.ts` (`iot` option, readings limiter); `index.ts` (start, `await iot.stop()` before `closeDb()`); `docker-compose.iot.yml`, `docker/mosquitto/mosquitto.conf`; README "Sensors (MQTT)" section; CI smoke step.
- **Files:** `backend/src/iot/*` (new), `backend/src/routes/sensors.ts` (new), `backend/src/db.ts`, `backend/src/app.ts`, `backend/src/index.ts`, `backend/src/limits.ts` (IoT caps), `backend/package.json` / lockfile (`mqtt`; dev `aedes`), `docker-compose.iot.yml`, `docker/mosquitto/*`, `.github/workflows/ci.yml`, `README.md`.
- **Tests:** all backend unit tests of §15 for these modules, the aedes integration suite, API tests for the routes in this PR, the smoke step.
- **Risk:** medium. A new runtime dependency and a long-lived connection in the server process; mitigated by the lazy import (no effect without `MQTT_URL`), the transport interface, the flood limits and the shutdown test. No client change.

### PR 2: sensors in the app: settings, assignments, bed panel
- **Scope:** backend `sensor_assignments` + `PUT/DELETE /api/sensors/:id/assignment` + orphan check in `routes/sync.ts`; client `src/types/sensor.ts`, `src/lib/sensors.ts` (API client, cache, polling, availability), Settings section and assignment dialog, `BedSensorStrip` in `BedOverviewCard` and the planner's bed panel (`GardenPlanner.tsx`, mobile sheet `[data-planner-sheet]`), `Sparkline` gaps, formatters (`formatRain`, `formatFlow`, `formatIlluminance`, `MetricUnit` additions), "Delete all sensor data on the server".
- **Files:** `backend/src/routes/sensors.ts`, `backend/src/routes/sync.ts`, `backend/src/db.ts`, `src/types/sensor.ts` (new), `src/lib/sensors.ts` (new), `src/hooks/useSensors.ts` (new), `src/components/settings/SensorSettings.tsx` + `SensorAssignDialog.tsx` (new), `src/components/settings/SettingsPage.tsx`, `src/components/planner/BedSensorStrip.tsx` (new), `BedOverviewCard.tsx`, `src/components/ui/charts/Sparkline.tsx`, `src/lib/format.ts`, `src/lib/units.ts`, `src/hooks/useFormat.ts`, `public/locales/*/translation.json`, `e2e/sensors.spec.ts` (new).
- **Tests:** assignment API and orphan detection via `/api/sync`; `sensors.test.ts`; format/units; component tests; a backend/app type parity test (`src/test/sensorTypesParity.test.ts` loads `backend/src/iot/types.ts`, which has no imports, and compares the kind/unit tables, as `imageParity.test.ts` does); E2E accept-and-assign and "no backend → no requests".
- **Risk:** low–medium. New UI behind availability; touches `routes/sync.ts` inside its transaction (covered by the existing sync tests plus new ones).

### PR 3: alerts on Heute and tasks
- **Scope:** `lib/sensorAlerts.ts`, new alert types in `weatherAlerts.ts` (`ALERT_ICON`, `TYPE_RANK`, `groupAlerts`, `greenhouse_cold` suppression in `getAllAlerts`), `SensorCard` on Heute, `SensorTaskButton`, `alerts.sensorAlerts` toggle in Settings → Alerts, `sensorAlertsDismissed`, threshold field in the assignment dialog (`dryBelowPct`, already accepted by the API from PR 2).
- **Files:** `src/lib/sensorAlerts.ts` (new), `src/lib/weatherAlerts.ts`, `src/components/weather/alerts.ts`, `src/components/dashboard/SensorCard.tsx` (new), `Dashboard.tsx`, `src/store/settingsSlice.ts`, `src/store/index.ts` (`PERSISTED_KEYS`), `SettingsPage.tsx`, locales, `e2e/sensors.spec.ts`.
- **Tests:** `sensorAlerts.test.ts` (§15), `weatherAlerts.test.ts` for the suppression, store test for the new persisted key and `!== false` default, E2E dry alert → task.
- **Risk:** low. Pure functions plus one card; no backend change.

### PR 4: Home Assistant WebSocket source
- **Scope:** `iot/homeassistant.ts` (auth, `get_states` discovery, `subscribe_entities`, backoff, outgoing allowlist), backfill via REST on accept, `HA_*` config, status chips for HA in Settings, README section incl. the non-admin user advice.
- **Files:** `backend/src/iot/homeassistant.ts` (new), `backend/src/iot/config.ts`, `backend/src/iot/service.ts`, `backend/package.json` (dev `ws`), `src/components/settings/SensorSettings.tsx`, locales, `README.md`, `docker-compose.iot.yml`.
- **Tests:** fake HA server suite (§15), backfill caps, clamped timestamps, allowlist of outgoing messages.
- **Risk:** low–medium. No new runtime dependency (global `WebSocket`); HA's `subscribe_entities` compressed format is the main source of bugs and is fixture-tested.

### PR 5: irrigation runs and the water page
- **Scope:** `iot/runs.ts` + `irrigation_runs` + `GET /api/sensors/runs`; `irrigation_done` / `irrigation_failed` alerts; "Irrigation" card on the water page with "Log as watering" (`WaterEntry.irrigationRunId`).
- **Files:** `backend/src/iot/runs.ts` (new), `backend/src/iot/ingest.ts`, `backend/src/routes/sensors.ts`, `backend/src/db.ts`, `src/types/water.ts`, `src/components/water/WaterTracker.tsx` (+ `IrrigationRuns.tsx` new), `src/lib/sensorAlerts.ts`, `src/lib/dataImport.ts` (pass-through test), locales.
- **Tests:** `runs.test.ts`, API test, `sensorAlerts` run cases, `waterSlice`/import tests, E2E log a run.
- **Risk:** low. Isolated derivation; valve semantics vary between devices, mitigated by the payload mapping of §3.2.

### PR 6: weather page, property map badges, detail chart
- **Scope:** `ui/charts/LineChart.tsx` with table fallback, sensor detail view (from the bed strip and settings), "Measured in the garden" card on the weather page, `measuredRainMm24h` in `generateWateringAdvice`, sensor badges in `SiteRenderer` / `SiteOverview`.
- **Files:** `src/components/ui/charts/LineChart.tsx` (new), `src/components/ui/charts/index.ts`, `src/components/sensors/SensorDetail.tsx` (new), `src/components/weather/WeatherDashboard.tsx`, `src/lib/weatherAlerts.ts`, `src/components/site/SiteRenderer.tsx` (+ `SensorBadges.tsx` new), `src/components/dashboard/SiteOverview.tsx`, locales, DESIGN_SYSTEM.md (chart entry).
- **Tests:** `LineChart` component test (gaps, band, threshold, table toggle), `weatherAlerts` measured-rain cases, site badge rendering and level of detail, E2E chart range switch.
- **Risk:** low. Read-only presentation; the map change is an overlay layer.

## 18. Open questions (with recommendations)

1. **Irrigation control?** Recommend not in Phase 7 (§11.4). If asked for later: an opt-in list of HA scripts (`HA_ALLOWED_SCRIPTS`) the app can trigger with a confirmation, logged, never raw MQTT publish.
2. **Push notifications and quiet hours?** Recommend delegating to Home Assistant; if Gardener ever notifies itself (ntfy, Web Push), move the rules to the server and add quiet hours then (§10.5).
3. **Sensor positions on the property map?** Recommend deriving from assignments in Phase 7. A `sensor` site object (with `sensorId`) can come later; it would live in the synced site layer while the sensor lives on the server, so it needs a design of its own.
4. **Soil-moisture calibration?** Recommend an optional two-point calibration (dry in air / in water, raw values) per sensor after PR 3, stored in `overrides`; until then the per-bed threshold carries the difference.
5. **Readings in the JSON backup?** Recommend no; document backing up the Docker volume. A CSV export per sensor (`GET /api/sensors/:id/readings.csv`) is a cheap follow-up.
6. **Live updates via SSE?** Recommend no; 60 s polling fits garden time scales and avoids nginx buffering and connection limits.
7. **Default retention?** Recommend 14 days raw / 3 years hourly (enables year-over-year comparisons in Phase 5 analytics later at ≈ 2 MB per sensor).
8. **Log irrigation runs automatically as water entries?** Recommend manual one-tap in PR 5 and a setting "log automatically" only if users ask; automatic writes into the synced store from a server-derived source need dedupe across devices (the run id makes that possible).
9. **Rain detectors (binary wet/dry)?** Recommend leaving them out; rain gauges (counters) carry the useful information.
10. **Weather-station data as the forecast's "today"?** Recommend showing measured next to forecast, not replacing it, in PR 6.

### Pre-existing issues found while designing (follow-ups, not part of Phase 7)
11. **No schema version in `db.ts`.** PR 1 introduces `user_version`; existing tables are unaffected.
12. **`express.json({ limit: "5mb" })` for every route.** Every route parses up to 5 MB before its own checks. Recommend mounting the 5 MB parser on `/api/sync` only and a 64 KB parser elsewhere (one small PR, independent of Phase 7).
13. **The final Docker stage runs Node as root** (no `USER`). With a long-lived outbound connection added, recommend a non-root user for Node (nginx keeps its own master/worker split); independent hardening PR.

### Critical files for implementation
- backend/src/db.ts, backend/src/app.ts, backend/src/index.ts, backend/src/routes/sync.ts (orphan check), new backend/src/iot/* and backend/src/routes/sensors.ts
- src/lib/backendFetch.ts and src/lib/syncToken.ts (transport and pause rules to follow), new src/lib/sensors.ts, src/types/sensor.ts
- src/lib/weatherAlerts.ts, src/components/weather/alerts.ts, src/components/weather/frost.tsx (`FrostTaskButton` as the model), new src/lib/sensorAlerts.ts
- src/components/dashboard/Dashboard.tsx, src/components/settings/SettingsPage.tsx, src/components/planner/BedOverviewCard.tsx, src/components/water/WaterTracker.tsx, src/components/site/SiteRenderer.tsx
- src/components/ui/charts/Sparkline.tsx and scale.ts, src/lib/format.ts, src/lib/units.ts
- src/store/settingsSlice.ts and src/store/index.ts (`AlertConfig.sensorAlerts`, `sensorAlertsDismissed`), src/types/water.ts
- docker-compose.yml, Dockerfile, docker/nginx.conf, .github/workflows/ci.yml
