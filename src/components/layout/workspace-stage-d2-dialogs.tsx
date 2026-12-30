// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * workspace-stage-d2-dialogs.tsx — D2 批次写作工作区懒加载容器与偏好候选旁路：
 *   - #132 StoryBranchPanel（独立 React.lazy 对话框）
 *   - #190 edit-delta-session-buffer 动态 import() 旁路喂入
 *
 * 严格约束：
 *   - 零静态导入 `src/lib/novel/canon/**`，零触碰 `post-accept-readonly-hook.ts` / `accept-draft-with-ingest.ts`；
 *   - 初始态零渲染、零加载重型 chunk；
 *   - 切书时自动隔离并关闭活动弹窗。
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { parseChapterNumber } from "@/lib/chapter-meta"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { PromoteStoryBranchResult } from "@/lib/novel/branches"

const StoryBranchPanel = lazy(() =>
  import("@/components/novel/story-branch-panel").then((m) => ({ default: m.StoryBranchPanel })),
)

export type WorkspaceStageD2DialogId = "storyBranch"

export function WorkspaceStageD2MenuItems({
  activeDialog,
  onOpenDialog,
}: {
  readonly activeDialog: WorkspaceStageD2DialogId | null
  readonly onOpenDialog: (id: WorkspaceStageD2DialogId) => void
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      data-testid="workspace-d2-open-story-branch"
      aria-pressed={activeDialog === "storyBranch"}
      className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground"
      onClick={() => onOpenDialog("storyBranch")}
    >
      {t("workspace.d2Tools.storyBranch")}
    </button>
  )
}

/**
 * 动态旁路喂入 #190 纯内存会话偏好候选缓冲（零静态引入 canon，不写入任何磁盘文件）。
 */
async function recordWorkspaceEditDeltaBypass(params: {
  readonly projectPath: string
  readonly chapterKey: string
  readonly beforeText: string
  readonly afterText: string
}): Promise<number> {
  const projectPath = params.projectPath.trim()
  const chapterKey = params.chapterKey.trim()
  if (!projectPath || !chapterKey || params.beforeText === params.afterText) {
    return 0
  }
  try {
    const mod = await import("@/lib/user-memory/edit-delta-session-buffer")
    const pending = mod.recordSessionEditDelta(projectPath, chapterKey, params.beforeText, params.afterText)
    return pending.length
  } catch (err) {
    logger.warn("workspace-d2-dialogs", "recordSessionEditDelta bypass failed", {
      error: toErrorMessage(err),
    })
    return 0
  }
}

function resolveDefaultChapterNumber(selectedFile: string | null, fileContent: string): number | undefined {
  const parsed = parseFrontmatter(fileContent)
  const fmNum = parsed.frontmatter ? parseChapterNumber(parsed.frontmatter.chapter_number) : null
  if (fmNum !== null) return fmNum
  if (!selectedFile) return undefined
  const nameNum = parseChapterNumber(getFileName(selectedFile))
  return nameNum ?? undefined
}

function useWorkspaceEditDeltaObserver(
  projectPath: string,
  selectedFile: string | null,
  fileContent: string,
) {
  const finalChapterSave = useWikiStore((s) => s?.finalChapterSave ?? null)
  const baselineByFileRef = useRef<Map<string, string>>(new Map())
  const lastRecordedSaveKeyRef = useRef<string | null>(null)
  const latestContentRef = useRef(fileContent)
  latestContentRef.current = fileContent

  useEffect(() => {
    baselineByFileRef.current.clear()
    lastRecordedSaveKeyRef.current = null
  }, [projectPath])

  useEffect(() => {
    if (!projectPath || !selectedFile) return
    const key = normalizePath(selectedFile)
    if (!baselineByFileRef.current.has(key) && fileContent.length > 0) {
      baselineByFileRef.current.set(key, fileContent)
    }
  }, [projectPath, selectedFile, fileContent])

  useEffect(() => {
    if (!projectPath || !finalChapterSave) return
    if (finalChapterSave.phase !== "saved" && finalChapterSave.phase !== "ingested") return
    if (normalizePath(finalChapterSave.projectPath) !== normalizePath(projectPath)) return
    const targetNorm = normalizePath(finalChapterSave.filePath)
    const afterText =
      selectedFile && normalizePath(selectedFile) === targetNorm ? latestContentRef.current : ""
    const beforeText = baselineByFileRef.current.get(targetNorm)
    if (!beforeText || !afterText || beforeText === afterText) return
    const saveSignature = `${targetNorm}:${finalChapterSave.phase}:${afterText.length}`
    if (lastRecordedSaveKeyRef.current === saveSignature) return
    lastRecordedSaveKeyRef.current = saveSignature
    baselineByFileRef.current.set(targetNorm, afterText)
    const chapterKey = getRelativePath(finalChapterSave.filePath, projectPath) || getFileName(finalChapterSave.filePath)
    void recordWorkspaceEditDeltaBypass({
      projectPath,
      chapterKey,
      beforeText,
      afterText,
    })
  }, [finalChapterSave, projectPath, selectedFile])
}

export interface WorkspaceStageD2DialogsProps {
  readonly projectPath: string
  readonly selectedFile: string | null
  readonly activeDialog: WorkspaceStageD2DialogId | null
  readonly onCloseDialog: () => void
  readonly onPromoted?: (result: PromoteStoryBranchResult) => void
}

export function WorkspaceStageD2Dialogs({
  projectPath,
  selectedFile,
  activeDialog,
  onCloseDialog,
  onPromoted,
}: WorkspaceStageD2DialogsProps) {
  const { t } = useTranslation()
  const fileContent = useWikiStore((s) => s?.fileContent ?? "")
  useWorkspaceEditDeltaObserver(projectPath, selectedFile, fileContent)

  const defaultSourceChapterPath = useMemo(() => {
    if (!projectPath || !selectedFile) return undefined
    const rel = getRelativePath(selectedFile, projectPath)
    return rel || undefined
  }, [projectPath, selectedFile])

  const defaultChapterNumber = useMemo(
    () => resolveDefaultChapterNumber(selectedFile, fileContent),
    [selectedFile, fileContent],
  )

  const handlePromoted = useCallback(
    (result: PromoteStoryBranchResult) => {
      onPromoted?.(result)
    },
    [onPromoted],
  )

  if (activeDialog !== "storyBranch" || !projectPath) {
    return null
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCloseDialog() }}>
      <DialogContent
        showCloseButton={false}
        aria-label={t("workspace.d2Tools.storyBranch")}
        data-testid="workspace-d2-story-branch-container"
        className="max-h-[88dvh] w-full max-w-4xl overflow-auto p-4 sm:max-w-4xl"
      >
        <Suspense
          fallback={
            <div className="py-8 text-center text-xs text-muted-foreground">
              {t("common.loading")}
            </div>
          }
        >
          <StoryBranchPanel
            projectPath={projectPath}
            defaultSourceChapterPath={defaultSourceChapterPath}
            defaultChapterNumber={defaultChapterNumber}
            defaultBranchContent={fileContent}
            onPromoted={handlePromoted}
            onClose={onCloseDialog}
          />
        </Suspense>
      </DialogContent>
    </Dialog>
  )
}
