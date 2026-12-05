import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { ShieldAlert, Check, X, FileText } from "lucide-react"
import type { MainControlStep } from "@/lib/novel/control-plane"
import { normalizePath } from "@/lib/path-utils"

const STAGE2_STATIC_TARGET_PATHS: Readonly<Record<string, string>> = {
  director_upsert_world: ".novel/world-blueprint.json",
  foreshadowing_upsert: ".novel/foreshadowing-tracker.json",
  rules_upsert_book_rules: ".novel/book-rules.json",
  director_commit_phase: ".novel/director-pipeline.json",
  compass_update: ".novel/story-compass.json",
  subplot_upsert: ".novel/subplot-board.json",
}

const STAGE2_PLANNING_TOOLS = new Set<string>([
  ...Object.keys(STAGE2_STATIC_TARGET_PATHS),
  "character_upsert",
])

const TARGET_LINE_PATTERN = /(?:^|\r?\n)\s*[-\s]*(?:目标文件|Target file)[:：]\s*([^\r\n]+)/i

function sanitizeCharacterFilename(rawName: string): string {
  const cleaned = rawName.trim().replace(/[<>:"/\\|?*]+/g, "_")
  return cleaned || "character"
}

function readStringParam(params: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = params[key]
    if (typeof val === "string" && val.trim()) {
      return val.trim()
    }
  }
  return ""
}

/**
 * 解析待审批写入步骤的目标文件路径，优先读取 preview 中的显式声明，其次按工具名与参数推导。
 */
export function resolvePendingApprovalTargetPath(step: MainControlStep): string {
  const previewText = step.preview ?? step.result ?? ""
  const lineMatch = TARGET_LINE_PATTERN.exec(previewText)
  if (lineMatch?.[1]?.trim()) {
    return normalizePath(lineMatch[1].trim())
  }

  const staticPath = STAGE2_STATIC_TARGET_PATHS[step.name]
  if (staticPath) {
    return staticPath
  }

  if (step.name === "character_upsert") {
    const charName = readStringParam(step.params, ["name", "characterName", "title", "id"])
    return `wiki/entities/characters/${sanitizeCharacterFilename(charName || "character")}.md`
  }

  const paramPath = readStringParam(step.params, ["targetPath", "filePath", "path", "target"])
  if (paramPath) {
    return normalizePath(paramPath)
  }

  if (step.name === "write_outline_node") {
    return ".novel/outline.json"
  }

  if (step.name === "write_chapter" || step.name === "draft_create") {
    const chapterRaw = step.params.chapterNumber ?? step.params.chapter_number
    if (typeof chapterRaw === "number" && Number.isFinite(chapterRaw)) {
      return `.qm-drafts/ch${chapterRaw}.md`
    }
    const chapterStr = readStringParam(step.params, ["chapterId", "chapter_id", "title"])
    if (chapterStr) {
      return `.qm-drafts/${sanitizeCharacterFilename(chapterStr)}.md`
    }
    return ".qm-drafts/pending-draft.md"
  }

  return step.name
}

/**
 * 构建待审批写入步骤的变更摘要文本，避免直接暴露原始大 JSON。
 */
export function resolvePendingApprovalSummary(step: MainControlStep): string {
  const preview = step.preview?.trim()
  if (preview) {
    return preview.length > 360 ? `${preview.slice(0, 357)}...` : preview
  }

  const entries = Object.entries(step.params).filter(([, value]) => value !== undefined)
  if (entries.length === 0) {
    return step.name
  }

  const formatted = entries
    .slice(0, 4)
    .map(([key, value]) => {
      if (typeof value === "string") {
        const compact = value.replace(/\s+/g, " ").trim()
        return `${key}: ${compact.length > 80 ? `${compact.slice(0, 77)}...` : compact}`
      }
      if (typeof value === "number" || typeof value === "boolean") {
        return `${key}: ${String(value)}`
      }
      if (Array.isArray(value)) {
        return `${key}: [${value.length}]`
      }
      return `${key}: {...}`
    })
    .join(" | ")

  return formatted.length > 360 ? `${formatted.slice(0, 357)}...` : formatted
}

export interface ChapterDraftPendingApprovalProps {
  /** 待人工确认的写入步骤列表（仅 status === "approval_required" 或由父层传入的待审批项）。 */
  readonly steps: readonly MainControlStep[]
  /** 当前正在执行确认或拒绝的 callId；非空时禁用按钮防止并发写入。 */
  readonly busyCallId?: string | null
  /** 显式确认写入回调，必须在用户点击后才会真正落盘。 */
  readonly onApprove: (step: MainControlStep) => void | Promise<void>
  /** 显式拒绝写入回调，阻断静默写入。 */
  readonly onReject: (step: MainControlStep) => void | Promise<void>
}

export function ChapterDraftPendingApproval({
  steps,
  busyCallId = null,
  onApprove,
  onReject,
}: ChapterDraftPendingApprovalProps) {
  const { t } = useTranslation()

  if (steps.length === 0) {
    return null
  }

  const anyBusy = Boolean(busyCallId)

  return (
    <section
      data-testid="chapter-draft-pending-approval"
      role="region"
      aria-label={t("workspace.draftDock.pendingApprovalTitle", {
        defaultValue: "待确认写入操作",
      })}
      className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-200">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t("workspace.draftDock.pendingApprovalTitle", {
              defaultValue: "待确认写入操作",
            })}
          </span>
        </div>
        <span className="inline-flex items-center rounded border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-200">
          {t("workspace.draftDock.pendingApprovalCount", {
            count: steps.length,
            defaultValue: "{{count}} 项待确认",
          })}
        </span>
      </div>

      <p className="text-[11px] leading-relaxed text-amber-800/90 dark:text-amber-200/90">
        {t("workspace.draftDock.pendingApprovalSafeHint", {
          defaultValue: "确认写入前不会静默修改任何设定或章节文件。",
        })}
      </p>

      <div className="space-y-2">
        {steps.map((step) => {
          const isStage2Plan = STAGE2_PLANNING_TOOLS.has(step.name)
          const targetPath = resolvePendingApprovalTargetPath(step)
          const summaryText = resolvePendingApprovalSummary(step)
          const isThisBusy = busyCallId === step.callId

          return (
            <div
              key={step.callId}
              data-testid={`pending-approval-item-${step.callId}`}
              data-tool-name={step.name}
              className="space-y-1.5 rounded border border-amber-500/30 bg-background/90 p-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span
                  data-testid={`pending-approval-kind-${step.callId}`}
                  className="inline-flex items-center rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground"
                >
                  {isStage2Plan
                    ? t("workspace.draftDock.pendingApprovalKindStage2", {
                        defaultValue: "Stage 2 规划写入",
                      })
                    : t("workspace.draftDock.pendingApprovalKindDraft", {
                        defaultValue: "章节草稿写入",
                      })}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">{step.name}</span>
              </div>

              <div className="flex items-start gap-1 text-[11px] text-foreground">
                <FileText className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-muted-foreground">
                  {t("workspace.draftDock.pendingApprovalTargetLabel", {
                    defaultValue: "目标文件：",
                  })}
                </span>
                <code
                  data-testid={`pending-approval-target-${step.callId}`}
                  className="break-all font-mono text-[11px]"
                >
                  {targetPath}
                </code>
              </div>

              <div className="space-y-0.5">
                <div className="text-[10px] text-muted-foreground">
                  {t("workspace.draftDock.pendingApprovalSummaryLabel", {
                    defaultValue: "变更摘要",
                  })}
                </div>
                <pre
                  data-testid={`pending-approval-summary-${step.callId}`}
                  className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 font-sans text-[11px] leading-relaxed text-foreground/90"
                >
                  {summaryText}
                </pre>
              </div>

              <div className="flex items-center justify-end gap-1.5 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
                  disabled={anyBusy}
                  data-testid={`pending-approval-reject-${step.callId}`}
                  onClick={() => void onReject(step)}
                >
                  <X className="mr-1 h-3 w-3" />
                  {t("workspace.draftDock.pendingApprovalRejectBtn", {
                    defaultValue: "拒绝",
                  })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-6 px-2.5 text-[11px]"
                  disabled={anyBusy}
                  data-testid={`pending-approval-confirm-${step.callId}`}
                  onClick={() => void onApprove(step)}
                >
                  <Check className="mr-1 h-3 w-3" />
                  {isThisBusy
                    ? t("workspace.draftDock.pendingApprovalConfirmingBtn", {
                        defaultValue: "写入中...",
                      })
                    : t("workspace.draftDock.pendingApprovalConfirmBtn", {
                        defaultValue: "确认写入",
                      })}
                </Button>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
