// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { Suspense, lazy, useCallback, useSyncExternalStore } from "react"
import type { TFunction } from "i18next"
import { ArrowDownToLine, Bot, Cpu, ExternalLink, Loader2 } from "lucide-react"
import { cn, logger, toErrorMessage } from "@/lib/utils"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"

export type MainControlEngineMode = "builtin" | "acp"

export const MAIN_CONTROL_ENGINE_STORAGE_KEY = "niko-buddy:main-control-engine-mode:v1"

const LazyAntigravityAcpView = lazy(async () => {
  const mod = await import("./antigravity-acp-view")
  return { default: mod.AntigravityAcpView }
})

/** 读取主控偏好的运行引擎（纯本地 UI 偏好，绝不写入 `.novel/status.json`）。 */
export function loadMainControlEngineMode(): MainControlEngineMode {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "builtin"
    const raw = window.localStorage.getItem(MAIN_CONTROL_ENGINE_STORAGE_KEY)
    return raw === "acp" ? "acp" : "builtin"
  } catch (err) {
    logger.warn("MainControlEngine", "load engine mode failed", { error: toErrorMessage(err) })
    return "builtin"
  }
}

/** 持久化主控运行引擎偏好。 */
export function saveMainControlEngineMode(mode: MainControlEngineMode): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(MAIN_CONTROL_ENGINE_STORAGE_KEY, mode)
  } catch (err) {
    logger.warn("MainControlEngine", "save engine mode failed", { error: toErrorMessage(err) })
  }
}

function useSafeAcpEngineIndicator(): { connected: boolean; pendingPermissions: number } {
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (typeof useAntigravityAcpStore?.subscribe === "function") {
      return useAntigravityAcpStore.subscribe(onStoreChange)
    }
    return () => {}
  }, [])
  const getSnapshot = useCallback(() => {
    const state =
      typeof useAntigravityAcpStore?.getState === "function"
        ? useAntigravityAcpStore.getState()
        : undefined
    const connected = Boolean(state?.status?.connected)
    const slots = state?.slots
    const pendingPermissions = slots
      ? (slots.writer?.pendingPermissions?.length ?? 0) +
        (slots.reviewer?.pendingPermissions?.length ?? 0) +
        (slots.architect?.pendingPermissions?.length ?? 0)
      : 0
    return `${connected ? 1 : 0}:${pendingPermissions}`
  }, [])
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const sep = snap.indexOf(":")
  return {
    connected: snap.slice(0, sep) === "1",
    pendingPermissions: Number(snap.slice(sep + 1)) || 0,
  }
}

export function MainControlEngineSwitcher({
  engineMode,
  onChange,
  t,
}: {
  engineMode: MainControlEngineMode
  onChange: (next: MainControlEngineMode) => void
  t: TFunction
}) {
  const { connected: acpConnected, pendingPermissions: acpPendingPermissions } =
    useSafeAcpEngineIndicator()

  return (
    <div
      role="group"
      aria-label={t("mainControl.engine.switcherLabel")}
      data-testid="main-control-engine-switcher"
      className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
    >
      <button
        type="button"
        aria-pressed={engineMode === "builtin"}
        data-testid="main-control-engine-builtin"
        onClick={() => onChange("builtin")}
        className={cn(
          "inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          engineMode === "builtin"
            ? "bg-background font-medium text-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Cpu className="h-3 w-3" aria-hidden="true" />
        <span>{t("mainControl.engine.builtinLabel")}</span>
      </button>
      <button
        type="button"
        aria-pressed={engineMode === "acp"}
        data-testid="main-control-engine-acp"
        onClick={() => onChange("acp")}
        className={cn(
          "inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          engineMode === "acp"
            ? "bg-primary font-medium text-primary-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Bot className="h-3 w-3" aria-hidden="true" />
        <span>{t("mainControl.engine.acpLabel")}</span>
        {acpConnected ? (
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              engineMode === "acp" ? "bg-primary-foreground" : "bg-emerald-500",
            )}
            aria-label={t("mainControl.engine.acpConnectedDot")}
            data-testid="main-control-engine-acp-connected-dot"
          />
        ) : null}
        {acpPendingPermissions > 0 ? (
          <span
            className="rounded-full bg-destructive px-1 text-[10px] font-semibold leading-tight text-destructive-foreground"
            data-testid="main-control-engine-acp-perm-badge"
          >
            {acpPendingPermissions}
          </span>
        ) : null}
      </button>
    </div>
  )
}

export function MainControlAcpEmbeddedPane({
  goalText,
  onOpenDraftsTab,
  onOpenStandaloneAcp,
  t,
}: {
  goalText: string
  onOpenDraftsTab: () => void
  onOpenStandaloneAcp: () => void
  t: TFunction
}) {
  const trimmedGoal = goalText.trim()
  const handlePrefillGoalToAcp = useCallback(() => {
    if (!trimmedGoal) return
    useAntigravityAcpStore.getState().setSlotComposerText("writer", trimmedGoal)
  }, [trimmedGoal])

  return (
    <section
      className="flex flex-col gap-2"
      data-testid="main-control-acp-embedded-pane"
      aria-label={t("mainControl.engine.acpPaneAriaLabel")}
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-1.5 text-xs"
        data-testid="main-control-acp-inline-bar"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <Bot className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{t("mainControl.engine.acpInlineHint")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {trimmedGoal ? (
            <button
              type="button"
              onClick={handlePrefillGoalToAcp}
              data-testid="main-control-acp-prefill-goal"
              className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-accent"
            >
              <ArrowDownToLine className="h-3 w-3" aria-hidden="true" />
              <span>{t("mainControl.engine.prefillGoalBtn")}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onOpenStandaloneAcp}
            data-testid="main-control-acp-open-standalone"
            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            <span>{t("mainControl.engine.openStandaloneBtn")}</span>
          </button>
        </div>
      </div>

      <Suspense
        fallback={
          <div
            className="flex min-h-[260px] items-center justify-center gap-2 rounded-lg border border-border bg-card text-xs text-muted-foreground"
            data-testid="main-control-acp-loading"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{t("mainControl.engine.acpLoading")}</span>
          </div>
        }
      >
        <LazyAntigravityAcpView embedded onOpenDraftsTab={onOpenDraftsTab} />
      </Suspense>
    </section>
  )
}
