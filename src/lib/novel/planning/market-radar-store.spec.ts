/**
 * market-radar-store.spec.ts — MarketRadarStore 单测（TDD Red→Green）
 *
 * 覆盖：
 * 1. 零 LLM 本地确定性解析（JSON / Markdown / CSV / TSV）与异常输入 fail-loud；
 * 2. `.novel/market-radar.json` 原子持久化与 `TrendRadarArtifact` 溯源/去重守恒；
 * 3. 合规公开 Feed 抓取（非登录公开 RSS/Atom/JSON/HTML、401/403/429/CAPTCHA 显式报错、零凭证 URL）；
 * 4. `formatMarketRadarContext` / `buildMarketRadarContext` 开关门控、热度排序与字符预算裁剪。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  MarketRadarError,
  buildMarketRadarContext,
  clearMarketRadarSignals,
  createEmptyMarketRadarStore,
  fetchPublicMarketFeed,
  formatMarketRadarContext,
  getMarketRadarHealth,
  importLocalMarketSignals,
  loadMarketRadarStore,
  parseLocalMarketText,
  removeMarketRadarSignal,
  saveMarketRadarStore,
  setMarketRadarUseInContext,
} from "./market-radar-store"
import * as trendRadar from "../export-kit/trend-radar"
import { __resetLocksForTest } from "../novel-locks"

const diskFiles = vi.hoisted(() => new Map<string, string>())
const mockSafeFetch = vi.hoisted(() => vi.fn())
const mockReadFile = vi.hoisted(() =>
  vi.fn(async (filePath: string) => diskFiles.get(filePath) ?? ""),
)
const mockWriteFileAtomic = vi.hoisted(() =>
  vi.fn(async (filePath: string, content: string) => {
    diskFiles.set(filePath, content)
  }),
)

const mockCreateDirectory = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: mockCreateDirectory,
    readFile: mockReadFile,
    writeFileAtomic: mockWriteFileAtomic,
  }
})

vi.mock("@/commands/web-fetch", () => ({
  safeFetchWebPageViaRust: mockSafeFetch,
}))

describe("market-radar-store", () => {
  const projectPath = "/tmp/novel-radar-proj"
  const fixedNow = () => "2026-12-01T08:00:00.000Z"

  beforeEach(() => {
    __resetLocksForTest()
    diskFiles.clear()
    mockSafeFetch.mockReset()
    mockReadFile.mockClear()
    mockWriteFileAtomic.mockClear()
  })

  describe("createEmptyMarketRadarStore & parseLocalMarketText", () => {
    it("返回标准空 store 结构", () => {
      expect(createEmptyMarketRadarStore()).toEqual({
        schemaVersion: 1,
        updatedAt: "",
        useInContext: false,
        signals: [],
        artifact: null,
      })
    })

    it("解析 JSON 数组与包装对象并规范化 heat / provenance", () => {
      const parsedArray = parseLocalMarketText(
        JSON.stringify([
          { topic: "诡秘规则怪谈", heat: 120, sourceRef: "https://example.com/a", note: "强悬疑" },
          { title: "都市异能进化", heat: -5, signalId: "custom-urban" },
        ]),
        "json",
        { defaultSourceRef: "local:manual-import", now: fixedNow },
      )
      expect(parsedArray).toHaveLength(2)
      expect(parsedArray[0]).toMatchObject({
        topic: "诡秘规则怪谈",
        heat: 100,
        sourceRef: "https://example.com/a",
        origin: "local",
        note: "强悬疑",
        capturedAt: "2026-12-01T08:00:00.000Z",
      })
      expect(parsedArray[1]).toMatchObject({
        signalId: "custom-urban",
        topic: "都市异能进化",
        heat: 0,
        sourceRef: "local:manual-import",
      })

      const fromSignalsObj = parseLocalMarketText(
        JSON.stringify({ signals: [{ topic: "仙侠宗门经营", heat: "NaN" }] }),
        "json",
        { defaultSourceRef: "local:test" },
      )
      expect(fromSignalsObj[0]?.heat).toBe(60)

      const fromItemsObj = parseLocalMarketText(
        JSON.stringify({ items: [{ title: "末世安全屋" }] }),
        "json",
        { defaultSourceRef: "local:items" },
      )
      expect(fromItemsObj[0]?.topic).toBe("末世安全屋")
    })

    it("JSON 异常输入时显式报错", () => {
      expect(() => parseLocalMarketText("   ", "json")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText("{bad json", "json")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText(JSON.stringify({ foo: 1 }), "json")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText(JSON.stringify([{ topic: "" }]), "json")).toThrow(MarketRadarError)
      expect(() =>
        parseLocalMarketText(JSON.stringify([{ topic: "无来源条目" }]), "json", { defaultSourceRef: "   " }),
      ).toThrow(MarketRadarError)
    })

    it("解析 CSV 与 TSV（含表头、引号转义与无表头行）", () => {
      const csv = [
        "topic,heat,sourceRef,note,signalId",
        '"玄幻, 逆袭流",92,https://example.com/xh,"高开高走",sig-xh-1',
        "无限流副本,84,local:note,快节奏",
      ].join("\n")
      const csvEntries = parseLocalMarketText(csv, "csv", { now: fixedNow })
      expect(csvEntries).toHaveLength(2)
      expect(csvEntries[0]).toMatchObject({
        signalId: "sig-xh-1",
        topic: "玄幻, 逆袭流",
        heat: 92,
        sourceRef: "https://example.com/xh",
        note: "高开高走",
      })
      expect(csvEntries[1]?.heat).toBe(84)

      const tsv = "都市脑洞\t77\thttps://example.com/ds\t日更三万\n# 注释行忽略\n\n"
      const tsvEntries = parseLocalMarketText(tsv, "tsv")
      expect(tsvEntries).toHaveLength(1)
      expect(tsvEntries[0]).toMatchObject({
        topic: "都市脑洞",
        heat: 77,
        sourceRef: "https://example.com/ds",
        note: "日更三万",
      })
    })

    it("CSV/TSV 缺少有效条目时显式报错", () => {
      expect(() => parseLocalMarketText("topic,heat\n", "csv")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText("   \t   \n", "tsv")).toThrow(MarketRadarError)
    })

    it("解析 Markdown（列表、链接、标题、表格与热度标记）", () => {
      const md = [
        "## 科幻星际拓荒 88分",
        "- [高武校园逆袭](https://example.com/gw) (热度: 95) — 强冲突",
        "1. 历史架空种田 heat:72",
        "| 题材 | 热度 | 来源 | 备注 |",
        "| --- | --- | --- | --- |",
        "| 克苏鲁航海 | 81% | https://example.com/cthulhu | 氛围感 |",
      ].join("\n")
      const entries = parseLocalMarketText(md, "markdown", { defaultSourceRef: "local:md", now: fixedNow })
      expect(entries.map((e) => [e.topic, e.heat, e.sourceRef])).toEqual([
        ["科幻星际拓荒", 88, "local:md"],
        ["高武校园逆袭", 95, "https://example.com/gw"],
        ["历史架空种田", 72, "local:md"],
        ["克苏鲁航海", 81, "https://example.com/cthulhu"],
      ])
      expect(entries[1]?.note).toBe("强冲突")
      expect(entries[3]?.note).toBe("氛围感")

      expect(() => parseLocalMarketText("| --- | --- |", "markdown")).toThrow(MarketRadarError)
    })
  })

  describe("原子持久化与 TrendRadar 守恒", () => {
    it("缺失或空文件回退为空 store，保存后可完整读写与健康检查", async () => {
      const initial = await loadMarketRadarStore(projectPath)
      expect(initial.signals).toEqual([])
      expect(getMarketRadarHealth(initial)).toBeNull()

      const signals = parseLocalMarketText(
        JSON.stringify([{ topic: "无限流", heat: 91, sourceRef: "local:manual", signalId: "sig-wxl" }]),
        "json",
        { now: fixedNow },
      )
      const saved = await saveMarketRadarStore(
        projectPath,
        {
          schemaVersion: 1,
          updatedAt: fixedNow(),
          useInContext: true,
          sourceUrl: "https://example.com/feed",
          signals,
          artifact: null,
        },
        { now: fixedNow },
      )
      expect(mockWriteFileAtomic).toHaveBeenCalledTimes(1)
      expect(saved.artifact?.schemaVersion).toBe(1)
      expect(saved.artifact?.signals).toHaveLength(1)

      const health = getMarketRadarHealth(saved)
      expect(health).toEqual({
        totalSignals: 1,
        missingProvenance: [],
        duplicates: [],
        conserved: true,
        status: "ok",
      })

      const reloaded = await loadMarketRadarStore(projectPath)
      expect(reloaded.useInContext).toBe(true)
      expect(reloaded.signals[0]?.topic).toBe("无限流")
      expect(reloaded.artifact?.contentHash).toBe(saved.artifact?.contentHash)
    })

    it("重复 signalId / 空 sourceRef 显式报错且不落盘，破坏的磁盘文件在 load 时报错", async () => {
      await expect(
        saveMarketRadarStore(projectPath, {
          schemaVersion: 1,
          updatedAt: fixedNow(),
          useInContext: false,
          signals: [
            { signalId: "dup", topic: "A", heat: 50, sourceRef: "local:a", origin: "local" },
            { signalId: "dup", topic: "B", heat: 60, sourceRef: "local:b", origin: "local" },
          ],
          artifact: null,
        }),
      ).rejects.toThrow(/重复.*dup/)
      expect(mockWriteFileAtomic).not.toHaveBeenCalled()

      diskFiles.set(`${projectPath}/.novel/market-radar.json`, JSON.stringify({ fileVersion: 99 }))
      await expect(loadMarketRadarStore(projectPath)).rejects.toThrow()

      diskFiles.set(`${projectPath}/.novel/market-radar.json`, JSON.stringify({ bad: true }))
      await expect(loadMarketRadarStore(projectPath)).rejects.toThrow(MarketRadarError)
    })

    it("importLocalMarketSignals / removeMarketRadarSignal / clearMarketRadarSignals / setMarketRadarUseInContext 正常工作", async () => {
      const merged = await importLocalMarketSignals(
        projectPath,
        "rules,90,local:rules,强钩子",
        "csv",
        { mode: "merge", now: fixedNow },
      )
      expect(merged.signals).toHaveLength(1)

      const merged2 = await importLocalMarketSignals(
        projectPath,
        JSON.stringify([
          { signalId: merged.signals[0]?.signalId, topic: "规则怪谈升级版", heat: 96, sourceRef: "local:rules" },
          { signalId: "extra-1", topic: "民俗志怪", heat: 80, sourceRef: "local:folk" },
        ]),
        "json",
        { mode: "merge", now: fixedNow },
      )
      expect(merged2.signals).toHaveLength(2)
      expect(merged2.signals.find((s) => s.signalId === "extra-1")?.topic).toBe("民俗志怪")

      const toggled = await setMarketRadarUseInContext(projectPath, true, { now: fixedNow })
      expect(toggled.useInContext).toBe(true)

      const removed = await removeMarketRadarSignal(projectPath, "extra-1", { now: fixedNow })
      expect(removed.signals).toHaveLength(1)

      const replaced = await importLocalMarketSignals(
        projectPath,
        "- 纯新热点 (热度: 70)",
        "markdown",
        { mode: "replace", now: fixedNow },
      )
      expect(replaced.signals).toHaveLength(1)
      expect(replaced.signals[0]?.topic).toBe("纯新热点")

      const cleared = await clearMarketRadarSignals(projectPath, { now: fixedNow })
      expect(cleared.signals).toEqual([])
      expect(cleared.artifact).toBeNull()
    })
  })

  describe("fetchPublicMarketFeed (BG-W4-02 合规公开 Feed 与 fail-loud)", () => {
    it("拒绝非法协议、格式错误 URL 与携带 user:pass 凭证的 URL", async () => {
      await expect(fetchPublicMarketFeed(projectPath, "")).rejects.toThrow(MarketRadarError)
      await expect(fetchPublicMarketFeed(projectPath, "not-a-url")).rejects.toThrow(MarketRadarError)
      await expect(fetchPublicMarketFeed(projectPath, "ftp://example.com/feed.xml")).rejects.toThrow(MarketRadarError)
      await expect(fetchPublicMarketFeed(projectPath, "https://user:secret@example.com/feed.xml")).rejects.toThrow(MarketRadarError)
      expect(mockSafeFetch).not.toHaveBeenCalled()
    })

    it("HTTP 401 / 403 / 429 / 500 及 CAPTCHA / 登录墙正文显式 fail-loud", async () => {
      for (const status of [401, 403, 429, 503]) {
        mockSafeFetch.mockResolvedValueOnce({
          status,
          finalUrl: "https://example.com/feed",
          contentType: "text/html",
          body: "error",
        })
        await expect(fetchPublicMarketFeed(projectPath, "https://example.com/feed")).rejects.toThrow(MarketRadarError)
      }

      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/challenge",
        contentType: "text/html",
        body: "<html><title>Just a moment</title><div>cf-challenge please verify you are human</div></html>",
      })
      await expect(fetchPublicMarketFeed(projectPath, "https://example.com/challenge")).rejects.toThrow(MarketRadarError)

      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/empty",
        contentType: "text/html",
        body: "<html><body><p>暂无榜单内容</p></body></html>",
      })
      await expect(fetchPublicMarketFeed(projectPath, "https://example.com/empty")).rejects.toThrow(MarketRadarError)
    })

    it("解析公开 RSS / Atom / JSON / HTML 页面并写入 .novel/market-radar.json（含默认 Tauri safeFetch 调用）", async () => {
      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/rss.xml",
        contentType: "application/rss+xml",
        body: `<?xml version="1.0"?><rss><channel>
          <item><title><![CDATA[灵气复苏 &amp; 高武时代]]></title><link>https://example.com/post/1</link><description>高热度讨论</description></item>
          <item><title>宗门模拟经营</title></item>
        </channel></rss>`,
      })

      const resRss = await fetchPublicMarketFeed(projectPath, "https://example.com/rss.xml", { now: fixedNow })
      expect(mockSafeFetch).toHaveBeenCalledWith("https://example.com/rss.xml", 5)
      expect(resRss.signals).toHaveLength(2)
      expect(resRss.signals[0]).toMatchObject({
        topic: "灵气复苏 & 高武时代",
        sourceRef: "https://example.com/post/1",
        origin: "feed",
      })
      expect(resRss.signals[1]?.sourceRef).toBe("https://example.com/rss.xml")
      expect(resRss.artifact?.schemaVersion).toBe(1)

      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/atom.xml",
        contentType: "application/atom+xml",
        body: `<feed><entry><title>星际争霸流</title><link rel="alternate" href="/topics/star"/></entry></feed>`,
      })
      const resAtom = await fetchPublicMarketFeed(projectPath, "https://example.com/atom.xml", {
        mode: "replace",
        now: fixedNow,
      })
      expect(resAtom.signals[0]?.sourceRef).toBe("https://example.com/topics/star")

      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/feed.json",
        contentType: "application/json",
        body: JSON.stringify({ items: [{ title: "脑洞系统文", url: "https://example.com/sys", heat: 93 }] }),
      })
      const resJson = await fetchPublicMarketFeed(projectPath, "https://example.com/feed.json", {
        mode: "replace",
        now: fixedNow,
      })
      expect(resJson.signals[0]).toMatchObject({
        topic: "脑洞系统文",
        heat: 93,
        sourceRef: "https://example.com/sys",
      })

      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/rank",
        contentType: "text/html",
        body: `<html><body>
          <article><a href="javascript:void(0)">忽略链接</a><a href="/hot/1">废土机械飞升</a></article>
          <h2><span>赛博修仙热潮</span></h2>
        </body></html>`,
      })
      const resHtml = await fetchPublicMarketFeed(projectPath, "https://example.com/rank", {
        mode: "replace",
        now: fixedNow,
      })
      expect(resHtml.signals.map((s) => s.topic)).toEqual(["废土机械飞升", "赛博修仙热潮"])
      expect(resHtml.signals[0]?.sourceRef).toBe("https://example.com/hot/1")
      expect(resHtml.signals[1]?.sourceRef).toBe("https://example.com/rank")
    })

    it("覆盖 XML/HTML/CSV/JSON/Markdown 与容量上限边界分支", async () => {
      // JSON 非对象元素、非数组标量、空数组、重复自动 ID、超 100 条截断、string heat 分支
      expect(() => parseLocalMarketText("123", "json")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText("[123]", "json")).toThrow(MarketRadarError)
      expect(() => parseLocalMarketText("[]", "json")).toThrow(MarketRadarError)

      const many = Array.from({ length: 102 }, (_, i) => ({
        topic: "相同题材",
        heat: i === 0 ? "88" : i === 1 ? "-" : "1.2.3",
        sourceRef: "local:dup-auto",
      }))
      const capped = parseLocalMarketText(JSON.stringify(many), "json")
      expect(capped).toHaveLength(100)
      expect(capped[0]?.heat).toBe(88)
      expect(capped[1]?.heat).toBe(60)
      expect(capped[2]?.heat).toBe(60)
      expect(capped[0]?.signalId).not.toBe(capped[1]?.signalId)

      // CSV 引号转义 + 空 topic 跳过
      const csvEscaped = parseLocalMarketText(
        'topic,heat,sourceRef\n"玄幻 ""双引号"" 流",79,local:q\n,80,local:skip',
        "csv",
      )
      expect(csvEscaped[0]?.topic).toBe('玄幻 "双引号" 流')

      // Markdown 空行、空标题、空表行、仅热度无标题、空单元格表行
      const mdEdges = parseLocalMarketText(
        [
          "",
          "##   ",
          "- (热度: 80)",
          "| | 80 | | |",
          "| 纯表项 | | | |",
        ].join("\n"),
        "markdown",
      )
      expect(mdEdges).toHaveLength(1)
      expect(mdEdges[0]?.topic).toBe("纯表项")

      // XML 边界：空标题跳过、javascript:/ftp:/非法 URL 均回退 finalUrl、summary 回退 note
      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "",
        contentType: "application/atom+xml",
        body: `<feed>
          <entry><title></title><link href="https://example.com/skip"/></entry>
          <entry><title>脚本链接</title><link>javascript:alert(1)</link><summary>Atom摘要</summary></entry>
          <entry><title>FTP链接</title><link>ftp://example.com/a</link></entry>
          <entry><title>格式错误链接</title><link>http://[::1</link></entry>
        </feed>`,
      })
      const atomFallback = await fetchPublicMarketFeed(projectPath, "https://example.com/atom", { mode: "replace" })
      expect(atomFallback.signals).toHaveLength(3)
      expect(atomFallback.signals.every((s) => s.sourceRef === "https://example.com/atom")).toBe(true)
      expect(atomFallback.signals[0]?.note).toBe("Atom摘要")

      // HTML >30 links 与 >30 headings 截断 + 去重 + 单字符跳过
      const manyLinks = Array.from(
        { length: 32 },
        (_, i) => `<a href="/p/${i}">热点主题${i}</a><a href="/p/${i}">热点主题${i}</a><a href="/x">短</a>`,
      ).join("")
      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/links",
        contentType: "text/html",
        body: `<html>${manyLinks}</html>`,
      })
      const linksRes = await fetchPublicMarketFeed(projectPath, "https://example.com/links", { mode: "replace" })
      expect(linksRes.signals).toHaveLength(30)

      const manyHeadings = Array.from(
        { length: 32 },
        (_, i) => `<h2>标题话题${i}</h2><h2>标题话题${i}</h2><h2>X</h2>`,
      ).join("")
      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/heads",
        contentType: "text/html",
        body: `<html>${manyHeadings}</html>`,
      })
      const headsRes = await fetchPublicMarketFeed(projectPath, "https://example.com/heads", { mode: "replace" })
      expect(headsRes.signals).toHaveLength(30)

      // saveMarketRadarStore 不传 now 且 updatedAt 为空/非空均正确落盘
      const autoSaved = await saveMarketRadarStore(projectPath, createEmptyMarketRadarStore())
      expect(autoSaved.updatedAt.length).toBeGreaterThan(10)
      const explicitUpdatedAt = await saveMarketRadarStore(projectPath, {
        ...createEmptyMarketRadarStore(),
        updatedAt: "2026-12-01T09:00:00.000Z",
      })
      expect(explicitUpdatedAt.updatedAt).toBe("2026-12-01T09:00:00.000Z")

      // CSV 仅注释行 fail-loud & 部分表头回退缺省列索引 & Markdown 缺列/链接表格
      expect(() => parseLocalMarketText("# 只有注释行\n   \n# 第二行注释", "csv")).toThrow(MarketRadarError)
      const twoColCsv = parseLocalMarketText("topic,heat\n极简两列,75", "csv")
      expect(twoColCsv[0]).toMatchObject({ topic: "极简两列", heat: 75, sourceRef: "local:manual-import" })
      const shortMdTable = parseLocalMarketText("| [内嵌链接](https://example.com/in) | 82 |", "markdown")
      expect(shortMdTable[0]).toMatchObject({
        topic: "内嵌链接",
        heat: 82,
        sourceRef: "https://example.com/in",
      })

      // 不传 options.now 调用变更 API 覆盖默认墙钟分支
      const autoImp = await importLocalMarketSignals(projectPath, "- 默认时间戳", "markdown")
      expect(autoImp.updatedAt.length).toBeGreaterThan(10)
      await setMarketRadarUseInContext(projectPath, true)
      await removeMarketRadarSignal(projectPath, autoImp.signals[0]!.signalId)
      await clearMarketRadarSignals(projectPath)
      // 非字符串 topic 报错、JSON 别名键 (id/name/score/link/description) 与 Markdown 中间空行
      expect(() => parseLocalMarketText(JSON.stringify([{ topic: 123 }]), "json")).toThrow(MarketRadarError)
      const aliasJson = parseLocalMarketText(
        JSON.stringify([{ id: "id-alt", name: "别名题材", score: 83, link: "https://example.com/alt", description: "描述" }]),
        "json",
      )
      expect(aliasJson[0]).toMatchObject({
        signalId: "id-alt",
        topic: "别名题材",
        heat: 83,
        sourceRef: "https://example.com/alt",
        note: "描述",
      })
      const blankMd = parseLocalMarketText("- 第一行\n\n- 第二行", "markdown")
      expect(blankMd).toHaveLength(2)

      // 空 RSS 节点（无 item/entry）触发 EMPTY_FEED，短行缺列跳过
      expect(() => parseLocalMarketText("heat,topic\n80\n90,缺列保留", "csv")[0]?.topic).not.toThrow()
      mockSafeFetch.mockResolvedValueOnce({
        status: 200,
        finalUrl: "https://example.com/empty-rss",
        contentType: "application/rss+xml",
        body: "<rss><channel></channel></rss>",
      })
      await expect(fetchPublicMarketFeed(projectPath, "https://example.com/empty-rss")).rejects.toThrow(
        MarketRadarError,
      )
    })
  })

  describe("formatMarketRadarContext & buildMarketRadarContext", () => {
    it("useInContext 关闭或无信号时返回空串，开启时按热度降序输出并遵循字符预算", async () => {
      expect(formatMarketRadarContext(createEmptyMarketRadarStore())).toBe("")

      const store = await importLocalMarketSignals(
        projectPath,
        JSON.stringify([
          { signalId: "s1", topic: "低热话题", heat: 40, sourceRef: "local:a" },
          { signalId: "s2", topic: "最高热话题", heat: 98, sourceRef: "https://example.com/top", note: "推荐" },
          { signalId: "s3", topic: "中等热话题", heat: 75, sourceRef: "local:b" },
        ]),
        "json",
        { now: fixedNow },
      )
      // 默认 useInContext=false -> ContextPack 字节级不变
      expect(await buildMarketRadarContext(projectPath)).toBe("")

      await setMarketRadarUseInContext(projectPath, true, { now: fixedNow })
      const fullCtx = await buildMarketRadarContext(projectPath)
      const lines = fullCtx.split("\n")
      expect(lines).toHaveLength(3)
      expect(lines[0]).toContain("最高热话题")
      expect(lines[0]).toContain("热度 98")
      expect(lines[0]).toContain("https://example.com/top")
      expect(lines[0]).toContain("推荐")
      expect(lines[1]).toContain("中等热话题")
      expect(lines[2]).toContain("低热话题")

      // 预算裁剪
      const firstLineOnly = formatMarketRadarContext({ ...store, useInContext: true }, lines[0]!.length + 5)
      expect(firstLineOnly).toBe(lines[0])
      expect(formatMarketRadarContext({ ...store, useInContext: true }, 12).length).toBeLessThanOrEqual(12)
      expect(formatMarketRadarContext({ ...store, useInContext: true }, 0)).toBe("")

      // 读盘异常时 fail-open 返回空串
      mockReadFile.mockRejectedValueOnce(new Error("io fail"))
      expect(await buildMarketRadarContext(projectPath)).toBe("")
    })
  })

  describe("TASK-W4G-02 加固：defaultSourceRef 透传、热度排序截断、健康门控与锁序列化", () => {
    it("importLocalMarketSignals 透传 options.defaultSourceRef 至 parseLocalMarketText", async () => {
      const store = await importLocalMarketSignals(
        projectPath,
        "- 无显式出处的本地热词 (热度: 88)\n- [带出处词条](https://example.com/item) (热度: 76)",
        "markdown",
        {
          mode: "replace",
          defaultSourceRef: "local:qidian-top",
          now: fixedNow,
        },
      )
      expect(store.signals).toHaveLength(2)
      expect(store.signals[0]).toMatchObject({ topic: "无显式出处的本地热词", sourceRef: "local:qidian-top" })
      expect(store.signals[1]).toMatchObject({ topic: "带出处词条", sourceRef: "https://example.com/item" })
    })

    it("saveMarketRadarStore 先按 heat 降序、再按 capturedAt 降序排列后截断到 100 条", async () => {
      const entries = [
        ...Array.from({ length: 100 }, (_, i) => ({
          signalId: `low-${i}`,
          topic: `低热题材-${i}`,
          heat: 20 + (i % 10),
          sourceRef: "local:batch",
          origin: "local" as const,
          capturedAt: "2026-12-01T01:00:00.000Z",
        })),
        {
          signalId: "tie-older",
          topic: "同热较早",
          heat: 95,
          sourceRef: "local:tie-1",
          origin: "local" as const,
          capturedAt: "2026-12-01T02:00:00.000Z",
        },
        {
          signalId: "tie-newer",
          topic: "同热较新",
          heat: 95,
          sourceRef: "local:tie-2",
          origin: "local" as const,
          capturedAt: "2026-12-01T09:00:00.000Z",
        },
        {
          signalId: "top-hot",
          topic: "最高热题材",
          heat: 99,
          sourceRef: "local:top",
          origin: "local" as const,
          capturedAt: "2026-12-01T03:00:00.000Z",
        },
      ]

      const saved = await saveMarketRadarStore(
        projectPath,
        {
          schemaVersion: 1,
          updatedAt: fixedNow(),
          useInContext: false,
          signals: entries,
          artifact: null,
        },
        { now: fixedNow },
      )

      expect(saved.signals).toHaveLength(100)
      expect(saved.signals.slice(0, 3).map((s) => s.signalId)).toEqual(["top-hot", "tie-newer", "tie-older"])
    })

    it("saveMarketRadarStore 在 probeTrendRadarHealth 非 ok 时显式抛错且不落盘", async () => {
      const probeSpy = vi.spyOn(trendRadar, "probeTrendRadarHealth").mockReturnValueOnce({
        totalSignals: 1,
        missingProvenance: ["sig-1"],
        duplicates: [],
        conserved: false,
        status: "violation",
      })
      try {
        await expect(
          saveMarketRadarStore(
            projectPath,
            {
              schemaVersion: 1,
              updatedAt: fixedNow(),
              useInContext: false,
              signals: [{ signalId: "sig-1", topic: "题材", heat: 80, sourceRef: "local:test", origin: "local" }],
              artifact: null,
            },
            { now: fixedNow },
          ),
        ).rejects.toThrow(MarketRadarError)
        expect(mockWriteFileAtomic).not.toHaveBeenCalled()
      } finally {
        probeSpy.mockRestore()
      }
    })

    it("并发写入经 withProjectLock 串行化，不丢失彼此的信号与开关更新", async () => {
      mockReadFile.mockImplementation(async (filePath: string) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return diskFiles.get(filePath) ?? ""
      })

      await Promise.all([
        importLocalMarketSignals(projectPath, "- 并发信号甲 (热度: 81)", "markdown", {
          defaultSourceRef: "local:a",
          now: fixedNow,
        }),
        importLocalMarketSignals(projectPath, "- 并发信号乙 (热度: 82)", "markdown", {
          defaultSourceRef: "local:b",
          now: fixedNow,
        }),
        setMarketRadarUseInContext(projectPath, true, { now: fixedNow }),
      ])

      const finalStore = await loadMarketRadarStore(projectPath)
      expect(finalStore.signals.map((s) => s.topic)).toEqual(["并发信号乙", "并发信号甲"])
      expect(finalStore.useInContext).toBe(true)
    })

    it("空白 projectPath：load 回退为空 store，全部写入口 fail-closed 拒写；带首尾空白路径共享锁并归一化落盘（STD-W4G-03）", async () => {
      const emptyLoaded = await loadMarketRadarStore("   ")
      expect(emptyLoaded).toEqual(createEmptyMarketRadarStore())
      expect(mockReadFile).not.toHaveBeenCalled()

      await expect(
        saveMarketRadarStore("   ", createEmptyMarketRadarStore()),
      ).rejects.toThrow("缺少项目路径")
      await expect(
        importLocalMarketSignals("   ", "- 测试信号 (热度: 80)", "markdown"),
      ).rejects.toThrow("缺少项目路径")
      await expect(
        fetchPublicMarketFeed("   ", "https://example.com/rss"),
      ).rejects.toThrow("缺少项目路径")
      expect(mockSafeFetch).not.toHaveBeenCalled()
      await expect(removeMarketRadarSignal("   ", "sig-1")).rejects.toThrow("缺少项目路径")
      await expect(clearMarketRadarSignals("   ")).rejects.toThrow("缺少项目路径")
      await expect(setMarketRadarUseInContext("   ", true)).rejects.toThrow("缺少项目路径")
      expect(mockWriteFileAtomic).not.toHaveBeenCalled()

      mockReadFile.mockImplementation(async (filePath: string) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return diskFiles.get(filePath) ?? ""
      })

      await Promise.all([
        importLocalMarketSignals(`  ${projectPath}  `, "- 首尾空白信号 (热度: 85)", "markdown", {
          defaultSourceRef: "local:trim-a",
          now: fixedNow,
        }),
        setMarketRadarUseInContext(projectPath, true, { now: fixedNow }),
      ])

      expect(diskFiles.has(`${projectPath}/.novel/market-radar.json`)).toBe(true)
      const trimmedLoaded = await loadMarketRadarStore(`  ${projectPath}  `)
      expect(trimmedLoaded.signals.map((s) => s.topic)).toEqual(["首尾空白信号"])
      expect(trimmedLoaded.useInContext).toBe(true)
    })
  })
})
