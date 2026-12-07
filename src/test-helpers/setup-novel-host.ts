import { beforeEach } from "vitest"
import {
  registerNovelHostPorts,
  type NovelActivityStorePort,
  type NovelBookAnalysisStorePort,
  type NovelChatStorePort,
  type NovelFileSyncStorePort,
  type NovelHostPorts,
  type NovelImportProgressStorePort,
  type NovelOutlineChatStorePort,
  type NovelOutlineGenerationStorePort,
  type NovelReviewStorePort,
  type NovelWikiStorePort,
} from "@/lib/novel/host-port"

async function syncNovelHostPortsForTest(): Promise<void> {
  const ports: Partial<NovelHostPorts> = {}
  const [wikiMod, bookMod, outlineChatMod, outlineMod, importMod, chatMod, reviewMod, activityMod, fileSyncMod] =
    await Promise.all([
      import("@/stores/wiki-store").catch(() => null),
      import("@/stores/book-analysis-store").catch(() => null),
      import("@/stores/outline-chat-store").catch(() => null),
      import("@/stores/outline-generation-store").catch(() => null),
      import("@/stores/import-progress-store").catch(() => null),
      import("@/stores/chat-store").catch(() => null),
      import("@/stores/review-store").catch(() => null),
      import("@/stores/activity-store").catch(() => null),
      import("@/stores/file-sync-store").catch(() => null),
    ])

  if (wikiMod && "useWikiStore" in wikiMod && wikiMod.useWikiStore) {
    ports.wikiStore = wikiMod.useWikiStore as unknown as NovelWikiStorePort
  }
  if (bookMod && "useBookAnalysisStore" in bookMod && bookMod.useBookAnalysisStore) {
    ports.bookAnalysisStore = bookMod.useBookAnalysisStore as unknown as NovelBookAnalysisStorePort
  }
  if (outlineChatMod && "useOutlineChatStore" in outlineChatMod && outlineChatMod.useOutlineChatStore) {
    ports.outlineChatStore = outlineChatMod.useOutlineChatStore as unknown as NovelOutlineChatStorePort
  }
  if (outlineMod && "useOutlineGenerationStore" in outlineMod && outlineMod.useOutlineGenerationStore) {
    ports.outlineGenerationStore =
      outlineMod.useOutlineGenerationStore as unknown as NovelOutlineGenerationStorePort
  }
  if (importMod && "useImportProgressStore" in importMod && importMod.useImportProgressStore) {
    ports.importProgressStore =
      importMod.useImportProgressStore as unknown as NovelImportProgressStorePort
  }
  if (chatMod && "useChatStore" in chatMod && chatMod.useChatStore) {
    ports.chatStore = chatMod.useChatStore as unknown as NovelChatStorePort
  }
  if (reviewMod && "useReviewStore" in reviewMod && reviewMod.useReviewStore) {
    ports.reviewStore = reviewMod.useReviewStore as unknown as NovelReviewStorePort
  }
  if (activityMod && "useActivityStore" in activityMod && activityMod.useActivityStore) {
    ports.activityStore = activityMod.useActivityStore as unknown as NovelActivityStorePort
  }
  if (fileSyncMod && "useFileSyncStore" in fileSyncMod && fileSyncMod.useFileSyncStore) {
    ports.fileSyncStore = fileSyncMod.useFileSyncStore as unknown as NovelFileSyncStorePort
  }

  registerNovelHostPorts(ports)
}

beforeEach(async () => {
  await syncNovelHostPortsForTest()
})
