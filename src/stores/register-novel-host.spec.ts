import { afterEach, describe, expect, it } from "vitest"
import {
  getActivityStorePort,
  getBookAnalysisStorePort,
  getChatStorePort,
  getFileSyncStorePort,
  getImportProgressStorePort,
  getOutlineChatStorePort,
  getOutlineGenerationStorePort,
  getReviewStorePort,
  getWikiStorePort,
  resetNovelHostPortsForTest,
} from "@/lib/novel/host-port"
import { registerNovelHostPortsFromStores } from "./register-novel-host"
import { useActivityStore } from "./activity-store"
import { useBookAnalysisStore } from "./book-analysis-store"
import { useChatStore } from "./chat-store"
import { useFileSyncStore } from "./file-sync-store"
import { useImportProgressStore } from "./import-progress-store"
import { useOutlineChatStore } from "./outline-chat-store"
import { useOutlineGenerationStore } from "./outline-generation-store"
import { useReviewStore } from "./review-store"
import { useWikiStore } from "./wiki-store"

describe("registerNovelHostPortsFromStores", () => {
  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("wires all nine live Zustand stores into the novel host port registry", () => {
    registerNovelHostPortsFromStores()

    expect(getWikiStorePort()).toBe(useWikiStore)
    expect(getBookAnalysisStorePort()).toBe(useBookAnalysisStore)
    expect(getOutlineChatStorePort()).toBe(useOutlineChatStore)
    expect(getOutlineGenerationStorePort()).toBe(useOutlineGenerationStore)
    expect(getImportProgressStorePort()).toBe(useImportProgressStore)
    expect(getChatStorePort()).toBe(useChatStore)
    expect(getReviewStorePort()).toBe(useReviewStore)
    expect(getActivityStorePort()).toBe(useActivityStore)
    expect(getFileSyncStorePort()).toBe(useFileSyncStore)
  })
})
