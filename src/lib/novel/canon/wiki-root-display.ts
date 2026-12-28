// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #86：项目知识库物理根目录名（`QM` vs `wiki`）解析与展示路径统一。
 *
 * Rust `fs.rs` 对逻辑 `wiki/` 具备透明映射到 `QM/` 的能力，但向用户 / 外部 Agent
 * 返回路径或按 `pathPrefix` 匹配磁盘路径时，应优先暴露项目真实的物理目录名。
 * 仅当 `<projectPath>/QM` 目录存在且 `<projectPath>/wiki` 不存在时返回 `"QM"`；
 * 其余情况（含传统 `wiki/` 项目及仅 mock `wiki/` 的单元测试）返回 `"wiki"`。
 */

import { fileExists, pathIsDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { logger, toErrorMessage } from "@/lib/utils"

export type ProjectKnowledgeDirName = "QM" | "wiki"

export interface KnowledgeDirProbeDeps {
  /** Issue #90：原始路径（不做逻辑 wiki↔QM 映射）目录探测回调。 */
  probeRawDirExists?: (path: string) => Promise<boolean>
  pathIsDirectory?: (path: string) => Promise<boolean>
  fileExists?: (path: string) => Promise<boolean>
}

async function probeRawTauriDir(path: string): Promise<boolean | undefined> {
  if (!isTauri()) return undefined
  try {
    return Boolean(await invokeTyped("path_is_directory", { path, raw: true }))
  } catch (err) {
    logger.info("KnowledgeRoot", "raw path_is_directory probe fallback to default pathIsDirectory", {
      path,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

async function probeDirExists(path: string, deps?: KnowledgeDirProbeDeps): Promise<boolean> {
  if (typeof deps?.probeRawDirExists === "function") {
    try {
      return Boolean(await deps.probeRawDirExists(path))
    } catch (err) {
      logger.info("KnowledgeRoot", "probeRawDirExists failed, falling back", {
        path,
        error: toErrorMessage(err),
      })
    }
  }
  if (!deps?.pathIsDirectory && !deps?.fileExists) {
    const rawResult = await probeRawTauriDir(path)
    if (rawResult !== undefined) return rawResult
  }
  const checkDir = deps?.pathIsDirectory ?? pathIsDirectory
  try {
    if (typeof checkDir === "function") {
      return Boolean(await checkDir(path))
    }
  } catch (err) {
    logger.info("KnowledgeRoot", "pathIsDirectory probe fallback to fileExists", {
      path,
      error: toErrorMessage(err),
    })
  }
  const checkExists = deps?.fileExists ?? fileExists
  try {
    if (typeof checkExists === "function") {
      return Boolean(await checkExists(path))
    }
  } catch (err) {
    logger.info("KnowledgeRoot", "fileExists probe failed, defaulting to false", {
      path,
      error: toErrorMessage(err),
    })
  }
  return false
}

/** 探测项目实际知识库目录名（`QM` 优先仅在 `QM/` 存在且 `wiki/` 不存在时生效）。 */
export async function resolveProjectKnowledgeDirName(
  projectPath: string,
  deps?: KnowledgeDirProbeDeps,
): Promise<ProjectKnowledgeDirName> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  if (!pp) return "wiki"
  const [hasQm, hasWiki] = await Promise.all([
    probeDirExists(`${pp}/QM`, deps),
    probeDirExists(`${pp}/wiki`, deps),
  ])
  if (hasQm && !hasWiki) return "QM"
  return "wiki"
}

/** 将逻辑 `wiki/...` 路径按项目物理目录名归一为展示路径（支持绝对路径与项目相对路径）。 */
export function toProjectKnowledgeDisplayPath(
  projectPath: string,
  rawPath: string,
  dirName: ProjectKnowledgeDirName,
): string {
  const norm = normalizePath(rawPath)
  if (dirName !== "QM") return norm
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  if (pp && norm.startsWith(`${pp}/wiki/`)) {
    return `${pp}/QM/${norm.slice(`${pp}/wiki/`.length)}`
  }
  if (pp && norm === `${pp}/wiki`) {
    return `${pp}/QM`
  }
  if (norm.startsWith("wiki/")) {
    return `QM/${norm.slice("wiki/".length)}`
  }
  if (norm === "wiki") {
    return "QM"
  }
  return norm
}
