// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  normalizeUserAssetRef,
  USER_ASSET_REF_FILE,
  USER_ASSET_REF_SCHEMA_VERSION,
  USER_ASSET_ROOT,
  userAssetRefsPath,
  type UserAssetRef,
} from "./user-asset-domain"
import {
  linkGlobalAssetToProject,
  loadMergedAuthorGlobalAssetsReadOnly,
  promoteProjectAssetToGlobal,
  type AuthorGlobalAssetsIoDeps,
} from "./author-global-assets"

function createMemoryIo(): {
  files: Map<string, string>
  writeLog: string[]
  deps: AuthorGlobalAssetsIoDeps
} {
  const files = new Map<string, string>()
  const writeLog: string[] = []
  let tick = 0
  return {
    files,
    writeLog,
    deps: {
      readFile: async (path) => {
        const content = files.get(path)
        if (content === undefined) {
          throw new Error(`ENOENT: no such file or directory, open '${path}'`)
        }
        return content
      },
      writeFileAtomic: async (path, contents) => {
        files.set(path, contents)
        writeLog.push(path)
      },
      createDirectory: async () => {},
      loadRefs: async (projectPath) => {
        const refPath = userAssetRefsPath(projectPath)
        const raw = files.get(refPath)
        if (raw === undefined) {
          return { schemaVersion: USER_ASSET_REF_SCHEMA_VERSION, assets: [] }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch (err) {
          throw new Error(`user-asset-refs.json 损坏：${err instanceof Error ? err.message : String(err)}`)
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("assets" in parsed) || !Array.isArray(parsed.assets)) {
          throw new Error("user-asset-refs.json 缺少有效的 assets 数组")
        }
        const assets: UserAssetRef[] = []
        for (const item of parsed.assets) {
          const normalized = normalizeUserAssetRef(item)
          if (normalized) assets.push(normalized)
        }
        return { schemaVersion: USER_ASSET_REF_SCHEMA_VERSION, assets }
      },
      saveRefs: async (projectPath, file) => {
        const refPath = userAssetRefsPath(projectPath)
        files.set(
          refPath,
          `${JSON.stringify({ schemaVersion: USER_ASSET_REF_SCHEMA_VERSION, assets: file.assets }, null, 2)}\n`,
        )
        writeLog.push(refPath)
      },
      now: () => `2026-12-31T02:00:0${tick++}Z`,
    },
  }
}

describe("author-global-assets", () => {
  const globalBaseDir = "C:/Users/author"
  const bookA = "C:/books/book-a"
  const bookB = "C:/books/book-b"

  it("promotes project assets to USER_ASSET_ROOT and links reference-only metadata (DA-01) across books", async () => {
    const { files, writeLog, deps } = createMemoryIo()

    const antiAi = await promoteProjectAssetToGlobal(
      {
        projectPath: bookA,
        globalBaseDir,
        assetId: "author-deai-core",
        name: "作者自用反AI词库",
        asset: {
          category: "anti_ai_lexicon",
          data: {
            slopWords: ["空气仿佛凝固", "瞳孔骤缩"],
            avoidPatterns: ["与此同时"],
            preferredSubstitutions: {
              心中五味杂陈: "喉头一梗",
              冷笑一声: "扯了扯嘴角",
            },
          },
        },
      },
      deps,
    )

    expect(antiAi.linked).toBe(true)
    expect(antiAi.assetPath).toBe(`${USER_ASSET_ROOT}/author-assets/anti_ai_lexicon/author-deai-core.json`)
    expect(antiAi.absolutePath).toBe(`${globalBaseDir}/${antiAi.assetPath}`)
    expect(files.has(antiAi.absolutePath)).toBe(true)

    // 验证 DA-01：项目目录内仅写入 .novel/user-asset-refs.json，且不包含资产本体内容
    const bookAWrites = writeLog.filter((p) => p.startsWith(bookA))
    expect(bookAWrites).toEqual([`${bookA}/${USER_ASSET_REF_FILE}`])
    const refsRawA = files.get(`${bookA}/${USER_ASSET_REF_FILE}`)!
    expect(refsRawA).not.toContain("空气仿佛凝固")
    expect(refsRawA).toContain(antiAi.assetPath)
    expect(refsRawA).toContain(antiAi.contentHash)

    // 再提升权威词典与共享世界观母库（不自动链接至 bookA，手动链接至 bookB）
    const dict = await promoteProjectAssetToGlobal(
      {
        projectPath: bookA,
        globalBaseDir,
        assetId: "dynasty-terms",
        name: "架空王朝官制词典",
        alsoLinkToProject: false,
        asset: {
          category: "authority_dictionary",
          data: {
            terms: [
              {
                id: "t-1",
                category: "official_title",
                canonical: "都察院左都御史",
                forbiddenVariants: ["左御史大人"],
                note: "正二品",
              },
              {
                id: "t-2",
                category: "law_decree",
                canonical: "大虞律",
                forbiddenVariants: ["大愚律"],
                verbatimPhrase: "凡私铸铜钱者斩",
                exemptContexts: ["民间戏言"],
              },
            ],
          },
        },
      },
      deps,
    )
    expect(dict.linked).toBe(false)

    const bible = await promoteProjectAssetToGlobal(
      {
        projectPath: bookA,
        globalBaseDir,
        assetId: "eastern-continent-bible",
        name: "东洲共享世界观母库",
        alsoLinkToProject: false,
        asset: {
          category: "shared_world_bible",
          data: {
            entries: [
              {
                id: "w-1",
                key: "currency:tianyuan",
                category: "economy",
                title: "天元币制",
                content: "一两黄金兑十两白银，一两白银兑千文铜钱。",
                tags: ["经济", "货币"],
              },
              {
                id: "w-2",
                key: "calendar:era",
                category: "chronology",
                title: "纪年法",
                content: "以星历三百六十五日为一年。",
              },
            ],
          },
        },
      },
      deps,
    )

    // 将三项全局资产全部只读链接到新书 bookB
    await linkGlobalAssetToProject(
      { projectPath: bookB, globalBaseDir, assetPath: antiAi.assetPath, trustLevel: "reviewed" },
      deps,
    )
    await linkGlobalAssetToProject(
      { projectPath: bookB, globalBaseDir, assetPath: dict.assetPath, trustLevel: "reviewed" },
      deps,
    )
    const linkRes = await linkGlobalAssetToProject(
      { projectPath: bookB, globalBaseDir, assetPath: bible.assetPath, origin: "series-2" },
      deps,
    )
    expect(linkRes.totalRefs).toBe(3)
    expect(linkRes.ref.trustLevel).toBe("untrusted")

    const writeCountBeforeRead = writeLog.length

    // 在 bookB 只读合并，并验证项目级条目优先覆盖全局冲突项 + 零写盘
    const merged = await loadMergedAuthorGlobalAssetsReadOnly(
      {
        projectPath: bookB,
        globalBaseDir,
        projectLocal: {
          antiAiLexicon: {
            slopWords: ["本地禁用词", "瞳孔骤缩"],
            avoidPatterns: ["就在这时"],
            preferredSubstitutions: {
              心中五味杂陈: "心口发闷",
            },
          },
          authorityDictionary: [
            {
              id: "local-t-1",
              category: "official_title",
              canonical: "都察院左都御史",
              forbiddenVariants: ["左都御史公"],
              note: "本书覆写为从一品",
            },
          ],
          sharedWorldBible: [
            {
              id: "local-w-1",
              key: "currency:tianyuan",
              category: "economy",
              title: "天元币制（战时版）",
              content: "战时金银比价升至一比十五。",
            },
          ],
        },
      },
      deps,
    )

    expect(writeLog.length).toBe(writeCountBeforeRead)
    expect(merged.readOnly).toBe(true)
    expect(merged.loadedAssetIds).toHaveLength(3)
    expect(merged.warnings).toEqual([])
    expect(merged.antiAiLexicon.slopWords).toEqual(["空气仿佛凝固", "瞳孔骤缩", "本地禁用词"])
    expect(merged.antiAiLexicon.avoidPatterns).toEqual(["与此同时", "就在这时"])
    expect(merged.antiAiLexicon.preferredSubstitutions).toEqual({
      心中五味杂陈: "心口发闷",
      冷笑一声: "扯了扯嘴角",
    })
    expect(merged.authorityDictionary.find((t) => t.canonical === "都察院左都御史")?.note).toBe(
      "本书覆写为从一品",
    )
    expect(merged.authorityDictionary.find((t) => t.canonical === "大虞律")?.verbatimPhrase).toBe(
      "凡私铸铜钱者斩",
    )
    expect(merged.sharedWorldBible.find((e) => e.key === "currency:tianyuan")?.title).toBe(
      "天元币制（战时版）",
    )
    expect(merged.sharedWorldBible.find((e) => e.key === "calendar:era")?.title).toBe("纪年法")
    expect(merged.overriddenKeys).toEqual({
      antiAiSubstitutions: ["心中五味杂陈"],
      authorityTerms: ["都察院左都御史"],
      worldBibleKeys: ["currency:tianyuan"],
    })
  })

  it("enforces C-007 executable extension rejection and DA-01 project-local path isolation", async () => {
    const { deps } = createMemoryIo()

    // 禁止把 globalBaseDir 指向项目内或项目库根
    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir: `${bookA}/sub`,
          assetId: "ok-id",
          name: "测试",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("DA-01")

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir: "C:/other/.novel/assets",
          assetId: "ok-id",
          name: "测试",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("禁止指向项目内部库根")

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir: "C:/Users/../escape",
          assetId: "ok-id",
          name: "测试",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("相对路径跳转")

    // 拒绝可执行扩展名 assetId 或 sourceFileNames
    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir,
          assetId: "malicious.ps1",
          name: "恶意脚本",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("C-007")

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir,
          assetId: "safe-pack",
          name: "含脚本来源",
          sourceFileNames: ["terms.json", "hook.sh"],
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("hook.sh")

    // linkGlobalAssetToProject 拒绝项目内路径、越界路径、可执行扩展名
    await expect(
      linkGlobalAssetToProject(
        { projectPath: bookA, globalBaseDir, assetPath: ".novel/hack.json" },
        deps,
      ),
    ).rejects.toThrow("DA-01")

    await expect(
      linkGlobalAssetToProject(
        { projectPath: bookA, globalBaseDir, assetPath: `${USER_ASSET_ROOT}/bad.exe` },
        deps,
      ),
    ).rejects.toThrow("C-007")

    await expect(
      linkGlobalAssetToProject(
        { projectPath: bookA, globalBaseDir, assetPath: "outside-domain/terms.json" },
        deps,
      ),
    ).rejects.toThrow(USER_ASSET_ROOT)
  })

  it("reports warnings on missing, corrupt, tampered (hash mismatch), or unsafe refs during read-only load", async () => {
    const { files, deps } = createMemoryIo()

    // 写入合法全局资产然后篡改其内容制造 hash mismatch
    const promoted = await promoteProjectAssetToGlobal(
      {
        projectPath: bookA,
        globalBaseDir,
        assetId: "tampered-pack",
        name: "被篡改包",
        asset: { category: "anti_ai_lexicon", data: { slopWords: ["原词"], avoidPatterns: [] } },
      },
      deps,
    )
    const tamperedDoc = JSON.parse(files.get(promoted.absolutePath)!)
    tamperedDoc.payload.slopWords = ["篡改词"]
    files.set(promoted.absolutePath, JSON.stringify(tamperedDoc))

    // 再写一个损坏 JSON 的全局资产
    const corruptPath = `${USER_ASSET_ROOT}/author-assets/anti_ai_lexicon/corrupt.json`
    files.set(`${globalBaseDir}/${corruptPath}`, "{not-json")

    // 手工注入多种异常引用条目
    files.set(
      `${bookA}/${USER_ASSET_REF_FILE}`,
      JSON.stringify({
        schemaVersion: 1,
        assets: [
          promoted.ref,
          {
            id: "bad-exec",
            kind: "other",
            assetPath: `${USER_ASSET_ROOT}/run.bat`,
            contentHash: "a".repeat(64),
            trustLevel: "untrusted",
            referencedAt: "",
          },
          {
            id: "bad-outside",
            kind: "other",
            assetPath: "other-dir/escape.json",
            contentHash: "b".repeat(64),
            trustLevel: "untrusted",
            referencedAt: "",
          },
          {
            id: "bad-missing",
            kind: "other",
            assetPath: `${USER_ASSET_ROOT}/author-assets/anti_ai_lexicon/missing.json`,
            contentHash: "c".repeat(64),
            trustLevel: "untrusted",
            referencedAt: "",
          },
          {
            id: "bad-corrupt",
            kind: "other",
            assetPath: corruptPath,
            contentHash: "d".repeat(64),
            trustLevel: "untrusted",
            referencedAt: "",
          },
        ],
      }),
    )

    const view = await loadMergedAuthorGlobalAssetsReadOnly(
      { projectPath: bookA, globalBaseDir },
      deps,
    )
    expect(view.loadedAssetIds).toEqual([])
    expect(view.warnings.map((w) => w.code).sort()).toEqual([
      "corrupt_global_asset",
      "executable_extension",
      "integrity_mismatch",
      "missing_global_asset",
      "unsafe_path",
    ])

    // 项目引用文件自身损坏时 fail-closed 抛错
    files.set(`${bookA}/${USER_ASSET_REF_FILE}`, "{broken")
    await expect(
      loadMergedAuthorGlobalAssetsReadOnly({ projectPath: bookA, globalBaseDir }, deps),
    ).rejects.toThrow("损坏")
  })

  it("covers all canonical categories, normalization edge cases, empty args, default clock, and non-ENOENT read errors", async () => {
    const { files, deps } = createMemoryIo()

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir: " ",
          assetId: "id1",
          name: "n",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("globalBaseDir 不能为空")

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir,
          assetId: "bad id!",
          name: "n",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("非法 assetId")

    await expect(
      promoteProjectAssetToGlobal(
        {
          projectPath: bookA,
          globalBaseDir,
          assetId: "valid-id",
          name: "  ",
          asset: { category: "anti_ai_lexicon", data: { slopWords: [], avoidPatterns: [] } },
        },
        deps,
      ),
    ).rejects.toThrow("name 不能为空")

    await expect(
      linkGlobalAssetToProject(
        { projectPath: bookA, globalBaseDir, assetPath: "../escape.json" },
        deps,
      ),
    ).rejects.toThrow("非法资产路径")

    // 全局资产 JSON 结构缺失必填字段时 link 拒绝
    const badDocPath = `${USER_ASSET_ROOT}/author-assets/anti_ai_lexicon/bad-shape.json`
    files.set(`${globalBaseDir}/${badDocPath}`, JSON.stringify({ assetId: "", category: "unknown" }))
    await expect(
      linkGlobalAssetToProject({ projectPath: bookA, globalBaseDir, assetPath: badDocPath }, deps),
    ).rejects.toThrow("文件内容非法")

    // 全 5 类 CanonicalTermCategory + 缺省 clock + 空 refs 文件读取
    const promotedDict = await promoteProjectAssetToGlobal(
      {
        projectPath: bookA,
        globalBaseDir,
        assetId: "all-categories",
        name: "全类别词典",
        asset: {
          category: "authority_dictionary",
          data: {
            terms: [
              { id: "c1", category: "proper_noun", canonical: "东洲", forbiddenVariants: [] },
              { id: "c2", category: "martial_skill", canonical: "青霜剑诀", forbiddenVariants: ["青霜剑法"] },
              { id: "c3", category: "oath_contract", canonical: "天道血誓", forbiddenVariants: [] },
              { id: "", category: "unknown" as unknown as "proper_noun", canonical: "兜底词", forbiddenVariants: [] },
            ],
          },
        },
      },
      {
        readFile: deps.readFile,
        writeFileAtomic: deps.writeFileAtomic,
        createDirectory: deps.createDirectory,
        loadRefs: deps.loadRefs,
        saveRefs: deps.saveRefs,
      },
    )
    expect(promotedDict.linked).toBe(true)

    const merged = await loadMergedAuthorGlobalAssetsReadOnly(
      {
        projectPath: bookA,
        globalBaseDir,
        projectLocal: {
          antiAiLexicon: {
            preferredSubstitutions: { " ": "skip", 词A: "  " },
          },
          authorityDictionary: [
            { id: "empty-canonical", category: "proper_noun", canonical: " ", forbiddenVariants: [] },
          ],
          sharedWorldBible: [
            { id: "empty-key", key: " ", category: "g", title: "t", content: "c" },
          ],
        },
      },
      deps,
    )
    expect(merged.authorityDictionary).toHaveLength(4)

    // 缺少 assets 数组 & 非 ENOENT 读取异常 fail-closed
    files.set(`${bookA}/${USER_ASSET_REF_FILE}`, JSON.stringify({ schemaVersion: 1 }))
    await expect(
      loadMergedAuthorGlobalAssetsReadOnly({ projectPath: bookA, globalBaseDir }, deps),
    ).rejects.toThrow("缺少有效的 assets 数组")

    await expect(
      loadMergedAuthorGlobalAssetsReadOnly(
        { projectPath: bookA, globalBaseDir },
        {
          loadRefs: async () => {
            throw new Error("EIO: disk read failed")
          },
        },
      ),
    ).rejects.toThrow("EIO")
  })
})
