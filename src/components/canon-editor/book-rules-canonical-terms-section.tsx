// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { Suspense, lazy, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookMarked, ChevronDown, ChevronRight } from "lucide-react"

const CanonicalTermsTab = lazy(() =>
  import("./canonical-terms-tab").then((m) => ({ default: m.CanonicalTermsTab })),
)

export interface BookRulesCanonicalTermsSectionProps {
  readonly projectPath: string
}

export function BookRulesCanonicalTermsSection({
  projectPath,
}: BookRulesCanonicalTermsSectionProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)

  return (
    <div
      className="space-y-3 rounded-xl border border-border/70 bg-secondary/20 p-3.5"
      data-testid="book-rules-canonical-terms-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <BookMarked className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>{t("canon.bookRules.canonicalTermsSectionTitle")}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("canon.bookRules.canonicalTermsSectionHint")}
          </p>
        </div>
        <button
          type="button"
          data-testid="book-rules-canonical-terms-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>
            {expanded
              ? t("canon.bookRules.canonicalTermsCollapse")
              : t("canon.bookRules.canonicalTermsExpand")}
          </span>
        </button>
      </div>

      {expanded && projectPath ? (
        <Suspense
          fallback={
            <div className="py-3 text-xs text-muted-foreground">
              {t("canon.canonicalTerms.loading")}
            </div>
          }
        >
          <CanonicalTermsTab projectPath={projectPath} />
        </Suspense>
      ) : null}
    </div>
  )
}
