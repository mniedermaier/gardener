import { useCallback, useEffect, useRef, useState } from "react";

export type FeedbackTone = "warning" | "info";

export interface TransientFeedback {
  text: string;
  tone: FeedbackTone;
  /** Counts up with every message: the same text twice is still a new message (timer restarts, screen readers hear it again). */
  id: number;
}

/** A message in the planner's mode bar ("No room here") that clears itself after `ms`. */
export function useTransientFeedback(ms = 4000) {
  const [feedback, setState] = useState<TransientFeedback | null>(null);
  const counter = useRef(0);
  const setFeedback = useCallback((text: string | null, tone: FeedbackTone = "warning") => {
    setState(text ? { text, tone, id: ++counter.current } : null);
  }, []);

  // Keyed on the message, not its text: a repeated message gets its full time again.
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setState(null), ms);
    return () => clearTimeout(timer);
  }, [feedback, ms]);

  return [feedback, setFeedback] as const;
}
