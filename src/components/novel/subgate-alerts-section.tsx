/**
 * subgate-alerts-section.tsx — 波2-E：子门/告警可见区（G-14 修复）。
 *
 * 共识计划（hub `.workflow/tmp/consensus-plan-v1.md` 波2-E + GLM 第 2 轮 G-14）：
 *   - 跨形态子门（kind=stage payload.subGate）、同质化/声音漂移告警
 *     （payload.alert）、反事实重放（payload.counterfactual）此前"算得到但
 *     看不见"——本组件经 deriveSubGateAlerts 只读派生并展示；
 *   - 数据源 = 运行事件账本（与 evidence-dashboard-section 同一账本，零写路径）；
 *   - 零子门/零告警 → 显式"暂无记录"（零候选是合法结果，不制造噪声）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { deriveSubGateAlerts } from "@/lib/novel/governance"
import { createFsRunEventLedgerStoreDeps, loadRunEventLedgerStore } from "@/lib/novel/pipeline"
import type { SubGateAlertItem } from "@/lib/novel/governance"
import type { RunEventLedger, RunEventLedgerStoreDeps } from "@/lib/novel/pipeline"

export interface SubgateAlertsSectionProps {
  readonly projectId: string
  /** 显式注入账本（测试/预览；优先于磁盘装载）。 */
  readonly ledger?: RunEventLedger | null
  /** deps 注入（jsdom 测试；缺省生产 deps）。 */
  readonly deps?: RunEventLedgerStoreDeps
}

const CATEGORY_LABEL_KEYS: Record<SubGateAlertItem["category"], string> = {
  subgate: "novel.subgateAlerts.categorySubgate",
  alert: "novel.subgateAlerts.categoryAlert",
  counterfactual: "novel.subgateAlerts.categoryCounterfactual",
}

export function SubgateAlertsSection({ projectId, ledger, deps }: SubgateAlertsSectionProps) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<RunEventLedger | null>(ledger ?? null)
  const [loadedDeps, setLoadedDeps] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (ledger !== undefined && ledger !== null) {
      setLoaded(ledger)
      setLoadedDeps(true)
      return
    }
    if (ledger !== undefined) {
      setLoaded(null)
      setLoadedDeps(true)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const file = await loadRunEventLedgerStore(deps ?? createFsRunEventLedgerStoreDeps(), projectId)
        if (cancelled) return
        setLoaded(file)
      } catch {
        if (!cancelled) {
          setFailed(true)
          setLoaded(null)
        }
      } finally {
        if (!cancelled) setLoadedDeps(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, ledger, deps])

  const items: readonly SubGateAlertItem[] = loaded === null ? [] : deriveSubGateAlerts(loaded)

  return (
    <section className="editorial-paper-sheet flex flex-col gap-2.5 p-4" data-testid="subgate-alerts-section">
      <h3 className="text-sm font-semibold">{t("novel.subgates")}</h3>
      {loadedDeps ? (
        failed ? (
          <p className="text-xs text-muted-foreground" data-testid="subgate-alerts-failed">
            {t("novel.subgateAlerts.loadFailed")}
          </p>
        ) : items.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="subgate-alerts-empty">
            {t("novel.subgateAlerts.empty")}
          </p>
        ) : (
          <ul className="space-y-1.5" data-testid="subgate-alerts-list">
            {items.map((item) => (
              <li
                key={item.eventId}
                data-testid={`subgate-item-${item.eventId}`}
                className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
              >
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {t(CATEGORY_LABEL_KEYS[item.category])}
                </span>
                <span className="font-medium">{item.name}</span>
                {item.summary.length > 0 ? <span className="text-muted-foreground dark:text-muted-foreground">{item.summary}</span> : null}
                <span className="text-xs text-muted-foreground">{item.ts}</span>
                {item.evidenceRefs.length > 0 ? (
                  <span className="ml-auto text-xs text-muted-foreground" title={item.evidenceRefs.join(", ")}>
                    {t("novel.subgateAlerts.evidenceCount", { count: item.evidenceRefs.length })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="subgate-alerts-loading">
          {t("novel.subgateAlerts.loading")}
        </p>
      )}
    </section>
  )
}