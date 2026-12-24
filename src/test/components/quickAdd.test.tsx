import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useCallback, useState } from "react";
import { QuickAdd } from "@/components/layout/QuickAdd";
import { useOpenAddOnNavigate } from "@/hooks/useOpenAddOnNavigate";

function HarvestPage() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useOpenAddOnNavigate(useCallback(() => setOpen(true), []));
  return (
    <div>
      <p>harvest page</p>
      <p data-testid="dialog">{open ? "open" : "closed"}</p>
      <p data-testid="state">{location.state ? "has-state" : "no-state"}</p>
      <p data-testid="url">{location.search + location.hash}</p>
    </div>
  );
}

function Back() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>back</button>;
}

function renderAt(path: string, before: string[] = []) {
  return render(
    <MemoryRouter initialEntries={[...before, path]} initialIndex={before.length}>
      <QuickAdd />
      <Back />
      <Routes>
        <Route path="/" element={<p>home</p>} />
        <Route path="/harvest" element={<HarvestPage />} />
        <Route path="/planner" element={<p>planner</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

// The Modal renders through <dialog>, which jsdom knows but does not implement.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  });
});

describe("QuickAdd", () => {
  it("navigates to the page and opens its add dialog, then clears the flag", async () => {
    const user = userEvent.setup();
    renderAt("/");
    await user.click(screen.getByRole("button", { name: "quickAdd.title" }));
    await user.click(screen.getByRole("button", { name: /quickAdd.harvest/ }));

    expect(await screen.findByText("harvest page")).toBeInTheDocument();
    expect(screen.getByTestId("dialog")).toHaveTextContent("open");
    expect(screen.getByTestId("state")).toHaveTextContent("no-state");
  });

  it("on the page itself keeps its query and hash and stacks no history entry", async () => {
    const user = userEvent.setup();
    renderAt("/harvest?view=list#month", ["/"]);
    await user.click(screen.getByRole("button", { name: "quickAdd.harvest" }));

    expect(screen.getByTestId("dialog")).toHaveTextContent("open");
    expect(screen.getByTestId("state")).toHaveTextContent("no-state");
    expect(screen.getByTestId("url")).toHaveTextContent("?view=list#month");

    await user.click(screen.getByRole("button", { name: "back" }));
    expect(await screen.findByText("home")).toBeInTheDocument();
  });

  it("stays out of the planner, which has its own bottom sheet", () => {
    renderAt("/planner");
    expect(screen.queryByRole("button", { name: "quickAdd.title" })).toBeNull();
  });
});
