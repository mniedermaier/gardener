import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDownToLine, ArrowUpToLine, CircleDot, Cylinder, Droplet, ExternalLink, Plus, Ruler, Trash2, Waves, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import type { SiteLayer, SiteLineObject, SiteMarkerObject, SiteObject, SiteObjectPatch, SitePoint } from "@/types/site";
import {
  HEIGHT_PLACEHOLDER_CM, LINE_POINTS_MAX, lineFromWorld, lineWorldPoints, normalizeDeg, rotateAboutCentre, SITE_LIMITS, SITE_TEXT_LIMITS,
  siteByteSize, siteLimits, siteKindLabel, siteObjectName, type SiteCtx, type SiteLimitCause,
} from "@/lib/site";
import { useFormat } from "@/hooks/useFormat";
import { usePlants } from "@/hooks/usePlants";
import { usePlantName } from "@/hooks/usePlantName";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { ChoiceTiles } from "@/components/ui/ChoiceTiles";
import { IconButton } from "@/components/ui/IconButton";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Textarea } from "@/components/ui/Textarea";
import { UnitInput } from "@/components/ui/UnitInput";
import { PlantCombobox } from "@/components/records/PlantCombobox";
import { KIND_ICON } from "./kinds";

type WaterKind = NonNullable<SiteMarkerObject["waterKind"]>;
/** A vertex as the form holds it: world cm, null = empty field. */
type DraftPoint = [number | null, number | null];

const isLine = (o: SiteObject): o is SiteLineObject => o.kind === "path" || o.kind === "irrigation" || o.kind === "fence";
/** The narrowest a path may be drawn (§7.3); hoses and fences are lines of 1 cm and more. */
const LINE_MIN_CM = { path: 20, irrigation: 1, fence: 1 } as const;

/** The editable fields of every kind, as the form holds them (metric, unrounded; null = empty). */
interface Draft {
  name: string;
  text: string;
  notes: string;
  x: number | null;
  y: number | null;
  rotation: string;
  width: number | null;
  depth: number | null;
  diameter: number | null;
  fontSize: number | null;
  height: number | null;
  plantId: string;
  waterKind: WaterKind | "";
  capacity: number | null;
  locked: boolean;
  lineWidth: number | null;
  closed: boolean;
  /** Lines: every vertex in world cm (the line's pose is rebuilt from them on save). */
  points: DraftPoint[];
}

function draftOf(o: SiteObject, fmtNumber: (n: number) => string): Draft {
  return {
    name: o.kind === "bed" || o.kind === "label" ? "" : o.name ?? "",
    text: o.kind === "label" ? o.text : "",
    notes: o.notes ?? "",
    x: o.x,
    y: o.y,
    rotation: fmtNumber(o.rotationDeg),
    width: o.kind === "greenhouse" || o.kind === "building" ? o.widthCm : null,
    depth: o.kind === "greenhouse" || o.kind === "building" ? o.heightCm : null,
    diameter: o.kind === "pot" || o.kind === "tree" || o.kind === "shrub" ? o.diameterCm : null,
    fontSize: o.kind === "label" ? o.fontSizeCm ?? null : null,
    height: "heightAboveGroundCm" in o ? o.heightAboveGroundCm ?? null : null,
    plantId: "plantId" in o ? o.plantId ?? "" : "",
    waterKind: o.kind === "water" ? o.waterKind ?? "" : "",
    capacity: o.kind === "water" ? o.capacityL ?? null : null,
    locked: o.locked === true,
    lineWidth: isLine(o) ? o.widthCm : null,
    closed: isLine(o) && o.closed === true,
    points: isLine(o) ? lineWorldPoints(o) : [],
  };
}

const parseDeg = (s: string) => {
  const n = Number(s.trim().replace(",", ".").replace("\u2212", "-"));
  return s.trim() === "" ? NaN : n;
};
/** The width example per line kind (path 60 cm, hose 2 cm, fence 5 cm). */
const DEFAULT_LINE_EXAMPLE = { path: 60, irrigation: 2, fence: 5 } as const;

const usable = (v: number | null, min = 0) => v !== null && Number.isFinite(v) && v >= min;
const optionalUsable = (v: number | null) => v === null || (Number.isFinite(v) && v > 0);

interface Props {
  gardenId: string;
  site: SiteLayer;
  object: SiteObject;
  ctx: SiteCtx;
  /** "panel": desktop side column; "sheet": phone bottom sheet; "modal": the list view's dialog. */
  layout: "panel" | "sheet" | "modal";
  onClose: () => void;
  onRemove: (o: SiteObject) => void;
  onOpenPlanner: (bedId: string) => void;
  onChangeBedSize: (bedId: string) => void;
  pushUndo: (action: { label: string; undo: () => void }) => void;
  /** Why the site takes no more vertices (points, bytes, all maps); null = room left. */
  pointCause?: SiteLimitCause;
}

/**
 * Edits one map object (§7.5), the same form for every kind: position, size,
 * rotation, the kind's own fields, notes, lock, stacking, delete. Text fields
 * keep their own draft; their size against the map's limits is checked 300 ms
 * after typing stops and on blur, never per keystroke (§3.4), and Save stays
 * disabled while the longer text would cross a cap.
 */
export function SiteInspector({ gardenId, site, object: o, ctx, layout, onClose, onRemove, onOpenPlanner, onChangeBedSize, pushUndo, pointCause = null }: Props) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const plants = usePlants();
  const plantName = usePlantName();
  const { gardens, updateSiteObject, restoreSiteObjects } = useStore(useShallow((s) => ({
    gardens: s.gardens, updateSiteObject: s.updateSiteObject, restoreSiteObjects: s.restoreSiteObjects,
  })));
  // Only the fields the user touched live in the form; the rest follow the store, so a change
  // made elsewhere while the inspector is open (Bring to front, R, a drag, a sync) shows up
  // without dropping what was typed.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft = useMemo<Draft>(() => ({ ...draftOf(o, (n) => fmt.formatNumber(n, { maximumFractionDigits: 1 })), ...edits }), [o, fmt, edits]);
  const [capCause, setCapCause] = useState<SiteLimitCause>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setEdits((d) => ({ ...d, [k]: v }));
  const bed = o.kind === "bed" ? ctx.beds.get(o.bedId) : undefined;
  const Icon = KIND_ICON[o.kind];

  // --- the text size check (debounced, §3.4) -----------------------------------------------
  const base = useMemo(() => siteLimits(site, gardens), [site, gardens]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textRef = useRef({ name: draft.name, notes: draft.notes, text: draft.text });
  useEffect(() => {
    textRef.current = { name: draft.name, notes: draft.notes, text: draft.text };
  });
  const checkText = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const { name, notes, text } = textRef.current;
    const candidate: Record<string, unknown> = { ...o, name: name || undefined, notes: notes || undefined };
    if (o.kind === "label") candidate.text = text;
    const after: SiteLayer = { ...site, objects: site.objects.map((x) => (x.id === o.id ? (candidate as unknown as SiteObject) : x)) };
    const bytes = siteByteSize(after);
    const others = base.totalBytes - base.bytes;
    const grows = bytes > base.bytes;
    setCapCause(!grows ? null : bytes > SITE_LIMITS.bytes ? "bytes" : bytes + others > SITE_LIMITS.totalBytes ? "total" : null);
  };
  const textChanged = (k: "name" | "notes" | "text", v: string) => {
    set(k, v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(checkText, 300);
  };
  useEffect(() => {
    const pending = timer;
    return () => {
      if (pending.current) clearTimeout(pending.current);
    };
  }, [timer]);

  // --- validity and save ------------------------------------------------------------------------
  const deg = parseDeg(draft.rotation);
  const sizeOk =
    (o.kind !== "greenhouse" && o.kind !== "building") || (usable(draft.width, 10) && usable(draft.depth, 10));
  const roundOk = (o.kind !== "pot" && o.kind !== "tree" && o.kind !== "shrub") || usable(draft.diameter, 10);
  const lineOk = !isLine(o) || (usable(draft.lineWidth, LINE_MIN_CM[o.kind])
    && draft.points.length >= 2 && draft.points.every(([px, py]) => usable(px, -Infinity) && usable(py, -Infinity)));
  const valid = usable(draft.x, -Infinity) && usable(draft.y, -Infinity) && Number.isFinite(deg) && sizeOk && roundOk && lineOk
    && optionalUsable(draft.height) && optionalUsable(draft.capacity) && optionalUsable(draft.fontSize)
    && (o.kind !== "label" || draft.text.trim().length > 0);

  const save = () => {
    checkText();
    if (!valid) return;
    const patch: Record<string, unknown> = {};
    const put = (k: string, next: unknown, prev: unknown) => {
      if (next !== prev) patch[k] = next;
    };
    const rotationDeg = normalizeDeg(deg);
    let x = draft.x!;
    let y = draft.y!;
    // Only the angle changed: turn in place, about the visual centre (§2).
    if (rotationDeg !== o.rotationDeg && x === o.x && y === o.y) {
      const pose = rotateAboutCentre(o, rotationDeg, ctx);
      x = pose.x;
      y = pose.y;
    }
    if (isLine(o) && edits.points) {
      // Edited vertices: the line is rebuilt from them (origin on the first, no rotation; same shape).
      const pose = lineFromWorld(draft.points as SitePoint[]);
      x = pose.x;
      y = pose.y;
      put("rotationDeg", pose.rotationDeg, o.rotationDeg);
      if (JSON.stringify(pose.points) !== JSON.stringify(o.points)) patch.points = pose.points;
    } else {
      put("rotationDeg", rotationDeg, o.rotationDeg);
    }
    put("x", x, o.x);
    put("y", y, o.y);
    put("notes", draft.notes || undefined, o.notes);
    put("locked", draft.locked || undefined, o.locked);
    if (o.kind !== "bed" && o.kind !== "label") put("name", draft.name.trim() || undefined, o.name);
    if (o.kind === "label") {
      put("text", draft.text, o.text);
      put("fontSizeCm", draft.fontSize ?? undefined, o.fontSizeCm);
    }
    if (o.kind === "greenhouse" || o.kind === "building") {
      put("widthCm", draft.width, o.widthCm);
      put("heightCm", draft.depth, o.heightCm);
    }
    if (o.kind === "pot" || o.kind === "tree" || o.kind === "shrub") {
      put("diameterCm", draft.diameter, o.diameterCm);
      put("plantId", draft.plantId || undefined, o.plantId);
    }
    if ("heightAboveGroundCm" in o || o.kind === "greenhouse" || o.kind === "building" || o.kind === "pot" || o.kind === "tree" || o.kind === "shrub") {
      put("heightAboveGroundCm", draft.height ?? undefined, (o as { heightAboveGroundCm?: number }).heightAboveGroundCm);
    }
    if (isLine(o)) {
      put("widthCm", draft.lineWidth, o.widthCm);
      put("closed", (o.kind === "fence" && draft.closed && draft.points.length >= 3) || undefined, o.closed);
      if (o.kind === "fence") put("heightAboveGroundCm", draft.height ?? undefined, o.heightAboveGroundCm);
    }
    if (o.kind === "water") {
      put("waterKind", draft.waterKind || undefined, o.waterKind);
      put("capacityL", draft.waterKind === "rain_barrel" ? draft.capacity ?? undefined : undefined, o.capacityL);
    }
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    const before = structuredClone(o);
    if (!updateSiteObject(gardenId, o.id, patch as SiteObjectPatch)) {
      setCapCause(siteLimits(site, gardens).cause ?? "bytes");
      return;
    }
    pushUndo({ label: "edit", undo: () => restoreSiteObjects(gardenId, [before]) });
    onClose();
  };

  const restack = (where: "front" | "back") => {
    const zs = site.objects.map((x) => x.z);
    const z = where === "front" ? Math.max(...zs) + 1 : Math.min(...zs) - 1;
    const before = structuredClone(o);
    if (updateSiteObject(gardenId, o.id, { z })) pushUndo({ label: "z", undo: () => restoreSiteObjects(gardenId, [before]) });
  };

  // A new vertex in the form: the line's own cap, else the site's (counting the vertices the form added).
  const storedPoints = isLine(o) ? o.points.length : 0;
  const insertCause: string | null = !isLine(o) ? null
    : draft.points.length >= LINE_POINTS_MAX ? t("site.limit.linePoints")
      : pointCause && pointCause !== "points" ? t(`site.limit.${pointCause}`)
        : base.points - storedPoints + draft.points.length >= SITE_LIMITS.points ? t("site.limit.points") : null;

  const capHint = capCause ? `${t(`site.limit.${capCause}`)} ${t(capCause === "total" ? "site.limit.freeTotal" : "site.limit.free")}` : null;
  const round = o.kind === "pot" || o.kind === "tree" || o.kind === "shrub";
  const rect = o.kind === "greenhouse" || o.kind === "building";
  const heightPlaceholder = o.kind in HEIGHT_PLACEHOLDER_CM ? HEIGHT_PLACEHOLDER_CM[o.kind as keyof typeof HEIGHT_PLACEHOLDER_CM] : undefined;
  const title = o.kind === "bed" ? siteObjectName(o, ctx, t) : siteKindLabel(o, t, plantName);

  const fields = (
    <div className="space-y-4">
      {bed && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => onOpenPlanner(bed.id)}><ExternalLink size={16} aria-hidden="true" />{t("site.inspector.openPlanner")}</Button>
          <Button variant="secondary" onClick={() => onChangeBedSize(bed.id)}><Ruler size={16} aria-hidden="true" />{t("site.inspector.changeSize")}</Button>
        </div>
      )}
      {o.kind !== "bed" && o.kind !== "label" && (
        <Input
          label={t("site.inspector.name")}
          optional
          value={draft.name}
          maxLength={SITE_TEXT_LIMITS.name}
          onChange={(e) => textChanged("name", e.target.value)}
          onBlur={checkText}
        />
      )}
      {o.kind === "label" && (
        <Input
          label={t("site.inspector.text")}
          value={draft.text}
          maxLength={SITE_TEXT_LIMITS.text}
          onChange={(e) => textChanged("text", e.target.value)}
          onBlur={checkText}
        />
      )}
      {!isLine(o) && <div className="grid grid-cols-2 items-end gap-3">
        <UnitInput label={t("site.inspector.x")} unit="m" signed value={draft.x === null ? null : draft.x / 100} onValueChange={(m) => set("x", m === null ? null : m * 100)} example={{ metric: 4.5, imperial: 15 }} />
        <UnitInput label={t("site.inspector.y")} unit="m" signed value={draft.y === null ? null : draft.y / 100} onValueChange={(m) => set("y", m === null ? null : m * 100)} example={{ metric: 3, imperial: 10 }} />
      </div>}
      {rect && (
        <div className="grid grid-cols-2 items-end gap-3">
          <UnitInput label={t("site.inspector.width")} unit="m" value={draft.width === null ? null : draft.width / 100} onValueChange={(m) => set("width", m === null ? null : m * 100)} example={{ metric: 3, imperial: 10 }} />
          <UnitInput label={t("site.inspector.depth")} unit="m" value={draft.depth === null ? null : draft.depth / 100} onValueChange={(m) => set("depth", m === null ? null : m * 100)} example={{ metric: 2, imperial: 6 }} />
        </div>
      )}
      {round && (
        o.kind === "pot"
          ? <UnitInput label={t("site.inspector.diameter")} unit="cm" value={draft.diameter} onValueChange={(v) => set("diameter", v)} example={{ metric: 40, imperial: 16 }} />
          : <UnitInput label={t("site.inspector.crown")} unit="m" value={draft.diameter === null ? null : draft.diameter / 100} onValueChange={(m) => set("diameter", m === null ? null : m * 100)} example={{ metric: 4, imperial: 13 }} />
      )}
      {o.kind === "label" && (
        <UnitInput label={t("site.inspector.fontSize")} unit="cm" optional value={draft.fontSize} onValueChange={(v) => set("fontSize", v)} example={{ metric: 50, imperial: 20 }} />
      )}
      {isLine(o) && (
        <UnitInput
          label={t("site.inspector.width")}
          unit="cm"
          value={draft.lineWidth}
          onValueChange={(v) => set("lineWidth", v)}
          example={{ metric: DEFAULT_LINE_EXAMPLE[o.kind], imperial: Math.round(DEFAULT_LINE_EXAMPLE[o.kind] / 2.54) || 1 }}
          error={draft.lineWidth !== null && !usable(draft.lineWidth, LINE_MIN_CM[o.kind]) ? t("site.inspector.widthMin", { min: fmt.formatLength(LINE_MIN_CM[o.kind]) }) : undefined}
        />
      )}
      {isLine(o) && (
        <PointList
          points={draft.points}
          closed={o.kind === "fence" && draft.closed}
          insertCause={insertCause}
          onChange={(pts) => setEdits((d) => ({ ...d, points: pts, ...(pts.length < 3 ? { closed: false } : {}) }))}
        />
      )}
      {o.kind === "fence" && (
        <Checkbox
          label={t("site.inspector.closed")}
          description={t("site.inspector.closedHint")}
          checked={draft.closed}
          disabled={draft.points.length < 3}
          onChange={(e) => set("closed", e.target.checked)}
        />
      )}
      {!isLine(o) && <Input
        label={t("site.inspector.rotation")}
        inputMode="decimal"
        autoComplete="off"
        value={draft.rotation}
        placeholder={t("common.examplePlaceholder", { value: fmt.formatNumber(15) })}
        onChange={(e) => set("rotation", e.target.value)}
        error={Number.isFinite(deg) ? undefined : t("site.inspector.rotationInvalid")}
      />}
      {round && (
        <PlantCombobox label={t("site.inspector.plant")} optional plants={plants} value={draft.plantId} onChange={(c) => set("plantId", c.plantId)} />
      )}
      {o.kind === "water" && (
        <ChoiceTiles<WaterKind>
          label={t("site.inspector.waterKind")}
          value={draft.waterKind}
          onChange={(v) => set("waterKind", v)}
          options={[
            { value: "tap", label: t("site.waterKind.tap"), icon: Droplet },
            { value: "rain_barrel", label: t("site.waterKind.rain_barrel"), icon: Cylinder },
            { value: "pond", label: t("site.waterKind.pond"), icon: Waves },
            { value: "well", label: t("site.waterKind.well"), icon: CircleDot },
          ]}
        />
      )}
      {o.kind === "water" && draft.waterKind === "rain_barrel" && (
        <UnitInput label={t("site.inspector.capacity")} unit="l" optional value={draft.capacity} onValueChange={(v) => set("capacity", v)} example={{ metric: 300, imperial: 80 }} />
      )}
      {(rect || round || o.kind === "fence") && (
        <UnitInput
          label={t("site.inspector.height")}
          unit="m"
          optional
          hint={t("site.inspector.heightHint")}
          value={draft.height === null ? null : draft.height / 100}
          onValueChange={(m) => set("height", m === null ? null : m * 100)}
          example={heightPlaceholder ? heightPlaceholder / 100 : undefined}
        />
      )}
      <Textarea
        label={t("site.inspector.notes")}
        optional
        rows={2}
        value={draft.notes}
        maxLength={SITE_TEXT_LIMITS.notes}
        placeholder={t("site.inspector.notesPlaceholder")}
        onChange={(e) => textChanged("notes", e.target.value)}
        onBlur={checkText}
      />
      <Checkbox label={t("site.inspector.locked")} description={t("site.inspector.lockedHint")} checked={draft.locked} onChange={(e) => set("locked", e.target.checked)} />
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => restack("front")}><ArrowUpToLine size={16} aria-hidden="true" />{t("site.inspector.toFront")}</Button>
        <Button variant="secondary" size="sm" onClick={() => restack("back")}><ArrowDownToLine size={16} aria-hidden="true" />{t("site.inspector.toBack")}</Button>
      </div>
      {capHint && <p role="status" className="rounded-lg bg-warning/10 px-3 py-2 text-sm text-gray-800 dark:text-gray-100">{capHint}</p>}
    </div>
  );

  const footer = (
    <>
      <Button variant="danger-ghost" className="mr-auto" onClick={() => onRemove(o)}>
        <Trash2 size={16} aria-hidden="true" />
        {o.kind === "bed" ? t("site.inspector.unplace") : t("common.delete")}
      </Button>
      <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
      <Button onClick={save} disabled={!valid || capCause !== null}>{t("common.save")}</Button>
    </>
  );

  if (layout === "modal") {
    return (
      <Modal open onClose={onClose} title={title} footer={footer}>
        {fields}
      </Modal>
    );
  }

  return (
    <InspectorPanel layout={layout} title={title} icon={<Icon size={18} aria-hidden="true" />} onClose={onClose} closeLabel={t("site.inspector.close")} footer={footer} label={t("site.inspector.label", { name: title })}>
      {fields}
    </InspectorPanel>
  );
}

function InspectorPanel({ layout, title, icon, onClose, closeLabel, footer, label, children }: {
  layout: "panel" | "sheet"; title: string; icon: ReactNode; onClose: () => void; closeLabel: string; footer: ReactNode; label: string; children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      data-site-inspector
      className={layout === "panel"
        ? "flex w-80 shrink-0 flex-col border-l border-gray-200 bg-white dark:border-white/10 dark:bg-gray-900"
        : "flex max-h-[45dvh] shrink-0 flex-col border-t border-gray-200 bg-white shadow-[0_-8px_24px_-12px_rgb(0_0_0/0.25)] dark:border-white/10 dark:bg-gray-900"}
    >
      <div className="flex items-center gap-2 border-b border-gray-100 py-1 pr-1 pl-4 dark:border-white/5">
        <span className="text-garden-700 dark:text-garden-300">{icon}</span>
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
        <IconButton icon={X} label={closeLabel} onClick={onClose} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">{children}</div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-100 px-4 py-3 dark:border-white/5">{footer}</div>
    </section>
  );
}

/**
 * A line's vertices as numbers (§8: what the vertex handles do, by keyboard):
 * each point's distance from the left and the top, *Insert point* in the
 * middle of the segment after it and *Delete point*. A line keeps two
 * points; *Insert point* is disabled with the cap that applies.
 */
function PointList({ points, closed, insertCause, onChange }: {
  points: DraftPoint[]; closed: boolean; insertCause: string | null; onChange: (points: DraftPoint[]) => void;
}) {
  const { t } = useTranslation();
  const fmt = useFormat();
  const n = points.length;
  const setPoint = (i: number, axis: 0 | 1, cm: number | null) => onChange(points.map((p, j) => (j === i ? (axis === 0 ? [cm, p[1]] : [p[0], cm]) : p)));
  const insertAfter = (i: number) => {
    const a = points[i];
    const b = points[(i + 1) % n];
    const mid = (u: number | null, v: number | null) => (u !== null && v !== null && Number.isFinite(u) && Number.isFinite(v) ? Math.round(((u + v) / 2) * 10) / 10 : u);
    onChange([...points.slice(0, i + 1), [mid(a[0], b[0]), mid(a[1], b[1])], ...points.slice(i + 1)]);
  };
  return (
    <section aria-labelledby="site-points" className="space-y-2">
      <h3 id="site-points" className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {t("site.inspector.points")} <span className="font-normal text-gray-500 tabular-nums dark:text-gray-400">{fmt.formatNumber(n)}</span>
      </h3>
      <ol className="space-y-3">
        {points.map(([px, py], i) => {
          const label = t("site.inspector.point", { n: fmt.formatNumber(i + 1) });
          // The segment after the last point of an open line does not exist.
          const hasNext = closed || i < n - 1;
          return (
            <li key={i}>
              <fieldset className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
                <legend className="mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">{label}</legend>
                <UnitInput label={t("site.inspector.x")} unit="m" signed value={px === null ? null : px / 100} onValueChange={(m) => setPoint(i, 0, m === null ? null : m * 100)} example={{ metric: 4.5, imperial: 15 }} />
                <UnitInput label={t("site.inspector.y")} unit="m" signed value={py === null ? null : py / 100} onValueChange={(m) => setPoint(i, 1, m === null ? null : m * 100)} example={{ metric: 3, imperial: 10 }} />
                <span className="flex">
                  <IconButton
                    icon={Plus}
                    label={t("site.inspector.insertAfter", { n: fmt.formatNumber(i + 1) })}
                    onClick={() => insertAfter(i)}
                    disabled={!hasNext || insertCause !== null}
                  />
                  <IconButton
                    icon={Trash2}
                    tone="danger"
                    label={t("site.inspector.deletePoint", { n: fmt.formatNumber(i + 1) })}
                    onClick={() => onChange(points.filter((_, j) => j !== i))}
                    disabled={n <= 2}
                  />
                </span>
              </fieldset>
            </li>
          );
        })}
      </ol>
      {insertCause && <p role="status" className="text-xs text-gray-600 dark:text-gray-300">{insertCause}</p>}
    </section>
  );
}
