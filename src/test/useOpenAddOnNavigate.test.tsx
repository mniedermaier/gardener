import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useOpenAddOnNavigate, useOpenAddParamsOnNavigate, type AddPrefill } from "@/hooks/useOpenAddOnNavigate";
import { useAddFromUrl } from "@/components/records/useAddFromUrl";

function Page({ open }: { open: (p?: AddPrefill) => void }) {
  useOpenAddOnNavigate(open);
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="loc">
        {`${location.pathname}|${location.search}|${location.hash}|${JSON.stringify(location.state)}`}
      </output>
      <button type="button" onClick={() => navigate(-1)}>back</button>
    </>
  );
}

function renderAt(entries: Parameters<typeof MemoryRouter>[0]["initialEntries"], open: (p?: AddPrefill) => void) {
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={entries!.length - 1}>
      <Page open={open} />
    </MemoryRouter>,
  );
}

const loc = () => screen.getByTestId("loc").textContent;

describe("useOpenAddOnNavigate", () => {
  it("opens once with the prefill and keeps query and hash when the flag is consumed", () => {
    const open = vi.fn();
    const prefill = { plantId: "tomato", bedId: "b1" };
    renderAt(["/", { pathname: "/tasks", search: "?filter=open", hash: "#today", state: { openAdd: true, prefill } }], open);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(prefill);
    expect(loc()).toBe("/tasks|?filter=open|#today|null");
  });

  it("replaces the history entry instead of pushing one", () => {
    const open = vi.fn();
    renderAt(["/", { pathname: "/tasks", search: "?filter=open", state: { openAdd: true } }], open);
    expect(loc()).toBe("/tasks|?filter=open||null");

    fireEvent.click(screen.getByRole("button", { name: "back" }));
    // A pushed entry would leave us on /tasks; a replaced one goes straight back.
    expect(loc()).toBe("/|||null");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps every param, add-looking ones included (planner ?bed= is its open bed)", () => {
    const open = vi.fn();
    renderAt([{ pathname: "/planner", search: "?bed=b1&at=2026-05", state: { openAdd: true } }], open);
    expect(open).toHaveBeenCalledTimes(1);
    expect(loc()).toBe("/planner|?bed=b1&at=2026-05||null");
  });

  it("does not open without the flag (a reload after it was consumed)", () => {
    const open = vi.fn();
    renderAt([{ pathname: "/tasks", search: "?filter=open", state: null }], open);
    expect(open).not.toHaveBeenCalled();
    expect(loc()).toBe("/tasks|?filter=open||null");
  });

  it("translates the prefill into query-style params for useOpenAddParamsOnNavigate", () => {
    const open = vi.fn();
    function ParamsPage() {
      useOpenAddParamsOnNavigate(open);
      return null;
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: "/harvest", state: { openAdd: true, prefill: { plantId: "kale", bedId: "b2", plantingId: "p9" } } }]}>
        <ParamsPage />
      </MemoryRouter>,
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ plant: "kale", bed: "b2", planting: "p9" });
  });
});

describe("useOpenAddOnNavigate next to useAddFromUrl", () => {
  function Both({ open, stateFirst }: { open: (p: unknown) => void; stateFirst: boolean }) {
    // Hook order is fixed per render; the prop only picks which variant is mounted.
    return stateFirst ? <StateThenUrl open={open} /> : <UrlThenState open={open} />;
  }
  function StateThenUrl({ open }: { open: (p: unknown) => void }) {
    useOpenAddParamsOnNavigate(open);
    useAddFromUrl(open);
    return <Loc />;
  }
  function UrlThenState({ open }: { open: (p: unknown) => void }) {
    useAddFromUrl(open);
    useOpenAddParamsOnNavigate(open);
    return <Loc />;
  }
  function Loc() {
    const l = useLocation();
    return <output data-testid="loc">{`${l.pathname}|${l.search}|${JSON.stringify(l.state)}`}</output>;
  }

  for (const stateFirst of [true, false]) {
    it(`keeps unrelated params and drops the add params (${stateFirst ? "state hook first" : "url hook first"})`, () => {
      const open = vi.fn();
      render(
        <MemoryRouter initialEntries={[{ pathname: "/harvest", search: "?plant=kale&view=list", state: { openAdd: true } }]}>
          <Both open={open} stateFirst={stateFirst} />
        </MemoryRouter>,
      );
      expect(loc()).toBe("/harvest|?view=list|null");
    });
  }
});

describe("useAddFromUrl", () => {
  it("opens with the params, then drops only its own keys", () => {
    const open = vi.fn();
    function UrlPage() {
      useAddFromUrl(open);
      const l = useLocation();
      return <output data-testid="loc">{`${l.pathname}|${l.search}`}</output>;
    }
    render(
      <MemoryRouter initialEntries={["/journal?add=1&bed=b1&view=list"]}>
        <UrlPage />
      </MemoryRouter>,
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ bed: "b1" }));
    expect(loc()).toBe("/journal|?view=list");
  });
});
