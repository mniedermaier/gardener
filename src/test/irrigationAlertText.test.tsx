/**
 * The texts of irrigation alerts (PR 5, review): times of yesterday read
 * naturally in every locale (no "um gestern, 22:00"), and a dry bed's run of
 * yesterday evening reads "Zuletzt bewässert", never "Heute bewässert".
 */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { useAlertText } from "@/components/weather/alerts";
import type { WeatherAlert } from "@/lib/weatherAlerts";

const LOCALES = ["de", "en", "es", "fr", "sv"] as const;
const resources = Object.fromEntries(LOCALES.map((l) => [l, { translation: JSON.parse(readFileSync(`public/locales/${l}/translation.json`, "utf8")) }]));
const n = (s: string | undefined) => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

async function textOf(locale: string, alert: WeatherAlert) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({ lng: locale, fallbackLng: false, resources, interpolation: { escapeValue: false } });
  useStore.setState({ locale: locale as never, unitSystem: "metric" });
  const wrapper = ({ children }: { children: ReactNode }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
  const { result } = renderHook(() => useAlertText(), { wrapper });
  return result.current(alert);
}

const now = new Date();
const yesterdayAt = (h: number, m: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, h, m).toISOString();

const noFlow = (started: string): WeatherAlert => ({
  id: "x", type: "irrigation_failed", severity: "danger", titleKey: "alerts.irrigationFailedTitle", descriptionKey: "alerts.irrigationNoFlowDesc",
  titleParams: { place: "Beet" }, descriptionParams: { name: "Valve", place: "Beet", started, durationS: 300 },
});
const dryWith = (irrigation: WeatherAlert["irrigation"]): WeatherAlert => ({
  id: "d", type: "soil_dry", severity: "warning", titleKey: "alerts.sensorDryTitle", descriptionKey: "alerts.sensorDryWateredDesc",
  titleParams: { bed: "Beet" }, descriptionParams: { moisture: 20, dryBelow: 40 }, irrigation,
});

beforeEach(() => useStore.setState({ locale: "en" }));

describe("irrigation alert texts", () => {
  it("a no-flow run of yesterday: the time phrase stands without a clock preposition", async () => {
    const started = yesterdayAt(22, 0);
    expect(n((await textOf("de", noFlow(started))).description)).toBe("Valve hat geöffnet (gestern, 22:00), aber es floss kein Wasser. Wasserhahn, Filter und Leitung prüfen.");
    expect(n((await textOf("en", noFlow(started))).description)).toMatch(/^Valve opened \(yesterday, 22:00\), but no water flowed\./);
  });

  it("a run of yesterday evening that still holds the task: 'Last watered', never 'today'", async () => {
    const ir = { state: "earlier" as const, started: yesterdayAt(23, 30), ended: yesterdayAt(23, 55), liters: 40, holdsTask: true };
    expect(n((await textOf("de", dryWith(ir))).irrigation)).toBe("Zuletzt bewässert gestern, 23:55 (40 l).");
    expect(n((await textOf("en", dryWith(ir))).irrigation)).toBe("Last watered yesterday, 23:55 (40 l).");
  });

  it.each(LOCALES)("%s: no clock preposition right before a time phrase that may be 'yesterday, 22:00'", (l) => {
    const a = resources[l].translation.alerts as Record<string, string>;
    // Prepositions that only fit a bare clock time ("um 22:00", "at 22:00", "a las 22:00", "à 22:00", "kl. 22:00"); "von … bis" style
    // ranges are written as "(start – end)" instead.
    const bad = /(?:^|\s)(?:um|at|a|las|à|kl\.)\s*$/i;
    for (const [key, text] of Object.entries(a)) {
      if (!key.startsWith("irrigation")) continue;
      for (const param of ["started", "ended", "time"]) {
        const i = text.indexOf(`{{${param}}}`);
        if (i >= 0) expect(text.slice(0, i), `${l} alerts.${key}`).not.toMatch(bad);
      }
    }
  });
});
