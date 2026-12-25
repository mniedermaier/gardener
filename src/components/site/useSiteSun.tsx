import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import { Compass, Sun } from "lucide-react";
import { useStore } from "@/store";
import type { SiteLayer, SitePoint } from "@/types/site";
import { formatDeg, normalizeDeg, type SiteCtx } from "@/lib/site";
import { gardenDayStart, gardenToday, getSunDay, getSunPath, MIN_SHADOW_ALTITUDE_DEG, zoneGapHours, type SunSample } from "@/lib/sunlight";
import { objectsWithoutHeight, siteShadows } from "@/lib/siteSun";
import { toISODate, toDate } from "@/lib/format";
import { useFormat } from "@/hooks/useFormat";
import type { useUndo } from "@/hooks/useUndo";
import { Button } from "@/components/ui/Button";
import { DatePicker } from "@/components/ui/DatePicker";
import { IconButton } from "@/components/ui/IconButton";
import { Input } from "@/components/ui/Input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useSiteUrlState } from "./useSiteUrlState";

/**
 * The sun layer and "Set north" on the map page (docs/design/property-map.md
 * §9.1): the toolbar's *Sun* toggle (`?sun=1`), the bar with the date and the
 * time of day, what the canvas draws for them, and North mode
 * (`?mode=north`). SiteMapPage places what this returns.
 */

type Undo = ReturnType<typeof useUndo>;
export type SunPreset = "today" | "midsummer" | "midwinter" | "other";

/** What the canvas draws: the dial (sun path, sun, shadow direction), the shadows, the north needle. */
export interface CanvasSun {
  /** The map's north, or the needle's while "Set north" runs. */
  northDeg: number;
  path: SunSample[];
  sample: SunSample | null;
  shadows: Array<{ id: string; polygons: SitePoint[][] }>;
  /** "Set north": the needle turns (a preview; *Done* writes). */
  onNorth?: (deg: number) => void;
  snap: boolean;
}

interface Options {
  gardenId: string;
  site: SiteLayer;
  ctx: SiteCtx;
  wide: boolean;
  /** Draw, Calibrate or Align mode runs: no sun on the canvas, no bar. */
  otherMode: boolean;
  pushUndo: Undo["pushUndo"];
  toolbarRef: (el: HTMLDivElement | null) => void;
}

export interface SiteSunFlows {
  northActive: boolean;
  sunButton: ReactNode;
  /** The sun layer's controls (null while it is off or a mode runs). */
  sunBar: ReactNode;
  /** North mode's bar (replaces the toolbar). */
  northBar: ReactNode;
  canvasSun: CanvasSun | null;
  /** The live region of the sun layer and North mode. */
  live: ReactNode;
}

/** Midsummer and midwinter of `year`; they swap south of the equator (§9.1). */
export function presetDate(preset: Exclude<SunPreset, "other">, lat: number, today: Date): Date {
  if (preset === "today") return today;
  const june = (preset === "midsummer") === lat >= 0;
  return new Date(today.getFullYear(), june ? 5 : 11, 21, 12);
}

/** The sample of `path` closest to the instant `ms` (epoch milliseconds). */
export function nearestSample(path: readonly SunSample[], ms: number): number {
  let best = 0;
  for (let i = 1; i < path.length; i++) {
    if (Math.abs(path[i].time.getTime() - ms) < Math.abs(path[best].time.getTime() - ms)) best = i;
  }
  return best;
}

/** More than this many hours between the device's zone and the garden's longitude: say whose clock the times are on. */
export const ZONE_HINT_HOURS = 2;

const COMPASS = ["n", "ne", "e", "se", "s", "sw", "w", "nw"] as const;
/** One of 8 compass points for an azimuth from north, clockwise. */
export function compassPoint(azimuthDeg: number): (typeof COMPASS)[number] {
  return COMPASS[Math.round(normalizeDeg(azimuthDeg) / 45) % 8];
}

export function useSiteSun({ gardenId, site, ctx, wide, otherMode, pushUndo, toolbarRef }: Options): SiteSunFlows {
  const { t } = useTranslation();
  const fmt = useFormat();
  const url = useSiteUrlState();
  const { lat, lon, updateSiteSettings } = useStore(useShallow((s) => ({
    lat: s.locationLat, lon: s.locationLon, updateSiteSettings: s.updateSiteSettings,
  })));
  const hasLocation = lat !== null && lon !== null;
  const northActive = url.mode === "north";
  const [now] = useState(() => new Date());
  // The garden's calendar day (its mean solar time), not the device's: a garden far away may already be on the next day.
  const today = useMemo(() => (lon === null ? now : gardenToday(now, lon)), [now, lon]);
  const [preset, setPreset] = useState<SunPreset>("today");
  const [other, setOther] = useState(() => toISODate(today));
  /** The time of day as minutes since the garden's mean midnight (kept across dates; null = the default). */
  const [minute, setMinute] = useState<number | null>(null);
  const [live, setLive] = useState("");

  const date = useMemo(() => {
    if (!hasLocation) return today;
    if (preset !== "other") return presetDate(preset, lat, today);
    return toDate(other) ?? today;
  }, [hasLocation, preset, other, lat, today]);
  const day = useMemo(() => (hasLocation ? getSunDay(date, lat, lon) : null), [hasLocation, date, lat, lon]);
  const path = useMemo(() => (hasLocation ? getSunPath(date, lat, lon, 15) : []), [hasLocation, date, lat, lon]);
  // The garden's day from its mean midnight: the slider's instants all lie in it (no wrap at the device's midnight).
  const dayStart = hasLocation ? gardenDayStart(date, lon) : 0;
  const minutesOf = (d: Date) => (d.getTime() - dayStart) / 60_000;
  // The time of day: now on today's date while the sun is up, else solar noon; kept across dates.
  const defaultMinute = !day ? 12 * 60
    : preset === "today" && day.sunrise && day.sunset && now >= day.sunrise && now <= day.sunset ? minutesOf(now)
      : minutesOf(day.solarNoon);
  const index = path.length ? nearestSample(path, dayStart + (minute ?? defaultMinute) * 60_000) : -1;
  const sample = index >= 0 ? path[index] : null;

  // --- North mode -----------------------------------------------------------------------------
  // The needle's angle belongs to one visit of the mode (state adjusted during render, as Draw mode's points).
  const [north, setNorth] = useState({ active: northActive, deg: site.northDeg });
  if (north.active !== northActive) setNorth({ active: northActive, deg: site.northDeg });
  const northDeg = northActive ? north.deg : site.northDeg;

  const focusNorthButton = () => {
    let tries = 0;
    const attempt = () => {
      const el = document.querySelector<HTMLElement>("[data-site-north-button]") ?? document.querySelector<HTMLElement>("[data-site-sun-button]");
      if (el) el.focus({ preventScroll: true });
      else if (tries++ < 10) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
  };
  const northText = (deg: number) => (deg ? t("site.northAt", { angle: formatDeg(fmt, deg) }) : t("site.northUp"));
  const startNorth = () => {
    setLive(`${t("site.north.title")}. ${t("site.north.hint")}`);
    url.enterMode("north");
  };
  const cancelNorth = () => {
    setLive(t("site.north.cancelled"));
    url.leaveMode();
  };
  const finishNorth = (deg = north.deg) => {
    const before = site.northDeg;
    const next = normalizeDeg(deg);
    if (next !== before) {
      updateSiteSettings(gardenId, { northDeg: next });
      pushUndo({ label: "north", undo: () => updateSiteSettings(gardenId, { northDeg: before }) });
    }
    setLive(northText(next));
    url.leaveMode();
  };
  // Every way out of North mode (Done, Cancel, Esc, Android or browser Back) puts the focus back on *Set north*.
  const wasNorth = useRef(northActive);
  useEffect(() => {
    if (wasNorth.current && !northActive) focusNorthButton();
    wasNorth.current = northActive;
  });
  const keys = useRef({ cancelNorth });
  useEffect(() => {
    keys.current = { cancelNorth };
  });
  useEffect(() => {
    if (!northActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      keys.current.cancelNorth();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [northActive]);

  // --- what the canvas draws --------------------------------------------------------------------
  const uncalibrated = !!site.image && site.image.cmPerPx === null;
  const sunOn = url.sun && !otherMode;
  const showSun = sunOn && hasLocation;
  const shadowSample = showSun && !uncalibrated ? sample : null;
  const shadows = useMemo(() => (shadowSample ? siteShadows(site, ctx, shadowSample, northDeg) : []), [shadowSample, site, ctx, northDeg]);
  const onNorth = (deg: number) => setNorth({ active: true, deg });
  const canvasSun: CanvasSun | null = northActive || showSun ? {
    northDeg,
    path: showSun ? path : [],
    sample: showSun ? sample : null,
    shadows,
    onNorth: northActive ? onNorth : undefined,
    snap: site.snap,
  } : null;

  // --- texts -------------------------------------------------------------------------------------
  const position = sample ? t("site.sun.position", {
    direction: t(`site.sun.dir.${compassPoint(sample.azimuthDeg)}`),
    angle: formatDeg(fmt, Math.round(sample.altitudeDeg)),
  }) : "";
  const refCm = fmt.unitSystem === "imperial" ? 30.48 : 100;
  const shadowLine = sample
    ? sample.altitudeDeg > MIN_SHADOW_ALTITUDE_DEG
      ? t("site.sun.shadowRatio", {
        height: fmt.formatLength(refCm, { wholeFeet: true }),
        length: fmt.formatLength(refCm / Math.tan((sample.altitudeDeg * Math.PI) / 180)),
      })
      : t("site.sun.tooLow")
    : "";
  const withoutHeight = useMemo(() => objectsWithoutHeight(site), [site]);

  const choosePreset = (p: SunPreset) => {
    setPreset(p);
    if (!hasLocation) return;
    const d = p === "other" ? toDate(other) ?? today : presetDate(p, lat, today);
    const sd = getSunDay(d, lat, lon);
    setLive(sd.polar
      ? t(sd.polar === "day" ? "site.sun.polarDay" : "site.sun.polarNight")
      : t("site.sun.dayAnnounce", { date: fmt.formatDate(d, "dayMonth"), sunrise: fmt.formatTime(sd.sunrise!), sunset: fmt.formatTime(sd.sunset!) }));
  };

  // --- UI ----------------------------------------------------------------------------------------
  const sunButton = (
    <span className="contents" data-site-sun-tool>
      {wide ? (
        <Button
          variant="ghost"
          aria-pressed={url.sun}
          onClick={() => url.setSun(!url.sun)}
          data-site-sun-button
          className={url.sun ? "bg-garden-50 text-garden-800 dark:bg-garden-500/15 dark:text-garden-200" : ""}
        >
          <Sun size={16} aria-hidden="true" />
          {t("site.sun.button")}
        </Button>
      ) : (
        <IconButton
          icon={Sun}
          label={t("site.sun.button")}
          aria-pressed={url.sun}
          onClick={() => url.setSun(!url.sun)}
          data-site-sun-button
          className={url.sun ? "bg-garden-50 text-garden-800 dark:bg-garden-500/15 dark:text-garden-200" : ""}
        />
      )}
    </span>
  );

  // Phones: an icon button, so the sun's readout keeps the row.
  const northButton = wide ? (
    <Button variant="ghost" onClick={startNorth} data-site-north-button className="shrink-0">
      <Compass size={16} aria-hidden="true" />
      {t("site.north.button")}
    </Button>
  ) : (
    <IconButton icon={Compass} label={t("site.north.button")} onClick={startNorth} data-site-north-button />
  );

  const sunBar = sunOn && !northActive && url.view === "map" && (
    <SunBar
      wide={wide}
      hasLocation={hasLocation}
      day={day}
      path={path}
      zoneHint={hasLocation && !!day && zoneGapHours(day.solarNoon, lon) > ZONE_HINT_HOURS}
      index={index}
      onIndex={(i) => setMinute(minutesOf(path[i].time))}
      preset={preset}
      onPreset={choosePreset}
      other={other}
      onOther={(v) => {
        if (!v) return;
        setOther(v);
        setPreset("other");
      }}
      position={position}
      shadowLine={shadowLine}
      uncalibrated={uncalibrated}
      withoutHeight={withoutHeight}
      onShowList={() => url.setView("list")}
      northButton={northButton}
    />
  );

  const northBar = northActive && (
    <NorthBar wide={wide} deg={north.deg} onChange={onNorth} onCancel={cancelNorth} onDone={finishNorth} toolbarRef={toolbarRef} />
  );

  return {
    northActive,
    sunButton,
    sunBar,
    northBar,
    canvasSun,
    live: <p aria-live="polite" className="sr-only" data-site-sun-live>{live}</p>,
  };
}

interface SunBarProps {
  wide: boolean;
  hasLocation: boolean;
  day: ReturnType<typeof getSunDay> | null;
  path: SunSample[];
  /** The device's time zone is far from the garden's: the times are this device's. */
  zoneHint: boolean;
  index: number;
  onIndex: (i: number) => void;
  preset: SunPreset;
  onPreset: (p: SunPreset) => void;
  other: string;
  onOther: (iso: string) => void;
  position: string;
  shadowLine: string;
  uncalibrated: boolean;
  withoutHeight: number;
  onShowList: () => void;
  northButton: ReactNode;
}

/** Thumb width of the native range input (the noon tick lines up with the thumb's centre). */
const THUMB_PX = 16;

/**
 * The sun layer's controls (§9.1): the date (today, midsummer, midwinter or
 * another date) and the time of day from sunrise to sunset in 15-minute steps,
 * with the solar noon marked; what the sun does then; why some objects cast no
 * shadow; and *Set north*. Without a location: the way to Settings.
 */
function SunBar({
  wide, hasLocation, day, path, zoneHint, index, onIndex, preset, onPreset, other, onOther, position, shadowLine, uncalibrated, withoutHeight, onShowList, northButton,
}: SunBarProps) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const sliderId = useId();
  const frame = `flex shrink-0 flex-col gap-1.5 bg-white px-3 py-2 dark:bg-gray-900 ${wide ? "border-b border-gray-200 dark:border-white/10" : "border-t border-gray-200 dark:border-white/10"}`;

  if (!hasLocation) {
    return (
      <section aria-label={t("site.sun.title")} data-site-sun-bar className={frame}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-700 dark:text-gray-200">
          <Sun size={16} aria-hidden="true" className="shrink-0 text-amber-500" />
          <p className="min-w-0 flex-1">
            {t("site.sun.noLocation")}{" "}
            <Link to="/settings?section=location" className="inline-flex min-h-11 items-center font-medium text-garden-700 underline-offset-2 hover:underline dark:text-garden-300">
              {t("site.sun.setLocation")}
            </Link>
          </p>
          {northButton}
        </div>
      </section>
    );
  }

  const sample = index >= 0 ? path[index] : null;
  const noonIndex = day && path.length ? nearestSample(path, day.solarNoon.getTime()) : -1;
  const pct = path.length > 1 && noonIndex >= 0 ? (noonIndex / (path.length - 1)) * 100 : 50;
  const valueText = sample ? `${fmt.formatTime(sample.time)}, ${position}` : "";

  const dateControl = (
    <div className={`flex flex-wrap items-end gap-2 ${wide ? "" : "w-full"}`}>
      {/* Regular size: 44 px segments on phones (min-h-11), 36 px from sm up. */}
      <SegmentedControl
        fullWidth={!wide}
        label={t("site.sun.date")}
        value={preset}
        onChange={onPreset}
        options={[
          { value: "today", label: t("site.sun.today") },
          { value: "midsummer", label: t("site.sun.midsummer") },
          { value: "midwinter", label: t("site.sun.midwinter") },
          { value: "other", label: t("site.sun.other") },
        ]}
      />
      {preset === "other" && (
        <DatePicker label={t("site.sun.otherDate")} value={other} onChange={(e) => onOther(e.target.value)} wrapperClassName={wide ? "w-48" : "w-full"} />
      )}
    </div>
  );

  const readout = sample && (
    <p className="min-w-0 text-sm text-gray-800 dark:text-gray-100" data-site-sun-readout>
      <span className="font-semibold tabular-nums">{fmt.formatTime(sample.time)}</span>
      <span className="text-gray-600 dark:text-gray-300"> · {position} · {shadowLine}</span>
    </p>
  );

  return (
    <section aria-label={t("site.sun.title")} data-site-sun-bar className={frame}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {dateControl}
        {wide && <span className="flex-1" />}
        {wide && northButton}
      </div>
      {day?.polar ? (
        <p className="text-sm text-gray-700 dark:text-gray-200" data-site-sun-polar>{t(day.polar === "day" ? "site.sun.polarDay" : "site.sun.polarNight")}</p>
      ) : path.length > 0 && day?.sunrise && day.sunset && (
        <div className="flex items-start gap-2">
          <label htmlFor={sliderId} className="sr-only">{t("site.sun.time")}</label>
          <span className="pt-3 text-xs text-gray-600 tabular-nums dark:text-gray-300" aria-hidden="true">{fmt.formatTime(day.sunrise)}</span>
          <div className="relative min-w-0 flex-1 pb-3.5">
            <input
              id={sliderId}
              type="range"
              min={0}
              max={path.length - 1}
              step={1}
              value={index}
              aria-valuetext={valueText}
              onChange={(e) => onIndex(Number(e.target.value))}
              className="block h-11 w-full cursor-pointer accent-amber-500 dark:accent-amber-300"
              data-site-sun-slider
            />
            {/* The solar noon: a tick under the track, with its time. */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-9 flex -translate-x-1/2 flex-col items-center"
              style={{ left: `calc(${pct}% + ${(0.5 - pct / 100) * THUMB_PX}px)` }}
              data-site-sun-noon
            >
              <span className="h-1.5 w-0.5 rounded-full bg-gray-500 dark:bg-gray-400" />
              <span className="text-overline whitespace-nowrap text-gray-600 tabular-nums dark:text-gray-300">{t("site.sun.noon", { time: fmt.formatTime(day.solarNoon) })}</span>
            </span>
          </div>
          <span className="pt-3 text-xs text-gray-600 tabular-nums dark:text-gray-300" aria-hidden="true">{fmt.formatTime(day.sunset)}</span>
        </div>
      )}
      {!day?.polar && (wide ? readout : (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">{readout}</div>
          {northButton}
        </div>
      ))}
      {day?.polar && !wide && <div className="flex justify-end">{northButton}</div>}
      {zoneHint && !day?.polar && (
        <p className="text-xs text-gray-600 dark:text-gray-300" data-site-sun-zone>{t("site.sun.deviceZone")}</p>
      )}
      {(uncalibrated || withoutHeight > 0) && (
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-gray-600 dark:text-gray-300" data-site-sun-hint>
          {uncalibrated ? t("site.sun.uncalibrated") : (
            <>
              <span>{t("site.sun.noHeight", { count: withoutHeight })}</span>
              <button type="button" onClick={onShowList} className="inline-flex min-h-11 items-center font-medium text-garden-700 underline-offset-2 hover:underline sm:min-h-0 dark:text-garden-300">
                {t("site.sun.showList")}
              </button>
            </>
          )}
        </p>
      )}
    </section>
  );
}

/**
 * North mode's bar (§4 "Set north"): the needle on the map or the angle as a
 * number (the keyboard path; applied on Enter or when the field is left),
 * *North up*, *Cancel* and *Done* (one write, one undo entry).
 */
function NorthBar({ wide, deg, onChange, onCancel, onDone, toolbarRef }: {
  wide: boolean; deg: number; onChange: (deg: number) => void; onCancel: () => void; onDone: (deg?: number) => void;
  toolbarRef: (el: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const show = (v: number) => fmt.formatNumber(v, { maximumFractionDigits: 1 });
  const [text, setText] = useState(show(deg));
  // The needle moves the angle: the field follows (state adjusted during render).
  const [synced, setSynced] = useState(deg);
  if (synced !== deg) {
    setSynced(deg);
    setText(show(deg));
  }
  const parsed = Number(text.trim().replace(",", ".").replace("\u2212", "-"));
  const invalid = text.trim() === "" || !Number.isFinite(parsed);
  const apply = (): number => {
    if (invalid) return deg;
    const next = normalizeDeg(parsed);
    if (next !== deg) onChange(next);
    return next;
  };
  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t("site.north.toolbar")}
      data-site-toolbar
      data-site-north-bar
      className={wide
        ? "flex min-w-0 flex-1 flex-wrap items-end gap-x-3 gap-y-2"
        : "flex shrink-0 flex-col gap-2 border-t border-gray-200 bg-white px-3 pt-2 pb-2 dark:border-white/10 dark:bg-gray-900"}
    >
      <div className="min-w-0 flex-1 text-sm text-gray-800 dark:text-gray-100">
        <p className="font-medium">{t("site.north.title")}</p>
        <p className="text-xs text-gray-600 dark:text-gray-300">{t("site.north.hint")}</p>
      </div>
      <div className={`flex items-end gap-2 ${wide ? "" : "flex-wrap"}`}>
        <Input
          label={t("site.north.angle")}
          value={text}
          inputMode="decimal"
          onChange={(e) => setText(e.target.value)}
          onBlur={apply}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              apply();
            }
          }}
          error={invalid ? t("site.inspector.rotationInvalid") : undefined}
          wrapperClassName={wide ? "w-32" : "w-24"}
        />
        <Button variant="secondary" onClick={() => onChange(0)} disabled={deg === 0} className="whitespace-nowrap">{t("site.north.reset")}</Button>
        {/* Phones: Cancel and Done get a row of their own (the angle and *North up* fill one). */}
        <div className={`flex items-center gap-2 ${wide ? "" : "w-full justify-end"}`}>
          <Button variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button onClick={() => onDone(apply())}>{t("site.draw.done")}</Button>
        </div>
      </div>
    </div>
  );
}
