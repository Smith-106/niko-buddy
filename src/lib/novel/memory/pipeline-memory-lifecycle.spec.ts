/**
 * pipeline-memory-lifecycle.spec.ts — Wave 2 (D1.1–1.4, D2.1–2.4) 生产合同单元测试
 *
 * 覆盖：
 *   - D1.3: Draft-first 真实 5 态落盘 (`draft -> confirming -> saving -> saved`) + 写失败自动回滚 + `recoverInterruptedDrafts` 崩溃恢复
 *   - D1.4: 反 AI 跨模态复合升级（双核心统计因子 + TIER3 机械废话 -> P1 error；`escalateCompositeToError` ≥3 统计因子 -> P1 error）
 *   - D2.3: 极端紧凑 tokenBudget 下 P0 受保护字段永不盲目丢弃，优先裁剪非 P0 并保留显式截断提示
 *   - D2.2: Hybrid BM25 + Dense Cosine 本地语义重排透传 `queryEmbedding` 与候选 `embedding`
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import {
  acceptChapterDraftWithLifecycle,
  beginDraftConfirmation,
  cancelDraftConfirmation,
  markChapterDraftSaving,
  readChapterDraftById,
  recoverInterruptedDrafts,
  type DraftManagerDeps,
} from "../chapter/draft-manager"
import { DRAFTS_DIR } from "../lifecycle-types"
import { createAntiAiMechPack, type AntiAiPoolLike } from "../packs/anti-ai-mech-pack"
import { combinePacks, runRuleStack } from "../governance/rule-stack"
import type { AntiAiAnalysisReport, StatisticalFactorReport } from "../de-ai/anti-ai-candidate-pool"
import { contextPackToPrompt } from "../context/context-engine-prompt"
import type { ContextPack } from "../context/context-engine-types"
import { invalidateRerankCache, RANK_SCORE_PROVIDERS, rerankCandidatesWithMeta } from "@/lib/rerank"
import type { RerankConfig } from "@/types/app-config"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
}))

function seedDraftFile(
  files: Map<string, string>,
  projectPath: string,
  draftId: string,
  chapterName: string,
  content: string,
  status: "draft" | "confirming" | "saving" | "saved" | "failed" = "draft",
): string {
  const path = `${projectPath}/${DRAFTS_DIR}/${draftId}.md`
  const md = [
    "---",
    `draft_id: ${draftId}`,
    `chapter_name: ${JSON.stringify(chapterName)}`,
    `status: ${status}`,
    `source_conversation_id: manual`,
    `created_at: ${Date.now()}`,
    "---",
    "",
    content,
  ].join("\n")
  files.set(path, md)
  return path
}

function createInMemoryDraftFs(failNextFormalWrite = { active: false }) {
  const files = new Map<string, string>()
  const deps: DraftManagerDeps = {
    fileExists: async (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
    readFile: async (p) => {
      const v = files.get(p)
      if (v === undefined) throw new Error(`ENOENT: ${p}`)
      return v
    },
    readFileAsBase64: async (p) => {
      const v = files.get(p)
      if (v === undefined) throw new Error(`ENOENT: ${p}`)
      return { base64: Buffer.from(v, "utf8").toString("base64"), mimeType: "text/plain" }
    },
    listDirectory: async (dir) => {
      const prefix = `${dir}/`
      return [...files.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
        .map((k) => ({
          name: k.slice(prefix.length),
          path: k,
          is_dir: false,
        }))
    },
    writeFile: async (p, content) => {
      files.set(p, content)
    },
    writeFileAtomic: async (p, content) => {
      files.set(p, content)
    },
    writeFilesAtomic: async (batch) => {
      if (failNextFormalWrite.active && batch.some(([p]) => !p.includes(`/${DRAFTS_DIR}/`))) {
        failNextFormalWrite.active = false
        throw new Error("Simulated disk full during formal write")
      }
      for (const [p, content] of batch) {
        files.set(p, content)
      }
    },
    createDirectory: async () => {},
  }
  return { files, deps }
}

describe("D1.3 Draft-first 5-state persistence & crash recovery", () => {
  it("persists draft -> confirming -> draft cancel -> saving -> recovered -> saved lifecycle cleanly", async () => {
    const { files, deps } = createInMemoryDraftFs()
    const draftId = "draft_1700000000001_ab12cd"
    const draftPath = seedDraftFile(
      files,
      "/proj",
      draftId,
      "第1章 初试",
      "正式正文第一段内容，字数足够清晰可读。",
    )

    const confirming = await beginDraftConfirmation("/proj", draftId, deps)
    expect(confirming.status).toBe("confirming")
    expect(files.get(draftPath)).toContain("status: confirming")

    const cancelled = await cancelDraftConfirmation("/proj", draftId, deps)
    expect(cancelled.status).toBe("draft")
    expect(files.get(draftPath)).toContain("status: draft")

    const saving = await markChapterDraftSaving("/proj", draftId, deps)
    expect(saving.status).toBe("saving")
    expect(files.get(draftPath)).toContain("status: saving")

    const recovery = await recoverInterruptedDrafts("/proj", deps)
    expect(recovery.recoveredToDraft).toEqual([draftId])
    expect(files.get(draftPath)).toContain("status: draft")

    const adopted = await acceptChapterDraftWithLifecycle(
      {
        projectPath: "/proj",
        draftId,
        formalChapterPath: "/proj/wiki/chapters/第1章 初试.md",
        confirmed: true,
      },
      deps,
    )
    expect(adopted.formalChapterPath).toBe("/proj/wiki/chapters/第1章 初试.md")
    const after = await readChapterDraftById("/proj", draftId, deps)
    expect(after?.status).toBe("saved")
  })

  it("rolls back saving -> draft if formal write fails during acceptChapterDraftWithLifecycle", async () => {
    const failSwitch = { active: true }
    const { files, deps } = createInMemoryDraftFs(failSwitch)
    const draftId = "draft_1700000000002_ef34gh"
    seedDraftFile(files, "/proj", draftId, "第2章 异常回滚", "正文内容防损坏校验。")

    await expect(
      acceptChapterDraftWithLifecycle(
        {
          projectPath: "/proj",
          draftId,
          formalChapterPath: "/proj/wiki/chapters/第2章 异常回滚.md",
          confirmed: true,
        },
        deps,
      ),
    ).rejects.toThrow("Simulated disk full")

    const rolledBack = await readChapterDraftById("/proj", draftId, deps)
    expect(rolledBack?.status).toBe("draft")
  })

  it("recoverInterruptedDrafts finalizes saving draft to saved when formal chapter already matches verbatim", async () => {
    const { files, deps } = createInMemoryDraftFs()
    const draftId = "draft_1700000000003_ij56kl"
    const body = "这是已落盘的正式章正文内容，崩溃发生在回写草稿状态之前。"
    seedDraftFile(files, "/proj", draftId, "第3章 崩溃恢复", body, "saving")
    // Simulate formal chapter already written before process crash
    files.set("/proj/wiki/chapters/第3章 崩溃恢复.md", `---\ntitle: 第3章 崩溃恢复\n---\n\n${body}`)

    const report = await recoverInterruptedDrafts("/proj", deps)
    expect(report.finalizedToSaved).toEqual([draftId])
    expect(report.recoveredToDraft).toEqual([])
    const reloaded = await readChapterDraftById("/proj", draftId, deps)
    expect(reloaded?.status).toBe("saved")
  })
})

describe("D1.4 Anti-AI cross-modality composite escalation", () => {
  function makeFactor(name: string, warn: boolean, value?: number): StatisticalFactorReport {
    return { factor: name, value: value ?? (warn ? 0.9 : 0.1), threshold: 0.4, warn, description: `${name} desc` }
  }

  function makePool(factors: StatisticalFactorReport[]): AntiAiPoolLike {
    const warningCount = factors.filter((f) => f.warn).length
    const rpt: AntiAiAnalysisReport = {
      factors,
      hasWarnings: warningCount > 0,
      warningCount,
      summary: warningCount > 0 ? "[warn]" : "[clean]",
      calibrationSource: "calibrated",
    }
    return { analyze: () => rpt }
  }

  it("escalates dual core statistical warnings + TIER3 mechanical slop to P1 error", () => {
    const pool = makePool([
      makeFactor("nGramOverlap", true),
      makeFactor("sentenceEntropy", false),
      makeFactor("punctuationFingerprint", true),
      makeFactor("paragraphLengthDist", false),
    ])
    // Long natural prose with a single TIER3 filler phrase ("值得一提的是") so standalone slop does not block,
    // while cross-modality combination (dual core statistical warnings + TIER3 hit) escalates to P1 error.
    const fillerProse = "寒霜压在青石瓦上，林清顺着回廊走过三进院落，袖口沾了些许潮气。门房老仆提着灯笼在廊下打盹，檐角铜铃被北风吹得叮当作响。".repeat(4)
    const pack = createAntiAiMechPack({
      text: `${fillerProse}他停在石阶尽头，看着虚掩的铁门，心中五味杂陈，门轴上还留着新鲜的油痕。`,
      pool,
    })
    const result = runRuleStack(combinePacks([pack]), { isFinale: false })
    const slopHit = result.allFindings.find((f) => f.ruleId === "anti-ai-mech.slop-tier3")
    expect(slopHit).toBeDefined()
    expect(slopHit?.severity).toBe("error")
    expect(slopHit?.message).toContain("跨模态协同阻断")
  })

  it("supports explicit escalateCompositeToError when >=3 statistical factors warn", () => {
    // 告警分值低于标定 block 阈值（0.60 / 0.70），确保命中 escalateCompositeToError 多因子协同分支
    const pool = makePool([
      makeFactor("nGramOverlap", true, 0.52),
      makeFactor("sentenceEntropy", true, 0.6),
      makeFactor("punctuationFingerprint", true, 0.65),
      makeFactor("paragraphLengthDist", false),
    ])
    const pack = createAntiAiMechPack({
      text: "干净正文不含机械废话短语。",
      pool,
      escalateCompositeToError: true,
    })
    const result = runRuleStack(combinePacks([pack]), { isFinale: false })
    const compositeHit = result.allFindings.find((f) => f.ruleId === "anti-ai-mech.slop-tier3")
    expect(compositeHit).toBeDefined()
    expect(compositeHit?.severity).toBe("error")
    expect(compositeHit?.message).toContain("统计多因子协同阻断")
  })
})

describe("D2.3 Context engine P0 extreme tokenBudget protection", () => {
  it("drops non-P0 sections first and preserves P0 headers with explicit notice under tiny budget", () => {
    const pack: ContextPack = {
      task: "写第50章高潮转折",
      chapterGoal: "P0本章目标：林清在古墓石室发现师父遗留剑谱，绝不违背断手设定。".repeat(8),
      outline: "P0大纲锚点：古墓试炼第三关开启，剑谱现世。".repeat(8),
      recentSummaries: ["非P0近期剧情摘要。".repeat(60)],
      previousChapterEnding: "上一章末尾：林清推开石门，寒风扑面而来。",
      characterStates: "P1人物卡：林清（筑基三层，左手残缺，谨慎冷静）；苏晚（金丹初期）。".repeat(20),
      soulDoc: "",
      characterAuras: "",
      cognitionStates: "",
      foreshadowingStates: "伏笔：血玉佩尚未认主；师父失踪线索指向北荒。".repeat(15),
      timeline: "",
      relatedSettings: "非P0大段世界观背景资料描述。".repeat(80),
      canonRules: "P0核心规则：禁止复活已死角色；境界不可越阶突破；主角左手已断不可持重剑。".repeat(20),
      writingStyle: "非P0风格指南。".repeat(40),
      searchResults: "",
      graphSearchResults: "",
      mustDo: "P0必做清单：必须体现左手残缺影响出剑。".repeat(8),
      mustAvoid: "P0禁区：禁止双手持重剑。".repeat(8),
      nextChapterAdvice: "",
      revisionDirectives: "",
    }
    const prompt = contextPackToPrompt(pack, 220)
    expect(prompt).toContain("P0核心规则")
    expect(prompt).toContain("P0预算受限")
    expect(prompt).not.toContain("非P0大段世界观背景资料描述")
    expect(prompt).not.toContain("非P0风格指南")
  })
})

describe("D2.2 Hybrid BM25 + Dense Cosine local semantic rerank pass-through", () => {
  beforeEach(() => {
    invalidateRerankCache()
    vi.mocked(invoke).mockReset()
  })

  it("passes queryEmbedding & candidate embeddings to canon_rerank_local and surfaces LOCAL_HYBRID_SEMANTIC provider", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      ordered_ids: ["sem-match", "lex-only"],
      items: [
        { id: "sem-match", score: 0.91, scored: true, best_window_index: 0 },
        { id: "lex-only", score: 0.35, scored: true, best_window_index: 0 },
      ],
      partial: false,
      scored_count: 2,
      provider: RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC,
      model_probe: {
        local_files_only: true,
        model_path: null,
        model_exists: false,
        manifest_exists: false,
        backend: "rust_bm25_sliding_window_dense_cosine",
        onnx_runtime_available: false,
        note: "hybrid_bm25_dense_cosine",
      },
    })

    const cfg = {
      enabled: true,
      recipe: "local",
      maxCandidates: 10,
      topK: 2,
    } as unknown as RerankConfig

    const res = await rerankCandidatesWithMeta(
      "暗中布局的幕后黑手",
      [
        { id: "lex-only", title: "集市见闻", snippet: "普通路人对话", embedding: [0, 1, 0, 0] },
        { id: "sem-match", title: "玄冥秘录", snippet: "隐于帷幕后操控全局者", embedding: [0.95, 0.05, 0, 0] },
      ],
      {
        rerankConfig: cfg,
        useLocalRustRerank: true,
        topK: 2,
        queryEmbedding: [1, 0, 0, 0],
      },
    )

    expect(res.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC)
    expect(res.candidates.map((x) => x.id)).toEqual(["sem-match", "lex-only"])
    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      "canon_rerank_local",
      expect.objectContaining({
        queryEmbedding: [1, 0, 0, 0],
        candidates: expect.arrayContaining([
          expect.objectContaining({ id: "sem-match", embedding: [0.95, 0.05, 0, 0] }),
        ]),
      }),
    )
  })
})
