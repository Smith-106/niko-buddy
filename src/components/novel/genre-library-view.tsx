/**
 * genre-library-view.tsx — 题材基底库视图（只读浏览）。
 *
 * ## 职责
 *   - 男女频切换 + 主分类 → 子类型树浏览（子类型只渲染 label，不写盘）；
 *   - 本项目 `.novel/asset-library/genre_base.json` 快照状态
 *    （present / 条目数 / 内容哈希），缺失时诚实标注「未生成」，绝不造条目。
 *
 * ## 数据源
 *   - 静态分类树：barrel 转出的 `CHANNELS`（真源 `src/lib/novel/planning/outline-genres.ts`
 *    男频 18 + 女频 18 主分类静态树；BGH-20261019 m5 已删除本地内嵌快照）；
 *   - 项目快照：barrel 转出的 `loadAssetLibrarySnapshot(projectPath, "genre_base")`
 *    （见 `src/lib/novel/memory/asset-library-store.ts`，缺失 → present:false）。
 *
 * ## 缺口记录（2026-10-19，纪律：走 barrel、不 deep import `@/lib/novel/*`）
 *   - BGH-20261019 m5 已解决：`outline-genres.ts` 补 `export CHANNELS` + barrel 转出，
 *     本视图改从 `@/lib/novel` 导入，内嵌快照与 max-len 豁免已删除。
 *
 * 中文 UI；只读（切换频道/分类只改本地 state，不写盘）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Database, Loader2 } from "lucide-react"
import { ReportPage, ReportSection } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { CHANNELS } from "@/lib/novel/director"
import { loadAssetLibrarySnapshot } from "@/lib/novel/skills"
import type { ChannelGenre, MainGenre, SubGenre } from "@/lib/novel/director"
import type { AssetLibrarySnapshot } from "@/lib/novel/skills"

/** 频道（男频 / 女频）——真源 `outline-genres.ts` 经 barrel 转出（BGH-20261019 m5）。 */
type GenreChannel = ChannelGenre
type GenreMainCategory = MainGenre
type GenreSubType = SubGenre



export interface GenreLibraryViewProps {
  /** 项目根路径（快照装载用 `{projectPath}/.novel/asset-library/genre_base.json`）。 */
  readonly projectPath: string
  /** 显式注入快照（测试/预览优先；提供后跳过磁盘装载）。 */
  readonly snapshot?: AssetLibrarySnapshot | null
}

type ChannelKey = "male" | "female"

function channelByKey(key: ChannelKey): GenreChannel {
  for (const channel of CHANNELS) {
    if (channel.key === key) return channel
  }
  const fallback = CHANNELS.find((channel) => channel.key === "male")
  if (!fallback) throw new Error("genre channels missing")
  return fallback
}

function firstMainKeyOf(channel: GenreChannel): string {
  if (channel.mainGenres.length === 0) return ""
  return channel.mainGenres[0].key
}

function countSubTypes(channel: GenreChannel): number {
  let total = 0
  for (const main of channel.mainGenres) total += main.subGenres.length
  return total
}

export function GenreLibraryView({ projectPath, snapshot: snapshotOverride }: GenreLibraryViewProps) {
  const { t } = useTranslation()
  const [channelKey, setChannelKey] = useState<ChannelKey>("male")
  const channel = channelByKey(channelKey)
  const [mainKey, setMainKey] = useState<string>(() => firstMainKeyOf(channelByKey("male")))
  const [snapshot, setSnapshot] = useState<AssetLibrarySnapshot | null>(snapshotOverride ?? null)
  const [loading, setLoading] = useState(snapshotOverride === undefined && projectPath !== "")

  const switchChannel = (next: ChannelKey) => {
    setChannelKey(next)
    setMainKey(firstMainKeyOf(channelByKey(next)))
  }

  useEffect(() => {
    if (snapshotOverride !== undefined) {
      setSnapshot(snapshotOverride)
      setLoading(false)
      return
    }
    if (projectPath === "") {
      setSnapshot(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void loadAssetLibrarySnapshot(projectPath, "genre_base")
      .then((result) => {
        if (!cancelled) setSnapshot(result)
      })
      .catch(() => {
        // 装载失败不臆造条目：落诚实空态（显示「未生成」）。
        if (!cancelled) setSnapshot(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, snapshotOverride])

  let selectedMain: GenreMainCategory | null = null
  for (const main of channel.mainGenres) {
    if (main.key === mainKey) selectedMain = main
  }
  if (selectedMain === null && channel.mainGenres.length > 0) selectedMain = channel.mainGenres[0]
  const subTypes: readonly GenreSubType[] = selectedMain === null ? [] : selectedMain.subGenres

  const snapshotError = snapshot !== null && !snapshot.present ? (snapshot.error ?? null) : null

  return (
    <ReportPage
      testId="genre-library-view"
      title={t("components.novelC.genreLibraryView.title")}
      description={t("components.novelC.genreLibraryView.description")}
      actions={
        <div className="flex items-center gap-2" role="group" aria-label={t("components.novelC.genreLibraryView.channelSwitchAria")}>
          {CHANNELS.map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid={`genre-channel-${item.key}`}
              aria-pressed={item.key === channelKey}
              onClick={() => switchChannel(item.key)}
              className={`rounded-full border px-3 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                item.key === channelKey
                  ? "border-primary/40 bg-accent font-semibold text-foreground"
                  : "border-border/75 bg-card text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
            >
              {t(`components.novelFinal.runtimeLabels.genreChannels.${item.key}`, { defaultValue: item.label })}
            </button>
          ))}
        </div>
      }
    >
      <ReportSection title={t("components.novelC.genreLibraryView.nextStepTitle")}>
        <p className="text-base font-medium">{t("components.novelC.genreLibraryView.nextStepHint")}</p>
      </ReportSection>

      <div
        data-testid="genre-tree"
        className="grid flex-1 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]"
      >
        <section className="flex flex-col gap-3 rounded-2xl border border-border/75 bg-card p-4 sm:p-5">
          <p data-testid="genre-tree-summary" className="text-xs font-semibold tabular-nums text-muted-foreground">
            {t("components.novelC.genreLibraryView.treeSummary", { channel: t(`components.novelFinal.runtimeLabels.genreChannels.${channel.key}`, { defaultValue: channel.label }), mainCount: channel.mainGenres.length, subCount: countSubTypes(channel) })}
          </p>
          <ul className="flex flex-wrap gap-2" aria-label={t("components.novelC.genreLibraryView.mainCategoriesAria")}>
            {channel.mainGenres.map((main) => {
              const pressed = main.key === (selectedMain !== null ? selectedMain.key : "")
              return (
                <li key={main.key}>
                  <button
                    type="button"
                    data-testid={`genre-main-${main.key}`}
                    aria-pressed={pressed}
                    onClick={() => setMainKey(main.key)}
                    className={`rounded-lg px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      pressed
                        ? "bg-accent font-semibold text-foreground"
                        : "bg-secondary/55 text-foreground hover:bg-accent/70"
                    }`}
                  >
                    {main.label}（{main.subGenres.length}）
                  </button>
                </li>
              )
            })}
          </ul>
        </section>

        <div className="flex min-w-0 flex-col gap-4">
          {selectedMain !== null ? (
            <section className="rounded-2xl border border-border/75 bg-card p-4 sm:p-5">
              <p data-testid="genre-selected-main" className="text-[15px] font-semibold text-foreground">
                {selectedMain.label}
              </p>
              <ul
                className="mt-3 flex flex-wrap gap-2"
                aria-label={t("components.novelC.genreLibraryView.subTypesAria", { main: selectedMain.label })}
              >
                {subTypes.map((sub) => (
                  <li
                    key={sub.key}
                    data-testid={`genre-sub-${sub.key}`}
                    className="rounded-lg bg-secondary/75 px-2.5 py-1 text-xs text-foreground"
                  >
                    {sub.label}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <GenreSnapshotSection
            loading={loading}
            snapshot={snapshot}
            snapshotError={snapshotError}
            projectPath={projectPath}
          />
        </div>
      </div>
    </ReportPage>
  )
}

function GenreSnapshotSection({
  loading,
  snapshot,
  snapshotError,
  projectPath,
}: {
  loading: boolean
  snapshot: AssetLibrarySnapshot | null
  snapshotError: string | null
  projectPath: string
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="genre-snapshot"
      className="flex w-full flex-1 flex-col rounded-2xl border border-border/75 bg-card p-4 sm:p-5"
    >
      <div className="flex items-center gap-2 border-b border-border/70 pb-2.5 text-sm font-semibold text-foreground">
        <Database className="h-4 w-4 text-muted-foreground" />
        {t("components.novelC.genreLibraryView.projectGenreFile")}
        <span className="sr-only">genre_base.json</span>
      </div>
      {loading ? (
        <EditorialEmptyState
          surface="plain"
          testId="genre-snapshot-loading"
          className="flex-1 p-4 sm:p-5"
          icon={<Loader2 className="h-4 w-4 animate-spin" />}
          title={t("components.novelC.genreLibraryView.loadingSnapshot")}
        />
      ) : snapshot !== null && snapshot.present ? (
        <dl className="mt-3 grid grid-cols-1 gap-3 text-xs text-muted-foreground sm:grid-cols-3">
          <div className="rounded-xl bg-secondary/45 px-3 py-2">
            <dt>{t("components.novelC.genreLibraryView.statusLabel")}</dt>
            <dd data-testid="genre-snapshot-present" className="mt-0.5 text-sm font-semibold text-foreground">
              {t("components.novelC.genreLibraryView.statusGenerated")}
            </dd>
          </div>
          <div className="rounded-xl bg-secondary/45 px-3 py-2">
            <dt>{t("components.novelC.genreLibraryView.entryCountLabel")}</dt>
            <dd data-testid="genre-snapshot-count" className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
              {t("components.novelC.genreLibraryView.entryCountValue", { count: snapshot.entryCount })}
            </dd>
          </div>
          <div className="rounded-xl bg-secondary/45 px-3 py-2">
            <dt>{t("components.novelC.genreLibraryView.contentHashLabel")}</dt>
            <dd data-testid="genre-snapshot-hash" className="mt-0.5 truncate font-mono text-xs text-foreground">
              {snapshot.contentHash ?? t("components.novelC.genreLibraryView.hashUnknown")}
            </dd>
          </div>
        </dl>
      ) : (
        <EditorialEmptyState
          surface="plain"
          testId="genre-empty"
          className="flex-1 p-4 sm:p-5"
          icon={<Database className="h-4 w-4" />}
          title={t("components.novelC.genreLibraryView.statusNotGenerated")}
          description={
            projectPath === ""
              ? t("components.novelC.genreLibraryView.emptyDescNoProject")
              : t("components.novelC.genreLibraryView.emptyDescNotGenerated")
          }
        >
          <span className="sr-only">
            {projectPath === ""
              ? t("components.novelC.genreLibraryView.emptySrNoProject")
              : t("components.novelC.genreLibraryView.emptySrNotGenerated")}
          </span>
          {snapshotError !== null ? (
            <p data-testid="genre-snapshot-error" className="text-xs text-destructive">
              {t("components.novelC.genreLibraryView.readFailed", { error: snapshotError })}
            </p>
          ) : null}
        </EditorialEmptyState>
      )}
    </div>
  )
}
