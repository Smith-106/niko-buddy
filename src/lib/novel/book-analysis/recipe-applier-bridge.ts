// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * recipe-applier-bridge.ts — 拆书衍生 PipelineRecipe 原子应用与无损回滚桥 (#169)
 *
 * 纪律：
 * 1. 严禁直接写 `.novel/workflow-config.json`（Check #15 单写手归属 `workflow-config-store.ts`），
 *    全部配置读写一律经 `loadWorkflowConfig` / `saveWorkflowConfig`；
 * 2. Phase 1 原子快照落盘于 `.niko-buddy/recipe-apply-snapshot.json`，记录应用前完整 `WorkflowConfig`；
 * 3. Phase 2 失败时自动回滚快照状态并原样抛错（零静默半态）；
 * 4. 回滚经 `saveWorkflowConfig` 完整恢复快照前的 `WorkflowConfig`（含无 recipe 态）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  loadWorkflowConfig,
  saveWorkflowConfig,
  type WorkflowConfig,
  type WorkflowConfigInput,
} from "../control-plane/workflow-config-store"
import {
  clampPreviousChaptersLookback,
  validateAndNormalizePipelineRecipe,
  type PipelineRecipeV1,
} from "../control-plane/pipeline-recipe"

export const RECIPE_APPLY_SNAPSHOT_FILE = ".niko-buddy/recipe-apply-snapshot.json"

export interface RecipeApplySnapshot {
  readonly schemaVersion: 1
  readonly txId: string
  readonly appliedAt: string
  readonly recipeId: string
  readonly recipeName: string
  readonly sourceBookTitle?: string
  readonly status: "committed" | "rolled_back"
  readonly rolledBackAt?: string
  readonly previousConfig: WorkflowConfig
}

export interface RecipeDiffItem {
  readonly field: "recipe" | "thrillPullPolicy" | "previousChaptersLookback" | "styleSidecarTier" | "authorStyle"
  readonly before: string
  readonly after: string
}

export interface ApplyDerivedRecipeOptions {
  readonly now?: () => string
  readonly sourceBookTitle?: string
}

export interface ApplyDerivedRecipeResult {
  readonly txId: string
  readonly appliedConfig: WorkflowConfig
  readonly snapshot: RecipeApplySnapshot
  readonly diff: readonly RecipeDiffItem[]
}

export interface RollbackDerivedRecipeResult {
  readonly txId: string
  readonly restoredConfig: WorkflowConfig
  readonly rolledBackRecipeId: string
  readonly rolledBackRecipeName: string
}

function defaultNowIso(): string {
  return new Date().toISOString()
}

function buildSnapshotPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/${RECIPE_APPLY_SNAPSHOT_FILE}`
}

function buildSnapshotDir(projectPath: string): string {
  return `${normalizePath(projectPath)}/.niko-buddy`
}

/** 计算当前 WorkflowConfig 与目标衍生 Recipe 之间的关键字段差异（纯函数，供 UI 预览）。 */
export function diffWorkflowConfigRecipe(
  currentConfig: WorkflowConfig | null | undefined,
  nextRecipe: PipelineRecipeV1,
): RecipeDiffItem[] {
  const validated = validateAndNormalizePipelineRecipe(nextRecipe)
  const prevRecipe = currentConfig?.recipe
  const items: RecipeDiffItem[] = []

  const beforeName = prevRecipe ? `${prevRecipe.name} (${prevRecipe.genreProfileId})` : "未启用"
  const afterName = `${validated.name} (${validated.genreProfileId})`
  if (beforeName !== afterName) {
    items.push({ field: "recipe", before: beforeName, after: afterName })
  }

  const beforePolicy = prevRecipe?.review?.thrillPullPolicy ?? "commercial"
  const afterPolicy = validated.review?.thrillPullPolicy ?? "commercial"
  if (beforePolicy !== afterPolicy) {
    items.push({ field: "thrillPullPolicy", before: beforePolicy, after: afterPolicy })
  }

  const beforeLookback = String(clampPreviousChaptersLookback(prevRecipe?.context?.previousChaptersLookback))
  const afterLookback = String(clampPreviousChaptersLookback(validated.context?.previousChaptersLookback))
  if (beforeLookback !== afterLookback) {
    items.push({ field: "previousChaptersLookback", before: beforeLookback, after: afterLookback })
  }

  const beforeTier = prevRecipe?.context?.styleSidecarTier ?? "compressible"
  const afterTier = validated.context?.styleSidecarTier ?? "compressible"
  if (beforeTier !== afterTier) {
    items.push({ field: "styleSidecarTier", before: beforeTier, after: afterTier })
  }

  const beforeAuthor = prevRecipe?.stages?.authorStyle ?? currentConfig?.stageSettings?.authorStyle ?? "plotter"
  const afterAuthor = validated.stages?.authorStyle ?? "plotter"
  if (beforeAuthor !== afterAuthor) {
    items.push({ field: "authorStyle", before: beforeAuthor, after: afterAuthor })
  }

  return items
}

/** 读取最近一次已提交（可撤销）的 Recipe 应用快照；不存在或已回滚则返回 null。 */
export async function loadLatestRecipeSnapshot(projectPath: string): Promise<RecipeApplySnapshot | null> {
  if (!projectPath.trim()) return null
  try {
    const raw = await readFile(buildSnapshotPath(projectPath))
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as RecipeApplySnapshot
    if (!parsed || parsed.schemaVersion !== 1 || parsed.status !== "committed" || !parsed.previousConfig) {
      return null
    }
    return parsed
  } catch (err) {
    logger.warn("RecipeApplierBridge", "loadLatestRecipeSnapshot fallback null", { error: toErrorMessage(err) })
    return null
  }
}

/**
 * 两阶段原子应用衍生 Recipe 至 `.novel/workflow-config.json`（经单写手 `saveWorkflowConfig`）。
 * Phase 1 原子写入前态快照；Phase 2 失败时清理快照并原样上抛错误。
 */
export async function applyDerivedRecipe(
  projectPath: string,
  recipe: PipelineRecipeV1,
  options?: ApplyDerivedRecipeOptions,
): Promise<ApplyDerivedRecipeResult> {
  if (!projectPath.trim()) {
    throw new Error("缺少项目路径，无法应用写作配方")
  }
  const validated = validateAndNormalizePipelineRecipe(recipe)
  const now = options?.now ?? defaultNowIso
  const appliedAt = now()
  const txId = `recipe-${appliedAt.replace(/[^0-9]/g, "").slice(0, 14) || "tx"}-${validated.id.slice(0, 24)}`

  const previousConfig = await loadWorkflowConfig(projectPath)
  const diff = diffWorkflowConfigRecipe(previousConfig, validated)

  const snapshot: RecipeApplySnapshot = {
    schemaVersion: 1,
    txId,
    appliedAt,
    recipeId: validated.id,
    recipeName: validated.name,
    ...(options?.sourceBookTitle ?? validated.sourceBookTitle
      ? { sourceBookTitle: options?.sourceBookTitle ?? validated.sourceBookTitle }
      : {}),
    status: "committed",
    previousConfig,
  }

  // Phase 1：先原子落盘前态快照
  await createDirectory(buildSnapshotDir(projectPath))
  await writeFileAtomic(buildSnapshotPath(projectPath), JSON.stringify(snapshot, null, 2))

  // Phase 2：通过 workflow-config-store 单写手原子落盘新配置
  const nextInput: WorkflowConfigInput = {
    ...previousConfig,
    recipe: validated,
    stageSettings: {
      ...previousConfig.stageSettings,
      ...(validated.stages ?? {}),
    },
    consistencyHardGateLocked: true,
  }

  try {
    const appliedConfig = await saveWorkflowConfig(projectPath, nextInput, { now })
    return { txId, appliedConfig, snapshot, diff }
  } catch (err) {
    // 失败补偿：标记快照回滚态，防止残留悬空快照
    try {
      await writeFileAtomic(
        buildSnapshotPath(projectPath),
        JSON.stringify({ ...snapshot, status: "rolled_back", rolledBackAt: now() }, null, 2),
      )
    } catch (rollbackErr) {
      logger.warn("RecipeApplierBridge", "Failed to revert snapshot after apply error", {
        error: toErrorMessage(rollbackErr),
      })
    }
    throw err
  }
}

/**
 * 根据最近一次已提交快照，无损回滚 `.novel/workflow-config.json` 至应用前完整配置。
 */
export async function rollbackDerivedRecipe(
  projectPath: string,
  options?: { readonly now?: () => string },
): Promise<RollbackDerivedRecipeResult> {
  if (!projectPath.trim()) {
    throw new Error("缺少项目路径，无法撤销还原配方")
  }
  const snapshot = await loadLatestRecipeSnapshot(projectPath)
  if (!snapshot) {
    throw new Error("没有可撤销的配方应用记录")
  }

  const now = options?.now ?? defaultNowIso
  const restoredConfig = await saveWorkflowConfig(projectPath, snapshot.previousConfig, { now })
  const rolledBackSnapshot: RecipeApplySnapshot = {
    ...snapshot,
    status: "rolled_back",
    rolledBackAt: now(),
  }
  await createDirectory(buildSnapshotDir(projectPath))
  await writeFileAtomic(buildSnapshotPath(projectPath), JSON.stringify(rolledBackSnapshot, null, 2))

  return {
    txId: snapshot.txId,
    restoredConfig,
    rolledBackRecipeId: snapshot.recipeId,
    rolledBackRecipeName: snapshot.recipeName,
  }
}
