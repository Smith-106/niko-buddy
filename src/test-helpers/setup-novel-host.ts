import { beforeEach } from "vitest"
import {
  registerNovelHostPorts,
  type NovelBookAnalysisStorePort,
  type NovelHostPorts,
  type NovelImportProgressStorePort,
  type NovelOutlineChatStorePort,
  type NovelOutlineGenerationStorePort,
  type NovelWikiStorePort,
} from "@/lib/novel/host-port"

async function syncNovelHostPortsForTest(): Promise<void> {
  const ports: Partial<NovelHostPorts> = {}
  const [wikiMod, bookMod, chatMod, outlineMod, importMod] = await Promise.all([
    import("@/stores/wiki-store").catch(() => null),
    import("@/stores/book-analysis-store").catch(() => null),
    import("@/stores/outline-chat-store").catch(() => null),
    import("@/stores/outline-generation-store").catch(() => null),
    import("@/stores/import-progress-store").catch(() => null),
  ])

  if (wikiMod && "useWikiStore" in wikiMod && wikiMod.useWikiStore) {
    ports.wikiStore = wikiMod.useWikiStore as unknown as NovelWikiStorePort
  }
  if (bookMod && "useBookAnalysisStore" in bookMod && bookMod.useBookAnalysisStore) {
    ports.bookAnalysisStore = bookMod.useBookAnalysisStore as unknown as NovelBookAnalysisStorePort
  }
  if (chatMod && "useOutlineChatStore" in chatMod && chatMod.useOutlineChatStore) {
    ports.outlineChatStore = chatMod.useOutlineChatStore as unknown as NovelOutlineChatStorePort
  }
  if (outlineMod && "useOutlineGenerationStore" in outlineMod && outlineMod.useOutlineGenerationStore) {
    ports.outlineGenerationStore =
      outlineMod.useOutlineGenerationStore as unknown as NovelOutlineGenerationStorePort
  }
  if (importMod && "useImportProgressStore" in importMod && importMod.useImportProgressStore) {
    ports.importProgressStore =
      importMod.useImportProgressStore as unknown as NovelImportProgressStorePort
  }

  registerNovelHostPorts(ports)
}

beforeEach(async () => {
  await syncNovelHostPortsForTest()
})
