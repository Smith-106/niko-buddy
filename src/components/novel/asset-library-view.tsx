/**
 * asset-library-view.tsx — 资产库可视化（全库守恒 / 健康 / 只读徽标；唯一写操作是显式迁移按钮）。
 *
 * ## 职责
 *   - 展示 `LIBRARY_IDS` 全部库的磁盘快照：条目数 / 守恒状态 / 只读徽标 /
 *     kb-health 违规清单；
 *   - 未生成的库显式「未生成」（诚实空态，绝不造条目）；
 *   - 读取失败的库显式报错原因（fail-loud 展示，不静默降级为 0 条）。
 *
 * ## 边界
 *   - 装载只读（`loadAllAssetLibrarySnapshots`）；不改产物、不手改条目；唯一的写操作是
 *   - 数据源单一：`.novel/asset-library/<libraryId>.json`（生成器产物），
 *     用户显式点击的「迁移角色关系库」（内部走守恒校验，可与既有内容冲突而不覆盖；只读守卫 EB-2）。
 *
 * 中文标签直书（与 kb-health-view / diagnostics-center 同款约定，零新增 i18n 键）。
 *
 * @license MIT © Niko Buddy
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { CheckCircle2, AlertTriangle, ChevronDown, Database, Loader2, Lock, RefreshCw } from "lucide-react"
import { toast } from "@/lib/toast"
import { readFile } from "@/commands/fs"

import { AssetExtractionGapPanel } from "./asset-extraction-gap-panel"
import { AssetLinkagePanel } from "./asset-linkage-panel"
import { migrateRelationshipLibrary } from "@/lib/novel/canon"
import { listBindableNovelCharacters, loadCharacterStates } from "@/lib/novel/character"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { chapterDraftPath } from "@/lib/novel/de-ai"
import { LIBRARY_IDS, auditAssetLinkage, detectAssetExtractionGaps, loadAllAssetLibrarySnapshots } from "@/lib/novel/skills"
import type { CharacterState } from "@/lib/novel/character"
import type {
  AssetLibrarySnapshot,
  AssetLibraryStoreDeps,
  AssetLinkageAuditInput,
  ExtractionGapInput,
  LibraryId,
} from "@/lib/novel/skills"
import { logger, toErrorMessage } from "@/lib/utils"

/** 库名与一句话说明键（与 asset-library 的 LIBRARY_IDS 一一对应）。 */
const LIBRARY_META_KEYS: Record<LibraryId, { labelKey: string; descKey: string }> = {
  genre_base: {
    labelKey: "components.novelA.assetLibraryView.libGenreBaseLabel",
    descKey: "components.novelA.assetLibraryView.libGenreBaseDesc",
  },
  pacing_pattern: {
    labelKey: "components.novelA.assetLibraryView.libPacingPatternLabel",
    descKey: "components.novelA.assetLibraryView.libPacingPatternDesc",
  },
  title_seed: {
    labelKey: "components.novelA.assetLibraryView.libTitleSeedLabel",
    descKey: "components.novelA.assetLibraryView.libTitleSeedDesc",
  },
  world_sample: {
    labelKey: "components.novelA.assetLibraryView.libWorldSampleLabel",
    descKey: "components.novelA.assetLibraryView.libWorldSampleDesc",
  },
  character_archetype: {
    labelKey: "components.novelA.assetLibraryView.libCharacterArchetypeLabel",
    descKey: "components.novelA.assetLibraryView.libCharacterArchetypeDesc",
  },
  relationship_edge: {
    labelKey: "components.novelA.assetLibraryView.libRelationshipEdgeLabel",
    descKey: "components.novelA.assetLibraryView.libRelationshipEdgeDesc",
  },
}

const MIGRATE_STATUS_LABEL_KEY = {
  written: "components.novelA.assetLibraryView.migrateStatusWritten",
  noop: "components.novelA.assetLibraryView.migrateStatusNoop",
  conflict: "components.novelA.assetLibraryView.migrateStatusConflict",
  empty: "components.novelA.assetLibraryView.migrateStatusEmpty",
} as const

interface AssetLibraryCardGridProps {
  readonly rows: readonly AssetLibrarySnapshot[]
}

function AssetLibraryCardGrid({ rows }: AssetLibraryCardGridProps) {
  const { t } = useTranslation()
  return (
    <ul className="grid shrink-0 grid-cols-1 gap-3 md:grid-cols-2 @[1280px]/asset:grid-cols-3" data-testid="asset-library-grid">
      {LIBRARY_IDS.map((libraryId) => {
        const row = rows.find((item) => item.libraryId === libraryId)
        const present = row?.present ?? false
        const conserved = row?.conserved ?? false
        const violationList = row?.health?.violations ?? []
        const error = row?.error
        const meta = LIBRARY_META_KEYS[libraryId]
        return (
          <li
            key={libraryId}
            data-testid={`asset-library-row-${libraryId}`}
            className="soft-card flex flex-col gap-2 p-3.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  {t(meta.labelKey)}
                  <span className="sr-only">{libraryId}</span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{t(meta.descKey)}</p>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                <Lock className="h-3 w-3" aria-hidden="true" />
                {t("components.novelA.assetLibraryView.readOnly")}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {present ? (
                <span
                  data-testid={`asset-library-count-${libraryId}`}
                  className="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary"
                >
                  {t("components.novelA.assetLibraryView.entryCount", { count: row?.entryCount ?? 0 })}
                </span>
              ) : (
                <span
                  data-testid={`asset-library-empty-${libraryId}`}
                  className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground"
                >
                  {t("components.novelA.assetLibraryView.notGenerated")}
                </span>
              )}
              {present && conserved ? (
                <span
                  data-testid={`asset-library-conserved-${libraryId}`}
                  className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-success-foreground"
                >
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  {t("components.novelA.assetLibraryView.conservedPass")}
                </span>
              ) : null}
              {present && !conserved ? (
                <span
                  data-testid={`asset-library-drift-${libraryId}`}
                  className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-destructive"
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {t("components.novelA.assetLibraryView.conservedDrift")}
                </span>
              ) : null}
            </div>

            {error ? (
              <p
                role="alert"
                data-testid={`asset-library-error-${libraryId}`}
                className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive"
              >
                {t("components.novelA.assetLibraryView.readFailed", { error })}
              </p>
            ) : null}
            {violationList.length > 0 ? (
              <ul
                data-testid={`asset-library-violations-${libraryId}`}
                className="list-disc space-y-0.5 pl-5 text-xs text-warning-foreground"
              >
                {violationList.map((violation) => (
                  <li key={violation}>{violation}</li>
                ))}
              </ul>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

interface AssetDiagnosticsAccordionProps {
  readonly linkageInput: AssetLinkageAuditInput
  readonly extractionInput: ExtractionGapInput
}

function AssetDiagnosticsAccordion({ linkageInput, extractionInput }: AssetDiagnosticsAccordionProps) {
  const { t } = useTranslation()
  const linkageResult = useMemo(() => auditAssetLinkage(linkageInput), [linkageInput])
  const extractionProjection = useMemo(() => detectAssetExtractionGaps(extractionInput), [extractionInput])
  const issueCount = linkageResult.conflicts.length + extractionProjection.gaps.length
  const [open, setOpen] = useState(issueCount > 0)

  useEffect(() => {
    if (issueCount > 0) setOpen(true)
  }, [issueCount])

  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      data-testid="asset-library-diagnostics"
      className="soft-card shrink-0 overflow-hidden"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/40">
        <span className="flex items-center gap-2">
          <span>{t("components.novelA.assetLibraryView.diagnosticsTitle")}</span>
          {issueCount > 0 ? (
            <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning-foreground">
              {t("components.novelA.assetLibraryView.diagnosticsIssuesFound", { count: issueCount })}
            </span>
          ) : (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
              {t("components.novelA.assetLibraryView.diagnosticsNoIssues")}
            </span>
          )}
        </span>
        <ChevronDown
          className={`h-4 w-4 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-3 border-t border-border/60 p-3.5">
        <AssetLinkagePanel result={linkageResult} />
        <AssetExtractionGapPanel projection={extractionProjection} />
      </div>
    </details>
  )
}

export interface AssetLibraryViewProps {
  readonly projectPath: string
  /** 显式注入快照（测试/预览优先，跳过磁盘装载）。 */
  readonly snapshots?: readonly AssetLibrarySnapshot[]
  /** 注入迁移实现（测试可替换）；默认走 Wave 3B 的关系库迁移。 */
  readonly migrateRelationships?: (projectPath: string) => Promise<{
    status: "written" | "noop" | "conflict" | "empty"
    entryCount: number
  }>
  /** 磁盘装载 deps 注入（jsdom 测试）。 */
  readonly deps?: AssetLibraryStoreDeps
}

export function AssetLibraryView({ projectPath, snapshots, deps, migrateRelationships }: AssetLibraryViewProps) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<readonly AssetLibrarySnapshot[] | null>(snapshots ?? null)
  const [loading, setLoading] = useState(snapshots === undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    if (snapshots !== undefined) {
      setLoaded(snapshots)
      setLoadError(null)
      setLoading(false)
      return
    }
    if (!projectPath) {
      setLoaded([])
      setLoadError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void (async () => {
      try {
        const result = await loadAllAssetLibrarySnapshots(projectPath, deps)
        if (!cancelled) setLoaded(result)
      } catch (err) {
        const message = toErrorMessage(err)
        logger.warn("AssetLibraryView", "loadAllAssetLibrarySnapshots failed", { error: message })
        if (!cancelled) {
          setLoaded([])
          setLoadError(message)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [projectPath, snapshots, deps, reloadTick])

  // 角色状态（联动比对左侧真源）：未装载前保持 null，让审计报不适用而不是判漂移。
  const [characters, setCharacters] = useState<readonly CharacterState[] | null>(null)
  useEffect(() => {
    if (!projectPath) {
      setCharacters(null)
      return
    }
    let cancelled = false
    void loadCharacterStates(projectPath)
      .then((store) => {
        if (!cancelled) setCharacters(store?.characters ?? [])
      })
      .catch((err) => {
        logger.warn("AssetLibraryView", "loadCharacterStates failed", { error: toErrorMessage(err) })
        if (!cancelled) setCharacters(null)
      })
    return () => { cancelled = true }
  }, [projectPath])

  // 提取缺口（续写/拆书）：需要当前章正文 + wiki 人物实体名。
  const [extraction, setExtraction] = useState<{
    chapterNumber: number | null
    chapterText: string
    wikiCharacterNames: readonly string[]
    wikiLoaded: boolean
  }>({ chapterNumber: null, chapterText: "", wikiCharacterNames: [], wikiLoaded: false })
  useEffect(() => {
    if (!projectPath) {
      setExtraction({ chapterNumber: null, chapterText: "", wikiCharacterNames: [], wikiLoaded: false })
      return
    }
    let cancelled = false
    void (async () => {
      const status = await loadNovelSessionStatus(projectPath).catch((err) => {
        logger.warn("AssetLibraryView", "loadNovelSessionStatus failed", { error: toErrorMessage(err) })
        return null
      })
      const raw = status?.current_task?.chapter_number
      const chapterNumber = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null
      const chapterText =
        chapterNumber === null
          ? ""
          : await readFile(chapterDraftPath(projectPath, chapterNumber)).catch((err) => {
              logger.warn("AssetLibraryView", "read chapter draft failed", { chapterNumber, error: toErrorMessage(err) })
              return ""
            })
      const wikiCharacterNames = await listBindableNovelCharacters(projectPath).catch((err) => {
        logger.warn("AssetLibraryView", "listBindableNovelCharacters failed", { error: toErrorMessage(err) })
        return null
      })
      if (cancelled) return
      setExtraction({
        chapterNumber,
        chapterText,
        wikiCharacterNames: wikiCharacterNames ?? [],
        wikiLoaded: wikiCharacterNames !== null,
      })
    })()
    return () => { cancelled = true }
  }, [projectPath])

  const [migrateState, setMigrateState] = useState<{
    status: "written" | "noop" | "conflict" | "empty"
    entryCount: number
  } | null>(null)
  const [migrateError, setMigrateError] = useState<string | null>(null)
  const [migrating, setMigrating] = useState(false)

  const runMigrate = useCallback(() => {
    setMigrating(true)
    setMigrateError(null)
    void (migrateRelationships ?? ((path: string) => migrateRelationshipLibrary(path)))(projectPath)
      .then((result) => {
        setMigrateState(result)
        if (result.status === "written") {
          void loadAllAssetLibrarySnapshots(projectPath, deps).then((next) => setLoaded(next))
        }
      })
      .catch((err) => {
        const message = toErrorMessage(err)
        logger.warn("AssetLibraryView", "migrateRelationshipLibrary failed", { error: message })
        setMigrateState(null)
        setMigrateError(message)
        toast.error(t("components.novelA.assetLibraryView.migrateToastFailed", { message }))
      })
      .finally(() => setMigrating(false))
  }, [deps, migrateRelationships, projectPath, t])

  const rows = loaded ?? []
  const generated = rows.filter((row) => row.present)
  const violations = rows.reduce((sum, row) => sum + (row.health?.violations.length ?? 0), 0)
  const relationshipRow = rows.find((row) => row.libraryId === "relationship_edge")
  const relationshipArtifactDigest =
    relationshipRow?.present && relationshipRow.contentHash
      ? { contentHash: relationshipRow.contentHash, entryCount: relationshipRow.entryCount }
      : null

  return (
    <section data-testid="asset-library-view" className="@container/asset subtle-scroll flex h-full w-full min-h-0 flex-col gap-4 overflow-y-auto p-4 sm:p-6">
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-1">
          <h1 className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <Database className="h-4 w-4 text-primary" aria-hidden="true" />
            {t("components.novelA.assetLibraryView.title")}
          </h1>
          <p className="text-xs text-muted-foreground">
            {t("components.novelA.assetLibraryView.description")}
            <span className="sr-only">.novel/asset-library</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="asset-library-summary"
            className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground"
          >
            {t("components.novelA.assetLibraryView.summaryBadge", {
              generated: generated.length,
              total: LIBRARY_IDS.length,
              violations,
            })}
          </span>
          <button
            type="button"
            data-testid="asset-library-migrate-relationships"
            onClick={runMigrate}
            disabled={migrating}
            aria-busy={migrating}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            {migrating ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            {migrating ? t("components.novelA.assetLibraryView.migrating") : t("components.novelA.assetLibraryView.migrateBtn")}
            <span className="sr-only">relationship_edge</span>
          </button>
        </div>
      </header>

      {migrateState ? (
        <div role="status" data-testid="asset-library-migrate-status" className="shrink-0 rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t("components.novelA.assetLibraryView.migrateResult", {
            status: t(MIGRATE_STATUS_LABEL_KEY[migrateState.status]),
            count: migrateState.entryCount,
          })}
          <span className="sr-only">{migrateState.status}</span>
          {migrateState.status === "conflict" ? t("components.novelA.assetLibraryView.migrateConflictSuffix") : ""}
        </div>
      ) : null}

      {migrateError ? (
        <div role="alert" data-testid="asset-library-migrate-error" className="flex shrink-0 items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("components.novelA.assetLibraryView.migrateErrorBanner", { error: migrateError })}</span>
        </div>
      ) : null}

      {loadError ? (
        <div role="alert" data-testid="asset-library-load-error" className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t("components.novelA.assetLibraryView.loadErrorBanner", { error: loadError })}</span>
          </span>
          <button
            type="button"
            onClick={() => setReloadTick((n) => n + 1)}
            className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {t("components.novelA.assetLibraryView.reloadBtn")}
          </button>
        </div>
      ) : null}

      {loading ? (
        <p data-testid="asset-library-loading" className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {t("components.novelA.assetLibraryView.loading")}
        </p>
      ) : (
        <AssetLibraryCardGrid rows={rows} />
      )}

      <AssetDiagnosticsAccordion
        linkageInput={{
          characters: characters ?? [],
          charactersLoaded: characters !== null,
          relationshipArtifact: relationshipArtifactDigest,
          snapshotRelationLines: undefined,
        }}
        extractionInput={{
          chapterNumber: extraction.chapterNumber,
          chapterText: extraction.chapterText,
          characters: characters ?? [],
          charactersLoaded: characters !== null,
          wikiCharacterNames: extraction.wikiCharacterNames,
          wikiLoaded: extraction.wikiLoaded,
        }}
      />
    </section>
  )
}
