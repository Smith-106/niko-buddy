// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * book-analysis-import-actions.tsx — 拆书结果页一键导入角色卡与设为目标声纹动作条 (#196.4)
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { UserPlus, AudioWaveform } from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/toast"
import { refreshProjectState } from "@/lib/project-refresh"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { upsertCharacterEntity } from "@/lib/novel/director"
import { setEnabledWritingStyle, upsertWritingStylePreset } from "@/lib/novel/skills"
import { markStyleExemplar } from "@/lib/novel/de-ai"
import type { BookStyleProfile, ExtractedCharacter } from "@/lib/novel/book-analysis"

export interface BookAnalysisImportActionsProps {
  readonly projectPath?: string
  readonly bookTitle: string
  readonly characters: readonly ExtractedCharacter[]
  readonly selectedCharacterIds: ReadonlySet<string>
  readonly selectedCharacter?: ExtractedCharacter | null
  readonly styleProfile?: BookStyleProfile
  readonly onVoiceprintEnabled?: (sourceBook: string) => void
}

function collectTargetCharacters(
  characters: readonly ExtractedCharacter[],
  selectedCharacterIds: ReadonlySet<string>,
  selectedCharacter?: ExtractedCharacter | null,
): ExtractedCharacter[] {
  if (selectedCharacterIds.size > 0) {
    return characters.filter((c) => selectedCharacterIds.has(c.id))
  }
  if (selectedCharacter) return [selectedCharacter]
  return [...characters]
}

function collectVoiceprintSamples(
  styleProfile: BookStyleProfile | undefined,
  characters: readonly ExtractedCharacter[],
  selectedCharacter?: ExtractedCharacter | null,
): Array<{ text: string; markType: "voice" | "style" }> {
  const seen = new Set<string>()
  const out: Array<{ text: string; markType: "voice" | "style" }> = []
  const push = (raw: string | undefined, markType: "voice" | "style") => {
    const text = raw?.trim() ?? ""
    if (!text || seen.has(text) || out.length >= 3) return
    seen.add(text)
    out.push({ text, markType })
  }

  for (const item of styleProfile?.dualModeSamples?.colloquialShortBeat ?? []) {
    push(item?.text, "voice")
  }
  for (const item of styleProfile?.dualModeSamples?.narrativeLongSentence ?? []) {
    push(item?.text, "style")
  }
  for (const sample of styleProfile?.samples ?? []) {
    push(sample, "style")
  }

  if (out.length === 0) {
    const sourceChars = selectedCharacter ? [selectedCharacter] : characters
    for (const c of sourceChars) {
      for (const quote of c.personalityProfile?.quotes ?? []) {
        push(quote, "voice")
      }
      push(c.speechStyle, "voice")
    }
  }
  return out
}

export function BookAnalysisImportActions({
  projectPath,
  bookTitle,
  characters,
  selectedCharacterIds,
  selectedCharacter,
  styleProfile,
  onVoiceprintEnabled,
}: BookAnalysisImportActionsProps) {
  const { t } = useTranslation()
  const [importingCards, setImportingCards] = useState(false)
  const [settingVoiceprint, setSettingVoiceprint] = useState(false)

  const targetCharacters = collectTargetCharacters(characters, selectedCharacterIds, selectedCharacter)
  const voiceSamples = collectVoiceprintSamples(styleProfile, characters, selectedCharacter)
  const canSetVoiceprint = Boolean(styleProfile || voiceSamples.length > 0)

  if (characters.length === 0 && !canSetVoiceprint) return null

  const handleImportCharacterCards = async () => {
    if (!projectPath || importingCards) {
      if (!projectPath) toast.error(t("bookAnalysis.viewer.missingProjectInfo"))
      return
    }
    if (targetCharacters.length === 0) {
      toast.info(t("bookAnalysis.viewer.importActions.noCharactersToImport"))
      return
    }
    setImportingCards(true)
    try {
      let importedCount = 0
      let failedCount = 0
      for (const character of targetCharacters) {
        try {
          await upsertCharacterEntity(projectPath, {
            name: character.name,
            role: character.category || "character",
            desire: character.personalityProfile?.motivation || character.personality || character.description || t("bookAnalysis.viewer.importActions.placeholderTbd"),
            flaw: character.personality || t("bookAnalysis.viewer.importActions.placeholderTbd"),
            summary: character.description || undefined,
            aliases: character.aliases.length > 0 ? character.aliases : undefined,
            relationships: character.relationships.length > 0
              ? character.relationships.map((rel) => ({
                  target: rel.target,
                  relation: rel.relation,
                  ...(rel.description ? { note: rel.description } : {}),
                }))
              : undefined,
          })
          importedCount += 1
        } catch (err) {
          logger.warn("BookAnalysisImportActions", `import character card failed: ${character.name}`, {
            error: toErrorMessage(err),
          })
          failedCount += 1
        }
      }
      await refreshProjectState(projectPath)
      useWikiStore.getState().bumpDataVersion()
      if (failedCount === 0) {
        toast.success(t("bookAnalysis.viewer.importActions.importCardsSuccess", { count: importedCount }))
      } else {
        toast.info(t("bookAnalysis.viewer.importActions.importCardsPartial", { succeeded: importedCount, failed: failedCount }))
      }
    } catch (err) {
      toast.error(t("bookAnalysis.viewer.importActions.importCardsFailed", { message: toErrorMessage(err) }))
    } finally {
      setImportingCards(false)
    }
  }

  const handleSetTargetVoiceprint = async () => {
    if (!projectPath || settingVoiceprint) {
      if (!projectPath) toast.error(t("bookAnalysis.viewer.missingProjectInfo"))
      return
    }
    if (!canSetVoiceprint) {
      toast.info(t("bookAnalysis.viewer.importActions.noVoiceprintData"))
      return
    }
    setSettingVoiceprint(true)
    try {
      if (styleProfile) {
        const preset = await upsertWritingStylePreset(projectPath, {
          name: t("bookAnalysis.viewer.stylePresetName", { title: bookTitle }),
          sourceBook: bookTitle,
          profile: styleProfile,
        })
        await setEnabledWritingStyle(projectPath, preset.id)
        onVoiceprintEnabled?.(bookTitle)
      }
      for (const sample of voiceSamples) {
        await markStyleExemplar(projectPath, {
          chapterId: "book-analysis",
          text: sample.text,
          markType: sample.markType,
          note: t("bookAnalysis.viewer.importActions.voiceprintSampleNote", { title: bookTitle }),
        })
      }
      useWikiStore.getState().bumpDataVersion()
      toast.success(t("bookAnalysis.viewer.importActions.setVoiceprintSuccess", { title: bookTitle }))
    } catch (err) {
      logger.warn("BookAnalysisImportActions", "setTargetVoiceprint failed", { error: toErrorMessage(err) })
      toast.error(t("bookAnalysis.viewer.importActions.setVoiceprintFailed", { message: toErrorMessage(err) }))
    } finally {
      setSettingVoiceprint(false)
    }
  }

  return (
    <div
      className="shrink-0 border-b px-6 py-2 bg-muted/10 flex flex-wrap items-center justify-between gap-2"
      data-testid="book-analysis-import-actions"
    >
      <span className="text-xs text-muted-foreground">
        {t("bookAnalysis.viewer.importActions.hint")}
      </span>
      <div className="flex items-center gap-2 shrink-0">
        <Button
          size="sm"
          variant="outline"
          data-testid="book-analysis-import-characters-btn"
          disabled={importingCards || targetCharacters.length === 0}
          onClick={() => void handleImportCharacterCards()}
        >
          <UserPlus className="h-3.5 w-3.5 mr-1 shrink-0" />
          {importingCards
            ? t("bookAnalysis.viewer.importActions.importingCards")
            : t("bookAnalysis.viewer.importActions.importCardsBtn", { count: targetCharacters.length })}
        </Button>
        <Button
          size="sm"
          variant="outline"
          data-testid="book-analysis-set-voiceprint-btn"
          disabled={settingVoiceprint || !canSetVoiceprint}
          onClick={() => void handleSetTargetVoiceprint()}
        >
          <AudioWaveform className="h-3.5 w-3.5 mr-1 shrink-0" />
          {settingVoiceprint
            ? t("bookAnalysis.viewer.importActions.settingVoiceprint")
            : t("bookAnalysis.viewer.importActions.setVoiceprintBtn")}
        </Button>
      </div>
    </div>
  )
}
