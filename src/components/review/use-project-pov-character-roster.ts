// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { useEffect, useState } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"

interface ProjectPovCharacterRoster {
  readonly knownCharacters: readonly string[] | undefined
  readonly characterAliases: Readonly<Record<string, readonly string[]>> | undefined
}

export function useProjectPovCharacterRoster(params: {
  readonly projectPath: string
  readonly enabled: boolean
  readonly explicitCharacters?: readonly string[]
  readonly explicitAliases?: Readonly<Record<string, readonly string[]>>
}): ProjectPovCharacterRoster {
  const { projectPath, enabled, explicitCharacters, explicitAliases } = params
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const [loaded, setLoaded] = useState<{
    projectPath: string
    knownCharacters: string[]
    characterAliases: Record<string, string[]>
  } | null>(null)

  useEffect(() => {
    const trimmedProject = projectPath.trim()
    if (!enabled || !trimmedProject || (explicitCharacters !== undefined && explicitAliases !== undefined)) {
      return
    }
    let cancelled = false
    void Promise.allSettled([
      explicitCharacters === undefined
        ? import("@/lib/novel/character").then((mod) => mod.loadCharacterStates(trimmedProject))
        : Promise.resolve(null),
      explicitAliases === undefined
        ? import("@/lib/novel/canon").then((mod) => mod.loadEntityAliases(trimmedProject))
        : Promise.resolve(null),
    ]).then(([charRes, aliasRes]) => {
      if (cancelled) return
      const names = new Set<string>()
      const aliases: Record<string, string[]> = {}
      if (charRes.status === "fulfilled" && charRes.value) {
        for (const ch of charRes.value.characters ?? []) {
          const name = ch.characterName?.trim()
          if (name) names.add(name)
        }
      } else if (charRes.status === "rejected") {
        logger.warn("editorial-review-panel", "loadCharacterStates for POV badge failed", {
          error: toErrorMessage(charRes.reason),
        })
      }
      if (aliasRes.status === "fulfilled" && aliasRes.value) {
        for (const [canonical, list] of Object.entries(aliasRes.value.aliases ?? {})) {
          const trimmedCanonical = canonical.trim()
          if (!trimmedCanonical) continue
          names.add(trimmedCanonical)
          if (Array.isArray(list) && list.length > 0) {
            aliases[trimmedCanonical] = list.map((a) => a.trim()).filter(Boolean)
          }
        }
      } else if (aliasRes.status === "rejected") {
        logger.warn("editorial-review-panel", "loadEntityAliases for POV badge failed", {
          error: toErrorMessage(aliasRes.reason),
        })
      }
      setLoaded({
        projectPath: trimmedProject,
        knownCharacters: Array.from(names),
        characterAliases: aliases,
      })
    })
    return () => {
      cancelled = true
    }
  }, [dataVersion, enabled, explicitAliases, explicitCharacters, projectPath])

  const trimmedProject = projectPath.trim()
  const activeLoaded = loaded && loaded.projectPath === trimmedProject ? loaded : null
  return {
    knownCharacters: explicitCharacters ?? (activeLoaded && activeLoaded.knownCharacters.length > 0 ? activeLoaded.knownCharacters : undefined),
    characterAliases: explicitAliases ?? (activeLoaded && Object.keys(activeLoaded.characterAliases).length > 0 ? activeLoaded.characterAliases : undefined),
  }
}
