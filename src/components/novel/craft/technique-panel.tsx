/**
 * technique-panel.tsx — F-08 技法面板
 *
 * 展示 technique-compiler 的规则包注册表与钩子类型注册表，以及
 * 各规则包的 canon 字段目标、参数、提示词块。
 *
 * 数据源：只读消费 T27b technique-compiler 纯算术输出，不修改上游模块。
 * 分组：与 review-center-view 子面板 tab 集成，不新增 activeView。
 */
import { useMemo, useState, useId } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, ChevronDown, ChevronRight, Puzzle, Table2 } from "lucide-react"
import type { CompiledTechniqueRegistry, TechniqueRulePack, HookTypeEntry } from "@/lib/novel/review"

// ============================================================================
// 单包展开折叠卡片
// ============================================================================

interface PackCardProps {
  pack: TechniqueRulePack
  defaultExpanded?: boolean
}

function PackCard({ pack, defaultExpanded = false }: PackCardProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded)
  // PAT-U5（ISS-20260712-006 batch-2）：自定义折叠需 aria-expanded + aria-controls，
  // 展开区 role=region + aria-label，读屏才能定位被展开内容。
  const panelId = useId()

  return (
    <div className="rounded-lg border bg-card">
      {/* 包头部 */}
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-accent/30"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-foreground">{pack.techniqueName}</span>
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {pack.packId}
            </code>
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {t("components.novelCraft.techniquePanel.packSummary", {
              fields: pack.canonFieldTargets.length,
              blocks: pack.promptBlocks.length,
              params: Object.keys(pack.params).length,
            })}
          </div>
        </div>
      </button>

      {/* 展开内容 */}
      {expanded && (
        <div id={panelId} role="region" aria-label={pack.techniqueName} className="border-t px-3 py-2.5 space-y-3">
          {/* Canon 字段目标 */}
          <div>
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Table2 className="h-3 w-3" aria-hidden="true" />
              {t("components.novelCraft.techniquePanel.canonFieldTargets")}
            </div>
            <div className="mt-1 flex flex-wrap gap-1">
              {pack.canonFieldTargets.map((target) => (
                <code
                  key={`${target.table}.${target.field}`}
                  className="rounded bg-muted/60 px-1.5 py-0.5 text-xs text-foreground"
                >
                  {target.table}.{target.field}
                </code>
              ))}
            </div>
          </div>

          {/* 参数 */}
          <div>
            <div className="text-xs font-medium text-muted-foreground">{t("craft.techniquePanel.params")}</div>
            <div className="mt-1 space-y-0.5">
              {Object.entries(pack.params).map(([key, value]) => (
                <div key={key} className="flex items-start gap-2 text-xs">
                  <code className="shrink-0 text-muted-foreground">{key}</code>
                  <span className="text-foreground break-all">
                    {Array.isArray(value)
                      ? value.join(", ")
                      : String(value)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 提示词块 */}
          <div>
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <BookOpen className="h-3 w-3" aria-hidden="true" />
              {t("components.novelCraft.techniquePanel.promptBlocksCount", { count: pack.promptBlocks.length })}
            </div>
            <div className="mt-1 space-y-2">
              {pack.promptBlocks.map((block) => (
                <div key={block.blockId} className="rounded border border-border/50 bg-muted/10 p-2">
                  <div className="flex items-center gap-2">
                    <code className="text-xs text-muted-foreground">{block.blockId}</code>
                    <span className="rounded bg-primary/10 px-1 py-0.5 text-xs font-medium text-primary">
                      {block.injectionPoint}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-foreground">
                    {block.title}
                  </p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    {block.body}
                  </p>
                </div>
              ))}
            </div>
          </div>

          {/* 溯源 */}
          <div className="text-xs text-muted-foreground">
            {t("components.novelCraft.techniquePanel.provenance", {
              version: pack.sourceSnapshotVersion,
              sources: pack.sourceMemoryIds.join(", "),
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ============================================================================
// 钩子类型表格
// ============================================================================

interface HookTypeTableProps {
  entries: readonly HookTypeEntry[]
}

function HookTypeTable({ entries }: HookTypeTableProps) {
  const { t } = useTranslation()
  if (entries.length === 0) {
    return (
      <div className="flex h-16 items-center justify-center text-xs text-muted-foreground">
        {t("components.novelCraft.techniquePanel.noHookTypes")}
      </div>
    )
  }

  const edges = entries.filter((e) => e.mountPoint === "edges")
  const episodes = entries.filter((e) => e.mountPoint === "episodes")

  return (
    <div className="space-y-3">
      {/* 开端钩子 */}
      {edges.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">
            {t("components.novelCraft.techniquePanel.openingHooks", { count: edges.length })}
          </div>
          <div className="flex flex-wrap gap-1">
            {edges.map((entry) => (
              <span
                key={entry.hookType}
                className="rounded border border-border/50 bg-muted/20 px-2 py-0.5 text-xs text-foreground"
                title={t("components.novelCraft.techniquePanel.sourceMemoryTitle", { id: entry.sourceMemoryId })}
              >
                {entry.labelZh}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 章末钩子 */}
      {episodes.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">
            {t("components.novelCraft.techniquePanel.endingHooks", { count: episodes.length })}
          </div>
          <div className="flex flex-wrap gap-1">
            {episodes.map((entry) => (
              <span
                key={entry.hookType}
                className="rounded border border-border/50 bg-muted/20 px-2 py-0.5 text-xs text-foreground"
                title={t("components.novelCraft.techniquePanel.sourceMemoryTitle", { id: entry.sourceMemoryId })}
              >
                {entry.labelZh}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ============================================================================
// Props
// ============================================================================

export interface TechniquePanelProps {
  /** 技法编译器注册表（T27b technique-compiler 输出）。缺省时显示空状态。 */
  registry?: CompiledTechniqueRegistry | null
}

// ============================================================================
// 主组件
// ============================================================================

export function TechniquePanel({ registry }: TechniquePanelProps) {
  const { t } = useTranslation()
  const headingId = useId()

  // 按包名排序
  const sortedPacks = useMemo(() => {
    if (!registry) return []
    return [...registry.packs].sort((a, b) => a.packId.localeCompare(b.packId))
  }, [registry])

  if (!registry) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-muted-foreground">
        <Puzzle className="mb-2 h-8 w-8 opacity-40" aria-hidden="true" />
        <p>{t("craft.techniquePanel.noData")}</p>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" role="region" aria-labelledby={headingId}>
      <h3 id={headingId} className="text-sm font-semibold text-foreground">
        {t("craft.techniquePanel.title")}
      </h3>

      {/* 概览统计 */}
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-lg border bg-card p-2.5 text-center">
          <div className="text-lg font-bold text-foreground">{registry.packs.length}</div>
          <div className="text-xs text-muted-foreground">{t("craft.techniquePanel.statPacks")}</div>
        </div>
        <div className="rounded-lg border bg-card p-2.5 text-center">
          <div className="text-lg font-bold text-foreground">{registry.hookTypeRegistry.length}</div>
          <div className="text-xs text-muted-foreground">{t("craft.techniquePanel.statHookTypes")}</div>
        </div>
        <div className="rounded-lg border bg-card p-2.5 text-center">
          <div className="text-lg font-bold text-foreground">v{registry.snapshotVersion}</div>
          <div className="text-xs text-muted-foreground">{t("craft.techniquePanel.statSnapshotVersion")}</div>
        </div>
      </div>

      {/* 钩子类型注册表 */}
      <div className="rounded-lg border bg-card p-2.5">
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
          {t("craft.techniquePanel.hookRegistry")}
        </div>
        <HookTypeTable entries={registry.hookTypeRegistry} />
      </div>

      {/* 规则包列表 */}
      <div>
        <div className="mb-2 text-xs font-medium text-muted-foreground">
          {t("craft.techniquePanel.packDetails", { n: sortedPacks.length })}
        </div>
        <div className="space-y-2">
          {sortedPacks.map((pack) => (
            <PackCard key={pack.packId} pack={pack} />
          ))}
        </div>
      </div>
    </div>
  )
}