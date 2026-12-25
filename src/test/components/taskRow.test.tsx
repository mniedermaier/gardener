import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import type { Task } from "@/types/task";
import { TaskRow } from "@/components/calendar/TaskRow";
import { en, i18n } from "./siteTestUtils";

/** The type in a task row's meta line (Heute, the task page). */

const task = (type: unknown): Task => ({ id: "t1", gardenId: "g1", type, title: "Do it", dueDate: "2026-06-10" }) as Task;

/** The row's text with non-breaking spaces as plain ones. */
const text = () => document.body.textContent!.replace(/[\u00a0\u202f]/g, " ");

function renderRow(t: Task) {
  render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <TaskRow task={t} group="today" bedName="Hochbeet" onComplete={() => {}} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

describe("TaskRow type label", () => {
  it("names a known type", () => {
    renderRow(task("water"));
    expect(text()).toContain(`${en.calendar.taskTypes.water} · Hochbeet`);
  });

  it.each([[undefined], ["fly_to_the_moon"]])("falls back to a generic label for type %s, never the raw key", (type) => {
    renderRow(task(type));
    expect(document.body.textContent).not.toContain("calendar.taskTypes");
    expect(text()).toContain(`${en.calendar.taskTypeUnknown} · Hochbeet`);
  });
});
