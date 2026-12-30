// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { CanonicalTermsStore } from "@/lib/novel/planning"
import { useWikiStore } from "@/stores/wiki-store"
import { CanonicalTermsTab } from "./canonical-terms-tab"

const planningMocks = vi.hoisted(() => ({
  loadCanonicalTerms: vi.fn(),
  saveCanonicalTerms: vi.fn(),
}))

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    loadCanonicalTerms: planningMocks.loadCanonicalTerms,
    saveCanonicalTerms: planningMocks.saveCanonicalTerms,
  }
})

describe("CanonicalTermsTab (#167 F1 权威词典管理页签)", () => {
  beforeEach(() => {
    setupDomGlobals()
    planningMocks.loadCanonicalTerms.mockReset()
    planningMocks.saveCanonicalTerms.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("支持词条增删、禁用变体校验、即时测试预览（P0/P2）及单写者保存", async () => {
    planningMocks.loadCanonicalTerms.mockResolvedValueOnce({ version: "1.0", terms: [] })
    planningMocks.saveCanonicalTerms.mockResolvedValueOnce(undefined)

    render(<CanonicalTermsTab projectPath="/proj" />)
    expect(await screen.findByTestId("canonical-terms-tab")).toBeInTheDocument()
    expect(screen.getByTestId("canonical-terms-empty")).toBeInTheDocument()

    // 校验：禁用变体与权威写法完全相同时阻止添加
    fireEvent.change(screen.getByTestId("canonical-term-canonical"), { target: { value: "太清剑诀" } })
    fireEvent.change(screen.getByTestId("canonical-term-forbidden"), { target: { value: "太清剑诀" } })
    fireEvent.click(screen.getByTestId("canonical-term-add"))
    expect(screen.getByTestId("canonical-term-form-error")).toHaveTextContent("禁用变体不能与权威写法")

    // 正确添加词条
    fireEvent.change(screen.getByTestId("canonical-term-category"), { target: { value: "martial_skill" } })
    fireEvent.change(screen.getByTestId("canonical-term-forbidden"), { target: { value: "太轻剑法, 太清剑法" } })
    fireEvent.click(screen.getByTestId("canonical-term-add"))
    expect(screen.getByTestId("canonical-terms-list")).toHaveTextContent("太清剑诀")
    expect(screen.getByTestId("canonical-terms-list")).toHaveTextContent("太轻剑法、太清剑法")

    // 即时测试预览：同时展示 P0 显式禁用变体与 P2 未登记近似变体
    fireEvent.change(screen.getByTestId("canonical-terms-preview-input"), {
      target: { value: "他先用太轻剑法试探，又使出太青剑诀破招。" },
    })
    const previewFindings = screen.getByTestId("canonical-terms-preview-findings")
    expect(previewFindings).toHaveTextContent("[P0]")
    expect(previewFindings).toHaveTextContent("太轻剑法")
    expect(previewFindings).toHaveTextContent("[P2]")
    expect(previewFindings).toHaveTextContent("太青剑诀")

    // 点击保存仅走 saveCanonicalTerms 单写者并递增 dataVersion
    const versionBefore = useWikiStore.getState().dataVersion
    fireEvent.click(screen.getByTestId("canonical-terms-save"))
    await waitFor(() => expect(planningMocks.saveCanonicalTerms).toHaveBeenCalledTimes(1))
    const saved = planningMocks.saveCanonicalTerms.mock.calls[0]?.[1] as CanonicalTermsStore
    expect(saved.terms).toHaveLength(1)
    expect(saved.terms[0]).toMatchObject({
      category: "martial_skill",
      canonical: "太清剑诀",
      forbiddenVariants: ["太轻剑法", "太清剑法"],
    })
    expect(await screen.findByTestId("canonical-terms-saved")).toBeInTheDocument()
    expect(useWikiStore.getState().dataVersion).toBe(versionBefore + 1)

    // 删除词条
    const createdId = saved.terms[0]!.id
    fireEvent.click(screen.getByTestId(`canonical-term-delete-${createdId}`))
    expect(screen.getByTestId("canonical-terms-empty")).toBeInTheDocument()
  })

  it("读取失败时锁写并支持重试恢复", async () => {
    planningMocks.loadCanonicalTerms
      .mockRejectedValueOnce(new Error("JSON 损坏"))
      .mockResolvedValueOnce({
        version: "1.0",
        terms: [
          {
            id: "t-loaded",
            category: "proper_noun",
            canonical: "大周朝廷",
            forbiddenVariants: ["大周皇朝"],
          },
        ],
      })

    render(<CanonicalTermsTab projectPath="/proj" />)
    expect(await screen.findByTestId("canonical-terms-error")).toHaveTextContent("JSON 损坏")
    expect(screen.getByTestId("canonical-terms-save")).toBeDisabled()

    fireEvent.click(screen.getByTestId("canonical-terms-retry"))
    expect(await screen.findByTestId("canonical-term-row-t-loaded")).toHaveTextContent("大周朝廷")
    expect(screen.getByTestId("canonical-terms-save")).not.toBeDisabled()
  })
})
