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

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { AlertTriangle, CheckCircle2, FileCode2, Package, ShieldAlert } from "lucide-react"
import {
  PLATFORM_BUNDLE_PROFILES,
  buildPlatformBundlePlan,
  buildPublishManifest,
  computeBufferRunwayDays,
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

export interface PlatformBundleDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly bookTitle?: string
  readonly author?: string
  readonly chapters: readonly PlatformBundleChapterInput[]
  readonly defaultProfile?: PlatformBundleProfileId
  readonly generatedAt?: string
}

function parsePositiveInt(raw: string, fallback: number): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 1 ? n : fallback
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
          {t("exportCenter.platformBundle.numberingTitle", { defaultValue: "章号连续性体检" })}
        </span>
        <span className="text-muted-foreground">
          {t("exportCenter.platformBundle.artifactsCleaned", {
            defaultValue: "已清零污符号 {{count}} 处",
            count: artifactsRemoved,
          })}
        </span>
      </div>
      {audit.isContiguous ? (
        <p data-testid="platform-bundle-numbering-ok" className="text-emerald-700 dark:text-emerald-400">
          {t("exportCenter.platformBundle.numberingContiguous", {
            defaultValue: "章号连续无断号（共 {{count}} 章）",
            count: audit.totalChapters,
          })}
        </p>
      ) : (
        <div data-testid="platform-bundle-numbering-warnings" className="space-y-1 text-amber-700 dark:text-amber-400">
          {audit.missingNumbers.length > 0 ? (
            <p data-testid="platform-bundle-missing-chapters">
              {t("exportCenter.platformBundle.missingChapters", {
                defaultValue: "缺失章号：第 {{list}} 章",
                list: audit.missingNumbers.join("、"),
              })}
            </p>
          ) : null}
          {audit.duplicateNumbers.length > 0 ? (
            <p data-testid="platform-bundle-duplicate-chapters">
              {t("exportCenter.platformBundle.duplicateChapters", {
                defaultValue: "重复章号：第 {{list}} 章",
                list: audit.duplicateNumbers.join("、"),
              })}
            </p>
          ) : null}
          {audit.unnumberedTitles.length > 0 ? (
            <p data-testid="platform-bundle-unnumbered-chapters">
              {t("exportCenter.platformBundle.unnumberedChapters", {
                defaultValue: "未编号章节：{{list}}",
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
          {t("exportCenter.platformBundle.runwayTitle", { defaultValue: "存稿跑道预警" })}
        </span>
        <span data-testid="platform-bundle-runway-days" className="font-semibold">
          {t("exportCenter.platformBundle.runwayDaysValue", {
            defaultValue: "{{days}} 天",
            days: runway.runwayDays,
          })}
        </span>
      </div>
      <p>
        {t("exportCenter.platformBundle.runwaySummary", {
          defaultValue: "当前可发 {{buffered}} 章，按日更 {{daily}} 章可支撑 {{days}} 天（警戒线 {{warn}} 天）",
          buffered: runway.bufferedChapters,
          daily: runway.dailyReleaseChapters,
          days: runway.runwayDays,
          warn: runway.warningThresholdDays,
        })}
      </p>
      {runway.shortfallChapters > 0 ? (
        <p data-testid="platform-bundle-runway-shortfall">
          {t("exportCenter.platformBundle.runwayShortfall", {
            defaultValue: "距安全存稿线还差 {{count}} 章",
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
          {t("exportCenter.platformBundle.manifestTitle", {
            defaultValue: "只读 publish-manifest.json 预览",
          })}
        </span>
        <span
          data-testid="platform-bundle-sha256"
          className="font-mono text-[11px] text-muted-foreground"
        >
          SHA-256: {manifest.bundleSha256.slice(0, 16)}
        </span>
      </div>
      <pre
        data-testid="platform-bundle-manifest-preview"
        className="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
      >
        {manifestJson}
      </pre>
    </div>
  )
}

function PlatformControlsSection({
  profileId,
  dailyReleaseInput,
  warningDaysInput,
  includeDrafts,
  onProfileChange,
  onDailyReleaseChange,
  onWarningDaysChange,
  onIncludeDraftsChange,
  t,
}: {
  readonly profileId: PlatformBundleProfileId
  readonly dailyReleaseInput: string
  readonly warningDaysInput: string
  readonly includeDrafts: boolean
  readonly onProfileChange: (next: PlatformBundleProfileId) => void
  readonly onDailyReleaseChange: (next: string) => void
  readonly onWarningDaysChange: (next: string) => void
  readonly onIncludeDraftsChange: (next: boolean) => void
  readonly t: TFunction
}) {
  const profile = PLATFORM_BUNDLE_PROFILES[profileId]
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-profile" className="text-xs">
            {t("exportCenter.platformBundle.profileLabel", { defaultValue: "目标平台 Profile" })}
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
                  {t(p.nameKey, { defaultValue: p.fallbackName })}
                </option>
              )
            })}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="platform-bundle-daily-release" className="text-xs">
            {t("exportCenter.platformBundle.dailyReleaseLabel", { defaultValue: "日更章数" })}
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
            {t("exportCenter.platformBundle.warningDaysLabel", { defaultValue: "跑道预警天数" })}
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
            defaultValue: "每卷上限 {{max}} 章 · {{eol}} · {{indent}} · {{bom}}",
            max: profile.maxChaptersPerVolume,
            eol: profile.eol === "\r\n" ? "CRLF" : "LF",
            indent: profile.firstLineIndent ? "首行全角缩进" : "无段首缩进",
            bom: profile.includeBom ? "UTF-8 BOM" : "无 BOM",
          })}
        </span>
        <label className="flex items-center gap-1.5 text-foreground cursor-pointer">
          <input
            type="checkbox"
            data-testid="platform-bundle-include-drafts"
            checked={includeDrafts}
            onChange={(e) => onIncludeDraftsChange(e.target.checked)}
          />
          {t("exportCenter.platformBundle.includeDrafts", { defaultValue: "包含非终稿草稿" })}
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
          defaultValue: "分卷规划（共 {{count}} 卷，{{chapters}} 章，{{words}} 字）",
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
              {vol.title} · <code className="font-mono text-[11px]">{vol.fileName}</code>
            </span>
            <span className="text-muted-foreground">
              {vol.chapterCount} 章 / {vol.wordCount} 字 / {vol.sha256.slice(0, 10)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function PlatformBundleDialog({
  open,
  onOpenChange,
  bookTitle,
  author,
  chapters,
  defaultProfile = "zongheng",
  generatedAt,
}: PlatformBundleDialogProps) {
  const { t } = useTranslation()
  const [profileId, setProfileId] = useState<PlatformBundleProfileId>(defaultProfile)
  const [includeDrafts, setIncludeDrafts] = useState(false)
  const [dailyReleaseInput, setDailyReleaseInput] = useState(
    String(PLATFORM_BUNDLE_PROFILES[defaultProfile].defaultDailyReleaseChapters),
  )
  const [warningDaysInput, setWarningDaysInput] = useState(
    String(PLATFORM_BUNDLE_PROFILES[defaultProfile].defaultRunwayAlertDays),
  )

  const profile = PLATFORM_BUNDLE_PROFILES[profileId]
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
        dailyReleaseChapters,
        warningThresholdDays,
        generatedAt,
      }),
    [author, bookTitle, chapters, dailyReleaseChapters, generatedAt, includeDrafts, profileId, warningThresholdDays],
  )

  const runway = useMemo(
    () =>
      computeBufferRunwayDays({
        bufferedChapters: plan.chapterCount,
        dailyReleaseChapters,
        warningThresholdDays,
      }),
    [dailyReleaseChapters, plan.chapterCount, warningThresholdDays],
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

  function handleProfileChange(next: PlatformBundleProfileId) {
    setProfileId(next)
    setDailyReleaseInput(String(PLATFORM_BUNDLE_PROFILES[next].defaultDailyReleaseChapters))
    setWarningDaysInput(String(PLATFORM_BUNDLE_PROFILES[next].defaultRunwayAlertDays))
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
            {t("exportCenter.platformBundle.title", { defaultValue: "多平台分卷打包与发布体检" })}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("exportCenter.platformBundle.subtitle", {
              defaultValue: "纯本地只读预览：执行平台规则清零、章号体检、存稿跑道预警与 publish-manifest.json 摘要。",
            })}
          </DialogDescription>
        </DialogHeader>

        <PlatformControlsSection
          profileId={profileId}
          dailyReleaseInput={dailyReleaseInput}
          warningDaysInput={warningDaysInput}
          includeDrafts={includeDrafts}
          onProfileChange={handleProfileChange}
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

        <BufferRunwayCard runway={runway} t={t} />

        <VolumeListSection
          volumes={plan.volumes}
          chapterCount={plan.chapterCount}
          totalWords={plan.totalWords}
          t={t}
        />

        <ManifestPreviewSection manifest={manifest} t={t} />

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            data-testid="platform-bundle-close"
            onClick={() => onOpenChange(false)}
          >
            {t("exportCenter.platformBundle.close", { defaultValue: "关闭" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
