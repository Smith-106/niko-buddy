import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, Image } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CoverGenerateCard } from "./cover-generate-card"
import { Input } from "@/components/ui/input"
import { WikiReader } from "@/components/editor/wiki-reader"
import defaultTemplatesJson from "../../../config/cover-platform-templates.json"
import { buildCoverBrief, coverBriefToPrompt, validateCoverBrief, type CoverImagePort } from "@/lib/novel/export-kit"
import type { RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"
import { computePromptTemplateHash, type PromptArtifact } from "@/lib/novel/skills"
import { VISUAL_APPLIES_TO, assertVisualAppliesTo, buildVisualLineage, visualLineageEvidenceRefs } from "@/lib/novel/tools"
import { toErrorMessage } from "@/lib/utils"

/**
 * CoverPromptWorkbench — 封面 Prompt 工作台（F-012，净新独立视图）。
 *
 * 边界：不进写作主链热路径；纯客户端一次性产出 —— 不调用 streamChat、
 * 不走 Draft-first 草稿态、无任何写入。平台模板外部化于
 * config/cover-platform-templates.json（番茄/起点/晋江），人工维护。
 */

export interface CoverPlatformTemplate {
  platform: string
  style: string
  dimensions: { width: number; height: number }
  promptTemplate: string
}

const FALLBACK_DIMENSIONS = { width: 600, height: 800 }

/** 防御性规范化：丢弃缺 platform/promptTemplate 的条目，尺寸非法回退默认值（空模板优雅降级）。 */
export function normalizeCoverPlatforms(raw: unknown): CoverPlatformTemplate[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return []
  const platforms = (raw as { platforms?: unknown }).platforms
  if (!Array.isArray(platforms)) return []

  const out: CoverPlatformTemplate[] = []
  for (const entry of platforms) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    const platform = typeof e.platform === "string" ? e.platform.trim() : ""
    const promptTemplate = typeof e.promptTemplate === "string" ? e.promptTemplate : ""
    if (!platform || !promptTemplate) continue

    const dims = (e.dimensions ?? {}) as Record<string, unknown>
    const positive = (v: unknown, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : fallback
    out.push({
      platform,
      style: typeof e.style === "string" ? e.style : "",
      dimensions: {
        width: positive(dims.width, FALLBACK_DIMENSIONS.width),
        height: positive(dims.height, FALLBACK_DIMENSIONS.height),
      },
      promptTemplate,
    })
  }
  return out
}

const DEFAULT_TEMPLATES = normalizeCoverPlatforms(defaultTemplatesJson)

export interface CoverPromptInput {
  title: string
  genre: string
  keywords: string
}

/** 纯客户端占位符替换：{{platform}}/{{style}}/{{width}}/{{height}}/{{title}}/{{genre}}/{{keywords}}。 */
export function buildCoverPrompt(template: CoverPlatformTemplate, input: CoverPromptInput): string {
  // ES2020 lib 无 replaceAll，用 split/join 实现全量替换
  const substitutions: Array<[string, string]> = [
    ["platform", template.platform],
    ["style", template.style],
    ["width", String(template.dimensions.width)],
    ["height", String(template.dimensions.height)],
    ["title", input.title.trim()],
    ["genre", input.genre.trim()],
    ["keywords", input.keywords.trim()],
  ]
  return substitutions.reduce(
    (text, [token, value]) => text.split(`{{${token}}}`).join(value),
    template.promptTemplate,
  )
}

export interface CoverPromptWorkbenchProps {
  templates?: CoverPlatformTemplate[]
  imagePort?: CoverImagePort
  /** 视觉提示词工件（appliesTo 必须为 module:visual；缺省由当前平台模板构造）。 */
  promptArtifact?: PromptArtifact
  /** 来源条目血缘（透传给 CoverGenerateCard；缺省由平台模板 + 关键词派生）。 */
  sourceEntryIds?: readonly string[]
  /** 运行事件账本 deps（透传给 CoverGenerateCard；默认 Tauri fs）。 */
  ledgerDeps?: RunEventLedgerStoreDeps
  /** 时间戳注入（透传给 CoverGenerateCard）。 */
  now?: () => Date
}

export function CoverPromptWorkbench({
  templates,
  imagePort,
  promptArtifact,
  sourceEntryIds,
  ledgerDeps,
  now,
}: CoverPromptWorkbenchProps) {
  const { t } = useTranslation()
  const platforms = templates ?? DEFAULT_TEMPLATES
  const [selectedPlatform, setSelectedPlatform] = useState<string | null>(platforms[0]?.platform ?? null)
  const [title, setTitle] = useState("")
  const [genre, setGenre] = useState("")
  const [keywords, setKeywords] = useState("")
  const [copied, setCopied] = useState(false)

  const active = platforms.find((p) => p.platform === selectedPlatform) ?? null
  const prompt = useMemo(
    () => (active ? buildCoverPrompt(active, { title, genre, keywords }) : ""),
    [active, title, genre, keywords],
  )

  // 64 号实施接线（cover-brief 消费）：结构化封面 brief（provider 无关契约）
  // 与模板 prompt 并列预览——契约校验确定性，空输入不产出。
  const briefText = useMemo(() => {
    const titleTrim = title.trim()
    const genreTrim = genre.trim()
    if (!titleTrim && !genreTrim) return ""
    const brief = buildCoverBrief({
      title: titleTrim || t("components.novelC.coverPromptWorkbench.untitled"),
      genre: genreTrim || t("components.novelC.coverPromptWorkbench.untagged"),
      protagonistBrief: "",
      tone: genreTrim || t("components.novelC.coverPromptWorkbench.neutralTone"),
      keyImagery: keywords
        .split(/[，,、\s]+/)
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 6),
    })
    const validation = validateCoverBrief(brief)
    const warning = validation.verdict === "valid" ? "" : `\n\n${t("components.novelC.coverPromptWorkbench.contractHint", { errors: validation.errors.join("; ") })}`
    return `${coverBriefToPrompt(brief, titleTrim || t("components.novelC.coverPromptWorkbench.untitled"))}${warning}`
  }, [title, genre, keywords, t])

  // 波3-A 视觉血缘接线：校验视觉面工件（appliesTo=module:visual）并构建只读预览血缘；
  // 非法工件仅记为非致命告警，禁止在 React render 阶段直接抛错崩溃。
  const { visualArtifact, visualArtifactError } = useMemo<{
    visualArtifact: PromptArtifact | null
    visualArtifactError: string | null
  }>(() => {
    try {
      if (promptArtifact) {
        assertVisualAppliesTo(promptArtifact)
        return { visualArtifact: promptArtifact, visualArtifactError: null }
      }
      if (!active) return { visualArtifact: null, visualArtifactError: null }
      const artifact: PromptArtifact = {
        artifactId: `cover-template:${active.platform}`.slice(0, 128),
        version: "v1",
        template: active.promptTemplate,
        vars: ["platform", "style", "width", "height", "title", "genre", "keywords"],
        appliesTo: VISUAL_APPLIES_TO,
        contentHash: computePromptTemplateHash(active.promptTemplate),
        testRefs: [],
      }
      assertVisualAppliesTo(artifact)
      return { visualArtifact: artifact, visualArtifactError: null }
    } catch (err) {
      return {
        visualArtifact: null,
        visualArtifactError: toErrorMessage(err),
      }
    }
  }, [promptArtifact, active])

  const lineageSourceIds = useMemo(() => {
    const explicit: string[] = []
    for (const raw of sourceEntryIds ?? []) {
      const trimmed = raw.trim().slice(0, 128)
      if (trimmed.length > 0) explicit.push(trimmed)
    }
    if (explicit.length > 0) return explicit
    const keywordEntries: string[] = []
    for (const raw of keywords.split(/[，,、\s]+/)) {
      const trimmed = raw.trim()
      if (trimmed.length > 0) {
        keywordEntries.push(`keyword:${trimmed}`.slice(0, 128))
        if (keywordEntries.length >= 6) break
      }
    }
    const baseEntry = active ? `cover-template:${active.platform}`.slice(0, 128) : "cover-workbench"
    return [baseEntry, ...keywordEntries]
  }, [sourceEntryIds, keywords, active])

  const { previewLineage, previewLineageError } = useMemo(() => {
    if (!visualArtifact) {
      return { previewLineage: null, previewLineageError: null }
    }
    try {
      const assetId = `cover-preview:${title.trim() || visualArtifact.artifactId}`.slice(0, 128)
      const [lineage] = buildVisualLineage({
        lineages: [
          {
            assetId,
            promptArtifactId: visualArtifact.artifactId.slice(0, 128),
            promptArtifactVersion: visualArtifact.version.slice(0, 32),
            sourceEntryIds: lineageSourceIds,
          },
        ],
      })
      return { previewLineage: lineage, previewLineageError: null }
    } catch (err) {
      return { previewLineage: null, previewLineageError: toErrorMessage(err) }
    }
  }, [visualArtifact, title, lineageSourceIds])

  const effectiveVisualArtifactError = visualArtifactError ?? previewLineageError

  // 空模板优雅降级：config 缺失/为空时给出可读提示，不崩溃。
  if (platforms.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
        <Image className="h-8 w-8 text-muted-foreground" />
        <p>{t("novel.coverWorkbench.emptyTemplates")}</p>
        <p className="text-xs italic">config/cover-platform-templates.json</p>
      </div>
    )
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(prompt)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      /* 剪贴板不可用时静默（预览文本仍可手动复制） */
    }
  }

  return (
    <div className="flex flex-col gap-4" data-cover-workbench="true">
      {/* 步骤 1：平台选择 */}
      <div>
        <div className="mb-1.5 text-xs font-semibold text-muted-foreground">{t("novel.coverWorkbench.platform")}</div>
        <div className="flex flex-wrap gap-1.5">
          {platforms.map((p) => (
            <button
              key={p.platform}
              type="button"
              data-cover-platform={p.platform}
              onClick={() => setSelectedPlatform(p.platform)}
              className={`rounded-md border px-3 py-1.5 text-sm font-medium transition-colors ${
                selectedPlatform === p.platform
                  ? "border-primary bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent/50"
              }`}
            >
              {p.platform}
            </button>
          ))}
        </div>
      </div>

      {/* 步骤 2：风格 + 尺寸确认（来自模板，只读展示） */}
      {active && (
        <div className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
          <div>
            <span className="font-semibold">{t("novel.coverWorkbench.styleLabel")}：</span>
            {active.style || t("novel.coverWorkbench.noStyle")}
          </div>
          <div className="mt-1">
            <span className="font-semibold">{t("novel.coverWorkbench.dimensions")}：</span>
            <span data-cover-dimensions="true">{active.dimensions.width}×{active.dimensions.height}</span> px
          </div>
        </div>
      )}

      {/* 步骤 3：作品信息输入 */}
      <div className="grid gap-2.5">
        <label className="grid gap-1 text-xs font-semibold text-muted-foreground">
          {t("novel.coverWorkbench.bookTitle")}
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("novel.coverWorkbench.bookTitlePlaceholder")} data-cover-input="title" />
        </label>
        <label className="grid gap-1 text-xs font-semibold text-muted-foreground">
          {t("novel.coverWorkbench.genre")}
          <Input value={genre} onChange={(e) => setGenre(e.target.value)} placeholder={t("novel.coverWorkbench.genrePlaceholder")} data-cover-input="genre" />
        </label>
        <label className="grid gap-1 text-xs font-semibold text-muted-foreground">
          {t("novel.coverWorkbench.keywords")}
          <Input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder={t("novel.coverWorkbench.keywordsPlaceholder")} data-cover-input="keywords" />
        </label>
      </div>

      {/* 步骤 4：Prompt 预览 + 一键复制 */}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-semibold text-muted-foreground">{t("novel.coverWorkbench.promptPreview")}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void handleCopy()} disabled={!prompt} data-cover-copy="true">
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? t("novel.coverWorkbench.copied") : t("novel.coverWorkbench.copy")}
          </Button>
        </div>
        <textarea
          readOnly
          value={prompt}
          data-cover-prompt-preview="true"
          rows={6}
          className="w-full resize-none rounded-md border bg-muted/20 p-2.5 text-xs leading-relaxed text-foreground outline-none"
        />
        {briefText && (
          <div className="mt-1.5 rounded-md border border-dashed bg-muted/10 p-2.5" data-cover-brief-preview="true">
            <div className="mb-1 text-xs font-semibold text-muted-foreground">{t("novel.coverWorkbench.brief")}</div>
            <div className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-foreground/90"><WikiReader body={briefText} /></div>
          </div>
        )}
        {effectiveVisualArtifactError && (
          <div
            role="alert"
            data-cover-artifact-warning="true"
            className="mt-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {effectiveVisualArtifactError}
          </div>
        )}
        {previewLineage && (
          <div className="mt-1.5 text-xs text-muted-foreground" data-cover-lineage="true">
            {visualLineageEvidenceRefs(previewLineage).join(" · ")}
          </div>
        )}
        <p className="mt-1.5 text-xs text-muted-foreground">{t("novel.coverWorkbench.hint")}</p>
      </div>

      {/* P1-02: 仅在调用方注入真实 imagePort 时渲染生图卡片，避免无端口时出现不可用报错卡 */}
      {imagePort ? (
        <CoverGenerateCard
          port={imagePort}
          meta={{ title, genre, protagonistBrief: keywords, tone: genre, keyImagery: keywords.split(/[,，、]/).filter(Boolean).slice(0, 4) }}
          promptOverride={prompt || undefined}
          promptArtifact={effectiveVisualArtifactError ? promptArtifact : (visualArtifact ?? undefined)}
          sourceEntryIds={lineageSourceIds}
          ledgerDeps={ledgerDeps}
          now={now}
        />
      ) : null}
    </div>
  )
}
