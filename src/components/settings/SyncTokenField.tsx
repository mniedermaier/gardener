import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Cloud, Eye, EyeOff, KeyRound, X } from "lucide-react";
import { CONTROL_CLASS, CONTROL_HEIGHT, Field, describedBy } from "@/components/ui/Field";
import { IconButton } from "@/components/ui/IconButton";
import { Button } from "@/components/ui/Button";
import { clearSyncToken, isValidSyncToken, normalizeServerUrl, setSyncToken, useSyncTokenEntry } from "@/lib/syncToken";
import { isBackendAuthBlocked, retryBackendAuth, useBackendAuthState, useBackendChecksTokens } from "@/lib/backendFetch";

/** Typing pause after which the token is saved (each save starts a new connection attempt). */
export const TOKEN_SAVE_DELAY_MS = 600;

type Status = { tone: "positive" | "neutral" | "warning" | "danger"; text: string };

/**
 * The sync token (the backend's GARDENER_TOKEN). Device-local: it lives in
 * its own localStorage key (lib/syncToken.ts), never in the store, a backup or
 * the sync payload, and belongs to the backend URL it was entered for.
 *
 * - Saved after a typing pause or on blur, so a half-typed token does not
 *   cost a request per keystroke; clearing saves at once. A token no HTTP
 *   header can carry (non-ASCII, spaces) is an inline error and not saved.
 * - Enter, or focus leaving the field group (not a click on show/hide), with
 *   an unchanged token after a 401 asks again (e.g. once GARDENER_TOKEN was
 *   fixed on the server).
 * - A token kept for another URL is not sent; "Use for this server" binds it
 *   to the current one, the clear button removes it.
 * - Below it, in a status region that is always present, what the server
 *   said about the token (lib/backendFetch.ts). "Accepted" only once the
 *   server proved it checks tokens (a 401 seen); otherwise "Connected".
 */
export function SyncTokenField({ backendUrl }: { backendUrl: string | null }) {
  const { t } = useTranslation();
  const entry = useSyncTokenEntry();
  const auth = useBackendAuthState(backendUrl);
  const checksTokens = useBackendChecksTokens(backendUrl);
  const stored = entry?.token ?? "";
  const otherServer = !!entry && !!backendUrl && entry.url !== normalizeServerUrl(backendUrl);
  const [draft, setDraft] = useState(stored);
  // Follow changes made elsewhere (another tab, "Delete all data") without fighting the typing.
  const [seen, setSeen] = useState(stored);
  if (seen !== stored) {
    setSeen(stored);
    if (draft.trim() !== stored) setDraft(stored);
  }
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const id = useId();

  const value = draft.trim();
  const invalid = value !== "" && !isValidSyncToken(value);

  useEffect(() => {
    if (!backendUrl || invalid || value === stored) return;
    const timer = setTimeout(() => setSyncToken(backendUrl, value), TOKEN_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [backendUrl, value, stored, invalid]);

  const commit = () => {
    if (!backendUrl || invalid) return;
    if (value !== stored) setSyncToken(backendUrl, value);
    else if (!otherServer && isBackendAuthBlocked(backendUrl)) retryBackendAuth(backendUrl);
  };

  const clear = () => {
    setDraft("");
    clearSyncToken();
    inputRef.current?.focus();
  };

  const blocked = !otherServer && (auth === "required" || auth === "rejected");
  const status: Status | null = !backendUrl || invalid ? null
    : otherServer ? { tone: "warning", text: t("settings.syncTokenOtherServer", { server: entry.url }) }
    : auth === "rejected" ? { tone: "danger", text: t("settings.syncTokenRejected") }
    : auth === "required" ? { tone: "warning", text: t("settings.syncTokenRequired") }
    : auth === "ok" && stored && checksTokens ? { tone: "positive", text: t("settings.syncTokenAccepted") }
    : auth === "ok" ? { tone: "neutral", text: t("settings.syncConnected") }
    : null;
  const toneClass = !status ? ""
    : status.tone === "positive" ? "mt-2 text-positive"
    : status.tone === "neutral" ? "mt-2 text-gray-600 dark:text-gray-300"
    : status.tone === "danger" ? "mt-2 rounded-lg bg-danger/10 px-3 py-2.5 text-danger dark:bg-danger/15"
    : "mt-2 rounded-lg bg-warning/10 px-3 py-2.5 text-warning dark:bg-warning/15";
  const StatusIcon = !status ? null : status.tone === "positive" ? Check : status.tone === "neutral" ? Cloud : KeyRound;
  const hint = backendUrl ? t("settings.syncTokenHint") : t("settings.syncTokenNeedsUrl");
  const error = invalid ? t("settings.syncTokenInvalid") : undefined;

  return (
    <div>
      <Field id={id} label={t("settings.syncToken")} optional={!blocked} hint={hint} error={error}>
        {/* Leaving the group saves (or retries); moving to its own buttons does not. */}
        <div
          ref={groupRef}
          className="flex items-center gap-1"
          onBlur={(e) => {
            if (e.relatedTarget instanceof Node && groupRef.current?.contains(e.relatedTarget)) return;
            commit();
          }}
        >
          <input
            ref={inputRef}
            id={id}
            type={revealed ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={!backendUrl}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
            aria-describedby={describedBy(id, hint, error)}
            aria-invalid={invalid || (auth === "rejected" && blocked) ? true : undefined}
            className={`${CONTROL_CLASS} ${CONTROL_HEIGHT} min-w-0 flex-1 font-mono`}
          />
          <IconButton
            icon={revealed ? EyeOff : Eye}
            label={revealed ? t("settings.syncTokenHide") : t("settings.syncTokenShow")}
            aria-pressed={revealed}
            aria-controls={id}
            disabled={!backendUrl}
            // Keeps the focus (and the caret) in the field where the browser would move it to the button.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setRevealed((r) => !r)}
          />
          {draft && <IconButton icon={X} label={t("settings.syncTokenClear")} onClick={clear} />}
        </div>
      </Field>
      {/* Always present, so assistive technology announces the swap of its content. */}
      <p role="status" className={`flex items-start gap-2 text-sm font-medium ${toneClass}`}>
        {StatusIcon && <StatusIcon size={16} aria-hidden="true" className="mt-0.5 shrink-0" />}
        {status?.text}
      </p>
      {otherServer && backendUrl && (
        <Button variant="secondary" size="sm" className="mt-2" onClick={() => setSyncToken(backendUrl, stored)}>
          {t("settings.syncTokenUseHere")}
        </Button>
      )}
    </div>
  );
}
