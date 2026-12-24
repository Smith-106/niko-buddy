// SPDX-License-Identifier: GPL-3.0-only

import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, ChevronRight, Globe, ShieldCheck, WifiOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  getCloudAiConsentRecord,
  grantCloudAiConsent,
  hasCloudAiConsent,
  revokeCloudAiConsent,
  subscribeCloudAiConsent,
  type CloudAiConsentRecord,
} from "@/lib/privacy-consent"
import { getRustAirGapMode } from "@/lib/tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

interface PolicyBlock {
  readonly heading: string
  readonly body: string
}

const PRIVACY_POLICY_ZH: readonly PolicyBlock[] = [
  {
    heading: "1. 本地优先存储边界",
    body: "书稿正文、大纲、角色设定、.novel/ 状态文件与本地向量/全文索引均存储在用户本机目录，Niko Buddy 不运营云端书稿托管服务器。",
  },
  {
    heading: "2. API 密钥与凭据保护",
    body: "桌面端优先存入操作系统凭据库（Windows Credential Manager / macOS Keychain / Linux Secret Service）；降级时 Windows 采用 DPAPI、其他平台采用设备绑定加密（enc::v2::），绝不上传至 Niko Buddy 官方服务器。",
  },
  {
    heading: "3. 第三方云端 AI 服务传输边界",
    body: "仅当您主动配置公网 LLM / Embedding / Rerank / 搜索端点并知情同意后，相关提示词与书稿片段才会由本机直连发往该第三方服务商（不经 Niko Buddy 中转）。开启离线/物理断网模式后，Rust 传输层将物理阻断一切非本机回环出站请求。",
  },
  {
    heading: "4. 反馈与可选匿名统计",
    body: "匿名活跃统计默认关闭（strict opt-in），反馈仅经用户显式提交触发，绝不收集任何书稿正文、标题或 API 密钥。",
  },
  {
    heading: "5. 本地控制面与扩展安全",
    body: "内置 MCP 服务与 Web Clipper 仅监听 127.0.0.1 回环地址，并受独立 Bearer Token、受控来源/扩展白名单与工作区路径白名单保护。",
  },
  {
    heading: "6. 用户控制权",
    body: "您可随时导出/备份书稿、删除本地项目目录、清除凭据库密钥，并在本面板撤回云端 AI 传输授权。",
  },
]

const PRIVACY_POLICY_EN: readonly PolicyBlock[] = [
  {
    heading: "1. Local-First Storage Boundary",
    body: "Manuscripts, outlines, character profiles, .novel/ runtime state, and local vector/full-text indexes are stored in your local directories. Niko Buddy does not operate a cloud manuscript hosting server.",
  },
  {
    heading: "2. API Key & Credential Protection",
    body: "On desktop, API keys are stored in the OS credential vault (Windows Credential Manager / macOS Keychain / Linux Secret Service). On fallback, Windows uses DPAPI and other platforms use device-bound encryption (enc::v2::). Credentials are never uploaded to Niko Buddy servers.",
  },
  {
    heading: "3. Third-Party Cloud AI Transmission Boundary",
    body: "Only after you configure a public LLM, Embedding, Rerank, or search endpoint and grant consent are prompts and relevant manuscript excerpts sent directly from your device to that provider without Niko Buddy relay. Enabling Offline / Air-Gap mode physically blocks all non-loopback outbound traffic in the Rust transport layer.",
  },
  {
    heading: "4. Feedback & Optional Anonymous Telemetry",
    body: "Anonymous usage telemetry is strictly opt-in and disabled by default. In-app feedback is sent only when explicitly submitted, and never includes manuscript text, titles, or API keys.",
  },
  {
    heading: "5. Local Control Plane & Extension Security",
    body: "The built-in MCP server and Web Clipper bind exclusively to 127.0.0.1 and enforce independent Bearer Token authentication, origin/extension allowlists, and workspace path allowlists.",
  },
  {
    heading: "6. Your Controls",
    body: "You can export or back up your work, delete local project directories, clear stored credentials, and revoke cloud AI consent from this panel at any time.",
  },
]

function formatConsentTimestamp(iso: string, isEnglish: boolean): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toLocaleString(isEnglish ? "en-US" : "zh-CN", {
    hour12: false,
  })
}

function PrivacyConsentStatusRow({
  consentGranted,
  consentRecord,
  isEnglish,
  onGrant,
  onRevoke,
}: {
  consentGranted: boolean
  consentRecord: CloudAiConsentRecord | null
  isEnglish: boolean
  onGrant: () => void
  onRevoke: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="privacy-consent-status-card"
      className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border/70 bg-muted/30 p-3"
    >
      <div className="space-y-1 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">
            {t("settings.sections.privacy.consentTitle", {
              defaultValue: "云端 AI 书稿外发知情同意",
            })}
          </span>
          <span
            data-testid="privacy-consent-badge"
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              consentGranted
                ? "border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border border-border bg-muted text-muted-foreground"
            }`}
          >
            {consentGranted
              ? t("settings.sections.privacy.consentGrantedBadge", { defaultValue: "已授权" })
              : t("settings.sections.privacy.consentPendingBadge", { defaultValue: "尚未授权" })}
          </span>
        </div>
        {consentGranted && consentRecord ? (
          <div className="space-y-0.5 text-muted-foreground">
            <p data-testid="privacy-consent-granted-at">
              {t("settings.sections.privacy.consentGrantedAt", {
                time: formatConsentTimestamp(consentRecord.grantedAt, isEnglish),
                defaultValue: "授权时间：{{time}}",
              })}
            </p>
            {consentRecord.lastEndpointHost ? (
              <p data-testid="privacy-consent-last-host">
                {t("settings.sections.privacy.consentLastHost", {
                  host: consentRecord.lastEndpointHost,
                  defaultValue: "最近授权端点：{{host}}",
                })}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-muted-foreground">
            {t("settings.sections.privacy.consentPendingHint", {
              defaultValue:
                "首次连接公网云端 AI 端点前将弹出知情同意确认框；本机回环/局域网模型（如 Ollama、LM Studio）免弹窗。",
            })}
          </p>
        )}
      </div>

      <div className="shrink-0">
        {consentGranted ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-8"
            data-testid="privacy-consent-revoke"
            onClick={onRevoke}
          >
            {t("settings.sections.privacy.revokeConsent", { defaultValue: "撤销授权" })}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-8"
            data-testid="privacy-consent-grant"
            onClick={onGrant}
          >
            {t("settings.sections.privacy.grantConsent", { defaultValue: "立即查看并授权" })}
          </Button>
        )}
      </div>
    </div>
  )
}

function PrivacyAirGapStatusRow({ offlineMode }: { offlineMode: boolean }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="privacy-air-gap-status"
      data-air-gap-active={offlineMode ? "true" : "false"}
      className="rounded-md border border-border/70 bg-muted/30 p-3 space-y-1 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        {offlineMode ? (
          <WifiOff className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
        ) : (
          <Globe className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="text-sm font-medium text-foreground">
          {t("settings.sections.privacy.airGapTitle", {
            defaultValue: "Rust 物理断网（Air-Gap）状态",
          })}
        </span>
        <span
          data-testid="privacy-air-gap-badge"
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
            offlineMode
              ? "border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border border-border bg-muted text-muted-foreground"
          }`}
        >
          {offlineMode
            ? t("settings.sections.privacy.airGapActiveBadge", { defaultValue: "物理断网已生效" })
            : t("settings.sections.privacy.airGapInactiveBadge", {
                defaultValue: "未开启（允许已配置外联）",
              })}
        </span>
      </div>
      <p className="text-muted-foreground">
        {offlineMode
          ? t("settings.sections.privacy.airGapActiveHint", {
              defaultValue:
                "离线/纯本地断网模式已开启，Rust 传输层正在物理阻断所有非本机回环的出站 HTTP/HTTPS 请求，仅放行本机回环服务（如 Ollama / LM Studio）。",
            })
          : t("settings.sections.privacy.airGapInactiveHint", {
              defaultValue:
                "当前未开启物理断网模式。如需完全阻断公网与局域网外联，可在「设置 → 向量检索/Embedding模型」开启离线模式。",
            })}
      </p>
    </div>
  )
}

/**
 * 隐私与本地数据声明面板（挂载于数据管理设置页）：
 * 展示本地存储与加密边界、可展开完整声明、云端 AI 外发授权状态管理及 Rust 物理断网指示。
 */
export function PrivacyPolicySection() {
  const { t, i18n } = useTranslation()
  const baseId = useId()
  const policyPanelId = `${baseId}-policy-full`
  const offlineMode = useWikiStore((s) => Boolean(s?.offlineMode))
  const [rustAirGapActive, setRustAirGapActive] = useState(false)
  const [consentRecord, setConsentRecord] = useState<CloudAiConsentRecord | null>(() =>
    getCloudAiConsentRecord(),
  )
  const [consentGranted, setConsentGranted] = useState<boolean>(() => hasCloudAiConsent())
  const [policyExpanded, setPolicyExpanded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void getRustAirGapMode()
      .then((active) => {
        if (!cancelled) setRustAirGapActive(active)
      })
      .catch((err) => {
        logger.warn("PrivacyPolicySection", "getRustAirGapMode probe failed", {
          error: toErrorMessage(err),
        })
      })
    return () => {
      cancelled = true
    }
  }, [offlineMode])

  useEffect(
    () =>
      subscribeCloudAiConsent((next) => {
        setConsentRecord(next)
        setConsentGranted(hasCloudAiConsent())
      }),
    [],
  )

  const isEnglish =
    typeof i18n?.language === "string" && i18n.language.toLowerCase().startsWith("en")
  const policyBlocks = isEnglish ? PRIVACY_POLICY_EN : PRIVACY_POLICY_ZH

  function handleGrantConsent() {
    setPolicyExpanded(true)
    grantCloudAiConsent()
  }

  function handleRevokeConsent() {
    revokeCloudAiConsent()
  }

  return (
    <section
      data-testid="privacy-policy-section"
      className="rounded-lg border p-4 space-y-4"
    >
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
          <h3 className="font-medium">
            {t("settings.sections.privacy.title", { defaultValue: "隐私与本地数据声明" })}
          </h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.privacy.description", {
            defaultValue:
              "了解 Niko Buddy 的本地存储边界、密钥保护方式、第三方云端 AI 传输授权与物理断网状态。",
          })}
        </p>
      </div>

      <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted-foreground">
        <li>
          {t("settings.sections.privacy.summaryLocalStorage", {
            defaultValue:
              "本地优先存储：书稿正文、大纲、角色档案、.novel/ 状态与本地向量索引仅保存在本机目录，无云端书稿托管服务器。",
          })}
        </li>
        <li>
          {t("settings.sections.privacy.summaryCredentials", {
            defaultValue:
              "凭据隔离保护：桌面端 API 密钥优先存入系统凭据库（Windows Credential Manager / macOS Keychain / Linux Secret Service），降级时采用 Windows DPAPI 或设备绑定加密，绝不上传官方服务器。",
          })}
        </li>
        <li>
          {t("settings.sections.privacy.summaryCloudBoundary", {
            defaultValue:
              "第三方云端 AI 直连：仅在您主动配置公网接口并确认授权后，所需提示词与书稿片段才会由本机直连发往该服务商，不经 Niko Buddy 中转。",
          })}
        </li>
      </ul>

      <div className="space-y-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-8"
          aria-expanded={policyExpanded}
          aria-controls={policyPanelId}
          data-testid="privacy-policy-toggle"
          onClick={() => setPolicyExpanded((prev) => !prev)}
        >
          {policyExpanded ? (
            <ChevronDown className="mr-1.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="mr-1.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          {policyExpanded
            ? t("settings.sections.privacy.collapsePolicy", { defaultValue: "收起完整隐私声明" })
            : t("settings.sections.privacy.expandPolicy", { defaultValue: "展开完整隐私声明" })}
        </Button>

        {policyExpanded ? (
          <div
            id={policyPanelId}
            data-testid="privacy-policy-full-text"
            className="space-y-2.5 rounded-md border border-border/70 bg-background/60 p-3 text-xs leading-relaxed"
          >
            {policyBlocks.map((block) => (
              <div key={block.heading} className="space-y-0.5">
                <h4 className="font-medium text-foreground">{block.heading}</h4>
                <p className="text-muted-foreground">{block.body}</p>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <PrivacyConsentStatusRow
        consentGranted={consentGranted}
        consentRecord={consentRecord}
        isEnglish={isEnglish}
        onGrant={handleGrantConsent}
        onRevoke={handleRevokeConsent}
      />

      <PrivacyAirGapStatusRow offlineMode={offlineMode || rustAirGapActive} />
    </section>
  )
}
