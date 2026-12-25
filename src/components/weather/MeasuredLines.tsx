import type { AlertGroup } from "@/lib/weatherAlerts";
import { useAlertText } from "./alerts";

/**
 * "Gemessen: 0,8 °C um 05:00" under a forecast warning that a measured
 * greenhouse frost was folded into (§10.3), for every member that has one;
 * named when the card stands for several greenhouses.
 */
export function MeasuredLines({ group }: { group: AlertGroup }) {
  const alertText = useAlertText();
  const lines = group.alerts.map((a) => ({ a, text: alertText(a) })).filter((x) => x.text.measured);
  if (!lines.length) return null;
  return (
    <>
      {lines.map(({ a, text }) => (
        <span key={a.id} className="mt-0.5 block font-medium text-gray-800 dark:text-gray-200">
          {group.alerts.length > 1 ? `${String(a.titleParams?.name ?? "")} · ${text.measured}` : text.measured}
        </span>
      ))}
    </>
  );
}
