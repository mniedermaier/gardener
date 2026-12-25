import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Eye, EyeOff, KeyRound, X } from "lucide-react";
import { CONTROL_CLASS, Field, hintId } from "@/components/ui/Field";
import { IconButton } from "@/components/ui/IconButton";
import { setSyncToken, useSyncToken } from "@/lib/syncToken";
import { useBackendAuthState } from "@/lib/backendFetch";

/** Typing pause after which the token is saved (each save starts a new connection attempt). */
export const TOKEN_SAVE_DELAY_MS = 600;

/**
 * The sync token (the backend's GARDENER_TOKEN). Device-local: it lives in
 * its own localStorage key (lib/syncToken.ts), never in the store, a backup or
 * the sync payload. Saved after a typing pause or on blur, so a half-typed
 * token does not cost a request per keystroke; clearing saves at once. Below
 * it, what the server said about it (lib/backendFetch.ts).
 */
export function SyncTokenField({ backendUrl }: { backendUrl: string | null }) {
  const { t } = useTranslation();
  const token = useSyncToken();
  const auth = useBackendAuthState(backendUrl);
  const [draft, setDraft] = useState(token);
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const id = useId();

  useEffect(() => {
    if (draft.trim() === token) return;
    const timer = setTimeout(() => setSyncToken(draft), TOKEN_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, token]);

  const clear = () => {
    setDraft("");
    setSyncToken("");
    inputRef.current?.focus();
  };

  const status = !backendUrl ? null
    : auth === "rejected" ? { tone: "danger" as const, text: t("settings.syncTokenRejected") }
    : auth === "required" ? { tone: "warning" as const, text: t("settings.syncTokenRequired") }
    : auth === "ok" && token ? { tone: "positive" as const, text: t("settings.syncTokenAccepted") }
    : null;

  return (
    <div>
      <Field id={id} label={t("settings.syncToken")} optional={auth !== "required" || !backendUrl} hint={t("settings.syncTokenHint")}>
        <div className="flex items-center gap-1">
          <input
            ref={inputRef}
            id={id}
            type={revealed ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => setSyncToken(draft)}
            onKeyDown={(e) => { if (e.key === "Enter") setSyncToken(draft); }}
            aria-describedby={hintId(id)}
            aria-invalid={auth === "rejected" && backendUrl ? true : undefined}
            className={`${CONTROL_CLASS} min-w-0 flex-1 font-mono`}
          />
          <IconButton
            icon={revealed ? EyeOff : Eye}
            label={revealed ? t("settings.syncTokenHide") : t("settings.syncTokenShow")}
            aria-pressed={revealed}
            aria-controls={id}
            onClick={() => setRevealed((r) => !r)}
          />
          {draft && <IconButton icon={X} label={t("settings.syncTokenClear")} onClick={clear} />}
        </div>
      </Field>
      {status && (
        <p
          role="status"
          className={`mt-2 flex items-start gap-2 text-sm font-medium ${
            status.tone === "positive" ? "text-positive"
            : status.tone === "danger" ? "rounded-lg bg-danger/10 px-3 py-2.5 text-danger dark:bg-danger/15"
            : "rounded-lg bg-warning/10 px-3 py-2.5 text-warning dark:bg-warning/15"
          }`}
        >
          {status.tone === "positive"
            ? <Check size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
            : <KeyRound size={16} aria-hidden="true" className="mt-0.5 shrink-0" />}
          {status.text}
        </p>
      )}
    </div>
  );
}
