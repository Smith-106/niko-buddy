import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/platform"
import { toErrorMessage } from "@/lib/utils"

interface ProbeState {
  status: "loading" | "ok" | "err"
  version: string | null
  error: string | null
}

/** 非桌面端占位错误码：渲染时翻译，不直接把内部码暴露给用户。 */
const DESKTOP_ONLY = "desktopOnly"

const PROBES = [
  { key: "claude", command: "claude_cli_detect" },
  { key: "codex", command: "codex_cli_detect" },
  { key: "cursor", command: "cursor_cli_detect" },
  { key: "antigravity", command: "antigravity_cli_detect" },
] as const

/**
 * 本地 CLI 四探针统一状态条（第二波范围A）。
 * 并行 invoke 四个 detect 命令，一次展示 claude/codex/cursor/antigravity 安装态；
 * 只读诊断：失败只显示 error，不阻断设置页其他操作。
 */
export function CliProbeStrip() {
  const { t } = useTranslation()
  const [states, setStates] = useState<Record<string, ProbeState>>({})
  const [refreshing, setRefreshing] = useState(false)

  const run = useCallback(async () => {
    if (!isTauri()) {
      const err = { status: "err", version: null, error: DESKTOP_ONLY } as ProbeState
      setStates({ claude: err, codex: err, cursor: err, antigravity: err })
      return
    }
    setRefreshing(true)
    const results = await Promise.all(
      PROBES.map(async (p) => {
        try {
          const r = await invoke<{ installed?: boolean; version?: string | null; error?: string | null } | null | undefined>(p.command)
          if (!r || typeof r !== "object" || typeof r.installed !== "boolean") {
            return [p.key, { status: "err", version: null, error: null }] as const
          }
          return [p.key, { status: r.installed ? "ok" : "err", version: r.version ?? null, error: r.error ?? null }] as const
        } catch (err) {
          return [p.key, { status: "err", version: null, error: toErrorMessage(err) }] as const
        }
      }),
    )
    setStates(Object.fromEntries(results))
    setRefreshing(false)
  }, [])

  useEffect(() => {
    void run()
  }, [run])

  return (
    <div className="@container rounded-lg border border-border/60 bg-muted/20 p-3" data-testid="cli-probe-strip">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold">{t("settings.sections.llm.cliStrip.title")}</h3>
        <button
          type="button"
          onClick={() => void run()}
          disabled={refreshing}
          className="ml-auto inline-flex min-h-6 items-center rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {refreshing
            ? t("settings.sections.llm.cliStatus.checking")
            : t("settings.sections.llm.cliStatus.recheck")}
        </button>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-2 @[340px]:grid-cols-2 @[560px]:grid-cols-4" aria-live="polite">
        {PROBES.map((p) => {
          const s = states[p.key]
          const dot = !s || s.status === "loading" ? "bg-muted-foreground" : s.status === "ok" ? "bg-success" : "bg-destructive"
          return (
            <div key={p.key} className="min-w-0 overflow-hidden rounded-md border border-border/50 px-2 py-1.5 text-xs" data-testid={`cli-probe-${p.key}`}>
              <div className="flex items-center gap-1.5 font-medium">
                <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
                <span className="truncate">{p.key}</span>
              </div>
              <div className="mt-0.5 truncate tabular-nums text-muted-foreground" title={s?.status === "ok" ? (s.version ?? "ok") : (s?.error ?? undefined)}>
                {!s
                  ? "…"
                  : s.status === "ok"
                    ? (s.version ?? "ok")
                    : s.error === DESKTOP_ONLY
                      ? t("settings.sections.llm.cliStatus.desktopOnly")
                      : (s.error ?? t("settings.sections.llm.cliStrip.unavailable"))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
