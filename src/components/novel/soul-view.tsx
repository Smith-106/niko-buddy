import { useWikiStore } from "@/stores/wiki-store"
import { SoulDocEditor } from "./soul-doc-editor"
import { CharacterAuraView } from "./character-aura-view"
import { DeAiSkillEditor } from "./de-ai-skill-editor"
import { SoulCharacterWorkstation } from "./soul-character-workstation"

export function SoulView() {
  const selectedSoulId = useWikiStore((s) => s.selectedSoulId)
  const selectedSoulTab = useWikiStore((s) => s.selectedSoulTab)

  if (selectedSoulTab === "workstation") {
    return <SoulCharacterWorkstation />
  }

  if (selectedSoulTab === "character") {
    return <CharacterAuraView hideSidebar />
  }

  if (selectedSoulId === "de-ai-skill") {
    return (
      <div className="flex h-full overflow-y-auto p-6">
        <div className="mx-auto w-full max-w-[1440px] min-w-0">
          <DeAiSkillEditor />
        </div>
      </div>
    )
  }

  if (selectedSoulTab === "project" || selectedSoulId === "project-soul") {
    return (
      <div className="flex h-full overflow-y-auto p-6">
        <div className="mx-auto w-full max-w-[1440px] min-w-0">
          <SoulDocEditor />
        </div>
      </div>
    )
  }

  return <CharacterAuraView hideSidebar />
}
