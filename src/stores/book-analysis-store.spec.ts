import { beforeEach, describe, expect, it, vi } from "vitest"
import { isRestartInterruptedError, registerBookAnalysisRetryExecutor, useBookAnalysisStore } from "./book-analysis-store"
import type { RecognizedCharacter, ExtractedCharacter, CharacterSkill, BookStyleProfile, BookAnalysisResult } from "@/lib/novel/character"

describe("book analysis store", () => {
  beforeEach(() => {
    useBookAnalysisStore.setState({
      tasks: [],
      currentTaskId: null,
      selectedResultPath: null,
      currentResult: null,
      showResultViewer: false,
      // 角色识别状态也重置（feature/character-recognition-and-simple-mode）
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
    })
  })

  it("updates book id and chapters without mutating a task object outside zustand", () => {
    const taskId = useBookAnalysisStore.getState().startTask("E:/Novel", {
      sourceType: "file",
      sourcePath: "E:/Books/long.txt",
      selectedChapters: [],
    })

    useBookAnalysisStore.getState().updateTaskBookData(taskId, "book-123", [
      {
        id: "ch-0001",
        title: "第一章 风起",
        order: 1,
        wordCount: 3200,
        path: "E:/Novel/book-analysis/book-123/chapters/ch-0001.md",
      },
    ])

    const task = useBookAnalysisStore.getState().getTask(taskId)
    expect(task?.bookId).toBe("book-123")
    expect(task?.chapters).toHaveLength(1)
    expect(task?.chapters?.[0].title).toBe("第一章 风起")
  })
})

describe("book analysis store 任务生命周期", () => {
  const baseConfig = { sourceType: "file" as const, sourcePath: "E:/Books/long.txt", selectedChapters: [] }

  beforeEach(() => {
    useBookAnalysisStore.setState({
      tasks: [],
      currentTaskId: null,
      selectedResultPath: null,
      currentResult: null,
      showResultViewer: false,
      selectedLibraryBookId: null,
      sidebarRefreshCounter: 0,
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
      recognitionError: undefined,
      pendingRecognitionTaskId: null,
    })
  })

  it("startTask 归一化路径、生成唯一 id、设置 running 状态并置顶", () => {
    const id1 = useBookAnalysisStore.getState().startTask("E:\\Novel\\子目录", baseConfig)
    const id2 = useBookAnalysisStore.getState().startTask("E:/Novel/子目录", baseConfig)
    const tasks = useBookAnalysisStore.getState().tasks
    expect(tasks).toHaveLength(2)
    expect(tasks[0]!.id).toBe(id2) // 最新在前
    expect(id1).toMatch(/^book-analysis-\d+-\d+$/)
    expect(id1).not.toBe(id2)
    // 反斜杠被归一化
    expect(tasks[1]!.projectPath).toBe("E:/Novel/子目录")
    expect(tasks[0]!.status).toBe("running")
    expect(tasks[0]!.progress.stage).toBe("reading_file")
    expect(tasks[0]!.progress.percentage).toBe(0)
    expect(tasks[0]!.bookId).toMatch(/^book-\d+$/)
    expect(tasks[0]!.chapters).toEqual([])
    expect(tasks[0]!.skills).toEqual([])
    expect(useBookAnalysisStore.getState().currentTaskId).toBe(id2)
  })

  it("startTask 可携带 abortController", () => {
    const controller = new AbortController()
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig, controller)
    expect(useBookAnalysisStore.getState().getTask(id)?.abortController).toBe(controller)
  })

  it("updateTaskBookData 带 bookPath 时写入 bookPath", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().updateTaskBookData(id, "book-9", [], "E:/Novel/book-analysis/book-9")
    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.bookPath).toBe("E:/Novel/book-analysis/book-9")
    expect(task.bookId).toBe("book-9")
    expect(task.chapters).toEqual([])
  })

  it("updateTaskProgress 合并 progress 补丁并刷新 updatedAt", async () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    const before = useBookAnalysisStore.getState().getTask(id)!.updatedAt
    await new Promise((r) => setTimeout(r, 2))
    useBookAnalysisStore.getState().updateTaskProgress(id, { stage: "extracting_characters", completed: 30, total: 100 })
    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.progress.stage).toBe("extracting_characters")
    expect(task.progress.completed).toBe(30)
    expect(task.progress.percentage).toBe(0) // 未提供的字段保留
    expect(task.updatedAt).toBeGreaterThanOrEqual(before)
  })

  it("updateTaskMetadata / updateTaskCharacters / updateTaskSkills / updateTaskStyleProfile 写入对应字段", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    const metadata = { title: "长夜书", totalChapters: 10, totalWords: 32000, sourceType: "file" as const, createdAt: 1, updatedAt: 2 }
    const chars: ExtractedCharacter[] = [{ id: "c1", name: "许七安", aliases: [], importance: 90, category: "protagonist", firstAppearance: 0, lastAppearance: 9, appearanceCount: 10, description: "d", personality: "p", speechStyle: "s", relationships: [], keyEvents: [] }]
    const skills: CharacterSkill[] = [{ id: "sk1", characterId: "c1", characterName: "许七安", skillContent: "推理", sourceBook: "长夜书", chapterRange: ["1"], createdAt: 1 }]
    const styleProfile: BookStyleProfile = { schemaVersion: 1, generatedAt: 1, sampledChapterIds: [], narrativeDensity: "高", descriptionWeight: "中", emotionRendering: "低", sentenceStyle: "短句", rhetoricDensity: "低", transitionStyle: "快", narrativeVoice: "第三人称", dialogueStyle: "简洁", thematicHabits: "成长", constitution: "", samples: [] }

    useBookAnalysisStore.getState().updateTaskMetadata(id, metadata)
    useBookAnalysisStore.getState().updateTaskCharacters(id, chars)
    useBookAnalysisStore.getState().updateTaskSkills(id, skills)
    useBookAnalysisStore.getState().updateTaskStyleProfile(id, styleProfile)

    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.metadata?.title).toBe("长夜书")
    expect(task.characters).toHaveLength(1)
    expect(task.skills?.[0]!.skillContent).toBe("推理")
    expect(task.styleProfile?.narrativeDensity).toBe("高")
  })

  it("patchTask 未命中时保持原任务（多任务场景的 else 分支）", () => {
    const id1 = useBookAnalysisStore.getState().startTask("E:/A", baseConfig)
    const id2 = useBookAnalysisStore.getState().startTask("E:/B", baseConfig)
    useBookAnalysisStore.getState().updateTaskMetadata(id1, { title: "T", totalChapters: 1, totalWords: 1, sourceType: "file", createdAt: 1, updatedAt: 1 })
    const t2 = useBookAnalysisStore.getState().getTask(id2)!
    expect(t2.metadata).toBeUndefined() // 未命中不写入
    const t1 = useBookAnalysisStore.getState().getTask(id1)!
    expect(t1.metadata?.title).toBe("T")
  })

  it("pauseTask / resumeTask 切换状态并设置 currentTaskId", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().pauseTask(id)
    expect(useBookAnalysisStore.getState().getTask(id)!.status).toBe("paused")
    useBookAnalysisStore.getState().resumeTask(id)
    expect(useBookAnalysisStore.getState().getTask(id)!.status).toBe("running")
    expect(useBookAnalysisStore.getState().currentTaskId).toBe(id)
  })

  it("cancelTask 中止 abortController、标记 error 并清空 currentTaskId", () => {
    const controller = new AbortController()
    const abortSpy = vi.spyOn(controller, "abort")
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig, controller)
    useBookAnalysisStore.getState().cancelTask(id)
    expect(abortSpy).toHaveBeenCalledTimes(1)
    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.status).toBe("error")
    expect(task.error).toBe("用户取消分析")
    expect(useBookAnalysisStore.getState().currentTaskId).toBeNull()
  })

  it("cancelTask 无 abortController 的任务不抛错", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    expect(() => useBookAnalysisStore.getState().cancelTask(id)).not.toThrow()
    expect(useBookAnalysisStore.getState().getTask(id)!.status).toBe("error")
  })

  it("cancelTask 存在其他任务时仅标记目标任务（map else 分支）", () => {
    const other = useBookAnalysisStore.getState().startTask("E:/Other", baseConfig)
    const target = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().cancelTask(target)
    const tasks = useBookAnalysisStore.getState().tasks
    expect(tasks.find((t) => t.id === target)!.status).toBe("error")
    expect(tasks.find((t) => t.id === other)!.status).toBe("running")
  })

  it("completeTask 标记完成、progress 100%、写入 completedAt 并清空 currentTaskId", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().completeTask(id)
    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.status).toBe("completed")
    expect(task.progress.stage).toBe("completed")
    expect(task.progress.percentage).toBe(100)
    expect(task.completedAt).toBeGreaterThan(0)
    expect(useBookAnalysisStore.getState().currentTaskId).toBeNull()
  })

  it("completeTask 存在其他任务时仅更新目标任务（map else 分支）", () => {
    const other = useBookAnalysisStore.getState().startTask("E:/Other", baseConfig)
    const target = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().completeTask(target)
    const tasks = useBookAnalysisStore.getState().tasks
    expect(tasks.find((t) => t.id === target)!.status).toBe("completed")
    expect(tasks.find((t) => t.id === other)!.status).toBe("running")
  })

  it("errorTask 标记 error + progress stage=error 并清空 currentTaskId", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().errorTask(id, "读取失败")
    const task = useBookAnalysisStore.getState().getTask(id)!
    expect(task.status).toBe("error")
    expect(task.error).toBe("读取失败")
    expect(task.progress.stage).toBe("error")
    expect(useBookAnalysisStore.getState().currentTaskId).toBeNull()
  })

  it("errorTask 存在其他任务时仅标记目标任务（map else 分支）", () => {
    const other = useBookAnalysisStore.getState().startTask("E:/Other", baseConfig)
    const target = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().errorTask(target, "boom")
    const tasks = useBookAnalysisStore.getState().tasks
    expect(tasks.find((t) => t.id === target)!.status).toBe("error")
    expect(tasks.find((t) => t.id === other)!.status).toBe("running")
  })

  it("removeTask 移除任务并清空 currentTaskId（当移除的是当前任务）", () => {
    const id1 = useBookAnalysisStore.getState().startTask("E:/A", baseConfig)
    const id2 = useBookAnalysisStore.getState().startTask("E:/B", baseConfig)
    useBookAnalysisStore.getState().removeTask(id2) // 移除 current
    const s = useBookAnalysisStore.getState()
    expect(s.tasks).toHaveLength(1)
    expect(s.tasks[0]!.id).toBe(id1)
    expect(s.currentTaskId).toBeNull()
  })

  it("removeTask 移除非当前任务时 currentTaskId 不变", () => {
    const id1 = useBookAnalysisStore.getState().startTask("E:/A", baseConfig)
    useBookAnalysisStore.getState().startTask("E:/B", baseConfig) // current = id2
    useBookAnalysisStore.getState().removeTask(id1)
    const s = useBookAnalysisStore.getState()
    expect(s.currentTaskId).not.toBe(id1)
    expect(s.tasks).toHaveLength(1)
  })

  it("setSelectedResult 归一化路径 / null 清空", () => {
    useBookAnalysisStore.getState().setSelectedResult("E:\\Result\\out.json")
    expect(useBookAnalysisStore.getState().selectedResultPath).toBe("E:/Result/out.json")
    useBookAnalysisStore.getState().setSelectedResult(null)
    expect(useBookAnalysisStore.getState().selectedResultPath).toBeNull()
  })

  it("setCurrentResult / setShowResultViewer", () => {
    const result: BookAnalysisResult = { metadata: { title: "T", totalChapters: 1, totalWords: 1, sourceType: "file", createdAt: 1, updatedAt: 1 }, characters: [], skills: [] }
    useBookAnalysisStore.getState().setCurrentResult(result)
    expect(useBookAnalysisStore.getState().currentResult?.metadata.title).toBe("T")
    useBookAnalysisStore.getState().setCurrentResult(null)
    expect(useBookAnalysisStore.getState().currentResult).toBeNull()
    useBookAnalysisStore.getState().setShowResultViewer(true)
    expect(useBookAnalysisStore.getState().showResultViewer).toBe(true)
  })

  it("setSelectedLibraryBookId / triggerSidebarRefresh 自增", () => {
    useBookAnalysisStore.getState().setSelectedLibraryBookId("book-1")
    expect(useBookAnalysisStore.getState().selectedLibraryBookId).toBe("book-1")
    useBookAnalysisStore.getState().triggerSidebarRefresh()
    useBookAnalysisStore.getState().triggerSidebarRefresh()
    expect(useBookAnalysisStore.getState().sidebarRefreshCounter).toBe(2)
  })

  it("requestReopenChapterSelection / consumeReopenRequest 一次性消费", () => {
    expect(useBookAnalysisStore.getState().consumeReopenRequest()).toBeNull()
    useBookAnalysisStore.getState().requestReopenChapterSelection("task-x")
    expect(useBookAnalysisStore.getState().pendingRecognitionTaskId).toBe("task-x")
    expect(useBookAnalysisStore.getState().consumeReopenRequest()).toBe("task-x")
    // 消费后清空
    expect(useBookAnalysisStore.getState().pendingRecognitionTaskId).toBeNull()
    expect(useBookAnalysisStore.getState().consumeReopenRequest()).toBeNull()
  })

  it("getTaskByProject 按 updatedAt 降序返回同项目最新任务，无匹配返回 null", async () => {
    const oldTask = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    const newTask = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    await new Promise((r) => setTimeout(r, 2))
    useBookAnalysisStore.getState().updateTaskMetadata(oldTask, { title: "older", totalChapters: 1, totalWords: 1, sourceType: "file", createdAt: 1, updatedAt: 1 })
    useBookAnalysisStore.getState().updateTaskProgress(newTask, { completed: 1 })
    const latest = useBookAnalysisStore.getState().getTaskByProject("E:/Novel")
    expect(latest?.id).toBe(newTask)
    // 路径归一化一致
    useBookAnalysisStore.getState().startTask("E:/Other", baseConfig)
    expect(useBookAnalysisStore.getState().getTaskByProject("E:/NotExist")).toBeNull()
    expect(useBookAnalysisStore.getState().getTaskByProject("E:\\Novel")).not.toBeNull()
  })

  it("getTask 未命中返回 null；getCurrentTask 覆盖有/无 currentTaskId", () => {
    const id = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    expect(useBookAnalysisStore.getState().getTask("missing")).toBeNull()
    expect(useBookAnalysisStore.getState().getCurrentTask()?.id).toBe(id)
    // currentTaskId 指向已删除任务 → find 未命中 ?? null
    useBookAnalysisStore.getState().removeTask(id)
    expect(useBookAnalysisStore.getState().getCurrentTask()).toBeNull()
    // 无 currentTaskId → 三元 false 分支
    expect(useBookAnalysisStore.getState().getCurrentTask()).toBeNull()
  })

  it("getCurrentTask 在 currentTaskId 指向不存在任务时返回 null（?? 分支）", () => {
    useBookAnalysisStore.setState({ currentTaskId: "ghost" })
    expect(useBookAnalysisStore.getState().getCurrentTask()).toBeNull()
  })

  it("setRecognitionError 写入 / clearRecognition 重置识别状态含 error", () => {
    useBookAnalysisStore.getState().setRecognitionStatus("llm_recognizing")
    useBookAnalysisStore.getState().setRecognitionError("LLM 超时")
    expect(useBookAnalysisStore.getState().recognitionError).toBe("LLM 超时")
    useBookAnalysisStore.getState().clearRecognition()
    const s = useBookAnalysisStore.getState()
    expect(s.recognitionStatus).toBe("idle")
    expect(s.recognizedCharacters).toEqual([])
    expect(s.selectedCharacterIds).toEqual([])
    expect(s.recognitionError).toBeUndefined()
  })

  it("setRecognitionStatus 覆盖 done 值", () => {
    useBookAnalysisStore.getState().setRecognitionStatus("done")
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("done")
  })

  it("hydrateTasks 用持久化摘要替换任务列表（供重启恢复调用）", () => {
    const restored = [
      {
        id: "restored-1",
        projectPath: "C:/p",
        bookId: "b1",
        bookPath: "C:/p/book.txt",
        config: baseConfig,
        metadata: {},
        progress: { stage: "done", percent: 100 },
        status: "error",
        error: "应用重启，任务已中断",
        startedAt: 1,
        updatedAt: 2,
      },
    ] as never
    useBookAnalysisStore.getState().hydrateTasks(restored)
    const tasks = useBookAnalysisStore.getState().tasks
    expect(tasks).toHaveLength(1)
    expect(tasks[0].id).toBe("restored-1")
    expect(tasks[0].status).toBe("error")
    expect(tasks[0].error).toBe("应用重启，任务已中断")
  })

  it("retryTask 对 error 任务重试：复用 config、新 taskId、新 AbortController、旧任务保留并派发执行器", () => {
    const executor = vi.fn()
    const unregister = registerBookAnalysisRetryExecutor(executor)
    try {
      const oldId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
      useBookAnalysisStore.getState().errorTask(oldId, "读取失败")

      const result = useBookAnalysisStore.getState().retryTask(oldId)
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected ok")

      const tasks = useBookAnalysisStore.getState().tasks
      // 旧任务保留且仍为 error（半成品 bookId 目录不清理）
      expect(tasks).toHaveLength(2)
      const oldTask = tasks.find((t) => t.id === oldId)!
      expect(oldTask.status).toBe("error")
      expect(oldTask.error).toBe("读取失败")
      // 新任务：running、config 透传（同一引用）、新 id、新 AbortController，并实际触发执行器
      const newTask = tasks.find((t) => t.id === result.taskId)!
      expect(result.taskId).not.toBe(oldId)
      expect(newTask.status).toBe("running")
      expect(newTask.projectPath).toBe("E:/Novel")
      expect(newTask.config).toBe(baseConfig)
      expect(newTask.abortController).toBeInstanceOf(AbortController)
      expect(useBookAnalysisStore.getState().currentTaskId).toBe(result.taskId)
      expect(executor).toHaveBeenCalledTimes(1)
      expect(executor).toHaveBeenCalledWith(newTask)
    } finally {
      unregister()
    }
  })

  it("retryTask 同 projectPath 已有 running 任务 → 拒绝", () => {
    const errId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().errorTask(errId, "boom")
    useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig) // 同项目 running

    expect(useBookAnalysisStore.getState().retryTask(errId)).toEqual({
      ok: false,
      reason: "already_running",
    })
    expect(useBookAnalysisStore.getState().tasks).toHaveLength(2)
  })

  it("retryTask 其他项目的 running 任务不阻塞重试", () => {
    const executor = vi.fn()
    const unregister = registerBookAnalysisRetryExecutor(executor)
    try {
      const errId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
      useBookAnalysisStore.getState().errorTask(errId, "boom")
      useBookAnalysisStore.getState().startTask("E:/Other", baseConfig) // 其他项目 running

      const result = useBookAnalysisStore.getState().retryTask(errId)
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected ok")
      expect(useBookAnalysisStore.getState().tasks).toHaveLength(3)
      expect(useBookAnalysisStore.getState().getTask(result.taskId)?.status).toBe("running")
      expect(executor).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  it("#195.3a: retryTask 无注册执行器或缺失 sourcePath 时立即失败，不产生 0% running 僵尸锁", () => {
    const errId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().errorTask(errId, "上次错误")

    const noExecResult = useBookAnalysisStore.getState().retryTask(errId)
    expect(noExecResult.ok).toBe(false)
    if (noExecResult.ok) throw new Error("expected fail")
    expect(noExecResult.reason).toBe("no_executor")
    expect(noExecResult.error).toBeTruthy()
    expect(useBookAnalysisStore.getState().tasks.some((t) => t.status === "running")).toBe(false)
    expect(useBookAnalysisStore.getState().currentTaskId).toBeNull()

    // 缺失 sourcePath 时即便注册了执行器也不创建僵尸 running 任务
    const executor = vi.fn()
    const unregister = registerBookAnalysisRetryExecutor(executor)
    try {
      const missingId = useBookAnalysisStore.getState().startTask("E:/Novel", {
        sourceType: "file",
        sourcePath: "   ",
        selectedChapters: [],
      })
      useBookAnalysisStore.getState().errorTask(missingId, "缺源")
      const missingRes = useBookAnalysisStore.getState().retryTask(missingId)
      expect(missingRes.ok).toBe(false)
      if (missingRes.ok) throw new Error("expected fail")
      expect(missingRes.reason).toBe("missing_source")
      expect(executor).not.toHaveBeenCalled()
      expect(useBookAnalysisStore.getState().tasks.some((t) => t.status === "running")).toBe(false)
    } finally {
      unregister()
    }
  })

  it("#195.3a: 执行器同步抛错或异步拒绝时立即将重试任务标为 error，且 reset 保留已注册执行器", async () => {
    const syncFail = vi.fn(() => {
      throw new Error("sync runner boom")
    })
    const unregSync = useBookAnalysisStore.getState().registerRetryExecutor(syncFail)
    try {
      const errId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
      useBookAnalysisStore.getState().errorTask(errId, "old")
      const res = useBookAnalysisStore.getState().retryTask(errId)
      expect(res.ok).toBe(false)
      if (res.ok) throw new Error("expected fail")
      expect(res.reason).toBe("executor_failed")
      expect(res.error).toBe("sync runner boom")
      expect(useBookAnalysisStore.getState().tasks.some((t) => t.status === "running")).toBe(false)
    } finally {
      unregSync()
    }

    const asyncFail = vi.fn(async () => {
      throw new Error("async runner boom")
    })
    const unregAsync = registerBookAnalysisRetryExecutor(asyncFail)
    try {
      // reset 不得清空宿主已注册的重试执行器
      useBookAnalysisStore.getState().reset()
      const errId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
      useBookAnalysisStore.getState().errorTask(errId, "old")
      const res = useBookAnalysisStore.getState().retryTask(errId)
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error("expected ok")
      await Promise.resolve()
      await Promise.resolve()
      const retried = useBookAnalysisStore.getState().getTask(res.taskId)
      expect(retried?.status).toBe("error")
      expect(retried?.error).toBe("async runner boom")
    } finally {
      unregAsync()
    }
  })

  it("retryTask 任务不存在 / 非 error 状态 → 拒绝且不新增任务", () => {
    expect(useBookAnalysisStore.getState().retryTask("ghost")).toEqual({
      ok: false,
      reason: "task_not_found",
    })
    const runningId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    expect(useBookAnalysisStore.getState().retryTask(runningId)).toEqual({
      ok: false,
      reason: "not_error_status",
    })
    const completedId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().completeTask(completedId)
    expect(useBookAnalysisStore.getState().retryTask(completedId)).toEqual({
      ok: false,
      reason: "not_error_status",
    })
    expect(useBookAnalysisStore.getState().tasks).toHaveLength(2)
  })

  it("#140.7c: completeTask 忽略已取消/已失败任务，仅转换 running 或 paused 任务", () => {
    const cancelledId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().cancelTask(cancelledId)
    useBookAnalysisStore.getState().completeTask(cancelledId)
    expect(useBookAnalysisStore.getState().getTask(cancelledId)?.status).toBe("error")

    const pausedId = useBookAnalysisStore.getState().startTask("E:/Novel", baseConfig)
    useBookAnalysisStore.getState().pauseTask(pausedId)
    useBookAnalysisStore.getState().completeTask(pausedId)
    expect(useBookAnalysisStore.getState().getTask(pausedId)?.status).toBe("completed")
  })
})

describe("book analysis store 角色识别 actions (feature/character-recognition-and-simple-mode)", () => {
  const sampleCharacters: RecognizedCharacter[] = [
    { id: "1", name: "许七安", aliases: [], appearances: 3, chapterIndices: [0, 1, 2], importanceScore: 95, category: "主角", sourceBook: "长夜书" },
    { id: "2", name: "临安公主", aliases: [], appearances: 2, chapterIndices: [0, 1], importanceScore: 60, category: "配角", sourceBook: "长夜书" },
  ]

  beforeEach(() => {
    useBookAnalysisStore.setState({
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
    })
  })

  it("setRecognitionStatus 改 status", () => {
    const { setRecognitionStatus } = useBookAnalysisStore.getState()
    setRecognitionStatus("heuristic")
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("heuristic")
    setRecognitionStatus("llm_scoring")
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("llm_scoring")
    setRecognitionStatus("error")
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("error")
  })

  it("setRecognizedCharacters 同时改 status 为 done + 写入列表", () => {
    const { setRecognizedCharacters, setRecognitionStatus } = useBookAnalysisStore.getState()
    setRecognitionStatus("llm_scoring")  // 先改成 llm_scoring
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("llm_scoring")
    setRecognizedCharacters(sampleCharacters)
    expect(useBookAnalysisStore.getState().recognizedCharacters).toEqual(sampleCharacters)
    // 关键：写入时自动切到 done
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("done")
  })

  it("setSelectedCharacterIds 改 ids", () => {
    const { setSelectedCharacterIds } = useBookAnalysisStore.getState()
    setSelectedCharacterIds(["1", "2"])
    expect(useBookAnalysisStore.getState().selectedCharacterIds).toEqual(["1", "2"])
    setSelectedCharacterIds([])
    expect(useBookAnalysisStore.getState().selectedCharacterIds).toEqual([])
  })

  it("clearRecognition 重置所有识别状态", () => {
    const { setRecognitionStatus, setRecognizedCharacters, setSelectedCharacterIds, clearRecognition } = useBookAnalysisStore.getState()
    setRecognitionStatus("done")
    setRecognizedCharacters(sampleCharacters)
    setSelectedCharacterIds(["1"])
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("done")
    expect(useBookAnalysisStore.getState().recognizedCharacters).toHaveLength(2)
    expect(useBookAnalysisStore.getState().selectedCharacterIds).toHaveLength(1)

    clearRecognition()
    expect(useBookAnalysisStore.getState().recognitionStatus).toBe("idle")
    expect(useBookAnalysisStore.getState().recognizedCharacters).toEqual([])
    expect(useBookAnalysisStore.getState().selectedCharacterIds).toEqual([])
  })

  it("isRestartInterruptedError 识别应用重启中断错误并安全处理空值", () => {
    expect(isRestartInterruptedError("任务因应用重启中断")).toBe(true)
    expect(isRestartInterruptedError("网络超时")).toBe(false)
    expect(isRestartInterruptedError(null)).toBe(false)
    expect(isRestartInterruptedError(undefined)).toBe(false)
  })

  it("R5-A10: 切换至 en 语言环境时 stageLabel/cancelTask 走英文且兼容中文重启关键字", async () => {
    const i18n = (await import("@/i18n")).default
    await i18n.changeLanguage("en")
    try {
      const id = useBookAnalysisStore.getState().startTask("E:/Novel-En", {
        sourceType: "file",
        sourcePath: "E:/Books/en.txt",
        selectedChapters: [],
      })
      expect(useBookAnalysisStore.getState().getTask(id)?.progress.stageLabel).toBe("Reading file")
      useBookAnalysisStore.getState().cancelTask(id)
      expect(useBookAnalysisStore.getState().getTask(id)?.error).toBe("Analysis cancelled by user")
      expect(isRestartInterruptedError("应用重启，任务已中断")).toBe(true)
      expect(isRestartInterruptedError("Interrupted due to app restart")).toBe(true)
    } finally {
      await i18n.changeLanguage("zh")
    }
  })

  it("REV2-003: reset() 中止全部活跃任务并重置全部项目相关状态", () => {
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const store = useBookAnalysisStore.getState()
    const taskIdA = store.startTask(
      "E:/Novel-A",
      { sourceType: "file", sourcePath: "E:/Books/a.txt", selectedChapters: [] },
      controllerA,
    )
    store.startTask(
      "E:/Novel-B",
      { sourceType: "file", sourcePath: "E:/Books/b.txt", selectedChapters: [] },
      controllerB,
    )
    store.setSelectedResult("E:/Novel-A")
    store.setCurrentResult({ bookId: "book-a", title: "测试书", chapters: [] } as never)
    store.setShowResultViewer(true)
    store.setSelectedLibraryBookId("book-a")
    store.triggerSidebarRefresh()
    store.requestReopenChapterSelection(taskIdA)
    store.setRecognizedCharacters(sampleCharacters)
    store.setSelectedCharacterIds(["1"])
    store.setRecognitionError("prev error")

    useBookAnalysisStore.getState().reset()

    expect(controllerA.signal.aborted).toBe(true)
    expect(controllerB.signal.aborted).toBe(true)
    const after = useBookAnalysisStore.getState()
    expect(after.tasks).toEqual([])
    expect(after.currentTaskId).toBeNull()
    expect(after.selectedResultPath).toBeNull()
    expect(after.currentResult).toBeNull()
    expect(after.showResultViewer).toBe(false)
    expect(after.selectedLibraryBookId).toBeNull()
    expect(after.sidebarRefreshCounter).toBe(0)
    expect(after.recognitionStatus).toBe("idle")
    expect(after.recognizedCharacters).toEqual([])
    expect(after.selectedCharacterIds).toEqual([])
    expect(after.recognitionError).toBeUndefined()
    expect(after.pendingRecognitionTaskId).toBeNull()
  })
})
