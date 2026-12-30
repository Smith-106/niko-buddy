// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * book-analysis-recipe-actions.tsx — 拆书结果页衍生配方预览、一键应用与撤销还原组件 (#169)
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { SlidersHorizontal, RotateCcw, Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { loadWorkflowConfig, type WorkflowConfig } from "@/lib/novel/control-plane"
import {
  applyDerivedRecipe,
  derivePipelineRecipeFromBookAnalysis,
  diffWorkflowConfigRecipe,
  loadLatestRecipeSnapshot,
  rollbackDerivedRecipe,
  type BookStructureProfile,
  type BookStyleProfile,
  type ExtractedCharacter,
  type RecipeDiffItem,
} from "@/lib/novel/book-analysis"

export interface BookAnalysisRecipeActionsProps {
  readonly projectPath?: string
  readonly bookTitle: string
  readonly styleProfile?: BookStyleProfile
  readonly structureProfile?: BookStructureProfile
  readonly characters?: readonly ExtractedCharacter[]
}

const DIFF_FIELD_LABEL_KEYS: Record<RecipeDiffItem["field"], string> = {
  recipe: "bookAnalysis.viewer.recipeActions.fieldRecipe",
  thrillPullPolicy: "bookAnalysis.viewer.recipeActions.fieldReviewPolicy",
  previousChaptersLookback: "bookAnalysis.viewer.recipeActions.fieldLookback",
  styleSidecarTier: "bookAnalysis.viewer.recipeActions.fieldSidecarTier",
  authorStyle: "bookAnalysis.viewer.recipeActions.fieldAuthorStyle",
}

export function BookAnalysisRecipeActions({
  projectPath,
  bookTitle,
  styleProfile,
  structureProfile,
  characters,
}: BookAnalysisRecipeActionsProps) {
  const { t } = useTranslation()
  const [currentConfig, setCurrentConfig] = useState<WorkflowConfig | null>(null)
  const [canRollback, setCanRollback] = useState(false)
  const [busy, setBusy] = useState(false)

  const hasSignals = Boolean(styleProfile || structureProfile || (characters && characters.length > 0))

  const draft = useMemo(
    () =>
      derivePipelineRecipeFromBookAnalysis({
        bookTitle,
        styleProfile,
        structureProfile,
        characters,
      }),
    [bookTitle, styleProfile, structureProfile, characters],
  )

  useEffect(() => {
    let cancelled = false
    if (!projectPath || !hasSignals) {
      setCurrentConfig(null)
      setCanRollback(false)
      return () => { cancelled = true }
    }
    void Promise.all([
      loadWorkflowConfig(projectPath).catch((err) => {
        logger.warn("BookAnalysisRecipeActions", "loadWorkflowConfig failed", { error: toErrorMessage(err) })
        return null
      }),
      loadLatestRecipeSnapshot(projectPath).catch((err) => {
        logger.warn("BookAnalysisRecipeActions", "loadLatestRecipeSnapshot failed", { error: toErrorMessage(err) })
        return null
      }),
    ])
      .then(([cfg, snap]) => {
        if (cancelled) return
        setCurrentConfig(cfg)
        setCanRollback(Boolean(snap))
      })
      .catch((err) => {
        logger.warn("BookAnalysisRecipeActions", "load recipe state failed", { error: toErrorMessage(err) })
      })
    return () => { cancelled = true }
  }, [projectPath, hasSignals])

  const diffItems = useMemo(
    () => diffWorkflowConfigRecipe(currentConfig, draft.recipe),
    [currentConfig, draft.recipe],
  )

  if (!hasSignals) return null

  const handleApply = async () => {
    if (!projectPath || busy) {
      if (!projectPath) toast.error(t("bookAnalysis.viewer.missingProjectInfo"))
      return
    }
    setBusy(true)
    try {
      const res = await applyDerivedRecipe(projectPath, draft.recipe, { sourceBookTitle: bookTitle })
      setCurrentConfig(res.appliedConfig)
      setCanRollback(true)
      useWikiStore.getState().bumpDataVersion()
      toast.success(t("bookAnalysis.viewer.recipeActions.appliedToast", { name: draft.recipe.name }))
    } catch (err) {
      toast.error(t("bookAnalysis.viewer.recipeActions.applyFailedToast", { message: toErrorMessage(err) }))
    } finally {
      setBusy(false)
    }
  }

  const handleRollback = async () => {
    if (!projectPath || busy || !canRollback) return
    setBusy(true)
    try {
      const res = await rollbackDerivedRecipe(projectPath)
      setCurrentConfig(res.restoredConfig)
      setCanRollback(false)
      useWikiStore.getState().bumpDataVersion()
      toast.success(t("bookAnalysis.viewer.recipeActions.rolledBackToast", { name: res.rolledBackRecipeName }))
    } catch (err) {
      toast.error(t("bookAnalysis.viewer.recipeActions.rollbackFailedToast", { message: toErrorMessage(err) }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shrink-0 border-b px-6 py-2.5 bg-muted/15" data-testid="book-analysis-recipe-actions">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <SlidersHorizontal className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-sm font-medium shrink-0">{t("bookAnalysis.viewer.recipeActions.title")}</span>
          <span className="text-xs text-muted-foreground truncate">
            {draft.recipe.name} · {draft.recipe.genreProfileId}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button size="sm" variant="outline" onClick={() => void handleApply()} disabled={busy || !projectPath}>
            <Check className="h-3.5 w-3.5 mr-1 shrink-0" />
            {t("bookAnalysis.viewer.recipeActions.applyBtn")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void handleRollback()} disabled={busy || !projectPath || !canRollback}>
            <RotateCcw className="h-3.5 w-3.5 mr-1 shrink-0" />
            {t("bookAnalysis.viewer.recipeActions.rollbackBtn")}
          </Button>
        </div>
      </div>
      {diffItems.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {diffItems.map((item) => (
            <span key={item.field}>
              <span className="text-foreground">{t(DIFF_FIELD_LABEL_KEYS[item.field])}：</span>
              {item.before} → {item.after}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
