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

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { parseChapterNumber } from "@/lib/chapter-meta"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { PromoteStoryBranchResult } from "@/lib/novel/branches"
import { getChapterWriteCoordinator } from "./preview-panel-helpers"
import type { PreviewPanelAdoptionStart, PreviewPanelWriteGate } from "./use-preview-chapter-lifecycle"
import { hasRegisteredUnsavedEdits } from "./use-unsaved-close-guard"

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

const MAX_BASELINE_ENTRIES = 64
const CAPTURED_SAVE_PHASES = new Set(["saved", "ingested", "ingest_no_llm", "ingest_incomplete"])

function fnv1aHash32(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

function setBoundedBaseline(map: Map<string, string>, key: string, value: string): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_BASELINE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function clearPreviousProjectBufferAsync(prevProject: string): void {
  const trimmed = prevProject.trim()
  if (!trimmed) return
  void import("@/lib/user-memory/edit-delta-session-buffer")
    .then((mod) => {
      mod.clearSessionEditDeltaBuffer(trimmed)
    })
    .catch((err) => {
      logger.warn("workspace-d2-dialogs", "clearSessionEditDeltaBuffer on project switch failed", {
        projectPath: trimmed,
        error: toErrorMessage(err),
      })
    })
}

function useWorkspaceEditDeltaObserver(
  projectPath: string,
  selectedFile: string | null,
  fileContent: string,
  fileContentPath: string | null,
) {
  const finalChapterSave = useWikiStore((s) => s?.finalChapterSave ?? null)
  const baselineByFileRef = useRef<Map<string, string>>(new Map())
  const lastRecordedSaveKeyByFileRef = useRef<Map<string, string>>(new Map())
  const prevProjectPathRef = useRef<string>(projectPath)
  const latestContentRef = useRef(fileContent)
  const latestContentPathRef = useRef<string | null>(fileContentPath)
  latestContentRef.current = fileContent
  latestContentPathRef.current = fileContentPath

  useEffect(() => {
    const prevProject = prevProjectPathRef.current
    if (prevProject && normalizePath(prevProject) !== normalizePath(projectPath)) {
      clearPreviousProjectBufferAsync(prevProject)
    }
    prevProjectPathRef.current = projectPath
    baselineByFileRef.current.clear()
    lastRecordedSaveKeyByFileRef.current.clear()
  }, [projectPath])

  useEffect(() => {
    if (!projectPath || !selectedFile || !fileContentPath) return
    const selectedNorm = normalizePath(selectedFile)
    const contentNorm = normalizePath(fileContentPath)
    // 严格校验 fileContent 归属路径与 selectedFile 一致，根绝切章瞬态把旧章内容误记作新章基线
    if (contentNorm !== selectedNorm) return
    if (!baselineByFileRef.current.has(selectedNorm) && fileContent.length > 0) {
      setBoundedBaseline(baselineByFileRef.current, selectedNorm, fileContent)
    }
  }, [projectPath, selectedFile, fileContent, fileContentPath])

  useEffect(() => {
    if (!projectPath || !finalChapterSave) return
    if (!finalChapterSave.phase || !CAPTURED_SAVE_PHASES.has(finalChapterSave.phase)) return
    if (normalizePath(finalChapterSave.projectPath) !== normalizePath(projectPath)) return
    const targetNorm = normalizePath(finalChapterSave.filePath)
    const currentContentPath = latestContentPathRef.current
    const matchesCurrentContent = Boolean(
      selectedFile &&
        currentContentPath &&
        normalizePath(selectedFile) === targetNorm &&
        normalizePath(currentContentPath) === targetNorm,
    )
    const afterText = matchesCurrentContent ? latestContentRef.current : ""
    const beforeText = baselineByFileRef.current.get(targetNorm)
    if (!beforeText || !afterText || beforeText === afterText) return
    // #209-8：去重签名不含 phase（避免 saved -> ingested 同正文重复触发），且保留章节初始基线避免二次 Ctrl+S 清零前次挖掘
    const saveSignature = `${targetNorm}:${afterText.length}:${fnv1aHash32(afterText)}`
    if (lastRecordedSaveKeyByFileRef.current.get(targetNorm) === saveSignature) return
    setBoundedBaseline(lastRecordedSaveKeyByFileRef.current, targetNorm, saveSignature)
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
  readonly previewWriteGateRef?: MutableRefObject<PreviewPanelWriteGate | null>
  readonly onChapterAdopted?: (formalChapterPath: string) => void
  readonly onCloseDialog: () => void
  readonly onPromoted?: (result: PromoteStoryBranchResult) => void
}

function useBranchPromoteWriteGate(params: {
  readonly projectPath: string
  readonly selectedFile: string | null
  readonly previewWriteGateRef?: MutableRefObject<PreviewPanelWriteGate | null>
  readonly onChapterAdopted?: (formalChapterPath: string) => void
}) {
  const { projectPath, selectedFile, previewWriteGateRef, onChapterAdopted } = params
  const { t } = useTranslation()
  const promoteOwnerRef = useRef<object>({ kind: "story-branch-promote" })
  const mountedRef = useRef(true)
  const activeProjectRef = useRef(projectPath)
  activeProjectRef.current = projectPath

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  return useCallback(
    async (
      targetChapterPath: string,
      execute: () => Promise<PromoteStoryBranchResult>,
    ): Promise<PromoteStoryBranchResult> => {
      const normalizedProject = normalizePath(projectPath).replace(/\/+$/, "")
      const cleanRel = targetChapterPath.replace(/\\/g, "/").replace(/^\/+/, "")
      const formalAbsPath = `${normalizedProject}/${cleanRel}`
      const normalizedTarget = normalizePath(formalAbsPath)

      // 若目标章在编辑器中存在未保存脏稿，立刻 fail-closed 拦截，严禁静默覆盖脏稿
      if (selectedFile && normalizePath(selectedFile) === normalizedTarget && hasRegisteredUnsavedEdits()) {
        return {
          ok: false,
          code: "cas_mismatch",
          branchId: "",
          targetChapterPath,
          reason: t("novel.storyBranch.promoteBlockedDirty"),
        }
      }

      const gate = previewWriteGateRef?.current ?? null
      const adoptionCoordinator = getChapterWriteCoordinator()
      const start: PreviewPanelAdoptionStart = gate
        ? await gate.begin(formalAbsPath, promoteOwnerRef.current)
        : { status: "idle", lease: null }

      if (start.status === "blocked") {
        return {
          ok: false,
          code: "cas_mismatch",
          branchId: "",
          targetChapterPath,
          reason: t("novel.storyBranch.promoteBlockedBusy"),
        }
      }

      let lease = start.lease
      if (!lease) {
        const begin = adoptionCoordinator.beginAdoption(formalAbsPath, promoteOwnerRef.current)
        if (!begin.ok) {
          return {
            ok: false,
            code: "cas_mismatch",
            branchId: "",
            targetChapterPath,
            reason: t("novel.storyBranch.promoteBlockedBusy"),
          }
        }
        lease = begin.lease!
        await begin.admittedTail
      }

      let result: PromoteStoryBranchResult
      try {
        result = await adoptionCoordinator.runAdoption(lease, execute)
      } catch (error) {
        gate?.abort(start)
        adoptionCoordinator.releaseAdoption(lease)
        throw error
      }

      if (!result.ok) {
        gate?.abort(start)
        adoptionCoordinator.releaseAdoption(lease)
        return result
      }

      adoptionCoordinator.releaseAdoption(lease)
      if (mountedRef.current && normalizePath(activeProjectRef.current) === normalizedProject) {
        onChapterAdopted?.(formalAbsPath)
      }
      return result
    },
    [onChapterAdopted, previewWriteGateRef, projectPath, selectedFile, t],
  )
}

export function WorkspaceStageD2Dialogs({
  projectPath,
  selectedFile,
  activeDialog,
  previewWriteGateRef,
  onChapterAdopted,
  onCloseDialog,
  onPromoted,
}: WorkspaceStageD2DialogsProps) {
  const { t } = useTranslation()
  const fileContent = useWikiStore((s) => s?.fileContent ?? "")
  const fileContentPath = useWikiStore((s) => s?.fileContentPath ?? null)

  useWorkspaceEditDeltaObserver(projectPath, selectedFile, fileContent, fileContentPath)

  const defaultSourceChapterPath = useMemo(() => {
    if (!projectPath || !selectedFile) return undefined
    const rel = getRelativePath(selectedFile, projectPath)
    return rel || undefined
  }, [projectPath, selectedFile])

  const defaultBranchContent = useMemo(() => {
    if (!selectedFile || !fileContentPath) return ""
    return normalizePath(selectedFile) === normalizePath(fileContentPath) ? fileContent : ""
  }, [fileContent, fileContentPath, selectedFile])

  const defaultChapterNumber = useMemo(
    () => resolveDefaultChapterNumber(selectedFile, defaultBranchContent),
    [selectedFile, defaultBranchContent],
  )

  const runBranchPromoteWithWriteGate = useBranchPromoteWriteGate({
    projectPath,
    selectedFile,
    previewWriteGateRef,
    onChapterAdopted,
  })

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
        <DialogTitle className="sr-only">{t("workspace.d2Tools.storyBranch")}</DialogTitle>
        <Suspense
          fallback={
            <div className="py-8 text-center text-xs text-muted-foreground">
              {t("common.loading")}
            </div>
          }
        >
          <StoryBranchPanel
            key={`${projectPath}::${defaultSourceChapterPath ?? ""}`}
            projectPath={projectPath}
            defaultSourceChapterPath={defaultSourceChapterPath}
            defaultChapterNumber={defaultChapterNumber}
            defaultBranchContent={defaultBranchContent}
            runWithWriteGate={runBranchPromoteWithWriteGate}
            onPromoted={handlePromoted}
            onClose={onCloseDialog}
          />
        </Suspense>
      </DialogContent>
    </Dialog>
  )
}
