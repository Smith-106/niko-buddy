import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, FolderOpen, Plus, ShieldCheck, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  addTrustedWorkspaceRoot,
  getTrustedWorkspaceRoots,
  removeTrustedWorkspaceRoot,
} from "@/commands/mcp-server"
import { hasUnsafeEncodedPathTokens, isAbsolutePath, normalizeLexicalPath } from "@/lib/path-utils"
import { pickDirectory } from "@/lib/platform"
import { toErrorMessage } from "@/lib/utils"

export interface ExternalControlTrustedRootsCardProps {
  /** 允许父组件在首轮状态查询完成后触发加载，避免干扰状态探测时序。 */
  loadEnabled?: boolean
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

function isFilesystemRoot(normalizedLexical: string): boolean {
  if (normalizedLexical === "/") return true
  if (/^[A-Za-z]:\/?$/.test(normalizedLexical)) return true
  if (/^\/\/\?\/[A-Za-z]:\/?$/.test(normalizedLexical)) return true
  if (/^\/\/[^/]+(?:\/[^/]+)?\/?$/.test(normalizedLexical)) return true
  if (/^\/\/\?\/UNC\/[^/]+\/[^/]+\/?$/i.test(normalizedLexical)) return true
  return false
}

function validateCandidateRootInput(raw: string): "empty" | "invalid" | null {
  const trimmed = raw.trim()
  if (!trimmed) return "empty"
  if (
    CONTROL_CHAR_RE.test(raw) ||
    hasUnsafeEncodedPathTokens(trimmed) ||
    !isAbsolutePath(trimmed) ||
    trimmed.split(/[\\/]+/).some((seg) => seg === "." || seg === "..")
  ) {
    return "invalid"
  }
  const normalized = normalizeLexicalPath(trimmed)
  if (!normalized || isFilesystemRoot(normalized)) {
    return "invalid"
  }
  return null
}

/**
 * 受信任工作区根目录管理卡片（W3-4）。
 *
 * 唯一真源为 Tauri Rust 侧的 `trusted_workspace_roots_{get,add,remove}` IPC，
 * 绝不把受信任根目录写入 `app-state.json`。
 */
export function ExternalControlTrustedRootsCard({
  loadEnabled = true,
}: ExternalControlTrustedRootsCardProps) {
  const { t } = useTranslation()
  const [roots, setRoots] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [inputPath, setInputPath] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pendingRemoveRoot, setPendingRemoveRoot] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!loadEnabled) return
    let cancelled = false
    setLoading(true)
    void getTrustedWorkspaceRoots()
      .then((next) => {
        if (cancelled || !mountedRef.current) return
        setRoots(Array.isArray(next) ? next : [])
        setError(null)
      })
      .catch((e: unknown) => {
        if (cancelled || !mountedRef.current) return
        setError(toErrorMessage(e))
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [loadEnabled])

  const submitAdd = useCallback(
    async (rawPath: string) => {
      const validationIssue = validateCandidateRootInput(rawPath)
      if (validationIssue === "empty") {
        setError(
          t("settings.sections.externalControl.trustedRootsErrorEmpty", {
            defaultValue: "Please enter a directory path before adding.",
          }),
        )
        return
      }
      if (validationIssue === "invalid") {
        setError(
          t("settings.sections.externalControl.trustedRootsErrorInvalid", {
            defaultValue:
              "Path must be a valid non-root absolute directory without '.', '..', or encoded traversal tokens.",
          }),
        )
        return
      }

      const trimmed = rawPath.trim()
      setBusy(true)
      setError(null)
      try {
        const next = await addTrustedWorkspaceRoot(trimmed)
        if (!mountedRef.current) return
        setRoots(Array.isArray(next) ? next : [])
        setInputPath("")
        setPendingRemoveRoot(null)
      } catch (e: unknown) {
        if (!mountedRef.current) return
        setError(toErrorMessage(e))
      } finally {
        if (mountedRef.current) {
          setBusy(false)
        }
      }
    },
    [t],
  )

  const handleBrowse = useCallback(async () => {
    if (busy) return
    try {
      const picked = await pickDirectory()
      if (!picked || !mountedRef.current) return
      setInputPath(picked)
      await submitAdd(picked)
    } catch (e: unknown) {
      if (!mountedRef.current) return
      setError(toErrorMessage(e))
    }
  }, [busy, submitAdd])

  const handleConfirmRemove = useCallback(async (targetRoot: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await removeTrustedWorkspaceRoot(targetRoot)
      if (!mountedRef.current) return
      setRoots(Array.isArray(next) ? next : [])
      setPendingRemoveRoot(null)
    } catch (e: unknown) {
      if (!mountedRef.current) return
      setError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }, [])

  return (
    <div
      className="space-y-3 rounded-lg border border-border/60 p-4"
      data-testid="trusted-workspace-roots-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5 text-sm font-medium">
            <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("settings.sections.externalControl.trustedRootsTitle", {
                defaultValue: "Trusted workspace roots",
              })}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.sections.externalControl.trustedRootsHint", {
              defaultValue:
                "External agents and opt-in MainControl lifecycle tools (project.create / project.open / project.switch) may only create, open, or switch projects inside these directories. Leave empty to stay fail-closed.",
            })}
          </p>
        </div>
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void submitAdd(inputPath)
        }}
      >
        <input
          type="text"
          value={inputPath}
          disabled={busy}
          onChange={(e) => setInputPath(e.target.value)}
          placeholder={t("settings.sections.externalControl.trustedRootsInputPlaceholder", {
            defaultValue: "Enter an absolute directory path, e.g. D:/Novels or /Users/alice/Novels",
          })}
          data-testid="trusted-roots-input"
          className="h-8 min-w-[220px] flex-1 rounded-md border border-border/60 bg-background px-2.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          data-testid="trusted-roots-browse"
          onClick={() => void handleBrowse()}
        >
          <FolderOpen className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {t("settings.sections.externalControl.trustedRootsBrowse", {
            defaultValue: "Browse folder",
          })}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={busy}
          data-testid="trusted-roots-add"
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {busy
            ? t("settings.sections.externalControl.trustedRootsAdding", {
                defaultValue: "Adding...",
              })
            : t("settings.sections.externalControl.trustedRootsAdd", {
                defaultValue: "Add root",
              })}
        </Button>
      </form>

      {error ? (
        <div
          role="alert"
          data-testid="trusted-roots-error"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {loading && roots.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="trusted-roots-loading">
          {t("settings.sections.externalControl.trustedRootsLoading", {
            defaultValue: "Loading trusted workspace roots...",
          })}
        </p>
      ) : roots.length === 0 ? (
        <p
          className="rounded-md border border-dashed border-border/60 px-3 py-3 text-center text-xs text-muted-foreground"
          data-testid="trusted-roots-empty"
        >
          {t("settings.sections.externalControl.trustedRootsEmpty", {
            defaultValue:
              "No trusted workspace root configured. Project lifecycle operations remain fail-closed.",
          })}
        </p>
      ) : (
        <ul
          className="divide-y divide-border/60 rounded-md border border-border/60"
          data-testid="trusted-roots-list"
        >
          {roots.map((root, idx) => {
            const confirming = pendingRemoveRoot === root
            return (
              <li
                key={root}
                data-testid={`trusted-root-item-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <code
                  className="min-w-0 flex-1 break-all font-mono text-xs"
                  data-testid={`trusted-root-path-${idx}`}
                >
                  {root}
                </code>
                {confirming ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-amber-600 dark:text-amber-400">
                      {t("settings.sections.externalControl.trustedRootsRemoveConfirmHint", {
                        defaultValue: "Confirm removal?",
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={busy}
                      className="h-6 px-2 text-[11px]"
                      data-testid={`trusted-root-remove-confirm-${idx}`}
                      onClick={() => void handleConfirmRemove(root)}
                    >
                      {t("settings.sections.externalControl.trustedRootsRemoveConfirm", {
                        defaultValue: "Confirm",
                      })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      className="h-6 px-2 text-[11px]"
                      data-testid={`trusted-root-remove-cancel-${idx}`}
                      onClick={() => setPendingRemoveRoot(null)}
                    >
                      {t("settings.sections.externalControl.trustedRootsRemoveCancel", {
                        defaultValue: "Cancel",
                      })}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    className="h-6 px-2 text-[11px]"
                    data-testid={`trusted-root-remove-${idx}`}
                    onClick={() => {
                      setError(null)
                      setPendingRemoveRoot(root)
                    }}
                  >
                    <Trash2 className="mr-1 h-3 w-3" aria-hidden="true" />
                    {t("settings.sections.externalControl.trustedRootsRemove", {
                      defaultValue: "Remove",
                    })}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
