// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { fileExists, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

const MAX_WIKI_LINK_CACHE_ENTRIES = 500

const treePathIndexCache = new WeakMap<readonly FileNode[], Set<string>>()
let cachedDataVersion: number | null = null
const resolvedLinkCache = new Map<string, string | null>()
const inflightProbes = new Map<string, Promise<string | null>>()

function collectFilePaths(nodes: readonly FileNode[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) collectFilePaths(node.children, out)
    } else {
      out.add(normalizePath(node.path))
    }
  }
}

function getFileTreePathSet(fileTree: readonly FileNode[] | null | undefined): Set<string> | null {
  if (!fileTree || fileTree.length === 0) return null
  let index = treePathIndexCache.get(fileTree)
  if (!index) {
    index = new Set<string>()
    collectFilePaths(fileTree, index)
    treePathIndexCache.set(fileTree, index)
  }
  return index
}

export function buildWikiLinkCandidates(projectPath: string, pageName: string): string[] {
  const pp = normalizePath(projectPath)
  return [
    `${pp}/wiki/entities/${pageName}.md`,
    `${pp}/wiki/entities/characters/${pageName}.md`,
    `${pp}/wiki/entities/items/${pageName}.md`,
    `${pp}/wiki/entities/locations/${pageName}.md`,
    `${pp}/wiki/entities/organizations/${pageName}.md`,
    `${pp}/wiki/entities/events/${pageName}.md`,
    `${pp}/wiki/concepts/${pageName}.md`,
    `${pp}/wiki/sources/${pageName}.md`,
    `${pp}/wiki/queries/${pageName}.md`,
    `${pp}/wiki/comparisons/${pageName}.md`,
    `${pp}/wiki/synthesis/${pageName}.md`,
    `${pp}/wiki/${pageName}.md`,
  ]
}

/** O(1) zero-IPC lookup against the in-memory `useWikiStore.fileTree`. */
export function resolveWikiLinkSyncFromTree(
  projectPath: string,
  pageName: string,
  fileTree: readonly FileNode[] | null | undefined,
): string | null {
  const pathSet = getFileTreePathSet(fileTree)
  if (!pathSet) return null
  for (const candidate of buildWikiLinkCandidates(projectPath, pageName)) {
    if (pathSet.has(candidate)) return candidate
  }
  return null
}

function cacheSet(key: string, value: string | null): void {
  if (resolvedLinkCache.size >= MAX_WIKI_LINK_CACHE_ENTRIES && !resolvedLinkCache.has(key)) {
    const oldest = resolvedLinkCache.keys().next().value
    if (oldest !== undefined) resolvedLinkCache.delete(oldest)
  }
  resolvedLinkCache.set(key, value)
}

async function probeCandidates(candidates: readonly string[]): Promise<string | null> {
  if (isTauri()) {
    const checks = await Promise.all(
      candidates.map(async (path) => {
        try {
          return (await fileExists(path)) ? path : null
        } catch (err) {
          logger.warn("wiki-link-resolver", "fileExists probe failed", {
            path,
            error: toErrorMessage(err),
          })
          return null
        }
      }),
    )
    return checks.find((hit): hit is string => hit !== null) ?? null
  }
  for (const path of candidates) {
    try {
      await readFile(path)
      return path
    } catch (err) {
      // Candidate miss; continue to next priority bucket.
      if (!isFileNotFoundError(err)) {
        logger.warn("wiki-link-resolver", "readFile probe failed", {
          path,
          error: toErrorMessage(err),
        })
      }
    }
  }
  return null
}

/**
 * Resolves a `[[wikilink]]` target path with O(1) `fileTree` fast-path and
 * version-scoped cached `fileExists` probing (never full `readFile` in Tauri).
 */
export async function resolveWikiLinkPathCached(
  projectPath: string,
  pageName: string,
  dataVersion: number,
  fileTree: readonly FileNode[] | null | undefined,
): Promise<string | null> {
  const syncHit = resolveWikiLinkSyncFromTree(projectPath, pageName, fileTree)
  if (syncHit) return syncHit

  if (cachedDataVersion !== dataVersion) {
    resolvedLinkCache.clear()
    inflightProbes.clear()
    cachedDataVersion = dataVersion
  }

  const key = `${normalizePath(projectPath)}\n${pageName}`
  if (resolvedLinkCache.has(key)) {
    return resolvedLinkCache.get(key) ?? null
  }
  const existing = inflightProbes.get(key)
  if (existing) return existing

  const candidates = buildWikiLinkCandidates(projectPath, pageName)
  const task = probeCandidates(candidates)
    .then((matched) => {
      cacheSet(key, matched)
      return matched
    })
    .finally(() => {
      inflightProbes.delete(key)
    })
  inflightProbes.set(key, task)
  return task
}

export function clearWikiLinkResolutionCache(): void {
  resolvedLinkCache.clear()
  inflightProbes.clear()
  cachedDataVersion = null
}
