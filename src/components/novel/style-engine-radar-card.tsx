// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StyleEngineRadarCard — 风格引擎实装「风格与节奏机械雷达 + 九维文风特征矩阵」（只读）。
 *
 * 零新真源：
 * - 自动只读抽样当前项目 `wiki/chapters/` 下最新章节正文，传入既有 `StyleRadarPanel`；
 * - 实时联动当前选中/启用的 `BookStyleProfile`，以 9 维文风特征胶囊矩阵呈现目标风格。
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Sparkles } from "lucide-react"
import { listDirectory, readFile } from "@/commands/fs"
import type { BookStyleProfile } from "@/lib/novel/character"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import type { FileNode } from "@/types/wiki"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { StyleRadarPanel } from "./style-radar-panel"

export interface StyleTraitBadge {
  readonly key: string
  readonly label: string
  readonly value: string
}

const STYLE_TRAIT_KEYS: ReadonlyArray<keyof BookStyleProfile> = [
  "narrativeVoice",
  "sentenceStyle",
  "dialogueStyle",
  "narrativeDensity",
  "descriptionWeight",
  "emotionRendering",
  "rhetoricDensity",
  "transitionStyle",
  "thematicHabits",
]

function resolveStyleTraitLabel(key: keyof BookStyleProfile, t: TFunction): string {
  switch (key) {
    case "narrativeVoice":
      return t("visualStudio.styleTraits.narrativeVoice")
    case "sentenceStyle":
      return t("visualStudio.styleTraits.sentenceStyle")
    case "dialogueStyle":
      return t("visualStudio.styleTraits.dialogueStyle")
    case "narrativeDensity":
      return t("visualStudio.styleTraits.narrativeDensity")
    case "descriptionWeight":
      return t("visualStudio.styleTraits.descriptionWeight")
    case "emotionRendering":
      return t("visualStudio.styleTraits.emotionRendering")
    case "rhetoricDensity":
      return t("visualStudio.styleTraits.rhetoricDensity")
    case "transitionStyle":
      return t("visualStudio.styleTraits.transitionStyle")
    case "thematicHabits":
      return t("visualStudio.styleTraits.thematicHabits")
    default:
      return String(key)
  }
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/
const EXPLICIT_CHAPTER_NUM_RE = /(?:第\s*(\d+)\s*[章节回话]|(?:ch(?:apter)?)[-_ ]*(\d+))/i
const ALL_DIGITS_RE = /\d+/g

/** 纯函数：从 `BookStyleProfile` 提取非空 9 维文风特征胶囊列表。 */
export function extractStyleTraitBadges(
  profile: BookStyleProfile | null | undefined,
  resolveLabel?: (key: keyof BookStyleProfile) => string,
): StyleTraitBadge[] {
  if (!profile) return []
  const badges: StyleTraitBadge[] = []
  for (const key of STYLE_TRAIT_KEYS) {
    const raw = profile[key]
    if (typeof raw === "string" && raw.trim().length > 0) {
      badges.push({
        key: String(key),
        label: resolveLabel ? resolveLabel(key) : String(key),
        value: raw.trim(),
      })
    }
  }
  return badges
}

function flattenMarkdownNodes(nodes: readonly FileNode[]): FileNode[] {
  const result: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && Array.isArray(node.children)) {
      result.push(...flattenMarkdownNodes(node.children))
      continue
    }
    const lower = node.name.toLowerCase()
    if (!node.is_dir && lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md") {
      result.push(node)
    }
  }
  return result
}

function extractChapterOrder(name: string): number {
  const explicit = name.match(EXPLICIT_CHAPTER_NUM_RE)
  const raw = explicit?.[1] ?? explicit?.[2]
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  const matches = name.match(ALL_DIGITS_RE)
  if (!matches || matches.length === 0) return -1
  const parsed = Number.parseInt(matches[matches.length - 1], 10)
  return Number.isFinite(parsed) ? parsed : -1
}

/** 纯函数：从章节目录树中挑选最新一章用于机械风格抽样。 */
export function pickLatestChapterFile(entries: readonly FileNode[]): FileNode | null {
  const files = flattenMarkdownNodes(entries)
  if (files.length === 0) return null
  return [...files].sort((a, b) => {
    const diff = extractChapterOrder(b.name) - extractChapterOrder(a.name)
    if (diff !== 0) return diff
    return b.name.localeCompare(a.name, "zh-CN")
  })[0] ?? null
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(FRONTMATTER_RE, "").trim()
}

export interface StyleEngineRadarCardProps {
  readonly projectPath: string
  readonly targetStyle: BookStyleProfile | null
  readonly sampleTextOverride?: string | null
  readonly sampleLabelOverride?: string | null
}

export function StyleEngineRadarCard({
  projectPath,
  targetStyle,
  sampleTextOverride,
  sampleLabelOverride,
}: StyleEngineRadarCardProps) {
  const { t } = useTranslation()
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [sample, setSample] = useState<{ text: string; chapterNum: number; fallbackName: string } | null>(null)
  const normalizedProjectPath = useMemo(() => normalizePath(projectPath).trim(), [projectPath])

  useEffect(() => {
    if (sampleTextOverride !== undefined) return
    if (!normalizedProjectPath || !isTauri()) {
      setSample(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const entries = await listDirectory(`${normalizedProjectPath}/wiki/chapters`)
        const latest = pickLatestChapterFile(entries)
        if (!latest || cancelled) {
          if (!cancelled) setSample(null)
          return
        }
        const raw = await readFile(latest.path)
        if (cancelled) return
        const body = stripFrontmatter(raw)
        const num = extractChapterOrder(latest.name)
        setSample(body.length > 0 ? { text: body, chapterNum: num, fallbackName: latest.name.replace(/\.md$/i, "") } : null)
      } catch (err) {
        logger.warn("StyleEngineRadarCard", "sample latest chapter failed (non-fatal)", {
          error: toErrorMessage(err),
        })
        if (!cancelled) setSample(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [dataVersion, normalizedProjectPath, sampleTextOverride])

  const effectiveText = sampleTextOverride !== undefined ? sampleTextOverride : sample?.text ?? null
  const sampledLabel = sample
    ? sample.chapterNum > 0
      ? t("visualStudio.chapterSpaced", { n: sample.chapterNum })
      : sample.fallbackName
    : null
  const effectiveLabel = sampleLabelOverride !== undefined ? sampleLabelOverride : sampledLabel
  const traitBadges = useMemo(
    () => extractStyleTraitBadges(targetStyle, (key) => resolveStyleTraitLabel(key, t)),
    [t, targetStyle],
  )

  const radarInput = useMemo(
    () => ({
      text: effectiveText,
      target: effectiveLabel ? { chapterLabel: effectiveLabel } : null,
      targetStyle: targetStyle ?? null,
    }),
    [effectiveLabel, effectiveText, targetStyle],
  )

  return (
    <div data-testid="style-engine-radar-section" className="space-y-3">
      {traitBadges.length > 0 ? (
        <section
          data-testid="style-trait-matrix"
          aria-label={t("visualStudio.styleRadar.matrixAria")}
          className="editorial-paper-sheet space-y-2.5 p-3.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("visualStudio.styleRadar.matrixTitle", { count: traitBadges.length })}</span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {traitBadges.map((badge) => (
              <div
                key={badge.key}
                className="rounded-lg border border-border/70 bg-background/70 px-2.5 py-2 text-xs"
              >
                <div className="text-[10px] font-medium text-muted-foreground">{badge.label}</div>
                <div className="mt-0.5 line-clamp-2 font-medium text-foreground">{badge.value}</div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <StyleRadarPanel input={radarInput} />
    </div>
  )
}
