/**
 * 读取指定 bookId 的拆书分析结果（optimize/dedupe-result-loader）
 * 用于 sidebar 打开作品 / 预检命中后打开现有结果，避免两边读盘逻辑重复。
 * 任何子目录（characters / skills）缺失时静默降级为 []。
 * 整个 metadata 读不到时返回 null。
 */
import { readFile, listDirectory } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type {
  BookAnalysisResult,
  BookAnalysisMetadata,
  ExtractedCharacter,
  CharacterSkill,
  BookStyleProfile,
  BookStructureProfile,
} from "./types"
import { loadStructureProfile } from "./story-structure-engine"

/** 读取已提取的作品文风画像（feature/book-style-extraction），不存在时返回 null。 */
export async function loadStyleProfile(bookPath: string): Promise<BookStyleProfile | null> {
  try {
    const raw = await readFile(joinPath(bookPath, "style-profile.json"))
    return JSON.parse(raw) as BookStyleProfile
  } catch (err) {
    logger.warn("Result Loader", "failed to load style profile, fallback null", {
      bookPath,
      error: toErrorMessage(err),
    })
    return null
  }
}

export interface BookAnalysisLoadResult extends BookAnalysisResult {
  /** 读取或 JSON 解析失败而被跳过的角色文件路径清单。 */
  corruptFiles?: string[]
}

export async function loadBookAnalysisResult(
  projectPath: string,
  bookId: string,
): Promise<BookAnalysisLoadResult | null> {
  const bookPath = joinPath(projectPath, "book-analysis", bookId)
  let metadata: BookAnalysisMetadata
  try {
    const raw = await readFile(joinPath(bookPath, "metadata.json"))
    metadata = JSON.parse(raw) as BookAnalysisMetadata
  } catch (err) {
    logger.warn("Result Loader", `读取 metadata 失败`, { bookId, error: toErrorMessage(err) })
    return null
  }

  const characters: ExtractedCharacter[] = []
  const corruptFiles: string[] = []
  try {
    const charactersDir = joinPath(bookPath, "characters")
    const files = await listDirectory(charactersDir)
    // PAT-IM1（ISS-20260709-024）：角色 JSON 彼此独立，并行读取后按目录顺序回填。
    // DEF-W2-070: 将 .catch 挂在 JSON.parse 之后，防止单个损坏角色 JSON 拖垮 Promise.all 清空所有健康角色。
    const jsonFiles = files.filter((f) => !f.is_dir && f.name.endsWith(".json"))
    const parsed = await Promise.all(
      jsonFiles.map((f) =>
        readFile(f.path)
          .then((content) => JSON.parse(content) as ExtractedCharacter)
          .catch((err) => {
            corruptFiles.push(f.path)
            logger.warn("Result Loader", "failed to read or parse character JSON file, skipping", {
              path: f.path,
              error: toErrorMessage(err),
            })
            return null
          }),
      ),
    )
    for (const item of parsed) {
      if (item) characters.push(item)
    }
  } catch (err) {
    logger.warn("Result Loader", "failed to load characters directory, fallback empty", {
      bookId,
      error: toErrorMessage(err),
    })
  }

  const skills: CharacterSkill[] = []
  try {
    const skillsDir = joinPath(bookPath, "skills")
    const files = await listDirectory(skillsDir)
    for (const f of files) {
      if (!f.is_dir && f.name.endsWith(".md")) {
        const content = await readFile(f.path)
        const baseName = f.name.replace(/-skill\.md$/i, "").replace(/\.md$/i, "")
        const character = characters.find(
          (c) => c.name === baseName || f.name.includes(c.name),
        )
        skills.push({
          id: character ? `skill-${character.id}` : `skill-${baseName}`,
          characterId: character?.id ?? baseName,
          characterName: character?.name ?? baseName,
          skillContent: content,
          sourceBook: metadata.title,
          chapterRange: character
            ? [`${character.firstAppearance}`, `${character.lastAppearance}`]
            : [],
          createdAt: metadata.createdAt,
          filePath: f.path,
        })
      }
    }
  } catch (err) {
    logger.warn("Result Loader", "failed to load skills directory, fallback empty", {
      bookId,
      error: toErrorMessage(err),
    })
  }

  const styleProfile = (await loadStyleProfile(bookPath)) ?? undefined
  const structureProfile: BookStructureProfile | undefined =
    (await loadStructureProfile(bookPath)) ?? undefined

  return { metadata, characters, skills, bookId, styleProfile, structureProfile, corruptFiles }
}
