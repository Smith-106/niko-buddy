// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { useEffect, useRef, useState } from "react"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import type { ExportableChaptersInspection, PlatformBundleChapterInput } from "@/lib/novel/export-kit"
import { isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

const PLATFORM_BUNDLE_READ_CONCURRENCY = 8

function extractPlatformBundleChapterMeta(
  frontmatter: Record<string, string | string[]> | null,
): { readonly isPublished?: boolean; readonly volumeTitle?: string } {
  if (!frontmatter) return {}
  const rawVolume = frontmatter.volume_title ?? frontmatter.volume
  const volumeTitle =
    typeof rawVolume === "string" && rawVolume.trim().length > 0 ? rawVolume.trim() : undefined
  const publishedFlag = typeof frontmatter.published === "string" ? frontmatter.published.trim().toLowerCase() : ""
  const publishStatus =
    typeof frontmatter.publish_status === "string" ? frontmatter.publish_status.trim().toLowerCase() : ""
  const status = typeof frontmatter.status === "string" ? frontmatter.status.trim().toLowerCase() : ""
  if (publishedFlag === "true" || publishStatus === "published" || status === "published") {
    return { isPublished: true, ...(volumeTitle ? { volumeTitle } : {}) }
  }
  if (publishedFlag === "false" || publishStatus === "unpublished" || publishStatus === "buffered") {
    return { isPublished: false, ...(volumeTitle ? { volumeTitle } : {}) }
  }
  return volumeTitle ? { volumeTitle } : {}
}

async function readChaptersWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  let nextIndex = 0
  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      results[idx] = await mapper(items[idx]!, idx)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

export function usePlatformBundleDialog(projectPath: string, snapshot: ExportableChaptersInspection | null) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [chapters, setChapters] = useState<readonly PlatformBundleChapterInput[]>([])
  const projectRef = useRef(projectPath)
  projectRef.current = projectPath

  useEffect(() => {
    setOpen(false)
    setLoading(false)
    setChapters([])
  }, [projectPath])

  async function handleOpen() {
    if (!snapshot || !projectPath || loading) return
    const targetProject = projectPath
    const rootNorm = normalizePath(projectPath).replace(/\/+$/, "")
    setLoading(true)
    try {
      const loaded = await readChaptersWithBoundedConcurrency(
        snapshot.finalChapters,
        PLATFORM_BUNDLE_READ_CONCURRENCY,
        async (ch): Promise<PlatformBundleChapterInput> => {
          const fullPath = isAbsolutePath(ch.path) ? normalizePath(ch.path) : `${rootNorm}/${normalizePath(ch.path).replace(/^\/+/, "")}`
          try {
            const raw = await readFile(fullPath)
            const { body, frontmatter } = parseFrontmatter(raw)
            const meta = extractPlatformBundleChapterMeta(frontmatter)
            return { chapterNumber: ch.chapterNumber, title: ch.title, body, isFinal: true, ...meta }
          } catch (err) {
            logger.warn("ExportCenterView", "read chapter failed for platform bundle preview", { path: ch.path, error: toErrorMessage(err) })
            return { chapterNumber: ch.chapterNumber, title: ch.title, body: "", isFinal: true }
          }
        },
      )
      if (projectRef.current !== targetProject) return
      setChapters(loaded)
      setOpen(true)
    } finally {
      if (projectRef.current === targetProject) setLoading(false)
    }
  }

  return { open, setOpen, loading, chapters, handleOpen }
}
