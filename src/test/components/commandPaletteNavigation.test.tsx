import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import { useCallback, useState } from "react";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { useOpenAddOnNavigate } from "@/hooks/useOpenAddOnNavigate";
import { en, i18n, stubBrowser } from "./siteTestUtils";

/**
 * Choosing the page that is already open must not stack a second history
 * entry (Back would then seem to do nothing); an add action on its own page
 * keeps the page's query and hash, like the quick-add button.
 */

function HarvestPage() {
  const [open, setOpen] = useState(false);
  const { search, hash } = useLocation();
  useOpenAddOnNavigate(useCallback(() => setOpen(true), []));
  return (
    <div>
      <p>harvest page</p>
      <p data-testid="dialog">{open ? "open" : "closed"}</p>
      <p data-testid="url">{search + hash}</p>
    </div>
  );
}

function Back() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>back</button>;
}

function Shell() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>palette</button>
      <CommandPalette open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function renderAt(path: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/", path]} initialIndex={1}>
        <Shell />
        <Back />
        <Routes>
          <Route path="/" element={<p>home</p>} />
          <Route path="/harvest" element={<HarvestPage />} />
          <Route path="/seeds" element={<p>seeds page</p>} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const option = (name: string) => screen.getByRole("option", { name: new RegExp(`^${name}`) });

beforeEach(() => stubBrowser());

describe("CommandPalette navigation", () => {
  it("choosing the open page stacks no history entry", async () => {
    const user = userEvent.setup();
    renderAt("/harvest");
    await user.click(option(en.shell.nav.harvest));
    expect(screen.getByText("harvest page")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "back" }));
    expect(await screen.findByText("home")).toBeInTheDocument();
  });

  it("another page is a normal push", async () => {
    const user = userEvent.setup();
    renderAt("/harvest");
    await user.click(option(en.shell.nav.seeds));
    expect(await screen.findByText("seeds page")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "back" }));
    expect(await screen.findByText("harvest page")).toBeInTheDocument();
  });

  it("an add action on its own page opens the dialog, keeps query and hash, and stacks no entry", async () => {
    const user = userEvent.setup();
    renderAt("/harvest?view=list#month");
    await user.click(option(en.quickAdd.harvest));

    expect(screen.getByTestId("dialog")).toHaveTextContent("open");
    expect(screen.getByTestId("url")).toHaveTextContent("?view=list#month");

    await user.click(screen.getByRole("button", { name: "back" }));
    expect(await screen.findByText("home")).toBeInTheDocument();
  });

  it("offers 'Log harvest' for a zinnia, never for a bedding flower (petunia)", async () => {
    const user = userEvent.setup();
    renderAt("/");
    const input = screen.getByRole("combobox");
    await user.type(input, "Zinnia");
    expect(await screen.findByRole("option", { name: new RegExp(`^${en.shell.command.logHarvestFor.replace("{{name}}", "Zinnia")}`) })).toBeInTheDocument();
    await user.clear(input);
    await user.type(input, "Petunia");
    expect(await screen.findByRole("option", { name: /^Petunia/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: new RegExp(`^${en.shell.command.logHarvestFor.replace("{{name}}", "Petunia")}`) })).toBeNull();
  });
});
