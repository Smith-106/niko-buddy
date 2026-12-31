import { describe, expect, it } from "vitest"
import {
  PLATFORM_BUNDLE_PROFILES,
  buildPlatformBundlePlan,
  buildPublishManifest,
  sanitizePlatformChapterBody,
} from "./platform-bundle"

describe("platform-bundle (#131)", () => {
  it("提供 zongheng 与 weread 声明式 Profile 且与既有 fanqie/qidian/print 参数区分清晰", () => {
    expect(PLATFORM_BUNDLE_PROFILES.zongheng.eol).toBe("\r\n")
    expect(PLATFORM_BUNDLE_PROFILES.zongheng.includeBom).toBe(false)
    expect(PLATFORM_BUNDLE_PROFILES.zongheng.firstLineIndent).toBe(true)
    expect(PLATFORM_BUNDLE_PROFILES.zongheng.maxChaptersPerVolume).toBe(80)

    expect(PLATFORM_BUNDLE_PROFILES.weread.eol).toBe("\n")
    expect(PLATFORM_BUNDLE_PROFILES.weread.includeBom).toBe(false)
    expect(PLATFORM_BUNDLE_PROFILES.weread.firstLineIndent).toBe(false)
    expect(PLATFORM_BUNDLE_PROFILES.weread.maxChaptersPerVolume).toBe(60)

    expect(PLATFORM_BUNDLE_PROFILES.fanqie.eol).toBe("\r\n")
    expect(PLATFORM_BUNDLE_PROFILES.qidian.eol).toBe("\r\n")
    expect(PLATFORM_BUNDLE_PROFILES.print.includeBom).toBe(true)
  })

  it("污符号清零：完整移除 Frontmatter、HTML 注释、Wikilink、Markdown 与零宽字符", () => {
    const dirty = [
      "---",
      "chapter_number: 1",
      "---",
      "<!-- /foreshadow 埋下玉佩伏笔 -->",
      "## 冗余二级标题",
      "他望向[[林渊|林师兄]]，手中**青霜剑**寒光\u200B一闪。",
      "> 引用行 `行内代码` [链接](https://example.com)",
      "---",
    ].join("\n")

    const zongheng = sanitizePlatformChapterBody(dirty, "zongheng")
    expect(zongheng.cleaned).not.toContain("chapter_number")
    expect(zongheng.cleaned).not.toContain("<!--")
    expect(zongheng.cleaned).not.toContain("[[")
    expect(zongheng.cleaned).not.toContain("**")
    expect(zongheng.cleaned).not.toContain("\u200B")
    expect(zongheng.cleaned).toContain("\u3000\u3000他望向林师兄，手中青霜剑寒光一闪。")
    expect(zongheng.cleaned).toContain("\r\n\r\n")
    expect(zongheng.totalRemoved).toBeGreaterThanOrEqual(8)

    const weread = sanitizePlatformChapterBody(dirty, "weread")
    expect(weread.cleaned).not.toContain("\u3000\u3000")
    expect(weread.cleaned).not.toContain("\r\n")
    expect(weread.cleaned).toContain("他望向林师兄，手中青霜剑寒光一闪。")
  })

  it("章号体检能精确检出断号、重号、无章号并默认跳过草稿", () => {
    const plan = buildPlatformBundlePlan({
      profileId: "zongheng",
      bookTitle: "青云录",
      author: "测试作者",
      generatedAt: "2026-12-30T00:00:00.000Z",
      chapters: [
        { chapterNumber: 1, title: "第一章 启程", body: "第一段正文。", isFinal: true },
        { chapterNumber: 2, title: "第二章 断章前", body: "第二段正文。", isFinal: true },
        { chapterNumber: 2, title: "第二章 重复", body: "重复章节正文。", isFinal: true },
        { chapterNumber: 5, title: "第五章 跳号", body: "跳号章节正文。", isFinal: true },
        { chapterNumber: 6, title: "第六章 草稿", body: "未定稿正文。", isFinal: false },
        { chapterNumber: null, title: "番外 无编号", body: "番外正文。", isFinal: true },
      ],
    })

    expect(plan.chapterCount).toBe(5)
    expect(plan.skippedDraftCount).toBe(1)
    expect(plan.numberingAudit.isContiguous).toBe(false)
    expect(plan.numberingAudit.missingNumbers).toEqual([3, 4])
    expect(plan.numberingAudit.duplicateNumbers).toEqual([2])
    expect(plan.numberingAudit.unnumberedTitles).toEqual(["番外 无编号"])
  })

  it("分卷切分与 publish-manifest.json 的 SHA-256 摘要完全稳定且随内容变化而变", () => {
    const chapters = [
      { chapterNumber: 1, title: "第1章", body: "雨夜听风。", isFinal: true },
      { chapterNumber: 2, title: "第2章", body: "剑出青云。", isFinal: true },
      { chapterNumber: 3, title: "第3章", body: "残月如钩。", isFinal: true },
    ]
    const planA = buildPlatformBundlePlan({
      profileId: "weread",
      bookTitle: "剑影",
      chapters,
      chaptersPerVolume: 2,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })
    const planB = buildPlatformBundlePlan({
      profileId: "weread",
      bookTitle: "剑影",
      chapters,
      chaptersPerVolume: 2,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })

    expect(planA.volumes).toHaveLength(2)
    expect(planA.volumes[0].fileName).toBe("weread-vol01-ch001-ch002.txt")
    expect(planA.volumes[1].fileName).toBe("weread-vol02-ch003-ch003.txt")
    expect(planA.manifest.bundleSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(planA.manifest.bundleSha256).toBe(planB.manifest.bundleSha256)

    const standalone = buildPublishManifest({
      profileId: "weread",
      bookTitle: "剑影",
      generatedAt: "2026-12-30T00:00:00.000Z",
      numberingAudit: planA.numberingAudit,
      artifactSummary: planA.artifactSummary,
      volumes: planA.volumes,
    })
    expect(standalone).toEqual(planA.manifest)

    const modified = buildPlatformBundlePlan({
      profileId: "weread",
      bookTitle: "剑影",
      chapters: [
        ...chapters.slice(0, 2),
        { chapterNumber: 3, title: "第3章", body: "残月如钩，风起云涌。", isFinal: true },
      ],
      chaptersPerVolume: 2,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })
    expect(modified.manifest.bundleSha256).not.toBe(planA.manifest.bundleSha256)
  })

  it("存稿跑道预警正确分级 healthy / warning / critical 并计算缺口章数", () => {
    const sampleChapter = { chapterNumber: 1, title: "第1章", body: "青衫如故，长风万里。", isFinal: true }
    const criticalEmpty = buildPlatformBundlePlan({
      profileId: "qidian",
      bookTitle: "存稿测试",
      chapters: [sampleChapter],
      bufferedChapterCount: 0,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    }).bufferRunway
    expect(criticalEmpty.level).toBe("critical")
    expect(criticalEmpty.runwayDays).toBe(0)
    expect(criticalEmpty.shortfallChapters).toBe(14)

    const warning = buildPlatformBundlePlan({
      profileId: "qidian",
      bookTitle: "存稿测试",
      chapters: [sampleChapter],
      bufferedChapterCount: 9,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    }).bufferRunway
    expect(warning.level).toBe("warning")
    expect(warning.runwayDays).toBe(4.5)
    expect(warning.wholeDays).toBe(4)
    expect(warning.shortfallChapters).toBe(5)

    const healthy = buildPlatformBundlePlan({
      profileId: "qidian",
      bookTitle: "存稿测试",
      chapters: [sampleChapter],
      bufferedChapterCount: 20,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    }).bufferRunway
    expect(healthy.level).toBe("healthy")
    expect(healthy.runwayDays).toBe(10)
    expect(healthy.shortfallChapters).toBe(0)
  })

  it("#208-9: 彻底清理 ![[图片嵌入]]、[[目标#锚点]] 漏网，且未闭合注释不吞后续段落", () => {
    const dirty = [
      "![[chapter-map.png]]",
      "![[assets/cover.jpg|600]]",
      "少年穿过[[青云宗#山门]]，回望[[灵剑阁#藏经楼|藏经阁]]。",
      "<!-- 忘了闭合的批注",
      "后续正文绝不能被吞噬。",
    ].join("\n")

    const res = sanitizePlatformChapterBody(dirty, "weread")
    expect(res.cleaned).not.toContain("![[")
    expect(res.cleaned).not.toContain("chapter-map.png")
    expect(res.cleaned).not.toContain("cover.jpg")
    expect(res.cleaned).not.toContain("#山门")
    expect(res.cleaned).not.toContain("#藏经楼")
    expect(res.cleaned).not.toContain("<!--")
    expect(res.cleaned).toContain("少年穿过青云宗，回望藏经阁。")
    expect(res.cleaned).toContain("后续正文绝不能被吞噬。")
    expect(res.artifacts.find((a) => a.kind === "wikilink")?.count).toBe(4)
  })

  it("#208-9: 显式 volumeTitle 超出平台单卷上限时自动按上限拆分为多卷", () => {
    const chapters = Array.from({ length: 5 }, (_, idx) => ({
      chapterNumber: idx + 1,
      title: `第${idx + 1}章`,
      body: `第${idx + 1}章正文。`,
      isFinal: true,
      volumeTitle: "第一卷 潜龙在渊",
    }))
    chapters.push({
      chapterNumber: 6,
      title: "第6章",
      body: "第二卷开篇。",
      isFinal: true,
      volumeTitle: "第二卷 龙跃于渊",
    })

    const plan = buildPlatformBundlePlan({
      profileId: "weread",
      bookTitle: "潜龙记",
      chapters,
      chaptersPerVolume: 2,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })

    expect(plan.volumes).toHaveLength(4)
    expect(plan.volumes.map((v) => v.title)).toEqual([
      "第一卷 潜龙在渊 (1/3)",
      "第一卷 潜龙在渊 (2/3)",
      "第一卷 潜龙在渊 (3/3)",
      "第二卷 龙跃于渊",
    ])
    expect(plan.volumes.every((v) => v.chapterCount <= 2)).toBe(true)
  })

  it("#208-9: 存稿跑道按未发存稿章数计算，不把全书已发布章节误当成存稿", () => {
    const chapters = Array.from({ length: 10 }, (_, idx) => ({
      chapterNumber: idx + 1,
      title: `第${idx + 1}章`,
      body: `正文${idx + 1}`,
      isFinal: true,
      isPublished: idx < 8,
    }))

    // 1. 通过章节 isPublished 自动扣减已发 8 章 -> 仅剩 2 章未发存稿
    const fromFlags = buildPlatformBundlePlan({
      profileId: "zongheng",
      bookTitle: "连载录",
      chapters,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })
    expect(fromFlags.bufferRunway.bufferedChapters).toBe(2)
    expect(fromFlags.bufferRunway.runwayDays).toBe(1)
    expect(fromFlags.bufferRunway.level).toBe("critical")

    // 2. 显式传入 publishedChapterCount 覆盖
    const fromPublishedCount = buildPlatformBundlePlan({
      profileId: "zongheng",
      bookTitle: "连载录",
      chapters,
      publishedChapterCount: 4,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })
    expect(fromPublishedCount.bufferRunway.bufferedChapters).toBe(6)
    expect(fromPublishedCount.bufferRunway.runwayDays).toBe(3)

    // 3. 显式传入 bufferedChapterCount 优先采用
    const fromExplicitBuffer = buildPlatformBundlePlan({
      profileId: "zongheng",
      bookTitle: "连载录",
      chapters,
      bufferedChapterCount: 16,
      dailyReleaseChapters: 2,
      warningThresholdDays: 7,
      criticalThresholdDays: 3,
      generatedAt: "2026-12-30T00:00:00.000Z",
    })
    expect(fromExplicitBuffer.bufferRunway.bufferedChapters).toBe(16)
    expect(fromExplicitBuffer.bufferRunway.level).toBe("healthy")
  })
})
