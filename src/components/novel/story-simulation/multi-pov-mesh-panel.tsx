// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useState, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { WikiReader } from "@/components/editor/wiki-reader"
import { Users, GitMerge, ShieldAlert, Sparkles, Copy, Check, EyeOff, BookOpen, Layers } from "lucide-react"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { createMultiPovMesh, detectPovIntersections, generateConvergencePack, sliceContextForPov } from "@/lib/novel/director"
import { verifyPovEpistemicIntegrityWithSlm } from "@/lib/novel/tools"
import type { MultiPovMesh, PovThread, UpcomingSceneDescriptor, PovIntersection, NovelAgent, TimelineEvent } from "@/lib/novel/director"

const LOCATION_TARGET_PREFIX_RE = /^地点:/

interface MultiPovMeshPanelProps {
  agents: Map<string, NovelAgent>
  events: TimelineEvent[]
  className?: string
}

function PovThreadsSidebar({
  threads,
  activeThreadId,
  onSelect,
}: {
  threads: PovThread[]
  activeThreadId: string | null
  onSelect: (id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="col-span-3 flex flex-col border-r bg-muted/20">
      <div className="border-b px-3 py-2 text-xs font-semibold text-muted-foreground">
        {t("components.storySim.multiPovMesh.sidebarTitle")}
      </div>
      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {threads.map((thread) => {
          const isSelected = activeThreadId === thread.id
          return (
            <button
              key={thread.id} type="button" onClick={() => onSelect(thread.id)}
              className={`w-full rounded-md p-2.5 text-left transition-colors ${isSelected ? "bg-primary text-primary-foreground elevation-1" : "hover:bg-accent hover:text-accent-foreground"}`}
            >
              <div className="flex items-center justify-between">
                <span className="font-medium text-sm">{thread.characterName}</span>
                <span className={`rounded px-1.5 py-0.5 text-xs ${isSelected ? "bg-primary-foreground/20 text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{thread.role}</span>
              </div>
              <div className={`mt-1 line-clamp-1 text-xs ${isSelected ? "text-primary-foreground/80" : "text-muted-foreground"}`}>{thread.arcTheme}</div>
              <div className="mt-2 flex items-center gap-2 text-xs">
                <span className="flex items-center gap-0.5">
                  <BookOpen className="h-3 w-3" />
                  {t("components.storySim.multiPovMesh.knowsCount", { count: thread.epistemicScope.knows.length })}
                </span>
                <span className="flex items-center gap-0.5 text-destructive">
                  <EyeOff className="h-3 w-3" />
                  {t("components.storySim.multiPovMesh.secretsCount", { count: thread.epistemicScope.doesNotKnow.length })}
                </span>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function PovSliceDetailColumn({
  activeThread, sliceDirective, copiedId, testDraft, setTestDraft,
  slmChecking, slmResult, onCopy, onSlmTest,
}: {
  activeThread: PovThread | null
  sliceDirective: string
  copiedId: string | null
  testDraft: string
  setTestDraft: (v: string) => void
  slmChecking: boolean
  slmResult: { passed: boolean; message: string } | null
  onCopy: (text: string, id: string) => void
  onSlmTest: (thread: PovThread) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="col-span-5 flex flex-col border-r overflow-y-auto p-4 space-y-4">
      {activeThread ? (
        <>
          <div>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold flex items-center gap-1.5">
                <Users className="h-4 w-4 text-primary" />
                {t("components.storySim.multiPovMesh.currentPovTitle", { name: activeThread.characterName })}
              </h3>
              <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={() => onCopy(sliceDirective, "directive")}>
                {copiedId === "directive" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {t("components.storySim.multiPovMesh.copyDirectivePack")}
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t("components.storySim.multiPovMesh.isolationHint")}</p>
          </div>
          <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-warning-foreground">
              <ShieldAlert className="h-4 w-4" />
              {t("components.storySim.multiPovMesh.epistemicConstraintsTitle")}
            </div>
            {activeThread.epistemicScope.doesNotKnow.length > 0 ? (
              <ul className="list-disc pl-4 space-y-1 text-muted-foreground">
                {activeThread.epistemicScope.doesNotKnow.map((fact, idx) => (
                  <li key={`${fact}-${idx}`}>
                    {t("components.storySim.multiPovMesh.doNotDepictFact", { name: activeThread.characterName, fact })}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="text-muted-foreground">{t("components.storySim.multiPovMesh.noHiddenFacts")}</div>
            )}
          </div>
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">{t("components.storySim.multiPovMesh.generatedDirectiveLabel")}</div>
            <div className="max-h-60 overflow-y-auto rounded-md bg-muted p-3"><WikiReader body={sliceDirective} /></div>
          </div>
          <div className="rounded-lg border p-3 bg-muted/10 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold flex items-center gap-1">
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                {t("components.storySim.multiPovMesh.slmCheckTitle")}
              </span>
              <Button size="sm" className="h-6 text-xs px-2" onClick={() => onSlmTest(activeThread)} disabled={slmChecking}>
                {slmChecking ? t("components.storySim.multiPovMesh.checking") : t("components.storySim.multiPovMesh.quickCheck")}
              </Button>
            </div>
            <textarea
              value={testDraft} onChange={(e) => setTestDraft(e.target.value)}
              placeholder={t("components.storySim.multiPovMesh.testDraftPlaceholder", { name: activeThread.characterName })}
              className="w-full h-20 text-xs rounded-md border p-2 bg-background focus:outline-none focus:ring-1 focus:ring-primary"
            />
            {slmResult && (
              <div className={`rounded p-2 text-xs ${slmResult.passed ? "bg-success/10 text-success-foreground border border-success/40" : "bg-destructive/10 text-destructive border border-destructive/20"}`}>
                {slmResult.message}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {t("components.storySim.multiPovMesh.selectPovPrompt")}
        </div>
      )}
    </div>
  )
}

function PovIntersectionsColumn({
  mesh,
  copiedId,
  onCopy,
}: {
  mesh: MultiPovMesh
  copiedId: string | null
  onCopy: (text: string, id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="col-span-4 flex flex-col overflow-y-auto p-4 space-y-3 bg-muted/10">
      <div className="flex items-center justify-between border-b pb-2">
        <h3 className="text-sm font-semibold flex items-center gap-1.5">
          <GitMerge className="h-4 w-4 text-primary" />
          {t("components.storySim.multiPovMesh.intersectionsBoardTitle", { count: mesh.intersections.length })}
        </h3>
      </div>
      {mesh.intersections.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground text-center py-12">
          {t("components.storySim.multiPovMesh.noIntersectionsTitle")}<br />
          {t("components.storySim.multiPovMesh.noIntersectionsDesc")}
        </div>
      ) : (
        mesh.intersections.map((inter: PovIntersection) => {
          const packText = generateConvergencePack(mesh, inter)
          return (
            <div key={inter.id} className="rounded-lg border bg-background p-3 elevation-1 space-y-2">
              <div className="flex items-center justify-between">
                <span className="rounded bg-primary/10 text-primary px-1.5 py-0.5 text-xs font-semibold">
                  {t("components.storySim.multiPovMesh.chapterIntersectionBadge", { chapter: inter.chapterNumber })}
                </span>
                <span className="text-xs text-muted-foreground uppercase">{inter.intersectionType}</span>
              </div>
              <div className="text-xs text-foreground font-medium">{inter.description}</div>
              <div className="text-xs text-muted-foreground">
                {t("components.storySim.multiPovMesh.intersectionMeta", {
                  location: inter.location || t("components.storySim.multiPovMesh.defaultLocation"),
                  target: inter.targetItemOrGoal || t("components.storySim.multiPovMesh.defaultTarget"),
                })}
              </div>
              <div className="flex justify-end pt-1">
                <Button size="sm" variant="ghost" className="h-6 text-xs gap-1" onClick={() => onCopy(packText, inter.id)}>
                  {copiedId === inter.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {t("components.storySim.multiPovMesh.copyAlignmentPack")}
                </Button>
              </div>
            </div>
          )
        })
      )}
    </div>
  )
}

export function MultiPovMeshPanel({ agents, events, className = "" }: MultiPovMeshPanelProps) {
  const { t } = useTranslation()
  const [selectedPovId, setSelectedPovId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [testDraft, setTestDraft] = useState("")
  const [slmChecking, setSlmChecking] = useState(false)
  const [slmResult, setSlmResult] = useState<{ passed: boolean; message: string } | null>(null)

  const agentList = useMemo(() => Array.from(agents.values()), [agents])
  const mesh: MultiPovMesh = useMemo(() => {
    const characters = agentList.map((a) => ({
      id: a.characterId,
      name: a.name,
      role: a.profile || t("components.storySim.multiPovMesh.defaultRole"),
      arcTheme: t("components.storySim.multiPovMesh.defaultArcTheme", { name: a.name }),
      knows: a.cognition?.knows ? [...a.cognition.knows] : (a.knownFacts ? Array.from(a.knownFacts) : []),
      doesNotKnow: a.cognition?.doesNotKnow ? [...a.cognition.doesNotKnow] : [],
    }))
    const initialMesh = createMultiPovMesh({ title: t("components.storySim.multiPovMesh.meshTitle"), characters })
    const plannedScenes: UpcomingSceneDescriptor[] = events.map((e) => {
      const isLocationTarget = Boolean(e.targetName && LOCATION_TARGET_PREFIX_RE.test(e.targetName))
      return {
        chapterNumber: e.nodeIndex + 1, povId: `pov-${e.actorId}`,
        location: isLocationTarget ? e.targetName?.replace(LOCATION_TARGET_PREFIX_RE, "") : undefined,
        targetItemOrGoal: isLocationTarget ? undefined : e.targetName, eventSummary: e.content,
      }
    })
    detectPovIntersections(initialMesh, plannedScenes)
    return initialMesh
  }, [agentList, events, t])

  const activeThread = useMemo(() => {
    if (!selectedPovId && mesh.threads.length > 0) return mesh.threads[0]
    return mesh.threads.find((thread) => thread.id === selectedPovId) || null
  }, [mesh, selectedPovId])

  const sliceDirective = useMemo(() => (activeThread ? sliceContextForPov(mesh, activeThread.id, 999, []).directive : ""), [mesh, activeThread])

  const handleCopy = (text: string, id: string) => {
    void navigator.clipboard.writeText(text)
    setCopiedId(id)
    toast.success(t("components.storySim.multiPovMesh.copiedToClipboard"))
    setTimeout(() => setCopiedId(null), 2000)
  }

  const handleSlmTest = async (thread: PovThread) => {
    if (!testDraft.trim()) return
    setSlmChecking(true)
    setSlmResult(null)
    try {
      const res = await verifyPovEpistemicIntegrityWithSlm({
        draftText: testDraft, characterName: thread.characterName, doesNotKnowFacts: thread.epistemicScope.doesNotKnow,
      })
      setSlmResult(res.passed
        ? { passed: true, message: t("components.storySim.multiPovMesh.slmPassed", { checker: res.checkedBy.toUpperCase(), name: thread.characterName }) }
        : { passed: false, message: t("components.storySim.multiPovMesh.slmFailed", { checker: res.checkedBy.toUpperCase(), facts: res.leakedFacts.join(t("components.storySim.multiPovMesh.factSeparator")) }) })
    } catch (e) {
      setSlmResult({ passed: false, message: t("components.storySim.multiPovMesh.slmError", { error: toErrorMessage(e) }) })
    } finally {
      setSlmChecking(false)
    }
  }

  return (
    <div className={`flex h-full flex-col overflow-hidden bg-background text-foreground ${className}`}>
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Layers className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">{t("components.storySim.multiPovMesh.headerTitle")}</h2>
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
            {t("components.storySim.multiPovMesh.headerStats", { threads: mesh.threads.length, intersections: mesh.intersections.length })}
          </span>
        </div>
        <div className="text-xs text-muted-foreground">{t("components.storySim.multiPovMesh.headerSubtitle")}</div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-0 overflow-hidden">
        <PovThreadsSidebar threads={mesh.threads} activeThreadId={activeThread?.id ?? null} onSelect={setSelectedPovId} />
        <PovSliceDetailColumn
          activeThread={activeThread} sliceDirective={sliceDirective} copiedId={copiedId}
          testDraft={testDraft} setTestDraft={setTestDraft} slmChecking={slmChecking}
          slmResult={slmResult} onCopy={handleCopy} onSlmTest={(thread) => void handleSlmTest(thread)}
        />
        <PovIntersectionsColumn mesh={mesh} copiedId={copiedId} onCopy={handleCopy} />
      </div>
    </div>
  )
}
