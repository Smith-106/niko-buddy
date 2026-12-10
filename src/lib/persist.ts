/**
 * Persistent storage for chat history and review items.
 * Writes verified JSON snapshots to `.niko-buddy/` with per-conversation
 * message files and backward-compatible legacy format migration.
 * MIT License — independently implemented.
 */

import { readFile, writeFileAtomic, createDirectory } from "@/commands/fs"
import { withProjectLock } from "@/lib/project-mutex"
import type { ReviewItem } from "@/stores/review-store"
import type { DisplayMessage, Conversation } from "@/stores/chat-store"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

/** DEF-022: 追踪最近加载失败（非 ENOENT / JSON 损坏）的项目，阻断后续自动保存以空数组覆写磁盘原件。 */
const corruptReviewProjects = new Set<string>()
const corruptChatProjects = new Set<string>()

export function __resetPersistCorruptionGuardsForTest(): void {
  corruptReviewProjects.clear()
  corruptChatProjects.clear()
}

function tryParseArrayStrict<T>(content: string, fieldName: string = "items"): { ok: true; data: T[] } | { ok: false } {
  try {
    const parsed = JSON.parse(content)
    if (!Array.isArray(parsed)) {
      console.warn(`persist: 解析数据不是数组，字段: ${fieldName}`)
      return { ok: false }
    }
    return { ok: true, data: parsed as T[] }
  } catch (err) {
    // ISS-20260709-050: 脱敏 — 只记名与 message。
    console.error(`persist: JSON 解析失败，字段: ${fieldName}`, err instanceof Error ? `${err.name}: ${err.message}` : toErrorMessage(err))
    return { ok: false }
  }
}

/** Safely parse a JSON string into an array, returning [] on failure. */
function safeParseArray<T>(content: string, fieldName: string = "items"): T[] {
  const parsed = tryParseArrayStrict<T>(content, fieldName)
  return parsed.ok ? parsed.data : []
}

async function quarantineCorruptFileOrAbort(filePath: string, label: string): Promise<void> {
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return
    }
    throw err
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}`
  await writeFileAtomic(backupPath, raw)
  logger.warn("persist", `Quarantined corrupt ${label} before overwrite`, { filePath, backupPath })
}

/** Ensure the `.niko-buddy/` and `.niko-buddy/chats/` directories exist. */
async function ensureStorageDirs(projectPath: string): Promise<void> {
  await createDirectory(`${projectPath}/.niko-buddy`).catch((err) => { logger.warn("persist", "createDirectory .niko-buddy failed", { projectPath, error: toErrorMessage(err) }) })
  await createDirectory(`${projectPath}/.niko-buddy/chats`).catch((err) => { logger.warn("persist", "createDirectory .niko-buddy/chats failed", { projectPath, error: toErrorMessage(err) }) })
}

/** Save review items as a JSON array to `.niko-buddy/review.json`. */
export async function saveReviewItems(projectPath: string, items: ReviewItem[]): Promise<void> {
  const pp = normalizePath(projectPath)
  const target = `${pp}/.niko-buddy/review.json`
  if (corruptReviewProjects.has(pp)) {
    if (items.length === 0) {
      throw new Error(`Refusing to overwrite unreadable/corrupt ${target} with empty review list`)
    }
    await quarantineCorruptFileOrAbort(target, "review.json")
    corruptReviewProjects.delete(pp)
  }
  await ensureStorageDirs(pp)
  await writeFileAtomic(target, JSON.stringify(items, null, 2))
}

/** Load review items from `.niko-buddy/review.json`, returning [] on error while guarding against empty overwrite. */
export async function loadReviewItems(projectPath: string): Promise<ReviewItem[]> {
  const pp = normalizePath(projectPath)
  try {
    const content = await readFile(`${pp}/.niko-buddy/review.json`)
    const parsed = tryParseArrayStrict<ReviewItem>(content, "reviewItems")
    if (!parsed.ok) {
      corruptReviewProjects.add(pp)
      return []
    }
    corruptReviewProjects.delete(pp)
    return parsed.data
  } catch (err) {
    if (isFileNotFoundError(err)) {
      corruptReviewProjects.delete(pp)
    } else {
      corruptReviewProjects.add(pp)
    }
    logger.warn("persist", "loadReviewItems failed, fallback empty", { projectPath, error: toErrorMessage(err) })
    return []
  }
}

interface PersistedChatData {
  conversations: Conversation[]
  messages: DisplayMessage[]
}

function errorText(error: unknown): string {
  return toErrorMessage(error)
}

/**
 * Write a JSON array to disk and verify it by re-reading and parsing.
 * Throws if the write-then-read cycle fails.
 */
async function writeAndVerifyJsonArray<T>(
  path: string,
  items: T[],
  label: string,
  verify: (parsed: unknown) => boolean,
): Promise<void> {
  await writeFileAtomic(path, JSON.stringify(items, null, 2))

  let raw: string
  try {
    raw = await readFile(path)
  } catch (error) {
    throw new Error(`${label} 写入后回读失败（${path}）：${errorText(error)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} 写入后不是有效 JSON（${path}）：${errorText(error)}`)
  }

  if (!verify(parsed)) {
    throw new Error(`${label} 写入后校验失败（${path}）`)
  }
}

/** Verify a parsed conversation snapshot matches the expected shape. */
function verifyConversationSnapshot(parsed: unknown, expected: Conversation[]): boolean {
  return Array.isArray(parsed)
    && parsed.length === expected.length
    && parsed.every((item, i) => (
      typeof item === "object"
      && item !== null
      && (item as Conversation).id === expected[i]?.id
      && typeof (item as Conversation).title === "string"
    ))
}

/** Verify a parsed message array matches the expected shape. */
function verifyMessageSnapshot(parsed: unknown, expected: DisplayMessage[]): boolean {
  return Array.isArray(parsed)
    && parsed.length === expected.length
    && parsed.every((item, i) => (
      typeof item === "object"
      && item !== null
      && (item as DisplayMessage).id === expected[i]?.id
      && (item as DisplayMessage).conversationId === expected[i]?.conversationId
      && (item as DisplayMessage).role === expected[i]?.role
    ))
}

/**
 * Save chat history: a conversations index file plus per-conversation
 * message files. Serialized under a project-scoped lock to prevent
 * overlapping writes from corrupting state.
 */
export async function saveChatHistory(
  projectPath: string,
  conversations: Conversation[],
  messages: DisplayMessage[],
  maxMessages?: number
): Promise<void> {
  const pp = normalizePath(projectPath)
  await withProjectLock(`${pp}::chat-persist`, async () => {
    const convTarget = `${pp}/.niko-buddy/conversations.json`
    if (corruptChatProjects.has(pp)) {
      if (conversations.length === 0 && messages.length === 0) {
        throw new Error(`Refusing to overwrite unreadable/corrupt ${convTarget} with empty chat history`)
      }
      await quarantineCorruptFileOrAbort(convTarget, "conversations.json")
      corruptChatProjects.delete(pp)
    }
    await ensureStorageDirs(pp)

    await writeAndVerifyJsonArray(
      convTarget,
      conversations,
      "聊天会话索引",
      (parsed) => verifyConversationSnapshot(parsed, conversations),
    )

    const grouped = new Map<string, DisplayMessage[]>()
    for (const msg of messages) {
      const list = grouped.get(msg.conversationId) ?? []
      list.push(msg)
      grouped.set(msg.conversationId, list)
    }

    for (const [convId, msgs] of grouped) {
      const trimmed = msgs.slice(-(maxMessages || 100))
      await writeAndVerifyJsonArray(
        `${pp}/.niko-buddy/chats/${convId}.json`,
        trimmed,
        `聊天消息文件 ${convId}`,
        (parsed) => verifyMessageSnapshot(parsed, trimmed),
      )
    }
  })
}

/**
 * Load chat history from disk. Tries the new per-conversation format first;
 * falls back to legacy combined format and flat-array format for backward
 * compatibility.
 */
export async function loadChatHistory(projectPath: string): Promise<PersistedChatData> {
  const pp = normalizePath(projectPath)
  let convContent: string
  try {
    convContent = await readFile(`${pp}/.niko-buddy/conversations.json`)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      corruptChatProjects.add(pp)
      logger.warn("persist", "conversations.json unreadable; guarding against empty overwrite", {
        projectPath,
        error: toErrorMessage(err),
      })
      return { conversations: [], messages: [] }
    }
    // Legacy format fallback (仅确认 conversations.json 缺失时触发).
    try {
      const content = await readFile(`${pp}/.niko-buddy/chat-history.json`)
      const parsed = JSON.parse(content)

      if (Array.isArray(parsed)) {
        corruptChatProjects.delete(pp)
        const legacy = parsed as DisplayMessage[]
        const defaultConv: Conversation = {
          id: "default",
          title: "Previous Conversations",
          createdAt: legacy[0]?.timestamp ?? Date.now(),
          updatedAt: legacy[legacy.length - 1]?.timestamp ?? Date.now(),
          deAiMode: false,
        }
        const migrated = legacy.map((m) => ({ ...m, conversationId: "default" }))
        return { conversations: [defaultConv], messages: migrated }
      }

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        corruptChatProjects.delete(pp)
        return parsed as PersistedChatData
      }

      console.warn("persist: 聊天历史数据格式无效")
      return { conversations: [], messages: [] }
    } catch (legacyErr) {
      if (isFileNotFoundError(legacyErr)) {
        corruptChatProjects.delete(pp)
      }
      logger.warn("persist", "legacy chat-history.json load failed, fallback empty", { projectPath, error: toErrorMessage(legacyErr) })
      return { conversations: [], messages: [] }
    }
  }

  const parsedConversations = tryParseArrayStrict<Conversation>(convContent, "conversations")
  if (!parsedConversations.ok) {
    corruptChatProjects.add(pp)
    return { conversations: [], messages: [] }
  }
  corruptChatProjects.delete(pp)
  const conversations = parsedConversations.data

  const allMessages: DisplayMessage[] = []
  // PAT-IM: 独立项并行 —— 并发 readFile（Promise.all 保序回填），再按 conversations 原序串行解析/展开，消息顺序不变。
  const chatContents = await Promise.all(
    conversations.map((conv) => readFile(`${pp}/.niko-buddy/chats/${conv.id}.json`).then(
      (msgContent) => ({ ok: true as const, msgContent }),
      (err) => { logger.warn("persist", "read conversation messages failed, skipping", { convId: conv.id, error: toErrorMessage(err) }); return { ok: false as const, msgContent: "" } },
    )),
  )
  for (let chatIndex = 0; chatIndex < conversations.length; chatIndex += 1) {
    const read = chatContents[chatIndex]
    if (!read.ok) continue
    try {
      const msgs = safeParseArray<DisplayMessage>(read.msgContent, "messages")
      allMessages.push(...msgs)
    } catch (err) {
      // 解析会话消息失败，跳过该会话
      logger.warn("persist", "parse conversation messages failed, skipping", { convIndex: chatIndex, error: toErrorMessage(err) })
    }
  }

  return { conversations, messages: allMessages }
}
