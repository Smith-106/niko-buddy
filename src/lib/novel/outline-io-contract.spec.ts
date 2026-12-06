import { describe, expect, it } from "vitest"
import {
  tryExtractOutlineModelForIoGate,
  validateOutlineIoContractNodeShape,
  validateOutlineIoContractTree,
} from "./outline-io-contract"
import {
  OUTLINE_MODEL_SCHEMA_VERSION,
  outlineChapterId,
  outlineModelContentKey,
  validateOutlineModel,
  type OutlineModel,
} from "./outline-model"

function baseModelWithContracts(): OutlineModel {
  return {
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    updatedAt: "2026-12-03",
    volumes: [
      {
        number: 1,
        title: "初出茅庐",
        arc: "入城试炼",
        arcs: [
          {
            arc: "入城试炼",
            chapterRange: [1, 2],
            ioContract: {
              exitDeliverables: {
                producedItems: ["城防令牌"],
                stateTransitions: ["主角获得入城资格"],
              },
            },
          },
        ],
        ioContract: {
          exitDeliverables: {
            producedItems: ["玄铁密信"],
            openedThreads: ["TH-VOL1"],
          },
        },
        chapters: [
          {
            id: outlineChapterId(1, 1),
            volume: 1,
            chapter: 1,
            title: "初入夜市",
            pov: "林默",
            arc: "入城试炼",
            entities: ["林默", "苏七"],
            foreshadow: { plant: ["FS-01"], payoff: [] },
            constraints: [],
            prose: { goal: "拿信物", scenes: ["夜市交易"], emotion: "警惕" },
            ioContract: {
              entryRequirements: { presentCharacters: ["林默"] },
              exitDeliverables: {
                producedItems: ["青铜钥匙"],
                openedThreads: ["TH-KEY"],
                stateTransitions: ["林默离开城门"],
              },
              threadHandovers: [{ threadId: "TH-KEY", dueChapter: 2, status: "open" }],
            },
            updatedAt: "2026-12-03",
          },
          {
            id: outlineChapterId(1, 2),
            volume: 1,
            chapter: 2,
            title: "夜探密室",
            pov: "林默",
            arc: "入城试炼",
            entities: ["林默"],
            foreshadow: { plant: [], payoff: ["FS-01"] },
            constraints: [],
            prose: { goal: "开锁取证", scenes: ["潜入密室"], emotion: "紧张" },
            ioContract: {
              entryRequirements: {
                heldItems: ["青铜钥匙"],
                prerequisiteFacts: ["林默离开城门"],
                presentCharacters: ["林默"],
              },
              exitDeliverables: {
                producedItems: ["账册残页"],
              },
              threadHandovers: [{ threadId: "TH-KEY", status: "closed" }],
            },
            updatedAt: "2026-12-03",
          },
        ],
      },
      {
        number: 2,
        title: "风波再起",
        arc: "追查真相",
        ioContract: {
          entryRequirements: {
            heldItems: ["城防令牌", "玄铁密信"],
          },
          threadHandovers: [{ threadId: "TH-VOL1", status: "closed" }],
        },
        chapters: [
          {
            id: outlineChapterId(2, 3),
            volume: 2,
            chapter: 3,
            title: "府衙对质",
            pov: "林默",
            arc: "追查真相",
            entities: ["林默"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "交出证据", scenes: ["公堂对峙"], emotion: "凌厉" },
            ioContract: {
              entryRequirements: { heldItems: ["账册残页"] },
            },
            updatedAt: "2026-12-03",
          },
        ],
      },
    ],
  }
}

describe("MOD-02 卷/弧/章进出口合同树验证", () => {
  it("合乎链式交付的模型通过 validateOutlineIoContractTree 与 validateOutlineModel", () => {
    const model = baseModelWithContracts()
    const treeResult = validateOutlineIoContractTree(model)
    expect(treeResult.ok).toBe(true)
    expect(treeResult.issues).toEqual([])
    expect(validateOutlineModel(model)).toEqual({ ok: true, issues: [] })
  })

  it("捕获悬空依赖：缺少前置持有物/前置事实或要求已死亡角色出场", () => {
    const model = baseModelWithContracts()
    model.volumes[0]!.chapters[0]!.ioContract!.exitDeliverables!.stateTransitions = ["苏七：死亡"]
    model.volumes[0]!.chapters[1]!.ioContract!.entryRequirements = {
      heldItems: ["不存在的令牌"],
      prerequisiteFacts: ["尚未发生的前置事实"],
      presentCharacters: ["苏七"],
    }
    const result = validateOutlineIoContractTree(model)
    expect(result.ok).toBe(false)
    const dangling = result.issues.filter((i) => i.code === "dangling_dependency")
    expect(dangling).toHaveLength(3)
  })

  it("捕获重复开启未闭合线头", () => {
    const model = baseModelWithContracts()
    model.volumes[0]!.chapters[1]!.ioContract!.exitDeliverables!.openedThreads = ["TH-KEY"]
    model.volumes[0]!.chapters[1]!.ioContract!.threadHandovers = []
    const result = validateOutlineIoContractTree(model)
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.code === "duplicate_open_thread" && i.ref === "thread:TH-KEY")).toBe(true)
  })

  it("捕获 dueChapter 逾期伏笔", () => {
    const model = baseModelWithContracts()
    model.volumes[0]!.chapters[0]!.ioContract!.threadHandovers = [
      { threadId: "TH-KEY", dueChapter: 2, status: "open" },
    ]
    model.volumes[0]!.chapters[1]!.ioContract!.threadHandovers = []
    const result = validateOutlineIoContractTree(model)
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.code === "overdue_thread" && i.ref === "thread:TH-KEY")).toBe(true)
  })

  it("向后兼容：未附带 ioContract 时 outlineModelContentKey 与旧模型完全一致", () => {
    const legacy: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-03",
      volumes: [
        {
          number: 1,
          title: "卷一",
          arc: "主线",
          chapters: [
            {
              id: outlineChapterId(1, 1),
              volume: 1,
              chapter: 1,
              title: "开端",
              pov: "林默",
              arc: "起步",
              entities: ["林默"],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "出发", scenes: ["村口"], emotion: "平静" },
              updatedAt: "2026-12-03",
            },
          ],
        },
      ],
    }
    const keyBefore = outlineModelContentKey(legacy)
    expect(keyBefore).not.toContain("ioContract")
    expect(validateOutlineModel(legacy)).toEqual({ ok: true, issues: [] })

    expect(validateOutlineIoContractNodeShape([], "第1章")).toHaveLength(1)
    const shapeIssues = validateOutlineIoContractNodeShape(
      {
        entryRequirements: { heldItems: [1], prerequisiteFacts: "bad", presentCharacters: 2 },
        exitDeliverables: { producedItems: "bad", openedThreads: [2], stateTransitions: false },
        threadHandovers: [null, { threadId: "", status: "bogus", dueChapter: 0 }],
      },
      "第2章",
    )
    expect(shapeIssues.length).toBeGreaterThanOrEqual(9)
    expect(validateOutlineIoContractNodeShape({ entryRequirements: "bad", exitDeliverables: "bad", threadHandovers: "bad" }, "x")).toHaveLength(3)

    expect(tryExtractOutlineModelForIoGate("")).toBeNull()
    expect(tryExtractOutlineModelForIoGate("plain text")).toBeNull()
    expect(tryExtractOutlineModelForIoGate("{bad json}")).toBeNull()
    expect(tryExtractOutlineModelForIoGate("{\"volumes\": {}}")).toBeNull()
    expect(tryExtractOutlineModelForIoGate("```json\n{\"volumes\": []}\n```")?.volumes).toEqual([])
  })
})
