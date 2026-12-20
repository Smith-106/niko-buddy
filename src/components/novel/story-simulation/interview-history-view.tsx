import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useFocusTrap } from "@/hooks/use-focus-trap"
import { X, MessageCircle, Trash2, Clock, User, ChevronRight, Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useStorySimulationStore } from "@/stores/story-simulation-store"
import { useWikiStore } from "@/stores/wiki-store"
import { WikiReader } from "@/components/editor/wiki-reader"
import { loadInterviews, deleteInterview, exportInterview, deserializeSimulationSnapshot, loadSimulationResults } from "@/lib/novel/director"
import type { SavedInterview, NovelAgent } from "@/lib/novel/director"
import { formatOperationError } from "@/lib/format-operation-error"
import { requestConfirm } from "@/lib/confirm-dialog"

function formatInterviewDate(dateStr: string): string {
  try {
    const date = new Date(dateStr)
    return date.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    /* v8 ignore next -- 台账 interview-history-view.tsx L164：new Date(...) 只会产出合法 Date 或 Invalid Date，toLocaleString 对后者返回 "Invalid Date" 而非抛错；此 catch 仅防非标准 Intl 实现 */
    return dateStr
  }
}

async function resolveInterviewAgents(projectPath: string, interview: SavedInterview): Promise<NovelAgent[]> {
  if (interview.agentSnapshot) {
    const { agents } = deserializeSimulationSnapshot(interview.agentSnapshot)
    if (agents.length > 0) return agents
  }
  if (interview.frameworkId) {
    const results = await loadSimulationResults(projectPath, interview.frameworkId)
    for (const r of results) {
      if (r.agentSnapshot) {
        const { agents } = deserializeSimulationSnapshot(r.agentSnapshot)
        if (agents.some((a) => a.name === interview.agentName)) return agents
      }
    }
  }
  return []
}

function InterviewDetailPane({
  interview,
  resuming,
  exporting,
  deleting,
  onBack,
  onContinue,
  onExport,
  onDelete,
}: {
  interview: SavedInterview
  resuming: boolean
  exporting: string | null
  deleting: string | null
  onBack: () => void
  onContinue: (interview: SavedInterview) => void
  onExport: (interview: SavedInterview) => void
  onDelete: (interview: SavedInterview) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center justify-between border-b px-4 py-2 text-sm">
        <button
          type="button"
          className="flex items-center gap-1 text-muted-foreground hover:text-foreground"
          onClick={onBack}
        >
          <ChevronRight className="h-4 w-4 rotate-180" />
          {t("storySimulation.backToList")}
        </button>
        <div className="flex items-center gap-2">
          {interview.frameworkTitle && (
            <span className="text-xs text-muted-foreground">
              {t("storySimulation.frameworkPrefix", { title: interview.frameworkTitle })}
            </span>
          )}
          <Button variant="default" size="sm" onClick={() => onContinue(interview)} disabled={resuming}>
            {resuming ? t("storySimulation.resuming") : t("storySimulation.continueChat")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => onExport(interview)} disabled={exporting === interview.id}>
            <Download className="mr-1 h-3.5 w-3.5" />
            {exporting === interview.id ? t("storySimulation.exporting") : t("storySimulation.export")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onDelete(interview)}
            disabled={deleting === interview.id}
            className="text-destructive hover:bg-destructive/15 hover:text-destructive dark:hover:bg-destructive/25"
          >
            <Trash2 className="mr-1 h-3.5 w-3.5" />
            {deleting === interview.id ? t("storySimulation.deleting") : t("storySimulation.delete")}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="w-full min-w-0 space-y-4">
          {interview.session.messages.map((msg) => (
            <div key={msg.id} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[80%] rounded-2xl px-4 py-2 ${msg.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                <div className="mb-1 flex items-center gap-1.5 text-xs opacity-70">
                  <User className="h-3 w-3" />
                  {msg.role === "user" ? t("storySimulation.you") : interview.agentName}
                </div>
                <div className="text-sm leading-relaxed"><WikiReader body={msg.content} /></div>
              </div>
            </div>
          ))}
          {interview.session.messages.length === 0 && (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {t("storySimulation.noMessages")}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function InterviewListPane({
  loading,
  interviews,
  exporting,
  deleting,
  onSelect,
  onExport,
  onDelete,
}: {
  loading: boolean
  interviews: SavedInterview[]
  exporting: string | null
  deleting: string | null
  onSelect: (interview: SavedInterview) => void
  onExport: (interview: SavedInterview) => void
  onDelete: (interview: SavedInterview) => void
}) {
  const { t } = useTranslation()
  const getPreview = (interview: SavedInterview) => {
    const messages = interview.session.messages
    if (messages.length === 0) return t("storySimulation.emptyConversation")
    const lastMsg = messages[messages.length - 1]
    return lastMsg.content.slice(0, 50) + (lastMsg.content.length > 50 ? "..." : "")
  }
  return (
    <div className="flex w-full flex-col">
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {t("storySimulation.loading")}
        </div>
      ) : interviews.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
          <MessageCircle className="h-12 w-12 opacity-20" />
          <p className="text-sm">{t("storySimulation.noInterviews")}</p>
          <p className="text-xs">{t("storySimulation.noInterviewsHint")}</p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="space-y-2">
            {interviews.map((interview) => (
              <div
                key={interview.id}
                className="group rounded-lg border p-3 transition-colors hover:border-primary/50 hover:bg-accent/30"
              >
                <div className="flex items-start justify-between gap-3">
                  <button type="button" className="flex-1 text-left" onClick={() => onSelect(interview)}>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{interview.agentName}</span>
                      {interview.frameworkTitle && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {interview.frameworkTitle}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground line-clamp-1">{getPreview(interview)}</p>
                    <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
                      <span className="flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {formatInterviewDate(interview.updatedAt)}
                      </span>
                      <span>{t("storySimulation.messageCount", { count: interview.session.messages.length })}</span>
                    </div>
                  </button>
                  <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      onClick={(e) => {
                        e.stopPropagation()
                        onExport(interview)
                      }}
                      disabled={exporting === interview.id}
                      title={t("storySimulation.export")}
                    >
                      <Download className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0 text-destructive hover:bg-destructive/15 hover:text-destructive dark:hover:bg-destructive/25"
                      onClick={(e) => {
                        e.stopPropagation()
                        onDelete(interview)
                      }}
                      disabled={deleting === interview.id}
                      title={t("storySimulation.delete")}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export function InterviewHistoryView() {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const showInterviewHistory = useStorySimulationStore((s) => s.showInterviewHistory)
  const savedInterviews = useStorySimulationStore((s) => s.savedInterviews)
  const viewingInterview = useStorySimulationStore((s) => s.viewingInterview)
  const setShowInterviewHistory = useStorySimulationStore((s) => s.setShowInterviewHistory)
  const setSavedInterviews = useStorySimulationStore((s) => s.setSavedInterviews)
  const setViewingInterview = useStorySimulationStore((s) => s.setViewingInterview)
  const setTransientError = useStorySimulationStore((s) => s.setTransientError)
  const setTransientInfoMessage = useStorySimulationStore((s) => s.setTransientInfoMessage)
  const setContinuingInterviewId = useStorySimulationStore((s) => s.setContinuingInterviewId)
  const setActiveChatAgent = useStorySimulationStore((s) => s.setActiveChatAgent)
  const setAgentChatMessages = useStorySimulationStore((s) => s.setAgentChatMessages)

  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [exporting, setExporting] = useState<string | null>(null)
  const [resuming, setResuming] = useState(false)

  // 加载采访列表
  useEffect(() => {
    if (!showInterviewHistory || !projectPath) return
    let cancelled = false
    setLoading(true)
    loadInterviews(projectPath)
      .then((interviews) => {
        if (!cancelled) {
          setSavedInterviews(interviews)
        }
      })
      .catch((err) => {
        console.error("[InterviewHistory] Failed to load interview history:", err)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [showInterviewHistory, projectPath, setSavedInterviews])

  const handleClose = useCallback(() => {
    setShowInterviewHistory(false)
    setViewingInterview(null)
  }, [setShowInterviewHistory, setViewingInterview])

  const handleDelete = async (interview: SavedInterview) => {
    if (!projectPath) return
    if (!(await requestConfirm(t("storySimulation.deleteInterviewConfirm", { name: interview.agentName })))) return
    setDeleting(interview.id)
    try {
      await deleteInterview(projectPath, interview.id)
      const updated = savedInterviews.filter((i) => i.id !== interview.id)
      setSavedInterviews(updated)
      if (viewingInterview?.id === interview.id) {
        setViewingInterview(null)
      }
      setTransientInfoMessage(t("storySimulation.interviewDeleted"), 2000)
    } catch (err) {
      setTransientError(formatOperationError(t, err), 3000)
    } finally {
      setDeleting(null)
    }
  }

  const handleExport = async (interview: SavedInterview) => {
    if (!projectPath) return
    setExporting(interview.id)
    try {
      const filePath = await exportInterview(projectPath, interview)
      setTransientInfoMessage(t("storySimulation.interviewExported", { path: filePath }), 5000)
    } catch (err) {
      setTransientError(formatOperationError(t, err), 3000)
    } finally {
      setExporting(null)
    }
  }

  const handleContinueInterview = async (interview: SavedInterview) => {
    if (!projectPath) return
    setResuming(true)
    try {
      const agents = await resolveInterviewAgents(projectPath, interview)
      if (agents.length === 0) {
        setTransientError(t("storySimulation.cannotRestoreReadonly"), 3000)
        return
      }
      const targetAgent = agents.find((a) => a.name === interview.agentName)
      if (!targetAgent) {
        setTransientError(t("storySimulation.agentDataNotFound", { name: interview.agentName }), 3000)
        return
      }
      setAgentChatMessages(interview.session.messages)
      setActiveChatAgent({ id: targetAgent.characterId, name: targetAgent.name })
      setContinuingInterviewId(interview.id)
      setShowInterviewHistory(false)
      setViewingInterview(null)
      setTransientInfoMessage(t("storySimulation.interviewResumed"), 2000)
    } catch (err) {
      setTransientError(formatOperationError(t, err), 3000)
    } finally {
      setResuming(false)
    }
  }

  const dialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(dialogRef, { active: showInterviewHistory, autoFocus: true, onEscape: handleClose })

  if (!showInterviewHistory) return null

  return (
    <Dialog open={showInterviewHistory} onOpenChange={(next) => { if (!next) handleClose() }}>
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        tabIndex={-1}
        aria-labelledby="interview-history-modal-title"
        onClick={(e) => { if (e.target === e.currentTarget) handleClose() }}
        className="flex h-[80vh] w-full max-w-4xl flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-4xl"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <MessageCircle className="h-5 w-5 text-primary" />
            <DialogTitle id="interview-history-modal-title" className="text-base font-semibold">
              {viewingInterview
                ? t("storySimulation.chatViewTitle", { name: viewingInterview.agentName })
                : t("storySimulation.interviewHistory")}
            </DialogTitle>
          </div>
          <Button variant="ghost" size="sm" aria-label={t("common.close")} onClick={handleClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {viewingInterview ? (
            <InterviewDetailPane
              interview={viewingInterview}
              resuming={resuming}
              exporting={exporting}
              deleting={deleting}
              onBack={() => setViewingInterview(null)}
              onContinue={(iv) => void handleContinueInterview(iv)}
              onExport={(iv) => void handleExport(iv)}
              onDelete={(iv) => void handleDelete(iv)}
            />
          ) : (
            <InterviewListPane
              loading={loading}
              interviews={savedInterviews}
              exporting={exporting}
              deleting={deleting}
              onSelect={setViewingInterview}
              onExport={(iv) => void handleExport(iv)}
              onDelete={(iv) => void handleDelete(iv)}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
