// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Collapsible zero-LLM Book Context & Session History Sidebar for
 * `AntigravityAcpView`.
 *
 * Safety & Performance invariants:
 * - Renders `null` when closed so mounting `AntigravityAcpView` performs zero I/O.
 * - Strictly read-only: only lists chapters (from in-memory fileTree), pending
 *   drafts, active foreshadowing threads, and in-memory slot session history.
 * - Clicking a chapter selects it for context attachment; clicking a prompt
 *   helper strictly pre-fills the composer (`autoSend: false`).
 */

import { memo, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, BookOpen, Clock, FileText, History, Layers, RefreshCw, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpRemoteSessionSummary, AcpRoleSlotId } from "@/lib/antigravity-acp-client"
import { listChapterDrafts } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { getActiveForeshadowings, loadForeshadowingTracker, type Foreshadowing } from "@/lib/novel/memory"
import { logger, toErrorMessage } from "@/lib/utils"
import type { AcpSessionHistoryEntry } from "@/stores/antigravity-acp-store"
import type { FileNode } from "@/types/wiki"
import {
  extractChapterFilesFromTree,
  sanitizeManualSessionId,
} from "./antigravity-acp-context-helpers"
import {
  buildContextPackPreflightPrompt,
  buildForeshadowingPayoffPrompt,
} from "./antigravity-acp-handoff-helpers"
import { ACP_CONTEXT_MAX_CHARS } from "./antigravity-acp-view-helpers"

export interface AntigravityAcpContextSidebarProps {
  open: boolean
  onClose: () => void
  projectPath: string
  workspacePath?: string
  fileTree: readonly FileNode[]
  selectedFile: string | null
  fileContentLength?: number
  nextChapterNumber?: number
  activeSlot: AcpRoleSlotId
  activeSessionId: string | null
  sessionHistory: readonly AcpSessionHistoryEntry[]
  connected?: boolean
  supportsLoadSession?: boolean
  supportsListSessions?: boolean
  remoteSessions?: readonly AcpRemoteSessionSummary[]
  remoteSessionsLoading?: boolean
  onRefreshRemoteSessions?: () => void
  busy: boolean
  prompting: boolean
  onSelectChapterFile: (path: string) => void
  onOpenDraftDrawer: () => void
  onPrefillPrompt: (prompt: string) => void
  onLoadHistorySession?: (sessionId: string, cwd: string) => void
}

function AcpContextPreflightSection({
  selectedFile,
  fileContentLength,
  nextChapterNumber,
  language,
  onPrefillPrompt,
}: {
  selectedFile: string | null
  fileContentLength: number
  nextChapterNumber?: number
  language: string
  onPrefillPrompt: (prompt: string) => void
}) {
  const { t } = useTranslation()
  const exceedsInlineLimit = fileContentLength > ACP_CONTEXT_MAX_CHARS
  return (
    <section
      className={`space-y-1.5 rounded border p-2 ${
        exceedsInlineLimit
          ? "border-warning/50 bg-warning/10"
          : "border-border/60 bg-background/60"
      }`}
      data-testid="acp-context-sidebar-preflight"
    >
      <div className="flex items-center justify-between gap-1 font-medium text-foreground">
        <span className="inline-flex items-center gap-1">
          <Layers className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("antigravityAcp.contextSidebar.preflightTitle")}
        </span>
        {fileContentLength > 0 && (
          <span className="font-mono text-[0.625rem] text-muted-foreground">
            {fileContentLength.toLocaleString()} / {ACP_CONTEXT_MAX_CHARS.toLocaleString()}
          </span>
        )}
      </div>
      {exceedsInlineLimit ? (
        <p
          className="flex items-start gap-1 text-[0.6875rem] text-warning-foreground"
          data-testid="acp-context-preflight-clip-warning"
        >
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          <span>
            {t("antigravityAcp.contextSidebar.preflightClipWarning", {
              limit: ACP_CONTEXT_MAX_CHARS,
            })}
          </span>
        </p>
      ) : (
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.contextSidebar.preflightHint")}
        </p>
      )}
      <Button
        type="button"
        variant={exceedsInlineLimit ? "secondary" : "outline"}
        size="sm"
        className="h-6 w-full text-[0.6875rem]"
        data-testid="acp-context-preflight-pack-btn"
        onClick={() =>
          onPrefillPrompt(
            buildContextPackPreflightPrompt({
              chapterNumber: nextChapterNumber,
              selectedFile,
              lang: language,
            }),
          )
        }
      >
        <Sparkles className="mr-1 h-3 w-3" aria-hidden="true" />
        {t("antigravityAcp.contextSidebar.preflightAssembleBtn")}
      </Button>
    </section>
  )
}

function AcpManualSessionRecoveryRow({
  projectPath,
  disabled,
  onLoadHistorySession,
}: {
  projectPath: string
  disabled: boolean
  onLoadHistorySession: (sessionId: string, cwd: string) => void
}) {
  const { t } = useTranslation()
  const [manualId, setManualId] = useState("")
  const [invalid, setInvalid] = useState(false)

  const handleSubmit = () => {
    const clean = sanitizeManualSessionId(manualId)
    if (!clean) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    onLoadHistorySession(clean, projectPath)
    setManualId("")
  }

  return (
    <div className="space-y-1 pt-1" data-testid="acp-manual-session-id-form">
      <div className="flex items-center gap-1">
        <input
          type="text"
          value={manualId}
          onChange={(e) => {
            setManualId(e.target.value)
            if (invalid) setInvalid(false)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              handleSubmit()
            }
          }}
          disabled={disabled}
          placeholder={t("antigravityAcp.contextSidebar.manualSessionPlaceholder")}
          aria-label={t("antigravityAcp.contextSidebar.manualSessionPlaceholder")}
          data-testid="acp-manual-session-id-input"
          className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-1.5 font-mono text-[0.6875rem]"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 shrink-0 px-2 text-[0.625rem]"
          disabled={disabled || !manualId.trim()}
          onClick={handleSubmit}
          data-testid="acp-manual-session-id-load-btn"
        >
          {t("antigravityAcp.contextSidebar.manualSessionLoadBtn")}
        </Button>
      </div>
      {invalid && (
        <p className="text-[0.625rem] text-destructive" data-testid="acp-manual-session-id-error">
          {t("antigravityAcp.contextSidebar.manualSessionInvalid")}
        </p>
      )}
    </div>
  )
}

function AcpRemoteSessionsSection({
  remoteSessions,
  remoteSessionsLoading,
  activeSessionId,
  supportsLoadSession,
  effectiveWorkspace,
  busy,
  prompting,
  onRefreshRemoteSessions,
  onLoadHistorySession,
}: {
  remoteSessions: readonly AcpRemoteSessionSummary[]
  remoteSessionsLoading: boolean
  activeSessionId: string | null
  supportsLoadSession?: boolean
  effectiveWorkspace: string
  busy: boolean
  prompting: boolean
  onRefreshRemoteSessions?: () => void
  onLoadHistorySession?: (sessionId: string, cwd: string) => void
}) {
  const { t } = useTranslation()
  return (
    <section className="space-y-1.5" data-testid="acp-context-sidebar-remote-sessions">
      <div className="flex items-center justify-between gap-1 font-medium text-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Layers className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>
            {t("antigravityAcp.contextSidebar.remoteSessions", {
              count: remoteSessions.length,
            })}
          </span>
        </span>
        {onRefreshRemoteSessions && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0 text-muted-foreground"
            disabled={remoteSessionsLoading}
            onClick={onRefreshRemoteSessions}
            aria-label={t("antigravityAcp.recheck")}
            data-testid="acp-remote-sessions-refresh"
          >
            <RefreshCw
              className={`h-3 w-3 ${remoteSessionsLoading ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
          </Button>
        )}
      </div>
      {remoteSessionsLoading ? (
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.contextSidebar.remoteSessionsLoading")}
        </p>
      ) : remoteSessions.length === 0 ? (
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.contextSidebar.noRemoteSessions")}
        </p>
      ) : (
        <ul className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
          {remoteSessions.map((item) => {
            const isCurrent = item.sessionId === activeSessionId
            const canLoad =
              !isCurrent &&
              supportsLoadSession !== false &&
              Boolean(onLoadHistorySession) &&
              !busy &&
              !prompting
            return (
              <li
                key={item.sessionId}
                className={`flex items-center justify-between gap-1.5 rounded border px-2 py-1 ${
                  isCurrent
                    ? "border-success/40 bg-success/10"
                    : "border-border/50 bg-background/60"
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground">
                    {item.title || item.sessionId.slice(0, 8)}
                  </div>
                  <div className="truncate font-mono text-[0.625rem] text-muted-foreground">
                    {item.sessionId.slice(0, 8)}
                    {item.updatedAt ? ` · ${item.updatedAt}` : ""}
                  </div>
                </div>
                {isCurrent ? (
                  <span className="shrink-0 text-[0.625rem] font-medium text-success-foreground">
                    {t("antigravityAcp.contextSidebar.currentSession")}
                  </span>
                ) : canLoad ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 shrink-0 px-1.5 text-[0.625rem]"
                    data-testid={`acp-remote-session-load-${item.sessionId}`}
                    onClick={() =>
                      onLoadHistorySession?.(item.sessionId, item.cwd || effectiveWorkspace)
                    }
                  >
                    {t("antigravityAcp.contextSidebar.loadSessionBtn")}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

export const AntigravityAcpContextSidebar = memo(function AntigravityAcpContextSidebar({
  open,
  onClose,
  projectPath,
  workspacePath,
  fileTree,
  selectedFile,
  fileContentLength = 0,
  nextChapterNumber,
  activeSlot,
  activeSessionId,
  sessionHistory,
  connected = false,
  supportsLoadSession,
  supportsListSessions,
  remoteSessions = [],
  remoteSessionsLoading = false,
  onRefreshRemoteSessions,
  busy,
  prompting,
  onSelectChapterFile,
  onOpenDraftDrawer,
  onPrefillPrompt,
  onLoadHistorySession,
}: AntigravityAcpContextSidebarProps) {
  const { t, i18n } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [pendingDrafts, setPendingDrafts] = useState<ChapterDraft[]>([])
  const [activeThreads, setActiveThreads] = useState<Foreshadowing[]>([])
  const [refreshTick, setRefreshTick] = useState(0)

  const hasProjectPath = Boolean(projectPath.trim())
  const effectiveWorkspace = projectPath.trim() || workspacePath?.trim() || ""
  const chapterFiles = useMemo(() => extractChapterFilesFromTree(fileTree), [fileTree])

  useEffect(() => {
    if (!open || !hasProjectPath) {
      setPendingDrafts([])
      setActiveThreads([])
      return
    }
    let cancelled = false
    setLoading(true)
    void Promise.all([
      listChapterDrafts(projectPath).catch((err: unknown) => {
        logger.warn("AntigravityAcpContextSidebar", "listChapterDrafts failed", {
          error: toErrorMessage(err),
        })
        return [] as ChapterDraft[]
      }),
      loadForeshadowingTracker(projectPath)
        .then((store) => getActiveForeshadowings(store))
        .catch((err: unknown) => {
          logger.warn("AntigravityAcpContextSidebar", "loadForeshadowingTracker failed", {
            error: toErrorMessage(err),
          })
          return [] as Foreshadowing[]
        }),
    ])
      .then(([drafts, threads]) => {
        if (cancelled) return
        const pending = drafts
          .filter((d) => d.status !== "saved" && d.status !== "failed")
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        setPendingDrafts(pending)
        setActiveThreads(threads)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [hasProjectPath, open, projectPath, refreshTick])

  if (!open) return null

  return (
    <aside
      aria-label={t("antigravityAcp.contextSidebar.title")}
      data-testid="acp-context-sidebar"
      className="flex h-full w-72 shrink-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-card/95 lg:w-80"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border/60 px-3 py-2.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate">{t("antigravityAcp.contextSidebar.title")}</span>
          </div>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("antigravityAcp.contextSidebar.subtitle")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0 text-muted-foreground"
            disabled={loading}
            onClick={() => setRefreshTick((n) => n + 1)}
            aria-label={t("antigravityAcp.recheck")}
            data-testid="acp-context-sidebar-refresh"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0 text-muted-foreground"
            onClick={onClose}
            aria-label={t("antigravityAcp.contextSidebar.close")}
            data-testid="acp-context-sidebar-close"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
        {hasProjectPath && (
          <>
            <AcpContextPreflightSection
              selectedFile={selectedFile}
              fileContentLength={fileContentLength}
              nextChapterNumber={nextChapterNumber}
              language={i18n.language || "zh"}
              onPrefillPrompt={onPrefillPrompt}
            />

            {/* 1. Pending Drafts */}
            <section className="space-y-1.5" data-testid="acp-context-sidebar-drafts">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">
              {t("antigravityAcp.contextSidebar.pendingDrafts", { count: pendingDrafts.length })}
            </span>
            {pendingDrafts.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[0.6875rem] text-primary"
                onClick={onOpenDraftDrawer}
                data-testid="acp-context-sidebar-open-drafts"
              >
                {t("antigravityAcp.contextSidebar.openDraftDrawer")}
              </Button>
            )}
          </div>
          {pendingDrafts.length === 0 ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("antigravityAcp.contextSidebar.noPendingDrafts")}
            </p>
          ) : (
            <ul className="space-y-1">
              {pendingDrafts.slice(0, 6).map((draft) => (
                <li
                  key={draft.id}
                  className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background/70 px-2 py-1"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">{draft.chapterName}</div>
                    <div className="text-[0.625rem] text-muted-foreground">
                      {draft.adoptionGate?.status ?? "unassessed"} · {draft.content.length}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 shrink-0 px-1.5 text-[0.6875rem]"
                    title={t("antigravityAcp.contextSidebar.openDraftDrawer")} aria-label={t("antigravityAcp.contextSidebar.openDraftDrawer")} onClick={onOpenDraftDrawer}
                  >
                    <FileText className="h-3 w-3" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 2. Unresolved Foreshadowing */}
        <section className="space-y-1.5" data-testid="acp-context-sidebar-foreshadowing">
          <div className="font-medium text-foreground">
            {t("antigravityAcp.contextSidebar.foreshadowing", { count: activeThreads.length })}
          </div>
          {activeThreads.length === 0 ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("antigravityAcp.contextSidebar.noForeshadowing")}
            </p>
          ) : (
            <ul className="space-y-1">
              {activeThreads.slice(0, 8).map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-1.5 rounded border border-border/50 bg-background/60 px-2 py-1"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">{item.name}</div>
                    <div className="text-[0.625rem] text-muted-foreground">
                      {item.plantedChapter ? `Ch.${item.plantedChapter}` : "—"} · {item.status}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 shrink-0 px-1.5 text-[0.625rem] text-primary"
                    title={t("antigravityAcp.contextSidebar.prefillPayoffHint")} aria-label={t("antigravityAcp.contextSidebar.prefillPayoffHint")}
                    data-testid={`acp-context-foreshadowing-prefill-${item.id}`}
                    onClick={() => {
                      onPrefillPrompt(
                        buildForeshadowingPayoffPrompt(item.name, item.description, i18n.language || "zh"),
                      )
                    }}
                  >
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 3. Formal Chapters (click to select for context attachment) */}
        <section className="space-y-1.5" data-testid="acp-context-sidebar-chapters">
          <div className="font-medium text-foreground">
            {t("antigravityAcp.contextSidebar.chapters", { count: chapterFiles.length })}
          </div>
          {chapterFiles.length === 0 ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("antigravityAcp.contextSidebar.noChapters")}
            </p>
          ) : (
            <ul className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
              {chapterFiles.slice(-20).reverse().map((ch) => {
                const isSelected = selectedFile === ch.path
                return (
                  <li key={ch.path}>
                    <button
                      type="button"
                      data-testid={`acp-context-chapter-${ch.chapterNumber ?? ch.name}`}
                      onClick={() => onSelectChapterFile(ch.path)}
                      className={`flex w-full items-center justify-between rounded border px-2 py-1 text-left text-[0.6875rem] transition-colors ${
                        isSelected
                          ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                          : "border-border/50 bg-background/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      <span className="truncate">{ch.name}</span>
                      {ch.chapterNumber !== null && (
                        <span className="ml-1 shrink-0 font-mono text-[0.625rem] opacity-75">
                          #{ch.chapterNumber}
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
          </>
        )}

        {/* 4. Native agy Workspace Sessions (session/list) */}
        {connected && supportsListSessions !== false && (
          <AcpRemoteSessionsSection
            remoteSessions={remoteSessions}
            remoteSessionsLoading={remoteSessionsLoading}
            activeSessionId={activeSessionId}
            supportsLoadSession={supportsLoadSession}
            effectiveWorkspace={effectiveWorkspace}
            busy={busy}
            prompting={prompting}
            onRefreshRemoteSessions={onRefreshRemoteSessions}
            onLoadHistorySession={onLoadHistorySession}
          />
        )}

        {/* 5. In-Memory Slot Session History */}
        <section className="space-y-1.5" data-testid="acp-context-sidebar-sessions">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <History className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>
              {t("antigravityAcp.contextSidebar.sessionHistory", {
                slot: t(`antigravityAcp.slots.${activeSlot}`),
                count: sessionHistory.length,
              })}
            </span>
          </div>
          {sessionHistory.length === 0 ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("antigravityAcp.contextSidebar.noSessionHistory")}
            </p>
          ) : (
            <ul className="space-y-1">
              {sessionHistory.map((entry) => {
                const isCurrent = entry.sessionId === activeSessionId
                const canLoad =
                  !isCurrent &&
                  supportsLoadSession !== false &&
                  Boolean(onLoadHistorySession) &&
                  !busy &&
                  !prompting
                return (
                  <li
                    key={entry.sessionId}
                    className={`flex items-center justify-between gap-1.5 rounded border px-2 py-1 ${
                      isCurrent
                        ? "border-success/40 bg-success/10"
                        : "border-border/50 bg-background/60"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 font-mono text-[0.6875rem]">
                        <span>{entry.sessionId.slice(0, 8)}</span>
                        {entry.attachedLocalMcp && (
                          <span className="rounded bg-primary/15 px-1 text-[0.5625rem] font-sans text-primary">
                            MCP
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 text-[0.625rem] text-muted-foreground">
                        <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>{new Date(entry.createdAt).toLocaleTimeString()}</span>
                      </div>
                    </div>
                    {isCurrent ? (
                      <span className="shrink-0 text-[0.625rem] font-medium text-success-foreground">
                        {t("antigravityAcp.contextSidebar.currentSession")}
                      </span>
                    ) : canLoad ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-1.5 text-[0.625rem]"
                        data-testid={`acp-history-load-${entry.sessionId}`}
                        onClick={() => onLoadHistorySession?.(entry.sessionId, entry.cwd)}
                      >
                        {t("antigravityAcp.contextSidebar.loadSessionBtn")}
                      </Button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
          {onLoadHistorySession && supportsLoadSession !== false && (
            <AcpManualSessionRecoveryRow
              projectPath={effectiveWorkspace}
              disabled={busy || prompting}
              onLoadHistorySession={onLoadHistorySession}
            />
          )}
        </section>
      </div>
    </aside>
  )
})
