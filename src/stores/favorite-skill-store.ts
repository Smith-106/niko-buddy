import { create } from "zustand"
import i18n from "@/i18n"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { loadDeAiSkillConfig, saveDeAiSkillConfig, BUILT_IN_DE_AI_SKILLS } from "@/lib/novel/de-ai"
import { loadUserSkillConfig, saveUserSkillConfig, loadLinkedSkillContent, DEFAULT_SKILL_PRIORITY, loadFavorites, saveFavorites, buildWritingSnapshot, buildDeAiSnapshot } from "@/lib/novel/skills"
import type { DeAiSkill } from "@/lib/novel/de-ai"
import type { UserSkill, SkillCategory, FavoriteSkillEntry, FavoriteSkillLibrary, FavoriteSkillConfig, FavoriteSkillSnapshot, FavoriteSkillSource } from "@/lib/novel/skills"

interface ToggleFavoriteParams {
  library: FavoriteSkillLibrary
  skill: UserSkill | DeAiSkill
  originProjectPath?: string
  writingCategories?: SkillCategory[]
}

interface FavoriteSkillState {
  favorites: FavoriteSkillEntry[]
  currentProjectPath: string
  attemptedProjectPath: string
  loaded: boolean
  loading: boolean
  loadError: string | null

  load: (projectPath: string) => Promise<void>
  toggleFavorite: (params: ToggleFavoriteParams) => Promise<void>
  removeFavorite: (favoriteId: string) => Promise<void>
  isFavorited: (library: FavoriteSkillLibrary, skillId: string) => boolean
  copyToCurrentProject: (favoriteId: string) => Promise<{
    ok: boolean
    reason?: "duplicate-name" | "write-failed" | "empty-content" | "no-project"
  }>
}

let activeLoadToken = 0

function isActiveProjectPath(targetPath: string): boolean {
  if (!targetPath) return false
  const current = useWikiStore.getState().project
  if (!current?.path) return false
  return normalizePath(current.path) === normalizePath(targetPath)
}

function isCapturedProjectStillActive(capturedWikiPath: string, capturedStorePath: string): boolean {
  const currentWikiPath = useWikiStore.getState().project?.path ?? ""
  const currentStorePath = useFavoriteSkillStore.getState().currentProjectPath
  if (capturedWikiPath) {
    if (!currentWikiPath || normalizePath(currentWikiPath) !== normalizePath(capturedWikiPath)) {
      return false
    }
  }
  if (capturedStorePath) {
    if (!currentStorePath || normalizePath(currentStorePath) !== normalizePath(capturedStorePath)) {
      return false
    }
  }
  return true
}

function removeFavoriteEntry(
  favorites: readonly FavoriteSkillEntry[],
  favoriteId: string,
): { removedIndex: number; removedEntry: FavoriteSkillEntry; nextFavorites: FavoriteSkillEntry[] } | null {
  const removedIndex = favorites.findIndex((f) => f.favoriteId === favoriteId)
  if (removedIndex < 0) return null
  return {
    removedIndex,
    removedEntry: favorites[removedIndex],
    nextFavorites: favorites.filter((f) => f.favoriteId !== favoriteId),
  }
}

function restoreRemovedFavoriteEntry(
  favorites: readonly FavoriteSkillEntry[],
  removedEntry: FavoriteSkillEntry,
  removedIndex: number,
): FavoriteSkillEntry[] {
  if (favorites.some((f) => f.favoriteId === removedEntry.favoriteId)) {
    return favorites as FavoriteSkillEntry[]
  }
  const restored = [...favorites]
  restored.splice(Math.min(removedIndex, restored.length), 0, removedEntry)
  return restored
}

export const useFavoriteSkillStore = create<FavoriteSkillState>((set, get) => ({
  favorites: [],
  currentProjectPath: "",
  attemptedProjectPath: "",
  loaded: false,
  loading: false,
  loadError: null,

  load: async (projectPath) => {
    const token = ++activeLoadToken
    if (!isActiveProjectPath(projectPath)) {
      return
    }
    const prevProjectPath = get().currentProjectPath
    const isDifferentProject =
      prevProjectPath !== projectPath &&
      (!prevProjectPath || !projectPath || normalizePath(projectPath) !== normalizePath(prevProjectPath))
    if (isDifferentProject) {
      set({
        favorites: [],
        currentProjectPath: "",
        loaded: false,
        loading: true,
        loadError: null,
        attemptedProjectPath: projectPath,
      })
    } else {
      set({ loading: true, loadError: null, attemptedProjectPath: projectPath })
    }
    try {
      // G7 (39 号修复): 收藏分轨后读路径必须传 projectPath，否则项目收藏能写不能读
      const config = await loadFavorites(projectPath)
      // v5 R4：守卫必须用 normalizePath，与 App.tsx isCurrentProject 一致
      if (token !== activeLoadToken || !isActiveProjectPath(projectPath)) return
      set({ favorites: config.favorites, currentProjectPath: projectPath, loaded: true, loadError: null })
    } catch (err) {
      if (token !== activeLoadToken || !isActiveProjectPath(projectPath)) return
      set({ loadError: toErrorMessage(err) })
      toast.error(i18n.t("stores.favoriteSkill.loadFailed"))
    } finally {
      if (token === activeLoadToken && isActiveProjectPath(projectPath)) {
        set({ loading: false })
      }
    }
  },

  toggleFavorite: async ({ library, skill, originProjectPath, writingCategories }) => {
    const capturedStorePath = get().currentProjectPath
    const capturedWikiPath = useWikiStore.getState().project?.path ?? ""

    // 1. 固化 content + v4 R3：内置去AI味整体替换为原版对象
    let content = skill.content
    let effectiveSkill: UserSkill | DeAiSkill = skill

    try {
      if (library === "writing" && skill.source === "linked") {
        // writing 链接技能需读取真实文件内容（文件可能被删/移动，需捕获异常）
        content = await loadLinkedSkillContent(skill as UserSkill)
      }
    } catch (err) {
      console.error("[favorite] failed to read linked skill content:", err)
      if (isCapturedProjectStillActive(capturedWikiPath, capturedStorePath)) {
        toast.error(i18n.t("stores.favoriteSkill.readLinkedFailed"))
      }
      return
    }

    if (!isCapturedProjectStillActive(capturedWikiPath, capturedStorePath)) {
      return
    }

    if (library === "de-ai" && skill.source === "built-in") {
      // v4 R3：name/description/content/templateId 全部用 BUILT_IN_DE_AI_SKILLS 原版
      const original = BUILT_IN_DE_AI_SKILLS.find((s) => s.id === skill.id)
      if (original) {
        effectiveSkill = original
        content = original.content
      }
    }

    // 2. v5 N11：用 if 分支结构 + 必要的 as 断言（library 与 skill 是独立参数，TS 无法自动窄化）
    let snapshot: FavoriteSkillSnapshot
    if (library === "writing") {
      snapshot = buildWritingSnapshot(effectiveSkill as UserSkill, content, writingCategories ?? [])
    } else {
      snapshot = buildDeAiSnapshot(effectiveSkill as DeAiSkill, content)
    }

    // 3. 构造 entry
    const entry: FavoriteSkillEntry = {
      favoriteId: crypto.randomUUID(),
      library,
      skillId: skill.id,
      originProjectPath: skill.source === "built-in" ? "" : (originProjectPath || capturedStorePath),
      source: skill.source as FavoriteSkillSource,
      snapshot,
      favoritedAt: Date.now(),
    }

    // 4. 三元组查重：已存在则移除（toggle），否则添加
    const existingIndex = get().favorites.findIndex(
      (f) =>
        f.library === entry.library &&
        f.skillId === entry.skillId &&
        f.originProjectPath === entry.originProjectPath,
    )

    let nextFavorites: FavoriteSkillEntry[]
    let toastMessage: string
    if (existingIndex >= 0) {
      nextFavorites = [...get().favorites]
      nextFavorites.splice(existingIndex, 1)
      toastMessage = i18n.t("stores.favoriteSkill.unfavorited", { name: entry.snapshot.name })
    } else {
      nextFavorites = [...get().favorites, entry]
      toastMessage = i18n.t("stores.favoriteSkill.favorited", { name: entry.snapshot.name })
    }

    // 5. 乐观更新 + 异步写 web-store（串行化）
    const previousFavorites = get().favorites
    set({ favorites: nextFavorites })
    try {
      const config: FavoriteSkillConfig = { version: 1, favorites: nextFavorites }
      await saveFavorites(config, capturedStorePath)
      if (!isCapturedProjectStillActive(capturedWikiPath, capturedStorePath)) return
      toast.success(toastMessage)
    } catch (err) {
      console.error("[favorite] failed to save favorites:", err)
      if (!isCapturedProjectStillActive(capturedWikiPath, capturedStorePath)) return
      set({ favorites: previousFavorites })
      toast.error(i18n.t("stores.favoriteSkill.saveFailed"))
    }
  },

  removeFavorite: async (favoriteId) => {
    const capturedStorePath = get().currentProjectPath
    const capturedWikiPath = useWikiStore.getState().project?.path ?? ""
    const removal = removeFavoriteEntry(get().favorites, favoriteId)
    if (!removal) return
    set({ favorites: removal.nextFavorites })
    try {
      await saveFavorites({ version: 1, favorites: removal.nextFavorites }, capturedStorePath)
    } catch (err) {
      console.error("[favorite] failed to remove favorite:", err)
      if (!isCapturedProjectStillActive(capturedWikiPath, capturedStorePath)) return
      set((state) => ({ favorites: restoreRemovedFavoriteEntry(state.favorites, removal.removedEntry, removal.removedIndex) }))
      toast.error(i18n.t("stores.favoriteSkill.deleteFailed"))
    }
  },

  // v5 N1：isFavorited 只需 2 参数（id 命名空间已隔离）
  isFavorited: (library, skillId) => {
    return get().favorites.some((f) => f.library === library && f.skillId === skillId)
  },

  copyToCurrentProject: async (favoriteId) => {
    const { favorites, currentProjectPath } = get()
    const entry = favorites.find((f) => f.favoriteId === favoriteId)
    if (!entry) return { ok: false }

    // v5 N9/N13：currentProjectPath 空检查（防御性编程）
    if (!currentProjectPath) {
      toast.error(i18n.t("stores.favoriteSkill.openProjectFirst"))
      return { ok: false, reason: "no-project" }
    }

    // v4 R1/R2/R6：content 非空检查，防止复制后被 normalize 静默丢弃
    if (!entry.snapshot.content.trim()) {
      toast.error(i18n.t("stores.favoriteSkill.emptyContent"))
      return { ok: false, reason: "empty-content" }
    }

    const now = Date.now()

    // v5 N14：整个写入逻辑用 try/catch 包裹，写失败返回 write-failed
    try {
      if (entry.library === "writing") {
        const config = await loadUserSkillConfig(currentProjectPath)
        if (config.skills.some((s) => s.name === entry.snapshot.name)) {
          return { ok: false, reason: "duplicate-name" }
        }
        const matchedCategoryId = entry.snapshot.categoryId && config.categories.some((c) => c.id === entry.snapshot.categoryId)
          ? entry.snapshot.categoryId
          : (entry.snapshot.category
              ? (config.categories.find((c) => c.name === entry.snapshot.category)?.id ?? "")
              : "")
        const newSkill: UserSkill = {
          id: `skill:${now}`,
          name: entry.snapshot.name,
          description: entry.snapshot.description,
          content: entry.snapshot.content,
          kind: entry.snapshot.kind,
          stages: entry.snapshot.stages,
          modes: entry.snapshot.modes,
          source: "uploaded",
          priority: typeof entry.snapshot.priority === "number" ? entry.snapshot.priority : DEFAULT_SKILL_PRIORITY,
          tags: Array.isArray(entry.snapshot.tags) ? [...entry.snapshot.tags] : [],
          categoryId: matchedCategoryId,
        }
        await saveUserSkillConfig(currentProjectPath, {
          ...config,
          skills: [...config.skills, newSkill],
        })
      } else {
        const config = await loadDeAiSkillConfig(currentProjectPath)
        if (config.projectSkills.some((s) => s.name === entry.snapshot.name)) {
          return { ok: false, reason: "duplicate-name" }
        }
        const newSkill: DeAiSkill = {
          id: `project:${now}`,
          name: entry.snapshot.name,
          description: entry.snapshot.description,
          content: entry.snapshot.content,
          source: "project",
          templateId: entry.snapshot.templateId || "custom",
          createdAt: now,
          updatedAt: now,
        }
        await saveDeAiSkillConfig(currentProjectPath, {
          ...config,
          projectSkills: [...config.projectSkills, newSkill],
        })
      }
    } catch (err) {
      console.error("[favorite] failed to copy favorite to current project:", err)
      toast.error(i18n.t("stores.favoriteSkill.copyFailed"))
      return { ok: false, reason: "write-failed" }
    }

    useWikiStore.getState().bumpDataVersion()
    toast.info(i18n.t("stores.favoriteSkill.copiedToProject"))
    return { ok: true }
  },
}))

registerProjectResetCallback("stores:favorite-skill", () => {
  activeLoadToken += 1
  useFavoriteSkillStore.setState({
    favorites: [],
    currentProjectPath: "",
    attemptedProjectPath: "",
    loaded: false,
    loading: false,
    loadError: null,
  })
})
