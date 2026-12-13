// Copyright (c) 2024 Niko-hub contributors. MIT License.
import { useTranslation } from "react-i18next"
import { Settings2, Sparkles } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { resolveEffectiveChatLlmConfig } from "./chat-panel-llm-config"

export interface ChatPanelEmptyStateProps {
  onSuggest: (text: string) => void
}

// POLISH-08/D2 (odyssey-ui): empty state was a passive icon + two
// muted lines with opacity-stacked text (A11Y-002 contrast hit).
// Replaced with an actionable hero: token-colored icon, readable
// copy, and suggestion chips that one-click create+a conversation
// (onSuggest auto-creates the conversation). Turns a dead-end into
// an on-ramp — especially important for first-run users who don't
// yet know what the chat can do.
// M14-3: peeled from chat-panel.tsx (second incremental slice). Pure
// presentational component; reads novelMode from the store like
// ConversationTabs so the host only passes the single callback.
export function ChatPanelEmptyState({ onSuggest }: ChatPanelEmptyStateProps) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const effectiveLlm = llmConfig
    ? resolveEffectiveChatLlmConfig({ aiChatModel: aiChatModel ?? "", llmConfig, providerConfigs: providerConfigs ?? {} })
    : null
  const modelReady = effectiveLlm ? hasUsableLlm(effectiveLlm) : true

  const suggestions = novelMode
    ? [
        t("novel.chat.suggestWorldview"),
        t("novel.chat.suggestNextChapter"),
        t("novel.chat.suggestCharacterArc"),
      ]
    : [
        t("chat.suggestKnowledgeStructure"),
        t("chat.suggestConceptRelations"),
        t("chat.suggestCompareSources"),
      ]

  return (
    <div className="editorial-studio-canvas subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
      <EditorialEmptyState
        className="min-h-full flex-1 p-4 sm:p-6"
        icon={<Sparkles className="h-5 w-5 text-primary" />}
        title={t(novelMode ? "novel.chat.startNewConversation" : "chat.startNewConversation")}
        description={t(novelMode ? "novel.chat.clickNewChatToBegin" : "chat.clickNewChatToBegin")}
        primaryAction={
          !modelReady && setActiveView
            ? {
                label: t("chat.configureModelCta"),
                testId: "chat-empty-configure-model",
                icon: <Settings2 className="h-3.5 w-3.5" />,
                onClick: () => {
                  setActiveSettingsCategory?.("llm")
                  setActiveView("settings")
                },
              }
            : undefined
        }
      >
        <div className="flex w-full max-w-xl flex-wrap justify-center gap-2 pt-1">
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => onSuggest(suggestion)}
              className="editorial-press rounded-full border border-border/75 bg-background px-3.5 py-1.5 text-xs text-foreground transition-colors hover:border-primary/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {suggestion}
            </button>
          ))}
        </div>
      </EditorialEmptyState>
    </div>
  )
}
