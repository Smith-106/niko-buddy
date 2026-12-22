// SPDX-License-Identifier: GPL-3.0-only

import { useState } from "react"
import {
  BookOpen,
  Bug,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  GitBranch,
  MessageSquare,
  Scale,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"

const REPOSITORY_URL = "https://github.com/Smith-106/niko-buddy"
const ISSUES_URL = "https://github.com/Smith-106/niko-buddy/issues"
const DISCUSSIONS_URL = "https://github.com/Smith-106/niko-buddy/discussions"
const DOCS_URL = "https://smith-106.github.io/niko-buddy/"
const LICENSE_URL = "https://github.com/Smith-106/niko-buddy/blob/master/LICENSE"
const PROVENANCE_URL =
  "https://github.com/Smith-106/niko-buddy/blob/master/docs/legal/UPSTREAM-PROVENANCE-GPL3.md"

const COMMUNITY_LINKS = [
  {
    id: "repository",
    url: REPOSITORY_URL,
    icon: GitBranch,
    titleKey: "settings.sections.contactSupport.community.links.repository.title",
    descriptionKey: "settings.sections.contactSupport.community.links.repository.description",
  },
  {
    id: "issues",
    url: ISSUES_URL,
    icon: Bug,
    titleKey: "settings.sections.contactSupport.community.links.issues.title",
    descriptionKey: "settings.sections.contactSupport.community.links.issues.description",
  },
  {
    id: "discussions",
    url: DISCUSSIONS_URL,
    icon: MessageSquare,
    titleKey: "settings.sections.contactSupport.community.links.discussions.title",
    descriptionKey: "settings.sections.contactSupport.community.links.discussions.description",
  },
  {
    id: "docs",
    url: DOCS_URL,
    icon: BookOpen,
    titleKey: "settings.sections.contactSupport.community.links.docs.title",
    descriptionKey: "settings.sections.contactSupport.community.links.docs.description",
  },
] as const

function handleOpenExternal(url: string): void {
  void openExternalUrl(url).catch((err) => {
    logger.warn("contact-support", "failed to open external URL", {
      error: toErrorMessage(err),
    })
  })
}

function CommunitySupportCard() {
  const { t } = useTranslation()
  return (
    <section
      data-testid="support-community-card"
      className="rounded-lg border border-border/80 bg-card p-5"
    >
      <div className="flex items-start gap-3">
        <div className="shrink-0 rounded-md bg-primary/10 p-2 text-primary">
          <MessageSquare aria-hidden="true" className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground">
            {t("settings.sections.contactSupport.community.title")}
          </h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("settings.sections.contactSupport.community.description")}
          </p>
          <div className="mt-4 grid grid-cols-1 gap-3 @[600px]:grid-cols-2">
            {COMMUNITY_LINKS.map((item) => {
              const Icon = item.icon
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between gap-3 rounded-md border border-border/70 bg-secondary/25 p-3.5 transition-colors hover:border-primary/40 hover:bg-secondary/40"
                >
                  <div className="flex items-start gap-2.5">
                    <Icon
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground">
                        {t(item.titleKey)}
                      </div>
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">
                        {t(item.descriptionKey)}
                      </p>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`support-link-${item.id}`}
                      onClick={() => handleOpenExternal(item.url)}
                      className="gap-1.5"
                    >
                      <span>{t("settings.sections.contactSupport.community.openExternal")}</span>
                      <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </section>
  )
}

function GplLegalNoticesCard() {
  const { t } = useTranslation()
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "unknown"

  return (
    <section
      data-testid="support-legal-notices-card"
      className="rounded-lg border border-border/80 bg-card p-5"
    >
      <div className="flex items-start gap-3">
        <div className="shrink-0 rounded-md bg-primary/10 p-2 text-primary">
          <Scale aria-hidden="true" className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {t("settings.sections.contactSupport.legal.title")}
              </h3>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("settings.sections.contactSupport.legal.description")}
              </p>
            </div>
            <span
              data-testid="support-license-badge"
              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary"
            >
              <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />
              <span>GPL-3.0-only</span>
            </span>
          </div>

          <dl className="grid grid-cols-1 gap-3 rounded-md border border-border/60 bg-secondary/20 p-3.5 text-xs @[540px]:grid-cols-2">
            <div>
              <dt className="font-medium text-muted-foreground">
                {t("settings.sections.contactSupport.legal.appVersionLabel")}
              </dt>
              <dd
                data-testid="support-app-version"
                className="mt-1 font-semibold text-foreground"
              >
                {t("settings.sections.contactSupport.legal.appVersionValue", {
                  version: appVersion,
                })}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-muted-foreground">
                {t("settings.sections.contactSupport.legal.licenseLabel")}
              </dt>
              <dd className="mt-1 font-semibold text-foreground">
                {t("settings.sections.contactSupport.legal.licenseValue")}
              </dd>
            </div>
            <div className="@[540px]:col-span-2">
              <dt className="font-medium text-muted-foreground">
                {t("settings.sections.contactSupport.legal.copyrightLabel")}
              </dt>
              <dd className="mt-1 space-y-1 text-foreground">
                <div>{t("settings.sections.contactSupport.legal.copyrightPrimary")}</div>
                <div className="text-muted-foreground">
                  {t("settings.sections.contactSupport.legal.copyrightUpstream")}
                </div>
              </dd>
            </div>
          </dl>

          {/* Standard GPL-3.0 Warranty Disclaimer */}
          <div
            data-testid="support-warranty-notice"
            className="rounded-md border border-border/70 bg-muted/35 p-3.5"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <ShieldAlert aria-hidden="true" className="h-4 w-4 shrink-0 text-amber-500" />
              <span>{t("settings.sections.contactSupport.legal.warrantyTitle")}</span>
            </div>
            <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
              {t("settings.sections.contactSupport.legal.warrantyBody")}
            </p>
          </div>

          {/* Legal document actions & interactive summary toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="support-open-license"
              onClick={() => handleOpenExternal(LICENSE_URL)}
              className="gap-1.5"
            >
              <FileText aria-hidden="true" className="h-3.5 w-3.5" />
              <span>{t("settings.sections.contactSupport.legal.viewLicense")}</span>
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="support-open-provenance"
              onClick={() => handleOpenExternal(PROVENANCE_URL)}
              className="gap-1.5"
            >
              <Scale aria-hidden="true" className="h-3.5 w-3.5" />
              <span>{t("settings.sections.contactSupport.legal.viewProvenance")}</span>
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="support-toggle-license-summary"
              aria-expanded={summaryExpanded}
              onClick={() => setSummaryExpanded((prev) => !prev)}
              className="gap-1.5"
            >
              <span>
                {summaryExpanded
                  ? t("settings.sections.contactSupport.legal.toggleSummaryCollapse")
                  : t("settings.sections.contactSupport.legal.toggleSummaryExpand")}
              </span>
              {summaryExpanded ? (
                <ChevronUp aria-hidden="true" className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>

          {summaryExpanded && (
            <div
              data-testid="support-license-summary"
              className="space-y-2 rounded-md border border-border/70 bg-secondary/20 p-3.5 text-xs leading-5 text-muted-foreground"
            >
              <div className="font-semibold text-foreground">
                {t("settings.sections.contactSupport.legal.summaryTitle")}
              </div>
              <ul className="list-disc space-y-1.5 pl-4">
                <li>{t("settings.sections.contactSupport.legal.summaryFreedom")}</li>
                <li>{t("settings.sections.contactSupport.legal.summaryCopyleft")}</li>
                <li>{t("settings.sections.contactSupport.legal.summaryCompatibility")}</li>
              </ul>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

/**
 * Open-source support & license section:
 * - Official community & documentation links via safe external opener.
 * - Interactive GNU GPL-3.0-only Section 5(d) Appropriate Legal Notices card.
 */
export function ContactSupportSection() {
  const { t } = useTranslation()

  return (
    <div className="@container space-y-6">
      <div>
        <h2 className="text-xl font-semibold">
          {t("settings.sections.contactSupport.title")}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.contactSupport.description")}
        </p>
      </div>
      <CommunitySupportCard />
      <GplLegalNoticesCard />
    </div>
  )
}
