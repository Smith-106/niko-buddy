// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { buildPack } from "@/lib/novel/export-kit"
import type { SkillBundleInstalledEntry, UserSkill } from "@/lib/novel/skills"
import { SkillPackPanel } from "./SkillPackPanel"

const tMock = vi.hoisted(() =>
  vi.fn((key: string, opts?: Record<string, unknown>) => {
    if (opts && typeof opts.path === "string") return `${key}:${opts.path}`
    if (opts && typeof opts.count === "number") return `${key}:${opts.count}`
    if (opts && typeof opts.name === "string") return `${key}:${opts.name}`
    return key
  }),
)

const bundleMocks = vi.hoisted(() => ({
  listInstalledSkillBundles: vi.fn(),
  setSkillBundleReviewStatus: vi.fn(),
  exportDeclarativeSkillMd: vi.fn(),
  isTauri: vi.fn(() => false),
  pickDirectory: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: tMock }),
}))

vi.mock("@/lib/novel/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/skills")>()
  return {
    ...actual,
    listInstalledSkillBundles: (...args: unknown[]) =>
      bundleMocks.listInstalledSkillBundles(...args),
    setSkillBundleReviewStatus: (...args: unknown[]) =>
      bundleMocks.setSkillBundleReviewStatus(...args),
    exportDeclarativeSkillMd: (...args: unknown[]) =>
      bundleMocks.exportDeclarativeSkillMd(...args),
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => bundleMocks.isTauri(),
    pickDirectory: () => bundleMocks.pickDirectory(),
  }
})

function makeSkill(partial: Partial<UserSkill> & { name: string }): UserSkill {
  return {
    id: `skill:${partial.name}`,
    description: partial.description ?? "",
    kind: ["structure"],
    stages: ["planning"],
    modes: ["standard"],
    content: partial.content ?? "规则正文",
    source: "uploaded",
    priority: 50,
    tags: [],
    categoryId: "general",
    ...partial,
  } as UserSkill
}

function makeBundle(
  overrides: Partial<SkillBundleInstalledEntry> = {},
): SkillBundleInstalledEntry {
  return {
    id: "bundle-a",
    name: "Bundle Alpha",
    version: "1.0.0",
    installed_dir: "C:/proj/user-assets/skill_bundle/bundle-a/1.0.0",
    trust_level: "untrusted",
    content_hash: "a".repeat(64),
    manifest_sha256: "b".repeat(64),
    file_count: 2,
    reviewed_at: null,
    reviewer_note: null,
    skill_ids: ["s1"],
    integrity_ok: true,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  bundleMocks.isTauri.mockReturnValue(false)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("SkillPackPanel coverage", () => {
  it("switches export scopes (all / custom / selected) and toggles per-skill checkboxes", () => {
    const builtIn = makeSkill({ id: "s-builtin", name: "内置节奏", source: "built-in" })
    const custom = makeSkill({ id: "s-custom", name: "自定义钩子", source: "uploaded" })
    render(<SkillPackPanel skills={[builtIn, custom]} categoryId="general" />)

    const allBtn = screen.getByTestId("skillpack-scope-all")
    const customBtn = screen.getByTestId("skillpack-scope-custom")
    const selectedBtn = screen.getByTestId("skillpack-scope-selected")
    const builtInBox = screen.getByLabelText("components.skills.skillPackPanel.selectExportAria:内置节奏") as HTMLInputElement
    const customBox = screen.getByLabelText("components.skills.skillPackPanel.selectExportAria:自定义钩子") as HTMLInputElement

    expect(allBtn.className).toContain("bg-primary")
    expect(builtInBox.checked).toBe(true)
    expect(customBox.checked).toBe(true)

    // Switch to custom scope -> built-in unchecked, custom checked
    fireEvent.click(customBtn)
    expect(customBtn.className).toContain("bg-primary")
    expect(allBtn.className).toContain("hover:bg-accent")
    expect(builtInBox.checked).toBe(false)
    expect(customBox.checked).toBe(true)

    // Switch to selected scope with none checked -> empty export warning
    fireEvent.click(selectedBtn)
    expect(selectedBtn.className).toContain("bg-primary")
    expect(builtInBox.checked).toBe(false)
    expect(customBox.checked).toBe(false)
    expect(screen.getByTestId("skillpack-export-warnings").textContent).toContain(
      "skillpack.export.warn.noSkillsSelected",
    )

    // Toggle a skill checkbox on then off
    fireEvent.click(customBox)
    expect(selectedBtn.textContent).toContain("components.skills.skillPackPanel.scopeSelected:1")
    expect(customBox.checked).toBe(true)
    expect(screen.queryByTestId("skillpack-export-warnings")).toBeNull()

    fireEvent.click(customBox)
    expect(selectedBtn.textContent).toContain("components.skills.skillPackPanel.scopeSelected:0")
    expect(customBox.checked).toBe(false)

    // Switch back to all
    fireEvent.click(allBtn)
    expect(allBtn.className).toContain("bg-primary")
    expect(builtInBox.checked).toBe(true)
  })

  it("ignores empty file input changes and preserves non-empty v2 skill descriptions on import", async () => {
    const onImported = vi.fn()
    render(<SkillPackPanel skills={[]} categoryId="general" onImported={onImported} />)

    const input = screen.getByTestId("skillpack-file") as HTMLInputElement
    fireEvent.change(input, { target: { files: [] } })
    expect(onImported).not.toHaveBeenCalled()
    expect(screen.queryByTestId("skillpack-import-result")).toBeNull()

    const built = buildPack(
      [makeSkill({ name: "自带说明技能", description: "保留原始描述" })],
      { name: "v2-pack", version: "2.0.0", schemaVersion: 2 },
    )
    fireEvent.change(input, {
      target: { files: [new File([JSON.stringify(built.pack)], "v2.nbskill.json")] },
    })

    await screen.findByTestId("skillpack-import-result")
    expect(onImported).toHaveBeenCalledTimes(1)
    const imported = onImported.mock.calls[0]![0] as {
      ok: boolean
      skills: Array<{ description: string }>
    }
    expect(imported.ok).toBe(true)
    expect(imported.skills[0]?.description).toBe("保留原始描述")
  })

  it("loads installed bundles under Tauri (array, non-array fallback, and cancelled unmount paths)", async () => {
    bundleMocks.isTauri.mockReturnValue(true)
    const alpha = makeBundle({ id: "alpha", name: "Alpha Bundle" })
    bundleMocks.listInstalledSkillBundles.mockResolvedValueOnce([alpha])

    const { rerender, unmount } = render(
      <SkillPackPanel skills={[]} categoryId="general" bundleDestRoot="C:/proj/assets" bundleRefreshToken={1} />,
    )
    expect(await screen.findByTestId("skillbundle-item-alpha")).toBeTruthy()

    // Non-array response falls back to empty state
    bundleMocks.listInstalledSkillBundles.mockResolvedValueOnce(null)
    rerender(
      <SkillPackPanel skills={[]} categoryId="general" bundleDestRoot="C:/proj/assets" bundleRefreshToken={2} />,
    )
    expect(await screen.findByTestId("skillbundle-declarative-empty")).toBeTruthy()
    unmount()

    // Unmount before resolve hits cancelled guards on then + finally
    let resolvePending!: (v: SkillBundleInstalledEntry[]) => void
    bundleMocks.listInstalledSkillBundles.mockImplementationOnce(
      () => new Promise((res) => { resolvePending = res }),
    )
    const first = render(
      <SkillPackPanel skills={[]} categoryId="general" bundleDestRoot="C:/proj/assets" />,
    )
    first.unmount()
    await act(async () => {
      resolvePending([alpha])
      await Promise.resolve()
    })

    // Unmount before reject hits cancelled guard on catch + finally
    let rejectPending!: (e: Error) => void
    bundleMocks.listInstalledSkillBundles.mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectPending = rej }),
    )
    const second = render(
      <SkillPackPanel skills={[]} categoryId="general" bundleDestRoot="C:/proj/assets" />,
    )
    second.unmount()
    await act(async () => {
      rejectPending(new Error("aborted"))
      await Promise.resolve()
    })
  })

  it("preserves sibling bundles when marking one reviewed and surfaces review status errors", async () => {
    const a = makeBundle({
      id: "a",
      name: "Bundle A",
      installed_dir: "C:/proj/a",
      trust_level: "untrusted",
    })
    const b = makeBundle({
      id: "b",
      name: "Bundle B",
      installed_dir: "C:/proj/b",
      trust_level: "untrusted",
    })
    bundleMocks.setSkillBundleReviewStatus.mockResolvedValueOnce({
      trust_level: "reviewed",
      reviewed_at: "2026-12-08T00:00:00Z",
    })

    render(<SkillPackPanel skills={[]} categoryId="general" installedBundles={[a, b]} />)
    fireEvent.click(screen.getByTestId("skillbundle-review-checkbox-a"))
    fireEvent.click(screen.getByTestId("skillbundle-mark-reviewed-a"))

    await waitFor(() => {
      expect(screen.getByTestId("skillbundle-trust-badge-a").textContent).toBe(
        "skillbundle.declarative.trustReviewed",
      )
    })
    expect(screen.getByTestId("skillbundle-trust-badge-b").textContent).toBe(
      "skillbundle.declarative.trustUntrusted",
    )

    // Review status update failure renders alert with localized title + diagnostic details
    bundleMocks.setSkillBundleReviewStatus.mockRejectedValueOnce(new Error("REVIEW_IPC_FAIL"))
    fireEvent.click(screen.getByTestId("skillbundle-review-checkbox-b"))
    fireEvent.click(screen.getByTestId("skillbundle-mark-reviewed-b"))

    const alert = await screen.findByTestId("skillbundle-declarative-error")
    expect(alert.firstElementChild?.textContent).toBe("skillbundle.declarative.reviewFailed")
    expect(alert.textContent).toContain("REVIEW_IPC_FAIL")
  })

  it("resolves export dir via Tauri picker, picker error, projectPath fallback, null fallback, and hides badge when declarative_only is false", async () => {
    const reviewed = makeBundle({ id: "rev", trust_level: "reviewed" })

    // 1) Tauri pickDirectory happy path + declarative_only: false
    bundleMocks.isTauri.mockReturnValue(true)
    bundleMocks.pickDirectory.mockResolvedValueOnce("D:/picked-skills")
    bundleMocks.exportDeclarativeSkillMd.mockResolvedValueOnce({
      skill_md_path: "D:/picked-skills/rev/SKILL.md",
      declarative_only: false,
    })

    const r1 = render(
      <SkillPackPanel skills={[]} categoryId="general" installedBundles={[reviewed]} />,
    )
    fireEvent.click(screen.getByTestId("skillbundle-export-skillmd-rev"))
    const status1 = await screen.findByTestId("skillbundle-export-status")
    expect(status1.textContent).toContain("D:/picked-skills/rev/SKILL.md")
    expect(screen.queryByTestId("skillbundle-zero-script-badge")).toBeNull()
    expect(bundleMocks.pickDirectory).toHaveBeenCalledTimes(1)

    // 2) Tauri pickDirectory rejects -> surfaces exportFailed error without calling export
    bundleMocks.pickDirectory.mockRejectedValueOnce(new Error("DIALOG_BROKEN"))
    fireEvent.click(screen.getByTestId("skillbundle-export-skillmd-rev"))
    const err = await screen.findByTestId("skillbundle-declarative-error")
    expect(err.firstElementChild?.textContent).toBe("skillbundle.declarative.exportFailed")
    expect(err.textContent).toContain("DIALOG_BROKEN")
    expect(bundleMocks.exportDeclarativeSkillMd).toHaveBeenCalledTimes(1)
    r1.unmount()

    // 3) Non-Tauri without defaultExportDir derives dir from projectPath (stripping trailing slashes)
    bundleMocks.isTauri.mockReturnValue(false)
    bundleMocks.exportDeclarativeSkillMd.mockResolvedValueOnce({
      skill_md_path: "C:/book/.agents/skills/rev/SKILL.md",
      declarative_only: true,
    })
    const r2 = render(
      <SkillPackPanel
        skills={[]}
        categoryId="general"
        installedBundles={[reviewed]}
        projectPath="C:/book///"
      />,
    )
    fireEvent.click(screen.getByTestId("skillbundle-export-skillmd-rev"))
    await waitFor(() => {
      expect(bundleMocks.exportDeclarativeSkillMd).toHaveBeenLastCalledWith(
        reviewed.installed_dir,
        "C:/book/.agents/skills",
        { trustLevel: "reviewed" },
      )
    })
    expect(await screen.findByTestId("skillbundle-zero-script-badge")).toBeTruthy()
    r2.unmount()

    // 4) Non-Tauri without defaultExportDir or projectPath -> cancelled status
    render(
      <SkillPackPanel
        skills={[]}
        categoryId="general"
        installedBundles={[reviewed]}
        projectPath={null}
      />,
    )
    fireEvent.click(screen.getByTestId("skillbundle-export-skillmd-rev"))
    const cancelled = await screen.findByTestId("skillbundle-export-status")
    expect(cancelled.textContent).toContain("skillbundle.declarative.exportCancelled")
  })
})
