import { describe, expect, it } from "vitest"
import {
  MAIN_CONTROL_PREFIX_VERSION,
  POOL_B_CACHE_SCOPE,
  buildPoolBCacheKey,
  buildPromptCacheKey,
  hashStableCacheInput,
  hashToolMask,
} from "./prompt-cache-key"

describe("prompt-cache-key", () => {
  it("同项目同章多次生成稳定且相同的 key（Windows 反斜杠与尾部斜杠归一化）", () => {
    const a = buildPromptCacheKey({
      projectPath: "C:\\Novels\\BookA\\",
      scope: "deep_chapter",
      chapterNumber: 12,
    })
    const b = buildPromptCacheKey({
      projectPath: "c:/novels/booka",
      scope: "deep_chapter",
      chapterNumber: 12,
    })
    expect(a).toBe(b)
    expect(a.startsWith("niko:deep_chapter:ch12:")).toBe(true)
    expect(a.length).toBeLessThanOrEqual(64)
  })

  it("不同项目、不同章号或不同会话生成不同 key", () => {
    const ch1 = buildPromptCacheKey({ projectPath: "/p1", scope: "deep_chapter", chapterNumber: 1 })
    const ch2 = buildPromptCacheKey({ projectPath: "/p1", scope: "deep_chapter", chapterNumber: 2 })
    const p2 = buildPromptCacheKey({ projectPath: "/p2", scope: "deep_chapter", chapterNumber: 1 })
    const c1 = buildPromptCacheKey({ projectId: "id1", scope: "chat", conversationId: "conv-a" })
    const c2 = buildPromptCacheKey({ projectId: "id1", scope: "chat", conversationId: "conv-b" })
    expect(new Set([ch1, ch2, p2, c1, c2]).size).toBe(5)
  })

  it("超长 scope 也能保证不超过 64 字符且保持确定性", () => {
    const key = buildPromptCacheKey({
      projectPath: "/very/long/project",
      scope: "very_long_scope_name_exceeding_sixty_four_characters_total_budget",
      chapterNumber: 999,
    })
    expect(key.length).toBeLessThanOrEqual(64)
    expect(hashStableCacheInput("abc")).toHaveLength(16)
  })

  it("K-05: hashToolMask 对顺序不敏感、对集合变化敏感，且 autonomy 与 chat_continue 独立分区且 <= 64", () => {
    const m1 = hashToolMask(["read_chapter", "write_chapter", "score_chapter"])
    const m2 = hashToolMask(["score_chapter", "read_chapter", "write_chapter", "read_chapter"])
    const m3 = hashToolMask(["read_chapter", "write_chapter"])
    expect(m1).toHaveLength(8)
    expect(m1).toBe(m2)
    expect(m1).not.toBe(m3)

    const keyStd = buildPromptCacheKey({
      projectPath: "/book",
      scope: "main_control",
      subKey: `v${MAIN_CONTROL_PREFIX_VERSION}:${m1}:standard`,
    })
    const keyHigh = buildPromptCacheKey({
      projectPath: "/book",
      scope: "main_control",
      subKey: `v${MAIN_CONTROL_PREFIX_VERSION}:${m1}:high_autonomy`,
    })
    const keyOtherMask = buildPromptCacheKey({
      projectPath: "/book",
      scope: "main_control",
      subKey: `v${MAIN_CONTROL_PREFIX_VERSION}:${m3}:standard`,
    })
    const keyChat = buildPromptCacheKey({ projectId: "id1", scope: "chat", conversationId: "conv-1" })
    const keyContinue = buildPromptCacheKey({ projectId: "id1", scope: "chat_continue", conversationId: "conv-1" })

    expect(new Set([keyStd, keyHigh, keyOtherMask, keyChat, keyContinue]).size).toBe(5)
    for (const k of [keyStd, keyHigh, keyOtherMask, keyChat, keyContinue]) {
      expect(k.length).toBeLessThanOrEqual(64)
    }
  })

  it("Phase2: buildPoolBCacheKey 仅按项目分区且归一路径，不含角色与章号", () => {
    expect(POOL_B_CACHE_SCOPE).toBe("pool_b")
    const a = buildPoolBCacheKey("C:\\Novels\\BookA\\")
    const b = buildPoolBCacheKey("c:/novels/booka")
    const other = buildPoolBCacheKey("C:\\Novels\\BookB")
    expect(a).toBe(b)
    expect(a.startsWith("niko:pool_b:")).toBe(true)
    expect(a.length).toBeLessThanOrEqual(64)
    expect(a).not.toBe(other)
  })
})
