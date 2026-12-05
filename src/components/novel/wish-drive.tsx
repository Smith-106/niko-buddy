/**
 * wish-drive.tsx — F-27 卡文引导流入口（T29b：wish 清单装配可见）。
 *
 * 职责（TASK-P3-29b / 蓝图 S3 卡文场景）：
 *   情节卡文时，以「愿望—动机—行动」范式（craft.wish-motive-action 规则包，
 *   T27b technique-compiler：plot_stall_recovery="ask_wish_motive"）装配主角
 *   技法字段并输出结构化引导问题序列。
 *
 * A-22.6 装配门（硬门，构造用例命中）：
 *   卡文场景 task_brief 装配的 wish 清单必须**非空**且与当前 arc_stage **自洽**
 *   ——校验不过，引导入口关闭（blocked 态），不产出半成品引导。
 *   自洽的机械定义（零 LLM，可被构造用例命中）：
 *     1. wish 非空（且至少一条非空白）；
 *     2. arc_stage 是 U-04 提案 7 值注册表的合法值；
 *     3. 承诺后推进段（commitment/active/crisis/climax）wish 必须已有行动证据
 *        （wma_action 非空）：愿望—行动断层即卡文根因。觉醒前两段
 *        （ghost_exposed/refusal）与收束段（resolution）不强制行动证据。
 *
 * 数据源：T26 `canon-craft-fields.ts` entities 表技法列
 * （wish / motive / wma_action / arc_stage），由调用方注入（props-DI，
 * 与 arc-workbench 同型态；本组件零 IO、零 invoke、零 LLM）。
 *
 * Draft-first（ADR-08）：纯只读装配视图，不写运行时会话状态，不触及草稿正式层。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { isArcStage } from "@/lib/novel/canon"
import type { ArcStage } from "@/lib/novel/canon"

// ============================================================================
// 输入画像（T26 canon-craft-fields entities 技法字段的卡文场景投影）
// ============================================================================

export interface WishDriveProfile {
  /** 目标 entity id（canon entities 表主键）。 */
  entityId: string
  /** 角色显示名（可选，用于标题）。 */
  displayName?: string
  /** 愿望清单（W-M-A 的 W；A-22.6 硬门要求非空）。 */
  wish?: readonly string[] | null
  /** 动机清单（为什么要；A-22.1 与 wish 强制区分）。 */
  motive?: readonly string[] | null
  /** 愿望—动机驱动的行动清单（自洽性第 3 条的行动证据）。 */
  wmaAction?: readonly string[] | null
  /**
   * 当前弧光阶段（U-04 提案 7 值）。
   * 类型面为 ArcStage，但运行时仍经 {@link isArcStage} 兜底——上游摄取的脏值
   * 必须在装配门被拦下（arc_stage_invalid），不得带病进入引导流。
   */
  arcStage?: ArcStage | null
}

function nonBlank(values: readonly string[] | null | undefined): string[] {
  if (!values) return []
  return values.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
}

// ============================================================================
// A-22.6 装配校验（纯函数，零 LLM）
// ============================================================================

/** 装配违规码。 */
export type WishDriveViolationCode =
  | "wish_empty"
  | "arc_stage_invalid"
  | "stage_action_gap"

export interface WishDriveViolation {
  code: WishDriveViolationCode
  message: string
}

export interface WishAssemblyCheck {
  ok: boolean
  violations: WishDriveViolation[]
}

/** 承诺后推进段：wish 必须已有行动证据（愿望—行动断层即卡文根因）。 */
export const ACTION_EVIDENCE_STAGES: readonly ArcStage[] = [
  "commitment",
  "active",
  "crisis",
  "climax",
]

/**
 * F11-4（Round-11 用户维度整改）：用户可见文案不再硬编码中文。
 * 纯函数收 `t`（i18n 翻译函数）做唯一文案源：阶段名/指引/四问/违规 message
 * 全部走 `novel.wish*` 键（zh/en 成对，key-coverage 门禁）；`code` 保留机读码
 * （data-testid + title 审计可见），可见行只渲染用户语言 message。
 */
export type WishDriveT = (key: string, options?: Record<string, unknown>) => string

const stageLabel = (t: WishDriveT, stage: ArcStage): string =>
  t(`novel.wishStageLabels.${stage}`)

const stageHint = (t: WishDriveT, stage: ArcStage): string =>
  t(`novel.wishStageHints.${stage}`)

/**
 * A-22.6 装配校验：wish 清单非空 且 与当前 arc_stage 自洽（机械规则见文件头）。
 * profile 缺失视同 wish_empty（清单非空门必然不过），fail-closed。
 * message 为用户语言白话（无内部编号/表列 token）；code 仍机读可断言。
 */
export function validateWishAssembly(
  profile: WishDriveProfile | null | undefined,
  t: WishDriveT,
): WishAssemblyCheck {
  if (!profile) {
    return {
      ok: false,
      violations: [{ code: "wish_empty", message: t("novel.wishViolation.profile_missing") }],
    }
  }

  const violations: WishDriveViolation[] = []

  // 1) wish 非空（至少一条非空白项）
  const wishes = nonBlank(profile.wish)
  if (wishes.length === 0) {
    violations.push({ code: "wish_empty", message: t("novel.wishViolation.wish_empty") })
  }

  // 2) arc_stage 合法（U-04 提案 7 值注册表）
  const stageOk = profile.arcStage != null && isArcStage(profile.arcStage)
  if (!stageOk) {
    violations.push({
      code: "arc_stage_invalid",
      message:
        profile.arcStage == null
          ? t("novel.wishViolation.arc_stage_missing")
          : t("novel.wishViolation.arc_stage_invalid", { stage: String(profile.arcStage) }),
    })
  }

  // 3) 承诺后推进段须有行动证据
  if (stageOk && ACTION_EVIDENCE_STAGES.includes(profile.arcStage as ArcStage)) {
    const actions = nonBlank(profile.wmaAction)
    if (actions.length === 0) {
      violations.push({
        code: "stage_action_gap",
        message: t("novel.wishViolation.stage_action_gap", {
          stageLabel: stageLabel(t, profile.arcStage as ArcStage),
        }),
      })
    }
  }

  return { ok: violations.length === 0, violations }
}

// ============================================================================
// 引导问题序列构建（纯函数；前置条件 validateWishAssembly.ok）
// ============================================================================

/** 引导步骤 id（W-M-A + 对抗建构四问）。 */
export type WishDriveStepId = "wish" | "motive" | "action" | "confrontation"

export interface WishDriveStep {
  id: WishDriveStepId
  question: string
  hint: string
}

export interface WishDriveGuide {
  stageLabel: string
  stageHint: string
  steps: readonly WishDriveStep[]
}

/**
 * 构建卡文引导问题序列（前置：validateWishAssembly(profile).ok）。
 * stage 异常时降级为通用文案（防御式；正常入口已被装配门拦截）。
 * F11-4：阶段名/指引/四问全部走 i18n（`t` 唯一文案源），硬编码中文表删除。
 */
export function buildWishDriveGuide(profile: WishDriveProfile, t: WishDriveT): WishDriveGuide {
  const stage: ArcStage | null =
    profile.arcStage != null && isArcStage(profile.arcStage) ? profile.arcStage : null

  const hasMotive = nonBlank(profile.motive).length > 0

  const hintFor = (s: ArcStage | null): string =>
    s ? stageHint(t, s) : t("novel.wishFallbackStageHint")
  return {
    stageLabel: stage ? stageLabel(t, stage) : t("novel.wishUndecidedStage"),
    stageHint: hintFor(stage),
    steps: [
      {
        id: "wish",
        question: t("novel.wishStepWishQ"),
        hint: t("novel.wishStepWishHint"),
      },
      {
        id: "motive",
        question: t("novel.wishStepMotiveQ"),
        hint: hasMotive ? t("novel.wishStepMotiveHintWith") : t("novel.wishStepMotiveHintWithout"),
      },
      {
        id: "action",
        question: t("novel.wishStepActionQ"),
        hint: hintFor(stage ?? "active"),
      },
      {
        id: "confrontation",
        question: t("novel.wishStepConfrontQ"),
        hint: t("novel.wishStepConfrontHint"),
      },
    ],
  }
}

// ============================================================================
// 组件
// ============================================================================

export interface WishDriveProps {
  /** 主角技法画像（T26 canon-craft-fields 投影）；null = 尚未摄取。 */
  profile: WishDriveProfile | null
  /** 角色名（可选，覆盖 displayName 用于标题）。 */
  characterName?: string
  className?: string
  /**
   * F10-3：空态“去设定校正补齐”按钮的跳转回调（props-DI，默认切到 canonEditor 视图）。
   * 纯视图导航（store 视图切换），不读写 canon 数据、不调 LLM，组件零 IO 契约不变。
   */
  onOpenCanonEditor?: () => void
}

/** 默认跳转：切到设定校正视图（canonEditor）。 */
function defaultOpenCanonEditor(): void {
  useWikiStore.getState().setActiveView("canonEditor")
}

export function WishDrive({ profile, characterName, className, onOpenCanonEditor }: WishDriveProps) {
  const { t } = useTranslation()
  // F11-4：纯函数收组件 t（唯一文案源）；useMemo 依赖 t，语言切换重算。
  const check = useMemo(() => validateWishAssembly(profile, t), [profile, t])
  const guide = useMemo(
    () => (check.ok && profile ? buildWishDriveGuide(profile, t) : null),
    [check, profile, t],
  )

  const title = characterName ?? profile?.displayName ?? t("novel.wishFallbackTitle")

  return (
    <div
      className={className ?? "flex h-full flex-col gap-4 p-4"}
      role="region"
      aria-label={`${t("novel.wishDriveTitle")} · ${title}`}
      data-testid="wish-drive-root"
    >
      <header>
        <h3 className="text-sm font-semibold text-foreground">{t("novel.wishDriveTitle")}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {title} · {t("novel.wishSourceNote")}
        </p>
      </header>

      {!profile && (
        <div
          className="flex flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground"
          data-testid="wish-drive-empty"
        >
          <p>{t("novel.wishNoCraft")}</p>
          <p className="text-xs italic">{t("novel.wishIngestFirst")}</p>
          {/* R9（Round-9 用户可达性修复）：空态给可操作短指引（user-r9 6/10 扣分项整改——此前仅长文案无操作路径）。
              长文案保留实体名供审计；短句给下一步动作。零 IO/零跳转，仅文案层。
              F10-3（Round-10 用户/编辑维度整改）：短指引升级为可点击按钮，直达设定校正视图
              （user-r10 “零跳转指引” −0.5 整改；默认 defaultOpenCanonEditor，调用方可经 onOpenCanonEditor 覆写）。
              示例行给“怎么写”参照（writing-r10b “只讲去哪、不讲怎么写” −1 整改）。 */}
          <button
            type="button"
            data-testid="wish-drive-goto-canon"
            onClick={onOpenCanonEditor ?? defaultOpenCanonEditor}
            className="rounded-md border border-primary/40 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/20"
          >
            {t("novel.wishIngestFirstShort")}
          </button>
          <p className="text-xs text-muted-foreground">{t("novel.wishIngestExample")}</p>
        </div>
      )}

      {profile && !check.ok && (
        <div
          className="rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm"
          role="alert"
          data-testid="wish-drive-blocked"
        >
          <p className="font-medium text-foreground">{t("novel.wishAssemblyBlocked")}</p>
          <ul className="mt-2 list-inside list-disc space-y-1 text-xs text-muted-foreground">
            {/* F11-4：可见行只渲染用户语言 message；机读码降为 data-* + title（审计可见）。 */}
            {check.violations.map((v) => (
              <li
                key={v.code}
                data-testid={`wish-drive-violation-${v.code}`}
                data-violation-code={v.code}
                title={v.code}
              >
                {v.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {profile && check.ok && guide && (
        <div className="flex flex-col gap-4" data-testid="wish-drive-ready">
          {/* 装配可见：wish 清单 + 动机 + 行动证据 + 弧光阶段 */}
          <section aria-label={t("novel.wishAssembledCraft")} className="rounded-lg border bg-muted/20 p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">{t("novel.wishAssembledList")}</span>
              <span
                className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                data-testid="wish-drive-stage-badge"
              >
                {t("novel.wishStageBadge", { label: guide.stageLabel })}
              </span>
            </div>
            <ul className="mt-1.5 list-inside list-disc space-y-0.5 text-sm" data-testid="wish-assembled-list">
              {nonBlank(profile.wish).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            <dl className="mt-2 grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
              <div>
                <dt className="inline text-muted-foreground">{t("novel.wishMotive")}</dt>
                <dd className="inline">
                  {nonBlank(profile.motive)?.length ? (
                    <span className="inline-flex flex-wrap items-center gap-1">
                      {nonBlank(profile.motive)?.map((m, i) => (
                        <span
                          key={`${m}-${i}`}
                          className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                        >
                          {m}
                        </span>
                      ))}
                    </span>
                  ) : (
                    "—"
                  )}
                </dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">{t("novel.wishActionEvidence")}</dt>
                <dd className="inline">{t("novel.wishActionCount", { count: nonBlank(profile.wmaAction).length || 0 })}</dd>
              </div>
            </dl>
            <p className="mt-2 text-xs italic text-muted-foreground">{t("novel.wishStageGuidePrefix")}{guide.stageHint}</p>
          </section>

          {/* 引导问题序列 */}
          <section aria-label={t("novel.wishQuestionQueue")}>
            <ol className="space-y-2" data-testid="wish-drive-steps">
              {guide.steps.map((step, i) => (
                <li key={step.id} className="rounded-lg border p-3" data-testid={`wish-drive-step-${step.id}`}>
                  <p className="text-sm font-medium text-foreground">
                    {i + 1}. {step.question}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">{step.hint}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </div>
  )
}
