import { afterEach, describe, expect, it } from "vitest"
import {
  getBookAnalysisStorePort,
  getImportProgressStorePort,
  getOutlineChatStorePort,
  getOutlineGenerationStorePort,
  getWikiStorePort,
  resetNovelHostPortsForTest,
} from "@/lib/novel/host-port"
import { registerNovelHostPortsFromStores } from "./register-novel-host"
import { useBookAnalysisStore } from "./book-analysis-store"
import { useImportProgressStore } from "./import-progress-store"
import { useOutlineChatStore } from "./outline-chat-store"
import { useOutlineGenerationStore } from "./outline-generation-store"
import { useWikiStore } from "./wiki-store"

describe("registerNovelHostPortsFromStores", () => {
  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("wires all five live Zustand stores into the novel host port registry", () => {
    registerNovelHostPortsFromStores()

    expect(getWikiStorePort()).toBe(useWikiStore)
    expect(getBookAnalysisStorePort()).toBe(useBookAnalysisStore)
    expect(getOutlineChatStorePort()).toBe(useOutlineChatStore)
    expect(getOutlineGenerationStorePort()).toBe(useOutlineGenerationStore)
    expect(getImportProgressStorePort()).toBe(useImportProgressStore)
  })
})
