import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { useStore } from "@/store";
import { resetSensors } from "@/lib/sensors";
import { resetBackendAuth } from "@/lib/backendFetch";

/**
 * Settings › Alerts › "Sensor alerts" (docs/design/iot.md §10.2, PR 3): only
 * with a backend that has sensors; on while `alerts.sensorAlerts` is missing
 * (data from older builds), off only when false.
 */

const LIST = { sources: [{ kind: "ha", state: "connected", since: "2027-01-01T00:00:00Z" }], sensors: [], limits: { maxSensors: 100, accepted: 0 } };
const BASE = { frostAlertEnabled: true, frostThresholdC: 2, wateringReminders: true, greenhouseAlerts: true, weeklyDigest: true };

function renderPage() {
  return render(<MemoryRouter><SettingsPage /></MemoryRouter>);
}

beforeEach(() => {
  resetSensors();
  resetBackendAuth();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  resetSensors();
  vi.unstubAllGlobals();
  useStore.setState({ backendUrl: null, alerts: BASE } as never);
});

describe("Settings: sensor alerts switch", () => {
  it("without a backend there is no switch", async () => {
    useStore.setState({ backendUrl: null, alerts: BASE } as never);
    renderPage();
    await screen.findByRole("checkbox", { name: /settings.alertTypes.frost/ });
    expect(screen.queryByRole("checkbox", { name: /settings.alertTypes.sensors/ })).toBeNull();
  });

  it("with sensors: on when the key is missing; switching it off stores false", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/api/sensors") ? new Response(JSON.stringify(LIST), { status: 200 }) : new Response("{}", { status: 200 }))));
    useStore.setState({ backendUrl: "http://backend-a", alerts: BASE } as never);
    renderPage();
    const box = await screen.findByRole("checkbox", { name: /settings.alertTypes.sensors/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(useStore.getState().alerts.sensorAlerts).toBe(false);
    expect((screen.getByRole("checkbox", { name: /settings.alertTypes.sensors/ }) as HTMLInputElement).checked).toBe(false);
  });
});
