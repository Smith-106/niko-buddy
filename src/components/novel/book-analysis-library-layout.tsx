import { useState } from "react"
import { Library, Plus, RefreshCw, Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { DISMANTLING_DIRECTIVE_MAX_CHARS, buildEnabledDismantlingDirective, extractStructureMemoryFromAnalysis, normalizeDismantlingLibrary, normalizeDismantlingProjectTitle, splitDismantlingTextIntoChapters } from "@/lib/novel/character"
import type { BookAnalysisLibraryState, DismantlingLibrary, DismantlingProject } from "@/lib/novel/character"
import { BookAnalysisActiveContext } from "./book-analysis-active-context"
import { BookAnalysisBookshelfSwitcher } from "./book-analysis-bookshelf-switcher"
import { BookAnalysisCharacterPanel } from "./book-analysis-character-panel"
import { BookAnalysisStyleCard } from "./book-analysis-style-card"
import { BookAnalysisVisualOverview } from "./book-analysis-visual-charts"
import { useTranslation } from "react-i18next"

const EMPTY_DISMANTLING_LIBRARY: DismantlingLibrary = {
  version: 1,
  projects: [],
  selectedProjectId: null,
}

function mergeUniqueEntries(existing: string[], incoming: string[]): string[] {
  const result = [...existing]
  for (const item of incoming) {
    if (!result.includes(item)) {
      result.push(item)
    }
  }
  return result
}

function allocateUniqueDismantlingTitle(
  baseTitle: string,
  existingProjects: readonly DismantlingProject[],
): string {
  const existingKeys = new Set(
    existingProjects.map((item) => normalizeDismantlingProjectTitle(item.title)).filter(Boolean),
  )
  if (!existingKeys.has(normalizeDismantlingProjectTitle(baseTitle))) {
    return baseTitle
  }
  let suffix = 2
  while (existingKeys.has(normalizeDismantlingProjectTitle(`${baseTitle} (${suffix})`))) {
    suffix += 1
  }
  return `${baseTitle} (${suffix})`
}

function allocateUniqueDismantlingId(
  now: number,
  existingProjects: readonly DismantlingProject[],
): string {
  const existingIds = new Set(existingProjects.map((item) => item.id))
  const baseId = `dismantling-${now}`
  if (!existingIds.has(baseId)) return baseId
  let suffix = 2
  while (existingIds.has(`${baseId}-${suffix}`)) {
    suffix += 1
  }
  return `${baseId}-${suffix}`
}

interface BookAnalysisDismantlingPanelProps {
  library: DismantlingLibrary
  projectOpen: boolean
  onSaveLibrary?: (next: DismantlingLibrary) => Promise<void> | void
}

function BookAnalysisDismantlingPanel({
  library,
  projectOpen,
  onSaveLibrary,
}: BookAnalysisDismantlingPanelProps) {
  const { t } = useTranslation()
  const [projectTitleInput, setProjectTitleInput] = useState("")
  const [sourceText, setSourceText] = useState("")
  const [analysisMarkdown, setAnalysisMarkdown] = useState("")
  const [memoryInput, setMemoryInput] = useState("")
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editingText, setEditingText] = useState("")

  const activeProject =
    library.projects.find((item) => item.id === library.selectedProjectId) ?? library.projects[0]
  const directivePreview = buildEnabledDismantlingDirective(library, DISMANTLING_DIRECTIVE_MAX_CHARS)

  const persistLibrary = (next: DismantlingLibrary) => {
    if (!onSaveLibrary) return
    void onSaveLibrary(normalizeDismantlingLibrary(next))
  }

  const updateProjectOrCreate = (
    updater: (project: DismantlingProject) => DismantlingProject,
  ) => {
    const now = Date.now()
    if (activeProject) {
      const updated = updater({ ...activeProject, updatedAt: now })
      persistLibrary({
        ...library,
        projects: library.projects.map((item) => (item.id === updated.id ? updated : item)),
        selectedProjectId: updated.id,
      })
      return
    }
    const created = updater({
      id: `dismantling-${now}`,
      title: projectTitleInput.trim() || t("bookAnalysis.dismantling.defaultTitle"),
      createdAt: now,
      updatedAt: now,
      chapters: [],
      analyses: [],
      structureMemory: [],
      useInChat: true,
    })
    persistLibrary({
      ...library,
      projects: [...library.projects, created],
      selectedProjectId: created.id,
    })
  }

  const updateExistingProject = (
    target: DismantlingProject,
    updater: (project: DismantlingProject) => DismantlingProject,
  ) => {
    const updated = updater({ ...target, updatedAt: Date.now() })
    persistLibrary({
      ...library,
      projects: library.projects.map((item) => (item.id === target.id ? updated : item)),
      selectedProjectId: target.id,
    })
  }

  const handleImportText = () => {
    const chapters = splitDismantlingTextIntoChapters(sourceText)
    if (chapters.length === 0) return
    const now = Date.now()
    const baseTitle = projectTitleInput.trim() || t("bookAnalysis.dismantling.defaultTitle")
    const nextProject: DismantlingProject = {
      id: allocateUniqueDismantlingId(now, library.projects),
      title: allocateUniqueDismantlingTitle(baseTitle, library.projects),
      createdAt: now,
      updatedAt: now,
      chapters,
      analyses: [],
      structureMemory: [],
      useInChat: true,
    }
    persistLibrary({
      ...library,
      projects: [...library.projects, nextProject],
      selectedProjectId: nextProject.id,
    })
    setSourceText("")
    setProjectTitleInput("")
    setEditingIndex(null)
  }

  const handleExtractFromMarkdown = () => {
    const extracted = extractStructureMemoryFromAnalysis(analysisMarkdown)
    if (extracted.length === 0) return
    const now = Date.now()
    updateProjectOrCreate((project) => ({
      ...project,
      analyses: [
        ...project.analyses,
        {
          id: `analysis-${now}`,
          chapterIds: project.chapters.map((chapter) => chapter.id),
          title: project.title,
          createdAt: now,
          markdown: analysisMarkdown,
          structureMemory: extracted,
        },
      ],
      structureMemory: mergeUniqueEntries(project.structureMemory, extracted),
    }))
    setAnalysisMarkdown("")
  }

  const handleAddMemory = () => {
    const entry = memoryInput.trim()
    if (!entry) return
    updateProjectOrCreate((project) => ({
      ...project,
      structureMemory: mergeUniqueEntries(project.structureMemory, [entry]),
    }))
    setMemoryInput("")
  }

  const handleSaveMemoryEdit = (target: DismantlingProject) => {
    const nextText = editingText.trim()
    if (!nextText) return
    updateExistingProject(target, (project) => ({
      ...project,
      structureMemory: project.structureMemory.map((item, idx) => (idx === editingIndex ? nextText : item)),
    }))
    setEditingIndex(null)
    setEditingText("")
  }

  const handleDeleteProject = (projectId: string) => {
    persistLibrary({
      ...library,
      projects: library.projects.filter((item) => item.id !== projectId),
      selectedProjectId: library.selectedProjectId === projectId ? null : library.selectedProjectId,
    })
    setEditingIndex(null)
  }

  return (
    <section
      data-testid="book-analysis-dismantling-panel"
      className="space-y-4 rounded-lg border bg-card p-4 text-left"
    >
      <div>
        <h4 className="text-sm font-semibold">{t("bookAnalysis.dismantling.title")}</h4>
        <p className="mt-1 text-xs text-muted-foreground">{t("bookAnalysis.dismantling.subtitle")}</p>
      </div>

      {!projectOpen ? (
        <p data-testid="dismantling-no-project-hint" className="text-xs text-muted-foreground">
          {t("bookAnalysis.dismantling.noProjectHint")}
        </p>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="dismantling-project-title" className="block text-xs font-medium">
                {t("bookAnalysis.dismantling.projectTitleLabel")}
              </label>
              <input
                id="dismantling-project-title"
                data-testid="dismantling-project-title-input"
                type="text"
                value={projectTitleInput}
                onChange={(e) => setProjectTitleInput(e.target.value)}
                placeholder={t("bookAnalysis.dismantling.projectTitlePlaceholder")}
                className="w-full rounded-md border bg-background px-3 py-1.5 text-xs"
              />
              <label htmlFor="dismantling-source-text" className="block text-xs font-medium">
                {t("bookAnalysis.dismantling.sourceTextLabel")}
              </label>
              <textarea
                id="dismantling-source-text"
                data-testid="dismantling-source-text-input"
                value={sourceText}
                onChange={(e) => setSourceText(e.target.value)}
                placeholder={t("bookAnalysis.dismantling.sourceTextPlaceholder")}
                className="min-h-[84px] w-full rounded-md border bg-background px-3 py-2 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="dismantling-import-text-btn"
                onClick={handleImportText}
              >
                {t("bookAnalysis.dismantling.importTextButton")}
              </Button>
            </div>

            <div className="space-y-2">
              <label htmlFor="dismantling-analysis-markdown" className="block text-xs font-medium">
                {t("bookAnalysis.dismantling.analysisMarkdownLabel")}
              </label>
              <textarea
                id="dismantling-analysis-markdown"
                data-testid="dismantling-markdown-input"
                value={analysisMarkdown}
                onChange={(e) => setAnalysisMarkdown(e.target.value)}
                placeholder={t("bookAnalysis.dismantling.analysisMarkdownPlaceholder")}
                className="min-h-[84px] w-full rounded-md border bg-background px-3 py-2 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="dismantling-extract-markdown-btn"
                onClick={handleExtractFromMarkdown}
              >
                {t("bookAnalysis.dismantling.extractFromMarkdownButton")}
              </Button>
            </div>
          </div>

          {library.projects.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {library.projects.map((project) => (
                <div key={project.id} className="inline-flex items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant={activeProject?.id === project.id ? "default" : "outline"}
                    data-testid={`dismantling-project-${project.id}`}
                    onClick={() => {
                      setEditingIndex(null)
                      persistLibrary({ ...library, selectedProjectId: project.id })
                    }}
                  >
                    {project.title}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid={`dismantling-delete-project-${project.id}`}
                    onClick={() => handleDeleteProject(project.id)}
                  >
                    {t("bookAnalysis.dismantling.deleteProjectButton")}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <div className="space-y-2">
            <label htmlFor="dismantling-memory-input" className="block text-xs font-medium">
              {t("bookAnalysis.dismantling.memoryInputLabel")}
            </label>
            <div className="flex gap-2">
              <input
                id="dismantling-memory-input"
                data-testid="dismantling-memory-input"
                type="text"
                value={memoryInput}
                onChange={(e) => setMemoryInput(e.target.value)}
                placeholder={t("bookAnalysis.dismantling.memoryInputPlaceholder")}
                className="flex-1 rounded-md border bg-background px-3 py-1.5 text-xs"
              />
              <Button
                type="button"
                size="sm"
                data-testid="dismantling-add-memory-btn"
                onClick={handleAddMemory}
              >
                {t("bookAnalysis.dismantling.addMemoryButton")}
              </Button>
            </div>
          </div>

          {activeProject ? (
            <div className="space-y-3 rounded-md border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium">
                  {activeProject.title} · {t("bookAnalysis.dismantling.importedChaptersCount", { count: activeProject.chapters.length })}
                </span>
                <label className="inline-flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    data-testid="dismantling-use-in-chat-toggle"
                    checked={Boolean(activeProject.useInChat)}
                    onChange={() =>
                      updateExistingProject(activeProject, (project) => ({
                        ...project,
                        useInChat: !project.useInChat,
                      }))
                    }
                  />
                  <span>{t("bookAnalysis.dismantling.useInChatLabel")}</span>
                </label>
              </div>

              {activeProject.structureMemory.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("bookAnalysis.dismantling.emptyMemories")}</p>
              ) : (
                <ul className="space-y-1.5">
                  {activeProject.structureMemory.map((entry, idx) => (
                    <li key={`${activeProject.id}-mem-${idx}`} className="flex items-center gap-2 text-xs">
                      {editingIndex === idx ? (
                        <>
                          <input
                            data-testid="dismantling-edit-memory-input"
                            type="text"
                            value={editingText}
                            onChange={(e) => setEditingText(e.target.value)}
                            className="flex-1 rounded border bg-background px-2 py-1 text-xs"
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="dismantling-save-memory-btn"
                            onClick={() => handleSaveMemoryEdit(activeProject)}
                          >
                            {t("bookAnalysis.dismantling.saveMemoryButton")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid="dismantling-cancel-edit-btn"
                            onClick={() => {
                              setEditingIndex(null)
                              setEditingText("")
                            }}
                          >
                            {t("bookAnalysis.dismantling.cancelEditButton")}
                          </Button>
                        </>
                      ) : (
                        <>
                          <span className="flex-1">{entry}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid={`dismantling-edit-memory-${idx}`}
                            onClick={() => {
                              setEditingIndex(idx)
                              setEditingText(entry)
                            }}
                          >
                            {t("bookAnalysis.dismantling.editMemoryButton")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid={`dismantling-delete-memory-${idx}`}
                            onClick={() =>
                              updateExistingProject(activeProject, (project) => ({
                                ...project,
                                structureMemory: project.structureMemory.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            {t("bookAnalysis.dismantling.deleteMemoryButton")}
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t("bookAnalysis.dismantling.emptyProjects")}</p>
          )}

          <div className="space-y-1">
            <div className="text-xs font-medium">
              {t("bookAnalysis.dismantling.directivePreviewLabel", {
                count: directivePreview.length,
                max: DISMANTLING_DIRECTIVE_MAX_CHARS,
              })}
            </div>
            <pre
              data-testid="dismantling-directive-preview"
              className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground"
            >
              {directivePreview || t("bookAnalysis.dismantling.directivePreviewEmpty")}
            </pre>
          </div>
        </div>
      )}
    </section>
  )
}

interface BookAnalysisLibraryLayoutProps {
  state: BookAnalysisLibraryState
  selectedBookId: string | null
  selectedCharacterId: string | null
  extractingStyle: boolean
  extractingCharacters: boolean
  addingToSoul: boolean
  bindingCharacter?: boolean
  bindableCharacters?: readonly string[]
  dismantlingLibrary?: DismantlingLibrary
  dismantlingProjectOpen?: boolean
  onSelectBook: (bookId: string) => void
  onSelectCharacter: (characterId: string) => void
  onImportNovel: () => void
  onExtractStyle: () => void
  onToggleStyle: () => void
  onAddSelectedSkillsToSoul: (skillId: string) => void
  onBindCharacter?: (characterId: string, targetCharacterName?: string) => void
  onReextractCharacters: () => void
  onDeleteBook: (bookId: string) => void
  onSaveDismantlingLibrary?: (next: DismantlingLibrary) => Promise<void> | void
}

export function BookAnalysisLibraryLayout({
  state,
  selectedBookId,
  selectedCharacterId,
  extractingStyle,
  extractingCharacters,
  addingToSoul,
  bindingCharacter = false,
  bindableCharacters,
  dismantlingLibrary = EMPTY_DISMANTLING_LIBRARY,
  dismantlingProjectOpen = true,
  onSelectBook,
  onSelectCharacter,
  onImportNovel,
  onExtractStyle,
  onToggleStyle,
  onAddSelectedSkillsToSoul,
  onBindCharacter,
  onReextractCharacters,
  onDeleteBook,
  onSaveDismantlingLibrary,
}: BookAnalysisLibraryLayoutProps) {
  const { t } = useTranslation()
  const [bookshelfOpen, setBookshelfOpen] = useState(false)
  const selectedBook = state.books.find((book) => book.id === selectedBookId) ?? state.books[0] ?? null
  const selectedBookTitleKey = selectedBook ? normalizeDismantlingProjectTitle(selectedBook.metadata.title) : ""
  const activeDismantlingProject =
    (selectedBookTitleKey
      ? dismantlingLibrary.projects.find(
          (item) => normalizeDismantlingProjectTitle(item.title) === selectedBookTitleKey,
        )
      : undefined) ??
    dismantlingLibrary.projects.find((item) => item.id === dismantlingLibrary.selectedProjectId) ??
    dismantlingLibrary.projects[0] ??
    null

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-muted/20 lg:flex-row">
      <div role="region" aria-label="拆文库" className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-background px-5 py-3">
          <div>
            <h1 className="text-xl font-semibold">拆文库</h1>
            <p className="mt-1 text-xs text-muted-foreground">{t("bookAnalysis.libraryManageHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={bookshelfOpen ? "secondary" : "outline"}
              size="sm"
              onClick={() => setBookshelfOpen((open) => !open)}
              aria-expanded={bookshelfOpen}
              data-testid="book-analysis-toggle-bookshelf"
            >
              <Library className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {t("bookAnalysis.bookshelfToggle", { count: state.books.length })}
            </Button>
            {selectedBook && (
              <>
                <Button variant="outline" size="sm" onClick={onReextractCharacters} disabled={extractingCharacters}>
                  <Users className="mr-1.5 h-3.5 w-3.5" />
                  {extractingCharacters ? "提取中..." : "重新提取角色"}
                </Button>
                <Button variant="outline" size="sm" onClick={onExtractStyle} disabled={extractingStyle}>
                  <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${extractingStyle ? "animate-spin" : ""}`} />
                  {extractingStyle ? "提取中..." : "重新提取文风"}
                </Button>
              </>
            )}
            <Button variant={selectedBook ? "default" : "outline"} onClick={onImportNovel}>
              <Plus className="mr-2 h-4 w-4" />
              导入小说
            </Button>
          </div>
        </header>
        {bookshelfOpen ? (
          <BookAnalysisBookshelfSwitcher
            books={state.books}
            selectedBookId={selectedBook?.id ?? null}
            onSelectBook={(bookId) => {
              onSelectBook(bookId)
              setBookshelfOpen(false)
            }}
            onDeleteBook={onDeleteBook}
            onImportNovel={onImportNovel}
            onClose={() => setBookshelfOpen(false)}
          />
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
          {selectedBook ? (
            <>
              <div>
                <h3 className="text-lg font-semibold">{selectedBook.metadata.title}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {selectedBook.metadata.totalChapters} 章 · {selectedBook.metadata.totalWords.toLocaleString()} 字
                </p>
              </div>
              <BookAnalysisStyleCard
                book={selectedBook}
                extracting={extractingStyle}
                onExtractStyle={onExtractStyle}
                onToggleStyle={onToggleStyle}
              />
              <BookAnalysisVisualOverview
                characters={selectedBook.characters}
                dismantlingChapters={activeDismantlingProject?.chapters}
                dismantlingProjectTitle={activeDismantlingProject?.title}
                selectedCharacterId={selectedCharacterId}
                onSelectCharacter={onSelectCharacter}
              />
              <BookAnalysisCharacterPanel
                book={selectedBook}
                selectedCharacterId={selectedCharacterId}
                addingToSoul={addingToSoul}
                bindingCharacter={bindingCharacter}
                bindableCharacters={bindableCharacters}
                onSelectCharacter={onSelectCharacter}
                onAddSelectedSkillsToSoul={onAddSelectedSkillsToSoul}
                onBindCharacter={onBindCharacter}
              />
            </>
          ) : (
            <EditorialEmptyState
              className="min-h-[280px] flex-1"
              icon={<Library className="h-5 w-5" />}
              title={t("bookAnalysis.noWorks")}
              description={t("bookAnalysis.noWorksHint")}
              primaryAction={{
                label: t("bookAnalysis.importNovel"),
                onClick: onImportNovel,
                icon: <Plus className="h-4 w-4" />,
              }}
            />
          )}
          <BookAnalysisDismantlingPanel
            library={dismantlingLibrary}
            projectOpen={dismantlingProjectOpen}
            onSaveLibrary={onSaveDismantlingLibrary}
          />
        </div>
      </div>
      <BookAnalysisActiveContext enabledStyle={state.enabledStyle} bindings={state.bindings} />
    </div>
  )
}
