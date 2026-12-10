import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { LayoutGrid, Move, Plus } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { listSnapshots, loadSnapshot, findChapterFileByNumber, getNextChapterNumber, invalidateChapterCache, extractChapterNumber } from "@/lib/novel/chapter"
import { loadEmotionalArcs } from "@/lib/novel/character"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { createDirectory, deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  CorkboardDndCanvas,
  defaultCanvasPosition,
  type CorkboardCard,
  type CorkboardCardPosition,
  type CorkboardReorderDraft,
  type CorkboardViewMode,
} from "./corkboard-dnd-canvas"

/**
 * CorkboardView — 场景卡片墙（F-010 + MOD-12 @dnd-kit 排序网格与 2D 画布）。
 *
 * 数据真源复用（不建第二份真源）：卡片从 `.novel/snapshots` 与 `wiki/chapters` 只读派生；
 * 拖拽排序/2D 坐标仅生成 Draft-first 草案，显式应用后落盘 `.niko-buddy/corkboard-draft.json`，
 * 严禁静默覆写正式正文章节，严禁写入 `.novel/`。
 */

export type { CorkboardCard, CorkboardCardPosition, CorkboardReorderDraft, CorkboardViewMode }

const CORKBOARD_DRAFT_FILE = ".niko-buddy/corkboard-draft.json"
const MAX_CARD_EMOTIONS = 3

/** 与 knowledge-tree 相同的 chapter_number frontmatter 约定（容忍带引号标量）。 */
function extractChapterNumberFromFrontmatter(content: string): number | null {
  const match = content.match(/^chapter_number:\s*['"]?(\d+)['"]?\s*$/m)
  if (!match?.[1]) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/** 提取 chapter frontmatter title（缺省回退 undefined 由渲染层补「第 N 章」）。 */
function extractChapterTitleFromFrontmatter(content: string): string | undefined {
  const match = content.match(/^title:\s*["']?(.+?)["']?\s*$/m)
  return match?.[1]?.trim() || undefined
}

/** wiki/chapters 文件 → {chapterNumber,title} 列表（无 snapshot 的 draft 也计入）。 */
async function listChapterFileCards(projectPath: string): Promise<Array<{ chapterNumber: number; title?: string }>> {
  const out: Array<{ chapterNumber: number; title?: string }> = []
  try {
    const files = await listDirectory(`${projectPath}/wiki/chapters`)
    await Promise.all(
      files
        .filter((f) => !f.is_dir && f.name.endsWith(".md"))
        .map(async (f) => {
          try {
            const content = await readFile(f.path)
            const num = extractChapterNumberFromFrontmatter(content) ?? extractChapterNumber(f.name.replace(/\.md$/, ""))
            if (num === null) return
            out.push({ chapterNumber: num, title: extractChapterTitleFromFrontmatter(content) })
          } catch (err) {
            logger.warn("CorkboardView", "listChapterFileCards readFile failed", { path: f.path, error: toErrorMessage(err) })
          }
        }),
    )
  } catch (err) {
    logger.warn("CorkboardView", "listChapterFileCards listDirectory failed", { projectPath, error: toErrorMessage(err) })
  }
  return out
}

/** 从 wiki/chapters 章节文件计字数；目录缺失或单文件失败均优雅降级。 */
async function loadChapterWordCounts(projectPath: string): Promise<Map<number, number>> {
  const counts = new Map<number, number>()
  try {
    const files = await listDirectory(`${projectPath}/wiki/chapters`)
    await Promise.all(
      files
        .filter((f) => !f.is_dir && f.name.endsWith(".md"))
        .map(async (f) => {
          try {
            const content = await readFile(f.path)
            const num = extractChapterNumberFromFrontmatter(content)
            if (num !== null && !counts.has(num)) counts.set(num, countChapterBodyWords(content))
          } catch (err) {
            logger.warn("CorkboardView", "loadChapterWordCounts readFile failed", { path: f.path, error: toErrorMessage(err) })
          }
        }),
    )
  } catch (err) {
    logger.warn("CorkboardView", "loadChapterWordCounts listDirectory failed", { projectPath, error: toErrorMessage(err) })
  }
  return counts
}

/** 情绪投影 → 章节 → 去重情绪标签列表。 */
async function loadEmotionsByChapter(projectPath: string): Promise<Map<number, string[]>> {
  const byChapter = new Map<number, string[]>()
  // ISS-20260709-051: 每章情绪判重改 Set O(1)（改前 list.includes 线性扫描 O(n²)）。
  const seenByChapter = new Map<number, Set<string>>()
  try {
    const arcs = await loadEmotionalArcs(projectPath)
    for (const beat of arcs.beats) {
      const emotion = beat.emotion.trim()
      if (!emotion) continue
      const list = byChapter.get(beat.chapterNumber) ?? []
      let seen = seenByChapter.get(beat.chapterNumber)
      if (!seen) {
        seen = new Set(list)
        seenByChapter.set(beat.chapterNumber, seen)
      }
      if (!seen.has(emotion)) {
        seen.add(emotion)
        list.push(emotion)
      }
      byChapter.set(beat.chapterNumber, list)
    }
  } catch (err) {
    logger.warn("CorkboardView", "loadEmotionsByChapter failed", { projectPath, error: toErrorMessage(err) })
  }
  return byChapter
}

/** 从 snapshots + wiki/chapters 文件派生场景卡片（正文章节，排除 outline 负号快照）。
 * 快照源覆盖已 ingest 章节；wiki/chapters 文件源补充未 ingest 的 draft 章节，
 * 保证每章都有卡片（从而可打开/删除），草稿章 summary 为空、wordCount 照常。 */
export async function loadCorkboardCards(projectPath: string): Promise<CorkboardCard[]> {
  const numbers = (await listSnapshots(projectPath)).filter((n) => n > 0)

  const [snapshots, wordCounts, emotionsByChapter, fileCards] = await Promise.all([
    Promise.all(numbers.map((n) => loadSnapshot(projectPath, n))),
    loadChapterWordCounts(projectPath),
    loadEmotionsByChapter(projectPath),
    listChapterFileCards(projectPath),
  ])

  const cards = new Map<number, CorkboardCard>()
  // 快照卡片（有 summary/emotions）优先
  snapshots.forEach((snapshot, i) => {
    if (!snapshot) return
    const chapterNumber = numbers[i]
    cards.set(chapterNumber, {
      chapterNumber,
      title: snapshot.chapterTitle || undefined,
      summary: snapshot.summary,
      wordCount: wordCounts.get(chapterNumber),
      emotions: (emotionsByChapter.get(chapterNumber) ?? []).slice(0, MAX_CARD_EMOTIONS),
    })
  })
  // 文件卡片补无快照章节（draft 未 ingest）
  for (const fc of fileCards) {
    if (cards.has(fc.chapterNumber)) continue
    cards.set(fc.chapterNumber, {
      chapterNumber: fc.chapterNumber,
      title: fc.title,
      summary: "",
      wordCount: wordCounts.get(fc.chapterNumber),
      emotions: (emotionsByChapter.get(fc.chapterNumber) ?? []).slice(0, MAX_CARD_EMOTIONS),
    })
  }
  return [...cards.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
}

async function loadCorkboardDraft(projectPath: string): Promise<CorkboardReorderDraft | null> {
  try {
    const raw = await readFile(`${projectPath}/${CORKBOARD_DRAFT_FILE}`)
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw) as Partial<CorkboardReorderDraft>
    if (
      parsed.version !== 1 ||
      !Array.isArray(parsed.draftOrder) ||
      !Array.isArray(parsed.originalOrder) ||
      typeof parsed.positions !== "object" ||
      parsed.positions === null
    ) {
      return null
    }
    return parsed as CorkboardReorderDraft
  } catch (err) {
    logger.warn("CorkboardView", "loadCorkboardDraft failed", { projectPath, error: toErrorMessage(err) }); return null
  }
}

async function saveCorkboardDraft(projectPath: string, draft: CorkboardReorderDraft): Promise<void> {
  try {
    await createDirectory(`${projectPath}/.niko-buddy`)
  } catch (err) {
    logger.warn("CorkboardView", "saveCorkboardDraft createDirectory failed", { projectPath, error: toErrorMessage(err) })
  }
  await writeFileAtomic(`${projectPath}/${CORKBOARD_DRAFT_FILE}`, JSON.stringify(draft, null, 2))
}

function buildPositionsMap(cards: readonly CorkboardCard[], prev?: Readonly<Record<number, CorkboardCardPosition>>): Record<number, CorkboardCardPosition> {
  const out: Record<number, CorkboardCardPosition> = {}
  cards.forEach((c, idx) => {
    out[c.chapterNumber] = prev?.[c.chapterNumber] ?? defaultCanvasPosition(idx)
  })
  return out
}

function CorkboardToolbarHeader({
  viewMode,
  busyChapter,
  notice,
  onSetViewMode,
  onCreateScene,
}: {
  viewMode: CorkboardViewMode
  busyChapter: number | null
  notice: string | null
  onSetViewMode: (mode: CorkboardViewMode) => void
  onCreateScene: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="border-b px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <LayoutGrid className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">{t("novel.corkboard.title")}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center rounded border bg-muted/40 p-0.5 text-xs">
            <button type="button" data-testid="corkboard-mode-grid" onClick={() => onSetViewMode("grid")} className={`flex items-center gap-1 rounded px-2 py-0.5 ${viewMode === "grid" ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground"}`}>
              <LayoutGrid className="h-3 w-3" />
              {t("novel.corkboard.modeGrid", { defaultValue: "排序网格" })}
            </button>
            <button type="button" data-testid="corkboard-mode-canvas" onClick={() => onSetViewMode("canvas")} className={`flex items-center gap-1 rounded px-2 py-0.5 ${viewMode === "canvas" ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground"}`}>
              <Move className="h-3 w-3" />
              {t("novel.corkboard.modeCanvas", { defaultValue: "自由 2D 画布" })}
            </button>
          </div>
          <button type="button" onClick={onCreateScene} disabled={busyChapter === -1} title={t("novel.corkboard.createScene", { defaultValue: "新建场景卡片" })} className="flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50">
            <Plus className="h-3 w-3" />
            {t("novel.corkboard.createScene", { defaultValue: "新建场景卡片" })}
          </button>
        </div>
      </div>
      {notice && <div className="mt-1.5 truncate text-xs text-muted-foreground">{notice}</div>}
    </div>
  )
}

export interface CorkboardViewProps {
  readonly onChapterOpened?: (path: string) => void
}

export function CorkboardView({ onChapterOpened }: CorkboardViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [cards, setCards] = useState<CorkboardCard[]>([])
  const [loading, setLoading] = useState(true)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const [pendingDelete, setPendingDelete] = useState<number | null>(null)
  const [busyChapter, setBusyChapter] = useState<number | null>(null)
  const [localVersion, setLocalVersion] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<CorkboardViewMode>("grid")
  const [reorderDraft, setReorderDraft] = useState<CorkboardReorderDraft | null>(null)

  useEffect(() => {
    if (!project) return
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const [derived, savedDraft] = await Promise.all([
          loadCorkboardCards(project.path),
          loadCorkboardDraft(project.path),
        ])
        if (!cancelled) {
          setCards(derived)
          setReorderDraft(savedDraft)
        }
      } catch (err) {
        logger.warn("CorkboardView", "load corkboard data failed", { error: toErrorMessage(err) }); if (!cancelled) setCards([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [project, dataVersion, localVersion])

  const refresh = useCallback(() => setLocalVersion((v) => v + 1), [])

  const handleOpenChapter = useCallback(async (chapterNumber: number) => {
    /* v8 ignore next -- 守卫：!project 已提前返回 */
    if (!project) return
    const path = await findChapterFileByNumber(project.path, chapterNumber)
    if (path) {
      setSelectedFile(path)
      onChapterOpened?.(path)
    }
  }, [onChapterOpened, project, setSelectedFile])

  const handleCreateScene = useCallback(async () => {
    /* v8 ignore next -- 守卫：!project 已提前返回 */
    if (!project) return
    setBusyChapter(-1)
    setNotice(null)
    try {
      const next = await getNextChapterNumber(project.path)
      const chapterPath = `${project.path}/wiki/chapters/chapter-${String(next).padStart(3, "0")}.md`
      const title = t("novel.corkboard.newSceneTitle", { num: next, defaultValue: `第${next}章` })
      const content = ["---", "type: chapter", `title: "${title}"`, `chapter_number: ${next}`, "chapter_status: draft", "---", "", `# ${title}`, ""].join("\n")
      await writeFileAtomic(chapterPath, content)
      invalidateChapterCache(project.path)
      setNotice(t("novel.corkboard.created", { num: next, defaultValue: `已创建 ${title}` }))
      refresh()
    } catch (err) {
      setNotice(t("novel.corkboard.createFailed", { defaultValue: "新建场景卡片失败" }))
      console.error("[corkboard] create scene failed", err)
    } finally {
      setBusyChapter(null)
    }
  }, [project, refresh, t])

  const handleDeleteChapter = useCallback(async (chapterNumber: number) => {
    /* v8 ignore next -- 守卫：!project 已提前返回 */
    if (!project) return
    setBusyChapter(chapterNumber)
    setNotice(null)
    try {
      const path = await findChapterFileByNumber(project.path, chapterNumber)
      if (!path) {
        setNotice(t("novel.corkboard.chapterNotFound", { num: chapterNumber, defaultValue: `未找到第${chapterNumber}章文件` }))
        return
      }
      await deleteFile(path)
      invalidateChapterCache(project.path)
      setNotice(t("novel.corkboard.deleted", { num: chapterNumber, defaultValue: `已删除第${chapterNumber}章文件` }))
      setPendingDelete(null)
      refresh()
    } catch (err) {
      setNotice(t("novel.corkboard.deleteFailed", { num: chapterNumber, defaultValue: `删除第${chapterNumber}章失败` }))
      console.error("[corkboard] delete chapter failed", err)
    } finally {
      setBusyChapter(null)
    }
  }, [project, refresh, t])

  const handleUpdateOrder = useCallback((nextOrder: number[]) => {
    const originalOrder = cards.map((c) => c.chapterNumber)
    setReorderDraft((prev) => ({
      version: 1,
      status: "pending",
      originalOrder: prev?.originalOrder ?? originalOrder,
      draftOrder: nextOrder,
      positions: buildPositionsMap(cards, prev?.positions),
      updatedAt: new Date().toISOString(),
    }))
    setNotice(null)
  }, [cards])

  const handleUpdatePosition = useCallback((chapterNumber: number, nextPos: CorkboardCardPosition) => {
    const originalOrder = cards.map((c) => c.chapterNumber)
    setReorderDraft((prev) => ({
      version: 1,
      status: "pending",
      originalOrder: prev?.originalOrder ?? originalOrder,
      draftOrder: prev?.draftOrder ?? originalOrder,
      positions: { ...buildPositionsMap(cards, prev?.positions), [chapterNumber]: nextPos },
      updatedAt: new Date().toISOString(),
    }))
    setNotice(null)
  }, [cards])

  const handleApplyDraft = useCallback(async () => {
    /* v8 ignore next */
    if (!project || !reorderDraft) return
    const saved: CorkboardReorderDraft = { ...reorderDraft, status: "saved", updatedAt: new Date().toISOString() }
    try {
      await saveCorkboardDraft(project.path, saved)
      setReorderDraft(saved)
      setNotice(t("novel.corkboard.draftSaved", { defaultValue: "已保存排序草案至 .niko-buddy/corkboard-draft.json（正式章节未改写）" }))
    } catch (err) {
      logger.warn("CorkboardView", "saveCorkboardDraft failed", { error: toErrorMessage(err) }); setNotice(t("novel.corkboard.draftSaveFailed", { defaultValue: "保存排序草案失败" }))
    }
  }, [project, reorderDraft, t])

  const handleDiscardDraft = useCallback(() => {
    setReorderDraft(null)
    setNotice(t("novel.corkboard.draftDiscarded", { defaultValue: "已放弃排序草案，恢复原始章节序位" }))
  }, [t])

  if (!project) return null

  return (
    <div className="flex h-full flex-col">
      <CorkboardToolbarHeader
        viewMode={viewMode}
        busyChapter={busyChapter}
        notice={notice}
        onSetViewMode={setViewMode}
        onCreateScene={() => void handleCreateScene()}
      />
      <div className="flex-1 overflow-y-auto scroll-fade-y p-3">
        {loading ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3" role="status" aria-label={t("novel.corkboard.loading")}>
            {[0, 1, 2, 3].map((i) => <div key={`corkboard-skeleton-${i}`} className="skeleton-bar h-28 w-full rounded-lg" />)}
          </div>
        ) : cards.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
            <LayoutGrid className="h-8 w-8 text-muted-foreground" />
            <p>{t("novel.corkboard.noData")}</p>
            <p className="text-xs italic">{t("novel.corkboard.noDataHint")}</p>
            <button type="button" onClick={() => void handleCreateScene()} disabled={busyChapter === -1} className="mt-1 flex items-center gap-1 rounded border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50">
              <Plus className="h-3.5 w-3.5" />
              {t("novel.corkboard.createScene", { defaultValue: "新建场景卡片" })}
            </button>
          </div>
        ) : (
          <CorkboardDndCanvas mode={viewMode} cards={cards} draft={reorderDraft} pendingDelete={pendingDelete} busyChapter={busyChapter} onOpenChapter={(n) => void handleOpenChapter(n)} onDeleteChapter={(n) => void handleDeleteChapter(n)} onSetPendingDelete={setPendingDelete} onUpdateOrder={handleUpdateOrder} onUpdatePosition={handleUpdatePosition} onApplyDraft={() => void handleApplyDraft()} onDiscardDraft={handleDiscardDraft} />
        )}
      </div>
    </div>
  )
}
