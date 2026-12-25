import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, TriangleAlert, Search, Info, ChevronLeft, ChevronRight, Grid3x3, ListTree } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/store";
import { IconButton } from "@/components/ui/IconButton";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Badge } from "@/components/ui/Badge";
import { List, ListRow } from "@/components/ui/List";
import { PlantIconDisplay } from "@/components/ui/PlantIconDisplay";
import { usePlants } from "@/hooks/usePlants";
import type { Plant } from "@/types/plant";
import { familyOf } from "@/data/plantFamilies";
import { PartnerChips } from "./PartnerChips";
import { useScrollFade } from "@/components/ui/useScrollFade";

type Relation = "good" | "bad" | null;
type View = "matrix" | "plant";
type Scope = "garden" | "all";

const MD_QUERY = "(min-width: 768px)";
function subscribeMd(cb: () => void) {
  const mq = window.matchMedia(MD_QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}
const getMd = () => window.matchMedia(MD_QUERY).matches;

/** Symmetric relation lookup: A lists B or B lists A. "good" wins on contradictory data. */
function useRelations(plants: Plant[]) {
  return useMemo(() => {
    const map = new Map<string, Relation>();
    const key = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    for (const p of plants) {
      for (const id of p.antagonists) if (id !== p.id) map.set(key(p.id, id), "bad");
    }
    for (const p of plants) {
      for (const id of p.companions) if (id !== p.id) map.set(key(p.id, id), "good");
    }
    return (a: string, b: string): Relation => (a === b ? null : map.get(key(a, b)) ?? null);
  }, [plants]);
}

function RelationMark({ relation, size = 14 }: { relation: Exclude<Relation, null>; size?: number }) {
  return relation === "good" ? (
    <span className="inline-flex size-6 items-center justify-center rounded-md bg-positive/15 text-positive">
      <Check size={size} strokeWidth={3} aria-hidden="true" />
    </span>
  ) : (
    <span className="inline-flex size-6 items-center justify-center rounded-md bg-warning/15 text-warning">
      <TriangleAlert size={size} strokeWidth={2.5} aria-hidden="true" />
    </span>
  );
}

function Legend({ vertical = false }: { vertical?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={`flex text-sm text-gray-600 dark:text-gray-300 ${vertical ? "flex-col gap-2.5" : "flex-wrap items-center gap-x-5 gap-y-2"}`}>
      <span className="inline-flex items-center gap-2"><RelationMark relation="good" />{t("companions.companionsLabel")}</span>
      <span className="inline-flex items-center gap-2"><RelationMark relation="bad" />{t("companions.antagonistsLabel")}</span>
      <span className="inline-flex items-center gap-2">
        <span className="inline-flex size-6 items-center justify-center rounded-md border border-dashed border-gray-300 dark:border-white/20" aria-hidden="true" />
        {t("companions.legendNone")}
      </span>
    </div>
  );
}

// ------------------------------------------------------------------ matrix (desktop)

const MatrixRow = memo(function MatrixRow({
  plant, cols, names, relation, focusId, onFocus,
}: {
  plant: Plant;
  cols: Plant[];
  names: Map<string, string>;
  relation: (a: string, b: string) => Relation;
  focusId: string | null;
  onFocus: (id: string) => void;
}) {
  const { t } = useTranslation();
  const rowFocused = focusId === plant.id;
  const name = names.get(plant.id) ?? plant.id;
  return (
    <tr className="group/row">
      <th
        scope="row"
        className={`sticky left-0 z-10 border-r border-b border-gray-200 p-0 text-left font-normal dark:border-white/10 ${
          rowFocused ? "bg-garden-50 dark:bg-garden-900" : "bg-white dark:bg-gray-900"
        }`}
      >
        <button
          type="button"
          aria-pressed={rowFocused}
          onClick={() => onFocus(plant.id)}
          className={`flex h-11 w-full min-w-40 pointer-fine:sm:h-9 items-center gap-2 px-3 text-sm whitespace-nowrap hover:bg-gray-50 dark:hover:bg-white/5 ${
            rowFocused ? "font-semibold text-garden-800 dark:text-garden-200" : "text-gray-800 dark:text-gray-200"
          }`}
        >
          <PlantIconDisplay plantId={plant.id} emoji={plant.icon} size={18} />
          {name}
        </button>
      </th>
      {cols.map((col) => {
        const rel = relation(plant.id, col.id);
        const inFocus = focusId !== null && (rowFocused || focusId === col.id);
        const dim = focusId !== null && !inFocus;
        const label = rel
          ? t(rel === "good" ? "companions.relationGood" : "companions.relationBad", { a: name, b: names.get(col.id) ?? col.id })
          : undefined;
        return (
          <td
            key={col.id}
            title={label}
            className={`size-9 border-b border-gray-100 p-0 text-center align-middle dark:border-white/5 ${
              plant.id === col.id
                ? "bg-gray-100 dark:bg-white/10"
                : inFocus
                  ? "bg-garden-50/80 dark:bg-garden-500/10"
                  : ""
            }`}
          >
            {rel && (
              <span className={dim ? "opacity-25" : ""}>
                <RelationMark relation={rel} />
                <span className="sr-only">{label}</span>
              </span>
            )}
          </td>
        );
      })}
    </tr>
  );
});

function MatrixView({ plants, names, relation, focusId, onFocus }: {
  plants: Plant[];
  names: Map<string, string>;
  relation: (a: string, b: string) => Relation;
  focusId: string | null;
  onFocus: (id: string) => void;
}) {
  const { t } = useTranslation();
  // Columns hidden on the right: a clear fade plus a footer line, so a half-cut
  // column reads as "scroll for more" instead of the end of the matrix.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [hiddenRight, setHiddenRight] = useState(false);
  const [hiddenLeft, setHiddenLeft] = useState(false);
  const [hiddenBottom, setHiddenBottom] = useState(false);
  const scrollBy = (dir: 1 | -1) => {
    const el = scrollRef.current;
    el?.scrollBy({ left: dir * Math.max(200, el.clientWidth * 0.6), behavior: "smooth" });
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setHiddenRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
      setHiddenLeft(el.scrollLeft > 2);
      setHiddenBottom(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    // The table itself too: filtering changes its width, not the scroller's.
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", measure);
      ro?.disconnect();
    };
  }, []);
  return (
    // The card hugs its table (a small "Im Garten" matrix leaves no empty strip)
    // and shrinks for a wide one; the legend and scroll controls sit beside it,
    // in the room a narrow matrix leaves — always in view, never under the fold.
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
    <Card padding="none" className="relative min-w-0 max-w-full overflow-hidden">
      {hiddenRight && (
        <div className="pointer-events-none absolute top-0 right-0 bottom-0 z-40 w-16 bg-gradient-to-l from-white via-white/70 dark:from-gray-900 dark:via-gray-900/70" aria-hidden="true" />
      )}
      {hiddenBottom && (
        <div className="pointer-events-none absolute right-0 bottom-0 left-0 z-40 h-12 bg-gradient-to-t from-white via-white/70 dark:from-gray-900 dark:via-gray-900/70" aria-hidden="true" />
      )}
      {/* Phones: an inner scroll box keeps the header row in view. Desktop: the
          table grows with the page, so no rows hide behind a fade. */}
      <div ref={scrollRef} className="max-h-[calc(100dvh-17rem)] min-h-96 overflow-auto [scrollbar-gutter:stable] lg:max-h-none lg:min-h-0">

        <table className="border-separate border-spacing-0">
          <caption className="sr-only">{t("companions.title")}</caption>
          <thead>
            <tr>
              <th scope="col" className="sticky top-0 left-0 z-30 border-r border-b border-gray-200 bg-white px-3 pb-2 text-left align-bottom text-xs font-medium text-gray-500 dark:border-white/10 dark:bg-gray-900 dark:text-gray-400">
                {t("companions.matrixHint")}
              </th>
              {plants.map((p) => {
                const focused = focusId === p.id;
                return (
                  <th
                    key={p.id}
                    scope="col"
                    className={`sticky top-0 z-20 border-b border-gray-200 p-0 align-bottom font-normal dark:border-white/10 ${
                      focused ? "bg-garden-50 dark:bg-garden-900" : "bg-white dark:bg-gray-900"
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={focused}
                      onClick={() => onFocus(p.id)}
                      className={`flex w-9 flex-col items-center gap-1.5 px-0 pt-2 pb-2 hover:bg-gray-50 dark:hover:bg-white/5 ${
                        focused ? "font-semibold text-garden-800 dark:text-garden-200" : "text-gray-700 dark:text-gray-300"
                      }`}
                    >
                      <span className="max-h-32 rotate-180 truncate text-xs whitespace-nowrap [writing-mode:vertical-rl]">
                        {names.get(p.id)}
                      </span>
                      <PlantIconDisplay plantId={p.id} emoji={p.icon} size={18} />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {plants.map((p) => (
              <MatrixRow key={p.id} plant={p} cols={plants} names={names} relation={relation} focusId={focusId} onFocus={onFocus} />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
    <aside className="shrink-0 space-y-4 lg:sticky lg:top-4 lg:w-52">
      <Legend vertical />
      {(hiddenRight || hiddenLeft) && (
        <div className="space-y-2 border-t border-gray-200 pt-3 text-xs text-gray-500 dark:border-white/10 dark:text-gray-400">
          <p>{t("companions.scrollForMore", { count: plants.length })}</p>
          <div className="flex items-center gap-2">
            <IconButton icon={ChevronLeft} label={t("companions.scrollLeft")} onClick={() => scrollBy(-1)} disabled={!hiddenLeft} />
            <IconButton icon={ChevronRight} label={t("companions.scrollRight")} onClick={() => scrollBy(1)} disabled={!hiddenRight} />
          </div>
        </div>
      )}
    </aside>
    </div>
  );
}

// ------------------------------------------------------------------ partner finder (mobile + desktop alt view)

const DEFAULT_PLANT = "tomato";
/** Quick picks above the full list: the crops people look up most. */
const QUICK_PICKS = ["tomato", "potato", "carrot", "lettuce", "bean", "zucchini"];

function PartnerFinder({ plants, names, relation, selectedId, onSelect, bedsByPlant, isExample }: {
  /** Nothing picked yet: the default plant is shown as an example. */
  isExample?: boolean;
  plants: Plant[];
  names: Map<string, string>;
  /** Bed names per planted crop: partners already in the garden say where. */
  bedsByPlant: Map<string, string[]>;
  relation: (a: string, b: string) => Relation;
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const selected = plants.find((p) => p.id === selectedId) ?? plants[0];
  const { ref: chipRowRef, fadeClass: chipFadeClass } = useScrollFade<HTMLDivElement>("", null);

  const { good, bad } = useMemo(() => {
    const g: Plant[] = [];
    const b: Plant[] = [];
    if (selected) {
      for (const p of plants) {
        const rel = relation(selected.id, p.id);
        if (rel === "good") g.push(p);
        else if (rel === "bad") b.push(p);
      }
    }
    return { good: g, bad: b };
  }, [plants, relation, selected]);

  if (!selected) return null;

  // Colour follows the meaning: an unfavourable neighbour in the same bed as
  // the selected plant is a conflict (warning), elsewhere in the garden only a
  // fact (neutral); good neighbours in the garden stay brand.
  const selectedBeds = new Set(bedsByPlant.get(selected?.id ?? "") ?? []);
  const gardenBadge = (id: string, kind: "good" | "bad") => {
    const beds = bedsByPlant.get(id);
    if (!beds) return undefined;
    const shared = beds.filter((b) => selectedBeds.has(b));
    if (shared.length > 0) return <Badge tone={kind === "bad" ? "warning" : "brand"} size="sm">{[t("companions.sameBed"), ...shared].join(" · ")}</Badge>;
    return <Badge tone={kind === "good" ? "brand" : "neutral"} size="sm">{[t("plants.inGarden"), ...beds].join(" · ")}</Badge>;
  };

  const group = (items: Plant[], kind: "good" | "bad") => (
    <List
      header={
        <span className="inline-flex items-center gap-2">
          {/* Glossary tone as a plain icon: a boxed mark here read as a checkbox. */}
          {kind === "good"
            ? <Check size={14} strokeWidth={3} aria-hidden="true" className="text-positive" />
            : <TriangleAlert size={14} strokeWidth={2.5} aria-hidden="true" className="text-warning" />}
          {t(kind === "good" ? "companions.goodCount" : "companions.badCount", { count: items.length })}
        </span>
      }
    >
      {items.length === 0 ? (
        <li className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">{t("companions.noneKnown")}</li>
      ) : (
        items.map((p) => (
          <ListRow
            key={p.id}
            leading={<PlantIconDisplay plantId={p.id} emoji={p.icon} size={26} />}
            title={names.get(p.id)}
            // The meta slot gives the category, or for a bad neighbour of the same
            // family the reason; garden context (with its beds) is the badge.
            badges={gardenBadge(p.id, kind)}
            meta={[t(`plants.category.${p.category}`), kind === "bad" && familyOf(p.id, p) === familyOf(selected.id, selected) ? t("companions.sameFamilyReason") : null]}
            onClick={() => onSelect(p.id)}
          />
        ))
      )}
    </List>
  );

  return (
    <div className="space-y-4">
      <Card padding="sm">
        {/* The counts stand in the list headers below; the select row only picks and links. */}
        <div className="flex items-end gap-3">
          <Select
            wrapperClassName="min-w-0 flex-1"
            label={t("companions.choosePlant")}
            value={selected.id}
            onChange={(e) => onSelect(e.target.value)}
            options={plants.map((p) => ({ value: p.id, label: names.get(p.id) ?? p.id }))}
          />
          <Button variant="ghost" size="sm" className="mb-0.5 shrink-0" onClick={() => navigate(`/plants?plant=${encodeURIComponent(selected.id)}`)}>
            {t("companions.openDetails")}
            <ChevronRight size={16} aria-hidden="true" />
          </Button>
        </div>
        {/* The example hint sits under the whole row, so the link stays level with the select. */}
        {isExample && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("companions.exampleHint")}</p>}
        {/* Quick picks: the crops in the beds (common crops without beds), captioned so they
            are not read as companion results. The active plant is already in the select. */}
        <p className="mt-3 mb-1.5 text-overline font-semibold tracking-wide text-gray-500 uppercase dark:text-gray-400">
          {t(bedsByPlant.size > 0 ? "companions.quickInGarden" : "companions.quickCommon")}
        </p>
        {/* One scrolling row (edge fade), so the partner lists start on the first screen. */}
        <div ref={chipRowRef} className={`-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none] ${chipFadeClass}`} role="group" aria-label={t("companions.quickPick")}>
          {/* Every crop in the garden (a caption "Im Garten" must not silently drop some); common picks capped at 8. */}
          {(bedsByPlant.size > 0 ? [...bedsByPlant.keys()] : QUICK_PICKS.slice(0, 8)).filter((id) => names.has(id) && id !== selected.id).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onSelect(id)}
              className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-200 px-2.5 text-xs font-medium text-gray-700 transition-colors hover:border-gray-300 pointer-fine:sm:min-h-8 dark:border-white/10 dark:text-gray-300 dark:hover:border-white/20"
            >
              <PlantIconDisplay plantId={id} emoji="" size={18} />
              {names.get(id)}
            </button>
          ))}
        </div>
      </Card>
      {bedsByPlant.size > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {group(good, "good")}
          {group(bad, "bad")}
        </div>
      ) : (
        // No beds, so no garden context per row: both groups as compact chips
        // (as on the plant page), with the one known reason as a line below.
        <Card className="space-y-4">
          {(["good", "bad"] as const).map((kind) => {
            const items = kind === "good" ? good : bad;
            const sameFamily = kind === "bad" ? items.filter((p) => familyOf(p.id, p) === familyOf(selected.id, selected)) : [];
            return (
              <section key={kind}>
                <h3 className="mb-2 flex items-center gap-1.5 text-sm font-medium text-gray-700 dark:text-gray-300">
                  {kind === "good"
                    ? <Check size={14} strokeWidth={3} aria-hidden="true" className="text-positive" />
                    : <TriangleAlert size={14} strokeWidth={2.5} aria-hidden="true" className="text-warning" />}
                  {t(kind === "good" ? "companions.goodCount" : "companions.badCount", { count: items.length })}
                </h3>
                {items.length === 0
                  ? <p className="text-sm text-gray-500 dark:text-gray-400">{t("companions.noneKnown")}</p>
                  : <PartnerChips ids={items.map((p) => p.id)} kind={kind} onSelect={onSelect} />}
                {sameFamily.length > 0 && (
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                    {sameFamily.map((p) => names.get(p.id)).join(", ")}: {t("companions.sameFamilyReason")}
                  </p>
                )}
              </section>
            );
          })}
        </Card>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ page

export function CompanionMatrix() {
  const { t } = useTranslation();
  const allPlants = usePlants();
  const isDesktop = useSyncExternalStore(subscribeMd, getMd, () => true);
  const [searchParams, setSearchParams] = useSearchParams();
  const [view, setView] = useState<View>("matrix");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim().toLowerCase()), 200);
    return () => clearTimeout(id);
  }, [query]);

  const names = useMemo(
    () => new Map(allPlants.map((p) => [p.id, p.displayName ?? t(`plants.catalog.${p.id}.name`, { defaultValue: p.id })])),
    [allPlants, t],
  );
  const sorted = useMemo(
    () => [...allPlants].sort((a, b) => (names.get(a.id) ?? "").localeCompare(names.get(b.id) ?? "")),
    [allPlants, names],
  );
  const relation = useRelations(allPlants);

  // Crops standing in any bed. With a few of them, "Im Garten" is the useful
  // default: 20 × 20 fits a wide screen, 47 × 47 never does.
  const { gardens } = useStore(useShallow((s) => ({ gardens: s.gardens })));
  // Which beds each crop stands in: the scope filter and the partner rows' garden context.
  const bedsByPlant = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const g of gardens) for (const b of g.beds) for (const c of b.cells) {
      if (!c.plantId) continue;
      const list = map.get(c.plantId) ?? [];
      if (!list.includes(b.name)) list.push(b.name);
      map.set(c.plantId, list);
    }
    return map;
  }, [gardens]);
  const plantedIds = useMemo(() => new Set(bedsByPlant.keys()), [bedsByPlant]);
  const canScope = plantedIds.size >= 2;
  const [scopeChoice, setScope] = useState<Scope | null>(null);
  const scope: Scope = scopeChoice ?? (canScope ? "garden" : "all");

  const focusParam = searchParams.get("plant");
  const focusId = focusParam && names.has(focusParam) ? focusParam : null;
  const setFocus = useCallback(
    (id: string | null) => setSearchParams(id ? { plant: id } : {}, { replace: true }),
    [setSearchParams],
  );
  const toggleFocus = useCallback(
    (id: string) => setSearchParams((prev) => (prev.get("plant") === id ? new URLSearchParams() : { plant: id }), { replace: true }),
    [setSearchParams],
  );

  const filtered = useMemo(() => {
    const inScope = scope === "garden" && canScope ? sorted.filter((p) => plantedIds.has(p.id) || p.id === focusId) : sorted;
    if (!search) return inScope;
    // Keep the focused plant visible so its row/column stays as reference.
    return inScope.filter((p) => p.id === focusId || (names.get(p.id) ?? "").toLowerCase().includes(search));
  }, [sorted, search, names, focusId, scope, canScope, plantedIds]);

  const showMatrix = isDesktop && view === "matrix";

  return (
    <div>
      <PageHeader
        title={t("companions.title")}
        description={t("companions.subtitle")}
        actions={
          isDesktop ? (
            <SegmentedControl
              label={t("companions.viewLabel")}
              value={view}
              onChange={setView}
              options={[
                { value: "matrix", label: t("companions.matrixView"), icon: Grid3x3 },
                { value: "plant", label: t("companions.byPlant"), icon: ListTree },
              ]}
            />
          ) : undefined
        }
      />

      {showMatrix ? (
        <>
          <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-end">
            <div className="relative lg:w-72">
              <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-gray-500 dark:text-gray-400" />
              <Input
                type="search"
                aria-label={t("companions.search")}
                placeholder={t("companions.search")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9"
              />
            </div>
            {canScope && (
              <SegmentedControl
                label={t("companions.scopeLabel")}
                value={scope}
                onChange={setScope}
                options={[
                  { value: "garden", label: t("companions.scopeGarden"), count: plantedIds.size },
                  { value: "all", label: t("companions.scopeAll"), count: sorted.length },
                ]}
              />
            )}
            <Select
              wrapperClassName="lg:w-60"
              aria-label={t("companions.focusLabel")}
              value={focusId ?? ""}
              onChange={(e) => setFocus(e.target.value || null)}
              placeholder={t("companions.focusNone")}
              options={sorted.map((p) => ({ value: p.id, label: names.get(p.id) ?? p.id }))}
            />
          </div>
          {filtered.length === 0 ? (
            <Card>
              <p className="flex items-center justify-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                <Info size={16} aria-hidden="true" />
                {t("companions.emptyFilter")}
              </p>
            </Card>
          ) : (
            <MatrixView plants={filtered} names={names} relation={relation} focusId={focusId} onFocus={toggleFocus} />
          )}
        </>
      ) : (
        <PartnerFinder
          plants={sorted}
          names={names}
          relation={relation}
          // Tomato, not the alphabetical first (Aubergine): the crop most people look up first.
          selectedId={focusId ?? (names.has(DEFAULT_PLANT) ? DEFAULT_PLANT : sorted[0]?.id ?? "")}
          isExample={!focusId && !bedsByPlant.has(DEFAULT_PLANT)}
          onSelect={(id) => { setFocus(id); document.querySelector("main")?.scrollTo({ top: 0 }); }}
          bedsByPlant={bedsByPlant}
        />
      )}
    </div>
  );
}
