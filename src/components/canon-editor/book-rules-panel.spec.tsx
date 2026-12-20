// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import { BookRulesPanel } from "./book-rules-panel"
import type { BookRules } from "@/lib/novel/canon"
import { useWikiStore } from "@/stores/wiki-store"

const novelMocks = vi.hoisted(() => ({
  loadBookRules: vi.fn(),
  saveBookRules: vi.fn(),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRules: novelMocks.loadBookRules,
    saveBookRules: novelMocks.saveBookRules,
  }
})

describe("BookRulesPanel", () => {
  beforeEach(() => {
    setupDomGlobals()
    novelMocks.loadBookRules.mockReset()
    novelMocks.saveBookRules.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("handles null from loadBookRules and saves edited v1.1 rules across fanfic modes", async () => {
    novelMocks.loadBookRules.mockResolvedValueOnce(null)
    novelMocks.saveBookRules.mockResolvedValueOnce(undefined)

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByTestId("book-rules-panel")).toBeInTheDocument()
    expect(screen.getByText(/当前未配置任何规则/)).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("book-rules-prohibitions"), { target: { value: "系统提示音\n降智" } })
    fireEvent.change(screen.getByTestId("book-rules-deviations"), { target: { value: "回忆片段" } })
    fireEvent.change(screen.getByTestId("book-rules-genre-primary"), { target: { value: "硬核修仙" } })
    fireEvent.change(screen.getByTestId("book-rules-genre-forbidden"), { target: { value: "机械降神" } })
    fireEvent.change(screen.getByTestId("book-rules-protagonist-name"), { target: { value: "林澈" } })
    fireEvent.change(screen.getByTestId("book-rules-personality-lock"), { target: { value: "极端克制" } })
    fireEvent.change(screen.getByTestId("book-rules-behavioral-constraints"), { target: { value: "先验代价" } })
    fireEvent.click(screen.getByTestId("book-rules-era-enabled"))
    fireEvent.change(screen.getByPlaceholderText(/时代（如：晚唐/), { target: { value: "晚唐" } })
    fireEvent.change(screen.getByPlaceholderText(/地域（如：江南/), { target: { value: "关中" } })
    fireEvent.change(screen.getByPlaceholderText(/禁用穿越词/), { target: { value: "手机" } })

    // 依次切换同人模式以覆盖表单分支
    const select = screen.getByTestId("book-rules-fanfic-mode")
    fireEvent.change(select, { target: { value: "canon" } })
    fireEvent.change(screen.getByPlaceholderText(/正典名册锁角色名/), { target: { value: "萧炎" } })
    fireEvent.change(select, { target: { value: "au" } })
    fireEvent.change(screen.getByPlaceholderText(/AU 分叉豁免项/), { target: { value: "都市架空" } })
    fireEvent.change(select, { target: { value: "ooc" } })
    fireEvent.change(screen.getByPlaceholderText(/自定义 OOC 标记/), { target: { value: "【OOC】" } })
    fireEvent.change(select, { target: { value: "cp" } })
    fireEvent.change(screen.getByPlaceholderText("CP 角色 A"), { target: { value: "林澈" } })
    fireEvent.change(screen.getByPlaceholderText("CP 角色 B"), { target: { value: "苏遥" } })

    const versionBeforeSave = useWikiStore.getState().dataVersion
    fireEvent.click(screen.getByTestId("book-rules-save"))
    await waitFor(() => expect(novelMocks.saveBookRules).toHaveBeenCalledTimes(1))
    const saved = novelMocks.saveBookRules.mock.calls[0]?.[1] as BookRules
    expect(saved).toMatchObject({
      version: "1.1",
      prohibitions: ["系统提示音", "降智"],
      allowedDeviations: ["回忆片段"],
      genreLock: { primary: "硬核修仙", forbidden: ["机械降神"] },
      protagonist: { name: "林澈", personalityLock: ["极端克制"], behavioralConstraints: ["先验代价"] },
      eraConstraints: { enabled: true, period: "晚唐", region: "关中", anachronismTerms: ["手机"] },
      fanficMode: "cp",
      canonLockNames: ["萧炎"],
      auDeviations: ["都市架空"],
      oocMarkers: ["【OOC】"],
      pairing: ["林澈", "苏遥"],
    })
    expect(await screen.findByTestId("book-rules-saved")).toBeInTheDocument()
    expect(useWikiStore.getState().dataVersion).toBe(versionBeforeSave + 1)
  })

  it("populates existing v1.1 rules on load and surfaces load/save errors", async () => {
    novelMocks.loadBookRules.mockResolvedValueOnce({
      version: "1.1",
      prohibitions: ["禁词X"],
      allowedDeviations: [],
      fanficMode: "cp",
      pairing: ["甲", "乙"],
    } satisfies BookRules)
    novelMocks.saveBookRules.mockRejectedValueOnce(new Error("磁盘只读"))

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByDisplayValue("禁词X")).toBeInTheDocument()
    expect(screen.getByDisplayValue("甲")).toBeInTheDocument()
    expect(screen.getByText(/CP 配对：甲 × 乙/)).toBeInTheDocument()

    const versionBeforeFailedSave = useWikiStore.getState().dataVersion
    fireEvent.click(screen.getByTestId("book-rules-save"))
    expect(await screen.findByTestId("book-rules-error")).toHaveTextContent("保存书籍规则失败：磁盘只读")
    expect(useWikiStore.getState().dataVersion).toBe(versionBeforeFailedSave)

    cleanup()
    novelMocks.loadBookRules.mockRejectedValueOnce(new Error("JSON 损坏"))
    render(<BookRulesPanel projectPath="" />)
    expect(await screen.findByTestId("book-rules-error")).toHaveTextContent("读取书籍规则失败：JSON 损坏")
    expect(screen.getByTestId("book-rules-save")).toBeDisabled()
  })

  it("Review fix CRIT-02 / REC-MED-01: 保留并可编辑 eraConstraints.severity 与多条 exemptContexts，改无关字段后不擦除也不粘连", async () => {
    novelMocks.loadBookRules.mockResolvedValueOnce({
      version: "1.1",
      prohibitions: ["旧禁词"],
      allowedDeviations: [],
      eraConstraints: {
        enabled: true,
        period: "北宋",
        anachronismTerms: ["智能手机"],
        severity: "error",
        exemptContexts: ["前世梦境", "幻象"],
      },
    } satisfies BookRules)
    novelMocks.saveBookRules.mockResolvedValue(undefined)

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByTestId("book-rules-panel")).toBeInTheDocument()
    expect((screen.getByTestId("book-rules-era-severity") as HTMLSelectElement).value).toBe("error")
    // 单行 input 必须以逗号分隔渲染多条豁免语境，不能因 \n 剥离粘连为 "前世梦境幻象"
    expect((screen.getByTestId("book-rules-era-exempt-contexts") as HTMLInputElement).value).toBe("前世梦境, 幻象")

    // 修改无关字段并保存 → severity="error" 与多条 exemptContexts 完整保留
    fireEvent.change(screen.getByTestId("book-rules-prohibitions"), { target: { value: "旧禁词\n新禁词" } })
    fireEvent.click(screen.getByTestId("book-rules-save"))
    await waitFor(() => expect(novelMocks.saveBookRules).toHaveBeenCalledTimes(1))
    const saved = novelMocks.saveBookRules.mock.calls[0]?.[1] as BookRules
    expect(saved.eraConstraints).toEqual({
      enabled: true,
      period: "北宋",
      anachronismTerms: ["智能手机"],
      severity: "error",
      exemptContexts: ["前世梦境", "幻象"],
    })

    // 进一步编辑多条豁免语境（含中英文逗号/分号）并保存 → 拆分无损坏
    fireEvent.change(screen.getByTestId("book-rules-era-exempt-contexts"), {
      target: { value: "前世梦境, 幻象；回忆片段" },
    })
    fireEvent.click(screen.getByTestId("book-rules-save"))
    await waitFor(() => expect(novelMocks.saveBookRules).toHaveBeenCalledTimes(2))
    const savedSecond = novelMocks.saveBookRules.mock.calls[1]?.[1] as BookRules
    expect(savedSecond.eraConstraints?.exemptContexts).toEqual(["前世梦境", "幻象", "回忆片段"])
  })

  it("Odyssey Batch 3: 读取失败时锁写并支持点击重试恢复，且核心输入框具备无障碍标签", async () => {
    novelMocks.loadBookRules
      .mockRejectedValueOnce(new Error("读取超时"))
      .mockResolvedValueOnce({
        version: "1.1",
        prohibitions: ["恢复后的禁词"],
        allowedDeviations: [],
      } satisfies BookRules)

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByTestId("book-rules-error")).toHaveTextContent("读取书籍规则失败：读取超时")
    expect(screen.getByTestId("book-rules-save")).toBeDisabled()
    expect(screen.getByTestId("book-rules-prohibitions")).toBeDisabled()

    // 点击重试恢复并解锁输入
    fireEvent.click(screen.getByTestId("book-rules-retry"))
    expect(await screen.findByDisplayValue("恢复后的禁词")).toBeInTheDocument()
    expect(screen.getByTestId("book-rules-save")).not.toBeDisabled()
    expect(screen.getByTestId("book-rules-prohibitions")).not.toBeDisabled()
    expect(screen.getByTestId("book-rules-genre-primary")).toHaveAttribute("aria-label")
    expect(screen.getByTestId("book-rules-protagonist-name")).toHaveAttribute("aria-label")
  })

  it("C10: bumps useWikiStore dataVersion by 1 on saveBookRules success and leaves it unchanged on rejection", async () => {
    novelMocks.loadBookRules.mockResolvedValueOnce({
      version: "1.1",
      prohibitions: ["禁词"],
      allowedDeviations: [],
    } satisfies BookRules)
    novelMocks.saveBookRules
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("权限不足"))

    render(<BookRulesPanel projectPath="/proj" />)
    expect(await screen.findByTestId("book-rules-panel")).toBeInTheDocument()

    const initialVersion = useWikiStore.getState().dataVersion
    fireEvent.click(screen.getByTestId("book-rules-save"))
    expect(await screen.findByTestId("book-rules-saved")).toBeInTheDocument()
    expect(useWikiStore.getState().dataVersion).toBe(initialVersion + 1)

    fireEvent.click(screen.getByTestId("book-rules-save"))
    expect(await screen.findByTestId("book-rules-error")).toHaveTextContent("保存书籍规则失败：权限不足")
    expect(useWikiStore.getState().dataVersion).toBe(initialVersion + 1)
  })
})
