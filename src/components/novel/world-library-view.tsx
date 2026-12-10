import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Globe2, Loader2 } from "lucide-react"
import { fileExists } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { WORLD_LAYERS, loadAssetLibraryArtifact, loadAssetLibrarySnapshot, loadSettingProjection, loadWorldBlueprint, saveWorldBlueprint, validateWorldBlueprint } from "@/lib/novel"
import type { WorldBlueprint, WorldLayer, WorldValidation } from "@/lib/novel/canon"
import type { SettingProjection, SettingProjectionLoader } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"
import { toErrorMessage } from "@/lib/utils"
import {
  CORRUPT_BLUEPRINT_ERROR,
  addCrossRefInBlueprint,
  addLayerEntryInBlueprint,
  buildSnapshotFromBlueprint,
  createSeedWorldBlueprint,
  isCorruptWorldBlueprintError,
  removeCrossRefInBlueprint,
  removeLayerEntryInBlueprint,
  updateCrossRefInBlueprint,
  updateLayerEntryInBlueprint,
  updateWorldTypeInBlueprint,
  type WorldCrossRef,
} from "./world-library-helpers"
import {
  WorldCrossRefsSection,
  WorldLayersEditorTable,
  WorldLibraryEmptySeedCard,
  WorldLibraryErrorPanel,
  WorldTypeSummaryEditor,
} from "./world-library-widgets"

/**
 * 世界设定库工作室（Wave 3）：复用 `loadWorldBlueprint` + `validateWorldBlueprint` +
 * `saveWorldBlueprint`（Check #15 单写手合规，零新真源，保存后统一 `bumpDataVersion`）。
 */
export interface WorldBlueprintSnapshot {
  blueprint: WorldBlueprint
  validation: WorldValidation
}

export type WorldBlueprintLoader = (projectPath: string) => Promise<WorldBlueprintSnapshot | null>
export type WorldBlueprintSaver = (projectPath: string, bp: WorldBlueprint) => Promise<void>

export const loadWorldBlueprintSnapshot: WorldBlueprintLoader = async (projectPath) => {
  const blueprint = await loadWorldBlueprint(projectPath)
  if (!blueprint) {
    // 缺文件 = 还没生成（空态）；文件存在却读不出 = 解析/IO 失败（必须进错误态，
    // 不能把「坏了」说成「还没做」——loadWorldBlueprint 默认把两类都收成 null）。
    const exists = await fileExists(`${normalizePath(projectPath)}/.novel/world-blueprint.json`)
    if (exists) {
      throw new Error(CORRUPT_BLUEPRINT_ERROR)
    }
    return null
  }
  return { blueprint, validation: validateWorldBlueprint(blueprint) }
}

/** 结构化关系库视图模型（只读；缺库 -> null）。 */
export interface RelationshipLibrarySnapshotView {
  readonly entries: readonly { from: string; to: string; kind: string; strength?: number; note?: string }[]
}

export type RelationshipLibraryLoader = (projectPath: string) => Promise<RelationshipLibrarySnapshotView | null>

/** 默认装载：读 asset-library 快照；未生成 -> null（不是空数组，避免"已迁移但没数据"混淆）。 */
export const loadRelationshipLibrarySnapshot: RelationshipLibraryLoader = async (projectPath) => {
  const snapshot = await loadAssetLibrarySnapshot(projectPath, "relationship_edge")
  if (!snapshot.present) return null
  const raw = await loadAssetLibraryArtifact(projectPath, "relationship_edge")
  if (!raw) return null
  const rawEntries = raw.entries ?? []
  const entries = rawEntries.map((entry) => {
    const record = entry as { from: string; to: string; kind: string; strength?: number; note?: string }
    return { from: record.from, to: record.to, kind: record.kind, strength: record.strength, note: record.note }
  })
  return { entries }
}

export interface WorldLibraryViewProps {
  /** 测试注入（缺省走真实蓝图读取）。路径取 store 里的 project.path。 */
  loader?: WorldBlueprintLoader
  /** 角色关系只读投影装载（缺省读既有 character-states 真源）。 */
  settingLoader?: SettingProjectionLoader
  /**
   * 结构化关系库装载器（Wave 3B 产物 `.novel/asset-library/relationship_edge.json`）。
   * 未迁移时返回 null —— 此时继续显示三条 N/A，不得假装有类型/强度。
   */
  relationshipLoader?: RelationshipLibraryLoader
  /** 测试注入（缺省走 `@/lib/novel` 的 `saveWorldBlueprint` —— Check #15 单写手入口）。 */
  saver?: WorldBlueprintSaver
}

export function WorldLibraryView({
  loader = loadWorldBlueprintSnapshot,
  settingLoader = loadSettingProjection,
  relationshipLoader = loadRelationshipLibrarySnapshot,
  saver = saveWorldBlueprint,
}: WorldLibraryViewProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [snapshot, setSnapshot] = useState<WorldBlueprintSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [corruptResetPending, setCorruptResetPending] = useState(false)
  const [setting, setSetting] = useState<SettingProjection | null>(null)
  const [settingError, setSettingError] = useState<string | null>(null)
  const [settingLoading, setSettingLoading] = useState(true)
  const [structured, setStructured] = useState<RelationshipLibrarySnapshotView | null>(null)

  const projectPath = project ? normalizePath(project.path) : null

  // 异步安全守卫：防止卸载后写状态、切换项目后旧保存结果污染新项目或连点并发写盘
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  activeProjectPathRef.current = projectPath
  const contextEpochRef = useRef(0)
  const savingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
    }
  }, [])

  // 项目切换时强制重置两步确认待定态、保存错误信息与并发锁
  useEffect(() => {
    savingRef.current = false
    setSaving(false)
    setSaveError(null)
    setCorruptResetPending(false)
    return () => {
      contextEpochRef.current += 1
    }
  }, [projectPath])

  useEffect(() => {
    if (!projectPath) {
      setSnapshot(null)
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setCorruptResetPending(false)
    void loader(projectPath)
      .then((next) => {
        if (!cancelled) setSnapshot(next)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSnapshot(null)
          setError(toErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loader, projectPath, dataVersion, reloadNonce])

  useEffect(() => {
    if (!projectPath) {
      setSetting(null)
      setSettingError(null)
      setSettingLoading(false)
      return
    }
    let cancelled = false
    // 换项目先清空：否则新蓝图先到时，旧的 cast 会挂在新世界下面
    setSetting(null)
    setSettingError(null)
    setSettingLoading(true)
    void settingLoader(projectPath)
      .then((next) => {
        if (!cancelled) setSetting(next)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSetting(null)
          setSettingError(toErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setSettingLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [settingLoader, projectPath, dataVersion])

  useEffect(() => {
    if (!projectPath) {
      setStructured(null)
      return
    }
    let cancelled = false
    setStructured(null)
    void relationshipLoader(projectPath)
      .then((next) => {
        if (!cancelled) setStructured(next)
      })
      .catch(() => {
        // 关系库坏了不阻塞设定中心：按"未迁移"处理（下面显式标注未迁移）
        if (!cancelled) setStructured(null)
      })
    return () => {
      cancelled = true
    }
  }, [relationshipLoader, projectPath, dataVersion])

  const persistBlueprint = async (next: WorldBlueprint): Promise<boolean> => {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || savingRef.current) return false
    const startEpoch = contextEpochRef.current
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      await saver(targetPath, next)
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
        return false
      }
      setSnapshot(buildSnapshotFromBlueprint(next))
      setError(null)
      setCorruptResetPending(false)
      bumpDataVersion?.()
      return true
    } catch (err: unknown) {
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
        return false
      }
      setSaveError(toErrorMessage(err))
      return false
    } finally {
      if (mountedRef.current && contextEpochRef.current === startEpoch) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  const handleCreateSeed = async (worldType: string, mode: "seed" | "empty") => {
    const next = createSeedWorldBlueprint(worldType, mode)
    await persistBlueprint(next)
  }

  const handleConfirmCorruptReset = async () => {
    if (!corruptResetPending) return
    const next = createSeedWorldBlueprint(undefined, "seed")
    await persistBlueprint(next)
  }

  const handleSaveWorldType = async (nextWorldType: string): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(updateWorldTypeInBlueprint(snapshot.blueprint, nextWorldType))
  }

  const handleAddEntry = async (layer: WorldLayer, entry: string): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(addLayerEntryInBlueprint(snapshot.blueprint, layer, entry))
  }

  const handleUpdateEntry = async (
    layer: WorldLayer,
    index: number,
    nextEntry: string,
  ): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(updateLayerEntryInBlueprint(snapshot.blueprint, layer, index, nextEntry))
  }

  const handleDeleteEntry = async (layer: WorldLayer, index: number): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(removeLayerEntryInBlueprint(snapshot.blueprint, layer, index))
  }

  const handleAddCrossRef = async (ref: WorldCrossRef): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(addCrossRefInBlueprint(snapshot.blueprint, ref))
  }

  const handleUpdateCrossRef = async (index: number, ref: WorldCrossRef): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(updateCrossRefInBlueprint(snapshot.blueprint, index, ref))
  }

  const handleDeleteCrossRef = async (index: number): Promise<boolean> => {
    if (!snapshot) return false
    return persistBlueprint(removeCrossRefInBlueprint(snapshot.blueprint, index))
  }

  const isCorruptError = isCorruptWorldBlueprintError(error)
  const layerCount = (layer: WorldLayer): number => snapshot?.blueprint.layers[layer]?.length ?? 0
  const filledLayers = WORLD_LAYERS.filter((layer) => layerCount(layer) > 0).length
  const findings = snapshot?.validation.findings ?? []
  const errors = findings.filter((f) => f.severity === "error")
  const warns = findings.filter((f) => f.severity === "warn")
  const cast = setting?.cast ?? []
  const edges = setting?.edges ?? []
  const structuredEntries = structured?.entries ?? []

  const worldNextStep = !projectPath
    ? t("novel.worldLibrary.nextStepNoProject")
    : loading
      ? null
      : error
        ? isCorruptError
          ? t("novel.worldLibrary.nextStepCorrupt")
          : t("novel.worldLibrary.nextStepError")
        : !snapshot
          ? t("novel.worldLibrary.nextStepEmpty")
          : snapshot.validation.verdict === "complete"
            ? t("novel.worldLibrary.nextStepComplete")
            : t("novel.worldLibrary.nextStepIncomplete")

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="world-library-view">
      <div className="flex items-center gap-2">
        <Globe2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h1 className="text-sm font-semibold">{t("novel.worldLibrary.title")}</h1>
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
          {t("novel.worldLibrary.studioEditable")}
        </span>
      </div>
      {worldNextStep ? <p className="text-sm font-medium">{worldNextStep}</p> : null}

      {!projectPath ? (
        <p className="text-xs text-muted-foreground" data-testid="world-library-no-project">
          {t("novel.worldLibrary.noProject")}
        </p>
      ) : loading ? (
        <p className="flex items-center gap-1 text-xs text-muted-foreground" data-testid="world-library-loading">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          …
        </p>
      ) : error ? (
        <WorldLibraryErrorPanel
          error={error}
          isCorrupt={isCorruptError}
          saving={saving}
          saveError={saveError}
          resetConfirmPending={corruptResetPending}
          onRequestCorruptReset={() => setCorruptResetPending(true)}
          onCancelCorruptReset={() => setCorruptResetPending(false)}
          onConfirmCorruptReset={handleConfirmCorruptReset}
          onRetry={() => setReloadNonce((n) => n + 1)}
        />
      ) : !snapshot ? (
        <WorldLibraryEmptySeedCard
          key={projectPath}
          saving={saving}
          saveError={saveError}
          onCreateSeed={handleCreateSeed}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="world-library-summary">
            <WorldTypeSummaryEditor
              worldType={snapshot.blueprint.worldType}
              saving={saving}
              resetKey={projectPath}
              onSaveWorldType={handleSaveWorldType}
            />
            <span className="text-muted-foreground" data-testid="world-library-layer-count">
              {t("novel.worldLibrary.layerCount", { filled: filledLayers, total: WORLD_LAYERS.length })}
            </span>
            <span
              className={snapshot.validation.verdict === "complete" ? "text-success-foreground" : "text-warning-foreground"}
              data-testid="world-library-verdict"
            >
              {snapshot.validation.verdict === "complete"
                ? t("novel.worldLibrary.verdictComplete")
                : t("novel.worldLibrary.verdictIncomplete")}
            </span>
            <span className="text-muted-foreground" data-testid="world-library-findings-count">
              {t("novel.worldLibrary.findings", { errors: errors.length, warns: warns.length })}
            </span>
          </div>

          {saveError ? (
            <p className="text-xs text-destructive" data-testid="world-library-save-error">
              {t("novel.worldLibrary.saveFailed", { error: saveError })}
            </p>
          ) : null}

          <WorldLayersEditorTable
            blueprint={snapshot.blueprint}
            saving={saving}
            resetKey={projectPath}
            onAddEntry={handleAddEntry}
            onUpdateEntry={handleUpdateEntry}
            onDeleteEntry={handleDeleteEntry}
          />

          <WorldCrossRefsSection
            blueprint={snapshot.blueprint}
            saving={saving}
            resetKey={projectPath}
            onAddCrossRef={handleAddCrossRef}
            onUpdateCrossRef={handleUpdateCrossRef}
            onDeleteCrossRef={handleDeleteCrossRef}
          />

          <div className="flex flex-col gap-1 text-xs" data-testid="world-library-findings">
            <span className="text-xs font-semibold">{t("novel.worldLibrary.findingsTitle")}</span>
            {findings.length === 0 ? (
              <p className="text-muted-foreground" data-testid="world-library-findings-empty">
                {t("novel.worldLibrary.findingsEmpty")}
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {findings.map((finding, index) => (
                  <li
                    key={`${finding.code}-${finding.layer ?? "any"}-${index}`}
                    className={finding.severity === "error" ? "text-destructive" : "text-warning-foreground"}
                    data-testid={`world-library-finding-${index}`}
                  >
                    {finding.message}
                    <span className="sr-only">{finding.code}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 设定中心 3A：角色与关系只读投影（自由文本，缺结构化字段处显式 N/A） */}
          <div className="flex flex-col gap-1 text-xs" data-testid="setting-center">
            <span className="text-xs font-semibold">{t("novel.settingCenter.title")}</span>
            {settingError ? (
              <p className="text-destructive" data-testid="setting-center-error">
                {t("novel.settingCenter.loadFailed")}: {settingError}
              </p>
            ) : settingLoading ? (
              <p className="text-muted-foreground" data-testid="setting-center-loading">
                {t("novel.settingCenter.loading")}
              </p>
            ) : !setting || cast.length === 0 ? (
              <p className="text-muted-foreground" data-testid="setting-center-empty">
                {t("novel.settingCenter.empty")}
              </p>
            ) : (
              <>
                <p className="text-muted-foreground" data-testid="setting-center-summary">
                  {t("novel.settingCenter.summary", {
                    cast: cast.length,
                    edges: edges.length,
                    missing: setting.charactersWithoutRelations,
                  })}
                </p>
                <ul className="flex flex-col gap-0.5" data-testid="setting-center-cast">
                  {cast.map((row) => (
                    <li
                      key={row.name}
                      className="flex flex-wrap items-center gap-1"
                      data-testid={`setting-center-cast-${row.name}`}
                    >
                      <span className="font-medium">{row.name}</span>
                      <span className="text-muted-foreground">
                        {row.location ?? t("novel.settingCenter.na")}
                      </span>
                      <span className="text-muted-foreground">
                        {row.lastChapter === null
                          ? t("novel.settingCenter.lastChapterNa")
                          : t("novel.settingCenter.lastChapter", { chapter: row.lastChapter })}
                      </span>
                      {row.isAlive === false ? (
                        <span className="text-destructive">{t("novel.settingCenter.dead")}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {edges.length === 0 ? (
                  <p className="text-muted-foreground" data-testid="setting-center-edges-empty">
                    {t("novel.settingCenter.edgesEmpty")}
                  </p>
                ) : (
                  <ul className="flex flex-col gap-0.5" data-testid="setting-center-edges">
                    {edges.map((edge, index) => (
                      <li key={`${edge.from}-${edge.to}-${index}`} data-testid={`setting-center-edge-${index}`}>
                        {`${edge.from} → ${edge.to}：${edge.description}`}
                      </li>
                    ))}
                  </ul>
                )}
                {structuredEntries.length > 0 ? (
                  <ul className="flex flex-col gap-0.5" data-testid="setting-center-structured">
                    {structuredEntries.map((edge, index) => (
                      <li key={`${edge.from}-${edge.to}-${index}`} data-testid={`setting-center-structured-${index}`}>
                        {`${edge.from} → ${edge.to} · ${edge.kind}${edge.strength === undefined ? "" : ` · ${edge.strength}`}`}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                  {structuredEntries.length > 0 ? (
                    <li data-testid="setting-center-structured-source">{t("novel.settingCenter.structuredSource")}</li>
                  ) : (
                    <>
                      <li data-testid="setting-center-na-type">{t("novel.settingCenter.naType")}</li>
                      <li data-testid="setting-center-na-strength">{t("novel.settingCenter.naStrength")}</li>
                    </>
                  )}
                  <li data-testid="setting-center-na-graph">{t("novel.settingCenter.naGraph")}</li>
                </ul>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}
