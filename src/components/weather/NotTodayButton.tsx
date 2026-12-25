import { useCallback, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { EyeOff } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { WeatherAlert } from "@/lib/weatherAlerts";
import { useAlertDismissal } from "./alerts";

/**
 * "Nicht heute": hides an alert card for the rest of the day on this device
 * (docs/design/iot.md §10.4), with an undo toast. `alerts` are the card's
 * members (merged ids included through `alertMemberIds`). The button goes
 * away with its card, so `onDismissed` moves the focus somewhere that stays.
 */
export function NotTodayButton({ alerts, title, onDismissed, className = "" }: {
  alerts: readonly Pick<WeatherAlert, "id" | "mergedIds">[];
  /** The card's title, for the accessible name ("Nicht heute: Hochbeet 2 ist trocken"). */
  title: string;
  onDismissed?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { dismiss } = useAlertDismissal();
  return (
    <Button
      variant="ghost"
      size="sm"
      // Its icon lines up with the alert's text: alone in the row, or wrapped below the task button on phones.
      className={`first:-ml-3 max-sm:-ml-3 ${className}`}
      aria-label={t("alerts.notTodayNamed", { title })}
      onClick={() => {
        dismiss(alerts);
        onDismissed?.();
      }}
    >
      <EyeOff size={16} aria-hidden="true" />
      {t("alerts.notToday")}
    </Button>
  );
}

/** A focus target for after a dismissal (the surrounding card or section, `tabIndex={-1}`). */
export function useFocusAfterDismiss<T extends HTMLElement>(): [RefObject<T | null>, () => void] {
  const ref = useRef<T>(null);
  const focus = useCallback(() => {
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
  }, []);
  return [ref, focus];
}
