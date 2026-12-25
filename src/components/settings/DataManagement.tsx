import { daysSince } from "@/lib/format";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Upload, FileSpreadsheet, ShieldCheck, HardDrive, GitMerge, Replace, TriangleAlert } from "lucide-react";
import { useStore } from "@/store";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { useFormat } from "@/hooks/useFormat";
import { useToday } from "@/hooks/useToday";
import { buildCostsCsv, exportAllData, exportHarvestsCsv, exportExpensesCsv, type GardenerExport } from "@/lib/dataExport";
import { importAllData, validateExportFile, type ImportMode, type ImportResult } from "@/lib/dataImport";
import { SITE_IMAGE_REF_RE, thumbRefOf } from "@/lib/site";
import { getPhoto, listPhotoKeys, photoKeyOf } from "@/lib/photoStore";
import type { Garden } from "@/types/garden";

/** The site images a backup would include (§14): how many are on this device and their size with thumbnails. */
/**
 * What the backup's media section will hold (§14): the site images on this
 * device and their size. The image sizes come from the records
 * (`SiteImage.bytes`); IndexedDB is asked only which keys exist (one
 * getAllKeys) and for the size of the small thumbnails, and only when the
 * set of refs changes, not on every edit of a garden.
 */
function useBackupMedia(gardens: Garden[]): { count: number; bytes: number } {
  const images = useMemo(() => {
    const byRef = new Map<string, number>();
    for (const g of gardens) {
      const img = g.site?.image;
      if (img && SITE_IMAGE_REF_RE.test(img.ref)) byRef.set(img.ref, img.bytes);
    }
    return [...byRef].sort(([a], [b]) => a.localeCompare(b)).map(([ref, bytes]) => `${ref}=${bytes}`).join(" ");
  }, [gardens]);
  const [media, setMedia] = useState({ images: "", count: 0, bytes: 0 });
  useEffect(() => {
    if (!images) return;
    let cancelled = false;
    void (async () => {
      const keys = new Set(await listPhotoKeys().catch(() => [] as string[]));
      let count = 0;
      let bytes = 0;
      for (const entry of images.split(" ")) {
        const [ref, size] = entry.split("=");
        if (!keys.has(photoKeyOf(ref))) continue;
        count += 1;
        bytes += Number(size) || 0;
        const thumb = thumbRefOf(ref);
        if (keys.has(photoKeyOf(thumb))) bytes += (await getPhoto(thumb).catch(() => null))?.size ?? 0;
      }
      if (!cancelled) setMedia({ images, count, bytes });
    })();
    return () => {
      cancelled = true;
    };
  }, [images]);
  return media.images === images && images ? media : { count: 0, bytes: 0 };
}

const STAT_KEYS = ["gardens", "tasks", "harvests", "journalEntries", "expenses"] as const;

/** Backup status, full backup/restore and CSV exports. The destructive "delete all" lives in the settings danger zone. */
export function DataManagement() {
  const { t } = useTranslation();
  const { formatDate, formatFileSize } = useFormat();
  const today = useToday();
  const { lastBackupDate, gardens, harvests, expenses, feedEntries, healthEvents, hasData } = useStore(useShallow((s) => ({
    lastBackupDate: s.lastBackupDate, gardens: s.gardens, harvests: s.harvests, expenses: s.expenses, feedEntries: s.feedEntries, healthEvents: s.healthEvents,
    // Anything worth keeping: a bed or any record. Before that a backup is no urgent matter.
    hasData: s.gardens.some((g) => g.beds.length > 0) || s.harvests.length > 0 || s.journalEntries.length > 0 || s.expenses.length > 0 || s.animals.length > 0 || s.tasks.length > 0,
  })));
  // Same rows as the Kosten page (manual expenses + counted feed/health costs).
  const costRows = useMemo(() => buildCostsCsv({ expenses, feedEntries, healthEvents }).rows, [expenses, feedEntries, healthEvents]);
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<GardenerExport | null>(null);
  // Export and import read and write image blobs: the buttons wait for them.
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const media = useBackupMedia(gardens);

  const handleExportAll = () => {
    setBusy("export");
    exportAllData()
      .then(() => toast(t("dataManagement.exportSuccess"), "success"))
      .catch(() => toast(t("dataManagement.exportError"), "error"))
      .finally(() => setBusy(null));
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    file.text()
      .then((content) => {
        const json: unknown = JSON.parse(content);
        if (!validateExportFile(json)) throw new Error("invalid");
        setPending(json);
      })
      .catch(() => toast(t("dataManagement.invalidFile"), "error"));
  };

  const summary = (result: ImportResult) => {
    const stats = result.stats as Partial<Record<(typeof STAT_KEYS)[number], number>>;
    const parts = STAT_KEYS.filter((k) => (stats[k] ?? 0) > 0).map((k) => t(`dataManagement.counts.${k}`, { count: stats[k] }));
    return parts.length ? t("dataManagement.importedSummary", { items: parts.join(", ") }) : t("dataManagement.importSuccess");
  };

  const handleImport = (mode: ImportMode) => {
    if (!pending || busy) return;
    const file = pending;
    setBusy("import");
    importAllData(file, mode)
      .then((result) => {
        setPending(null);
        if (!result.success) {
          toast(t("dataManagement.importError"), "error");
          return;
        }
        toast(summary(result), "success");
        if (result.stats.mediaSkipped > 0) toast(t("dataManagement.mediaSkipped", { count: result.stats.mediaSkipped }), "warning");
      })
      .catch(() => {
        setPending(null);
        toast(t("dataManagement.importError"), "error");
      })
      .finally(() => setBusy(null));
  };

  // Same threshold as the hint on "Heute" (BackupHint): two weeks old = time for a new one.
  const stale = lastBackupDate !== null && daysSince(lastBackupDate, today) >= 14;

  return (
    <div className="space-y-5">
      <div className={`flex items-start gap-3 rounded-lg px-3 py-2.5 ${stale ? "bg-warning/10 dark:bg-warning/15" : "bg-gray-50 dark:bg-white/5"}`}>
        {!lastBackupDate
          ? <HardDrive size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-gray-500 dark:text-gray-400" />
          : stale
            ? <TriangleAlert size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
            : <ShieldCheck size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-positive" />}
        <p className="text-sm text-gray-700 dark:text-gray-300">
          {lastBackupDate
            ? (
              <>
                {/* Same phrase as the reminder on "Heute"; the exact date on hover. */}
                <time dateTime={lastBackupDate} title={formatDate(lastBackupDate, "date")} className="font-medium">
                  {t("dashboard.backup.old", { count: daysSince(lastBackupDate, today) })}
                </time>
                {stale && <span className="block text-xs text-gray-600 dark:text-gray-300">{t("dataManagement.backupStale")}</span>}
              </>
            )
            : t(hasData ? "dataManagement.noBackup" : "dataManagement.nothingYet")}
        </p>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button variant={hasData ? "primary" : "secondary"} onClick={handleExportAll} disabled={busy !== null} aria-busy={busy === "export"}>
          <Download size={16} aria-hidden="true" />
          {t("dataManagement.exportAll")}
        </Button>
        <Button variant="secondary" onClick={() => fileInputRef.current?.click()} disabled={busy !== null}>
          <Upload size={16} aria-hidden="true" />
          {t("dataManagement.importBackup")}
        </Button>
        <input ref={fileInputRef} type="file" accept="application/json,.json" className="hidden" onChange={handleFileSelect} aria-label={t("dataManagement.importBackup")} />
      </div>
      {media.count > 0 && (
        <p className="-mt-3 text-xs text-gray-600 dark:text-gray-300" data-backup-media>
          {t("dataManagement.mediaIncluded", { count: media.count, size: formatFileSize(media.bytes) })}
        </p>
      )}

      {/* Only exports that have rows: without harvests or expenses the whole
          subsection waits (a heading over a sentence with no button reads as broken). */}
      {(harvests.length > 0 || costRows > 0) && (
        <div>
          <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">{t("dataManagement.csvTitle")}</p>
          {/* Secondary buttons with a download icon: they read as actions, not as text. */}
          <div className="flex flex-wrap gap-2">
            {harvests.length > 0 && (
              <Button variant="secondary" size="sm" onClick={exportHarvestsCsv}>
                <FileSpreadsheet size={14} aria-hidden="true" />
                {t("dataManagement.exportHarvestsCsv")}
                <span className="text-gray-500 tabular-nums dark:text-gray-400">{harvests.length}</span>
                <Download size={14} aria-hidden="true" className="text-gray-500 dark:text-gray-400" />
              </Button>
            )}
            {costRows > 0 && (
              <Button variant="secondary" size="sm" onClick={exportExpensesCsv}>
                <FileSpreadsheet size={14} aria-hidden="true" />
                {t("dataManagement.exportExpensesCsv")}
                <span className="text-gray-500 tabular-nums dark:text-gray-400">{costRows}</span>
                <Download size={14} aria-hidden="true" className="text-gray-500 dark:text-gray-400" />
              </Button>
            )}
          </div>
        </div>
      )}

      <Modal
        open={pending !== null}
        onClose={() => setPending(null)}
        title={t("dataManagement.importMode")}
        description={t("dataManagement.importModeDesc")}
        footer={<Button variant="ghost" onClick={() => setPending(null)}>{t("common.cancel")}</Button>}
      >
        <div className="grid gap-2">
          <button
            type="button"
            onClick={() => handleImport("merge")}
            disabled={busy !== null}
            aria-busy={busy === "import"}
            className="flex min-h-14 items-start gap-3 rounded-xl border border-gray-200 p-4 text-left hover:border-garden-600 hover:bg-garden-50/50 dark:border-white/10 dark:hover:border-garden-400 dark:hover:bg-garden-500/10"
          >
            <GitMerge size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-garden-700 dark:text-garden-300" />
            <span>
              <span className="block text-sm font-semibold text-gray-900 dark:text-gray-100">{t("dataManagement.mergeTitle")}</span>
              <span className="block text-sm text-gray-600 dark:text-gray-400">{t("dataManagement.mergeDesc")}</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => handleImport("overwrite")}
            disabled={busy !== null}
            aria-busy={busy === "import"}
            className="flex min-h-14 items-start gap-3 rounded-xl border border-gray-200 p-4 text-left hover:border-danger/50 hover:bg-danger/5 dark:border-white/10"
          >
            <Replace size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
            <span>
              <span className="block text-sm font-semibold text-gray-900 dark:text-gray-100">{t("dataManagement.overwriteTitle")}</span>
              <span className="block text-sm text-gray-600 dark:text-gray-400">{t("dataManagement.overwriteDesc")}</span>
            </span>
          </button>
        </div>
      </Modal>
    </div>
  );
}
