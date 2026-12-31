/**
 * platform-bundle-dialog.tsx — 多平台商业连载分卷打包与存稿跑道只读预览弹窗（#131 MVP）。
 *
 * 硬边界：
 * - 独立 React.lazy 弹窗（由 TASK-040 挂入 `export-center-view.tsx` 并合入 `exportCenter.platformBundle.*` i18n 键）；
 * - 仅经 `@/lib/novel/export-kit` 公开子入口消费纯算法，零静态导入 `canon/**`；
 * - Draft-first：纯只读预检与清单预览，绝不写回任何正式章节或 `.novel/` 状态文件。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { AlertTriangle, CheckCircle2, Download, FileCode2, Package, ShieldAlert } from "lucide-react"
import { createDirectory, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  PLATFORM_BUNDLE_PROFILES,
  buildPlatformBundlePlan,
  buildPublishManifest,
  type BufferRunwayStatus,
  type ChapterNumberingAudit,
  type PlatformBundleChapterInput,
  type PlatformBundleProfileId,
  type PublishManifest,
} from "@/lib/novel/export-kit"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"

const PROFILE_IDS: readonly PlatformBundleProfileId[] = [
  "fanqie",
  "qidian",
  "zongheng",
  "weread",
  "print",
]

export interface PlatformBundleExportResult {
  readonly outputDir: string
  readonly writtenFiles: readonly string[]
  readonly manifestPath: string
  readonly manifest: PublishManifest
}

export interface PlatformBundleDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly projectPath?: string
  readonly defaultFolderName?: string
  readonly bookTitle?: string
  readonly author?: string
  readonly chapters: readonly PlatformBundleChapterInput[]
  readonly defaultProfile?: PlatformBundleProfileId
  readonly generatedAt?: string
  readonly pickDirectory?: () => Promise<string | null>
  readonly createExportDir?: (path: string) => Promise<void>
  readonly writeExportFile?: (path: string, contents: string) => Promise<void>
  readonly onExported?: (result: PlatformBundleExportResult) => void
}

const FORBIDDEN_EXPORT_SEGMENTS = new Set([".novel", ".git", ".niko-buddy"])

function parsePositiveInt(raw: string, fallback: number): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 1 ? n : fallback
}

function parseNonNegativeInt(raw: string, fallback: number): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function hasForbiddenExportSegment(dirPath: string): boolean {
  const segments = normalizePath(dirPath).toLowerCase().split("/").filter(Boolean)
  return segments.some((seg) => FORBIDDEN_EXPORT_SEGMENTS.has(seg))
}

function NumberingAuditCard({
  audit,
  artifactsRemoved,
  t,
}: {
  readonly audit: ChapterNumberingAudit
  readonly artifactsRemoved: number
  readonly t: TFunction
}) {
  return (
    <div
      data-testid="platform-bundle-numbering-audit"
      className="rounded-md border border-border bg-muted/30 p-3 text-xs space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground flex items-center gap-1.5">
          {audit.isContiguous ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
          )}
          {t("exportCenter.platformBundle.numberingTitle")}
        </span>
        <span className="text-muted-foreground">
          {t("exportCenter.platformBundle.artifactsCleaned", {
            count: artifactsRemoved,
          })}
        </span>
      </div>
      {audit.isContiguous ? (
        <p data-testid="platform-bundle-numbering-ok" className="text-emerald-700 dark:text-emerald-400">
          {t("exportCenter.platformBundle.numberingContiguous", {
            count: audit.totalChapters,
          })}
        </p>
      ) : (
        <div data-testid="platform-bundle-numbering-warnings" className="space-y-1 text-amber-700 dark:text-amber-400">
          {audit.missingNumbers.length > 0 ? (
            <p data-testid="platform-bundle-missing-chapters">
              {t("exportCenter.platformBundle.missingChapters", {
                list: audit.missingNumbers.join("、"),
              })}
            </p>
          ) : null}
          {audit.duplicateNumbers.length > 0 ? (
            <p data-testid="platform-bundle-duplicate-chapters">
              {t("exportCenter.platformBundle.duplicateChapters", {
                list: audit.duplicateNumbers.join("、"),
              })}
            </p>
          ) : null}
          {audit.unnumberedTitles.length > 0 ? (
            <p data-testid="platform-bundle-unnumbered-chapters">
              {t("exportCenter.platformBundle.unnumberedChapters", {
                list: audit.unnumberedTitles.join("、"),
              })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  )
}

function BufferRunwayCard({
  runway,
  t,
}: {
  readonly runway: BufferRunwayStatus
  readonly t: TFunction
}) {
  const toneClass =
    runway.level === "critical"
      ? "border-destructive/40 bg-destructive/10 text-destructive"
      : runway.level === "warning"
        ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
        : "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"

  return (
    <div
      data-testid="platform-bundle-runway-card"
      data-runway-level={runway.level}
      className={`rounded-md border p-3 text-xs space-y-1 ${toneClass}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium flex items-center gap-1.5">
          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
          {t("exportCenter.platformBundle.runwayTitle")}
        </span>
        <span data-testid="platform-bundle-runway-days" className="font-semibold">
          {t("exportCenter.platformBundle.runwayDaysValue", {
            days: runway.runwayDays,
          })}
        </span>
      </div>
      <p>
        {t("exportCenter.platformBundle.runwaySummary", {
          buffered: runway.bufferedChapters,
          daily: runway.dailyReleaseChapters,
          days: runway.runwayDays,
          warn: runway.warningThresholdDays,
        })}
      </p>
      {runway.shortfallChapters > 0 ? (
        <p data-testid="platform-bundle-runway-shortfall">
          {t("exportCenter.platformBundle.runwayShortfall", {
            count: runway.shortfallChapters,
          })}
        </p>
      ) : null}
    </div>
  )
}

function ManifestPreviewSection({
  manifest,
  t,
}: {
  readonly manifest: PublishManifest
  readonly t: TFunction
}) {
  const manifestJson = useMemo(() => JSON.stringify(manifest, null, 2), [manifest])
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground flex items-center gap-1.5">
          <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
          {t("exportCenter.platformBundle.manifestTitle")}
        </span>
        <span
          data-testid="platform-bundle-sha256"
          className="font-mono text-[0.6875rem] text-muted-foreground"
        >
          SHA-256: {manifest.bundleSha256.slice(0, 16)}
        </span>
      </div>
      <pre
        data-testid="platform-bundle-manifest-preview"
        className="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[0.6875rem] leading-relaxed text-foreground"
      >
        {manifestJson}
      </pre>
    </div>
  )
}

function PlatformControlsSection({
  profileId,
  publishedChaptersInput,
  dailyReleaseInput,
  warningDaysInput,
  includeDrafts,
  onProfileChange,
  onPublishedChaptersChange,
  onDailyReleaseChange,
  onWarningDaysChange,
  onIncludeDraftsChange,
  t,
}: {
  readonly profileId: PlatformBundleProfileId
  readonly publishedChaptersInput: string
  readonly dailyReleaseInput: string
  readonly warningDaysInput: string
  readonly includeDrafts: boolean
  readonly onProfileChange: (next: PlatformBundleProfileId) => void
  readonly onPublishedChaptersChange: (next: string) => void
  readonly onDailyReleaseChange: (next: string) => void
  readonly onWarningDaysChange: (next: string) => void
  readonly onIncludeDraftsChange: (next: boolean) => void
  readonly t: TFunction
}) {
  const profile = PLATFORM_BUNDLE_PROFILES[profileId]
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4 text-xs">
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-profile" className="text-xs">
            {t("exportCenter.platformBundle.profileLabel")}
          </Label>
          <select
            id="platform-bundle-profile"
            data-testid="platform-bundle-profile-select"
            value={profileId}
            onChange={(e) => onProfileChange(e.target.value as PlatformBundleProfileId)}
            className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground"
          >
            {PROFILE_IDS.map((id) => {
              const p = PLATFORM_BUNDLE_PROFILES[id]
              return (
                <option key={id} value={id}>
                  {t(p.nameKey)}
                </option>
              )
            })}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-published-chapters" className="text-xs">
            {t("exportCenter.platformBundle.publishedChaptersLabel")}
          </Label>
          <input
            id="platform-bundle-published-chapters"
            data-testid="platform-bundle-published-chapters"
            type="number"
            min={0}
            value={publishedChaptersInput}
            onChange={(e) => onPublishedChaptersChange(e.target.value)}
            className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-daily-release" className="text-xs">
            {t("exportCenter.platformBundle.dailyReleaseLabel")}
          </Label>
          <input
            id="platform-bundle-daily-release"
            data-testid="platform-bundle-daily-release"
            type="number"
            min={1}
            max={20}
            value={dailyReleaseInput}
            onChange={(e) => onDailyReleaseChange(e.target.value)}
            className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-warning-days" className="text-xs">
            {t("exportCenter.platformBundle.warningDaysLabel")}
          </Label>
          <input
            id="platform-bundle-warning-days"
            data-testid="platform-bundle-warning-days"
            type="number"
            min={1}
            max={90}
            value={warningDaysInput}
            onChange={(e) => onWarningDaysChange(e.target.value)}
            className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
        <span data-testid="platform-bundle-profile-rules">
          {t("exportCenter.platformBundle.profileSummary", {
            max: profile.maxChaptersPerVolume,
            eol: profile.eol === "\r\n" ? "CRLF" : "LF",
            indent: profile.firstLineIndent
              ? t("exportCenter.platformBundle.indentFullWidth")
              : t("exportCenter.platformBundle.indentNone"),
            bom: profile.includeBom ? "UTF-8 BOM" : t("exportCenter.platformBundle.bomNone"),
          })}
        </span>
        <label className="flex items-center gap-1.5 text-foreground cursor-pointer">
          <input
            type="checkbox"
            data-testid="platform-bundle-include-drafts"
            checked={includeDrafts}
            onChange={(e) => onIncludeDraftsChange(e.target.checked)}
          />
          {t("exportCenter.platformBundle.includeDrafts")}
        </label>
      </div>
    </>
  )
}

function VolumeListSection({
  volumes,
  chapterCount,
  totalWords,
  t,
}: {
  readonly volumes: ReadonlyArray<{
    readonly title: string
    readonly fileName: string
    readonly chapterCount: number
    readonly wordCount: number
    readonly sha256: string
  }>
  readonly chapterCount: number
  readonly totalWords: number
  readonly t: TFunction
}) {
  return (
    <div className="space-y-1 text-xs">
      <div className="font-medium text-foreground">
        {t("exportCenter.platformBundle.volumesHeading", {
          count: volumes.length,
          chapters: chapterCount,
          words: totalWords,
        })}
      </div>
      <ul data-testid="platform-bundle-volume-list" className="space-y-1">
        {volumes.map((vol) => (
          <li
            key={vol.fileName}
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5"
          >
            <span className="font-medium text-foreground">
              {vol.title} · <code className="font-mono text-[0.6875rem]">{vol.fileName}</code>
            </span>
            <span className="text-muted-foreground">
              {t("exportCenter.platformBundle.volumeItemStats", {
                chapters: vol.chapterCount,
                words: vol.wordCount,
                hash: vol.sha256.slice(0, 10),
              })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

interface PlatformBundleExportNotice {
  readonly kind: "success" | "error"
  readonly message: string
}

async function resolvePlatformBundleBaseDir(params: {
  readonly pickDirectory?: () => Promise<string | null>
  readonly projectPath?: string
  readonly defaultFolderName: string
  readonly profileId: PlatformBundleProfileId
}): Promise<string | null> {
  if (params.pickDirectory) {
    return params.pickDirectory()
  }
  if (params.projectPath?.trim()) {
    const cleanRoot = normalizePath(params.projectPath.trim()).replace(/\/+$/, "")
    const cleanFolder = params.defaultFolderName.trim().replace(/^\/+|\/+$/g, "") || "exports"
    return `${cleanRoot}/${cleanFolder}/platform-bundle-${params.profileId}`
  }
  const platformMod = await import("@/lib/platform")
  return platformMod.pickDirectory()
}

function usePlatformBundleExport(params: {
  readonly open: boolean
  readonly projectPath?: string
  readonly defaultFolderName: string
  readonly profileId: PlatformBundleProfileId
  readonly volumes: ReadonlyArray<{ readonly fileName: string; readonly content: string }>
  readonly manifest: PublishManifest
  readonly pickDirectory?: () => Promise<string | null>
  readonly createExportDir: (path: string) => Promise<void>
  readonly writeExportFile: (path: string, contents: string) => Promise<void>
  readonly onExported?: (result: PlatformBundleExportResult) => void
  readonly t: TFunction
}) {
  const {
    open,
    projectPath,
    defaultFolderName,
    profileId,
    volumes,
    manifest,
    pickDirectory,
    createExportDir,
    writeExportFile,
    onExported,
    t,
  } = params
  const [exporting, setExporting] = useState(false)
  const [exportNotice, setExportNotice] = useState<PlatformBundleExportNotice | null>(null)

  useEffect(() => {
    if (!open) setExportNotice(null)
  }, [open])

  async function handleExportBundle() {
    if (exporting || volumes.length === 0) return
    setExporting(true)
    setExportNotice(null)
    try {
      const baseDir = await resolvePlatformBundleBaseDir({
        pickDirectory,
        projectPath,
        defaultFolderName,
        profileId,
      })
      if (!baseDir) return

      const targetDir = normalizePath(baseDir).replace(/\/+$/, "")
      if (!targetDir || hasForbiddenExportSegment(targetDir)) {
        throw new Error(t("exportCenter.platformBundle.invalidExportDir"))
      }

      await createExportDir(targetDir)
      const writtenFiles: string[] = []
      for (const vol of volumes) {
        const volPath = `${targetDir}/${vol.fileName}`
        await writeExportFile(volPath, vol.content)
        writtenFiles.push(volPath)
      }
      const manifestPath = `${targetDir}/publish-manifest.json`
      await writeExportFile(manifestPath, JSON.stringify(manifest, null, 2))
      writtenFiles.push(manifestPath)

      onExported?.({ outputDir: targetDir, writtenFiles, manifestPath, manifest })
      setExportNotice({
        kind: "success",
        message: t("exportCenter.platformBundle.exportSuccess", {
          count: volumes.length,
          path: targetDir,
        }),
      })
    } catch (err) {
      logger.warn("PlatformBundleDialog", "platform bundle export failed", {
        error: toErrorMessage(err),
      })
      setExportNotice({
        kind: "error",
        message: t("exportCenter.platformBundle.exportFailed", {
          message: toErrorMessage(err),
        }),
      })
    } finally {
      setExporting(false)
    }
  }

  return { exporting, exportNotice, setExportNotice, handleExportBundle }
}

function PlatformBundleExportFooter({
  exportNotice,
  exporting,
  hasVolumes,
  onClose,
  onExport,
  t,
}: {
  readonly exportNotice: PlatformBundleExportNotice | null
  readonly exporting: boolean
  readonly hasVolumes: boolean
  readonly onClose: () => void
  readonly onExport: () => void
  readonly t: TFunction
}) {
  return (
    <>
      {exportNotice ? (
        <div
          data-testid={
            exportNotice.kind === "success"
              ? "platform-bundle-export-status"
              : "platform-bundle-export-error"
          }
          className={
            exportNotice.kind === "success"
              ? "rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300"
              : "rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          }
        >
          {exportNotice.message}
        </div>
      ) : null}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          data-testid="platform-bundle-close"
          onClick={onClose}
        >
          {t("exportCenter.platformBundle.close")}
        </Button>
        <Button
          type="button"
          data-testid="platform-bundle-export"
          disabled={exporting || !hasVolumes}
          onClick={onExport}
        >
          <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {exporting
            ? t("exportCenter.platformBundle.exporting")
            : t("exportCenter.platformBundle.exportButton")}
        </Button>
      </DialogFooter>
    </>
  )
}

function usePlatformBundlePlanState(params: {
  readonly chapters: readonly PlatformBundleChapterInput[]
  readonly defaultProfile: PlatformBundleProfileId
  readonly bookTitle?: string
  readonly author?: string
  readonly generatedAt?: string
}) {
  const { chapters, defaultProfile, bookTitle, author, generatedAt } = params
  const detectedPublishedCount = useMemo(
    () => chapters.filter((ch) => ch.isPublished === true).length,
    [chapters],
  )
  const [profileId, setProfileId] = useState<PlatformBundleProfileId>(defaultProfile)
  const [includeDrafts, setIncludeDrafts] = useState(false)
  const [publishedChaptersInput, setPublishedChaptersInput] = useState(
    String(detectedPublishedCount),
  )
  const [dailyReleaseInput, setDailyReleaseInput] = useState(
    String(PLATFORM_BUNDLE_PROFILES[defaultProfile].defaultDailyReleaseChapters),
  )
  const [warningDaysInput, setWarningDaysInput] = useState(
    String(PLATFORM_BUNDLE_PROFILES[defaultProfile].defaultRunwayAlertDays),
  )

  useEffect(() => {
    setPublishedChaptersInput(String(detectedPublishedCount))
  }, [detectedPublishedCount])

  const profile = PLATFORM_BUNDLE_PROFILES[profileId]
  const publishedChapterCount = parseNonNegativeInt(publishedChaptersInput, detectedPublishedCount)
  const dailyReleaseChapters = parsePositiveInt(
    dailyReleaseInput,
    profile.defaultDailyReleaseChapters,
  )
  const warningThresholdDays = parsePositiveInt(warningDaysInput, profile.defaultRunwayAlertDays)

  const plan = useMemo(
    () =>
      buildPlatformBundlePlan({
        chapters,
        profileId,
        bookTitle,
        author,
        includeDrafts,
        publishedChapterCount,
        dailyReleaseChapters,
        warningThresholdDays,
        generatedAt,
      }),
    [
      author,
      bookTitle,
      chapters,
      dailyReleaseChapters,
      generatedAt,
      includeDrafts,
      profileId,
      publishedChapterCount,
      warningThresholdDays,
    ],
  )

  const manifest = useMemo(
    () =>
      buildPublishManifest({
        profileId,
        bookTitle,
        author,
        generatedAt: plan.manifest.generatedAt,
        numberingAudit: plan.numberingAudit,
        artifactSummary: plan.artifactSummary,
        volumes: plan.volumes,
      }),
    [author, bookTitle, plan, profileId],
  )

  function selectProfile(next: PlatformBundleProfileId) {
    setProfileId(next)
    setDailyReleaseInput(String(PLATFORM_BUNDLE_PROFILES[next].defaultDailyReleaseChapters))
    setWarningDaysInput(String(PLATFORM_BUNDLE_PROFILES[next].defaultRunwayAlertDays))
  }

  return {
    profileId,
    includeDrafts,
    setIncludeDrafts,
    publishedChaptersInput,
    setPublishedChaptersInput,
    dailyReleaseInput,
    setDailyReleaseInput,
    warningDaysInput,
    setWarningDaysInput,
    plan,
    manifest,
    selectProfile,
  }
}

export function PlatformBundleDialog({
  open,
  onOpenChange,
  projectPath,
  defaultFolderName = "exports",
  bookTitle,
  author,
  chapters,
  defaultProfile = "zongheng",
  generatedAt,
  pickDirectory,
  createExportDir = createDirectory,
  writeExportFile = writeFileAtomic,
  onExported,
}: PlatformBundleDialogProps) {
  const { t } = useTranslation()
  const {
    profileId,
    includeDrafts,
    setIncludeDrafts,
    publishedChaptersInput,
    setPublishedChaptersInput,
    dailyReleaseInput,
    setDailyReleaseInput,
    warningDaysInput,
    setWarningDaysInput,
    plan,
    manifest,
    selectProfile,
  } = usePlatformBundlePlanState({ chapters, defaultProfile, bookTitle, author, generatedAt })

  const { exporting, exportNotice, setExportNotice, handleExportBundle } = usePlatformBundleExport({
    open,
    projectPath,
    defaultFolderName,
    profileId,
    volumes: plan.volumes,
    manifest,
    pickDirectory,
    createExportDir,
    writeExportFile,
    onExported,
    t,
  })

  function handleProfileChange(next: PlatformBundleProfileId) {
    selectProfile(next)
    setExportNotice(null)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="platform-bundle-dialog"
        className="flex max-h-[85vh] flex-col gap-3 overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Package className="h-4 w-4" aria-hidden="true" />
            {t("exportCenter.platformBundle.title")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("exportCenter.platformBundle.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <PlatformControlsSection
          profileId={profileId}
          publishedChaptersInput={publishedChaptersInput}
          dailyReleaseInput={dailyReleaseInput}
          warningDaysInput={warningDaysInput}
          includeDrafts={includeDrafts}
          onProfileChange={handleProfileChange}
          onPublishedChaptersChange={setPublishedChaptersInput}
          onDailyReleaseChange={setDailyReleaseInput}
          onWarningDaysChange={setWarningDaysInput}
          onIncludeDraftsChange={setIncludeDrafts}
          t={t}
        />

        <NumberingAuditCard
          audit={plan.numberingAudit}
          artifactsRemoved={plan.artifactSummary.totalRemoved}
          t={t}
        />

        <BufferRunwayCard runway={plan.bufferRunway} t={t} />

        <VolumeListSection
          volumes={plan.volumes}
          chapterCount={plan.chapterCount}
          totalWords={plan.totalWords}
          t={t}
        />

        <ManifestPreviewSection manifest={manifest} t={t} />

        <PlatformBundleExportFooter
          exportNotice={exportNotice}
          exporting={exporting}
          hasVolumes={plan.volumes.length > 0}
          onClose={() => onOpenChange(false)}
          onExport={() => void handleExportBundle()}
          t={t}
        />
      </DialogContent>
    </Dialog>
  )
}
