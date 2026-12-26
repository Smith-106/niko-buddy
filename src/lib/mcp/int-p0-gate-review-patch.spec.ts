import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { acceptChapterDraft, isExplicitManualSource, listChapterDrafts, recordDraftAdoptionGate, writeDraft, type DraftManagerDeps } from "@/lib/novel/chapter"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { handleStateRequest, type StateBridgeDeps } from "./state-bridge"
import { runDraftPatch, runDraftRecordReview } from "./workflow-draft-tools"

/**
 * 真实临时目录挂载至 `@/commands/fs`，用于非 Mock 端到端集成验证：
 * 验证 AI 草稿 fail-closed、draft.patch 派生继承与门控重置、
 * Reviewer（含 canon_auditor 身份校验）通过 draft.record_review 落盘 frontmatter 与 status.json，
 * 以及人工确认 acceptChapterDraft 写入正式章的全链路闭环。
 */
vi.mock("@/commands/fs", () => {
  const writeAtomic = async (filePath: string, contents: string) => {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmpPath, contents, "utf8")
    renameSync(tmpPath, filePath)
  }

  return {
    fileExists: async (filePath: string) => existsSync(filePath),
    createDirectory: async (dirPath: string) => {
      mkdirSync(dirPath, { recursive: true })
    },
    readFile: async (filePath: string) => readFileSync(filePath, "utf8"),
    deleteFile: async (filePath: string) => {
      rmSync(filePath, { force: true })
    },
    readFileAsBase64: async (filePath: string) => ({
      base64: Buffer.from(readFileSync(filePath)).toString("base64"),
      mimeType: "text/markdown",
    }),
    writeFile: async (filePath: string, contents: string) => {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents, "utf8")
    },
    writeFileAtomic: writeAtomic,
    writeFilesAtomic: async (batch: Array<[string, string]>, expectedContents?: Array<string | null>) => {
      if (expectedContents) {
        for (const [idx, [path]] of batch.entries()) {
          const current = existsSync(path) ? readFileSync(path, "utf8") : null
          if (current !== expectedContents[idx]) {
            throw new Error(`Batch target '${path}' changed before staging; left untouched`)
          }
        }
      }
      for (const [path, contents] of batch) {
        await writeAtomic(path, contents)
      }
    },
    listDirectory: async (dirPath: string): Promise<FileNode[]> => {
      if (!existsSync(dirPath)) return []
      return readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        path: `${dirPath.replace(/[\\/]+$/, "")}/${entry.name}`,
        is_dir: entry.isDirectory(),
      }))
    },
  }
})

const createdDirs: string[] = []

function makeRealProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qmai-int-p0-1-"))
  createdDirs.push(dir)
  return dir.replace(/\\/g, "/")
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function createIntegrationBridgeDeps(projectPath: string): StateBridgeDeps {
  return {
    readProjectPath: () => projectPath,
    loadStatus: () => loadNovelSessionStatus(projectPath),
    listChapters: async () => [],
    readFileText: async (filePath) => readFileSync(filePath, "utf8"),
    readSetting: () => null,
    writeSetting: async (_key, value) => value,
    startPipeline: () => ({ ok: false, error: "unused" }),
    startPipelineBatch: () => ({ ok: false, error: "unused" }),
    startDirectorAdvance: () => ({ ok: false, error: "unused" }),
    startOutlineGeneration: () => ({ ok: false, error: "unused" }),
    upsertCharacter: async () => ({ name: "x", role: "supporting", path: `${projectPath}/wiki/entities/characters/x.md` }),
    readPipeline: () => null,
    writeChapterDraft: async () => ({ draftId: "unused", chapterName: "x", path: `${projectPath}/d.md`, chars: 1 }),
    resolveFormalPath: () => ({ kind: "chapter", path: `${projectPath}/wiki/chapters/x.md` }),
    inspectContext: async () => ({}),
  }
}

describe("INT-P0-1 / INT-P0-2: 真实磁盘草稿 fail-closed、补丁派生与 Reviewer 审校写回闭环", () => {
  it("mcp:chapter.write / main-control / director 草稿默认 fail-closed；patch 后派生重置 unassessed；reviewer canon_auditor 审校写回 frontmatter 与 status.json 后方可采纳", async () => {
    const projectPath = makeRealProjectDir()
    const bridgeDeps = createIntegrationBridgeDeps(projectPath)
    const cleanBody = [
      "# 第01章 风雪夜归人",
      "",
      "沈青推开木门时，廊檐下的铜铃只晃了半寸，雪水顺着铁灯罩滴在石阶上。",
      "",
      "“账房先生半个时辰前出门往南街去了，”掌柜把茶盏往前一推，“走时连伞都没带。”",
    ].join("\n")

    // 1. 多种 AI/外部来源写入真实 .qm-drafts/：全数 fail-closed（unassessed）且禁止直接采纳
    const aiSources = [
      "mcp:chapter.write",
      "main-control:write_chapter",
      "director:first-chapter",
      "main-control:deep-chapter",
    ] as const
    const formalPath = `${projectPath}/wiki/chapters/chapter-001.md`

    for (const source of aiSources) {
      expect(isExplicitManualSource(source)).toBe(false)
      const draft = await writeDraft(projectPath, "第01章", cleanBody, {
        sourceConversationId: source,
      })
      expect(draft.adoptionGate).toEqual({ status: "unassessed" })

      const listed = await listChapterDrafts(projectPath)
      const reread = listed.find((d) => d.id === draft.id)!
      expect(reread.adoptionGate).toEqual({ status: "unassessed" })

      await expect(
        acceptChapterDraft({
          projectPath,
          draftId: draft.id,
          formalChapterPath: formalPath,
          confirmed: true,
        }),
      ).rejects.toThrow()
      expect(existsSync(formalPath)).toBe(false)
    }

    // 2. 通过 recordDraftAdoptionGate 对已有门控或无门控手工草稿写回均稳定，且对 patch 派生草稿重置门控
    const primaryDraft = await writeDraft(projectPath, "第01章", cleanBody, {
      sourceConversationId: "mcp:chapter.write",
      adoptionGate: "passed",
    })
    const parentSha = await computeCheckpointDigest(primaryDraft.content)

    const patchRes = await runDraftPatch(projectPath, {
      draftId: primaryDraft.id,
      expectedSha256: parentSha,
      edits: [{ find: "铜铃只晃了半寸", replace: "铜铃沉沉响了一记" }],
      note: "微调开场声响细节",
    })
    expect(patchRes.parentDraftId).toBe(primaryDraft.id)
    expect(patchRes.revisionRound).toBe(1)

    const listedAfterPatch = await listChapterDrafts(projectPath)
    const derived = listedAfterPatch.find((d) => d.id === patchRes.draftId)!
    expect(derived).toBeDefined()
    expect(derived.parentDraftId).toBe(primaryDraft.id)
    expect(derived.adoptionGate).toEqual({ status: "unassessed" })

    // 未过新审校的派生草稿严格禁止采纳
    await expect(
      acceptChapterDraft({
        projectPath,
        draftId: derived.id,
        formalChapterPath: formalPath,
        confirmed: true,
      }),
    ).rejects.toThrow()
    expect(existsSync(formalPath)).toBe(false)

    // state-bridge 列出派生草稿同样如实汇报 gated=true, needsGateReview=true
    const listBridgeRes = await handleStateRequest(
      { id: "list-1", op: "draft-list", params: {} },
      bridgeDeps,
    )
    expect(listBridgeRes.ok).toBe(true)
    const listedItems = (listBridgeRes.value as { drafts: Array<Record<string, unknown>> }).drafts
    const derivedSummary = listedItems.find((item) => item.draftId === derived.id)
    expect(derivedSummary).toMatchObject({
      draftId: derived.id,
      adoptionGated: true,
      gateStatus: "unassessed",
      needsGateReview: true,
      parentDraftId: primaryDraft.id,
      revisionRound: 1,
    })

    // 3. writer-sub 冒充 canon_auditor 调用 draft.record_review 被拒；client 直接注 _trustedCallerProfile 被拒
    const writerDeny = await handleStateRequest(
      {
        id: "rev-deny",
        op: "draft-record-review",
        params: {
          draftId: derived.id,
          expectedSha256: patchRes.bodySha256,
          gates: { consistency: "pass", anti_ai: "pass" },
          reviewerRole: "canon_auditor",
          _trustedCallerProfile: "writer-sub",
        },
      },
      bridgeDeps,
    )
    expect(writerDeny.ok).toBe(false)
    expect(writerDeny.error).toContain("REVIEWER_ROLE_FORBIDDEN")

    const writerDenyNoRole = await handleStateRequest(
      {
        id: "rev-deny-no-role",
        op: "draft-record-review",
        params: {
          draftId: derived.id,
          expectedSha256: patchRes.bodySha256,
          gates: { consistency: "pass", anti_ai: "pass" },
          _trustedCallerProfile: "writer-sub",
        },
      },
      bridgeDeps,
    )
    expect(writerDenyNoRole.ok).toBe(false)
    expect(writerDenyNoRole.error).toContain("REVIEWER_ROLE_FORBIDDEN")

    await expect(
      runDraftRecordReview(projectPath, {
        draftId: derived.id,
        expectedSha256: patchRes.bodySha256,
        gates: { consistency: "pass", anti_ai: "pass" },
        _trustedCallerProfile: "reviewer",
      }),
    ).rejects.toThrow(/参数未知.*_trustedCallerProfile/)

    // 4. 合法 Reviewer（_trustedCallerProfile="reviewer" + reviewerRole="canon_auditor"）走 state-bridge 写回磁盘 frontmatter 与 status.json
    const reviewerOk = await handleStateRequest(
      {
        id: "rev-ok",
        op: "draft-record-review",
        params: {
          draftId: derived.id,
          expectedSha256: patchRes.bodySha256,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          overallScore: 9.2,
          dimensionScores: { consistency: 9.5, continuity: 9.2, thrill: 9.0, pacing: 9.1, character: 9.2, pull: 9.1 },
          summary: "P0/P1/P2 全通过",
          reviewerRole: "canon_auditor",
          _trustedCallerProfile: "reviewer",
        },
      },
      bridgeDeps,
    )
    expect(reviewerOk.ok).toBe(true)
    expect(reviewerOk.value).toMatchObject({
      draftId: derived.id,
      draftStatusAfter: "ready",
      requiresHumanAccept: true,
    })

    const expectedReviewedSha = await computeCheckpointDigest(
      JSON.stringify([derived.chapterName, derived.content]),
    )
    const rawDerivedFile = readFileSync(`${projectPath}/.qm-drafts/${derived.id}.md`, "utf8")
    expect(rawDerivedFile).toContain("adoption_gate: passed")
    expect(rawDerivedFile).toContain(`reviewed_body_sha256: ${expectedReviewedSha}`)

    const statusJson = await loadNovelSessionStatus(projectPath)
    expect(statusJson?.draft.draft_id).toBe(derived.id)
    expect(statusJson?.draft.draft_status).toBe("ready")
    expect(statusJson?.decision_gates.overall).toBe("pass")

    // 5. 人类确认采纳：写入正式章并置草稿 status: saved
    const accepted = await acceptChapterDraft({
      projectPath,
      draftId: derived.id,
      formalChapterPath: formalPath,
      confirmed: true,
    })
    expect(accepted.formalChapterPath).toBe(formalPath)
    expect(existsSync(formalPath)).toBe(true)
    const formalText = readFileSync(formalPath, "utf8")
    expect(formalText).toContain("铜铃沉沉响了一记")
    expect(formalText).toContain("chapter_status: final")

    // 6. user:editor 手工草稿初始无门控，且首次挂载 passed 门控回执不抛异常
    const manualDraft = await writeDraft(projectPath, "第02章", cleanBody, {
      sourceConversationId: "user:editor",
    })
    expect(manualDraft.adoptionGate).toBeUndefined()
    await recordDraftAdoptionGate(projectPath, manualDraft, "passed")
    const rereadManual = (await listChapterDrafts(projectPath)).find((d) => d.id === manualDraft.id)!
    expect(rereadManual.adoptionGate).toEqual({
      status: "passed",
      bodySha256: await computeCheckpointDigest(
        JSON.stringify([manualDraft.chapterName, cleanBody]),
      ),
    })
    const unusedDepsTypeCheck: DraftManagerDeps | null = null
    expect(unusedDepsTypeCheck).toBeNull()
  })
})
