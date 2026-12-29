import { createDirectory, deleteFile, fileExists, listDirectory, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

/** 每章滚动保留的最新备份份数上限（#201.16，防 300 章连载目录无限膨胀）。 */
export const DEFAULT_MAX_BACKUPS_PER_CHAPTER = 5

/**
 * 备份版本来源五标签（63 号共识 §6 缺口 17）：
 * - manual    用户手动保存
 * - llm       LLM 生成（写作主链产物）
 * - campaign  战役/批量连写产物
 * - template  模板/导入路径（draft-importer 等）
 * - migrated  旧格式迁移（无来源元数据的存量备份）
 * 标签写入备份文件名后缀（.niko-buddy/chapter-backups/ 无读端，命名向后兼容：
 * 未传 source 时保持旧格式文件名）。
 */
export type ChapterBackupSource = "manual" | "llm" | "campaign" | "template" | "migrated"

/**
 * 格式化备份时间戳为 YYYYMMDD-HHMMSS-SSS 格式（UTC，精确到毫秒以防同秒覆写）。
 * MIT licensed implementation.
 *
 * @param now - 当前日期对象
 * @returns 格式化的时间戳字符串
 */
function formatBackupTimestamp(now: Date): string {
  const pad2 = (value: number): string => String(value).padStart(2, "0")
  const pad3 = (value: number): string => String(value).padStart(3, "0")
  return [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
    "-",
    pad2(now.getUTCHours()),
    pad2(now.getUTCMinutes()),
    pad2(now.getUTCSeconds()),
    "-",
    pad3(now.getUTCMilliseconds()),
  ].join("")
}

async function resolveUniqueBackupPath(
  backupDir: string,
  baseStem: string,
): Promise<string> {
  const primary = `${backupDir}/${baseStem}.md`
  try {
    if (!(await fileExists(primary))) return primary
    for (let seq = 1; seq <= 99; seq += 1) {
      const candidate = `${backupDir}/${baseStem}-${seq}.md`
      if (!(await fileExists(candidate))) return candidate
    }
  } catch (err) {
    logger.warn("chapter-backup", "fileExists collision check failed, falling back to primary path", {
      primary,
      error: toErrorMessage(err),
    })
  }
  return primary
}

async function pruneOldBackupsForChapter(
  backupDir: string,
  prefix: string,
  maxKeep: number,
): Promise<void> {
  if (!Number.isFinite(maxKeep) || maxKeep <= 0) return
  try {
    const entries = await listDirectory(backupDir)
    const matching = entries
      .filter((node) => !node.is_dir && node.name.startsWith(`${prefix}-`) && node.name.endsWith(".md"))
      .sort((a, b) => b.name.localeCompare(a.name))
    const stale = matching.slice(maxKeep)
    for (const item of stale) {
      try {
        await deleteFile(item.path)
      } catch (err) {
        logger.warn("chapter-backup", "prune stale chapter backup failed (non-fatal)", {
          path: item.path,
          error: toErrorMessage(err),
        })
      }
    }
  } catch (err) {
    logger.warn("chapter-backup", "list backup directory for retention prune failed (non-fatal)", {
      backupDir,
      error: toErrorMessage(err),
    })
  }
}

/**
 * 创建章节文件备份（#201.16：原子写盘 + 毫秒/碰撞去重后缀 + 每章 K 份滚动保留上限）。
 * MIT licensed implementation.
 *
 * @param input - 备份参数
 * @param input.projectPath - 项目根路径
 * @param input.chapterPath - 章节文件路径（仅用于命名参考）
 * @param input.chapterNumber - 章节编号（可选）
 * @param input.content - 章节内容
 * @param input.now - 当前时间（可选，默认使用 new Date()）
 * @returns 备份文件路径
 */
export async function backupChapterFile(input: {
  projectPath: string
  chapterPath: string
  chapterNumber: number | null
  content: string
  now?: Date
  /** 64 号实施 additive: 版本来源五标签（缺省不写后缀，向后兼容）。 */
  source?: ChapterBackupSource
  /** #201.16 additive: 每章滚动保留备份上限（默认 5 份）。 */
  maxBackupsPerChapter?: number
}): Promise<string> {
  const backupDir = `${normalizePath(input.projectPath)}/.niko-buddy/chapter-backups`
  const stamp = formatBackupTimestamp(input.now ?? new Date())
  const prefix = input.chapterNumber && input.chapterNumber > 0
    ? `chapter-${String(input.chapterNumber).padStart(3, "0")}`
    : "chapter-unknown"
  const sourceSuffix = input.source ? `-${input.source}` : ""
  const baseStem = `${prefix}-${stamp}${sourceSuffix}`

  await createDirectory(backupDir)
  const backupPath = await resolveUniqueBackupPath(backupDir, baseStem)
  await writeFileAtomic(backupPath, input.content)
  await pruneOldBackupsForChapter(
    backupDir,
    prefix,
    input.maxBackupsPerChapter ?? DEFAULT_MAX_BACKUPS_PER_CHAPTER,
  )
  return backupPath
}
