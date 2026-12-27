/**
 * Regenerates every image in docs/screenshots (the README's screenshots and add-plants.gif).
 *
 *   npm run build && npm run preview     # serves the production build on :4173
 *   npm run screenshots                  # in a second terminal (node scripts/take-screenshots.ts)
 *
 * SCREENSHOT_BASE overrides the server (default http://localhost:4173).
 * Needs the Playwright Chromium (`npx playwright install chromium`) and ffmpeg on the PATH for the GIF.
 *
 * The output does not depend on the machine: the clock is fixed (Tuesday 18 August 2026, 09:00
 * in Berlin), the time zone and locale are set, the weather forecast is a canned Open-Meteo
 * answer and every other request outside the preview server is blocked. Run it after visible UI
 * changes so the README shows one generation of the app.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.SCREENSHOT_BASE ?? "http://localhost:4173";
const OUT = "docs/screenshots";
const NOW = new Date("2026-08-18T07:00:00Z"); // 09:00 in Berlin
const TZ = "Europe/Berlin";

const cells = (rows: string[][]) => rows.flatMap((row, y) => row.map((plantId, x) => ({ cellX: x, cellY: y, plantId })));

const VEGETABLE_BED = {
  id: "b1", name: "Vegetable Bed", x: 0, y: 0, width: 6, height: 4, environmentType: "outdoor_bed",
  cells: cells([
    ["tomato", "tomato", "basil", "pepper", "pepper", "basil"],
    ["carrot", "carrot", "carrot", "onion", "onion", "onion"],
    ["lettuce", "lettuce", "radish", "radish", "spinach", "spinach"],
    ["bean", "bean", "pea", "pea", "zucchini", "zucchini"],
  ]).filter((c) => c.plantId !== "lettuce"), // harvested in June (h1); spinach is planned there
  plantings: [{ id: "plan-spinach", plantId: "spinach", cells: ["0-2", "1-2"], status: "planned", plannedDate: "2026-08-20", method: "direct" }],
};
/** Catalogue crops only and no unfavourable neighbours, so the bed card shows no warning badge. */
const HERB_BED = {
  id: "b2", name: "Herb Garden", x: 7, y: 0, width: 4, height: 3, environmentType: "raised_bed", raisedBedConfig: { heightCm: 80 },
  cells: cells([
    ["rosemary", "thyme", "chives", "dill"],
    ["thyme", "chives", "parsley", "basil"],
    ["strawberry", "dill", "parsley", "basil"],
  ]),
};
/** Empty bed for the add-plants GIF (1.2 × 1.2 m at the 30 cm grid). */
const KITCHEN_BED = { id: "b3", name: "Kitchen Garden", x: 0, y: 5, width: 4, height: 4, environmentType: "outdoor_bed", cells: [] };

/** Eight weeks of eggs from five hens, 3 to 5 a day, up to the clock's day. */
function eggLog() {
  return Array.from({ length: 56 }, (_, i) => ({
    id: `egg${i}`, animalId: "a1", type: "eggs", unit: "pieces",
    date: new Date(NOW.getTime() - i * 86_400_000).toISOString().slice(0, 10), quantity: 3 + ((i * 7) % 3),
  }));
}

/** Sample data, as an older persisted state: the store's migration brings it to the current version. */
function sampleState(beds: object[]) {
  return {
    state: {
      locale: "en",
      gardens: [{ id: "demo", name: "My Garden", season: "2026", beds, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-08-17T18:00:00Z" }],
      activeGardenId: "demo",
      tasks: [
        { id: "t1", gardenId: "demo", type: "water", title: "Water raised beds", dueDate: "2026-08-18" },
        { id: "t2", gardenId: "demo", type: "harvest", title: "Harvest tomatoes", dueDate: "2026-08-19", plantId: "tomato" },
      ],
      harvests: [
        { id: "h1", gardenId: "demo", bedId: "b1", plantId: "lettuce", date: "2026-06-20", weightGrams: 800, quality: 4 },
        { id: "h2", gardenId: "demo", bedId: "b1", plantId: "carrot", date: "2026-08-05", weightGrams: 1500, quality: 4 },
        { id: "h3", gardenId: "demo", bedId: "b1", plantId: "tomato", date: "2026-08-15", weightGrams: 2500, quality: 5 },
      ],
      animals: [
        { id: "a1", type: "chicken", name: "The Ladies", count: 5, acquiredDate: "2026-01-15" },
        { id: "a2", type: "bee", name: "Hive Alpha", count: 2, acquiredDate: "2026-03-01" },
      ],
      animalProducts: [
        ...eggLog(),
        { id: "p4", animalId: "a2", type: "honey", date: "2026-07-20", quantity: 8, unit: "kg" },
        { id: "p5", animalId: "a2", type: "wax", date: "2026-07-20", quantity: 0.3, unit: "kg" },
      ],
      feedEntries: [
        { id: "f1", animalId: "a1", date: "2026-07-25", feedType: "Layer pellets", quantity: 25, unit: "kg", cost: 18.9 },
        { id: "f2", animalId: "a1", date: "2026-08-10", feedType: "Grain mix", quantity: 10, unit: "kg", cost: 9.5 },
        { id: "f3", animalId: "a2", date: "2026-08-02", feedType: "Sugar syrup", quantity: 5, unit: "liters", cost: 6.4 },
      ],
      healthEvents: [{ id: "he1", animalId: "a1", date: "2026-03-01", type: "vaccination", description: "Newcastle disease", cost: 25 }],
      journalEntries: [],
      expenses: [
        { id: "e1", gardenId: "demo", date: "2026-03-01", category: "seeds", description: "Spring seeds", amountCents: 4500 },
        { id: "e2", gardenId: "demo", date: "2026-03-15", category: "soil", description: "Compost delivery", amountCents: 8000 },
      ],
      seeds: [], soilTests: [], amendments: [], pests: [], waterEntries: [], pantryItems: [],
      customPlants: [], seasonArchives: [], weatherHistory: [],
      weatherApiKey: "", locationLat: 48.1351, locationLon: 11.582, locationName: "Munich",
      lastFrostDate: "2026-05-15", gridCellSizeCm: 30, backendUrl: null, unitSystem: "metric",
      theme: "dark",
      alerts: { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true },
      lastBackupDate: "2026-08-17T10:00:00Z",
      siteHintDismissed: true,
    },
    version: 3,
  };
}

/** A fixed Open-Meteo forecast from the clock's day on (lib/weather.ts openMeteoUrl). */
function forecast() {
  const day = (i: number) => new Date(NOW.getTime() + i * 86_400_000).toISOString().slice(0, 10);
  return {
    current: { temperature_2m: 19, apparent_temperature: 19, relative_humidity_2m: 64, weather_code: 2, wind_speed_10m: 9, is_day: 1 },
    daily: {
      time: [0, 1, 2, 3, 4, 5, 6].map(day),
      weather_code: [2, 1, 0, 3, 61, 80, 2],
      temperature_2m_max: [25, 27, 28, 24, 20, 21, 24],
      temperature_2m_min: [13, 14, 15, 14, 12, 11, 12],
      precipitation_probability_max: [10, 5, 0, 30, 80, 60, 20],
      precipitation_sum: [0, 0, 0, 0.4, 6.2, 3.1, 0],
    },
  };
}

async function newContext(browser: Browser, viewport: { width: number; height: number }, state: object): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport, colorScheme: "dark", timezoneId: TZ, locale: "en-GB",
    // The PWA's service worker would fetch past context.route (and serve stale assets).
    serviceWorkers: "block",
  });
  await context.clock.install({ time: NOW });
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE)) return route.continue();
    if (url.startsWith("https://api.open-meteo.com/")) return route.fulfill({ json: forecast() });
    return route.abort();
  });
  await context.addInitScript((s) => {
    if (!localStorage.getItem("gardener-storage")) localStorage.setItem("gardener-storage", JSON.stringify(s));
  }, state);
  return context;
}

/** Opens a route and waits until its heading is drawn and the app has settled. */
async function open(page: Page, hash: string, heading: string | RegExp) {
  await page.goto(`${BASE}/#${hash}`);
  await page.getByRole("heading", { name: heading }).first().waitFor({ timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(800);
}

async function shoot(page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${OUT}/${name}.png`, clip });
  console.log(`  ${name}.png`);
}

/**
 * Choose Basil and Lettuce, place each in two cells of the empty bed, select Done: frames at the
 * desktop size (sidebar shown), scaled to 1000 px wide into a 64-colour GIF.
 */
async function recordAddPlants(browser: Browser) {
  const context = await newContext(browser, { width: 1280, height: 800 }, sampleState([VEGETABLE_BED, HERB_BED, KITCHEN_BED]));
  const dir = mkdtempSync(join(tmpdir(), "gardener-gif-"));
  try {
    const page = await context.newPage();
    await open(page, "/planner?bed=b3", "Kitchen Garden");
    const frames: { file: string; seconds: number }[] = [];
    const frame = async (seconds: number) => {
      await page.waitForTimeout(250);
      const file = join(dir, `${String(frames.length).padStart(2, "0")}.png`);
      await page.screenshot({ path: file });
      frames.push({ file, seconds });
    };
    const palette = page.locator("aside");
    const cell = (x: number, y: number) => page.locator(`[data-x="${x}"][data-y="${y}"]`);
    const place = async (search: string, name: string, at: [number, number][]) => {
      const input = palette.getByPlaceholder("Search plants…");
      await input.click();
      await input.fill(search);
      await frame(0.9);
      await palette.getByRole("button", { name: new RegExp(`^${name}`) }).first().click();
      await frame(0.9);
      for (const [x, y] of at) {
        await cell(x, y).click();
        await frame(0.8);
      }
    };
    await frame(1.2);
    await place("Basil", "Basil", [[0, 0], [1, 0]]);
    await place("Lettuce", "Lettuce", [[0, 2], [1, 2]]);
    await page.getByRole("button", { name: /^Done$/ }).click();
    await page.mouse.move(0, 0);
    await frame(2.5);

    // Still image for readers who prefer reduced motion: the finished bed.
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", frames[frames.length - 1].file, "-vf", "scale=1000:-1:flags=lanczos", `${OUT}/add-plants-still.png`]);
    const list = join(dir, "frames.txt");
    writeFileSync(list, frames.map((f) => `file '${f.file}'\nduration ${f.seconds}`).join("\n") + `\nfile '${frames[frames.length - 1].file}'\n`);
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list,
      "-vf", "scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=full[p];[b][p]paletteuse=dither=none",
      "-fps_mode", "vfr", "-loop", "0", `${OUT}/add-plants.gif`,
    ]);
    console.log("  add-plants.gif, add-plants-still.png");
  } finally {
    await context.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Fails before any image is overwritten when a tool or the server is missing. */
async function preflight() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  } catch (e) {
    throw new Error("ffmpeg not found on the PATH: it assembles add-plants.gif.", { cause: e });
  }
  try {
    const res = await fetch(BASE);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    throw new Error(`No app at ${BASE} (${(e as Error).message}): run \`npm run build && npm run preview\` first, or set SCREENSHOT_BASE.`, { cause: e });
  }
}

async function main() {
  await preflight();
  const browser = await chromium.launch();
  try {
    console.log(`Screenshots of ${BASE} into ${OUT}/`);

    const desktop = await newContext(browser, { width: 1280, height: 800 }, sampleState([VEGETABLE_BED, HERB_BED]));
    const page = await desktop.newPage();
    await open(page, "/", "Today");
    await shoot(page, "dashboard");
    await open(page, "/planner", "Planner");
    await shoot(page, "planner");
    await open(page, "/plants", /Plants/);
    await shoot(page, "plants");
    await open(page, "/calendar", /Calendar/);
    await shoot(page, "calendar");
    await open(page, "/livestock", /Animals|Livestock/);
    await shoot(page, "livestock");
    await open(page, "/sufficiency", /Self-sufficiency/);
    // Ends between two cards (and below a sidebar entry), not inside text.
    await shoot(page, "sufficiency", { x: 0, y: 0, width: 1280, height: 738 });
    await desktop.close();

    const mobile = await newContext(browser, { width: 390, height: 844 }, sampleState([VEGETABLE_BED, HERB_BED]));
    const mpage = await mobile.newPage();
    await open(mpage, "/", "Today");
    await shoot(mpage, "mobile-dashboard");
    await mobile.close();

    await recordAddPlants(browser);
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
