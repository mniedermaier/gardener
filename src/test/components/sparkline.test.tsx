/** Sparkline (ui/charts): gaps split the line, a lone value is a dot, the label is the text alternative (docs/design/iot.md §9.3). Meter: value text with the unit. */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Meter, Sparkline } from "@/components/ui/charts";

const pathOf = (container: HTMLElement) => container.querySelector("path")?.getAttribute("d") ?? "";

describe("Sparkline", () => {
  it("a plain series draws one line and marks the last point (as before)", () => {
    const { container } = render(<Sparkline values={[1, 3, 2]} label="Harvest, last 3 weeks" />);
    expect(screen.getByRole("img", { name: "Harvest, last 3 weeks" })).toBeInTheDocument();
    expect(pathOf(container).match(/M/g)).toHaveLength(1);
    expect(container.querySelectorAll("circle")).toHaveLength(1);
  });

  it("null values are gaps: the path restarts after each, a value alone between gaps is a dot", () => {
    const { container } = render(<Sparkline values={[1, 2, null, null, 3, 4, null, 5, null]} label="x" width={100} />);
    const d = pathOf(container);
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.match(/L/g)).toHaveLength(2);
    // The lone 5 as a small dot, and the last-point mark on it (the last known value).
    const circles = [...container.querySelectorAll("circle")];
    expect(circles.map((c) => c.getAttribute("r"))).toEqual(["1.5", "3"]);
    expect(circles[0].getAttribute("cx")).toBe(circles[1].getAttribute("cx"));
  });

  it("fewer than two known values draw nothing", () => {
    const { container } = render(<Sparkline values={[null, 4, null]} label="x" />);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("baseline data spans the values; zero starts at 0", () => {
    const zero = render(<Sparkline values={[50, 60]} label="a" height={24} />);
    const data = render(<Sparkline values={[50, 60]} label="b" height={24} baseline="data" />);
    const ys = (c: HTMLElement) => pathOf(c).match(/,(\d+(\.\d)?)/g)!.map((m) => Number(m.slice(1)));
    expect(ys(zero.container)[0]).toBeLessThan(10);
    expect(ys(data.container)).toEqual([22, 2]);
  });
});

describe("Meter", () => {
  it("announces the value with its unit when given (aria-valuetext); without it, only the number", () => {
    const { rerender } = render(<Meter actual={24} max={100} target={40} label="Soil moisture" valueText="24 %" />);
    const meter = screen.getByRole("meter", { name: "Soil moisture" });
    expect(meter).toHaveAttribute("aria-valuenow", "24");
    expect(meter).toHaveAttribute("aria-valuetext", "24 %");
    rerender(<Meter actual={24} max={100} label="Soil moisture" />);
    expect(screen.getByRole("meter")).not.toHaveAttribute("aria-valuetext");
  });
});
