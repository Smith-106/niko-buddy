import { registerNovelHostPorts, type NovelHostPorts } from "@/lib/novel/host-port"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { useOutlineGenerationStore } from "@/stores/outline-generation-store"
import { useWikiStore } from "@/stores/wiki-store"

/** Bind concrete Zustand stores onto the novel domain's DI port registry. */
export function registerNovelHostPortsFromStores(): void {
  const ports: NovelHostPorts = {
    wikiStore: useWikiStore,
    bookAnalysisStore: useBookAnalysisStore,
    outlineChatStore: useOutlineChatStore,
    outlineGenerationStore: useOutlineGenerationStore,
    importProgressStore: useImportProgressStore,
  }
  registerNovelHostPorts(ports)
}
