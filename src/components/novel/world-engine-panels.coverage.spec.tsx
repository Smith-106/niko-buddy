// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界引擎三大核心面板覆盖率专项测试：
 * - WorldConstitutionPanel（写实基调、可执行宪法公理、时代禁词联动）
 * - WorldGeographyPlanesPanel（地点树、势力继承、未收录角色地点收编、位面/秘境规则）
 * - WorldPowerLadderPanel（力量/境界阶梯升序/降序编辑与校验）
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type {
  BookRules,
  WorldAxiomRule,
  WorldBlueprint,
  WorldLocationNode,
  WorldPlaneRule,
  WorldPowerSystemSpec,
  WorldRealityPolicy,
} from "@/lib/novel/canon"

configure({ asyncUtilTimeout: 5000 })

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}::${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRulesReadOnly: vi.fn(async () => ({ loaded: false, rules: actual.EMPTY_BOOK_RULES })),
    saveBookRules: vi.fn(async () => undefined),
  }
})

import { EMPTY_BOOK_RULES, loadBookRulesReadOnly, saveBookRules } from "@/lib/novel/canon"
import { WorldConstitutionPanel } from "./world-constitution-panel"
import { WorldGeographyPlanesPanel } from "./world-geography-planes-panel"
import { WorldPowerLadderPanel } from "./world-power-ladder-panel"

function baseBlueprint(overrides: Partial<WorldBlueprint> = {}): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "东方玄幻",
    layers: {
      axioms: ["灵气守恒"],
      background: ["上古仙战后"],
      geography: ["青州"],
      cultures: ["宗门礼法"],
      conflicts: ["正魔对峙"],
      factions: [
        "青云宗",
        "玄霜阁",
        "万剑盟",
        "天机府",
        "幽冥殿",
        "百草堂",
        "北境军",
        "南海商盟",
        "第九宗门",
      ],
    },
    crossRefs: [],
    ...overrides,
  }
}

describe("WorldConstitutionPanel 覆盖率测试", () => {
  beforeEach(() => {
    cleanup()
    vi.mocked(loadBookRulesReadOnly).mockReset()
    vi.mocked(loadBookRulesReadOnly).mockResolvedValue({ loaded: false, rules: EMPTY_BOOK_RULES })
    vi.mocked(saveBookRules).mockReset()
    vi.mocked(saveBookRules).mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
  })

  it("写实基调策略：编辑保存、空白 note 裁剪、清空二次确认（含 Escape/取消/保存成功与失败）及 saving 状态", async () => {
    const onSaveRealityPolicy = vi.fn(async (_policy: WorldRealityPolicy | undefined) => true)
    const onUpsertAxiom = vi.fn(async () => true)
    const onRemoveAxiom = vi.fn(async () => true)

    const { rerender } = render(
      <WorldConstitutionPanel
        blueprint={baseBlueprint()}
        projectPath={null}
        saving={false}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )

    // 无 policy 时默认 dirty=true，可直接保存且不显示清空按钮
    expect(screen.queryByTestId("world-reality-policy-clear-btn")).toBeNull()
    const saveBtn = screen.getByTestId("world-reality-policy-save-btn") as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)

    fireEvent.change(screen.getByTestId("world-reality-mode-select"), { target: { value: "historical" } })
    fireEvent.change(screen.getByTestId("world-conflict-priority-select"), { target: { value: "history_first" } })
    fireEvent.change(screen.getByTestId("world-reality-note-input"), { target: { value: "  晚唐实录  " } })
    await act(async () => {
      fireEvent.click(saveBtn)
    })
    expect(onSaveRealityPolicy).toHaveBeenLastCalledWith({
      mode: "historical",
      conflictPriority: "history_first",
      note: "晚唐实录",
    })

    // 传入已有 policy：未修改时保存按钮禁用；空白 note 提交时省略 note 字段
    const existingPolicy: WorldRealityPolicy = {
      mode: "altered_history",
      conflictPriority: "balanced",
      note: "旧说明",
    }
    rerender(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ realityPolicy: existingPolicy })}
        projectPath="C:/proj"
        saving={false}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )
    expect((screen.getByTestId("world-reality-policy-save-btn") as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByTestId("world-reality-note-input"), { target: { value: "   " } })
    expect((screen.getByTestId("world-reality-policy-save-btn") as HTMLButtonElement).disabled).toBe(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-reality-policy-save-btn"))
    })
    expect(onSaveRealityPolicy).toHaveBeenLastCalledWith({
      mode: "altered_history",
      conflictPriority: "balanced",
    })

    // 清空策略：展开确认 -> 非 Escape 键无影响 -> Escape 关闭
    fireEvent.click(screen.getByTestId("world-reality-policy-clear-btn"))
    const alertDialog = screen.getByRole("alertdialog")
    fireEvent.keyDown(alertDialog, { key: "Enter" })
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    fireEvent.keyDown(alertDialog, { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // 再次展开 -> 点取消关闭
    fireEvent.click(screen.getByTestId("world-reality-policy-clear-btn"))
    const cancelBtn = screen.getByRole("button", { name: "novel.worldLibrary.cancel" })
    fireEvent.click(cancelBtn)
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // 再次展开 -> saving=true 时 Escape 不关闭且显示保存中文案
    fireEvent.click(screen.getByTestId("world-reality-policy-clear-btn"))
    rerender(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ realityPolicy: existingPolicy })}
        projectPath="C:/proj"
        saving={true}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    expect(screen.getByTestId("world-reality-policy-save-btn").textContent).toContain("novel.worldLibrary.saving")

    // 恢复 saving=false：onSave 返回 false 保持确认态，返回 true 后关闭
    rerender(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ realityPolicy: existingPolicy })}
        projectPath="C:/proj"
        saving={false}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )
    onSaveRealityPolicy.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-reality-policy-confirm-clear"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onSaveRealityPolicy.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-reality-policy-confirm-clear"))
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("可执行宪法公理：全部校验分支、prompt_only 免禁词、缺省标题截断、无 crypto 回退、编辑/删除及 >12 条滚动列表", async () => {
    const onSaveRealityPolicy = vi.fn(async () => true)
    const onUpsertAxiom = vi.fn(async (_axiom: WorldAxiomRule) => true)
    const onRemoveAxiom = vi.fn(async (_id: string) => true)

    // 覆盖 crypto.randomUUID 不存在时的时间戳 ID 回退分支
    vi.stubGlobal("crypto", undefined)

    const manyAxioms: WorldAxiomRule[] = Array.from({ length: 13 }, (_, idx) => ({
      id: `ax-${idx}`,
      title: `规则${idx}`,
      statement: `第 ${idx} 条世界铁律`,
      authority: idx % 2 === 0 ? "fiction_overrides_reality" : "reality_baseline",
      enforcement: idx === 0 ? "hard_block" : idx === 1 ? "soft_warn" : "prompt_only",
      ...(idx === 0 ? { forbidTerms: ["禁词A"], exemptPhrases: ["例外词"], lockedAtChapter: 3, layer: "axioms" as const } : {}),
    }))

    const { rerender } = render(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ axiomsStructured: manyAxioms })}
        projectPath="C:/proj"
        saving={false}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )

    // >12 条触发滚动容器样式
    const listEl = screen.getByTestId("world-axioms-list")
    expect(listEl.className).toContain("max-h-96")
    expect(screen.getByTestId("world-axiom-item-ax-0").textContent).toContain("禁词A")
    expect(screen.getByTestId("world-axiom-item-ax-1").textContent).toContain("novel.worldLibrary.constitution.enforceSoftWarn")
    expect(screen.getByTestId("world-axiom-item-ax-2").textContent).toContain("novel.worldLibrary.constitution.enforcePromptOnly")

    // 打开新增表单并测试所有校验分支
    fireEvent.click(screen.getByTestId("world-axiom-add-btn"))
    expect(screen.getByTestId("world-axiom-editor-form")).toBeTruthy()

    // 1) 空 statement
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(screen.getByTestId("world-axiom-form-error").textContent).toBe(
      "novel.worldLibrary.constitution.statementRequired",
    )

    // 2) 非 prompt_only 缺少禁词
    fireEvent.change(screen.getByTestId("world-axiom-statement-input"), {
      target: { value: "这是一条超长且没有填标题的测试世界公理陈述文本" },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(screen.getByTestId("world-axiom-form-error").textContent).toBe(
      "novel.worldLibrary.constitution.forbidTermsRequired",
    )

    // 3) 非法章号（非纯数字与 0）
    fireEvent.change(screen.getByTestId("world-axiom-enforcement-select"), { target: { value: "prompt_only" } })
    fireEvent.change(screen.getByTestId("world-axiom-authority-select"), { target: { value: "reality_baseline" } })
    fireEvent.change(screen.getByTestId("world-axiom-chapter-input"), { target: { value: "0" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(screen.getByTestId("world-axiom-form-error").textContent).toBe(
      "novel.worldLibrary.constitution.invalidChapter",
    )

    // 非法非数字章号：通过编辑 text/number 值模拟含小数/负号字符
    fireEvent.change(screen.getByTestId("world-axiom-chapter-input"), { target: { value: "-3" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(screen.getByTestId("world-axiom-form-error").textContent).toBe(
      "novel.worldLibrary.constitution.invalidChapter",
    )

    // 4) prompt_only 合法保存（无标题自动截取 statement 前 18 字，且 onUpsert 返回 false 保持表单打开）
    fireEvent.change(screen.getByTestId("world-axiom-chapter-input"), { target: { value: "4" } })
    fireEvent.change(screen.getByTestId("world-axiom-exempt-input"), { target: { value: "古籍记载, 梦境" } })
    onUpsertAxiom.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(onUpsertAxiom).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "这是一条超长且没有填标题的测试世界公",
        enforcement: "prompt_only",
        authority: "reality_baseline",
        exemptPhrases: ["古籍记载", "梦境"],
        lockedAtChapter: 4,
      }),
    )
    expect(screen.getByTestId("world-axiom-editor-form")).toBeTruthy()

    // 补测 title 与 forbidTerms 输入变化并保存成功关闭表单
    fireEvent.change(screen.getByTestId("world-axiom-title-input"), { target: { value: "禁热兵器" } })
    fireEvent.change(screen.getByTestId("world-axiom-enforcement-select"), { target: { value: "hard_block" } })
    fireEvent.change(screen.getByTestId("world-axiom-forbid-input"), { target: { value: "火枪, 导弹" } })
    onUpsertAxiom.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-save-btn"))
    })
    expect(onUpsertAxiom).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "禁热兵器",
        enforcement: "hard_block",
        forbidTerms: ["火枪", "导弹"],
      }),
    )
    expect(screen.queryByTestId("world-axiom-editor-form")).toBeNull()

    // 重新打开新增表单以测试 Escape / saving 态守卫
    fireEvent.click(screen.getByTestId("world-axiom-add-btn"))

    // Escape / 取消按钮关闭表单；saving=true 时 Escape 不关闭
    fireEvent.keyDown(screen.getByTestId("world-axiom-editor-form"), { key: "Enter" })
    rerender(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ axiomsStructured: manyAxioms })}
        projectPath="C:/proj"
        saving={true}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-axiom-editor-form"), { key: "Escape" })
    expect(screen.getByTestId("world-axiom-editor-form")).toBeTruthy()
    expect(screen.getByTestId("world-axiom-save-btn").textContent).toContain("novel.worldLibrary.saving")

    rerender(
      <WorldConstitutionPanel
        blueprint={baseBlueprint({ axiomsStructured: manyAxioms })}
        projectPath="C:/proj"
        saving={false}
        onSaveRealityPolicy={onSaveRealityPolicy}
        onUpsertAxiom={onUpsertAxiom}
        onRemoveAxiom={onRemoveAxiom}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-axiom-editor-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-axiom-editor-form")).toBeNull()

    // 编辑已有公理（保留 layer/forbidTerms/exemptPhrases/lockedAtChapter）再点击取消
    fireEvent.click(screen.getByTestId("world-axiom-edit-ax-0"))
    expect((screen.getByTestId("world-axiom-title-input") as HTMLInputElement).value).toBe("规则0")
    expect((screen.getByTestId("world-axiom-chapter-input") as HTMLInputElement).value).toBe("3")
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByTestId("world-axiom-editor-form")).toBeNull()

    // 删除公理：确认弹窗的 Escape（saving 与 !saving）、取消按钮、confirm 返回 false/true
    fireEvent.click(screen.getByTestId("world-axiom-delete-ax-0"))
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-axiom-delete-ax-0"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-axiom-delete-ax-0"))
    onRemoveAxiom.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-confirm-delete-ax-0"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onRemoveAxiom.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-axiom-confirm-delete-ax-0"))
    })
    expect(onRemoveAxiom).toHaveBeenCalledWith("ax-0")
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("时代禁词联动卡片：懒读/空项目/加载报错重试/异常抛错/编辑保存成功与失败/卸载取消守卫", async () => {
    const onOpenCanonEditor = vi.fn()
    const onBookRulesSaved = vi.fn()
    const baseProps = {
      blueprint: baseBlueprint(),
      saving: false,
      onSaveRealityPolicy: vi.fn(async () => true),
      onUpsertAxiom: vi.fn(async () => true),
      onRemoveAxiom: vi.fn(async () => true),
      onOpenCanonEditor,
      onBookRulesSaved,
    }

    // 1) projectPath=null 展开时直接可展示字段但不可保存，随后收起
    const { rerender, unmount } = render(
      <WorldConstitutionPanel {...baseProps} projectPath={null} />,
    )
    fireEvent.click(screen.getByTestId("world-era-rules-open-canon-btn"))
    expect(onOpenCanonEditor).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    expect((screen.getByTestId("world-era-rules-save-btn") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))

    // 2) 加载返回 loadError -> 展示错误与重试按钮 -> 重试触发异常 reject -> 再次重试成功加载
    vi.mocked(loadBookRulesReadOnly)
      .mockResolvedValueOnce({ loaded: false, rules: EMPTY_BOOK_RULES, loadError: "rules-corrupt" })
      .mockRejectedValueOnce(new Error("io-denied"))
      .mockResolvedValueOnce({
        loaded: true,
        rules: {
          version: "1.1",
          prohibitions: [],
          allowedDeviations: [],
          eraConstraints: {
            enabled: true,
            period: "晚唐",
            region: "长安",
            severity: "error",
            anachronismTerms: ["智能手机"],
            exemptContexts: ["穿越记忆"],
          },
        },
      })

    rerender(<WorldConstitutionPanel {...baseProps} projectPath="C:/proj-era" />)
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    await waitFor(() => expect(screen.getByTestId("world-era-rules-load-error")).toBeTruthy())
    expect(screen.getByTestId("world-era-rules-load-error").textContent).toContain("rules-corrupt")

    // 点击重试 -> reject
    fireEvent.click(screen.getByTestId("world-era-rules-retry-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("world-era-rules-load-error").textContent).toContain("io-denied"),
    )

    // 再次点击重试 -> 成功装载全部字段
    fireEvent.click(screen.getByTestId("world-era-rules-retry-btn"))
    await waitFor(() => expect(screen.getByTestId("world-era-enabled-checkbox")).toBeTruthy())
    expect((screen.getByTestId("world-era-enabled-checkbox") as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId("world-era-severity-select") as HTMLSelectElement).value).toBe("error")

    // 修改所有字段（覆盖所有 setter 重置 justSaved 的逻辑）
    fireEvent.click(screen.getByTestId("world-era-enabled-checkbox"))
    fireEvent.change(
      screen.getByPlaceholderText("novel.worldLibrary.constitution.eraPeriodPlaceholder"),
      { target: { value: "北宋" } },
    )
    fireEvent.change(screen.getByTestId("world-era-severity-select"), { target: { value: "warn" } })
    fireEvent.change(screen.getByTestId("world-era-terms-input"), { target: { value: "火车, 飞机" } })
    fireEvent.change(screen.getByTestId("world-era-exempt-input"), { target: { value: "机关术" } })

    // 首次保存失败 -> 显示 saveError alert
    vi.mocked(saveBookRules).mockRejectedValueOnce(new Error("disk-readonly"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-era-rules-save-btn"))
    })
    expect(screen.getByRole("alert").textContent).toContain("disk-readonly")
    expect(onBookRulesSaved).not.toHaveBeenCalled()

    // 二次保存成功 -> 保留 region、展示 savedConfirm 状态徽章并触发 onBookRulesSaved
    vi.mocked(saveBookRules).mockResolvedValueOnce(undefined)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-era-rules-save-btn"))
    })
    expect(saveBookRules).toHaveBeenLastCalledWith(
      "C:/proj-era",
      expect.objectContaining({
        eraConstraints: {
          enabled: false,
          period: "北宋",
          region: "长安",
          severity: "warn",
          anachronismTerms: ["火车", "飞机"],
          exemptContexts: ["机关术"],
        },
      }),
    )
    expect(screen.getByRole("status").textContent).toContain("novel.worldLibrary.savedConfirm")
    expect(onBookRulesSaved).toHaveBeenCalledTimes(1)

    // 清空 period 与 exempt 再次保存（省略可选键）
    fireEvent.change(
      screen.getByPlaceholderText("novel.worldLibrary.constitution.eraPeriodPlaceholder"),
      { target: { value: "   " } },
    )
    fireEvent.change(screen.getByTestId("world-era-exempt-input"), { target: { value: "" } })
    vi.mocked(saveBookRules).mockResolvedValueOnce(undefined)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-era-rules-save-btn"))
    })
    expect(saveBookRules).toHaveBeenLastCalledWith(
      "C:/proj-era",
      expect.objectContaining({
        eraConstraints: expect.not.objectContaining({
          period: expect.anything(),
          exemptContexts: expect.anything(),
        }),
      }),
    )

    // 卸载时迟到的 load 与 save 回调不抛错
    let resolveLateLoad: ((res: { loaded: boolean; rules: BookRules }) => void) | null = null
    vi.mocked(loadBookRulesReadOnly).mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateLoad = resolve }),
    )
    rerender(<WorldConstitutionPanel {...baseProps} projectPath="C:/proj-late" />)
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    expect(screen.getByRole("status")).toBeTruthy()
    unmount()
    await act(async () => {
      resolveLateLoad?.({ loaded: true, rules: EMPTY_BOOK_RULES })
      await Promise.resolve()
    })
  })

  it("时代禁词联动卡片：卸载期间保存失败或加载失败的竞态守卫", async () => {
    let rejectLateLoad: ((err: Error) => void) | null = null
    vi.mocked(loadBookRulesReadOnly).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectLateLoad = reject }),
    )

    const { unmount } = render(
      <WorldConstitutionPanel
        blueprint={baseBlueprint()}
        projectPath="C:/proj-rej"
        saving={false}
        onSaveRealityPolicy={vi.fn(async () => true)}
        onUpsertAxiom={vi.fn(async () => true)}
        onRemoveAxiom={vi.fn(async () => true)}
      />,
    )
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    unmount()
    await act(async () => {
      rejectLateLoad?.(new Error("late-fail"))
      await Promise.resolve()
    })

    // 卸载期间 saveBookRules 失败也不写入状态
    let rejectLateSave: ((err: Error) => void) | null = null
    vi.mocked(loadBookRulesReadOnly).mockResolvedValueOnce({
      loaded: false,
      rules: undefined as unknown as BookRules,
    })
    vi.mocked(saveBookRules).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectLateSave = reject }),
    )
    const second = render(
      <WorldConstitutionPanel
        blueprint={baseBlueprint()}
        projectPath="C:/proj-rej2"
        saving={false}
        onSaveRealityPolicy={vi.fn(async () => true)}
        onUpsertAxiom={vi.fn(async () => true)}
        onRemoveAxiom={vi.fn(async () => true)}
      />,
    )
    fireEvent.click(screen.getByTestId("world-era-rules-toggle"))
    await waitFor(() =>
      expect((screen.getByTestId("world-era-rules-save-btn") as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId("world-era-rules-save-btn"))
    second.unmount()
    await act(async () => {
      rejectLateSave?.(new Error("late-save-err"))
      await Promise.resolve()
    })
  })
})

describe("WorldGeographyPlanesPanel 覆盖率测试", () => {
  afterEach(cleanup)

  it("地点树：空态、新增/快捷势力与路程填充、父子继承/环分量兜底、编辑、两步删除及未收录角色地名收编", async () => {
    const onUpsertLocation = vi.fn(async (_node: WorldLocationNode) => true)
    const onRemoveLocation = vi.fn(async (_id: string) => true)
    const onUpsertPlane = vi.fn(async (_plane: WorldPlaneRule) => true)
    const onRemovePlane = vi.fn(async (_id: string) => true)

    // 1) 空态渲染 + 无 factions 建议
    const { rerender } = render(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ layers: {}, locations: undefined, planes: undefined })}
        projectPath="C:/p1"
        saving={false}
        onUpsertLocation={onUpsertLocation}
        onRemoveLocation={onRemoveLocation}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )
    expect(screen.getByText("novel.worldLibrary.geography.emptyTitle")).toBeTruthy()
    expect(screen.queryByTestId("world-location-unlisted-strip")).toBeNull()

    // 2) 含多级树 + 祖父势力继承 + 孤立环（验证 buildLocationTree 环分量兜底）+ 未收录角色地名
    const locations: WorldLocationNode[] = [
      { id: "root-1", name: "青州", regionType: "region", faction: "青云宗", travelNote: "三日马程", climateOrFeature: "四季如春" },
      { id: "child-1", name: "玄霜峰", parentId: "root-1", regionType: "sect" },
      { id: "child-2", name: "试剑坪", parentId: "root-1" },
      { id: "grand-1", name: "剑冢", parentId: "child-1", regionType: "landmark" },
      { id: "orphan-1", name: "无根岛", parentId: "non-existent" },
      { id: "cyc-a", name: "环甲", parentId: "cyc-b" },
      { id: "cyc-b", name: "环乙", parentId: "cyc-a" },
    ]
    rerender(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ locations })}
        castLocations={[{ location: "寒鸦谷" }, { location: "青州" }, { location: null }]}
        projectPath="C:/p2"
        saving={false}
        onUpsertLocation={onUpsertLocation}
        onRemoveLocation={onRemoveLocation}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )

    // 祖父势力继承：grand-1 经由无势力的 child-1 继承 root-1 的青云宗
    expect(screen.getByTestId("world-location-faction-grand-1").textContent).toContain("青云宗")
    // 环分量两节点均可见，未丢失
    expect(screen.getByTestId("world-location-node-cyc-a")).toBeTruthy()
    expect(screen.getByTestId("world-location-node-cyc-b")).toBeTruthy()

    // 未收录角色地名一键收编
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-capture-寒鸦谷"))
    })
    expect(onUpsertLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "寒鸦谷", regionType: "landmark" }),
    )

    // 新增地点：使用快捷势力按钮（仅渲染前 8 个）和路程预设，并测试表单全字段、Escape 与取消
    fireEvent.click(screen.getByTestId("world-location-add-btn"))
    expect(screen.queryByRole("button", { name: "第九宗门" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "青云宗" }))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.geography.travelPresetThreeDays" }))
    fireEvent.change(screen.getByTestId("world-location-name-input"), { target: { value: "落霞城" } })
    fireEvent.change(screen.getByTestId("world-location-parent-select"), { target: { value: "root-1" } })
    fireEvent.change(screen.getByTestId("world-location-type-select"), { target: { value: "city" } })
    fireEvent.change(screen.getByTestId("world-location-climate-input"), { target: { value: "晚霞常驻" } })

    // onUpsertLocation 返回 false 时表单保留
    onUpsertLocation.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-save-btn"))
    })
    expect(onUpsertLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "落霞城",
        parentId: "root-1",
        regionType: "city",
        faction: "青云宗",
        travelNote: "novel.worldLibrary.geography.travelPresetThreeDays",
        climateOrFeature: "晚霞常驻",
      }),
    )
    expect(screen.getByTestId("world-location-form")).toBeTruthy()

    // Escape 取消（先测非 Escape 键与 saving=true 下 Escape 忽略）
    fireEvent.keyDown(screen.getByTestId("world-location-form"), { key: "Enter" })
    rerender(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ locations })}
        projectPath="C:/p2"
        saving={true}
        onUpsertLocation={onUpsertLocation}
        onRemoveLocation={onRemoveLocation}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-location-form"), { key: "Escape" })
    expect(screen.getByTestId("world-location-save-btn").textContent).toContain("novel.worldLibrary.saving")

    rerender(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ locations })}
        projectPath="C:/p2"
        saving={false}
        onUpsertLocation={onUpsertLocation}
        onRemoveLocation={onRemoveLocation}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-location-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-location-form")).toBeNull()

    // 添加子地点 + 编辑已有地点（父级选项自动排除自身与后代以防成环）
    fireEvent.click(screen.getByTestId("world-location-add-child-root-1"))
    expect((screen.getByTestId("world-location-parent-select") as HTMLSelectElement).value).toBe("root-1")
    // 继承势力占位符生效
    expect(screen.getByTestId("world-location-faction-input").getAttribute("placeholder")).toContain("青云宗")
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByTestId("world-location-form")).toBeNull()

    fireEvent.click(screen.getByTestId("world-location-edit-root-1"))
    const parentOpts = Array.from(
      (screen.getByTestId("world-location-parent-select") as HTMLSelectElement).options,
    ).map((o) => o.value)
    expect(parentOpts).not.toContain("root-1")
    expect(parentOpts).not.toContain("child-1")
    expect(parentOpts).not.toContain("grand-1")
    // 清空可选字段并保存成功
    fireEvent.change(screen.getByTestId("world-location-faction-input"), { target: { value: "  " } })
    fireEvent.change(screen.getByTestId("world-location-travel-input"), { target: { value: "  " } })
    fireEvent.change(screen.getByTestId("world-location-climate-input"), { target: { value: "  " } })
    onUpsertLocation.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-save-btn"))
    })
    expect(screen.queryByTestId("world-location-form")).toBeNull()

    // 删除地点：展开确认 -> Escape 关闭 -> 再展开点取消 -> 再展开确认（false 后 true）
    fireEvent.click(screen.getByTestId("world-location-delete-child-2"))
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-location-delete-child-2"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-location-delete-child-2"))
    onRemoveLocation.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-confirm-delete-child-2"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onRemoveLocation.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-location-confirm-delete-child-2"))
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("位面 / 秘境规则手风琴：折叠展开、完整/精简字段展示、新增/编辑/Escape/取消与两步删除", async () => {
    const onUpsertPlane = vi.fn(async (_plane: WorldPlaneRule) => true)
    const onRemovePlane = vi.fn(async (_id: string) => true)
    const planes: WorldPlaneRule[] = [
      {
        id: "pl-rich",
        name: "太虚古境",
        entryCondition: "朔月阵启",
        timeRatio: "界内三日=外界一日",
        ruleOverride: "禁绝元婴威压",
        riskNote: "滞留超七日神识受损",
      },
      {
        id: "pl-min",
        name: "灵气秘阁",
        ruleOverride: "灵力回复翻倍",
      },
    ]

    const { rerender } = render(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ planes })}
        projectPath="C:/p1"
        saving={false}
        onUpsertLocation={vi.fn(async () => true)}
        onRemoveLocation={vi.fn(async () => true)}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )

    // 默认折叠，展开后展示两条规则及全部可选徽标
    const toggle = screen.getByTestId("world-planes-toggle")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByTestId("world-plane-row-pl-rich").textContent).toContain("朔月阵启")
    expect(screen.getByTestId("world-plane-row-pl-rich").textContent).toContain("界内三日=外界一日")
    expect(screen.getByTestId("world-plane-row-pl-rich").textContent).toContain("滞留超七日神识受损")
    expect(screen.getByTestId("world-plane-row-pl-min")).toBeTruthy()

    // 新增位面并填全 5 个字段
    fireEvent.click(screen.getByTestId("world-plane-add-btn"))
    fireEvent.change(screen.getByTestId("world-plane-name-input"), { target: { value: "幽冥裂隙" } })
    fireEvent.change(screen.getByTestId("world-plane-entry-input"), { target: { value: "子夜鬼门开" } })
    fireEvent.change(screen.getByTestId("world-plane-time-input"), { target: { value: "1:10" } })
    fireEvent.change(screen.getByTestId("world-plane-rule-input"), { target: { value: "生灵寿元加速流逝" } })
    fireEvent.change(screen.getByTestId("world-plane-risk-input"), { target: { value: "阴气侵体" } })

    // 返回 false 保留表单 -> Escape 在 saving=true 时忽略，saving=false 时关闭
    onUpsertPlane.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-plane-save-btn"))
    })
    expect(onUpsertPlane).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "幽冥裂隙",
        entryCondition: "子夜鬼门开",
        timeRatio: "1:10",
        ruleOverride: "生灵寿元加速流逝",
        riskNote: "阴气侵体",
      }),
    )
    expect(screen.getByTestId("world-plane-form")).toBeTruthy()

    rerender(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ planes })}
        projectPath="C:/p1"
        saving={true}
        onUpsertLocation={vi.fn(async () => true)}
        onRemoveLocation={vi.fn(async () => true)}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-plane-form"), { key: "Escape" })
    expect(screen.getByTestId("world-plane-save-btn").textContent).toContain("novel.worldLibrary.saving")

    rerender(
      <WorldGeographyPlanesPanel
        blueprint={baseBlueprint({ planes })}
        projectPath="C:/p1"
        saving={false}
        onUpsertLocation={vi.fn(async () => true)}
        onRemoveLocation={vi.fn(async () => true)}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-plane-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-plane-form")).toBeNull()

    // 编辑已有位面 -> 取消关闭 -> 再编辑并保存成功（省略可选字段）
    fireEvent.click(screen.getByRole("button", { name: /editPlaneAria.*太虚古境/ }))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByTestId("world-plane-form")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: /editPlaneAria.*灵气秘阁/ }))
    onUpsertPlane.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-plane-save-btn"))
    })
    expect(screen.queryByTestId("world-plane-form")).toBeNull()

    // 删除位面：取消 + 确认（false 后 true）
    fireEvent.click(screen.getByTestId("world-plane-delete-pl-min"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-plane-delete-pl-min"))
    onRemovePlane.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-plane-confirm-delete-pl-min"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onRemovePlane.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-plane-confirm-delete-pl-min"))
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })
})

describe("WorldPowerLadderPanel 覆盖率测试", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
  })

  it("力量阶梯：空态、全部校验错误分支、增删移动境界、>10 阶滚动、无 crypto 回退及升/降序编辑与删除", async () => {
    vi.stubGlobal("crypto", undefined)
    const onUpsertPowerSystem = vi.fn(async (_spec: WorldPowerSystemSpec) => true)
    const onRemovePowerSystem = vi.fn(async (_id: string) => true)

    const { rerender } = render(
      <WorldPowerLadderPanel
        blueprint={baseBlueprint({ powerSystems: undefined })}
        projectPath="C:/p1"
        saving={false}
        onUpsertPowerSystem={onUpsertPowerSystem}
        onRemovePowerSystem={onRemovePowerSystem}
      />,
    )
    expect(screen.getByTestId("world-power-empty")).toBeTruthy()

    // 新增体系：覆盖所有 validateAndBuildPowerSpec 错误路径
    fireEvent.click(screen.getByTestId("world-power-add-btn"))
    expect(screen.getByTestId("world-power-editor-form")).toBeTruthy()

    // 1) 空名称
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(screen.getByTestId("world-power-form-error").textContent).toBe(
      "novel.worldLibrary.powerLadder.nameRequired",
    )

    // 2) 全空境界名
    fireEvent.change(screen.getByTestId("world-power-name-input"), { target: { value: "剑道阶梯" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(screen.getByTestId("world-power-form-error").textContent).toBe(
      "novel.worldLibrary.powerLadder.ranksRequired",
    )

    // 3) 某行缺境界名却填了附属信息 -> blankRankName
    const subInputs = screen.getAllByLabelText("novel.worldLibrary.powerLadder.subLevelsPlaceholder")
    fireEvent.change(subInputs[0], { target: { value: "9" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(screen.getByTestId("world-power-form-error").textContent).toBe(
      "novel.worldLibrary.powerLadder.blankRankName",
    )

    // 4) 非法小阶（< 2 与非纯数字）
    fireEvent.change(screen.getByTestId("world-power-rank-name-0"), { target: { value: "炼气" } })
    fireEvent.change(subInputs[0], { target: { value: "1" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(screen.getByTestId("world-power-form-error").textContent).toBe(
      "novel.worldLibrary.powerLadder.invalidSubLevels",
    )

    fireEvent.change(subInputs[0], { target: { value: "-2" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(screen.getByTestId("world-power-form-error").textContent).toBe(
      "novel.worldLibrary.powerLadder.invalidSubLevels",
    )

    // 5) 填写合法值 + 移动行顺序 + 增至 >10 行 + 删除行 + 填写代价/跌境短语/别名/禁术
    fireEvent.change(subInputs[0], { target: { value: "9" } })
    fireEvent.change(screen.getByTestId("world-power-rank-name-1"), { target: { value: "筑基" } })
    const aliasInputs = screen.getAllByLabelText("novel.worldLibrary.powerLadder.aliasesPlaceholder")
    const forbidInputs = screen.getAllByLabelText("novel.worldLibrary.powerLadder.forbidAbilitiesPlaceholder")
    fireEvent.change(aliasInputs[0], { target: { value: "练气, 凝气" } })
    fireEvent.change(forbidInputs[0], { target: { value: "御剑飞行" } })
    fireEvent.change(
      screen.getByPlaceholderText("novel.worldLibrary.powerLadder.costPlaceholder"),
      { target: { value: "逆练走火入魔" } },
    )
    fireEvent.change(
      screen.getByPlaceholderText("novel.worldLibrary.powerLadder.regressionPhrasesPlaceholder"),
      { target: { value: "散功, 跌境" } },
    )

    // 上移第 2 行（筑基 -> 炼气），再下移回原位
    const moveUpBtns = screen.getAllByLabelText("novel.worldLibrary.powerLadder.moveUp")
    fireEvent.click(moveUpBtns[1])
    expect((screen.getByTestId("world-power-rank-name-0") as HTMLInputElement).value).toBe("筑基")
    const moveDownBtns = screen.getAllByLabelText("novel.worldLibrary.powerLadder.moveDown")
    fireEvent.click(moveDownBtns[0])
    expect((screen.getByTestId("world-power-rank-name-0") as HTMLInputElement).value).toBe("炼气")

    // 连续追加到 11 行触发 max-h-80 滚动样式，再删除多余空行
    for (let i = 0; i < 9; i += 1) {
      fireEvent.click(screen.getByTestId("world-power-add-rank-btn"))
    }
    expect(screen.getByTestId("world-power-editor-form").innerHTML).toContain("max-h-80")
    const deleteBtns = screen.getAllByLabelText("novel.worldLibrary.delete")
    fireEvent.click(deleteBtns[deleteBtns.length - 1])

    // 切换方向为降序后再切回升序（覆盖 direction select onChange）
    fireEvent.change(screen.getByTestId("world-power-direction-select"), { target: { value: "descending" } })
    expect((screen.getByTestId("world-power-direction-select") as HTMLSelectElement).value).toBe("descending")
    fireEvent.change(screen.getByTestId("world-power-direction-select"), { target: { value: "ascending" } })

    // 保存失败（返回 false）保持编辑态 -> saving=true Escape 忽略 -> saving=false 保存成功
    onUpsertPowerSystem.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(onUpsertPowerSystem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "剑道阶梯",
        direction: "ascending",
        costOrTaboo: "逆练走火入魔",
        allowRegressionPhrases: ["散功", "跌境"],
        ranks: [
          expect.objectContaining({
            name: "炼气",
            order: 1,
            subLevels: 9,
            aliases: ["练气", "凝气"],
            forbidAbilityTerms: ["御剑飞行"],
          }),
          expect.objectContaining({ name: "筑基", order: 2 }),
        ],
      }),
    )
    expect(screen.getByTestId("world-power-editor-form")).toBeTruthy()

    rerender(
      <WorldPowerLadderPanel
        blueprint={baseBlueprint()}
        projectPath="C:/p1"
        saving={true}
        onUpsertPowerSystem={onUpsertPowerSystem}
        onRemovePowerSystem={onRemovePowerSystem}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-power-editor-form"), { key: "Escape" })
    expect(screen.getByTestId("world-power-save-btn").textContent).toContain("novel.worldLibrary.saving")

    rerender(
      <WorldPowerLadderPanel
        blueprint={baseBlueprint()}
        projectPath="C:/p1"
        saving={false}
        onUpsertPowerSystem={onUpsertPowerSystem}
        onRemovePowerSystem={onRemovePowerSystem}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-power-editor-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-power-editor-form")).toBeNull()

    // 6) 渲染已有体系列表（升序+降序+带 ceiling/空 id/非数组 ranks 防御）并覆盖编辑、取消与删除确认
    const existingSystems: WorldPowerSystemSpec[] = [
      {
        id: "ps-asc",
        name: "修仙体系",
        direction: "ascending",
        costOrTaboo: "雷劫九死一生",
        allowRegressionPhrases: ["自废修为"],
        ranks: [
          { id: "", name: "炼气", order: 1, subLevels: 9, aliases: ["凝气"], ceiling: "御物十丈", forbidAbilityTerms: ["瞬移"] },
          { id: "r2", name: "筑基", order: 2 },
        ],
      },
      {
        id: "ps-desc",
        name: "序列途径",
        direction: "descending",
        ranks: [
          { id: "s8", name: "序列8", order: 2, subLevels: 1 },
          { id: "s9", name: "序列9", order: 3 },
        ],
      },
      {
        id: "ps-malformed",
        name: "畸形体系",
        direction: "ascending",
        ranks: undefined as unknown as WorldPowerSystemSpec["ranks"],
      },
    ]

    rerender(
      <WorldPowerLadderPanel
        blueprint={baseBlueprint({ powerSystems: existingSystems })}
        projectPath="C:/p2"
        saving={false}
        onUpsertPowerSystem={onUpsertPowerSystem}
        onRemovePowerSystem={onRemovePowerSystem}
      />,
    )
    expect(screen.getByTestId("world-power-item-ps-asc").textContent).toContain("炼气 (1-9)")
    expect(screen.getByTestId("world-power-item-ps-asc").textContent).toContain("雷劫九死一生")
    expect(screen.getByTestId("world-power-item-ps-desc").textContent).toContain("novel.worldLibrary.powerLadder.dirDescending")

    // 编辑 ps-asc 保留 ceiling 字段，然后点击取消按钮
    fireEvent.click(screen.getByTestId("world-power-edit-ps-asc"))
    onUpsertPowerSystem.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-save-btn"))
    })
    expect(onUpsertPowerSystem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "ps-asc",
        ranks: expect.arrayContaining([expect.objectContaining({ ceiling: "御物十丈" })]),
      }),
    )

    // 编辑降序体系再点取消
    fireEvent.click(screen.getByTestId("world-power-edit-ps-desc"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByTestId("world-power-editor-form")).toBeNull()

    // 编辑畸形体系（无 ranks 数组）
    fireEvent.click(screen.getByTestId("world-power-edit-ps-malformed"))
    expect(screen.getByTestId("world-power-editor-form")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))

    // 删除确认流：Escape 关闭 -> Cancel 关闭 -> Confirm 返回 false 保持 -> 返回 true 关闭
    fireEvent.click(screen.getByTestId("world-power-delete-ps-desc"))
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Enter" })
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-power-delete-ps-desc"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-power-delete-ps-desc"))
    onRemovePowerSystem.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-confirm-delete-ps-desc"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onRemovePowerSystem.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-power-confirm-delete-ps-desc"))
    })
    expect(onRemovePowerSystem).toHaveBeenCalledWith("ps-desc")
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })
})
