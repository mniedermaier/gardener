import { describe, it, expect, vi, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTransientFeedback } from "@/components/planner/useTransientFeedback";

afterEach(() => vi.useRealTimers());

describe("useTransientFeedback", () => {
  it("clears a message after its time", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useTransientFeedback(4000));
    act(() => result.current[1]("Kein Platz"));
    expect(result.current[0]?.text).toBe("Kein Platz");
    act(() => vi.advanceTimersByTime(4000));
    expect(result.current[0]).toBeNull();
  });

  it("the same message again restarts the timer and is a new message", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useTransientFeedback(4000));
    act(() => result.current[1]("Kein Platz"));
    const firstId = result.current[0]!.id;
    act(() => vi.advanceTimersByTime(3000));
    act(() => result.current[1]("Kein Platz"));
    expect(result.current[0]!.id).not.toBe(firstId);
    act(() => vi.advanceTimersByTime(3000)); // 6 s after the first, 3 s after the repeat
    expect(result.current[0]?.text).toBe("Kein Platz");
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current[0]).toBeNull();
  });

  it("keeps the tone", () => {
    const { result } = renderHook(() => useTransientFeedback());
    act(() => result.current[1]("Geplant", "info"));
    expect(result.current[0]?.tone).toBe("info");
    act(() => result.current[1](null));
    expect(result.current[0]).toBeNull();
  });
});
