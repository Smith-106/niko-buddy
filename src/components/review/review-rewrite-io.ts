// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef } from "react"
import type { TFunction } from "i18next"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { formatOperationError } from "@/lib/format-operation-error"
import { invalidateChapterCache } from "@/lib/novel/chapter"
import { withProjectLock } from "@/lib/novel/kernel"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  joinPath,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"

const ALLOWED_REL_CHAPTER_RE = /^(?:(?:wiki|QM)\/)?chapters\/.+$/i

/** 校验审校改写目标路径严格位于当前项目的章节目录且为 .md 文件，阻断路径越界写回。 */
export function isAllowedFindingTargetPath(projectPath: string, targetPath: string): boolean {
  if (!projectPath.trim() || !targetPath.trim()) return false
  if (hasUnsafeEncodedPathTokens(targetPath)) return false
  const normalized = normalizeLexicalPath(targetPath)
  if (!normalized || !/\.md$/i.test(normalized)) return false
  if (isAbsolutePath(targetPath)) {
    const normProject = normalizeLexicalPath(projectPath)
    if (!normProject) return false
    const allowedRoots = [
      joinPath(normProject, "wiki/chapters"),
      joinPath(normProject, "QM/chapters"),
    ]
    return allowedRoots.some(
      (root) =>
        isPathInside(normalized, root)
        && normalized.toLowerCase() !== root.toLowerCase(),
    )
  }
  if (normalized === "." || normalized.startsWith("..")) return false
  return ALLOWED_REL_CHAPTER_RE.test(normalized)
}

/** 脱敏 LLM / 传输层错误消息中的 URL 与鉴权凭证（F-16 / CWE-532）。 */
export function sanitizeRewriteError(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
}

/** 章节写回成功后的非致命副作用：清理章节缓存并增量同步原生 Wiki FTS 索引。 */
export async function syncChapterRewriteSideEffects(
  projectPath: string,
  targetPath: string,
  logTag: string,
): Promise<void> {
  invalidateChapterCache(projectPath)
  try {
    await syncWikiFtsAfterWrite(projectPath, [targetPath])
  } catch (err: unknown) {
    logger.warn(logTag, "syncWikiFtsAfterWrite failed", {
      path: targetPath,
      error: toErrorMessage(err),
    })
  }
}

export type LockedChapterRewriteTransformResult<TData> =
  | { ok: true; markdown: string; data: TData }
  | { ok: false; errorMessage?: string; silent?: boolean }

export type LockedChapterRewriteFailureReason =
  | "invalid_path"
  | "cancelled"
  | "read_failed"
  | "empty_content"
  | "transform_failed"
  | "conflict"
  | "write_failed"

export type LockedChapterRewriteOutcome<TData> =
  | { ok: true; markdown: string; data: TData }
  | {
      ok: false
      reason: LockedChapterRewriteFailureReason
      error?: unknown
      errorMessage?: string
      silent?: boolean
    }

/**
 * 统一的章节改写/恢复落盘事务：
 * 1) 路径白名单校验（fail-closed，阻断 CWE-22）；
 * 2) `withProjectLock` 内执行 readFile -> transform -> pre-write 磁盘冲突复检 -> writeFileAtomic；
 * 3) 每个 await 边界检查取消令牌（卸载 / 切项目即时中止，绝不落盘或污染新项目状态）；
 * 4) 落盘成功后统一失效章节缓存并增量同步 FTS 索引。
 */
export async function runLockedChapterRewrite<TData>(params: {
  projectPath: string
  targetPath: string
  logTag: string
  action: string
  isCancelled: () => boolean
  transform: (latestMarkdown: string) => LockedChapterRewriteTransformResult<TData>
}): Promise<LockedChapterRewriteOutcome<TData>> {
  const { projectPath, targetPath, logTag, action, isCancelled, transform } = params
  if (!isAllowedFindingTargetPath(projectPath, targetPath)) {
    logger.warn(logTag, `${action} rejected disallowed target path`, {
      projectPath,
      targetPath,
    })
    return { ok: false, reason: "invalid_path" }
  }
  if (isCancelled()) return { ok: false, reason: "cancelled" }

  const lockOutcome = await withProjectLock<LockedChapterRewriteOutcome<TData>>(
    projectPath,
    async () => {
      if (isCancelled()) return { ok: false, reason: "cancelled" }

      let latestMarkdown: string
      try {
        latestMarkdown = await readFile(targetPath)
      } catch (err: unknown) {
        logger.warn(logTag, `readFile before ${action} failed`, {
          path: targetPath,
          error: toErrorMessage(err),
        })
        return { ok: false, reason: "read_failed", error: err }
      }
      if (isCancelled()) return { ok: false, reason: "cancelled" }
      if (!latestMarkdown) return { ok: false, reason: "empty_content" }

      const transformed = transform(latestMarkdown)
      if (!transformed.ok) {
        return {
          ok: false,
          reason: "transform_failed",
          errorMessage: transformed.errorMessage,
          silent: transformed.silent,
        }
      }

      let diskBeforeWrite: string
      try {
        diskBeforeWrite = await readFile(targetPath)
      } catch (err: unknown) {
        logger.warn(logTag, `re-read before ${action} write failed`, {
          path: targetPath,
          error: toErrorMessage(err),
        })
        return { ok: false, reason: "read_failed", error: err }
      }
      if (isCancelled()) return { ok: false, reason: "cancelled" }
      if (diskBeforeWrite !== latestMarkdown) {
        logger.warn(logTag, `pre-write disk conflict during ${action}`, {
          path: targetPath,
        })
        return { ok: false, reason: "conflict" }
      }

      try {
        await writeFileAtomic(targetPath, transformed.markdown)
      } catch (err: unknown) {
        logger.warn(logTag, `writeFileAtomic during ${action} failed`, {
          path: targetPath,
          error: toErrorMessage(err),
        })
        return { ok: false, reason: "write_failed", error: err }
      }
      return { ok: true, markdown: transformed.markdown, data: transformed.data }
    },
  ).catch((err: unknown): LockedChapterRewriteOutcome<TData> => {
    logger.warn(logTag, `withProjectLock during ${action} failed`, {
      path: targetPath,
      error: toErrorMessage(err),
    })
    return { ok: false, reason: "write_failed", error: err }
  })

  if (!lockOutcome.ok) return lockOutcome

  await syncChapterRewriteSideEffects(projectPath, targetPath, logTag)
  return lockOutcome
}

/** 将加锁落盘事务的失败原因映射为用户可见文案；瞬态读取/静默早退/取消返回 null。 */
export function formatLockedRewriteFailure<TData>(
  outcome: Extract<LockedChapterRewriteOutcome<TData>, { ok: false }>,
  t: TFunction,
): string | null {
  if (outcome.reason === "invalid_path") return t("review.rewriteReadTargetFailed")
  if (outcome.reason === "conflict") return t("review.rewriteApplyFailed")
  if (outcome.reason === "transform_failed") return outcome.errorMessage ?? null
  if (outcome.reason === "write_failed") return formatOperationError(t, outcome.error)
  return null
}

/** 写回/恢复成功后，若目标章节正处于编辑器打开态则同步内容并触发高亮。 */
export function syncSelectedEditorAfterRewrite(params: {
  selectedFile: string | null
  targetPath: string
  markdown: string
  highlightText: string
  setFileContent: (content: string) => void
  setPendingEditorHighlight: (highlight: { path: string; text: string; nonce: number }) => void
}): void {
  if (!params.selectedFile) return
  if (normalizePath(params.selectedFile) !== normalizePath(params.targetPath)) return
  params.setFileContent(params.markdown)
  params.setPendingEditorHighlight({
    path: params.targetPath,
    text: params.highlightText,
    nonce: Date.now(),
  })
}

export interface RewriteWriteLockHandle {
  isCancelled: () => boolean
  release: () => void
}

/**
 * 改写流程的组件生命周期 + 项目切换代数令牌 + 同步写锁守卫。
 * - `mountedRef` + `sessionGenRef` + `latestProjectPathRef` 拦截卸载与跨项目异步串写；
 * - `activeWriteOpRef` 在同步微任务前阻断连点并发 RMW，避免等待 React 状态重渲染才生效。
 */
export function useRewriteLifecycleGuard(
  projectPath: string,
  onProjectSwitch?: () => void,
) {
  const mountedRef = useRef(true)
  const sessionGenRef = useRef(0)
  const latestProjectPathRef = useRef(projectPath)
  latestProjectPathRef.current = projectPath
  const prevProjectPathRef = useRef(projectPath)
  const onProjectSwitchRef = useRef(onProjectSwitch)
  onProjectSwitchRef.current = onProjectSwitch
  const writeOpSeqRef = useRef(0)
  const activeWriteOpRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionGenRef.current += 1
      activeWriteOpRef.current = null
    }
  }, [])

  useEffect(() => {
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath
      sessionGenRef.current += 1
      activeWriteOpRef.current = null
      onProjectSwitchRef.current?.()
    }
  }, [projectPath])

  const createCancelCheck = useCallback((capturedProjectPath: string) => {
    const token = sessionGenRef.current
    return () =>
      !mountedRef.current
      || sessionGenRef.current !== token
      || latestProjectPathRef.current !== capturedProjectPath
  }, [])

  const isWriteInFlight = useCallback(() => activeWriteOpRef.current !== null, [])

  const acquireWriteLock = useCallback((capturedProjectPath: string): RewriteWriteLockHandle | null => {
    if (activeWriteOpRef.current !== null) return null
    const opId = ++writeOpSeqRef.current
    activeWriteOpRef.current = opId
    const isCancelled = createCancelCheck(capturedProjectPath)
    return {
      isCancelled,
      release: () => {
        if (activeWriteOpRef.current === opId) {
          activeWriteOpRef.current = null
        }
      },
    }
  }, [createCancelCheck])

  return useMemo(
    () => ({ createCancelCheck, isWriteInFlight, acquireWriteLock }),
    [acquireWriteLock, createCancelCheck, isWriteInFlight],
  )
}
