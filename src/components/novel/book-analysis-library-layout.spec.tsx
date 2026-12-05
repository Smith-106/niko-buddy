// @vitest-environment jsdom
import { useState } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BookAnalysisLibraryState, DismantlingLibrary } from "@/lib/novel/character"
import { BookAnalysisLibraryLayout } from "./book-analysis-library-layout"

afterEach(() => cleanup())

const state: BookAnalysisLibraryState = {
  enabledStyle: {
    id: "style-1",
    name: "凡人修仙传 · 文风",
    sourceBook: "凡人修仙传",
    profile: {
      schemaVersion: 1,
      generatedAt: 1,
      sampledChapterIds: ["ch-1"],
      narrativeDensity: "叙事密度中高",
      descriptionWeight: "描写克制",
      emotionRendering: "",
      sentenceStyle: "",
      rhetoricDensity: "",
      transitionStyle: "",
      narrativeVoice: "",
      dialogueStyle: "对白留白",
      thematicHabits: "",
      constitution: "1. 动作推进优先",
      samples: [],
    },
    createdAt: 1,
    updatedAt: 1,
  },
  bindings: [{ characterName: "主角", auraId: "aura-hanli", auraName: "韩立" }],
  books: [
    {
      id: "book-1",
      path: "E:/Novel/book-analysis/book-1",
      metadata: {
        title: "凡人修仙传",
        author: "忘语",
        totalChapters: 10,
        totalWords: 100000,
        sourceType: "file",
        createdAt: 1,
        updatedAt: 2,
      },
      styleStatus: "enabled",
      styleProfile: {
        schemaVersion: 1,
        generatedAt: 1,
        sampledChapterIds: ["ch-1"],
        narrativeDensity: "叙事密度中高",
        descriptionWeight: "描写克制",
        emotionRendering: "",
        sentenceStyle: "",
        rhetoricDensity: "",
        transitionStyle: "",
        narrativeVoice: "",
        dialogueStyle: "对白留白",
        thematicHabits: "",
        constitution: "1. 动作推进优先",
        samples: [],
      },
      boundAurasCount: 1,
      addedAuraCharacterIds: [],
      recognizedCharacters: [],
      characters: [{
        id: "char-hanli",
        name: "韩立",
        aliases: [],
        importance: 9,
        category: "protagonist",
        firstAppearance: 1,
        lastAppearance: 10,
        appearanceCount: 10,
        description: "谨慎",
        personality: "隐忍",
        speechStyle: "少承诺",
        relationships: [],
        keyEvents: [],
      }],
      skills: [{
        id: "skill-char-hanli",
        characterId: "char-hanli",
        characterName: "韩立",
        skillContent: "# 韩立",
        sourceBook: "凡人修仙传",
        chapterRange: ["1", "10"],
        createdAt: 1,
      }],
    },
  ],
}

describe("BookAnalysisLibraryLayout", () => {
  it("renders the three-column library state", () => {
    const html = renderToStaticMarkup(
      <BookAnalysisLibraryLayout
        state={state}
        selectedBookId="book-1"
        selectedCharacterId="char-hanli"
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )

    expect(html).toContain("拆文库")
    expect(html).toContain("启用文风")
    expect(html).toContain("凡人修仙传")
    expect(html).toContain("作品文风")
    expect(html).toContain("角色技能")
    expect(html).toContain("当前 AI 会话约束")
    expect(html).toContain("主角")
    expect(html).toContain("韩立")
    expect(html).toContain("重新提取角色")
    expect(html).toContain("重新提取文风")
  })

  it("selectedBookId 不匹配时回退到 books[0]", () => {
    const html = renderToStaticMarkup(
      <BookAnalysisLibraryLayout
        state={state}
        selectedBookId="missing-book"
        selectedCharacterId="char-hanli"
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )

    expect(html).toContain("凡人修仙传")
    expect(html).toContain("重新提取角色")
  })

  it("无书时显示空态；导入按钮不显示重新提取", () => {
    const html = renderToStaticMarkup(
      <BookAnalysisLibraryLayout
        state={{ ...state, books: [] }}
        selectedBookId={null}
        selectedCharacterId={null}
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )

    expect(html).toContain("还没有拆书作品")
    expect(html).toContain("导入 TXT 小说后，可以提取角色技能和作品文风。")
    expect(html).not.toContain("重新提取角色")
  })

  it("extracting 标志：角色/文风按钮显示提取中", () => {
    const html = renderToStaticMarkup(
      <BookAnalysisLibraryLayout
        state={state}
        selectedBookId="book-1"
        selectedCharacterId="char-hanli"
        extractingStyle
        extractingCharacters
        addingToSoul={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )

    expect(html).toContain("提取中...")
    expect(html).not.toContain("重新提取角色")
  })

  it("TASK-008：内联书架切换按钮展开网格并选书收起，同时透传角色即时绑定操作", () => {
    const onSelectBook = vi.fn()
    const onBindCharacter = vi.fn()
    const stateWithAdded: BookAnalysisLibraryState = {
      ...state,
      books: [
        { ...state.books[0], addedAuraCharacterIds: ["char-hanli"] },
        {
          ...state.books[0],
          id: "book-2",
          metadata: { ...state.books[0].metadata, title: "诡秘之主" },
        },
      ],
    }

    render(
      <BookAnalysisLibraryLayout
        state={stateWithAdded}
        selectedBookId="book-1"
        selectedCharacterId="char-hanli"
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        bindingCharacter={false}
        bindableCharacters={["主角甲"]}
        onSelectBook={onSelectBook}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onBindCharacter={onBindCharacter}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )

    // 初始收起书架面板，点击展开
    expect(screen.queryByTestId("book-analysis-bookshelf-switcher")).toBeNull()
    fireEvent.click(screen.getByTestId("book-analysis-toggle-bookshelf"))
    expect(screen.getByTestId("book-analysis-bookshelf-switcher")).toBeTruthy()

    // 选第二本书后回调 onSelectBook 并自动收起书架面板
    fireEvent.click(screen.getByTestId("book-analysis-bookshelf-select-book-2"))
    expect(onSelectBook).toHaveBeenCalledWith("book-2")
    expect(screen.queryByTestId("book-analysis-bookshelf-switcher")).toBeNull()

    // 已加入灵魂库的角色透传即时绑定按钮
    fireEvent.click(screen.getByTestId("book-analysis-bind-character-btn"))
    expect(onBindCharacter).toHaveBeenCalledWith("char-hanli", "主角甲")
  })

  it("未打开项目时不渲染离线拆文结构记忆编辑控件", () => {
    render(
      <BookAnalysisLibraryLayout
        state={{ books: [], enabledStyle: null, bindings: [] }}
        selectedBookId={null}
        selectedCharacterId={null}
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        dismantlingProjectOpen={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )
    expect(screen.getByTestId("dismantling-no-project-hint")).toBeTruthy()
    expect(screen.queryByTestId("dismantling-import-text-btn")).toBeNull()
  })

  it("离线零 Key 拆文结构记忆面板：支持无回调安全空转、分章导入、Markdown 提取、条目增删改去重、启用开关与项目切换删除", () => {
    // 1) 未传入 onSaveDismantlingLibrary 时点击添加安全返回（不报错）
    render(
      <BookAnalysisLibraryLayout
        state={{ books: [], enabledStyle: null, bindings: [] }}
        selectedBookId={null}
        selectedCharacterId={null}
        extractingStyle={false}
        extractingCharacters={false}
        addingToSoul={false}
        onSelectBook={vi.fn()}
        onSelectCharacter={vi.fn()}
        onImportNovel={vi.fn()}
        onExtractStyle={vi.fn()}
        onToggleStyle={vi.fn()}
        onAddSelectedSkillsToSoul={vi.fn()}
        onReextractCharacters={vi.fn()}
        onDeleteBook={vi.fn()}
      />,
    )
    fireEvent.change(screen.getByTestId("dismantling-memory-input"), { target: { value: "安全空转条目" } })
    fireEvent.click(screen.getByTestId("dismantling-add-memory-btn"))
    cleanup()

    // 2) 完整受控持久化状态流
    const savedSnapshots: DismantlingLibrary[] = []
    function Harness() {
      const [dismantlingLibrary, setDismantlingLibrary] = useState<DismantlingLibrary>({
        version: 1,
        projects: [],
        selectedProjectId: null,
      })
      return (
        <BookAnalysisLibraryLayout
          state={{ books: [], enabledStyle: null, bindings: [] }}
          selectedBookId={null}
          selectedCharacterId={null}
          extractingStyle={false}
          extractingCharacters={false}
          addingToSoul={false}
          dismantlingLibrary={dismantlingLibrary}
          dismantlingProjectOpen={true}
          onSelectBook={vi.fn()}
          onSelectCharacter={vi.fn()}
          onImportNovel={vi.fn()}
          onExtractStyle={vi.fn()}
          onToggleStyle={vi.fn()}
          onAddSelectedSkillsToSoul={vi.fn()}
          onReextractCharacters={vi.fn()}
          onDeleteBook={vi.fn()}
          onSaveDismantlingLibrary={(next) => {
            savedSnapshots.push(next)
            setDismantlingLibrary(next)
          }}
        />
      )
    }

    render(<Harness />)

    // 空白输入点击不写入
    fireEvent.click(screen.getByTestId("dismantling-import-text-btn"))
    fireEvent.click(screen.getByTestId("dismantling-extract-markdown-btn"))
    fireEvent.click(screen.getByTestId("dismantling-add-memory-btn"))
    expect(savedSnapshots).toHaveLength(0)

    // 从空白库直接提取分析 Markdown → 自动新建首个拆文项目（默认标题）
    fireEvent.change(screen.getByTestId("dismantling-markdown-input"), {
      target: { value: "## 可复用结构记忆\n- 开篇三章制造压迫感\n- 章节末尾抛悬念钩子" },
    })
    fireEvent.click(screen.getByTestId("dismantling-extract-markdown-btn"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).toContain("开篇三章制造压迫感")

    // 导入原始章节文本（自定义标题），覆盖多项目分支与 chapters.length
    fireEvent.change(screen.getByTestId("dismantling-project-title-input"), { target: { value: "样本B" } })
    fireEvent.change(screen.getByTestId("dismantling-source-text-input"), {
      target: { value: "第一章 启程\n正文一。\n\n第二章 转折\n正文二。" },
    })
    fireEvent.click(screen.getByTestId("dismantling-import-text-btn"))
    expect(screen.getByText(/样本B · 已分章导入 2 章/)).toBeTruthy()

    // 在第二本拆文下再用 Markdown 提取 + 默认标题导入第三本（无标题时回退 defaultTitle）
    fireEvent.change(screen.getByTestId("dismantling-markdown-input"), {
      target: { value: "## 可复用结构记忆\n- 双线交汇在第十章" },
    })
    fireEvent.click(screen.getByTestId("dismantling-extract-markdown-btn"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).toContain("双线交汇在第十章")

    // 再次从空标题导入文本以覆盖 defaultTitle 回退（不与已有默认标题冲突，自动追加序号并保留选中）
    fireEvent.change(screen.getByTestId("dismantling-source-text-input"), {
      target: { value: "第一章 样本C\n内容。" },
    })
    fireEvent.click(screen.getByTestId("dismantling-import-text-btn"))
    const afterDefaultCollision = savedSnapshots[savedSnapshots.length - 1]!
    expect(afterDefaultCollision.projects.map((p) => p.title)).toEqual([
      "离线拆文结构",
      "样本B",
      "离线拆文结构 (2)",
    ])
    expect(afterDefaultCollision.selectedProjectId).toBe(afterDefaultCollision.projects[2]!.id)

    // 切回样本B 并添加/去重/编辑/取消/删除结构条目
    const sampleB = savedSnapshots[savedSnapshots.length - 1]!.projects[1]!
    fireEvent.click(screen.getByTestId(`dismantling-project-${sampleB.id}`))
    fireEvent.change(screen.getByTestId("dismantling-memory-input"), { target: { value: "双线交汇在第十章" } })
    fireEvent.click(screen.getByTestId("dismantling-add-memory-btn"))
    fireEvent.change(screen.getByTestId("dismantling-memory-input"), { target: { value: "二次反转留余韵" } })
    fireEvent.click(screen.getByTestId("dismantling-add-memory-btn"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).toContain("二次反转留余韵")

    // 编辑取消分支 + 空白保存不生效 + 有效编辑保存（idx === editingIndex 真/假两臂）
    fireEvent.click(screen.getByTestId("dismantling-edit-memory-0"))
    fireEvent.click(screen.getByTestId("dismantling-cancel-edit-btn"))
    fireEvent.click(screen.getByTestId("dismantling-edit-memory-0"))
    fireEvent.change(screen.getByTestId("dismantling-edit-memory-input"), { target: { value: "   " } })
    fireEvent.click(screen.getByTestId("dismantling-save-memory-btn"))
    fireEvent.change(screen.getByTestId("dismantling-edit-memory-input"), { target: { value: "双线交汇（修订版）" } })
    fireEvent.click(screen.getByTestId("dismantling-save-memory-btn"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).toContain("双线交汇（修订版）")

    // 切换 useInChat 关闭与开启（同时触发 preview 关闭和另一本样本A仍开启）
    fireEvent.click(screen.getByTestId("dismantling-use-in-chat-toggle"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).not.toContain("二次反转留余韵")
    fireEvent.click(screen.getByTestId("dismantling-use-in-chat-toggle"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).toContain("二次反转留余韵")

    // 删除单条结构记忆
    fireEvent.click(screen.getByTestId("dismantling-delete-memory-1"))
    expect(screen.getByTestId("dismantling-directive-preview").textContent).not.toContain("二次反转留余韵")

    // 删除非当前项目 & 删除当前项目（覆盖 selectedProjectId === projectId 真/假分支）
    const latest = savedSnapshots[savedSnapshots.length - 1]!
    const nonSelected = latest.projects.find((p) => p.id !== latest.selectedProjectId)!
    fireEvent.click(screen.getByTestId(`dismantling-delete-project-${nonSelected.id}`))
    fireEvent.click(screen.getByTestId(`dismantling-delete-project-${latest.selectedProjectId!}`))
  })

  it("重复默认标题或同归一化标题连续导入时分配递增后缀且不丢弃新项目", () => {
    function ControlledHarness() {
      const [dismantlingLibrary, setDismantlingLibrary] = useState<DismantlingLibrary>({
        version: 1,
        projects: [],
        selectedProjectId: null,
      })
      return (
        <BookAnalysisLibraryLayout
          state={{ books: [], enabledStyle: null, bindings: [] }}
          selectedBookId={null}
          selectedCharacterId={null}
          extractingStyle={false}
          extractingCharacters={false}
          addingToSoul={false}
          dismantlingLibrary={dismantlingLibrary}
          dismantlingProjectOpen={true}
          onSelectBook={vi.fn()}
          onSelectCharacter={vi.fn()}
          onImportNovel={vi.fn()}
          onExtractStyle={vi.fn()}
          onToggleStyle={vi.fn()}
          onAddSelectedSkillsToSoul={vi.fn()}
          onReextractCharacters={vi.fn()}
          onDeleteBook={vi.fn()}
          onSaveDismantlingLibrary={(next) => setDismantlingLibrary(next)}
        />
      )
    }

    render(<ControlledHarness />)

    for (const body of ["第一章 首次\n内容甲。", "第一章 二次\n内容乙。", "第一章 三次\n内容丙。"]) {
      fireEvent.change(screen.getByTestId("dismantling-source-text-input"), { target: { value: body } })
      fireEvent.click(screen.getByTestId("dismantling-import-text-btn"))
    }
    expect(screen.getByText(/离线拆文结构 \(3\) · 已分章导入 1 章/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "离线拆文结构" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "离线拆文结构 (2)" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "离线拆文结构 (3)" })).toBeTruthy()

    // 显式输入同名扩展名（如 "离线拆文结构.txt"）也能自动分配独立后缀而不被去重吞掉
    fireEvent.change(screen.getByTestId("dismantling-project-title-input"), {
      target: { value: "离线拆文结构.txt" },
    })
    fireEvent.change(screen.getByTestId("dismantling-source-text-input"), {
      target: { value: "第一章 扩展名冲突\n内容丁。" },
    })
    fireEvent.click(screen.getByTestId("dismantling-import-text-btn"))
    expect(screen.getByRole("button", { name: "离线拆文结构.txt (2)" })).toBeTruthy()
  })
})
