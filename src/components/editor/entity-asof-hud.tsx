// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * entity-asof-hud.tsx — 零 `[[wikilink]]` 正文实体按当前章截止态只读浮卡（Issue #143.1）。
 *
 * 视觉与架构纪律：
 * - 复用 `WikilinkHoverCard` 语义令牌与定位风格（`fixed z-40 rounded-xl border bg-popover elevation-3`）；
 * - 作为独立 `React.lazy` 子 chunk 按需挂载，内部严禁静态导入 `src/lib/novel/**`；
 * - 打开时仅经 `novel-barrel` 动态 `import("@/lib/novel/character" | "@/lib/novel/memory" | "@/lib/novel/canon")`
 *   调用既有 `resolveCharacterStateAsOf` / `sliceCharacterStateStoreAsOf` / `sliceResourceLedgerAsOf` / `loadEntityAliases`；
 * - 严格按 `asOfChapter` 截断未来态，防未来章地点、死亡、境界或物品转移剧透；纯只读无写盘入口。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { MapPin, Package, ShieldAlert, Sparkles, Tag, User, X } from "lucide-react"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EntityMatchHit } from "@/lib/editor-entity-matcher"
import type { EntityAsofHudState } from "./use-entity-asof-hud"

export interface EntityAsofHudProps {
  readonly state: EntityAsofHudState
  readonly projectPath: string
  readonly onClose: () => void
  readonly onMouseEnter?: () => void
  readonly onMouseLeave?: () => void
}

interface SlicedCharacterProjection {
  readonly characterName: string
  readonly currentLocation: string
  readonly status: string
  readonly equipment: readonly string[]
  readonly abilities: readonly string[]
  readonly cultivationLabel: string | null
  readonly isAlive: boolean | undefined
  readonly lastUpdatedChapter: number
}

interface SlicedResourceProjection {
  readonly item: string
  readonly currentHolder: string
  readonly balanceLabel: string | null
  readonly itemState: string | null
  readonly locationNote: string | null
  readonly acquiredChapter: number
  readonly lastAuditedChapter: number
  readonly latestTransferSummary: string | null
}

interface ResolvedEntityAsOfData {
  readonly character: SlicedCharacterProjection | null
  readonly characterSpoilerGuarded: boolean
  readonly characterTruncatedWindow: boolean
  readonly resource: SlicedResourceProjection | null
  readonly resourceSpoilerGuarded: boolean
  readonly aliases: readonly string[]
  readonly loadError: string | null
}

const EMPTY_RESOLVED_DATA: ResolvedEntityAsOfData = {
  character: null,
  characterSpoilerGuarded: false,
  characterTruncatedWindow: false,
  resource: null,
  resourceSpoilerGuarded: false,
  aliases: [],
  loadError: null,
}

function normalizeLookup(raw: string): string {
  return raw.trim().toLowerCase()
}

function formatCultivationLabel(cultivation?: {
  system?: string
  realm: string
  stage?: string
}): string | null {
  if (!cultivation?.realm?.trim()) return null
  const parts = [cultivation.system?.trim(), cultivation.realm.trim(), cultivation.stage?.trim()].filter(
    (part): part is string => Boolean(part),
  )
  return parts.join(" · ")
}

function formatResourceBalance(balance?: number, unit?: string): string | null {
  if (typeof balance !== "number" || !Number.isFinite(balance)) return null
  return unit?.trim() ? `${balance} ${unit.trim()}` : String(balance)
}

function resolveAliasesForEntity(
  aliasMap: Readonly<Record<string, readonly string[]>>,
  canonicalName: string,
): string[] {
  const target = normalizeLookup(canonicalName)
  for (const [key, list] of Object.entries(aliasMap)) {
    if (normalizeLookup(key) !== target) continue
    return Array.from(new Set(list.map((x) => x.trim()).filter(Boolean)))
  }
  return []
}

async function resolveCharacterSlice(
  projectPath: string,
  canonicalName: string,
  asOfChapter: number,
): Promise<{
  character: SlicedCharacterProjection | null
  spoilerGuarded: boolean
  truncatedWindow: boolean
}> {
  const mod = await import("@/lib/novel/character")
  const store = await mod.loadCharacterStates(projectPath)
  const targetKey = normalizeLookup(canonicalName)
  const raw = store.characters.find((c) => normalizeLookup(c.characterName) === targetKey)
  if (!raw) {
    return { character: null, spoilerGuarded: false, truncatedWindow: false }
  }

  const sliced = mod.resolveCharacterStateAsOf(raw, asOfChapter)
  if (!sliced) {
    const windowCheck = mod.sliceCharacterStateStoreAsOf(
      { characters: [raw], lastUpdated: store.lastUpdated },
      asOfChapter,
    )
    const truncatedWindow = Boolean(
      windowCheck.truncatedCharacters?.some((name) => normalizeLookup(name) === targetKey),
    )
    return { character: null, spoilerGuarded: true, truncatedWindow }
  }

  return {
    character: {
      characterName: sliced.characterName,
      currentLocation: sliced.currentLocation,
      status: sliced.status,
      equipment: sliced.equipment.slice(0, 4),
      abilities: sliced.abilities.slice(0, 4),
      cultivationLabel: formatCultivationLabel(sliced.cultivation),
      isAlive: sliced.isAlive,
      lastUpdatedChapter: sliced.lastUpdatedChapter,
    },
    spoilerGuarded: false,
    truncatedWindow: false,
  }
}

async function resolveResourceSlice(
  projectPath: string,
  canonicalName: string,
  asOfChapter: number,
): Promise<{ resource: SlicedResourceProjection | null; spoilerGuarded: boolean }> {
  const mod = await import("@/lib/novel/memory")
  const ledger = await mod.loadResourceLedger(projectPath)
  const targetNorm = mod.normalizeResourceCanonicalKey(canonicalName)

  const matchesEntry = (entry: { item: string; canonicalKey?: string; aliases?: readonly string[] }): boolean => {
    if (mod.normalizeResourceCanonicalKey(entry.item, entry.canonicalKey) === targetNorm) return true
    if (normalizeLookup(entry.item) === normalizeLookup(canonicalName)) return true
    return Boolean(entry.aliases?.some((a) => normalizeLookup(a) === normalizeLookup(canonicalName)))
  }

  const existsInRaw = ledger.entries.some(matchesEntry)
  const sliced = mod.sliceResourceLedgerAsOf(ledger, asOfChapter)
  const matched = sliced.store.entries.find(matchesEntry)
  if (!matched) {
    return { resource: null, spoilerGuarded: existsInRaw }
  }

  const latestTransfer = matched.transferHistory[matched.transferHistory.length - 1]
  const latestTransferSummary = latestTransfer
    ? `Ch.${latestTransfer.fromChapter} ${latestTransfer.fromHolder || "—"} → ${latestTransfer.toHolder}`
    : null

  return {
    resource: {
      item: matched.item,
      currentHolder: matched.currentHolder,
      balanceLabel: formatResourceBalance(matched.currentBalance, matched.unit),
      itemState: matched.itemState?.trim() || null,
      locationNote: matched.locationNote?.trim() || null,
      acquiredChapter: matched.acquiredChapter,
      lastAuditedChapter: matched.lastAuditedChapter ?? matched.acquiredChapter,
      latestTransferSummary,
    },
    spoilerGuarded: false,
  }
}

async function loadEntityAsOfData(
  projectPath: string,
  hit: EntityMatchHit,
  asOfChapter: number,
): Promise<ResolvedEntityAsOfData> {
  const needCharacter = hit.kinds.includes("character")
  const needResource = hit.kinds.includes("item")

  const [charOutcome, resOutcome, aliasOutcome] = await Promise.allSettled([
    needCharacter
      ? resolveCharacterSlice(projectPath, hit.canonicalName, asOfChapter)
      : Promise.resolve({ character: null, spoilerGuarded: false, truncatedWindow: false }),
    needResource
      ? resolveResourceSlice(projectPath, hit.canonicalName, asOfChapter)
      : Promise.resolve({ resource: null, spoilerGuarded: false }),
    import("@/lib/novel/canon").then((mod) => mod.loadEntityAliases(projectPath)),
  ])

  const errors: string[] = []
  let character: SlicedCharacterProjection | null = null
  let characterSpoilerGuarded = false
  let characterTruncatedWindow = false
  if (charOutcome.status === "fulfilled") {
    character = charOutcome.value.character
    characterSpoilerGuarded = charOutcome.value.spoilerGuarded
    characterTruncatedWindow = charOutcome.value.truncatedWindow
  } else {
    const msg = toErrorMessage(charOutcome.reason)
    logger.warn("[entity-asof-hud] resolveCharacterSlice failed", msg)
    errors.push(msg)
  }

  let resource: SlicedResourceProjection | null = null
  let resourceSpoilerGuarded = false
  if (resOutcome.status === "fulfilled") {
    resource = resOutcome.value.resource
    resourceSpoilerGuarded = resOutcome.value.spoilerGuarded
  } else {
    const msg = toErrorMessage(resOutcome.reason)
    logger.warn("[entity-asof-hud] resolveResourceSlice failed", msg)
    errors.push(msg)
  }

  let aliases: string[] = []
  if (aliasOutcome.status === "fulfilled") {
    aliases = resolveAliasesForEntity(aliasOutcome.value.aliases, hit.canonicalName)
  } else {
    logger.warn("[entity-asof-hud] loadEntityAliases failed", toErrorMessage(aliasOutcome.reason))
  }

  return {
    character,
    characterSpoilerGuarded,
    characterTruncatedWindow,
    resource,
    resourceSpoilerGuarded,
    aliases: aliases.slice(0, 4),
    loadError: errors.length > 0 && !character && !resource ? errors[0]! : null,
  }
}

function CharacterSliceSection({
  character,
}: {
  readonly character: SlicedCharacterProjection
}) {
  const { t } = useTranslation()
  const vitalTone =
    character.isAlive === false
      ? "bg-destructive/12 text-destructive"
      : character.isAlive === true
        ? "bg-success/15 text-success-foreground"
        : "bg-muted text-muted-foreground"

  return (
    <div className="space-y-1.5" data-testid="entity-asof-hud-character">
      <div className="flex flex-wrap items-center gap-1.5">
        {character.isAlive !== undefined ? (
          <span className={`rounded-full px-2 py-0.5 text-[0.625rem] font-medium ${vitalTone}`}>
            {character.isAlive
              ? t("editor.entityAsofHud.alive", { defaultValue: "存活" })
              : t("editor.entityAsofHud.deceased", { defaultValue: "已故" })}
          </span>
        ) : null}
        {character.currentLocation ? (
          <span className="inline-flex items-center gap-0.5 text-[0.6875rem] text-muted-foreground">
            <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{character.currentLocation}</span>
          </span>
        ) : null}
      </div>

      {character.status ? (
        <p className="rounded-lg bg-muted/45 px-2 py-1.5 leading-relaxed text-foreground">
          {character.status}
        </p>
      ) : null}

      {character.cultivationLabel ? (
        <div className="inline-flex items-center gap-1 rounded bg-secondary/80 px-2 py-0.5 text-[0.6875rem] text-foreground">
          <Sparkles className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
          <span>{character.cultivationLabel}</span>
        </div>
      ) : null}

      {character.equipment.length > 0 ? (
        <div className="text-[0.6875rem] text-muted-foreground">
          <span className="font-medium text-foreground">
            {t("editor.entityAsofHud.equipment", { defaultValue: "随身物品：" })}
          </span>
          <span>{character.equipment.join("、")}</span>
        </div>
      ) : null}

      {character.abilities.length > 0 ? (
        <div className="text-[0.6875rem] text-muted-foreground">
          <span className="font-medium text-foreground">
            {t("editor.entityAsofHud.abilities", { defaultValue: "能力：" })}
          </span>
          <span>{character.abilities.join("、")}</span>
        </div>
      ) : null}

      <div className="text-[0.625rem] tabular-nums text-muted-foreground">
        {t("editor.entityAsofHud.snapshotChapter", {
          chapter: character.lastUpdatedChapter,
          defaultValue: "切片快照更新于第 {{chapter}} 章",
        })}
      </div>
    </div>
  )
}

function ResourceSliceSection({
  resource,
}: {
  readonly resource: SlicedResourceProjection
}) {
  const { t } = useTranslation()

  return (
    <div className="space-y-1.5" data-testid="entity-asof-hud-item">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[0.6875rem]">
        <span className="text-muted-foreground">
          {t("editor.entityAsofHud.holder", { defaultValue: "持有人：" })}
          <strong className="font-medium text-foreground">
            {resource.currentHolder || t("editor.entityAsofHud.unowned", { defaultValue: "无主" })}
          </strong>
        </span>
        {resource.balanceLabel ? (
          <span className="rounded bg-secondary px-1.5 py-0.5 font-medium tabular-nums text-foreground">
            {resource.balanceLabel}
          </span>
        ) : null}
      </div>

      {resource.locationNote || resource.itemState ? (
        <div className="flex flex-wrap gap-1.5 text-[0.6875rem] text-muted-foreground">
          {resource.itemState ? (
            <span className="rounded bg-muted px-1.5 py-0.5">{resource.itemState}</span>
          ) : null}
          {resource.locationNote ? <span>{resource.locationNote}</span> : null}
        </div>
      ) : null}

      {resource.latestTransferSummary ? (
        <p className="rounded-lg bg-muted/45 px-2 py-1 text-[0.6875rem] tabular-nums text-muted-foreground">
          {t("editor.entityAsofHud.latestTransfer", {
            summary: resource.latestTransferSummary,
            defaultValue: "最近流转：{{summary}}",
          })}
        </p>
      ) : null}

      <div className="text-[0.625rem] tabular-nums text-muted-foreground">
        {t("editor.entityAsofHud.resourceChapters", {
          acquired: resource.acquiredChapter,
          audited: resource.lastAuditedChapter,
          defaultValue: "首次获取第 {{acquired}} 章 · 最近对账第 {{audited}} 章",
        })}
      </div>
    </div>
  )
}

function HudBodyContent({
  loading,
  asOfChapter,
  data,
}: {
  readonly loading: boolean
  readonly asOfChapter: number | null
  readonly data: ResolvedEntityAsOfData
}) {
  const { t } = useTranslation()

  if (loading) {
    return (
      <p data-testid="entity-asof-hud-loading" className="text-[0.6875rem] text-muted-foreground">
        {t("common.loading", { defaultValue: "加载中..." })}
      </p>
    )
  }

  if (asOfChapter === null) {
    return (
      <p data-testid="entity-asof-hud-no-chapter" className="leading-relaxed text-muted-foreground">
        {t("editor.entityAsofHud.noChapterHint", {
          defaultValue: "当前文档未识别到章号，已停用未来态回读以防剧透。",
        })}
      </p>
    )
  }

  if (data.loadError) {
    return (
      <p data-testid="entity-asof-hud-error" className="text-destructive">
        {t("editor.entityAsofHud.loadFailed", {
          reason: data.loadError,
          defaultValue: "读取截止态快照失败：{{reason}}",
        })}
      </p>
    )
  }

  const hasVisibleSlice = Boolean(data.character || data.resource)
  const isSpoilerGuarded = !hasVisibleSlice && (data.characterSpoilerGuarded || data.resourceSpoilerGuarded)

  if (isSpoilerGuarded) {
    const message = data.characterTruncatedWindow
      ? t("editor.entityAsofHud.truncatedWindow", {
          chapter: asOfChapter,
          defaultValue: "第 {{chapter}} 章位于已裁剪历史窗口内，已安全隐藏后续章节状态以防误报。",
        })
      : t("editor.entityAsofHud.spoilerGuarded", {
          chapter: asOfChapter,
          defaultValue: "截至第 {{chapter}} 章暂无状态记录，已屏蔽未来章节信息以防剧透。",
        })
    return (
      <div
        data-testid="entity-asof-hud-spoiler-guarded"
        className="flex items-start gap-1.5 rounded-lg border border-border/70 bg-muted/40 p-2 text-[0.6875rem] leading-relaxed text-muted-foreground"
      >
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span>{message}</span>
      </div>
    )
  }

  if (!hasVisibleSlice) {
    return (
      <p data-testid="entity-asof-hud-empty" className="italic text-muted-foreground">
        {t("editor.entityAsofHud.emptySlice", {
          chapter: asOfChapter,
          defaultValue: "截至第 {{chapter}} 章尚未录入该实体的结构化状态。",
        })}
      </p>
    )
  }

  return (
    <div className="space-y-2">
      {data.character ? <CharacterSliceSection character={data.character} /> : null}
      {data.resource ? <ResourceSliceSection resource={data.resource} /> : null}
    </div>
  )
}

/**
 * 独立 React.lazy 只读实体截止态 HUD 浮卡组件。
 */
export function EntityAsofHud({
  state,
  projectPath,
  onClose,
  onMouseEnter,
  onMouseLeave,
}: EntityAsofHudProps) {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<ResolvedEntityAsOfData>(EMPTY_RESOLVED_DATA)

  const hit = state.hit
  const asOfChapter = state.asOfChapter

  useEffect(() => {
    if (!state.open || !hit || !projectPath || asOfChapter === null) {
      setLoading(false)
      setData(EMPTY_RESOLVED_DATA)
      return
    }
    let cancelled = false
    setLoading(true)
    void loadEntityAsOfData(projectPath, hit, asOfChapter)
      .then((resolved) => {
        if (!cancelled) setData(resolved)
      })
      .catch((error: unknown) => {
        const msg = toErrorMessage(error)
        logger.warn("[entity-asof-hud] loadEntityAsOfData failed", msg)
        if (!cancelled) {
          setData({ ...EMPTY_RESOLVED_DATA, loadError: msg })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [state.open, hit, projectPath, asOfChapter])

  if (!state.open || !hit) return null

  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280
  const clampedLeft = Math.max(12, Math.min(state.left, viewportW - 336))

  return (
    <div
      role="dialog"
      aria-label={t("editor.entityAsofHud.ariaLabel", {
        name: hit.canonicalName,
        defaultValue: "{{name}} 截止态只读卡片",
      })}
      data-testid="entity-asof-hud"
      data-as-of-chapter={asOfChapter ?? ""}
      data-entity-kind={hit.kind}
      data-trigger={state.trigger ?? ""}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="fixed z-40 w-[320px] max-w-[calc(100vw-24px)] rounded-xl border border-border/85 bg-popover p-3 text-xs text-popover-foreground elevation-3"
      style={{ left: clampedLeft, top: state.top }}
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5">
              {hit.kind === "character" ? (
                <User className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              ) : (
                <Package className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              )}
              <span className="truncate font-semibold text-foreground">{hit.canonicalName}</span>
            </div>
            {hit.viaAlias ? (
              <div className="text-[0.625rem] text-muted-foreground" data-testid="entity-asof-hud-alias-hit">
                {t("editor.entityAsofHud.matchedAlias", {
                  alias: hit.matchedText,
                  defaultValue: "由别称「{{alias}}」命中",
                })}
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {asOfChapter !== null ? (
              <span
                data-testid="entity-asof-hud-chapter-badge"
                className="rounded bg-secondary px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums text-muted-foreground"
              >
                {t("editor.entityAsofHud.asOfBadge", {
                  chapter: asOfChapter,
                  defaultValue: "截至第 {{chapter}} 章",
                })}
              </span>
            ) : null}
            <button
              type="button"
              data-testid="entity-asof-hud-close"
              aria-label={t("common.close", { defaultValue: "关闭" })}
              onClick={onClose}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <HudBodyContent loading={loading} asOfChapter={asOfChapter} data={data} />

        {data.aliases.length > 0 ? (
          <div className="flex flex-wrap gap-1" data-testid="entity-asof-hud-aliases">
            {data.aliases.map((alias) => (
              <span
                key={alias}
                className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground"
              >
                <Tag className="h-2.5 w-2.5" aria-hidden="true" />
                {alias}
              </span>
            ))}
          </div>
        ) : null}

        <div className="flex items-center justify-between border-t border-border/60 pt-1.5 text-[0.625rem] text-muted-foreground">
          <span>
            {t("editor.entityAsofHud.readOnlyFooter", {
              defaultValue: "只读截止态 · 零剧透",
            })}
          </span>
          <span className="tabular-nums">Alt+Hover / F12</span>
        </div>
      </div>
    </div>
  )
}

export default EntityAsofHud
