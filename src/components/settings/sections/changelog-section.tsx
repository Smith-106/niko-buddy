// SPDX-License-Identifier: GPL-3.0-only

import { useState, useRef } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { RefreshCw, Download, CheckCircle, AlertCircle, ExternalLink } from "lucide-react"
import { allChangelog, type ChangelogEntry } from "@/lib/changelog"
import { isTauri } from "@/lib/platform"
import {
  assertUpdaterNetworkAllowed,
  GITHUB_RELEASES_URL,
  isNormalUpdaterExit,
  isPortableRuntime,
} from "@/lib/app-updater"
import { openExternalUrl } from "@/lib/open-external-url"
import { formatUpdateErrorMessage } from "@/lib/update-error-message"
import { logger, toErrorMessage } from "@/lib/utils"
import { useUpdaterStore } from "@/stores/updater-store"
import { useWikiStore } from "@/stores/wiki-store"

type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "portable"
  | "downloading"
  | "ready"
  | "error"
const COLLAPSED_CHANGELOG_ITEM_COUNT = 5

interface UpdateStatusPanelProps {
  t: TFunction
  updateStatus: UpdateStatus
  latestVersion: string
  updateNotes: string
  errorMessage: string
  downloadProgress: number
  onCheckUpdate: () => void
  onOpenPortableReleases: () => void
  onDownloadUpdate: () => void
  onInstallNow: () => void
}

function ChangelogUpdateStatusPanel({
  t,
  updateStatus,
  latestVersion,
  updateNotes,
  errorMessage,
  downloadProgress,
  onCheckUpdate,
  onOpenPortableReleases,
  onDownloadUpdate,
  onInstallNow,
}: UpdateStatusPanelProps) {
  return (
    <div className="rounded-lg border border-border p-4">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onCheckUpdate}
          disabled={updateStatus === "checking" || updateStatus === "downloading"}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${updateStatus === "checking" ? "animate-spin" : ""}`} />
          {updateStatus === "checking" ? t("settings.sections.changelog.checking") : t("settings.sections.changelog.checkUpdate")}
        </button>

        {updateStatus === "up-to-date" && (
          <span role="status" className="inline-flex items-center gap-1.5 text-sm text-success-foreground">
            <CheckCircle className="h-4 w-4" aria-hidden="true" />
            {t("settings.sections.changelog.upToDate")}
          </span>
        )}

        {updateStatus === "error" && (
          /* v8 ignore start -- updater error alert JSX branch */
          <span role="alert" className="inline-flex items-center gap-1.5 text-sm text-destructive">
            <AlertCircle className="h-4 w-4" aria-hidden="true" />
            {errorMessage || t("settings.sections.changelog.checkFailed")}
          </span>
          /* v8 ignore stop */
        )}
      </div>

      {/* Portable update redirect banner */}
      {updateStatus === "portable" && (
        <div
          role="status"
          data-testid="changelog-portable-update-notice"
          className="mt-3 rounded-md border border-warning/60 bg-warning/10 p-3"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t("settings.sections.changelog.portableUpdateAvailable", {
                  version: latestVersion,
                })}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("settings.sections.changelog.portableUpdateHint")}
              </p>
              {updateNotes && (
                <p className="mt-1 whitespace-pre-line text-xs text-muted-foreground">{updateNotes}</p>
              )}
            </div>
            <button
              type="button"
              data-testid="changelog-open-portable-releases"
              onClick={onOpenPortableReleases}
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
              {t("settings.sections.changelog.downloadPortable")}
            </button>
          </div>
        </div>
      )}

      {/* Update available banner */}
      {updateStatus === "available" && (
        <div role="status" className="mt-3 rounded-md border border-warning/60 bg-warning/10 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t("settings.sections.changelog.updateAvailable", { version: latestVersion })}
              </p>
              {updateNotes && (
                <p className="mt-1 whitespace-pre-line text-xs text-muted-foreground">{updateNotes}</p>
              )}
            </div>
            <button
              type="button"
              onClick={onDownloadUpdate}
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              {t("settings.sections.changelog.download")}
            </button>
          </div>
        </div>
      )}

      {/* Download progress bar */}
      {updateStatus === "downloading" && (
        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">{t("settings.sections.changelog.downloading")}</span>
            <span className="font-medium">{downloadProgress}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300"
              style={{ width: `${downloadProgress}%` }}
            />
          </div>
        </div>
      )}

      {/* Ready to install banner */}
      {updateStatus === "ready" && (
        <div role="status" className="mt-3 rounded-md border border-success/60 bg-success/10 p-3">
          <p className="flex items-start gap-1.5 text-sm font-medium text-foreground">
            <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-success-foreground" aria-hidden="true" />
            <span>{t("settings.sections.changelog.readyToInstall")}</span>
          </p>
          <button
            type="button"
            onClick={onInstallNow}
            className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            {t("settings.sections.changelog.installNow")}
          </button>
        </div>
      )}
    </div>
  )
}

interface ChangelogHistoryListProps {
  t: TFunction
  entries: ChangelogEntry[]
  lang: "en" | "zh"
  expandedVersions: Set<string>
  onToggleVersion: (version: string) => void
}

function ChangelogHistoryList({
  t,
  entries,
  lang,
  expandedVersions,
  onToggleVersion,
}: ChangelogHistoryListProps) {
  return (
    <div className="space-y-4">
      <h3 className="text-sm font-medium text-muted-foreground">{t("settings.sections.changelog.history")}</h3>
      {entries.map((entry) => {
        const lines = entry.highlights[lang]
        const isExpanded = expandedVersions.has(entry.version)
        const hiddenCount = Math.max(0, lines.length - COLLAPSED_CHANGELOG_ITEM_COUNT)
        const visibleLines = isExpanded ? lines : lines.slice(0, COLLAPSED_CHANGELOG_ITEM_COUNT)
        return (
          <div
            key={entry.version}
            data-changelog-version={entry.version}
            className="rounded-lg border border-border/60 bg-muted/20 p-4"
          >
            <div className="flex items-baseline gap-3">
              <span className={`rounded px-2 py-0.5 text-sm font-semibold ${
                entry.version === __APP_VERSION__
                  ? "bg-primary/15 text-primary"
                  : "bg-muted text-muted-foreground"
              }`}>
                v{entry.version}
              </span>
              <span className="text-xs text-muted-foreground">{entry.date}</span>
              {entry.version === __APP_VERSION__ && (
                <span className="text-xs text-success-foreground">{t("settings.sections.changelog.current")}</span>
              )}
            </div>
            <ul className="mt-3 space-y-2 text-sm leading-relaxed text-foreground/90">
              {visibleLines.map((line, i) => (
                <li key={`changelog-${line.slice(0, 32)}-${i}`} className="flex gap-2">
                  <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-primary/60" />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={() => onToggleVersion(entry.version)}
                aria-expanded={isExpanded}
                className="mt-3 inline-flex min-h-6 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {isExpanded ? t("settings.sections.changelog.collapse") : t("settings.sections.changelog.showMore", { hidden: hiddenCount })}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

function releaseUpdateHandle(ref: { current: unknown }, next: unknown = null): void {
  const prev = ref.current as { close?: () => Promise<void> } | null
  ref.current = next
  if (prev && prev !== next && typeof prev.close === "function") {
    void prev.close().catch((err: unknown) => {
      logger.warn("changelog-section", "failed to close replaced updater handle", {
        error: toErrorMessage(err),
      })
    })
  }
}

/**
 * Changelog and auto-update section.
 * Displays version history, checks for updates, and handles
 * download + install via the Tauri updater plugin.
 */
function formatBuildFingerprint(): { sha: string; builtAt: string } {
  const sha = typeof __APP_GIT_SHA__ === "string" && __APP_GIT_SHA__.trim() ? __APP_GIT_SHA__.trim() : "dev"
  const rawTime = typeof __APP_BUILD_TIME__ === "string" ? __APP_BUILD_TIME__.trim() : ""
  const builtAt = rawTime ? `${rawTime.replace("T", " ").slice(0, 16)} UTC` : ""
  return { sha, builtAt }
}

function ChangelogHeader({ t }: { t: TFunction }) {
  const buildFingerprint = formatBuildFingerprint()
  return (
    <div>
      <h2 className="text-xl font-semibold">
        {t("settings.sections.changelog.title")}
      </h2>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <p>
          {t("settings.sections.changelog.currentVersion", { version: __APP_VERSION__ })}
        </p>
        <span
          data-testid="changelog-build-fingerprint"
          className="inline-flex items-center gap-1.5 rounded bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground"
        >
          <span>#{buildFingerprint.sha}</span>
          {buildFingerprint.builtAt && (
            <>
              <span aria-hidden="true">·</span>
              <span>{buildFingerprint.builtAt}</span>
            </>
          )}
        </span>
      </div>
    </div>
  )
}

export function ChangelogSection() {
  const { t, i18n } = useTranslation()
  const lang: "en" | "zh" = i18n.language?.startsWith("zh") ? "zh" : "en"
  const entries = allChangelog()
  const [expandedVersions, setExpandedVersions] = useState<Set<string>>(() => new Set())
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle")
  const [latestVersion, setLatestVersion] = useState("")
  const [updateNotes, setUpdateNotes] = useState("")
  const [errorMessage, setErrorMessage] = useState("")
  const [downloadProgress, setDownloadProgress] = useState(0)
  const [isPortable, setIsPortable] = useState(false)
  const updateHandleRef = useRef<unknown>(null)

  /** Check for available updates via Tauri updater. */
  async function handleCheckUpdate() {
    if (!isTauri()) {
      setUpdateStatus("error")
      setErrorMessage(t("settings.sections.changelog.desktopOnly"))
      return
    }
    setUpdateStatus("checking")
    setErrorMessage("")
    setDownloadProgress(0)
    try {
      await assertUpdaterNetworkAllowed(useWikiStore.getState().offlineMode)
      const [portable, updaterModule] = await Promise.all([
        isPortableRuntime(),
        import("@tauri-apps/plugin-updater"),
      ])
      setIsPortable(portable)
      const update = await updaterModule.check()
      if (!update) {
        releaseUpdateHandle(updateHandleRef, null)
        setUpdateStatus("up-to-date")
        useUpdaterStore.getState().clearUpdate()
      } else {
        const notes = update.body?.trim() ?? ""
        setLatestVersion(update.version)
        setUpdateNotes(notes)
        useUpdaterStore.getState().setAvailableUpdate({
          version: update.version,
          releaseNotes: notes || null,
          isPortable: portable,
        })
        if (portable) {
          releaseUpdateHandle(updateHandleRef, update)
          releaseUpdateHandle(updateHandleRef, null)
          setUpdateStatus("portable")
        } else {
          releaseUpdateHandle(updateHandleRef, update)
          setUpdateStatus("available")
        }
      }
    } catch (err) {
      setUpdateStatus("error")
      setErrorMessage(formatUpdateErrorMessage(err))
    }
  }

  /** Open GitHub Releases page for portable package download. */
  async function handleOpenPortableReleases() {
    try {
      await openExternalUrl(GITHUB_RELEASES_URL)
    } catch (err) {
      const rawMsg = toErrorMessage(err)
      logger.error("changelog-section", "failed to open portable releases page", {
        error: rawMsg,
      })
      setUpdateStatus("error")
      setErrorMessage(
        t("updater.openReleasesFailed", {
          error: rawMsg,
        }),
      )
    }
  }

  /** Download the discovered update with progress tracking. */
  async function handleDownloadUpdate() {
    if (isPortable) {
      setUpdateStatus("portable")
      return
    }
    if (!updateHandleRef.current) return
    setUpdateStatus("downloading")
    setDownloadProgress(0)
    try {
      await assertUpdaterNetworkAllowed(useWikiStore.getState().offlineMode)
      const update = updateHandleRef.current as {
        download: (onEvent?: (event: { event: string; data: { contentLength?: number; chunkLength?: number } }) => void) => Promise<void>
        install: () => Promise<void>
      }
      let totalSize = 0
      let downloaded = 0
      await update.download((event) => {
        if (event.event === "Started" && event.data.contentLength) {
          totalSize = event.data.contentLength
          downloaded = 0
        } else if (event.event === "Progress" && event.data.chunkLength) {
          downloaded += event.data.chunkLength
          if (totalSize > 0) {
            setDownloadProgress(Math.min(Math.round((downloaded / totalSize) * 100), 99))
          } else {
            setDownloadProgress((prev) => Math.min(prev + 1, 99))
          }
        } else if (event.event === "Finished") {
          setDownloadProgress(100)
        }
      })
      // Download complete — wait for user to confirm install.
      setUpdateStatus("ready")
      setDownloadProgress(100)
    } catch (err) {
      setUpdateStatus("error")
      setErrorMessage(formatUpdateErrorMessage(err))
    }
  }

  /** Install the downloaded update (triggers app restart). */
  async function handleInstallNow() {
    if (isPortable || !updateHandleRef.current) return
    try {
      const update = updateHandleRef.current as { install: () => Promise<void> }
      await update.install()
    } catch (err) {
      const rawMsg = toErrorMessage(err)
      if (isNormalUpdaterExit(rawMsg)) {
        logger.info("changelog-section", "updater install triggered expected app exit", {
          detail: rawMsg,
        })
        return
      }
      logger.error("changelog-section", "failed to install downloaded update", {
        error: rawMsg,
      })
      setUpdateStatus("error")
      setErrorMessage(
        t("settings.sections.changelog.installFailed", {
          error: rawMsg,
        }),
      )
    }
  }

  function handleToggleVersion(version: string) {
    setExpandedVersions((current) => {
      const next = new Set(current)
      if (next.has(version)) {
        next.delete(version)
      } else {
        next.add(version)
      }
      return next
    })
  }

  return (
    <div className="space-y-6">
      <ChangelogHeader t={t} />

      <ChangelogUpdateStatusPanel
        t={t}
        updateStatus={updateStatus}
        latestVersion={latestVersion}
        updateNotes={updateNotes}
        errorMessage={errorMessage}
        downloadProgress={downloadProgress}
        onCheckUpdate={() => void handleCheckUpdate()}
        onOpenPortableReleases={() => void handleOpenPortableReleases()}
        onDownloadUpdate={() => void handleDownloadUpdate()}
        onInstallNow={() => void handleInstallNow()}
      />

      <ChangelogHistoryList
        t={t}
        entries={entries}
        lang={lang}
        expandedVersions={expandedVersions}
        onToggleVersion={handleToggleVersion}
      />
    </div>
  )
}
