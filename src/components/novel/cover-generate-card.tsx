import { useCallback, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { Image, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { buildCoverImageTask, runCoverImageGeneration } from "@/lib/novel/export-kit"
import { appendRunEventsToStore, createFsRunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { saveGenerationHistoryEntry } from "@/lib/novel/review"
import { computePromptTemplateHash } from "@/lib/novel/skills"
import { VISUAL_APPLIES_TO, assertVisualAppliesTo, buildVisualLineage, visualLineageEvents, visualLineageEvidenceRefs } from "@/lib/novel/tools"
import type { BookCoverMeta, CoverAspect, CoverImagePort } from "@/lib/novel/export-kit"
import type { RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import type { PromptArtifact } from "@/lib/novel/skills"
import type { VisualAssetLineage } from "@/lib/novel/tools"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

/**
 * CoverGenerateCard — 封面生成卡（65 号共识 G2 挂载：形态轴 F5 消费侧）。
 *
 * 边界：`CoverImagePort` props 注入（生产适配器由调用方组装，零 llm-client）；
 * 幂等 skip——目标已存在直接报 skipped；M3 生产接线——生成成功记
 * `snapshot-cover` run（快照元数据不含正文），并校验视觉面提示词工件
 * （assertVisualAppliesTo）与落账视觉血缘事件（visualLineageEvents）。
 */
export interface CoverGenerateCardProps {
  port?: CoverImagePort
  meta?: BookCoverMeta
  aspect?: CoverAspect
  /** 封面 prompt 文本（由已接线的 cover-brief 产出）。 */
  promptOverride?: string
  /** 视觉提示词工件（appliesTo 必须为 module:visual，由 assertVisualAppliesTo 校验）。 */
  promptArtifact?: PromptArtifact
  /** 提示词工件 ID（未传 promptArtifact 时生效；默认 cover-brief）。 */
  promptArtifactId?: string
  /** 提示词工件版本（未传 promptArtifact 时生效；默认 v1）。 */
  promptArtifactVersion?: string
  /** 来源条目血缘（未传或为空时回退 meta.keyImagery / 书名锚点）。 */
  sourceEntryIds?: readonly string[]
  /** 运行事件账本 deps（默认 Tauri fs；单测可注入内存 deps）。 */
  ledgerDeps?: RunEventLedgerStoreDeps
  /** 时间戳注入（零时钟测试）。 */
  now?: () => Date
}

export function CoverGenerateCard({
  port,
  meta,
  aspect = "portrait",
  promptOverride,
  promptArtifact,
  promptArtifactId,
  promptArtifactVersion,
  sourceEntryIds,
  ledgerDeps,
  now,
}: CoverGenerateCardProps) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [lastLineage, setLastLineage] = useState<VisualAssetLineage | null>(null)

  const run = useCallback(async () => {
    const activeMeta = meta!
    const activePort = port!
    const activeProjectPath = projectPath!
    setRunning(true)
    setNotice(null)
    setLastLineage(null)
    try {
      const task = buildCoverImageTask(activeMeta, {
        subject: activeMeta.protagonistBrief || activeMeta.keyImagery.join("、") || activeMeta.title,
        composition: t("components.novelB.coverGenerateCard.defaultComposition"),
        palette: t("components.novelB.coverGenerateCard.defaultPalette"),
        moodKeywords: [activeMeta.tone],
        titlePlacement: "center",
        constraints: [t("components.novelB.coverGenerateCard.defaultConstraint")],
      }, aspect)
      if (promptOverride) task.prompt = promptOverride
      const resolvedArtifact: PromptArtifact = promptArtifact ?? {
        artifactId: promptArtifactId ?? "cover-brief",
        version: promptArtifactVersion ?? "v1",
        template: task.prompt,
        vars: [],
        appliesTo: VISUAL_APPLIES_TO,
        contentHash: computePromptTemplateHash(task.prompt),
        testRefs: [],
      }
      assertVisualAppliesTo(resolvedArtifact)
      const result = await runCoverImageGeneration(activePort, activeProjectPath, task)
      if (result.ok && result.reason !== "skipped") {
        // M3 生产接线：snapshot-cover run（Draft-first：产物已在 .novel/covers/ pending 区）；幂等 skipped 不重复记历史
        await saveGenerationHistoryEntry(normalizePath(activeProjectPath), {
          kind: "snapshot-cover",
          title: `cover-${task.fileName}`,
          results: [],
          snapshotMeta: { shape: "cover", artifactRef: `.novel/covers/${task.fileName}`, summary: result.message },
        })
        if (result.reason === "generated") {
          try {
            const normalizedEntries: string[] = []
            for (const raw of sourceEntryIds ?? activeMeta.keyImagery) {
              const trimmed = raw.trim().slice(0, 128)
              if (trimmed.length > 0) normalizedEntries.push(trimmed)
            }
            const resolvedEntries =
              normalizedEntries.length > 0
                ? normalizedEntries
                : [`cover-meta:${(activeMeta.title.trim() || "untitled").slice(0, 110)}`]
            const lineages = buildVisualLineage({
              lineages: [
                {
                  assetId: task.fileName.slice(0, 128),
                  promptArtifactId: resolvedArtifact.artifactId.slice(0, 128),
                  promptArtifactVersion: resolvedArtifact.version.slice(0, 32),
                  sourceEntryIds: resolvedEntries,
                },
              ],
            })
            const events = visualLineageEvents({
              lineages,
              ts: (now ? now() : new Date()).toISOString(),
            })
            await appendRunEventsToStore(
              ledgerDeps ?? createFsRunEventLedgerStoreDeps(),
              normalizePath(activeProjectPath),
              events,
            )
            setLastLineage(lineages[0])
          } catch (ledgerErr) {
            // 视觉血缘构造与落账均为非致命：封面产物与历史记录已落盘，仅记录告警不阻断交付
            logger.warn("CoverGenerateCard", "visual lineage ledger append failed (non-fatal)", {
              error: toErrorMessage(ledgerErr),
            })
          }
        }
      }
      setNotice(`${result.reason ?? "done"}：${result.message ?? ""}`)
    } catch (err) {
      setNotice(`${t("novel.coverGen.failed") ?? i18n.t("novel.coverGen.failed")}：${toErrorMessage(err)}`)
    } finally {
      setRunning(false)
    }
  }, [
    port,
    projectPath,
    meta,
    aspect,
    promptOverride,
    promptArtifact,
    promptArtifactId,
    promptArtifactVersion,
    sourceEntryIds,
    ledgerDeps,
    now,
    t,
  ])

  return (
    <div className="cover-generate-card space-y-2" data-testid="cover-generate-card">
      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
      {lastLineage && (
        <p className="text-xs text-muted-foreground" data-testid="cover-visual-lineage">
          {visualLineageEvidenceRefs(lastLineage).join(" · ")}
        </p>
      )}
      {!port && <p className="text-xs text-warning-foreground">{t("novel.coverGen.noPort") ?? i18n.t("novel.coverGen.noPort")}</p>}
      <Button size="sm" onClick={run} disabled={!port || !projectPath || !meta || running}>
        {running ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Image className="mr-1 h-3 w-3" />}
        {t("novel.coverGen.generate") ?? i18n.t("novel.coverGen.generate")}
      </Button>
    </div>
  )
}
