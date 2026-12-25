import { test as base } from "@playwright/test";

export * from "@playwright/test";

/**
 * The instant the e2e specs start at, instead of the wall clock. 11:00 UTC is
 * 12:00 in Berlin (the seed gardens' location): the sun is up and hours from
 * sunset. The local date is 2026-12-15 in every time zone from UTC−11 (00:00)
 * to UTC+12 (23:00); Node and the browser both use the system time zone (no
 * timezoneId), so dates a spec builds in Node match the page's. It lies
 * inside the demo data's season (e2e/fixtures/demo-state.json). On the wall
 * clock specs failed in the minutes before sunset, around midnight and, with
 * the demo data, from 2027.
 */
export const E2E_NOW = new Date("2026-12-15T11:00:00Z");

/**
 * `test` with the clock of the browser context (every page, also one from
 * `context.newPage()`) installed at `now` (default E2E_NOW) before the first
 * navigation. Time then flows and timers fire as usual. A spec that needs
 * another instant sets `test.use({ now: … })`.
 */
export const test = base.extend<{ now: Date }>({
  now: [E2E_NOW, { option: true }],
  context: async ({ context, now }, use) => {
    await context.clock.install({ time: now });
    await use(context);
  },
});
