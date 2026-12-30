// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useState } from "react"
import { useWikiStore } from "@/stores/wiki-store"

export type CanonEditorMode = "browse" | "correct" | "rules"

export interface CanonWorldTargetBanner {
  readonly sectionId?: string
  readonly layerKey?: string
}

const VALIDATION_SECTIONS = new Set(["validation", "rules", "book-rules"])

/** 去除常见内部实体前缀（如 `ent:`、`pov:`），便于预填至全局重命名输入框。 */
function normalizeCanonEntityLabel(rawId: string | undefined): string {
  if (!rawId) return ""
  return rawId.trim().replace(/^(?:ent|pov|char|loc|org|item):/i, "")
}

/**
 * 承载 CanonEditor 的两项深链编排（外抽以控制 canon-editor.tsx 行数）：
 * 1. #196.14：消费 `wiki-store.worldLibraryTarget` 并立即清空，避免重复跳转；
 * 2. #176.2：驱动实体全局安全重命名弹窗并在完成后自动重载事实表。
 */
export function useCanonWorldTarget(params: {
  setMode: (mode: CanonEditorMode) => void
  reload: () => Promise<void>
}) {
  const { setMode, reload } = params
  const worldLibraryTarget = useWikiStore((s) => s.worldLibraryTarget)
  const setWorldLibraryTarget = useWikiStore((s) => s.setWorldLibraryTarget)
  const [activeWorldTarget, setActiveWorldTarget] = useState<CanonWorldTargetBanner | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameEntityName, setRenameEntityName] = useState("")

  useEffect(() => {
    if (!worldLibraryTarget) return
    const nextBanner: CanonWorldTargetBanner = {
      ...(worldLibraryTarget.sectionId ? { sectionId: worldLibraryTarget.sectionId } : {}),
      ...(worldLibraryTarget.layerKey ? { layerKey: worldLibraryTarget.layerKey } : {}),
    }
    setActiveWorldTarget(nextBanner)
    if (worldLibraryTarget.sectionId && VALIDATION_SECTIONS.has(worldLibraryTarget.sectionId)) {
      setMode("rules")
    } else {
      setMode("browse")
    }
    setWorldLibraryTarget(null)
  }, [setMode, setWorldLibraryTarget, worldLibraryTarget])

  const dismissWorldTarget = useCallback(() => {
    setActiveWorldTarget(null)
  }, [])

  const openRenameForEntity = useCallback((rawEntityId?: string) => {
    setRenameEntityName(normalizeCanonEntityLabel(rawEntityId))
    setRenameOpen(true)
  }, [])

  const handleRenamed = useCallback(() => {
    void reload()
  }, [reload])

  return {
    activeWorldTarget,
    dismissWorldTarget,
    renameOpen,
    setRenameOpen,
    renameEntityName,
    openRenameForEntity,
    handleRenamed,
  }
}
