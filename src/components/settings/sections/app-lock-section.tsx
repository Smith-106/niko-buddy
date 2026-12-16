// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { KeyRound, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  MIN_PASSPHRASE_LEN,
  isPassphraseAcceptable,
  lockState,
  setPassphrase,
  vaultHasSecret,
  type LockState,
} from "@/lib/app-lock/lock-client"

type UiLockState = LockState | "loading" | "unavailable"

interface FeedbackState {
  kind: "ok" | "error"
  text: string
}

const STATUS_KEY: Record<LockState, string> = {
  not_configured: "settings.sections.dataManagement.appLock.statusNotConfigured",
  locked: "settings.sections.dataManagement.appLock.statusLocked",
  unlocked: "settings.sections.dataManagement.appLock.statusUnlocked",
}

interface AppLockPassphraseFormProps {
  baseId: string
  state: UiLockState
  requiresCurrentInput: boolean
  currentPhrase: string
  nextPhrase: string
  confirmPhrase: string
  saving: boolean
  feedback: FeedbackState | null
  onCurrentChange: (v: string) => void
  onNextChange: (v: string) => void
  onConfirmChange: (v: string) => void
  onSubmit: (e: React.FormEvent) => void
}

function AppLockPassphraseForm({
  baseId,
  state,
  requiresCurrentInput,
  currentPhrase,
  nextPhrase,
  confirmPhrase,
  saving,
  feedback,
  onCurrentChange,
  onNextChange,
  onConfirmChange,
  onSubmit,
}: AppLockPassphraseFormProps) {
  const { t } = useTranslation()
  const currentInputId = `${baseId}-current`
  const nextInputId = `${baseId}-next`
  const confirmInputId = `${baseId}-confirm`
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      {requiresCurrentInput ? (
        <div className="space-y-1">
          <Label htmlFor={currentInputId}>
            {t("settings.sections.dataManagement.appLock.currentPassphraseLabel")}
          </Label>
          <Input
            id={currentInputId}
            type="password"
            data-testid="app-lock-current-input"
            value={currentPhrase}
            onChange={(e) => onCurrentChange(e.target.value)}
            placeholder={t("settings.sections.dataManagement.appLock.currentPassphrasePlaceholder")}
            autoComplete="current-password"
          />
        </div>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={nextInputId}>
            {t("settings.sections.dataManagement.appLock.newPassphraseLabel")}
          </Label>
          <Input
            id={nextInputId}
            type="password"
            data-testid="app-lock-new-input"
            value={nextPhrase}
            onChange={(e) => onNextChange(e.target.value)}
            placeholder={t("settings.sections.dataManagement.appLock.newPassphrasePlaceholder", {
              min: MIN_PASSPHRASE_LEN,
            })}
            autoComplete="new-password"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={confirmInputId}>
            {t("settings.sections.dataManagement.appLock.confirmPassphraseLabel")}
          </Label>
          <Input
            id={confirmInputId}
            type="password"
            data-testid="app-lock-confirm-input"
            value={confirmPhrase}
            onChange={(e) => onConfirmChange(e.target.value)}
            placeholder={t("settings.sections.dataManagement.appLock.confirmPassphrasePlaceholder")}
            autoComplete="new-password"
          />
        </div>
      </div>
      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="app-lock-section-feedback"
          data-status={feedback.kind}
          className={`flex items-center gap-1.5 text-xs ${
            feedback.kind === "error" ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"
          }`}
        >
          {feedback.kind === "error" ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>{feedback.text}</span>
        </p>
      ) : null}
      <div>
        <Button
          type="submit"
          size="sm"
          data-testid="app-lock-section-submit"
          disabled={saving || state === "loading" || state === "unavailable"}
        >
          {requiresCurrentInput
            ? t("settings.sections.dataManagement.appLock.submitRotate")
            : t("settings.sections.dataManagement.appLock.submitConfigure")}
        </Button>
      </div>
    </form>
  )
}

/** 探测 vault 中是否已存有主 API 密钥（仅 unlocked 状态调用，失败安全降级为 null）。 */
async function probeVaultApiKeyPresence(): Promise<boolean | null> {
  try {
    return await vaultHasSecret("llm_api_key")
  } catch (err) {
    logger.warn("AppLockSection", "vaultHasSecret check failed", {
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 渲染解锁态下密钥库托管状态徽标。 */
function AppLockVaultStatusBadge({
  visible,
  stored,
  protectedText,
  emptyText,
}: {
  visible: boolean
  stored: boolean | null
  protectedText: string
  emptyText: string
}) {
  if (!visible || stored === null) return null
  return (
    <span
      data-testid="app-lock-vault-status"
      className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
    >
      {stored ? protectedText : emptyText}
    </span>
  )
}

/** 校验口令表单输入并返回错误文案（无错返回 null）。 */
function validatePassphraseInputs(
  state: UiLockState,
  currentPhrase: string,
  nextPhrase: string,
  confirmPhrase: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  if (state === "locked" && !currentPhrase.trim()) {
    return t("settings.sections.dataManagement.appLock.currentRequiredError")
  }
  if (!isPassphraseAcceptable(nextPhrase)) {
    return t("settings.sections.dataManagement.appLock.tooShortError", {
      min: MIN_PASSPHRASE_LEN,
    })
  }
  if (nextPhrase !== confirmPhrase) {
    return t("settings.sections.dataManagement.appLock.mismatchError")
  }
  return null
}

/**
 * 应用锁设置区：在「数据管理」设置页中查看锁状态，并在配置/轮换口令时传递 currentPassphrase。
 */
export function AppLockSection() {
  const { t } = useTranslation()
  const baseId = useId()

  const desktopRuntime = isTauri()
  const [state, setState] = useState<UiLockState>(desktopRuntime ? "loading" : "not_configured")
  const [currentPhrase, setCurrentPhrase] = useState("")
  const [nextPhrase, setNextPhrase] = useState("")
  const [confirmPhrase, setConfirmPhrase] = useState("")
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<FeedbackState | null>(null)
  const [vaultSecretStored, setVaultSecretStored] = useState<boolean | null>(null)

  const refreshState = useCallback(async () => {
    if (!desktopRuntime) return
    setState("loading")
    try {
      const next = await lockState()
      setState(next)
      if (next === "unlocked") {
        setVaultSecretStored(await probeVaultApiKeyPresence())
      } else {
        setVaultSecretStored(null)
      }
    } catch {
      setState("unavailable")
      setVaultSecretStored(null)
    }
  }, [desktopRuntime])

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  const requiresCurrentInput = state === "locked" || state === "unlocked"

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!desktopRuntime || saving) return

    setFeedback(null)
    const validationError = validatePassphraseInputs(state, currentPhrase, nextPhrase, confirmPhrase, t)
    if (validationError) {
      setFeedback({ kind: "error", text: validationError })
      return
    }

    setSaving(true)
    try {
      const currentArg = currentPhrase.trim() ? currentPhrase : undefined
      const updated = await setPassphrase(nextPhrase, currentArg)
      setState(updated)
      if (updated === "unlocked") {
        setVaultSecretStored(await probeVaultApiKeyPresence())
      }
      setCurrentPhrase("")
      setNextPhrase("")
      setConfirmPhrase("")
      setFeedback({
        kind: "ok",
        text: t("settings.sections.dataManagement.appLock.saveSuccess"),
      })
    } catch (error) {
      setFeedback({
        kind: "error",
        text: t("settings.sections.dataManagement.appLock.saveFailed", {
          message: toErrorMessage(error),
        }),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      data-testid="app-lock-section"
      className="space-y-4 rounded-lg border bg-card p-5"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h3 className="flex items-center gap-2 text-base font-semibold">
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            <span>{t("settings.sections.dataManagement.appLock.title")}</span>
          </h3>
          <p className="text-sm text-muted-foreground">
            {t("settings.sections.dataManagement.appLock.description", {
              min: MIN_PASSPHRASE_LEN,
            })}
          </p>
        </div>
        {desktopRuntime ? (
          <div className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">
              {t("settings.sections.dataManagement.appLock.statusLabel")}:
            </span>
            <span data-testid="app-lock-section-status" className="font-medium">
              {state === "loading"
                ? "..."
                : state === "unavailable"
                  ? t("settings.sections.dataManagement.appLock.statusUnavailable")
                  : t(STATUS_KEY[state])}
            </span>
            <AppLockVaultStatusBadge
              visible={state === "unlocked"}
              stored={vaultSecretStored}
              protectedText={t("settings.sections.dataManagement.appLock.vaultProtected")}
              emptyText={t("settings.sections.dataManagement.appLock.vaultEmpty")}
            />
            {state === "unavailable" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="app-lock-section-retry"
                onClick={() => void refreshState()}
              >
                <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
                {t("settings.sections.dataManagement.appLock.retry")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!desktopRuntime ? (
        <p data-testid="app-lock-desktop-only" className="text-xs text-muted-foreground">
          {t("settings.sections.dataManagement.appLock.desktopOnly")}
        </p>
      ) : (
        <AppLockPassphraseForm
          baseId={baseId}
          state={state}
          requiresCurrentInput={requiresCurrentInput}
          currentPhrase={currentPhrase}
          nextPhrase={nextPhrase}
          confirmPhrase={confirmPhrase}
          saving={saving}
          feedback={feedback}
          onCurrentChange={setCurrentPhrase}
          onNextChange={setNextPhrase}
          onConfirmChange={setConfirmPhrase}
          onSubmit={(e) => void handleSubmit(e)}
        />
      )}
    </section>
  )
}
