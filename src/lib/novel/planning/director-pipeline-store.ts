/**
 * 60 号设计（director-connect）持久化补件（C-glm 共识 D3/D4）：
 * - hasPersistedDirectorState：显式「开书启动」门（缺文件 → 全新管线不再静默冒泡）
 * - ideaInput：书名/题材/核心冲突落盘 director-pipeline.json（不碰 project.json 契约）
 * 走 createAtomicJsonStore（.novel/ 原子写，与 status.json 同目录）。
 */

import { createAtomicJsonStore } from "../projection-store"
import { directorStatePath, isDirectorStateValid } from "./director-orchestrator"
import { createDirectorPipeline, type DirectorPipelineState } from "./director-pipeline"
import { fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "../novel-locks"

export interface DirectorIdeaInput {
  title: string
  genre: string
  coreConflict: string
}

export interface DirectorPersistedFile {
  fileVersion: 1
  state: DirectorPipelineState
  ideaInput: DirectorIdeaInput
}

export const EMPTY_IDEA_INPUT: DirectorIdeaInput = { title: "", genre: "", coreConflict: "" }

function emptyFile(): DirectorPersistedFile {
  return { fileVersion: 1, state: createDirectorPipeline(), ideaInput: EMPTY_IDEA_INPUT }
}

const directorStore = createAtomicJsonStore<DirectorPersistedFile>("director-pipeline.json", emptyFile, {
  currentVersion: 1,
  // Windows Rust read_file 缺文件文案："The system cannot find the file specified. (os error 2)"
  //（对齐 character-state.ts:93 既有先例，含中文 locale 文案）
  isMissingError: (err) =>
    err instanceof Error &&
    /ENOENT|not found|no such file|does not exist|os error 2|系统找不到/i.test(err.message),
})

/** 磁盘上是否已有持久化管线（显式启动门：false → UI 显示「开书启动」）。 */
export async function hasPersistedDirectorState(projectPath: string): Promise<boolean> {
  return fileExists(directorStatePath(projectPath))
}

function normalizeIdeaInput(raw: unknown): DirectorIdeaInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  return {
    title: typeof rec.title === "string" ? rec.title : "",
    genre: typeof rec.genre === "string" ? rec.genre : "",
    coreConflict: typeof rec.coreConflict === "string" ? rec.coreConflict : "",
  }
}

/** 加载持久化文件（缺文件 → 新管线 + 空立意输入；结构损坏 fail-closed 抛错，兼容旧扁平 DirectorPipelineState 自动迁移）。 */
export async function loadDirectorPersisted(projectPath: string): Promise<DirectorPersistedFile> {
  const raw = await directorStore.load(projectPath)
  const filePath = directorStatePath(projectPath)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`导演管线文件结构损坏（${filePath}）：根节点必须为对象`)
  }
  const candidate = raw as unknown as Record<string, unknown>
  if (isDirectorStateValid(candidate.state)) {
    const ideaInput = normalizeIdeaInput(candidate.ideaInput)
    if (!ideaInput) {
      throw new Error(`导演管线文件结构损坏（${filePath}）：ideaInput 必须为对象`)
    }
    return {
      fileVersion: 1,
      state: candidate.state,
      ideaInput,
    }
  }
  if (isDirectorStateValid(raw)) {
    const maybeIdea = normalizeIdeaInput(candidate.ideaInput)
    return {
      fileVersion: 1,
      state: raw,
      ideaInput: maybeIdea ?? EMPTY_IDEA_INPUT,
    }
  }
  throw new Error(`导演管线文件结构损坏（${filePath}）：缺少有效的 state`)
}

/** 原子落盘（.novel/director-pipeline.json）。 */
export async function saveDirectorPersisted(
  projectPath: string,
  file: DirectorPersistedFile,
): Promise<void> {
  await directorStore.save(projectPath, file)
}

/** 保存立意输入（短锁 RMW，只改 ideaInput，管线状态不动，#139.P2c）。 */
export async function saveDirectorIdeaInput(
  projectPath: string,
  ideaInput: DirectorIdeaInput,
): Promise<void> {
  const pp = normalizePath(projectPath)
  await withProjectLock(`director-pipeline:${pp}`, async () => {
    const file = await loadDirectorPersisted(pp)
    await directorStore.save(pp, { ...file, ideaInput })
  })
}
