import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { useStore } from "@/store";
import { startPlanTaskSync } from "@/store/planTaskSync";
import type { Bed, Garden } from "@/types/garden";
import type { Task } from "@/types/task";

/**
 * Plan task UI (seasonal planning PR 6, design §6.2): checking off a
 * transplant task marks the plan planted (one undo for both), the
 * "From plan" link, and the suggestions of "suggest only".
 */

type ToastCall = { message: string; type: string; action?: { label: string; onClick: () => void } };
const toasts: ToastCall[] = [];
let confirmAnswer = true;
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    toast: (message: string, type: string, opts?: { action?: ToastCall["action"] }) => toasts.push({ message, type, action: opts?.action }),
    confirm: () => Promise.resolve(confirmAnswer),
  }),
  useConfirmDelete: () => () => Promise.resolve(true),
}));

const { useTaskActions } = await import("@/hooks/useTaskActions");
const { TaskRow } = await import("@/components/calendar/TaskRow");
const { PlanTaskSuggestions } = await import("@/components/calendar/PlanTaskSuggestions");
const { TaskCalendar } = await import("@/components/calendar/TaskCalendar");

const en = JSON.parse(readFileSync("public/locales/en/translation.json", "utf8"));
const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({ lng: "en", fallbackLng: false, resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const t = (key: string, o?: Record<string, unknown>) => i18n.t(key, o);

let gid = "";
let bid = "";
let stop: (() => void) | null = null;
const garden = (): Garden => useStore.getState().gardens.find((g) => g.id === gid)!;
const bed = (): Bed => garden().beds.find((b) => b.id === bid)!;
const task = (id: string) => useStore.getState().tasks.find((x) => x.id === id);

function wrap(node: React.ReactNode) {
  return render(<I18nextProvider i18n={i18n}><MemoryRouter>{node}</MemoryRouter></I18nextProvider>);
}

function CompleteButton({ id }: { id: string }) {
  const { complete } = useTaskActions();
  return <button type="button" onClick={() => void complete(useStore.getState().tasks.find((x) => x.id === id)!)}>complete</button>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2027, 4, 12, 10)); // Wednesday 12 May 2027
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.open = false; });
  toasts.length = 0;
  confirmAnswer = true;
  useStore.setState({
    gardens: [], seasonArchives: [], tasks: [], customPlants: [], syncEpoch: 0,
    lastFrostDate: "2027-05-15", locationLat: 48, planTaskMode: "auto", locale: "en",
  });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "Bed A", x: 0, y: 0, width: 4, height: 1, environmentType: "outdoor_bed" });
  bid = garden().beds[0].id;
});
afterEach(() => {
  stop?.();
  stop = null;
  vi.useRealTimers();
});

describe("completing a plan task", () => {
  it("checking off the transplant task marks the plan planted today; one undo reverts both", async () => {
    stop = startPlanTaskSync({ t, language: "en" });
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    const key = `${id}:transplant:0`;
    expect(task(key)!.title).toBe("Transplant: Tomato");
    wrap(<CompleteButton id={key} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "complete" })); });

    expect(bed().plantings.find((p) => p.id === id)).toMatchObject({ status: "growing", plantedDate: "2027-05-12" });
    expect(task(key)!.completedDate).toBe("2027-05-12");
    // Harvest now counts from the real planting day (12 May + 60 days).
    expect(task(`${id}:harvest:0`)!.dueDate).toBe("2027-07-11");
    expect(toasts.at(-1)!.message).toBe("Done and marked planted: Transplant: Tomato");

    act(() => toasts.at(-1)!.action!.onClick());
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
    expect(task(key)!.completedDate).toBeUndefined();
    expect(task(`${id}:harvest:0`)!.dueDate).toBe("2027-07-19");
  });

  it("the undo also brings back the plan's open tasks the sync removed (suggest only would not re-create them)", async () => {
    stop = startPlanTaskSync({ t, language: "en" });
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    useStore.setState({ planTaskMode: "suggest" });
    const hardenOff = task(`${id}:harden_off:0`)!;
    wrap(<CompleteButton id={`${id}:transplant:0`} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "complete" })); });
    expect(task(`${id}:harden_off:0`)).toBeUndefined();
    act(() => toasts.at(-1)!.action!.onClick());
    expect(task(`${id}:harden_off:0`)).toEqual(hardenOff);
    expect(task(`${id}:transplant:0`)!.completedDate).toBeUndefined();
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
  });

  it("declining to clear the crop on the cells leaves the plan and the task open", async () => {
    stop = startPlanTaskSync({ t, language: "en" });
    useStore.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "lettuce", plantedDate: "2027-04-01" });
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "carrot", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    confirmAnswer = false;
    wrap(<CompleteButton id={`${id}:sow_outdoors:0`} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "complete" })); });
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
    expect(task(`${id}:sow_outdoors:0`)!.completedDate).toBeUndefined();
  });

  it("other plan tasks complete like any task", async () => {
    stop = startPlanTaskSync({ t, language: "en" });
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    wrap(<CompleteButton id={`${id}:harden_off:0`} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "complete" })); });
    expect(task(`${id}:harden_off:0`)!.completedDate).toBe("2027-05-12");
    expect(bed().plantings.find((p) => p.id === id)!.status).toBe("planned");
  });
});

describe("From plan badge", () => {
  it("links to the bed in the planner at the month of the due date (this month when overdue)", () => {
    const base: Task = { id: "p:transplant:0", generatedKey: "p:transplant:0", source: "plan", plantingId: "p", gardenId: gid, bedId: bid, type: "transplant", title: "Transplant: Tomato", dueDate: "2027-06-03" };
    const { rerender } = wrap(<TaskRow task={base} group="later" onComplete={() => {}} />);
    const link = screen.getByRole("link", { name: "Open in planner: Transplant: Tomato" });
    expect(link).toHaveTextContent("From plan");
    expect(link.getAttribute("href")).toBe(`/planner?bed=${bid}&at=2027-06`);
    rerender(<I18nextProvider i18n={i18n}><MemoryRouter><TaskRow task={{ ...base, dueDate: "2027-04-03" }} group="overdue" onComplete={() => {}} /></MemoryRouter></I18nextProvider>);
    expect(screen.getByRole("link").getAttribute("href")).toBe(`/planner?bed=${bid}&at=2027-05`);
    rerender(<I18nextProvider i18n={i18n}><MemoryRouter><TaskRow task={{ ...base, source: undefined }} group="later" onComplete={() => {}} /></MemoryRouter></I18nextProvider>);
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("suggest only", () => {
  it("lists the missing plan tasks; Add adds one with its key, Dismiss records a tombstone (undo lifts it)", () => {
    useStore.setState({ planTaskMode: "suggest" });
    stop = startPlanTaskSync({ t, language: "en" });
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "carrot", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    expect(useStore.getState().tasks).toEqual([]);
    wrap(<PlanTaskSuggestions bedNames={new Map([[bid, "Bed A"]])} />);
    expect(screen.getByRole("heading", { name: /Suggestions from the plan · 3/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add: Sow outdoors: Carrot" }));
    expect(task(`${id}:sow_outdoors:0`)).toMatchObject({ source: "plan", dueDate: "2027-05-20" });
    expect(screen.queryByRole("button", { name: "Add: Sow outdoors: Carrot" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Clear: Carrot" }));
    expect(bed().plantings.find((p) => p.id === id)!.dismissedTasks).toEqual(["clear:0"]);
    expect(screen.queryByRole("button", { name: "Dismiss: Clear: Carrot" })).toBeNull();
    act(() => toasts.at(-1)!.action!.onClick());
    expect(bed().plantings.find((p) => p.id === id)!.dismissedTasks).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Add all" }));
    expect(useStore.getState().tasks.map((x) => x.type).sort()).toEqual(["clear", "harvest", "sow_outdoors"]);
    expect(screen.queryByRole("heading", { name: /Suggestions from the plan/ })).toBeNull();
  });

  it("shows nothing in automatic mode", () => {
    useStore.getState().addPlanting(gid, bid, { plantId: "carrot", cells: ["0-0"], plannedDate: "2027-05-20" });
    wrap(<PlanTaskSuggestions bedNames={new Map()} />);
    expect(screen.queryByRole("heading")).toBeNull();
  });
});

describe("the old Suggest tasks action", () => {
  it("is offered only with plan tasks off (otherwise the plan already covers every crop in the beds)", () => {
    useStore.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "lettuce", plantedDate: "2027-04-01" });
    useStore.setState({ tasks: [{ id: "t1", gardenId: gid, type: "custom", title: "Mine", dueDate: "2027-05-20" }], planTaskMode: "auto" });
    const { unmount } = wrap(<TaskCalendar />);
    expect(screen.queryByRole("button", { name: "Suggest tasks" })).toBeNull();
    unmount();
    useStore.setState({ planTaskMode: "off" });
    wrap(<TaskCalendar />);
    expect(screen.getByRole("button", { name: "Suggest tasks" })).toBeInTheDocument();
  });
});
