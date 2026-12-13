import { useState, useEffect } from "react"
import { Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { Textarea } from "@/components/ui/textarea"
import { useWikiStore } from "@/stores/wiki-store"
import { readSoulDoc, writeSoulDoc } from "@/lib/novel/tools"
import { WikiReader } from "@/components/editor/wiki-reader"
import i18n from "@/i18n"

type SoulDocMode = "read" | "edit"

export function SoulDocEditor() {
  const project = useWikiStore((s) => s.project)
  const [content, setContent] = useState("")
  const [mode, setMode] = useState<SoulDocMode>("read")
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")

  const projectPath = project?.path
  useEffect(() => {
    if (!projectPath) return
    // DEBUG#6：切换项目时，上一项目的 readSoulDoc 晚到会覆盖当前正文（可能随后被保存）。
    let cancelled = false
    readSoulDoc(projectPath)
      .then((text) => {
        if (!cancelled) setContent(text)
      })
      .catch(() => {
        if (!cancelled) setContent("")
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  async function handleSave() {
    if (!project) return
    setSaving(true)
    try {
      await writeSoulDoc(project.path, content)
      setMessage(i18n.t("novel.soul.saveProjectSoulSuccess"))
    } catch {
      setMessage(i18n.t("novel.soul.saveProjectSoulFailed"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 p-4">
      <div className="shrink-0">
        <div className="flex items-center justify-between gap-2">
          <h1 id="project-soul-heading" className="text-base leading-none font-semibold">{i18n.t("novel.soul.projectSoul")}</h1>
          <div className="flex shrink-0 gap-1" role="group" aria-label={i18n.t("novel.soul.projectSoul")}>
            <Button
              size="sm"
              variant={mode === "read" ? "secondary" : "ghost"}
              aria-pressed={mode === "read"}
              onClick={() => setMode("read")}
            >
              {i18n.t("novel.soul.readMode")}
            </Button>
            <Button
              size="sm"
              variant={mode === "edit" ? "secondary" : "ghost"}
              aria-pressed={mode === "edit"}
              onClick={() => setMode("edit")}
            >
              {i18n.t("novel.soul.editMode")}
            </Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground mt-1">
          {i18n.t("novel.soul.projectSoulDesc")}
        </p>
      </div>
      {mode === "read" ? (
        content.trim() ? (
          <div className="subtle-scroll min-h-0 flex-1 overflow-y-auto rounded-md border bg-card p-4">
            <WikiReader body={content} />
          </div>
        ) : (
          <EditorialEmptyState
            className="min-h-[260px] flex-1"
            icon={<Sparkles className="h-5 w-5" />}
            title={i18n.t("novel.soul.projectSoulItem")}
            description={i18n.t("novel.soul.projectSoulPlaceholder")}
            primaryAction={{
              label: i18n.t("novel.soul.startWriting"),
              onClick: () => setMode("edit"),
            }}
          />
        )
      ) : (
        <>
          <Textarea
            aria-labelledby="project-soul-heading"
            className="field-sizing-fixed min-h-[260px] flex-1 resize-none font-mono text-sm"
            placeholder={i18n.t("novel.soul.projectSoulPlaceholder")}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          <div className="flex shrink-0 items-center gap-2">
            <Button onClick={handleSave} disabled={saving || content.trim() === ""}>
              {saving ? "..." : i18n.t("novel.soul.saveProjectSoul")}
            </Button>
            {message && <span className="text-sm text-muted-foreground">{message}</span>}
          </div>
        </>
      )}
    </div>
  )
}
