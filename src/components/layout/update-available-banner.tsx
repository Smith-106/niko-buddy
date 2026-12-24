// SPDX-License-Identifier: GPL-3.0-only
// 顶部非侵入式应用更新提示条（支持普通安装版跳设置页更新、便携版直跳 GitHub Releases、忽略当前版本）。

import { useEffect } from "react"
import { Download, ExternalLink, X } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
  GITHUB_RELEASES_URL,
  UPDATE_AVAILABLE_EVENT,
  type UpdateAvailableEventDetail,
} from "@/lib/app-updater"
import { openExternalUrl } from "@/lib/open-external-url"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import { useUpdaterStore } from "@/stores/updater-store"
import { useWikiStore } from "@/stores/wiki-store"

/**
 * 顶部非侵入式更新提示条：
 * - 监听 `useUpdaterStore` 与 `niko:update-available` 自定义事件；
 * - 普通安装版点击主按钮跳转至「设置 -> 版本更新」执行下载安装；
 * - 便携版直接展示引导文案并调用 `openExternalUrl` 打开 GitHub Releases 下载最新便携包；
 * - 支持忽略当前版本，忽略后本会话不再重复提示同一版本。
 */
export function UpdateAvailableBanner() {
  const { t } = useTranslation()
  const availableVersion = useUpdaterStore((s) => s.availableVersion)
  const releaseNotes = useUpdaterStore((s) => s.releaseNotes)
  const isPortable = useUpdaterStore((s) => s.isPortable)
  const dismissedVersion = useUpdaterStore((s) => s.dismissedVersion)
  const status = useUpdaterStore((s) => s.status)
  const setAvailableUpdate = useUpdaterStore((s) => s.setAvailableUpdate)
  const dismissCurrentUpdate = useUpdaterStore((s) => s.dismissCurrentUpdate)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  useEffect(() => {
    const handleUpdateEvent = (event: Event) => {
      const detail = (event as CustomEvent<UpdateAvailableEventDetail | undefined>).detail
      if (!detail || typeof detail.version !== "string" || !detail.version.trim()) return
      setAvailableUpdate({
        version: detail.version,
        releaseNotes: detail.releaseNotes ?? null,
        isPortable: Boolean(detail.isPortable),
      })
    }
    window.addEventListener(UPDATE_AVAILABLE_EVENT, handleUpdateEvent)
    return () => window.removeEventListener(UPDATE_AVAILABLE_EVENT, handleUpdateEvent)
  }, [setAvailableUpdate])

  const isVisible =
    Boolean(availableVersion) &&
    availableVersion !== dismissedVersion &&
    (status === "available" || status === "portable_redirect")

  if (!isVisible || !availableVersion) return null

  const firstNoteLine = releaseNotes
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)

  function handleOpenChangelogSettings() {
    setActiveSettingsCategory?.("changelog")
    setActiveView("settings")
  }

  async function handleDownloadPortable() {
    try {
      await openExternalUrl(GITHUB_RELEASES_URL)
    } catch (err) {
      const msg = toErrorMessage(err)
      logger.warn("UpdateAvailableBanner", "failed to open GitHub Releases for portable update", {
        error: msg,
      })
      toast.error(
        t("updater.openReleasesFailed", {
          error: msg,
          defaultValue: `无法打开下载页面：${msg}`,
        }),
      )
    }
  }

  const message = isPortable
    ? t("updater.bannerPortableAvailable", {
        version: availableVersion,
        defaultValue: `发现新版本 v${availableVersion}（便携版请前往 GitHub Releases 手动下载）`,
      })
    : t("updater.bannerAvailable", {
        version: availableVersion,
        defaultValue: `发现新版本 v${availableVersion}`,
      })

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-available-banner"
      data-distribution-mode={isPortable ? "portable" : "installed"}
      className="flex items-center justify-between gap-3 border-b border-primary/25 bg-primary/10 px-4 py-1.5 text-xs text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2" title={releaseNotes ?? undefined}>
        <Download className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="truncate font-medium">{message}</span>
        {firstNoteLine && (
          <span className="hidden truncate text-muted-foreground sm:inline">
            — {firstNoteLine}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {isPortable ? (
          <button
            type="button"
            data-testid="update-available-banner-action"
            onClick={() => void handleDownloadPortable()}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            {t("updater.downloadPortable", { defaultValue: "下载便携包" })}
          </button>
        ) : (
          <button
            type="button"
            data-testid="update-available-banner-action"
            onClick={handleOpenChangelogSettings}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("updater.bannerViewAndUpdate", { defaultValue: "立即查看与更新" })}
          </button>
        )}

        <button
          type="button"
          onClick={dismissCurrentUpdate}
          aria-label={t("updater.bannerDismiss", { defaultValue: "忽略此版本提醒" })}
          data-testid="update-available-banner-dismiss"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
