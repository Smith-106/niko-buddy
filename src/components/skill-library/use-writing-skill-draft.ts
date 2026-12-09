import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
import type { SkillKind, SkillMode, SkillStage, UserSkill } from "@/lib/novel/skills"
import { hasDraftChanged } from "./writing-skill-helpers"

export interface WritingSkillDraftState {
  draftName: string
  draftDescription: string
  draftContent: string
  draftKind: SkillKind[]
  draftStages: SkillStage[]
  draftModes: SkillMode[]
  draftPriority: number
  draftTags: string[]
  draftCategoryId: string
  isLinkedSkill: boolean
  draftChanged: boolean
  setDraftName: Dispatch<SetStateAction<string>>
  setDraftDescription: Dispatch<SetStateAction<string>>
  setDraftContent: Dispatch<SetStateAction<string>>
  setDraftKind: Dispatch<SetStateAction<SkillKind[]>>
  setDraftStages: Dispatch<SetStateAction<SkillStage[]>>
  setDraftModes: Dispatch<SetStateAction<SkillMode[]>>
  setDraftPriority: Dispatch<SetStateAction<number>>
  setDraftTags: Dispatch<SetStateAction<string[]>>
  setDraftCategoryId: Dispatch<SetStateAction<string>>
  updateDraftDirty: (
    name?: string,
    description?: string,
    content?: string,
    kind?: SkillKind[],
    stages?: SkillStage[],
    modes?: SkillMode[],
    priority?: number,
    tags?: string[],
    categoryId?: string,
  ) => void
}

/** 管理当前选中写作技能的草稿表单字段、同步重置与脏态计算。 */
export function useWritingSkillDraft(
  selectedSkill: UserSkill | null,
  setDraftDirty: (dirty: boolean) => void,
  setMessage: Dispatch<SetStateAction<string>>,
): WritingSkillDraftState {
  const [draftName, setDraftName] = useState("")
  const [draftDescription, setDraftDescription] = useState("")
  const [draftContent, setDraftContent] = useState("")
  const [draftKind, setDraftKind] = useState<SkillKind[]>([])
  const [draftStages, setDraftStages] = useState<SkillStage[]>([])
  const [draftModes, setDraftModes] = useState<SkillMode[]>([])
  const [draftPriority, setDraftPriority] = useState(50)
  const [draftTags, setDraftTags] = useState<string[]>([])
  const [draftCategoryId, setDraftCategoryId] = useState("")

  const isLinkedSkill = selectedSkill?.source === "linked"
  const draftChanged = Boolean(
    selectedSkill && (isLinkedSkill
      ? (draftName.trim() !== selectedSkill.name
        || draftDescription.trim() !== selectedSkill.description
        || draftKind.join("|") !== selectedSkill.kind.join("|")
        || draftStages.join("|") !== selectedSkill.stages.join("|")
        || draftModes.join("|") !== selectedSkill.modes.join("|")
        || draftPriority !== selectedSkill.priority
        || draftTags.join("|") !== selectedSkill.tags.join("|")
        || draftCategoryId !== selectedSkill.categoryId)
      : hasDraftChanged(
        selectedSkill,
        draftName,
        draftDescription,
        draftContent,
        draftKind,
        draftStages,
        draftModes,
        draftPriority,
        draftTags,
        draftCategoryId,
      )),
  )

  const selectedSkillRef = useRef(selectedSkill)
  useEffect(() => {
    selectedSkillRef.current = selectedSkill
  }, [selectedSkill])
  const selectedSkillSyncKey = selectedSkill
    ? `${selectedSkill.id}\0${selectedSkill.name}\0${selectedSkill.description}\0${selectedSkill.content}`
    : ""

  useEffect(() => {
    const skill = selectedSkillRef.current
    if (!skill) {
      setDraftName("")
      setDraftDescription("")
      setDraftContent("")
      setDraftKind([])
      setDraftStages([])
      setDraftModes([])
      setDraftPriority(50)
      setDraftTags([])
      setDraftCategoryId("")
      setDraftDirty(false)
      return
    }
    setDraftName(skill.name)
    setDraftDescription(skill.description)
    setDraftContent(skill.content)
    setDraftKind(skill.kind)
    setDraftStages(skill.stages)
    setDraftModes(skill.modes)
    setDraftPriority(skill.priority)
    setDraftTags(skill.tags)
    setDraftCategoryId(skill.categoryId)
    setDraftDirty(false)
    setMessage("")
  }, [selectedSkillSyncKey, setDraftDirty, setMessage])

  function updateDraftDirty(
    name = draftName,
    description = draftDescription,
    content = draftContent,
    kind = draftKind,
    stages = draftStages,
    modes = draftModes,
    priority = draftPriority,
    tags = draftTags,
    categoryId = draftCategoryId,
  ) {
    setDraftDirty(selectedSkill
      ? hasDraftChanged(selectedSkill, name, description, content, kind, stages, modes, priority, tags, categoryId)
      : false)
  }

  return {
    draftName,
    draftDescription,
    draftContent,
    draftKind,
    draftStages,
    draftModes,
    draftPriority,
    draftTags,
    draftCategoryId,
    isLinkedSkill,
    draftChanged,
    setDraftName,
    setDraftDescription,
    setDraftContent,
    setDraftKind,
    setDraftStages,
    setDraftModes,
    setDraftPriority,
    setDraftTags,
    setDraftCategoryId,
    updateDraftDirty,
  }
}
