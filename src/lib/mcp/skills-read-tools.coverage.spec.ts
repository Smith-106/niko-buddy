// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT
// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetNovelHostPortsForTest } from "@/lib/novel/host-port"
import { USER_SKILL_CONFIG_FILE } from "@/lib/novel/skills"

const mocked = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(async (p) => {
    throw new Error(`ENOENT: ${p}`)
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocked.readFile,
  }
})

import {
  loadDeAiSkillConfigReadOnly,
  runSkillsGet,
  runSkillsList,
} from "./skills-read-tools"

function makeReader(files: Record<string, string>) {
  return vi.fn(async (path: string) => {
    if (path in files) return files[path]!
    throw new Error(`ENOENT: ${path}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetNovelHostPortsForTest()
})

afterEach(() => {
  resetNovelHostPortsForTest()
})

describe("skills-read-tools — 参数校验、旧版空白 txt、安全路径与去重分支覆盖", () => {
  it("校验非法 params、boolean、单行字符串与选择器数组边界", async () => {
    const reader = makeReader({})
    await expect(
      runSkillsList("/proj", null as unknown as Record<string, unknown>, { readFileText: reader }),
    ).rejects.toThrow("params 必须是对象")
    await expect(
      runSkillsList("/proj", [] as unknown as Record<string, unknown>, { readFileText: reader }),
    ).rejects.toThrow("params 必须是对象")
    await expect(
      runSkillsList("/proj", { includeDeAi: "true" }, { readFileText: reader }),
    ).rejects.toThrow("boolean")
    await expect(
      runSkillsList("/proj", { query: 123 }, { readFileText: reader }),
    ).rejects.toThrow("必须是字符串")
    await expect(
      runSkillsList("/proj", { query: "   " }, { readFileText: reader }),
    ).rejects.toThrow("不能为空字符串")

    await expect(
      runSkillsGet("/proj", { ids: "single" }, { readFileText: reader }),
    ).rejects.toThrow("字符串数组")
    await expect(
      runSkillsGet("/proj", { ids: [42] }, { readFileText: reader }),
    ).rejects.toThrow("非空字符串")
    await expect(
      runSkillsGet("/proj", { ids: ["   "] }, { readFileText: reader }),
    ).rejects.toThrow("空字符串")
  })

  it("loadDeAiSkillConfigReadOnly 覆盖空根路径与空白 legacy de-ai-skill.txt 回退", async () => {
    const emptyRoot = await loadDeAiSkillConfigReadOnly("///", makeReader({}))
    expect(emptyRoot.source).toBe("built_in_default")

    const blankLegacy = await loadDeAiSkillConfigReadOnly(
      "/proj",
      makeReader({ "/proj/de-ai-skill.txt": "   \n\t  " }),
    )
    expect(blankLegacy.source).toBe("built_in_default")
  })

  it("覆盖默认 readFile 依赖、未注册 hostPort、templateId=de-ai、id 检索与 configuredForStage 排序方向", async () => {
    // 默认 deps（不传 readFileText / getNovelConfig），命中 default readFile 与 hostPort 未注册分支
    const defaultList = await runSkillsList("/proj", { limit: 5 })
    expect(defaultList.returned).toBeGreaterThan(0)
    expect(mocked.readFile).toHaveBeenCalled()

    const defaultGet = await runSkillsGet("/proj", { stage: "writing", maxTotalChars: 500 })
    expect(defaultGet.skills.length).toBeGreaterThan(0)

    const writingJson = JSON.stringify({
      version: 1,
      disabledSkillIds: ["custom-disabled"],
      skills: [
        {
          id: "aaa-unconfigured",
          name: "普通写法",
          description: "未配置",
          source: "project",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          priority: 1,
          tags: [],
          categoryId: "",
          content: "普通内容",
        },
        {
          id: "zzz-configured-id",
          name: "主推写法",
          description: "已配置",
          source: "project",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          priority: 99,
          tags: [],
          categoryId: "",
          content: "主推内容",
        },
        {
          id: "custom-disabled",
          name: "已禁用写法",
          description: "禁用",
          source: "project",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          priority: 50,
          tags: [],
          categoryId: "",
          content: "禁用正文",
        },
      ],
    })
    const deAiJson = JSON.stringify({
      version: 2,
      defaultSkillId: "project:plain-deai",
      disabledSkillIds: [],
      projectSkills: [
        {
          id: "project:plain-deai",
          name: "纯去味",
          description: "templateId 等于 de-ai",
          templateId: "de-ai",
          content: "去除套话",
          source: "project",
        },
      ],
    })
    const reader = makeReader({
      [`/proj/${USER_SKILL_CONFIG_FILE}`]: writingJson,
      "/proj/.niko-buddy/de-ai-skills.json": deAiJson,
    })

    const sortedList = await runSkillsList(
      "/proj",
      { stage: "writing", includeBuiltin: false, includeDeAi: false },
      {
        readFileText: reader,
        getNovelConfig: () => ({
          taskSkillNames: {
            outline: [],
            writing: ["zzz-configured-id"],
            review: [],
            summary: [],
            extract: [],
          },
        }),
      },
    )
    expect(sortedList.items[0]?.id).toBe("zzz-configured-id")

    // 通过 id 命中 matchesQuery 首分支
    const byIdQuery = await runSkillsList(
      "/proj",
      { query: "zzz-configured-id", includeBuiltin: false },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    expect(byIdQuery.items.map((x) => x.id)).toEqual(["zzz-configured-id"])

    // 验证 de-ai templateId === "de-ai" 不重复追加 tag
    const deAiList = await runSkillsList(
      "/proj",
      { kind: "de_ai", includeBuiltin: false },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    const plain = deAiList.items.find((x) => x.id === "project:plain-deai")
    expect(plain?.tags).toEqual(["de-ai"])

    // runSkillsGet: 选择器数组去重 + ids/names 重复命中 notFound / disabledSkipped / selected + includeDisabled=true
    const dedupRes = await runSkillsGet(
      "/proj",
      {
        ids: ["ghost", "ghost", "custom-disabled", "aaa-unconfigured"],
        names: ["ghost", "已禁用写法", "普通写法"],
      },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    expect(dedupRes.notFound).toEqual(["ghost"])
    expect(dedupRes.disabledSkipped).toEqual(["custom-disabled"])
    expect(dedupRes.skills.map((s) => s.id)).toEqual(["aaa-unconfigured"])

    const includeDisabledRes = await runSkillsGet(
      "/proj",
      { names: ["已禁用写法"], includeDisabled: true },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    expect(includeDisabledRes.skills.map((s) => s.id)).toEqual(["custom-disabled"])
  })

  it("resolveSafeLinkedSkillPath 拦截空白根路径、混合反斜杠 UNC、纯斜杠、绝对路径冒号与纯点相对路径", async () => {
    const makeLinkedSkill = (id: string, name: string, content: string, linkedPath: string) => ({
      id,
      name,
      description: "",
      source: "linked",
      kind: ["style"],
      stages: ["drafting"],
      modes: ["standard"],
      priority: 1,
      tags: [],
      categoryId: "",
      content,
      linkedPath,
    })
    const writingJson = JSON.stringify({
      version: 1,
      disabledSkillIds: [],
      skills: [
        makeLinkedSkill("link-unc-mix", "混合UNC", "fallback-unc", "/\\server/share/SKILL.md"),
        makeLinkedSkill("link-slash", "纯斜杠", "fallback-slash", "/"),
        makeLinkedSkill("link-colon", "冒号流", "fallback-colon", "/proj/sub:stream/SKILL.md"),
        makeLinkedSkill("link-dot", "纯点路径", "fallback-dot", "./."),
      ],
    })
    const reader = makeReader({
      [`/proj/${USER_SKILL_CONFIG_FILE}`]: writingJson,
      [`   /${USER_SKILL_CONFIG_FILE}`]: writingJson,
    })
    const res = await runSkillsGet(
      "/proj",
      { ids: ["link-unc-mix", "link-slash", "link-colon", "link-dot"] },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    expect(res.skills.map((s) => s.content)).toEqual([
      "fallback-unc",
      "fallback-slash",
      "fallback-colon",
      "fallback-dot",
    ])

    // 空白 projectPath 经 assertProjectPath 透传后在 resolveSafeLinkedSkillPath 内 trim 成空并 fail-closed
    const blankRootRes = await runSkillsGet(
      "   ",
      { ids: ["link-dot"] },
      { readFileText: reader, getNovelConfig: () => undefined },
    )
    expect(blankRootRes.skills[0]?.content).toBe("fallback-dot")
  })
})
