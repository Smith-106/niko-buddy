// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * batch-primitives-rollback.ts — `chapter.commit_bundle` 事务备份、失败回滚与延迟旧草稿归档辅助模块
 * （从 `batch-primitives-tools.ts` 拆分，零行为变更）。
 */

import type { SubplotBoardStore } from "@/lib/novel/canon"
import type {
  ArchiveStaleDraftsOptions,
  ArchiveStaleDraftsReport,
  ChapterSnapshot,
  resolveChapterDraftAdoptionTarget,
  SnapshotHistoryEntry,
} from "@/lib/novel/chapter"
import type { CharacterStateStore, EncounterMatrixStore } from "@/lib/novel/character"
import type { assertLeaseWritable, ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { StoryCompass } from "@/lib/novel/director"
import {
  DOMAIN_STORE_CONTAINER_FILES,
  type ForeshadowingStore,
  type ResourceLedgerStore,
} from "@/lib/novel/memory"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"
import { projectRoot } from "./state-bridge-types"

const SNAPSHOT_TRUTH_REL_PATHS = [
  `.novel/${DOMAIN_STORE_CONTAINER_FILES.characters}`,
  `.novel/${DOMAIN_STORE_CONTAINER_FILES.plot}`,
  `.novel/${DOMAIN_STORE_CONTAINER_FILES.ledgers}`,
  `.novel/${DOMAIN_STORE_CONTAINER_FILES.summaries}`,
  ".novel/timeline.json",
  ".novel/facts.json",
  ".novel/projection-status.json",
] as const

const SNAPSHOT_WIKI_DIRS = ["wiki/entities", "wiki/memory"] as const

export const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

export function omitUndefined<T extends object>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as Partial<T>
}

export interface ChapterCommitBundleDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  resolveAdoptionTarget: typeof resolveChapterDraftAdoptionTarget
  listStagedSnapshots: (projectPath: string) => Promise<StagedSnapshotSummary[]>
  runDraftAccept: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  runSnapshotStageCandidate: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  runSnapshotCommit: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  loadCharacterStates: (projectPath: string) => Promise<CharacterStateStore>
  saveCharacterStates: (projectPath: string, store: CharacterStateStore) => Promise<void>
  loadForeshadowingTracker: (projectPath: string) => Promise<ForeshadowingStore>
  saveForeshadowingTracker: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  loadSubplotBoard: (projectPath: string) => Promise<SubplotBoardStore>
  saveSubplotBoard: (projectPath: string, store: SubplotBoardStore) => Promise<void>
  loadStoryCompass: (projectPath: string) => Promise<StoryCompass>
  saveStoryCompass: (projectPath: string, compass: StoryCompass) => Promise<void>
  loadStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  saveStatus?: (projectPath: string, status: NovelSessionStatus) => Promise<void>
  loadEncounterMatrix?: (projectPath: string) => Promise<EncounterMatrixStore>
  saveEncounterMatrix?: (projectPath: string, store: EncounterMatrixStore) => Promise<void>
  loadResourceLedger?: (projectPath: string) => Promise<ResourceLedgerStore>
  saveResourceLedger?: (projectPath: string, store: ResourceLedgerStore) => Promise<void>
  loadSnapshot?: (projectPath: string, chapterNumber: number) => Promise<ChapterSnapshot | null>
  listSnapshotHistory?: (projectPath: string, chapterNumber: number) => Promise<SnapshotHistoryEntry[]>
  deleteChapterSnapshots?: (projectPath: string, chapterNumber: number) => Promise<void>
  restoreSnapshotHistory?: (projectPath: string, chapterNumber: number, historyFileName: string) => Promise<void>
  removeStagedSnapshot?: (projectPath: string, chapterNumber: number) => Promise<void>
  archiveStaleDrafts?: (projectPath: string, options?: ArchiveStaleDraftsOptions) => Promise<ArchiveStaleDraftsReport>
  reconcileArchivedDrafts?: (projectPath: string, archivedDraftIds: readonly string[]) => Promise<void>
  readFileText: (path: string) => Promise<string>
  writeFileText: (path: string, content: string) => Promise<void>
  deleteFile: (path: string) => Promise<void>
  listDirectory?: (dirPath: string) => Promise<FileNode[]>
  assertLease?: typeof assertLeaseWritable
  withLock: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  now: () => string
}

export interface RawFileBackupEntry {
  label: string
  path: string
  existed: boolean
  content: string | null
}

export interface DirectoryFilesBackup {
  dirPath: string
  files: Map<string, string>
}

export interface CommitBundleBackups {
  draftFile: { path: string; existed: boolean; content: string | null }
  formalChapter: { path: string; existed: boolean; content: string | null }
  status: NovelSessionStatus | null
  stagedSnapshot: StagedSnapshotSummary | null
  hadCommittedSnapshot: boolean
  preCommitSnapshotHistoryNames: Set<string>
  encounterMatrix: EncounterMatrixStore | null
  resourceLedger: ResourceLedgerStore | null
  characterStates: CharacterStateStore | null; foreshadowing: ForeshadowingStore | null
  subplots: SubplotBoardStore | null; compass: StoryCompass | null
  /** #161.4：4 大域容器 + timeline.json + facts.json（含覆写重提交路径）+ projection-status.json 原始映像备份。 */
  rawTruthFiles: RawFileBackupEntry[]
  /** #161.4：wiki/entities 与 wiki/memory 目录 *.md 写前映像备份。 */
  wikiDirBackups: DirectoryFilesBackup[]
}

export interface CommitBundleTouched {
  draft: boolean; status: boolean; formal: boolean; stagedSnapshot: boolean; inlineStaged: boolean
  snapshot: boolean; char: boolean; fs: boolean; sub: boolean; compass: boolean
}

async function captureOptionalBackup<T>(label: string, loader: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await loader()
  } catch (err) {
    logger.info("mcp:batch-primitives", `${label} unavailable before commit bundle`, { reason: toErrorMessage(err) })
    return fallback
  }
}

function collectMdPathsFromNodes(nodes: readonly FileNode[], out: string[]): void {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) collectMdPathsFromNodes(node.children, out)
    } else if (/\.md$/i.test(node.name)) {
      out.push(node.path)
    }
  }
}

async function captureRawTruthFileBackups(
  root: string,
  deps: ChapterCommitBundleDeps,
): Promise<RawFileBackupEntry[]> {
  return Promise.all(
    SNAPSHOT_TRUTH_REL_PATHS.map(async (rel) => {
      const absPath = `${root}/${rel}`
      return captureOptionalBackup<RawFileBackupEntry>(
        rel,
        async () => ({ label: rel, path: absPath, existed: true, content: await deps.readFileText(absPath) }),
        { label: rel, path: absPath, existed: false, content: null },
      )
    }),
  )
}

async function captureWikiDirBackups(
  root: string,
  deps: ChapterCommitBundleDeps,
): Promise<DirectoryFilesBackup[]> {
  if (!deps.listDirectory) return []
  return Promise.all(
    SNAPSHOT_WIKI_DIRS.map(async (relDir) => {
      const dirPath = `${root}/${relDir}`
      const files = new Map<string, string>()
      try {
        const nodes = await deps.listDirectory!(dirPath)
        const mdPaths: string[] = []
        collectMdPathsFromNodes(nodes, mdPaths)
        await Promise.all(
          mdPaths.map(async (p) => {
            try {
              files.set(p, await deps.readFileText(p))
            } catch (err) {
              logger.warn("mcp:batch-primitives", "captureWikiDirBackups skipped unreadable file", {
                path: p,
                error: toErrorMessage(err),
              })
            }
          }),
        )
      } catch (err) {
        if (!isFileNotFoundError(err)) {
          logger.warn("mcp:batch-primitives", `${relDir} unavailable before commit bundle`, {
            reason: toErrorMessage(err),
          })
        }
      }
      return { dirPath, files }
    }),
  )
}

export async function captureCommitBundleBackups(
  projectPath: string,
  chapterNumber: number,
  draftId: string,
  formalChapterPath: string,
  stagedSnapshot: StagedSnapshotSummary | null,
  flags: { needSnap: boolean; needChar: boolean; needFs: boolean; needSub: boolean; needCompass: boolean },
  deps: ChapterCommitBundleDeps,
): Promise<CommitBundleBackups> {
  const root = projectRoot(projectPath)
  const draftPath = `${root}/.qm-drafts/${draftId}.md`
  const [
    draftFile, formalChapter, status, hadCommittedSnapshot, preCommitSnapshotHistoryNames,
    encounterMatrix, resourceLedger, characterStates, foreshadowing, subplots, compass,
    rawTruthFiles, wikiDirBackups,
  ] = await Promise.all([
    captureOptionalBackup(
      "draft file",
      async () => ({ path: draftPath, existed: true, content: await deps.readFileText(draftPath) }),
      { path: draftPath, existed: false, content: null as string | null },
    ),
    captureOptionalBackup(
      "formal chapter",
      async () => ({ path: formalChapterPath, existed: true, content: await deps.readFileText(formalChapterPath) }),
      { path: formalChapterPath, existed: false, content: null as string | null },
    ),
    deps.loadStatus
      ? captureOptionalBackup("status.json", async () => { const s = await deps.loadStatus!(projectPath); return s ? cloneJson(s) : null }, null)
      : Promise.resolve(null),
    flags.needSnap && deps.loadSnapshot
      ? captureOptionalBackup("chapter snapshot", async () => (await deps.loadSnapshot!(projectPath, chapterNumber)) !== null, false)
      : Promise.resolve(false),
    flags.needSnap && deps.listSnapshotHistory
      ? captureOptionalBackup("snapshot history", async () => new Set((await deps.listSnapshotHistory!(projectPath, chapterNumber)).map((h) => h.fileName)), new Set<string>())
      : Promise.resolve(new Set<string>()),
    flags.needSnap && deps.loadEncounterMatrix
      ? captureOptionalBackup("encounter-matrix", async () => cloneJson(await deps.loadEncounterMatrix!(projectPath)), null)
      : Promise.resolve(null),
    flags.needSnap && deps.loadResourceLedger
      ? captureOptionalBackup("resource-ledger", async () => cloneJson(await deps.loadResourceLedger!(projectPath)), null)
      : Promise.resolve(null),
    flags.needChar ? deps.loadCharacterStates(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needFs ? deps.loadForeshadowingTracker(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needSub ? deps.loadSubplotBoard(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needCompass ? deps.loadStoryCompass(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needSnap ? captureRawTruthFileBackups(root, deps) : Promise.resolve<RawFileBackupEntry[]>([]),
    flags.needSnap ? captureWikiDirBackups(root, deps) : Promise.resolve<DirectoryFilesBackup[]>([]),
  ])
  return {
    draftFile, formalChapter, status, stagedSnapshot, hadCommittedSnapshot, preCommitSnapshotHistoryNames,
    encounterMatrix, resourceLedger, characterStates, foreshadowing, subplots, compass,
    rawTruthFiles, wikiDirBackups,
  }
}

type RollbackStepRunner = (label: string, fn: () => Promise<void>) => Promise<void>

async function rollbackSnapshotAndFacts(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (!backups.hadCommittedSnapshot) {
    if (deps.deleteChapterSnapshots) {
      await runStep("snapshot-and-facts", () => deps.deleteChapterSnapshots!(projectPath, chapterNumber))
    }
    return
  }
  if (deps.listSnapshotHistory && deps.restoreSnapshotHistory) {
    await runStep("snapshot-history-restore", async () => {
      const historyAfter = await deps.listSnapshotHistory!(projectPath, chapterNumber)
      const newlyArchived = historyAfter.find((h) => !backups.preCommitSnapshotHistoryNames.has(h.fileName))
      if (newlyArchived) {
        await deps.restoreSnapshotHistory!(projectPath, chapterNumber, newlyArchived.fileName)
      }
    })
  }
}

async function rollbackStagedSnapshot(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  touched: CommitBundleTouched, deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (backups.stagedSnapshot) {
    await runStep("staged-snapshot-restore", async () => {
      const snapshot = JSON.parse(backups.stagedSnapshot!.rawSnapshotJson) as Record<string, unknown>
      await deps.runSnapshotStageCandidate(projectPath, {
        chapterNumber,
        ...omitUndefined({ sourceDraftId: backups.stagedSnapshot!.sourceDraftId }),
        snapshot,
      })
    })
    return
  }
  if (touched.inlineStaged && deps.removeStagedSnapshot) {
    await runStep("staged-snapshot-remove", () => deps.removeStagedSnapshot!(projectPath, chapterNumber))
  }
}

async function rollbackDraftAndFormal(
  projectPath: string, backups: CommitBundleBackups, touched: CommitBundleTouched,
  deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (touched.status && backups.status && deps.saveStatus) {
    await runStep("session-status", () => deps.saveStatus!(projectPath, backups.status!))
  }
  if (touched.draft && backups.draftFile.existed && backups.draftFile.content !== null) {
    await runStep("draft-file-restore", () => deps.writeFileText(backups.draftFile.path, backups.draftFile.content!))
  }
  if (!touched.formal) {
    if (!touched.draft) return
    let currentFormal: string
    try {
      currentFormal = await deps.readFileText(backups.formalChapter.path)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("mcp:batch-primitives", "formal chapter probe failed during rollback", {
          path: backups.formalChapter.path,
          error: toErrorMessage(err),
        })
      }
      return
    }
    if (backups.formalChapter.existed && currentFormal === backups.formalChapter.content) return
  }
  if (backups.formalChapter.existed && backups.formalChapter.content !== null) {
    await runStep("formal-chapter-restore", () => deps.writeFileText(backups.formalChapter.path, backups.formalChapter.content!))
    return
  }
  await runStep("formal-chapter-remove", async () => {
    try {
      await deps.deleteFile(backups.formalChapter.path)
    } catch (err) {
      if (isFileNotFoundError(err)) {
        logger.info("mcp:batch-primitives", "formal chapter already absent during rollback", {
          path: backups.formalChapter.path, reason: toErrorMessage(err),
        })
        return
      }
      throw err
    }
  })
}

async function rollbackRawTruthFilesAndWikiDirs(
  backups: CommitBundleBackups,
  deps: ChapterCommitBundleDeps,
  runStep: RollbackStepRunner,
): Promise<void> {
  // #161.4：精准回滚 4 大域容器 + timeline.json + facts.json（含覆写重提交路径）+ projection-status.json
  for (const entry of backups.rawTruthFiles) {
    let currentContent: string | null = null
    let existsNow = false
    try {
      currentContent = await deps.readFileText(entry.path)
      existsNow = true
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("mcp:batch-primitives", "probe truth file during rollback failed", {
          path: entry.path,
          error: toErrorMessage(err),
        })
      }
    }
    if (entry.existed && entry.content !== null) {
      if (!existsNow || currentContent !== entry.content) {
        await runStep(`raw-truth:${entry.label}`, () => deps.writeFileText(entry.path, entry.content!))
      }
    } else if (existsNow) {
      await runStep(`raw-truth-remove:${entry.label}`, async () => {
        try {
          await deps.deleteFile(entry.path)
        } catch (err) {
          if (isFileNotFoundError(err)) {
            logger.info("mcp:batch-primitives", "truth file already absent during rollback", {
              path: entry.path,
              reason: toErrorMessage(err),
            })
            return
          }
          throw err
        }
      })
    }
  }

  // #161.4：回滚 wiki/entities/*.md 与 wiki/memory/*.md（恢复修改的旧文件，清理本次新增文件）
  if (!deps.listDirectory || backups.wikiDirBackups.length === 0) return
  for (const dirBackup of backups.wikiDirBackups) {
    const currentPaths: string[] = []
    try {
      const nodes = await deps.listDirectory(dirBackup.dirPath)
      collectMdPathsFromNodes(nodes, currentPaths)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("mcp:batch-primitives", "listDirectory during wiki dir rollback failed", {
          dirPath: dirBackup.dirPath,
          error: toErrorMessage(err),
        })
      }
    }
    for (const currentPath of currentPaths) {
      if (!dirBackup.files.has(currentPath)) {
        await runStep(`wiki-remove:${currentPath}`, () => deps.deleteFile(currentPath))
      }
    }
    for (const [prevPath, prevContent] of dirBackup.files) {
      let current: string | null = null
      try {
        current = await deps.readFileText(prevPath)
      } catch (err) {
        if (!isFileNotFoundError(err)) {
          logger.warn("mcp:batch-primitives", "read wiki file during rollback failed", {
            path: prevPath,
            error: toErrorMessage(err),
          })
        }
      }
      if (current !== prevContent) {
        await runStep(`wiki-restore:${prevPath}`, () => deps.writeFileText(prevPath, prevContent))
      }
    }
  }
}

export async function rollbackCommitBundle(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  touched: CommitBundleTouched, deps: ChapterCommitBundleDeps,
): Promise<string[]> {
  const errors: string[] = []
  const runStep: RollbackStepRunner = async (label, fn) => {
    try { await fn() } catch (err) {
      const msg = `${label}: ${toErrorMessage(err)}`
      logger.error("mcp:batch-primitives", "commit bundle rollback step failed", { label, error: msg })
      errors.push(msg)
    }
  }
  if (touched.snapshot) await rollbackSnapshotAndFacts(projectPath, chapterNumber, backups, deps, runStep)
  if (touched.compass && backups.compass) await runStep("story-compass", () => deps.saveStoryCompass(projectPath, backups.compass!))
  if (touched.sub && backups.subplots) await runStep("subplot-board", () => deps.saveSubplotBoard(projectPath, backups.subplots!))
  if (touched.fs && backups.foreshadowing) await runStep("foreshadowing-tracker", () => deps.saveForeshadowingTracker(projectPath, backups.foreshadowing!))
  if (touched.char && backups.characterStates) await runStep("character-states", () => deps.saveCharacterStates(projectPath, backups.characterStates!))
  if (touched.snapshot && backups.encounterMatrix && deps.saveEncounterMatrix) {
    await runStep("encounter-matrix", () => deps.saveEncounterMatrix!(projectPath, backups.encounterMatrix!))
  }
  if (touched.snapshot && backups.resourceLedger && deps.saveResourceLedger) {
    await runStep("resource-ledger", () => deps.saveResourceLedger!(projectPath, backups.resourceLedger!))
  }
  if (touched.snapshot) await rollbackRawTruthFilesAndWikiDirs(backups, deps, runStep)
  if (touched.stagedSnapshot) await rollbackStagedSnapshot(projectPath, chapterNumber, backups, touched, deps, runStep)
  await rollbackDraftAndFormal(projectPath, backups, touched, deps, runStep)
  return errors
}

export async function runDeferredStaleDraftArchival(
  projectPath: string, chapterNumber: number, committedSteps: string[],
  warnings: string[], deps: ChapterCommitBundleDeps,
): Promise<ArchiveStaleDraftsReport | null> {
  if (!deps.archiveStaleDrafts) return null
  try {
    const archived = await deps.archiveStaleDrafts(projectPath, {
      keepLatestPerChapter: 1,
      formalChapterNumbers: new Set([chapterNumber]),
      archiveUnreviewedForFormalChapters: true,
      actor: "mcp:chapter.commit_bundle",
    })
    committedSteps.push("draft.archive_stale")
    if (archived.archivedIds.length > 0 && deps.reconcileArchivedDrafts) {
      await deps.reconcileArchivedDrafts(projectPath, archived.archivedIds).catch((err) => {
        logger.warn("mcp:batch-primitives", "reconcileArchivedDraftsInStatus skipped after commit_bundle", {
          chapterNumber, error: toErrorMessage(err),
        })
        warnings.push(`旧草稿归档状态对账跳过：${toErrorMessage(err)}`)
      })
    }
    return archived
  } catch (err) {
    logger.warn("mcp:batch-primitives", "deferred archiveStaleDrafts failed (non-fatal)", {
      chapterNumber, error: toErrorMessage(err),
    })
    warnings.push(`旧草稿归档失败（正式提交已成功）：${toErrorMessage(err)}`)
    return null
  }
}
