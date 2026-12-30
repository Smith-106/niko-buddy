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

interface PolicyBlockDef {
  readonly id: string
  readonly headingKey: string
  readonly defaultHeading: string
  readonly bodyKey: string
  readonly defaultBody: string
}

const PRIVACY_POLICY_BLOCK_DEFS: readonly PolicyBlockDef[] = [
  {
    id: "storage",
    headingKey: "settings.sections.privacy.policyBlocks.storageHeading",
    defaultHeading: "1. Local-First Storage Boundary",
    bodyKey: "settings.sections.privacy.policyBlocks.storageBody",
    defaultBody:
      "Manuscripts, outlines, character profiles, .novel/ runtime state, and local vector/full-text indexes are stored in your local directories. Niko Buddy does not operate a cloud manuscript hosting server.",
  },
  {
    id: "credentials",
    headingKey: "settings.sections.privacy.policyBlocks.credentialsHeading",
    defaultHeading: "2. API Key & Credential Protection",
    bodyKey: "settings.sections.privacy.policyBlocks.credentialsBody",
    defaultBody:
      "On desktop, API keys are stored in the OS credential vault (Windows Credential Manager / macOS Keychain / Linux Secret Service). On fallback, Windows uses DPAPI and other platforms use device-bound encryption (enc::v2::). Credentials are never uploaded to Niko Buddy servers.",
  },
  {
    id: "cloudBoundary",
    headingKey: "settings.sections.privacy.policyBlocks.cloudBoundaryHeading",
    defaultHeading: "3. Third-Party Cloud AI Transmission Boundary",
    bodyKey: "settings.sections.privacy.policyBlocks.cloudBoundaryBody",
    defaultBody:
      "Only after you configure a public LLM, Embedding, Rerank, or search endpoint and grant consent are prompts and relevant manuscript excerpts sent directly from your device to that provider without Niko Buddy relay. Enabling Offline / Air-Gap mode physically blocks all non-loopback outbound traffic in the Rust transport layer.",
  },
  {
    id: "telemetry",
    headingKey: "settings.sections.privacy.policyBlocks.telemetryHeading",
    defaultHeading: "4. Feedback & Optional Anonymous Telemetry",
    bodyKey: "settings.sections.privacy.policyBlocks.telemetryBody",
    defaultBody:
      "Anonymous usage telemetry is strictly opt-in and disabled by default. In-app feedback is sent only when explicitly submitted, and never includes manuscript text, titles, or API keys.",
  },
  {
    id: "localControl",
    headingKey: "settings.sections.privacy.policyBlocks.localControlHeading",
    defaultHeading: "5. Local Control Plane & Extension Security",
    bodyKey: "settings.sections.privacy.policyBlocks.localControlBody",
    defaultBody:
      "The built-in MCP server and Web Clipper bind exclusively to 127.0.0.1 and enforce independent Bearer Token authentication, origin/extension allowlists, and workspace path allowlists.",
  },
  {
    id: "userControl",
    headingKey: "settings.sections.privacy.policyBlocks.userControlHeading",
    defaultHeading: "6. Your Controls",
    bodyKey: "settings.sections.privacy.policyBlocks.userControlBody",
    defaultBody:
      "You can export or back up your work, delete local project directories, clear stored credentials, and revoke cloud AI consent from this panel at any time.",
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
            {t("settings.sections.privacy.consentTitle")}
          </span>
          <span
            data-testid="privacy-consent-badge"
            className={`rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              consentGranted
                ? "border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border border-border bg-muted text-muted-foreground"
            }`}
          >
            {consentGranted
              ? t("settings.sections.privacy.consentGrantedBadge")
              : t("settings.sections.privacy.consentPendingBadge")}
          </span>
        </div>
        {consentGranted && consentRecord ? (
          <div className="space-y-0.5 text-muted-foreground">
            <p data-testid="privacy-consent-granted-at">
              {t("settings.sections.privacy.consentGrantedAt", {
                time: formatConsentTimestamp(consentRecord.grantedAt, isEnglish),
              })}
            </p>
            {consentRecord.lastEndpointHost ? (
              <p data-testid="privacy-consent-last-host">
                {t("settings.sections.privacy.consentLastHost", {
                  host: consentRecord.lastEndpointHost,
                })}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-muted-foreground">
            {t("settings.sections.privacy.consentPendingHint")}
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
            {t("settings.sections.privacy.revokeConsent")}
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
            {t("settings.sections.privacy.grantConsent")}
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
          {t("settings.sections.privacy.airGapTitle")}
        </span>
        <span
          data-testid="privacy-air-gap-badge"
          className={`rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
            offlineMode
              ? "border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border border-border bg-muted text-muted-foreground"
          }`}
        >
          {offlineMode
            ? t("settings.sections.privacy.airGapActiveBadge")
            : t("settings.sections.privacy.airGapInactiveBadge")}
        </span>
      </div>
      <p className="text-muted-foreground">
        {offlineMode
          ? t("settings.sections.privacy.airGapActiveHint")
          : t("settings.sections.privacy.airGapInactiveHint")}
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
            {t("settings.sections.privacy.title")}
          </h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.sections.privacy.description")}
        </p>
      </div>

      <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted-foreground">
        <li>{t("settings.sections.privacy.summaryLocalStorage")}</li>
        <li>{t("settings.sections.privacy.summaryCredentials")}</li>
        <li>{t("settings.sections.privacy.summaryCloudBoundary")}</li>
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
            ? t("settings.sections.privacy.collapsePolicy")
            : t("settings.sections.privacy.expandPolicy")}
        </Button>

        {policyExpanded ? (
          <div
            id={policyPanelId}
            data-testid="privacy-policy-full-text"
            className="space-y-2.5 rounded-md border border-border/70 bg-background/60 p-3 text-xs leading-relaxed"
          >
            {PRIVACY_POLICY_BLOCK_DEFS.map((block) => (
              <div key={block.id} className="space-y-0.5">
                <h4 className="font-medium text-foreground">
                  {t(block.headingKey, { defaultValue: block.defaultHeading })}
                </h4>
                <p className="text-muted-foreground">
                  {t(block.bodyKey, { defaultValue: block.defaultBody })}
                </p>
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
