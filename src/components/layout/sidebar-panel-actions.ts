// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { Dispatch, SetStateAction } from "react"
import { createDirectory, writeFileAtomic } from "@/commands/fs"
import { getNextChapterNumber, invalidateChapterCache } from "@/lib/novel/chapter"
import { recordOnboardingMilestone } from "@/lib/onboarding-funnel"
import { normalizePath } from "@/lib/path-utils"
import { makeChapterFileName, makeDefaultChapterTitle, makeSafeFileSlug } from "@/lib/wiki-filename"
import type { KnowledgeCreateRequest } from "./knowledge-tree"
import { getExistingChapterTitles, getUniqueWikiPagePath, type PendingPageInfo } from "./sidebar-helpers"

/** 自动编号并创建下一章草稿文件。 */
export async function createNextChapterPage(params: {
  projectPath: string
  parentDir?: string
  setPendingPages: Dispatch<SetStateAction<PendingPageInfo[]>>
  refreshTree: (projectPath: string, selectedPath?: string) => Promise<void>
}): Promise<void> {
  const projectPath = normalizePath(params.projectPath)
  const chaptersRoot = `${projectPath}/wiki/chapters`
  const targetDir = params.parentDir ?? chaptersRoot
  await createDirectory(chaptersRoot).catch((err) => { console.warn("[sidebar] ignored error:", err) })
  await createDirectory(targetDir).catch((err) => { console.warn("[sidebar] ignored error:", err) })

  const existingTitles = await getExistingChapterTitles(projectPath)
  let nextNumber = await getNextChapterNumber(projectPath)
  while (existingTitles.has(makeDefaultChapterTitle(nextNumber))) {
    nextNumber += 1
  }

  const title = makeDefaultChapterTitle(nextNumber)
  const filePath = await getUniqueWikiPagePath(targetDir, makeChapterFileName(title, nextNumber))
  const content = [
    "---",
    "type: chapter",
    `title: "${title}"`,
    `chapter_number: ${nextNumber}`,
    "chapter_status: draft",
    "---",
    "",
    `# ${title}`,
    "",
  ].join("\n")

  await writeFileAtomic(filePath, content)
  recordOnboardingMilestone("firstChapterCreatedAt")
  invalidateChapterCache(projectPath)
  params.setPendingPages((prev) => [
    { path: filePath, title, type: "chapter", tags: [] },
    ...prev.filter((page) => page.path !== filePath),
  ])
  await params.refreshTree(projectPath, filePath)
}

/** 根据内联输入创建大纲文档或卷/文件夹目录。 */
export async function createSidebarEntryFromInput(params: {
  projectPath: string
  pendingCreate: KnowledgeCreateRequest
  title: string
  setPendingPages: Dispatch<SetStateAction<PendingPageInfo[]>>
  refreshTree: (projectPath: string, selectedPath?: string) => Promise<void>
}): Promise<void> {
  const projectPath = normalizePath(params.projectPath)
  const { pendingCreate, title } = params

  if (pendingCreate.kind === "outline") {
    const outlinesRoot = `${projectPath}/wiki/outlines`
    const targetDir = pendingCreate.parentDir ?? outlinesRoot
    await createDirectory(outlinesRoot).catch((err) => { console.warn("[sidebar] ignored error:", err) })
    await createDirectory(targetDir).catch((err) => { console.warn("[sidebar] ignored error:", err) })
    const filePath = await getUniqueWikiPagePath(targetDir, `${makeSafeFileSlug(title)}.md`)
    const content = [
      "---",
      "type: outline",
      `title: "${title.replace(/"/g, '\\"')}"`,
      "---",
      "",
      `# ${title}`,
      "",
    ].join("\n")
    await writeFileAtomic(filePath, content)
    params.setPendingPages((prev) => [
      { path: filePath, title, type: "outline", tags: [] },
      ...prev.filter((page) => page.path !== filePath),
    ])
    await params.refreshTree(projectPath, filePath)
    return
  }

  const baseDir = pendingCreate.parentDir
    ?? `${projectPath}/wiki/${pendingCreate.kind === "volume" ? "chapters" : "outlines"}`
  await createDirectory(baseDir).catch((err) => { console.warn("[sidebar] ignored error:", err) })
  const folderPath = `${baseDir}/${makeSafeFileSlug(title)}`
  await createDirectory(folderPath)
  await params.refreshTree(projectPath)
}
