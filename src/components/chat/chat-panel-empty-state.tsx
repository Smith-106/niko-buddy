// Copyright (c) 2024 Niko-hub contributors. MIT License.
import { useTranslation } from "react-i18next"
import { Settings2, Sparkles } from "lucide-react"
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

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-muted/20 p-4 sm:p-5 subtle-scroll">
      <div className="mx-auto my-auto w-full max-w-md text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Sparkles className="h-5 w-5 shrink-0" />
        </div>
        <h3 className="text-sm font-medium text-foreground sm:text-base">
          {t(novelMode ? "novel.chat.startNewConversation" : "chat.startNewConversation")}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground sm:text-sm">
          {t(novelMode ? "novel.chat.clickNewChatToBegin" : "chat.clickNewChatToBegin")}
        </p>
        {!modelReady && setActiveView ? (
          <div className="mt-3">
            <button
              type="button"
              data-testid="chat-empty-configure-model"
              onClick={() => {
                setActiveSettingsCategory?.("llm")
                setActiveView("settings")
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground elevation-1 transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {t("chat.configureModelCta")}
            </button>
          </div>
        ) : null}
        <div className="mt-3.5 flex flex-wrap justify-center gap-1.5 sm:mt-4 sm:gap-2">
          {(novelMode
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
          ).map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => onSuggest(suggestion)}
              className="rounded-full border border-border bg-background px-3 py-1.5 text-xs text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {suggestion}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
