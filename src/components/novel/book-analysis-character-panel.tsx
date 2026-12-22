import { useState } from "react"
import { Link2, Plus, User } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { BookAnalysisLibraryBook } from "@/lib/novel/character"
import { useTranslation } from "react-i18next"

interface BookAnalysisCharacterPanelProps {
  book: BookAnalysisLibraryBook
  selectedCharacterId: string | null
  addingToSoul: boolean
  bindingCharacter?: boolean
  bindableCharacters?: readonly string[]
  onSelectCharacter: (characterId: string) => void
  onAddSelectedSkillsToSoul: (skillId: string) => void
  onBindCharacter?: (characterId: string, targetCharacterName?: string) => void
}

const categoryLabelKeys: Record<string, string> = {
  protagonist: "components.novelB.bookAnalysisCharacterPanel.categoryProtagonist",
  antagonist: "components.novelB.bookAnalysisCharacterPanel.categoryAntagonist",
  supporting: "components.novelB.bookAnalysisCharacterPanel.categorySupporting",
  minor: "components.novelB.bookAnalysisCharacterPanel.categoryMinor",
}

type LibraryCharacter = BookAnalysisLibraryBook["characters"][number]
type LibrarySkill = BookAnalysisLibraryBook["skills"][number]
type TranslateFn = ReturnType<typeof useTranslation>["t"]

function CharacterPanelHeader({
  selectedCharacter,
  selectedSkill,
  selectedAuraAdded,
  addingToSoul,
  bindingCharacter,
  bindableCharacters,
  resolvedTargetName,
  onTargetNameChange,
  onAddSelectedSkillsToSoul,
  onBindCharacter,
  t,
}: {
  selectedCharacter: LibraryCharacter | null
  selectedSkill: LibrarySkill | null
  selectedAuraAdded: boolean
  addingToSoul: boolean
  bindingCharacter: boolean
  bindableCharacters?: readonly string[]
  resolvedTargetName: string
  onTargetNameChange: (name: string) => void
  onAddSelectedSkillsToSoul: (skillId: string) => void
  onBindCharacter?: (characterId: string, targetCharacterName?: string) => void
  t: TranslateFn
}) {
  const addButtonLabel = addingToSoul
    ? t("components.novelB.bookAnalysisCharacterPanel.addingToSoul")
    : selectedAuraAdded
      ? t("components.novelB.bookAnalysisCharacterPanel.addedToCustomSoul")
      : t("components.novelB.bookAnalysisCharacterPanel.addToCustomSoul")

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
      <div>
        <h3 className="text-sm font-semibold">{t("bookAnalysis.characterSkill")}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t("bookAnalysis.characterSkillHint")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => selectedSkill && !selectedAuraAdded && onAddSelectedSkillsToSoul(selectedSkill.id)}
          disabled={addingToSoul || !selectedSkill || selectedAuraAdded}
        >
          <Plus className="mr-2 h-4 w-4" />
          {addButtonLabel}
        </Button>
        {selectedCharacter && selectedAuraAdded && onBindCharacter ? (
          <>
            {bindableCharacters && bindableCharacters.length > 0 ? (
              <select
                aria-label={t("bookAnalysis.bindTargetLabel")}
                data-testid="book-analysis-bind-target-select"
                value={resolvedTargetName}
                onChange={(event) => onTargetNameChange(event.target.value)}
                disabled={bindingCharacter}
                className="h-8 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {bindableCharacters.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            ) : null}
            <Button
              size="sm"
              variant="default"
              data-testid="book-analysis-bind-character-btn"
              onClick={() => onBindCharacter(selectedCharacter.id, resolvedTargetName || undefined)}
              disabled={bindingCharacter}
            >
              <Link2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {bindingCharacter ? t("bookAnalysis.bindingToCharacter") : t("bookAnalysis.bindToCharacter")}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  )
}

function CharacterListSidebar({
  book,
  selectedCharacterId,
  onSelectCharacter,
  t,
}: {
  book: BookAnalysisLibraryBook
  selectedCharacterId: string | undefined
  onSelectCharacter: (characterId: string) => void
  t: TranslateFn
}) {
  return (
    <div className="min-h-0 space-y-2 overflow-y-auto border-r p-3">
      {book.characters.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{t("bookAnalysis.noCharacterData")}</div>
      ) : (
        book.characters.map((character) => {
          const active = selectedCharacterId === character.id
          const hasSkill = book.skills.some((skill) => skill.characterId === character.id || skill.characterName === character.name)
          return (
            <button
              key={character.id}
              type="button"
              onClick={() => onSelectCharacter(character.id)}
              className={`w-full rounded-lg border p-3 text-left transition ${
                active ? "border-primary bg-primary/5" : "hover:bg-muted"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{character.name}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t("components.novelB.bookAnalysisCharacterPanel.characterMeta", {
                      category: categoryLabelKeys[character.category] ? t(categoryLabelKeys[character.category]) : character.category,
                      importance: character.importance,
                    })}
                  </div>
                </div>
                <span className="shrink-0 rounded-full border px-2 py-0.5 text-xs">
                  {hasSkill ? t("components.novelB.bookAnalysisCharacterPanel.skillGenerated") : t("components.novelB.bookAnalysisCharacterPanel.skillNotGenerated")}
                </span>
              </div>
            </button>
          )
        })
      )}
    </div>
  )
}

function CharacterDetailPane({
  selectedCharacter,
  selectedSkill,
  t,
}: {
  selectedCharacter: LibraryCharacter | null
  selectedSkill: LibrarySkill | null
  t: TranslateFn
}) {
  const profile = selectedCharacter?.personalityProfile
  const emptyValue = t("components.novelB.bookAnalysisCharacterPanel.emptyValue")
  const traitCards = selectedCharacter
    ? [
        { label: t("bookAnalysis.personality"), value: profile?.personality || selectedCharacter.personality || emptyValue },
        { label: t("bookAnalysis.speakingStyle"), value: profile?.speechStyle || selectedCharacter.speechStyle || emptyValue },
        { label: t("bookAnalysis.motivation"), value: profile?.motivation || emptyValue },
        { label: t("bookAnalysis.behaviorPattern"), value: profile?.behaviorPatterns || emptyValue },
      ]
    : []

  return (
    <div className="min-h-0 overflow-y-auto p-5">
      {selectedCharacter ? (
        <div className="space-y-5">
          <div>
            <div className="flex items-center gap-2">
              <User className="h-4 w-4 text-primary" />
              <h4 className="text-lg font-semibold">{selectedCharacter.name}</h4>
              <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                {categoryLabelKeys[selectedCharacter.category] ? t(categoryLabelKeys[selectedCharacter.category]) : selectedCharacter.category}
              </span>
            </div>
            {selectedCharacter.description && (
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{selectedCharacter.description}</p>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {traitCards.map((card) => (
              <div key={card.label} className="rounded-md bg-muted/40 p-3 text-sm">
                <div className="font-medium">{card.label}</div>
                <div className="mt-1 text-muted-foreground">{card.value}</div>
              </div>
            ))}
          </div>
          {profile?.quotes && profile.quotes.length > 0 && (
            <div className="rounded-md bg-muted/40 p-3 text-sm">
              <div className="font-medium">{t("bookAnalysis.representativeLine")}</div>
              <div className="mt-1 space-y-1 text-muted-foreground">
                {profile.quotes.map((q, i) => (
                  <div key={`quote-${q.slice(0, 32)}-${i}`}>「{q}」</div>
                ))}
              </div>
            </div>
          )}
          {selectedSkill && (
            <div className="rounded-md bg-muted/40 p-3 text-sm">
              <div className="font-medium">{t("bookAnalysis.skillPreview")}</div>
              <div className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground">
                {selectedSkill.skillContent.slice(0, 800)}{selectedSkill.skillContent.length > 800 ? "..." : ""}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("bookAnalysis.selectCharacterHint")}</div>
      )}
    </div>
  )
}

export function BookAnalysisCharacterPanel({
  book,
  selectedCharacterId,
  addingToSoul,
  bindingCharacter = false,
  bindableCharacters,
  onSelectCharacter,
  onAddSelectedSkillsToSoul,
  onBindCharacter,
}: BookAnalysisCharacterPanelProps) {
  const { t } = useTranslation()
  const [selectedTargetName, setSelectedTargetName] = useState("")
  const selectedCharacter = book.characters.find((character) => character.id === selectedCharacterId) ?? book.characters[0] ?? null
  const selectedSkill = selectedCharacter
    ? book.skills.find((skill) => skill.characterId === selectedCharacter.id || skill.characterName === selectedCharacter.name) ?? null
    : null
  const selectedAuraAdded = selectedCharacter ? book.addedAuraCharacterIds.includes(selectedCharacter.id) : false
  const resolvedTargetName =
    bindableCharacters && bindableCharacters.length > 0
      ? bindableCharacters.includes(selectedTargetName)
        ? selectedTargetName
        : bindableCharacters[0]
      : ""

  return (
    <section className="min-h-0 flex-1 rounded-lg border bg-background">
      <CharacterPanelHeader
        selectedCharacter={selectedCharacter}
        selectedSkill={selectedSkill}
        selectedAuraAdded={selectedAuraAdded}
        addingToSoul={addingToSoul}
        bindingCharacter={bindingCharacter}
        bindableCharacters={bindableCharacters}
        resolvedTargetName={resolvedTargetName}
        onTargetNameChange={setSelectedTargetName}
        onAddSelectedSkillsToSoul={onAddSelectedSkillsToSoul}
        onBindCharacter={onBindCharacter}
        t={t}
      />
      <div className="grid min-h-0 flex-1" style={{ gridTemplateColumns: "minmax(220px, 320px) 1fr" }}>
        <CharacterListSidebar
          book={book}
          selectedCharacterId={selectedCharacter?.id}
          onSelectCharacter={onSelectCharacter}
          t={t}
        />
        <CharacterDetailPane
          selectedCharacter={selectedCharacter}
          selectedSkill={selectedSkill}
          t={t}
        />
      </div>
    </section>
  )
}
