<p align="center">
  <img src="public/favicon.svg" width="80" height="80" alt="Gardener">
</p>

<h1 align="center">Gardener</h1>

<p align="center">
  <strong>The open-source toolkit for self-sufficient living</strong><br>
  <em>Plan beds. Raise animals. Preserve harvests. Feed your family.</em>
</p>

<p align="center">
  <a href="https://github.com/mniedermaier/gardener/actions/workflows/ci.yml"><img src="https://github.com/mniedermaier/gardener/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mniedermaier/gardener/actions/workflows/deploy.yml"><img src="https://github.com/mniedermaier/gardener/actions/workflows/deploy.yml/badge.svg" alt="Deploy"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/plants-45+-228B22" alt="45+ plants">
  <img src="https://img.shields.io/badge/tests-311-brightgreen" alt="311 tests">
  <img src="https://img.shields.io/badge/i18n-DE%20%7C%20EN%20%7C%20ES%20%7C%20FR%20%7C%20SV-blue" alt="5 languages">
  <a href="https://buymeacoffee.com/mniedermaier"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-ffdd00?logo=buy-me-a-coffee&logoColor=black" alt="Buy Me a Coffee"></a>
</p>

<p align="center">
  <a href="https://mniedermaier.github.io/gardener/"><strong>Try the Live Demo</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#quick-start">Quick Start</a>
  &nbsp;&middot;&nbsp;
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

---

<p align="center">
  <img src="docs/screenshots/dashboard.png" width="800" alt="The Today page: a plan of the garden with two planted beds, the weather forecast and the tasks of the next days.">
</p>

## What is Gardener?

Gardener is a **complete self-sufficiency planner** — not just for your garden, but for your entire homestead. It answers the question every self-sufficiency beginner asks: **"Can my garden feed my family?"**

Works **offline as a PWA**, runs as a **static site** (GitHub Pages), or as a **Docker container** with backend sync. Available in **Deutsch, English, Español, Français, Svenska**.

<details>
<summary><strong>More screenshots</strong></summary>

| Bed Planner | Plant Database |
|:-:|:-:|
| <img src="docs/screenshots/planner.png" width="400" alt="The planner with two beds drawn cell by cell and the crop rotation overview."> | <img src="docs/screenshots/plants.png" width="400" alt="The plant catalogue: crops with sun, water and spacing, the ones in the garden marked."> |

| Season Calendar | Self-Sufficiency |
|:-:|:-:|
| <img src="docs/screenshots/calendar.png" width="400" alt="The season overview: sowing, planting and harvest windows per crop across the year."> | <img src="docs/screenshots/sufficiency.png" width="400" alt="Self-sufficiency: the share of a household's annual calorie need that garden and animals cover."> |

| Livestock | Mobile |
|:-:|:-:|
| <img src="docs/screenshots/livestock.png" width="400" alt="Animals: quick egg logging, eggs of the last 7 days, honey and the herd."> | <img src="docs/screenshots/mobile-dashboard.png" width="200" alt="The Today page on a phone with the bottom navigation."> |

</details>

## Features at a Glance

**Garden Planning**
- Drag & drop bed planner with 8 environments (outdoor, greenhouse, polytunnel, raised bed, ...)
- 45 plants with hand-drawn SVG icons, companion/antagonist validation
- 6 auto-fill strategies (calories, yield, beginner, ...) with 4 planting directions
- Companion planting matrix — see all relationships at a glance
- Crop rotation warnings, permaculture guild templates, walkway drawing

**Livestock Management**
- 7 animal types: chickens, ducks, rabbits, bees, goats, sheep, quail
- Production tracking with quick-log (tap +5 eggs), trends chart, per-animal analytics
- Feed cost management with monthly comparison and per-animal ROI
- Health records: vaccinations, deworming, illness — with overdue warnings

**Self-Sufficiency Calculator**
- Monthly nutrition coverage (calories, protein, vitamin C, fiber)
- Uses **real production data** when available, falls back to estimates
- Winter gap analysis with preservation recommendations
- Annual food plan with crop targets and animal product yields

**Preservation & Pantry**
- Track stored food: jars, frozen bags, dried herbs — with expiry warnings
- 5 methods: canning, freezing, fermenting, drying, root cellar
- Per-plant preservation guides and practical tips

**Everything Else**
- Task calendar, harvest log, garden journal (with photos), seed inventory
- Soil tests (pH, N-P-K), pest tracker, irrigation logging, expense tracking with ROI
- Weather dashboard with frost alerts and sunlight simulation
- Full data backup/restore (17 data types), CSV export
- Print-friendly bed layouts

## Plan your first bed

In **Planner**, open a bed. Choose a plant from the list, click the cells you want to plant, then select **Done**.

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/add-plants-still.png">
    <img src="docs/screenshots/add-plants.gif" width="800" alt="Choose Basil and Lettuce from the plant list, place each in two cells of the bed, then select Done.">
  </picture>
</p>

The screenshots are made by `npm run screenshots` (see `scripts/take-screenshots.ts`).

## Quick Start

```bash
git clone https://github.com/mniedermaier/gardener.git
cd gardener && npm install && npm run dev
```

Docker:

```bash
docker compose up --build    # http://localhost:8080
```

## Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev server (localhost:5173) |
| `npm run build` | TypeScript check + production build |
| `npm run lint` | oxlint (correctness, accessibility, react-hooks) |
| `npm run test` | Unit tests (Vitest) |
| `npm run test:e2e` | E2E tests (Playwright) |

## Tech Stack

React 19 · TypeScript · Vite · Tailwind CSS · Zustand · @dnd-kit · react-i18next · date-fns · SunCalc · Vitest · Playwright · PWA (Workbox)

Optional backend: Express + SQLite + rate limiting (Docker only)

## Mobile App (iOS & Android)

The same build runs as a native app through [Capacitor](https://capacitorjs.com):

```bash
npm run cap:android   # build + open in Android Studio
npm run cap:ios       # build + open in Xcode (macOS)
```

Native projects live in `android/` and `ios/`. Store release steps, signing and
the data-safety answers are in [docs/MOBILE.md](docs/MOBILE.md). The privacy
policy served to the stores is [public/privacy.html](public/privacy.html).

## Running the backend safely

The container ships without authentication, which is fine on a trusted home
network and not fine anywhere else. Set `GARDENER_TOKEN` as soon as the backend
is reachable beyond it — every `/api` route except `/api/health` then requires
`Authorization: Bearer <token>`. The container logs a warning while the variable
is unset.

```yaml
# docker-compose.yml
environment:
  - GARDENER_TOKEN=your-secret   # e.g. the output of `openssl rand -hex 32`
```

Then enter the same value in the app under **Settings → Sync → Access token**
on every device that syncs (enter the backend URL first). The app sends it as
`Authorization: Bearer <token>` with every sync and media request to that
backend URL, and to no other: the token belongs to the URL it was entered for
(origin and path). After a URL change it is not sent; Settings shows that it
belongs to another server and offers **Use for this server** or removing it.
`/api/health` is open and never gets the token. The token stays on the
device: it is kept in its own browser storage entry, outside the app data, so
it is never synced, never part of a backup or export, and "Delete all data"
removes it. Tokens are printable ASCII without spaces (e.g. hex). If the
backend wants a token and none is set, or rejects the one that is set,
Settings and the top bar say so (the key icon links to the token field), and
sync and media sync pause until the token is changed; a new token is tried at
once, and pressing Enter in the field tries an unchanged one again (after
fixing `GARDENER_TOKEN` on the server). "Accepted" appears only once the
server has shown that it checks tokens; an open backend shows "Connected".
The backend compares tokens in constant time.

The rate limit (100 requests per minute) counts per client. The backend takes
the client's address from `X-Forwarded-For` only when the request comes from a
trusted proxy: `TRUST_PROXY` (default `loopback`, the nginx inside the
container). Behind another reverse proxy, add its address, e.g.
`TRUST_PROXY=loopback, 192.168.1.10`; it accepts what Express' `trust proxy`
accepts (`false`, a hop count, addresses and subnets). `true` is refused, and
a hop count larger than the real proxy chain has the same flaw: the client
could then choose its own rate-limit key. Prefer addresses or subnets; an
invalid value stops the backend at startup with a message naming `TRUST_PROXY`.

Request bodies are capped per route (`backend/src/limits.ts`, `BODY_LIMITS`):
6 MiB for a sync snapshot (the app's whole store, which itself has to fit the
browser's ~5 MB localStorage), 16–32 KiB for tasks, media id lists and sensor
changes. Larger bodies are answered with 413.

The backend runs as the unprivileged user `node` (uid 1000), not as root. The
container still starts as root, only to start nginx on port 80 and to hand
over what the backend needs, and then drops to `node`:

- **Existing data volumes** from images before this change belong to root. On
  the first start the entrypoint (`docker/entrypoint.sh`) changes the owner of
  the data directory and the database files to `node` and logs
  `gardener: handing … to node`; later starts find nothing to do. Nothing to
  do by hand. With a bind mount instead of the named volume the host
  directory changes owner to uid 1000 the same way. Only `/app/data` or a
  volume mounted elsewhere for `DB_PATH` is changed, and never through a
  symlink or a hard link; anything else is logged and left for you to
  `chown 1000:1000`. A volume for `DB_PATH` outside `/app/data` must be a
  mount point of its own outside the system directories: mount points under
  `/app`, `/etc`, `/home`, `/opt`, `/run`, `/tmp`, `/usr`, `/var` (and `/`,
  `/proc`, `/sys`, `/dev`, `/bin`, `/sbin`, `/lib`, `/root`) are refused;
  use e.g. `/srv/gardener`.
- **Secret files** (`HA_TOKEN_FILE`, `MQTT_PASSWORD_FILE`, `MQTT_*_FILE`) keep
  the owner and mode of the host file. One that uid 1000 may not read (e.g.
  `chmod 600` and owned by root) is copied into memory (`/dev/shm`, a tmpfs,
  readable only by `node`), never onto the container's disk, so `chmod 600`
  stays the advice. Symlinks are followed, so Kubernetes secret volumes
  (`file -> ..data/file`) work as long as the links and their directories
  belong to root. The container stops (exit code 64) with a message naming
  the variable for a missing file, a directory, a file on the data volume,
  a file it would have to copy whose path, symlinks or directories (as
  named and as they physically are, up to `/`) are owned by or writable for
  uid 1000 or world-writable (the backend could have placed them), a
  symlink loop, or an unreadable file without a tmpfs to copy it to.
- The container must start as root: with `--user`/`user:` it stops at once
  with exit code 64 and says so.
- **Read-only root file system and dropped capabilities** work with nginx's
  writable paths as tmpfs and the capabilities the entrypoint and nginx use
  (verified: health, sync, media upload, clean stop, and a secret only
  root can read, which is copied to `/dev/shm` as described above):

  ```yaml
  services:
    gardener:
      read_only: true
      tmpfs: [/run/nginx, /var/lib/nginx/tmp, /var/log/nginx]
      cap_drop: [ALL]
      cap_add: [CHOWN, SETUID, SETGID, DAC_OVERRIDE]
      # NET_BIND_SERVICE too where unprivileged processes may not bind port 80
      # (Docker allows it by default inside the container's network namespace).
  ```

  `DAC_OVERRIDE` is for nginx's master, which opens its logs and temp
  directories (owned by the user `nginx`) as root; `/dev/shm` is a tmpfs
  already.

### How sync behaves

The backend stores one snapshot of the whole state, so this is single-user sync
with last-write-wins at snapshot level:

- A device pulls before its first push, so a freshly connected device picks up
  what is already there instead of overwriting it.
- Deletions and edits propagate: each pushed snapshot is authoritative, and the
  backend drops what the snapshot no longer contains.
- If both sides changed since they last agreed, nothing is discarded — the
  collections are merged by id and the local copy wins on conflict.

### Aerial images (media sync)

Aerial images of the property map are not part of the snapshot. They travel
through their own routes, behind the same token and rate limits:

| Route | Purpose |
|-------|---------|
| `POST /api/media/missing` `{ "ids": [...] }` | Which of up to 100 ids the server lacks: `{ "missing": [...] }` |
| `HEAD /api/media/:id` | 200 if stored, 404 if not |
| `GET /api/media/:id` | The stored image, cached as immutable |
| `PUT /api/media/:id` | Stores an image: 201 new, 200 already there |

- Ids look like `site-<hash>` (thumbnails `site-<hash>-t`); anything else is
  refused with 400.
- An id is written once. A second `PUT` never replaces the stored bytes.
- Only JPEG, PNG and WebP are accepted. The bytes decide the type, and it must
  match the `Content-Type` (else 415; SVG and HTML are always refused). The
  header may claim at most 3072 px (768 px for a thumbnail; else 422), the
  body at most 6 MiB (512 KiB for a thumbnail; else 413), all images together
  500 MiB (else 507).
- Images that no snapshot has referred to for 30 days are deleted.
- The app uploads what the server lacks after a sync and fetches what the
  device lacks after a pull, one request at a time in the background, backing
  off when rate limited.

### Sensors (Home Assistant)

The backend can record soil moisture, temperature, humidity, rain, battery,
water meters, flow and valves from Home Assistant. It only reads: the
connection sends nothing but authentication, `get_states`,
`subscribe_entities`, `unsubscribe_events` and `ping` (enforced in code and
tests), and nothing starts unless `HA_URL` is set. No extra service and no new
runtime dependency.

1. In Home Assistant, create a dedicated user for Gardener **without admin
   rights**, log in as that user and create a long-lived access token
   (Profile → Security). A leaked token can do everything its user can do in
   Home Assistant, including switching devices; a non-admin user limits that.
2. Put the token in `./secrets/ha_token` (one line, `chmod 600`; the folder is
   git- and docker-ignored).
3. Set `HA_URL` in `docker-compose.iot.yml` and start with
   `docker compose -f docker-compose.yml -f docker-compose.iot.yml up -d`.
4. In the app, under **Settings → Sensors** (shown only with a backend URL and
   a sensor source), choose **Use** for the sensors you want. Found sensors
   record nothing until you use them; the first reading is the value at that
   moment.
5. Tell Gardener where a sensor measures: **Assign** in its row (or the place
   question when using it), or **Assign sensor** in the bed's panel in the
   planner. The bed then shows the current value with its age, a 7-day trend
   and, for soil moisture, the dry threshold of its crops.
6. **History** on a sensor (in the bed's panel, on a map badge or on the
   weather page) opens its chart over 24 hours, 7 days, 30 days or a year,
   in the garden's local time, with gaps where nothing was measured and a
   table view. The property map shows a badge with the current value on each
   bed or greenhouse with sensors (the **Sensors** switch hides them), and the
   weather page lists what the whole-garden sensors measured next to the
   forecast; 5 mm of measured rain in the last 24 hours tell the watering
   advice to wait.

| Variable | Default | Meaning |
|----------|---------|---------|
| `HA_URL` | – | Home Assistant, e.g. `http://192.168.1.20:8123` (http/https, an optional path prefix; no user, query or fragment) |
| `HA_TOKEN` / `HA_TOKEN_FILE` | – | The access token, or a file holding it (Docker secret). One of them is required with `HA_URL`, not both |
| `IOT_RAW_DAYS` | 14 | Days of raw readings (1–90) |
| `IOT_HOURLY_DAYS` | 1095 | Days of hourly aggregates (30–3650), about 1.8 MB per sensor for 3 years |
| `IOT_MAX_SENSORS` | 100 | Sensors in use at once (1–1000) |

A wrong setting stops the backend at startup with a message naming the
variable (never the token). Use an IP address or a DNS name in `HA_URL`:
`*.local` (mDNS) names do not resolve inside containers by default. If Home
Assistant rejects the token, Settings says so and the backend retries every
5 minutes. Without `GARDENER_TOKEN`, anyone on the network can read the
sensor data and accept or delete sensors, as with sync.

| Route | Purpose |
|-------|---------|
| `GET /api/sensors?status=pending,accepted&discover=1` | Sources, sensors and limits; `discover=1` asks Home Assistant for its states again (at most every 30 s) |
| `GET /api/sensors/readings?ids=a,b&from=&to=&resolution=auto\|raw\|hour\|day&tz=` | Series for up to 20 sensors (default the last 24 h, UTC); `auto` picks raw, hourly or daily points, an explicit resolution over 20,000 points is refused |
| `PATCH /api/sensors/:id` | Use (`status: "accepted"`), ignore, rename, or set kind, medium, unit and value mode (and, for MQTT, the JSON path) before use |
| `POST /api/sensors/purge` `{ "ids": [...] }` or `{ "all": true }` | Deletes stored readings at once; the sensors stay |
| `PUT /api/sensors/:id/assignment` `{ "gardenId", "bedId"? \| "siteObjectId"?, "dryBelowPct"? }` | Where a sensor in use measures (one place per sensor). A bed not synced yet is kept as an orphan until the next sync brings it; orphans older than 30 days are removed |
| `DELETE /api/sensors/:id/assignment` | Removes the place |

### Sensors (MQTT)

The backend can also read sensors from an MQTT broker: devices that announce
themselves with Home Assistant MQTT discovery (ESPHome, Zigbee2MQTT, Tasmota,
Shelly and others), and plain topics you add by hand. Gardener only
subscribes, it never publishes (its transport has no publish at all, checked
by tests). The MQTT client library is loaded only when `MQTT_URL` is set.

**With an existing broker** (for example Home Assistant's Mosquitto add-on):

1. Create a broker user for Gardener that may **only read** (see the ACL
   below). Put its password in `./secrets/mqtt_password` (one line,
   `chmod 600`).
2. Uncomment the MQTT lines in `docker-compose.iot.yml` (and the
   `mqtt_password` secret), then start with
   `docker compose -f docker-compose.yml -f docker-compose.iot.yml up -d`.

**Without a broker**, `docker-compose.broker.yml` adds Mosquitto with
anonymous access off:

```bash
docker run --rm -v "$PWD/docker/mosquitto:/m" eclipse-mosquitto:2.1.4-alpine \
  mosquitto_passwd -c /m/passwd gardener          # Gardener's user
docker run --rm -v "$PWD/docker/mosquitto:/m" eclipse-mosquitto:2.1.4-alpine \
  mosquitto_passwd /m/passwd garden-device         # one user per device (no -c)
printf '%s\n' 'the-password-for-gardener' > secrets/mqtt_password && chmod 600 secrets/mqtt_password
docker compose -f docker-compose.yml -f docker-compose.broker.yml up -d
```

Both overrides can be combined with `docker-compose.iot.yml` (Home Assistant
and MQTT at once). The broker port is not published by default; uncomment
`ports` in `docker-compose.broker.yml` only if devices outside the compose
project publish to it.

An ACL keeps a leaked Gardener password from writing anything (Mosquitto
`acl_file`, commented out in `docker/mosquitto/mosquitto.conf`):

```
user gardener
topic read homeassistant/#
topic read garden/#
user garden-device
topic readwrite garden/#
```

Found MQTT sensors appear in **Settings → Sensors** like Home Assistant ones,
with the source status (connected, unreachable with the reason, login
rejected). A discovered sensor whose `value_template` uses more than the
supported subset (`value`, `value_json` keys, `float`, `int`, `round`,
`default`, `*`, `/`, parentheses) asks for a **JSON path** when you use it.
With `MQTT_TOPICS` set, **Add MQTT topic** reads a plain topic (for example
`tele/<device>/SENSOR` with the path `AM2301.Temperature`); manual topics
must lie inside that allowlist. Retained messages only show the last value:
they are never recorded as readings, because their time is unknown.

| Variable | Default | Meaning |
|----------|---------|---------|
| `MQTT_URL` | – | The broker: `mqtt://`, `mqtts://`, `ws://`, `wss://` (a path only for WebSockets). A URL with a user or password is refused: use the variables below |
| `MQTT_USERNAME` | – | Broker user; required when a password is set |
| `MQTT_PASSWORD` / `MQTT_PASSWORD_FILE` | – | The password, or a file holding it (Docker secret); not both |
| `MQTT_CLIENT_ID` | `gardener-<random>` | Client id (printable ASCII, up to 64); by default generated once and kept in the database |
| `MQTT_PROTOCOL` | `4` | `4` (MQTT 3.1.1) or `5` |
| `MQTT_DISCOVERY` / `MQTT_DISCOVERY_PREFIX` | `true` / `homeassistant` | Home Assistant MQTT discovery and its topic prefix |
| `MQTT_TOPICS` | – | Comma-separated topic filters (up to 50, `+`/`#` allowed). When set, discovered state topics outside it are ignored, and manual topics are possible inside it |
| `MQTT_CA_FILE`, `MQTT_CERT_FILE`, `MQTT_KEY_FILE` | – | TLS: CA, client certificate and key (PEM files; `mqtts://` or `wss://` only) |
| `MQTT_TLS_INSECURE` | `false` | Skips certificate checks (testing only) |

Use an IP address or DNS name in `MQTT_URL`, not `*.local`. Prefer `mqtts://`
when the broker is on another machine: with plain `mqtt://` the password
travels unencrypted. If the broker rejects the login, Settings says so and the
backend retries every 5 minutes; otherwise it reconnects with a backoff of 1 to
60 seconds. Payloads over 4 KB (states) or 16 KB (discovery) are dropped, and
each source has its own limit of messages per second (Home Assistant, MQTT
states and MQTT discovery), so a noisy broker cannot starve Home Assistant.

With an existing broker, limit the packet size there too (Mosquitto:
`max_packet_size 65536`, as in the bundled `docker/mosquitto/mosquitto.conf`),
or set `MQTT_PROTOCOL=5`: Gardener then asks the broker not to send packets
over 64 KB. With MQTT 3.1.1 a broker without such a limit may forward
messages of any size, which Gardener drops only after receiving them.

| Route | Purpose |
|-------|---------|
| `POST /api/sensors` `{ "topic", "kind", "unit", "name", "medium"?, "valuePath"?, "valueMode"? }` | Adds a plain topic inside `MQTT_TOPICS` as a sensor in use (403 `topic_not_allowed` outside it, 409 `exists`, 503 `no_mqtt` without MQTT) |
| `DELETE /api/sensors/:id` | Deletes a manual topic with its readings; a discovered sensor is ignored and its readings deleted (it would come back with the next discovery) |
| `PATCH /api/sensors/:id` `{ "valuePath" }` | JSON path for a discovered MQTT sensor whose template is not supported |

### Irrigation runs

A valve in use (from Home Assistant or MQTT) becomes a list of irrigation
runs: when it opened, how long it stayed open and, with a water meter or a
flow sensor of the same device or place, how much water went through. Gardener
never switches a valve; it only watches the states the valve reports.

- **Water page → Automatic irrigation** lists the runs of the last 14 days.
  **Log 42 l** adds the run to the water log as a drip entry in one tap (with
  undo); a logged run says **Logged**. Runs are never logged automatically.
- **Today**: a run that found no water, stayed open for more than 4 hours or
  lost its connection is an alert with **Add check task**; a finished run is a
  short "watered" note. A dry bed whose valve is running (or ran in the last
  2 hours) says so and offers no watering task meanwhile.
- **Planner**: the valve in a bed's panel shows its current or last run.

Only an opening Gardener sees live starts a run, so a valve that was already
open when the backend started or when you chose **Use** is not counted; a
restart during a run continues it. Runs are kept as long as the hourly
readings (`IOT_HOURLY_DAYS`).

| Route | Purpose |
|-------|---------|
| `GET /api/sensors/runs?from=&to=&gardenId=` | Runs overlapping the range (default the last 14 days, at most 92 days), newest first, at most 2,000; open runs with their water so far |

Readings and runs live in the SQLite database in the volume; back up the
volume to keep them (they are not part of the app's JSON backup; logged
water entries are).

Backend tests: `cd backend && npm ci && npm test` (`npm run typecheck`,
`npm run build`).

## Data Safety

All data stays in your browser. No account needed, no data sent anywhere.

- **Full JSON backup** — 17 data types (gardens, animals, pantry, ...)
- **CSV export** for harvests and expenses
- **Backend sync** optional via Docker (SQLite)
- Dashboard reminds you if no backup in 7+ days

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Issues and PRs welcome!

## License

[MIT](LICENSE)
