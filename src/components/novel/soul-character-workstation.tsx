// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * SoulCharacterWorkstation — first-class 3-zone studio host for CharacterWorkstationView
 * mounted under SoulView when `selectedSoulTab === "workstation"`.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useKeyedDebouncedPersist } from "@/hooks/use-debounced-persist"
import { useWikiStore } from "@/stores/wiki-store"
import {
  listBindableNovelCharacters,
  loadCharacterWorkstationStore,
  migrateLegacyWorkstationDrafts,
  saveCharacterWorkstationDraft,
  syncWorkstationDraftToCanonicalEntity,
  toCharacterWorkstationDraftMap,
} from "@/lib/novel/character"
import { loadSettingProjection } from "@/lib/novel/control-plane"
import type { SettingProjection } from "@/lib/novel/control-plane"
import { loadAssetLibraryArtifact, loadAssetLibrarySnapshot } from "@/lib/novel/skills"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  CharacterWorkstationView,
  type CharacterWorkstationItem,
  type StructuredWorkstationRelation,
} from "./character-workstation-view"

interface LoadedStudioBundle {
  characters: CharacterWorkstationItem[]
  projection: SettingProjection | null
  structuredEntries: StructuredWorkstationRelation[]
}

async function loadStructuredRelations(projectPath: string): Promise<StructuredWorkstationRelation[]> {
  try {
    const snapshot = await loadAssetLibrarySnapshot(projectPath, "relationship_edge")
    if (!snapshot.present) return []
    const raw = await loadAssetLibraryArtifact(projectPath, "relationship_edge")
    if (!raw) return []
    return (raw.entries ?? []).map((entry) => {
      const record = entry as StructuredWorkstationRelation
      return {
        from: record.from,
        to: record.to,
        kind: record.kind,
        strength: record.strength,
        note: record.note,
      }
    })
  } catch (error: unknown) {
    logger.warn("[soul-workstation] loadStructuredRelations failed", toErrorMessage(error))
    return []
  }
}

async function loadStudioBundle(projectPath: string): Promise<LoadedStudioBundle> {
  const [projection, bindable, structuredEntries] = await Promise.all([
    loadSettingProjection(projectPath).catch((error: unknown) => {
      logger.warn("[soul-workstation] loadSettingProjection failed", toErrorMessage(error))
      return null
    }),
    listBindableNovelCharacters(projectPath).catch((error: unknown) => {
      logger.warn("[soul-workstation] listBindableNovelCharacters failed", toErrorMessage(error))
      return []
    }),
    loadStructuredRelations(projectPath),
  ])
  const byName = new Map<string, CharacterWorkstationItem>()
  for (const row of projection?.cast ?? []) {
    const name = row.name.trim()
    if (!name) continue
    byName.set(name, {
      id: name,
      name,
      description: row.location ? row.location : undefined,
      appearances: row.relationCount > 0 ? row.relationCount : undefined,
    })
  }
  for (const rawName of bindable) {
    const name = rawName.trim()
    if (!name || byName.has(name)) continue
    byName.set(name, { id: name, name })
  }
  return {
    characters: Array.from(byName.values()),
    projection,
    structuredEntries,
  }
}

const DRAFT_SAVE_DEBOUNCE_MS = 400

async function loadWorkstationDraftStore(projectPath: string) {
  const loaded = await loadCharacterWorkstationStore(projectPath)
  return Object.keys(loaded.entries).length === 0
    ? migrateLegacyWorkstationDrafts(projectPath)
    : loaded
}

function useSoulWorkstationController(
  projectPath: string,
  dataVersion: number,
  bumpDataVersion?: () => void,
) {
  const { t } = useTranslation()
  const [characters, setCharacters] = useState<CharacterWorkstationItem[]>([])
  const [projection, setProjection] = useState<SettingProjection | null>(null)
  const [structuredEntries, setStructuredEntries] = useState<StructuredWorkstationRelation[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(Boolean(projectPath))
  const [committingId, setCommittingId] = useState<string | null>(null)
  const [commitNotice, setCommitNotice] = useState<string | null>(null)
  const [commitError, setCommitError] = useState<string | null>(null)
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())
  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const committingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const { schedule: scheduleDraftPersist, flushAll: flushDraftPersist } = useKeyedDebouncedPersist<{
    projectPath: string
    draft: string
  }>((id, payload) => {
    persistQueueRef.current = persistQueueRef.current
      .then(async () => {
        await saveCharacterWorkstationDraft(payload.projectPath, id, payload.draft)
      })
      .catch((err: unknown) => {
        logger.warn("[soul-workstation] save draft failed", toErrorMessage(err))
        if (mountedRef.current && projectPathRef.current === payload.projectPath) {
          setCommitError(toErrorMessage(err))
        }
      })
  }, DRAFT_SAVE_DEBOUNCE_MS)

  useEffect(() => {
    if (!projectPath) {
      setCharacters([])
      setProjection(null)
      setStructuredEntries([])
      setDrafts({})
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setCommitNotice(null)
    setCommitError(null)
    void Promise.all([loadStudioBundle(projectPath), loadWorkstationDraftStore(projectPath)])
      .then(([loadedBundle, loadedStore]) => {
        if (cancelled) return
        setCharacters(loadedBundle.characters)
        setProjection(loadedBundle.projection)
        setStructuredEntries(loadedBundle.structuredEntries)
        setDrafts(toCharacterWorkstationDraftMap(loadedStore))
      })
      .catch((err: unknown) => {
        logger.warn("[soul-workstation] load studio state failed", toErrorMessage(err))
        if (!cancelled) setCommitError(toErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      flushDraftPersist()
    }
  }, [projectPath, dataVersion, flushDraftPersist])

  const handleDraftChange = useCallback(
    (id: string, draft: string) => {
      setDrafts((prev) => ({ ...prev, [id]: draft }))
      setCommitNotice(null)
      setCommitError(null)
      const currentProjectPath = projectPathRef.current
      if (!currentProjectPath) return
      scheduleDraftPersist(id, { projectPath: currentProjectPath, draft })
    },
    [scheduleDraftPersist],
  )

  const handleActiveCharacterChange = useCallback(() => {
    flushDraftPersist()
    setCommitNotice(null)
    setCommitError(null)
  }, [flushDraftPersist])

  const handleCommit = useCallback(
    async (character: CharacterWorkstationItem, draftText: string) => {
      const currentProjectPath = projectPathRef.current
      if (!currentProjectPath || committingRef.current) return
      committingRef.current = true
      setCommittingId(character.id)
      setCommitNotice(null)
      setCommitError(null)
      try {
        // 先冲刷全部待落盘草稿并等待串行写队列清空，避免提交与防抖写盘竞争
        flushDraftPersist()
        await persistQueueRef.current
        const result = await syncWorkstationDraftToCanonicalEntity(
          currentProjectPath,
          character,
          draftText,
        )
        if (!mountedRef.current || projectPathRef.current !== currentProjectPath) return
        setCommitNotice(t("novel.workstation.commitSuccess", { name: character.name, path: result.entityPath }))
        bumpDataVersion?.()
      } catch (err: unknown) {
        if (mountedRef.current && projectPathRef.current === currentProjectPath) {
          setCommitError(toErrorMessage(err))
        }
      } finally {
        committingRef.current = false
        if (mountedRef.current) {
          setCommittingId(null)
        }
      }
    },
    [bumpDataVersion, flushDraftPersist, t],
  )

  return {
    characters, projection, structuredEntries, drafts, loading,
    committingId, commitNotice, commitError, flushDraftPersist,
    handleDraftChange, handleActiveCharacterChange, handleCommit,
  }
}

export function SoulCharacterWorkstation() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const navigateWithReturn = useWikiStore((s) => s.navigateWithReturn)
  const setSelectedReviewDimension = useWikiStore((s) => s.setSelectedReviewDimension)

  const projectPath = project ? normalizePath(project.path) : ""
  const {
    characters,
    projection,
    structuredEntries,
    drafts,
    loading,
    committingId,
    commitNotice,
    commitError,
    flushDraftPersist,
    handleDraftChange,
    handleActiveCharacterChange,
    handleCommit,
  } = useSoulWorkstationController(projectPath, dataVersion, bumpDataVersion)

  const handleJumpToWorldLibrary = useCallback(() => {
    flushDraftPersist()
    navigateWithReturn?.("worldLibrary", { worldLibraryTarget: { sectionId: "people-relations" } })
  }, [flushDraftPersist, navigateWithReturn])

  const handleJumpToReview = useCallback(() => {
    flushDraftPersist()
    setSelectedReviewDimension?.("character-report")
    navigateWithReturn?.("reviewCenter")
  }, [flushDraftPersist, navigateWithReturn, setSelectedReviewDimension])

  if (!projectPath) {
    return (
      <div className="editorial-studio-canvas flex h-full items-center justify-center p-6">
        <div className="editorial-paper-sheet max-w-md p-6 text-center text-sm text-muted-foreground">
          {t("novel.workstation.studioNoProject")}
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="editorial-studio-canvas flex h-full items-center justify-center p-6">
        <div className="editorial-paper-sheet max-w-md p-6 text-center text-sm text-muted-foreground">
          {t("novel.workstation.studioEmptyLoading")}
        </div>
      </div>
    )
  }

  return (
    <CharacterWorkstationView
      layout="studio"
      characters={characters}
      castRows={projection?.cast}
      relationEdges={projection?.edges}
      structuredEntries={structuredEntries}
      drafts={drafts}
      onBasicDraftChange={handleDraftChange}
      onActiveCharacterChange={handleActiveCharacterChange}
      onCommitToCharacter={handleCommit}
      committingId={committingId}
      commitNotice={commitNotice}
      commitError={commitError}
      onJumpToWorldLibrary={handleJumpToWorldLibrary}
      onJumpToReview={handleJumpToReview}
    />
  )
}
