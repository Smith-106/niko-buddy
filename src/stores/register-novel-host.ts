import { registerNovelHostPorts, type NovelHostPorts } from "@/lib/novel/host-port"
import { useActivityStore } from "@/stores/activity-store"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useChatStore } from "@/stores/chat-store"
import { useFileSyncStore } from "@/stores/file-sync-store"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { useOutlineGenerationStore } from "@/stores/outline-generation-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"

/** Bind concrete Zustand stores onto the novel domain's DI port registry. */
export function registerNovelHostPortsFromStores(): void {
  const ports: NovelHostPorts = {
    wikiStore: useWikiStore,
    bookAnalysisStore: useBookAnalysisStore,
    outlineChatStore: useOutlineChatStore,
    outlineGenerationStore: useOutlineGenerationStore,
    importProgressStore: useImportProgressStore,
    chatStore: useChatStore,
    reviewStore: useReviewStore,
    activityStore: useActivityStore,
    fileSyncStore: useFileSyncStore,
  }
  registerNovelHostPorts(ports)
}
