import type { Page } from "@playwright/test";

/**
 * The instant date-dependent specs run at, instead of the wall clock: noon in
 * Berlin (the seed gardens' location), so the sun is up and well before
 * sunset; the same calendar date in every time zone from UTC−11 to UTC+12, so
 * dates the spec builds in Node match the ones the page computes; inside the
 * demo data's season (e2e/fixtures/demo-state.json). Without it a spec could
 * fail in the minutes before sunset, around midnight or in another year.
 */
export const E2E_NOW = new Date("2026-12-15T11:00:00Z");

/** Pins the page's Date to E2E_NOW (timers keep running). Call before the first navigation. */
export const pinClock = (page: Page, at: Date = E2E_NOW) => page.clock.setFixedTime(at);
