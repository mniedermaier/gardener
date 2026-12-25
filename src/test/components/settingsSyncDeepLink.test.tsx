import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { useStore } from "@/store";

/** The top bar's key icon links to /settings?section=sync: the page brings the sync section into view and focus. */

afterEach(() => {
  vi.unstubAllGlobals();
  useStore.setState({ backendUrl: null } as never);
});

describe("Settings deep link to the sync section", () => {
  it("?section=sync scrolls to and focuses the sync heading", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    useStore.setState({ backendUrl: "http://backend-a", locationLat: null, locationLon: null } as never);
    render(
      <MemoryRouter initialEntries={["/settings?section=sync"]}>
        <Routes><Route path="/settings" element={<SettingsPage />} /></Routes>
      </MemoryRouter>,
    );
    const heading = await screen.findByRole("heading", { name: "settings.backend" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading.id).toBe("settings-sync");
    expect(scroll).toHaveBeenCalled();
  });
});
