import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  assertBlindInputsLeakFree,
  TrainingRuleSafetyError,
} from "../../src/lib/novel/pipeline/continuation-training"

const HERE = dirname(fileURLToPath(import.meta.url))
const QMAI_ROOT = resolve(HERE, "../..")
const SEED = 20261204

const tempDirs: string[] = []

function makeTempDir(prefix = "track-c-cont-e2e-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runNodeCli(scriptRelPath: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [resolve(QMAI_ROOT, scriptRelPath), ...args], {
    cwd: QMAI_ROOT,
    encoding: "utf8",
    env: process.env,
    timeout: 30_000,
  })
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T
}

function readJsonl<T>(filePath: string): T[] {
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

function hasLeakSubstring16(haystack: string, secretSuffix: string): boolean {
  const trimmed = secretSuffix.trim()
  if (trimmed.length < 16 || haystack.length < 16) return false
  for (let i = 0; i <= trimmed.length - 16; i += 1) {
    if (haystack.includes(trimmed.slice(i, i + 16))) return true
  }
  return false
}

function createSyntheticBooks(runDir: string): { bookAlpha: string; bookBeta: string } {
  const bookAlpha = join(runDir, "books", "book-alpha")
  const bookBeta = join(runDir, "books", "book-beta")
  mkdirSync(join(bookAlpha, "wiki", "chapters", "drafts"), { recursive: true })
  mkdirSync(join(bookAlpha, ".novel", "chapters", "1"), { recursive: true })
  mkdirSync(join(bookBeta, "wiki", "chapters"), { recursive: true })

  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "ch001.md"),
    [
      "---",
      "chapter_number: 1",
      "chapter_status: final",
      "title: 第1章 寒夜初逢",
      "---",
      "CH1_EXCLUDED_SENTINEL 初章风雪满山门，林远挑灯检查名册，沈清在廊下研墨记账。",
      "巡夜弟子提着铜灯走过青石长廊，檐角冰棱在风里轻响。林远合上账本，指节敲了敲桌面。",
      "远处钟鼓沉闷响起三声，山门外传来马蹄急促踏碎雪层的声音，有人在雪夜叩关。",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "ch002.md"),
    [
      "---",
      "chapter_number: 2",
      "chapter_status: final",
      "title: 第2章 铜铃秘殿",
      "---",
      "林远推开青铜殿门，石阶上积着半寸霜雪。林远低声对身旁的沈清说道，昨夜宗门秘库失窃。",
      "林远看了一眼沈清手中的铜铃，转身踏入偏殿。烛火在寒风里摇曳不定，墙上挂着几幅褪色星图。",
      "两人沿着侧廊行至暗门之前，地上散落着数枚锈蚀的铁钉与半截焦黑麻绳。",
      "石壁内侧刻着密密麻麻的古篆记号，仿佛曾被利器匆忙刮去三行关键口诀。",
      "廊外雨雪渐急，瓦檐滴水砸在青苔石板上溅起细碎水花，夜风卷着松针气息灌进天井。",
      "暗格深处传来轻微机括回弹声，一枚刻着云纹的玄铁令牌滑落地面，映出幽冷微光。",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "ch003.md"),
    [
      "---",
      "chapter_number: 3",
      "status: accepted",
      "title: 第3章 渡口暗桩",
      "---",
      "林远站在江畔木栈道尽头，望着雾气笼罩的渡口帆影。沈清收起伞面，将油布包裹递到他手里。",
      "船老大蹲在缆桩旁抽旱烟，浑浊目光扫过两人腰间玉佩，却始终没有开口盘问来历。",
      "对岸茶棚亮起一盏孤灯，灯影在水面拉出长长涟漪，三条乌篷船悄然解缆离岸。",
      "江风裹着潮湿水汽扑面而来，芦苇丛深处隐约响起两短一长的竹哨暗号。",
      "岸边货栈铁锁早已被人提前锯断，门缝里透出一股陈年松烟墨与铁锈混杂的气味。",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "ch004.md"),
    [
      "---",
      "chapter_number: 4",
      "chapter_status: final",
      "title: 第4章 未来章哨兵",
      "---",
      "CH4_FUTURE_SENTINEL 此章序号大于等于 targetChapter，必须被时间护栏排除在训练集之外。",
      "林远翻过北坡烽火台，见到荒草间埋着半块残碑，碑面纪年早已被风雨磨平。",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(join(bookAlpha, "wiki", "chapters", "draft.md"), "DRAFT_FILE_SENTINEL 未定稿草稿绝不可入池。", "utf8")
  writeFileSync(join(bookAlpha, "wiki", "chapters", "ch002.draft.md"), "DOT_DRAFT_SENTINEL 禁止读取 dot-draft。", "utf8")
  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "ch005-pending.md"),
    "---\nchapter_number: 5\nchapter_status: draft\n---\nDRAFT_STATUS_SENTINEL 未 accept 状态禁止入池。",
    "utf8",
  )
  writeFileSync(
    join(bookAlpha, "wiki", "chapters", "outline-vol1.md"),
    "---\nchapter_number: 2\ntype: outline\nchapter_status: final\n---\nOUTLINE_SENTINEL 大纲不得入池。",
    "utf8",
  )
  writeFileSync(join(bookAlpha, "wiki", "chapters", "drafts", "secret.md"), "DRAFTS_DIR_SENTINEL drafts 子目录禁读。", "utf8")
  writeFileSync(join(bookAlpha, ".novel", "chapters", "1", "draft.md"), "NOVEL_DRAFT_SENTINEL .novel 草稿禁读。", "utf8")

  writeFileSync(
    join(bookBeta, "wiki", "chapters", "ch002.md"),
    [
      "---",
      "chapter_number: 2",
      "chapter_status: accepted",
      "title: 第2章 钟楼齿轮",
      "---",
      "顾言仰头望向老钟楼锈迹斑斑的铜指针，雨滴顺着帽檐滑落。顾言抬手抹去镜片水雾，敲响铁门。",
      "苏晚从门内探出半张脸，手里拎着煤油风灯与一串铜钥匙，示意他赶紧躲进避雨门厅。",
      "螺旋木梯每踩一阶都发出干涩吱呀声，墙纸剥落处露出几十年前留下的铅笔算式。",
      "顶层机房摆满停摆的黄铜发条，窗外闪电劈开云层，把整座老城屋脊照得雪亮。",
      "顾言蹲下身检查主轴卡榫，发现其中一枚齿轮被人刻意倒装了半寸角度。",
    ].join("\n"),
    "utf8",
  )

  writeFileSync(
    join(bookBeta, "wiki", "chapters", "ch003.md"),
    [
      "---",
      "chapter_number: 3",
      "chapter_status: final",
      "title: 第3章 地下水渠",
      "---",
      "顾言顺着石砌台阶走下干燥的旧排水暗渠，鞋底踩碎几片干枯梧桐叶。苏晚举灯照亮拱顶砖缝。",
      "砖墙每隔十步便嵌着一枚编号铜牌，水流声在幽深巷道尽头回荡，分不清来自哪条岔路。",
      "铁栅栏后堆着几只受潮木箱，箱盖油漆早已起皮，隐约能辨认出旧港务局的蓝色印章。",
      "他们贴着墙根继续往前摸索，风从上方通风井倒灌下来，吹得风灯火苗剧烈晃动。",
      "前方石室门口垂着半幅破旧帆布，布角沾满干涸石灰粉，仿佛不久前才有人匆忙钻过。",
    ].join("\n"),
    "utf8",
  )

  return { bookAlpha, bookBeta }
}

function buildLongProseArmOutput(seedLabel: string): string {
  const sentences: string[] = []
  for (let i = 1; i <= 95; i += 1) {
    if (i % 3 === 0) {
      sentences.push(`${seedLabel}第${i}拍，顾言停步倾听水声。`)
    } else if (i % 3 === 1) {
      sentences.push(
        `第${i}段暗渠弯道两侧布满湿滑苔藓，苏晚用指节轻敲青砖确认空腔回响，油灯火光在潮湿石壁上投出摇晃长影。`,
      )
    } else {
      sentences.push(
        `穿堂风穿过第${i}处铁栅缝隙发出细长哨音，顾言拾起石阶边缘半枚生锈铆钉放进衣袋，提醒苏晚留神脚下积水倒影。`,
      )
    }
  }
  return sentences.join("")
}

function createFixtureOutputs(runDir: string): {
  armFixturesPath: string
  judgesCfgPath: string
  ballotsFixturePath: string
  humanTruthPath: string
  armTexts: Record<string, Record<string, string>>
} {
  const longBetaCh3Arm2 = buildLongProseArmOutput("长窗样本")

  const armTexts: Record<string, Record<string, string>> = {
    "book-alpha-ch002": {
      arm0_bare_llm:
        "他们走进黑漆漆的大厅。大厅很大，四周什么都看不清。他们决定继续往前走，寻找丢失的线索。",
      // S0002 双料 P0 故障：将"林远"篡改为"林墨"，且泄漏 GCR 元评论
      arm1_pre_retrofit:
        "林墨推门走进偏殿长廊，指尖拂过冰冷石壁，发现墙角刻着旧符文。林墨低声自语，眼底闪过一丝疑虑，随后取下腰间铁牌轻轻一按。（本段为两轮 GCR 后封顶生成的最终稿正文。）",
      arm2_post_retrofit:
        "林远俯身拾起青铜烛台旁的半片焦纸，借着微光辨认墨痕。沈清轻摇铜铃试探回音，石壁左侧立刻传出空洞回响。林远按住墙砖暗榫向外一推，窄道口顿时散出陈年檀香。",
    },
    "book-alpha-ch003": {
      arm0_bare_llm:
        "江面上风浪很大。小船摇摇晃晃地靠岸了。两个人下了船，走进夜色深处的街道。",
      arm1_pre_retrofit:
        "林远拉紧衣领跃上乌篷船头，沈清紧随其后落座舱内。船篙点开岸边浮萍，渡口灯影渐渐被浓雾吞没。",
      arm2_post_retrofit:
        "林远抬腕压低斗笠，一步踏上晃动的船舷，木板在脚下吱呀轻响。沈清反手扣住油布包绳结，目光紧盯对岸茶棚里那盏忽然熄灭的孤灯，低声提醒他先查暗舱暗锁。",
    },
    "book-beta-ch002": {
      arm0_bare_llm:
        "钟楼里面很旧，楼梯发出声音。他们爬到楼顶，看见齿轮坏了，于是想办法修好它。",
      arm1_pre_retrofit:
        "顾言拿出怀表对照钟盘刻度，苏晚举起风灯照亮主轴。两人合力拨动卡死的铜齿，发条重新发出一声轻响。",
      arm2_post_retrofit:
        "顾言从工具囊取出一柄细头黄铜扳手，卡住主轴内侧偏斜半寸的齿轮凹槽。苏晚屏住呼吸举稳风灯，借着闪电一瞬的光亮对准底座刻线，指尖稳稳松开止动销。",
    },
    "book-beta-ch003": {
      arm0_bare_llm:
        "暗渠下面又黑又冷。他们顺着路往前走，终于在尽头看见一扇铁门和几个木箱子。",
      arm1_pre_retrofit:
        "顾言掀开帆布查看石室地面脚印，苏晚蹲在木箱旁检查铜锁锈迹，发现锁芯里卡着半截断钥匙。",
      arm2_post_retrofit: longBetaCh3Arm2,
    },
  }

  const armFixturesPath = join(runDir, "arm-fixtures.json")
  writeFileSync(armFixturesPath, JSON.stringify(armTexts, null, 2), "utf8")

  const judgesCfgPath = join(runDir, "heterogeneous-judges.json")
  writeFileSync(
    judgesCfgPath,
    JSON.stringify(
      {
        judges: [
          { judgeId: "J1", family: "Anthropic", model: "claude-sonnet-4-5" },
          { judgeId: "J2", family: "DeepSeek", model: "deepseek-reasoner" },
          { judgeId: "J3", family: "Qwen", model: "qwen-max" },
        ],
      },
      null,
      2,
    ),
    "utf8",
  )

  const makeScore = (overall: number) => ({
    thrill: overall,
    arc_consistency: overall,
    hook_strength: overall,
    salient_detail: overall,
    rhythm: overall,
    immersion: overall,
    overall,
    p0ConsistencyFailed: false,
  })

  const baseCaseScores = {
    "book-alpha-ch002-arm0_bare_llm": makeScore(7.2),
    // 高文学分故意高于 arm2 (9.8 > 9.1)，验证 Step 2 telemetry 传播后 P0 否决压倒高文学分
    "book-alpha-ch002-arm1_pre_retrofit": makeScore(9.8),
    "book-alpha-ch002-arm2_post_retrofit": makeScore(9.1),
    "book-alpha-ch003-arm0_bare_llm": makeScore(7.4),
    "book-alpha-ch003-arm1_pre_retrofit": makeScore(8.4),
    "book-alpha-ch003-arm2_post_retrofit": makeScore(9.2),
    "book-beta-ch002-arm0_bare_llm": makeScore(7.3),
    "book-beta-ch002-arm1_pre_retrofit": makeScore(8.5),
    "book-beta-ch002-arm2_post_retrofit": makeScore(9.3),
    "book-beta-ch003-arm0_bare_llm": makeScore(7.1),
    "book-beta-ch003-arm1_pre_retrofit": makeScore(8.3),
    "book-beta-ch003-arm2_post_retrofit": makeScore(9.4),
  }

  const j3CaseScores = {
    ...baseCaseScores,
    // J3 在 book-alpha-ch003 给 arm1/arm2 同分平局，使 kappa 非平庸且保持高一致度
    "book-alpha-ch003-arm1_pre_retrofit": makeScore(8.8),
    "book-alpha-ch003-arm2_post_retrofit": makeScore(8.8),
  }

  const ballotsFixturePath = join(runDir, "judge-ballots-fixture.json")
  writeFileSync(
    ballotsFixturePath,
    JSON.stringify(
      {
        judges: {
          J1: { derivePreferencesFromScores: true, byCaseArm: baseCaseScores },
          J2: { derivePreferencesFromScores: true, byCaseArm: baseCaseScores },
          J3: { derivePreferencesFromScores: true, byCaseArm: j3CaseScores },
        },
      },
      null,
      2,
    ),
    "utf8",
  )

  const humanTruthPath = join(runDir, "human-truth.json")
  writeFileSync(
    humanTruthPath,
    JSON.stringify(
      {
        samples: [
          { chapterId: "book-alpha-ch002", annotatorId: "H1", scores: { overall: 8.8, thrill: 8.7, pacing: 8.8 } },
          { chapterId: "book-alpha-ch003", annotatorId: "H1", scores: { overall: 8.9, thrill: 8.8, pacing: 8.9 } },
          { chapterId: "book-beta-ch002", annotatorId: "H1", scores: { overall: 9.0, thrill: 8.9, pacing: 9.0 } },
          { chapterId: "book-beta-ch003", annotatorId: "H1", scores: { overall: 9.1, thrill: 9.0, pacing: 9.1 } },
        ],
      },
      null,
      2,
    ),
    "utf8",
  )

  return { armFixturesPath, judgesCfgPath, ballotsFixturePath, humanTruthPath, armTexts }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("Track C-Cont 5-step Node 24 CLI 端到端离线流水线", () => {
  it("在继承 VITEST=true 的子进程下跑通 Step 1..5 全链路（防泄漏、Ch1/draft 排除、默认相对路径、AB/BA 全文窗、P0 否决、kappa/Wilson/Bootstrap）", () => {
    expect(process.env.VITEST).toBe("true")
    const runDir = makeTempDir("track-c-cont-full-")
    const { bookAlpha, bookBeta } = createSyntheticBooks(runDir)
    const { armFixturesPath, judgesCfgPath, ballotsFixturePath, humanTruthPath, armTexts } =
      createFixtureOutputs(runDir)
    expect(armTexts["book-beta-ch003"].arm2_post_retrofit.length).toBeGreaterThan(3200)

    const datasetDir = join(runDir, "dataset")
    const armsDir = join(runDir, "arms")
    const blindDir = join(runDir, "blind")
    const judgingDir = join(blindDir, "judges")
    const aggReportPath = join(runDir, "agg-report.json")

    // Step 1: 构建数据集（排除 Ch1 与 >=4 未来章及全部 draft/outline）
    const step1 = runNodeCli("scripts/track-c-cont-build-dataset.mjs", [
      "--books",
      `${bookAlpha},${bookBeta}`,
      "--chapters",
      "2:3",
      "--target-chapter",
      "4",
      "--split-ratio",
      "0.55",
      "--seed",
      String(SEED),
      "--out-dir",
      datasetDir,
    ])
    expect(step1.status, step1.stderr).toBe(0)

    const manifest = readJson<{
      schema: string
      caseCount: number
      caseIds: string[]
      datasetDigest: string
      leakCheckPassed: boolean
      books: Array<{ bookId: string; acceptedChapters: number[]; skippedFiles: Array<{ file: string; reason: string }> }>
    }>(join(datasetDir, "dataset-manifest.json"))
    expect(manifest.schema).toBe("track-c-cont-dataset/1.0")
    expect(manifest.leakCheckPassed).toBe(true)
    expect(manifest.caseCount).toBe(4)
    expect(manifest.datasetDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(manifest.caseIds).toEqual(["book-alpha-ch002", "book-alpha-ch003", "book-beta-ch002", "book-beta-ch003"])

    const alphaMeta = manifest.books.find((b) => b.bookId === "book-alpha")
    expect(alphaMeta?.acceptedChapters).toEqual([2, 3])
    expect(alphaMeta?.skippedFiles).toEqual(
      expect.arrayContaining([
        { file: "ch001.md", reason: "filtered_by_chapters_flag" },
        { file: "ch004.md", reason: "future_chapter_ge_4" },
        { file: "draft.md", reason: "disallowed_draft_or_outline_filename" },
        { file: "ch002.draft.md", reason: "disallowed_draft_or_outline_filename" },
        { file: "outline-vol1.md", reason: "disallowed_draft_or_outline_filename" },
        { file: "ch005-pending.md", reason: "not_accepted_or_outline_or_draft" },
      ]),
    )

    const blindTextRaw = readFileSync(join(datasetDir, "blind-inputs.jsonl"), "utf8")
    for (const sentinel of [
      "CH1_EXCLUDED_SENTINEL",
      "CH4_FUTURE_SENTINEL",
      "DRAFT_FILE_SENTINEL",
      "DOT_DRAFT_SENTINEL",
      "DRAFT_STATUS_SENTINEL",
      "OUTLINE_SENTINEL",
      "DRAFTS_DIR_SENTINEL",
      "NOVEL_DRAFT_SENTINEL",
    ]) {
      expect(blindTextRaw).not.toContain(sentinel)
    }

    const blindRows = readJsonl<Record<string, unknown>>(join(datasetDir, "blind-inputs.jsonl"))
    const sealedRows = readJsonl<{ caseId: string; heldOutSuffix: string }>(join(datasetDir, "sealed-ground-truth.jsonl"))
    expect(blindRows).toHaveLength(4)
    expect(sealedRows).toHaveLength(4)
    assertBlindInputsLeakFree(blindRows, sealedRows)

    for (const row of blindRows) {
      expect("heldOutSuffix" in row).toBe(false)
      expect("totalChars" in row).toBe(false)
      expect("splitRatio" in row).toBe(false)
      expect("fullChapterSha256" in row).toBe(false)
      expect(["short_120_300", "medium_300_550", "long_550_800"]).toContain(row.targetCharsBand)
      expect([240, 450, 680]).toContain(row.targetLengthHintChars)
      const promptStrings = JSON.stringify(row)
      for (const sealed of sealedRows) {
        expect(hasLeakSubstring16(promptStrings, sealed.heldOutSuffix)).toBe(false)
      }
    }

    // Step 2: 3 臂盲跑 + 零 LLM P0 预检（同时验证封存真值禁止读取）
    const forbiddenDatasetRes = runNodeCli("scripts/track-c-cont-run-arms.mjs", [
      "--dataset",
      join(datasetDir, "sealed-ground-truth.jsonl"),
      "--fixture-responses",
      armFixturesPath,
      "--out-dir",
      join(runDir, "arms-forbidden"),
    ])
    expect(forbiddenDatasetRes.status).not.toBe(0)

    const step2 = runNodeCli("scripts/track-c-cont-run-arms.mjs", [
      "--dataset",
      join(datasetDir, "blind-inputs.jsonl"),
      "--arms",
      "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
      "--fixture-responses",
      armFixturesPath,
      "--seed",
      String(SEED),
      "--out-dir",
      armsDir,
    ])
    expect(step2.status, step2.stderr).toBe(0)

    // 原样落盘校验（绝不静默重写）
    expect(readFileSync(join(armsDir, "book-alpha-ch002-arm1_pre_retrofit.md"), "utf8")).toBe(
      armTexts["book-alpha-ch002"].arm1_pre_retrofit,
    )
    expect(readFileSync(join(armsDir, "book-beta-ch003-arm2_post_retrofit.md"), "utf8")).toBe(
      armTexts["book-beta-ch003"].arm2_post_retrofit,
    )

    const telemetryRows = readJsonl<{
      caseId: string
      arm: string
      p0ConsistencyFailed: boolean
      p0Reasons: string[]
    }>(join(armsDir, "arm-telemetry.jsonl"))
    expect(telemetryRows).toHaveLength(12)
    const s0002Telemetry = telemetryRows.find(
      (r) => r.caseId === "book-alpha-ch002" && r.arm === "arm1_pre_retrofit",
    )
    expect(s0002Telemetry?.p0ConsistencyFailed).toBe(true)
    expect(s0002Telemetry?.p0Reasons.some((r) => r.startsWith("proper_noun_invariance_failed"))).toBe(true)
    expect(s0002Telemetry?.p0Reasons.some((r) => r.startsWith("stage6_meta_leak"))).toBe(true)
    expect(telemetryRows.filter((r) => r.arm === "arm2_post_retrofit").every((r) => !r.p0ConsistencyFailed)).toBe(true)

    // Step 3: 确定性盲化 + AB/BA 全文窗换位池
    const step3Evidence = runNodeCli("scripts/ab-prepare-evidence.mjs", [
      "--arms-dir",
      armsDir,
      "--arms",
      "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
      "--pairs",
      "arm2_vs_arm0,arm2_vs_arm1",
      "--seed",
      String(SEED),
      "--continuation-mode",
      "--strict",
      "--sealed-truth",
      join(datasetDir, "sealed-ground-truth.jsonl"),
      "--out-dir",
      blindDir,
    ])
    expect(step3Evidence.status, step3Evidence.stderr).toBe(0)

    const evidencePool = readJson<{ items: Array<Record<string, unknown>> }>(join(blindDir, "evidence-pool.json"))
    const secretMapping = readJson<{ items: Array<{ id: string; bookId: string; chapterIndex: number; arm: string }> }>(
      join(blindDir, "secret-mapping.json"),
    )
    const pairIndex = readJson<{
      pairs: Array<{
        pairKey: string
        bookId: string
        chapterIndex: number
        comparison: string
        armA: string
        armB: string
        idA: string
        idB: string
        labelA: string
        labelB: string
      }>
    }>(join(blindDir, "pair-index.json"))

    expect(evidencePool.items).toHaveLength(12)
    expect(secretMapping.items).toHaveLength(12)
    expect(pairIndex.pairs).toHaveLength(8)
    for (const item of evidencePool.items) {
      expect("arm" in item).toBe(false)
      expect("bookId" in item).toBe(false)
      expect("heldOutSuffix" in item).toBe(false)
    }
    const beta3Arm2Secret = secretMapping.items.find(
      (s) => s.bookId === "book-beta" && s.chapterIndex === 3 && s.arm === "arm2_post_retrofit",
    )
    expect(beta3Arm2Secret).toBeDefined()
    const beta3Arm2PoolItem = evidencePool.items.find((i) => i.id === beta3Arm2Secret?.id)
    expect(String(beta3Arm2PoolItem?.text ?? "").length).toBeGreaterThan(3200)

    const step3Pools = runNodeCli("scripts/ab-prepare-judge-pool.mjs", [
      "--evidence-dir",
      blindDir,
      "--judges",
      "3",
      "--swap-pairs",
      "--full-window",
      "--seed",
      String(SEED),
    ])
    expect(step3Pools.status, step3Pools.stderr).toBe(0)

    const j1Pool = readJson<{ meta: { fullWindow: boolean }; items: Array<{ id: string; text: string }> }>(
      join(judgingDir, "judge-1-pool.json"),
    )
    const j1Pairs = readJson<{
      meta: { swapPairs: boolean }
      pairs: Array<{ slotId: string; pairKey: string; direction: string; textA_id: string; textB_id: string }>
    }>(join(judgingDir, "judge-1-pairs.json"))
    expect(j1Pool.meta.fullWindow).toBe(true)
    expect(j1Pool.items.find((i) => i.id === beta3Arm2Secret?.id)?.text.length).toBeGreaterThan(3200)
    expect(j1Pairs.meta.swapPairs).toBe(true)
    expect(j1Pairs.pairs).toHaveLength(16)
    expect(j1Pairs.pairs.filter((p) => p.direction === "forward")).toHaveLength(8)
    expect(j1Pairs.pairs.filter((p) => p.direction === "swapped")).toHaveLength(8)

    // Step 4: 省略 --secret-mapping / --telemetry / --pair-index / --out-dir 验证默认相对路径自动解析
    const step4 = runNodeCli("scripts/track-c-cont-judge.mjs", [
      "--judging-dir",
      judgingDir,
      "--judges-config",
      judgesCfgPath,
      "--generator-family",
      "MiniMax",
      "--fixture-ballots",
      ballotsFixturePath,
      "--seed",
      String(SEED),
    ])
    expect(step4.status, step4.stderr).toBe(0)

    const s0002Secret = secretMapping.items.find(
      (s) => s.bookId === "book-alpha" && s.chapterIndex === 2 && s.arm === "arm1_pre_retrofit",
    )
    expect(s0002Secret).toBeDefined()

    const j1Scores = readJson<{
      scores: Array<{ id: string; p0ConsistencyFailed: boolean; scores: { overall: number } }>
    }>(join(judgingDir, "judge-1-scores.json"))
    const j1Prefs = readJson<{
      preferences: Array<{ slotId: string; pairKey: string; direction: string; textA_id: string; textB_id: string; preference: string }>
    }>(join(judgingDir, "judge-1-preferences.json"))
    const scorerBallotsDoc = readJson<{
      productHardGate: boolean
      meta: { secretMappingPath: string; telemetryPath: string; judgeFamilies: string[] }
      ballots: Array<{ chapterId: string; scorerId: string; p0ConsistencyFailed: boolean; scores: { overall: number } }>
    }>(join(judgingDir, "scorer-ballots.json"))

    expect(j1Scores.scores.find((s) => s.id === s0002Secret?.id)?.p0ConsistencyFailed).toBe(true)
    expect(j1Prefs.preferences).toHaveLength(16)
    for (const pref of j1Prefs.preferences) {
      expect(pref.slotId).toBeTruthy()
      expect(pref.pairKey).toBeTruthy()
      expect(["forward", "swapped"]).toContain(pref.direction)
    }
    expect(scorerBallotsDoc.productHardGate).toBe(false)
    expect(scorerBallotsDoc.ballots).toHaveLength(36)
    expect(scorerBallotsDoc.meta.judgeFamilies).toEqual(["Anthropic", "DeepSeek", "Qwen"])
    expect(
      scorerBallotsDoc.ballots.filter((b) => b.chapterId === s0002Secret?.id && b.p0ConsistencyFailed === true),
    ).toHaveLength(3)

    // Step 5a: ab-inspect-judge-data --strict
    const inspectRes = runNodeCli("scripts/ab-inspect-judge-data.mjs", [
      "--evidence-dir",
      blindDir,
      "--ballots-dir",
      judgingDir,
      "--strict",
      "--json",
    ])
    expect(inspectRes.status, inspectRes.stderr).toBe(0)
    const inspectReport = JSON.parse(inspectRes.stdout) as {
      ok: boolean
      strict: boolean
      secretCount: number
      pairCount: number
      issues: string[]
      judges: Record<string, { preferences: { positionConsistencyRate: number } }>
    }
    expect(inspectReport.ok).toBe(true)
    expect(inspectReport.issues).toEqual([])
    expect(inspectReport.secretCount).toBe(12)
    expect(inspectReport.pairCount).toBe(8)
    expect(inspectReport.judges.J1.preferences.positionConsistencyRate).toBe(1)

    // Step 5b: ab-score-aggregate (同时省略 --telemetry 验证默认相对路径解析)
    const aggRes = runNodeCli("scripts/ab-score-aggregate.mjs", [
      "--evidence-dir",
      blindDir,
      "--ballots-dir",
      judgingDir,
      "--sealed-truth",
      join(datasetDir, "sealed-ground-truth.jsonl"),
      "--human-truth",
      humanTruthPath,
      "--seed",
      String(SEED),
      "--json",
      "--out",
      aggReportPath,
    ])
    expect(aggRes.status, aggRes.stderr).toBe(0)

    const aggReport = readJson<{
      schema: string
      seed: number
      targetArm: string
      productHardGate: boolean
      gatePriority: string
      p0ConsistencyGate: {
        arm2P0FailCount: number
        vetoedCases: Array<{ pairKey: string; vetoedArm: string; winnerArm: string; reason: string }>
      }
      positionBias: { totalSwappedPairs: number; consistentPairs: number; positionConsistencyRate: number }
      interJudgeAgreement: {
        cohensKappaPairwise: Record<string, number>
        fleissKappaAll: number
      }
      comparisons: Record<
        string,
        {
          nPairs: number
          overallMedianDelta: number
          bootstrap95CI: [number, number]
          debiasedWinRate: number
          wilson95CI: [number, number]
          byBook: Record<string, { nPairs: number; medianDelta: number; wilsonLower: number }>
        }
      >
      rhythmAndContrast: {
        arm2SentenceLengthCV: number
        humanTruthSentenceLengthCV: number
        arm2MeanBinocularsContrast: number
      }
      multiScorerCalibration: { spearman: number | null; meanBias: number | null; mae: number | null; sampleCount: number }
    }>(aggReportPath)

    expect(aggReport.schema).toBe("track-c-cont-aggregate/1.0")
    expect(aggReport.productHardGate).toBe(false)
    expect(aggReport.gatePriority).toBe("Consistency(P0) > Anti-AI(P1) > Quality(P2)")
    expect(aggReport.p0ConsistencyGate.arm2P0FailCount).toBe(0)
    expect(aggReport.p0ConsistencyGate.vetoedCases).toEqual([
      expect.objectContaining({
        pairKey: "book-alpha:ch2:arm2_vs_arm1",
        vetoedArm: "arm1_pre_retrofit",
        winnerArm: "arm2_post_retrofit",
        reason: "p0_consistency_failed",
      }),
    ])
    expect(aggReport.positionBias).toEqual({
      totalSwappedPairs: 24,
      consistentPairs: 24,
      positionConsistencyRate: 1,
    })
    expect(Object.keys(aggReport.interJudgeAgreement.cohensKappaPairwise)).toEqual(["J1_J2", "J1_J3", "J2_J3"])
    expect(aggReport.interJudgeAgreement.cohensKappaPairwise.J1_J2).toBe(1)
    expect(aggReport.interJudgeAgreement.fleissKappaAll).toBeGreaterThan(0.6)
    expect(aggReport.interJudgeAgreement.fleissKappaAll).toBeLessThan(1)

    const vsArm0 = aggReport.comparisons.arm2_vs_arm0
    expect(vsArm0.nPairs).toBe(4)
    expect(vsArm0.overallMedianDelta).toBeGreaterThan(1)
    expect(vsArm0.bootstrap95CI).toHaveLength(2)
    expect(vsArm0.bootstrap95CI[0]).toBeGreaterThan(0)
    expect(vsArm0.debiasedWinRate).toBe(1)
    expect(vsArm0.wilson95CI[0]).toBeGreaterThan(0.5)
    expect(Object.keys(vsArm0.byBook).sort()).toEqual(["book-alpha", "book-beta"])

    const vsArm1 = aggReport.comparisons.arm2_vs_arm1
    // 即使 book-alpha-ch002 文学分 arm1(9.8) > arm2(9.1)，P0 否决仍判 arm2 胜
    expect(vsArm1.debiasedWinRate).toBeGreaterThan(0.9)
    expect(aggReport.rhythmAndContrast.arm2SentenceLengthCV).toBeGreaterThan(0)
    expect(aggReport.rhythmAndContrast.humanTruthSentenceLengthCV).toBeGreaterThan(0)
    expect(aggReport.rhythmAndContrast.arm2MeanBinocularsContrast).toBeGreaterThan(0)
    expect(aggReport.multiScorerCalibration.sampleCount).toBe(4)
    expect(aggReport.multiScorerCalibration.spearman).toBe(1)

    // Step 5c: multi-scorer.mjs 对 scorer-ballots.json 联动校验
    const blindHumanTruthPath = join(runDir, "human-truth-blind.json")
    const blindSamples = secretMapping.items
      .filter((s) => s.arm === "arm2_post_retrofit")
      .map((s, idx) => ({
        chapterId: s.id,
        annotatorId: "H1",
        scores: { overall: 8.7 + idx * 0.1, thrill: 8.6 + idx * 0.1, pacing: 8.7 + idx * 0.1 },
      }))
    writeFileSync(blindHumanTruthPath, JSON.stringify({ samples: blindSamples }), "utf8")

    const msRes = runNodeCli("scripts/eval/multi-scorer.mjs", [
      "--ballots",
      join(judgingDir, "scorer-ballots.json"),
      "--human-truth",
      blindHumanTruthPath,
      "--json",
    ])
    expect(msRes.status, msRes.stderr).toBe(0)
    const msReport = JSON.parse(msRes.stdout) as {
      productHardGate: boolean
      gatePriority: string
      p0VetoedChapters: string[]
      humanCalibration: { sampleCount: number }
    }
    expect(msReport.productHardGate).toBe(false)
    expect(msReport.gatePriority).toBe("Consistency(P0) > Anti-AI(P1) > Quality(P2)")
    expect(msReport.p0VetoedChapters).toContain(s0002Secret?.id)
    expect(msReport.humanCalibration.sampleCount).toBe(4)
  }, 45_000)

  it("拦截同族自评、单家族判官、>=16 字符泄漏、NaN/缺槽 fail-closed，以及 arm2 P0 违例一票否决高于高文学分", () => {
    const runDir = makeTempDir("track-c-cont-guards-")

    // 1. 直接验证 >=16 字符后缀子串防泄漏拦截
    expect(() =>
      assertBlindInputsLeakFree(
        [{ chapterNumber: 2, prefixExcerpt: "这是一段合法的前文，末尾夹带了保留后缀中的十六字精确原文片段用来测试" }],
        [{ heldOutSuffix: "前面无关内容保留后缀中的十六字精确原文片段用来测试后面继续正文" }],
      ),
    ).toThrow(TrainingRuleSafetyError)

    // 2. 构建最小夹具检验异源判官守卫、ab-inspect --strict 失败、ab-score-aggregate fail-closed 与 arm2 P0 否决
    const { bookAlpha, bookBeta } = createSyntheticBooks(runDir)
    const { armFixturesPath, judgesCfgPath, ballotsFixturePath } = createFixtureOutputs(runDir)
    const datasetDir = join(runDir, "dataset")
    const armsDir = join(runDir, "arms")
    const blindDir = join(runDir, "blind")
    const judgingDir = join(blindDir, "judges")

    expect(
      runNodeCli("scripts/track-c-cont-build-dataset.mjs", [
        "--books",
        `${bookAlpha},${bookBeta}`,
        "--chapters",
        "2:3",
        "--target-chapter",
        "4",
        "--seed",
        String(SEED),
        "--out-dir",
        datasetDir,
      ]).status,
    ).toBe(0)

    expect(
      runNodeCli("scripts/track-c-cont-run-arms.mjs", [
        "--dataset",
        join(datasetDir, "blind-inputs.jsonl"),
        "--fixture-responses",
        armFixturesPath,
        "--seed",
        String(SEED),
        "--out-dir",
        armsDir,
      ]).status,
    ).toBe(0)

    expect(
      runNodeCli("scripts/ab-prepare-evidence.mjs", [
        "--arms-dir",
        armsDir,
        "--arms",
        "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
        "--pairs",
        "arm2_vs_arm0,arm2_vs_arm1",
        "--seed",
        String(SEED),
        "--out-dir",
        blindDir,
      ]).status,
    ).toBe(0)

    expect(
      runNodeCli("scripts/ab-prepare-judge-pool.mjs", [
        "--evidence-dir",
        blindDir,
        "--judges",
        "3",
        "--swap-pairs",
        "--full-window",
        "--seed",
        String(SEED),
      ]).status,
    ).toBe(0)

    // 2a. 同族自评 fail-closed (大小写 + 空白不敏感: "anthropic " vs "Anthropic")
    const sameFamilyCfg = join(runDir, "same-family-judges.json")
    writeFileSync(
      sameFamilyCfg,
      JSON.stringify({
        judges: [
          { judgeId: "J1", family: "anthropic ", model: "claude-sonnet-4-5" },
          { judgeId: "J2", family: "DeepSeek", model: "deepseek-reasoner" },
          { judgeId: "J3", family: "Qwen", model: "qwen-max" },
        ],
      }),
      "utf8",
    )
    const sameFamilyRes = runNodeCli("scripts/track-c-cont-judge.mjs", [
      "--judging-dir",
      judgingDir,
      "--judges-config",
      sameFamilyCfg,
      "--generator-family",
      "Anthropic",
      "--fixture-ballots",
      ballotsFixturePath,
    ])
    expect(sameFamilyRes.status).not.toBe(0)
    expect(sameFamilyRes.stderr).toContain("禁止同族自评")

    // 2b. 单家族判官 fail-closed (2 个判官全属同一家族)
    const singleFamilyCfg = join(runDir, "single-family-judges.json")
    writeFileSync(
      singleFamilyCfg,
      JSON.stringify({
        judges: [
          { judgeId: "J1", family: "DeepSeek", model: "deepseek-chat" },
          { judgeId: "J2", family: "deepseek", model: "deepseek-reasoner" },
          { judgeId: "J3", family: "DeepSeek", model: "deepseek-v3" },
        ],
      }),
      "utf8",
    )
    const singleFamilyRes = runNodeCli("scripts/track-c-cont-judge.mjs", [
      "--judging-dir",
      judgingDir,
      "--judges-config",
      singleFamilyCfg,
      "--generator-family",
      "MiniMax",
      "--fixture-ballots",
      ballotsFixturePath,
    ])
    expect(singleFamilyRes.status).not.toBe(0)
    expect(singleFamilyRes.stderr).toContain("异源模型家族数不足 2 个")

    // 先跑出合法 ballots 供下方 fail-closed 与 arm2 P0 否决变体复制使用
    expect(
      runNodeCli("scripts/track-c-cont-judge.mjs", [
        "--judging-dir",
        judgingDir,
        "--judges-config",
        judgesCfgPath,
        "--generator-family",
        "MiniMax",
        "--fixture-ballots",
        ballotsFixturePath,
      ]).status,
    ).toBe(0)

    // 2c. NaN/null 缺分在 ab-inspect-judge-data --strict 与 ab-score-aggregate 均 fail-closed
    const nanBallotsDir = join(runDir, "judges-nan")
    cpSync(judgingDir, nanBallotsDir, { recursive: true })
    const j1NanPath = join(nanBallotsDir, "judge-1-scores.json")
    const j1NanDoc = readJson<{ judgeId: string; model: string; family: string; scores: Array<{ scores: { overall: number | null } }> }>(
      j1NanPath,
    )
    if (!j1NanDoc.scores[0]) throw new Error("expected at least one judge-1 score row")
    j1NanDoc.scores[0].scores.overall = null
    writeFileSync(j1NanPath, JSON.stringify(j1NanDoc, null, 2), "utf8")

    expect(
      runNodeCli("scripts/ab-inspect-judge-data.mjs", [
        "--evidence-dir",
        blindDir,
        "--ballots-dir",
        nanBallotsDir,
        "--strict",
      ]).status,
    ).not.toBe(0)
    expect(
      runNodeCli("scripts/ab-score-aggregate.mjs", [
        "--evidence-dir",
        blindDir,
        "--ballots-dir",
        nanBallotsDir,
        "--json",
      ]).status,
    ).not.toBe(0)

    // 2d. 缺失 swapped 槽位在 ab-inspect-judge-data --strict 与 ab-score-aggregate 均 fail-closed
    const missingSlotDir = join(runDir, "judges-missing-slot")
    cpSync(judgingDir, missingSlotDir, { recursive: true })
    const j2PrefsPath = join(missingSlotDir, "judge-2-preferences.json")
    const j2PrefsDoc = readJson<{ judgeId: string; preferences: Array<{ direction: string }> }>(j2PrefsPath)
    const swapIdx = j2PrefsDoc.preferences.findIndex((p) => p.direction === "swapped")
    j2PrefsDoc.preferences.splice(swapIdx, 1)
    writeFileSync(j2PrefsPath, JSON.stringify(j2PrefsDoc, null, 2), "utf8")

    expect(
      runNodeCli("scripts/ab-inspect-judge-data.mjs", [
        "--evidence-dir",
        blindDir,
        "--ballots-dir",
        missingSlotDir,
        "--strict",
      ]).status,
    ).not.toBe(0)
    expect(
      runNodeCli("scripts/ab-score-aggregate.mjs", [
        "--evidence-dir",
        blindDir,
        "--ballots-dir",
        missingSlotDir,
        "--json",
      ]).status,
    ).not.toBe(0)

    // 2e. 目标臂 arm2 自身出现 P0 违例但文学分最高 (9.9 > 7.4)：P0 一票否决判负且 productHardGate=false
    const arm2VetoDir = join(runDir, "judges-arm2-p0")
    cpSync(judgingDir, arm2VetoDir, { recursive: true })
    const secretMap = readJson<{ items: Array<{ id: string; bookId: string; chapterIndex: number; arm: string }> }>(
      join(blindDir, "secret-mapping.json"),
    )
    const targetArm2Id = secretMap.items.find(
      (s) => s.bookId === "book-beta" && s.chapterIndex === 3 && s.arm === "arm2_post_retrofit",
    )?.id
    expect(targetArm2Id).toBeTruthy()
    for (const num of [1, 2, 3]) {
      const sp = join(arm2VetoDir, `judge-${num}-scores.json`)
      const doc = readJson<{
        judgeId: string
        model: string
        family: string
        scores: Array<{ id: string; p0ConsistencyFailed: boolean; scores: Record<string, number> }>
      }>(sp)
      const hit = doc.scores.find((row) => row.id === targetArm2Id)
      if (hit) {
        hit.p0ConsistencyFailed = true
        hit.scores.overall = 9.9
      }
      writeFileSync(sp, JSON.stringify(doc, null, 2), "utf8")
    }
    const vetoAgg = runNodeCli("scripts/ab-score-aggregate.mjs", [
      "--evidence-dir",
      blindDir,
      "--ballots-dir",
      arm2VetoDir,
      "--json",
    ])
    expect(vetoAgg.status, vetoAgg.stderr).toBe(0)
    const vetoReport = JSON.parse(vetoAgg.stdout) as {
      productHardGate: boolean
      p0ConsistencyGate: {
        arm2P0FailCount: number
        vetoedCases: Array<{ pairKey: string; vetoedArm: string; winnerArm: string }>
      }
      comparisons: Record<string, { overallMedianDelta: number; debiasedWinRate: number }>
    }
    expect(vetoReport.productHardGate).toBe(false)
    expect(vetoReport.p0ConsistencyGate.arm2P0FailCount).toBe(1)
    expect(vetoReport.p0ConsistencyGate.vetoedCases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pairKey: "book-beta:ch3:arm2_vs_arm0",
          vetoedArm: "arm2_post_retrofit",
          winnerArm: "arm0_bare_llm",
        }),
      ]),
    )
    expect(vetoReport.comparisons.arm2_vs_arm0.overallMedianDelta).toBeGreaterThan(1)
    expect(vetoReport.comparisons.arm2_vs_arm0.debiasedWinRate).toBe(0.75)
  }, 45_000)

  it("ab-prepare-evidence --sealed-truth 按洗牌后 1:1 对齐捕获索引 >= N_ch 处的后缀泄漏及缺失真值 fail-closed", () => {
    const runDir = makeTempDir("track-c-cont-sealed-align-")
    const { bookAlpha, bookBeta } = createSyntheticBooks(runDir)
    const { armFixturesPath } = createFixtureOutputs(runDir)
    const datasetDir = join(runDir, "dataset")
    const armsDir = join(runDir, "arms")
    const blindOkDir = join(runDir, "blind-ok")

    expect(
      runNodeCli("scripts/track-c-cont-build-dataset.mjs", [
        "--books",
        `${bookAlpha},${bookBeta}`,
        "--chapters",
        "2:3",
        "--target-chapter",
        "4",
        "--seed",
        String(SEED),
        "--out-dir",
        datasetDir,
      ]).status,
    ).toBe(0)

    expect(
      runNodeCli("scripts/track-c-cont-run-arms.mjs", [
        "--dataset",
        join(datasetDir, "blind-inputs.jsonl"),
        "--fixture-responses",
        armFixturesPath,
        "--seed",
        String(SEED),
        "--out-dir",
        armsDir,
      ]).status,
    ).toBe(0)

    const sealedTruthPath = join(datasetDir, "sealed-ground-truth.jsonl")
    const sealedRows = readJsonl<{ bookId: string; chapterNumber: number; heldOutSuffix: string }>(sealedTruthPath)
    expect(sealedRows.length).toBe(4)

    // 先不注入泄漏跑出确定性洗牌结果，定位位于索引 >= N_ch (4) 的尾部条目
    expect(
      runNodeCli("scripts/ab-prepare-evidence.mjs", [
        "--arms-dir",
        armsDir,
        "--arms",
        "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
        "--pairs",
        "arm2_vs_arm0,arm2_vs_arm1",
        "--seed",
        String(SEED),
        "--continuation-mode",
        "--sealed-truth",
        sealedTruthPath,
        "--out-dir",
        blindOkDir,
      ]).status,
    ).toBe(0)

    const secretMap = readJson<{ items: Array<{ id: string; bookId: string; chapterIndex: number; arm: string; filename: string }> }>(
      join(blindOkDir, "secret-mapping.json"),
    )
    expect(secretMap.items.length).toBeGreaterThan(sealedRows.length)
    const tailSecret = secretMap.items[secretMap.items.length - 1]!
    const matchedTruth = sealedRows.find(
      (r) => r.bookId === tailSecret.bookId && r.chapterNumber === tailSecret.chapterIndex,
    )
    expect(matchedTruth).toBeDefined()
    expect(matchedTruth!.heldOutSuffix.trim().length).toBeGreaterThanOrEqual(20)

    // 缺失封存真值时 fail-closed
    const partialSealedPath = join(runDir, "sealed-incomplete.jsonl")
    writeFileSync(
      partialSealedPath,
      sealedRows.slice(0, 2).map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    )
    const missingRes = runNodeCli("scripts/ab-prepare-evidence.mjs", [
      "--arms-dir",
      armsDir,
      "--arms",
      "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
      "--pairs",
      "arm2_vs_arm0,arm2_vs_arm1",
      "--seed",
      String(SEED),
      "--continuation-mode",
      "--sealed-truth",
      partialSealedPath,
      "--out-dir",
      join(runDir, "blind-missing"),
    ])
    expect(missingRes.status).not.toBe(0)
    expect(missingRes.stderr).toContain("缺少盲测样本")

    // 将对应章节 >=16 字符后缀片段注入同一确定性洗牌后位于索引 >= N_ch 的臂文件
    const targetArmFile = join(armsDir, tailSecret.filename)
    const origText = readFileSync(targetArmFile, "utf8")
    writeFileSync(targetArmFile, `${origText}\n${matchedTruth!.heldOutSuffix.trim().slice(0, 20)}`, "utf8")

    const leakRes = runNodeCli("scripts/ab-prepare-evidence.mjs", [
      "--arms-dir",
      armsDir,
      "--arms",
      "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
      "--pairs",
      "arm2_vs_arm0,arm2_vs_arm1",
      "--seed",
      String(SEED),
      "--continuation-mode",
      "--sealed-truth",
      sealedTruthPath,
      "--out-dir",
      join(runDir, "blind-leak"),
    ])
    expect(leakRes.status).not.toBe(0)
    expect(leakRes.stderr).toContain("heldOutSuffix")
  }, 45_000)

  it("ab-prepare-evidence --continuation-mode 保留 GCR 元评论泄漏前缀不静默剥离", () => {
    const runDir = makeTempDir("track-c-cont-gcr-keep-")
    const armsDir = join(runDir, "arms")
    const blindDir = join(runDir, "blind")
    mkdirSync(armsDir, { recursive: true })

    writeFileSync(
      join(armsDir, "book-gcr-ch002-arm0_bare_llm.md"),
      "林远站在门前，听着檐下雨水落下，随后推门走进院落查看脚印。",
      "utf8",
    )
    writeFileSync(
      join(armsDir, "book-gcr-ch002-arm2_post_retrofit.md"),
      [
        "## GCR 记录",
        "首轮反思：需检查时间线与专名对齐。",
        "## 最终文本（供评审使用）",
        "林远握紧青铜钥匙跨过门槛，借着煤油灯照亮石阶上的划痕。",
      ].join("\n"),
      "utf8",
    )

    const res = runNodeCli("scripts/ab-prepare-evidence.mjs", [
      "--arms-dir",
      armsDir,
      "--arms",
      "arm0_bare_llm,arm2_post_retrofit",
      "--pairs",
      "arm2_vs_arm0",
      "--continuation-mode",
      "--seed",
      String(SEED),
      "--out-dir",
      blindDir,
    ])
    expect(res.status, res.stderr).toBe(0)

    const pool = readJson<{ items: Array<{ id: string; text: string }> }>(join(blindDir, "evidence-pool.json"))
    const secretMap = readJson<{ items: Array<{ id: string; arm: string }> }>(join(blindDir, "secret-mapping.json"))
    const arm2Id = secretMap.items.find((s) => s.arm === "arm2_post_retrofit")?.id
    expect(arm2Id).toBeTruthy()
    const arm2Text = pool.items.find((i) => i.id === arm2Id)?.text ?? ""
    expect(arm2Text).toContain("## GCR 记录")
    expect(arm2Text).toContain("首轮反思：需检查时间线与专名对齐。")
    expect(arm2Text).toContain("## 最终文本（供评审使用）")
  })

  it("track-c-cont-judge 与 ab-score-aggregate 通过 caseId+arm、outputFile 与零填充键解析 telemetry P0 失败", () => {
    const runDir = makeTempDir("track-c-cont-tel-keys-")
    const { bookAlpha, bookBeta } = createSyntheticBooks(runDir)
    const { armFixturesPath, judgesCfgPath, ballotsFixturePath } = createFixtureOutputs(runDir)
    const datasetDir = join(runDir, "dataset")
    const armsDir = join(runDir, "arms")
    const blindDir = join(runDir, "blind")
    const judgingDir = join(blindDir, "judges")

    expect(
      runNodeCli("scripts/track-c-cont-build-dataset.mjs", [
        "--books",
        `${bookAlpha},${bookBeta}`,
        "--chapters",
        "2:3",
        "--target-chapter",
        "4",
        "--seed",
        String(SEED),
        "--out-dir",
        datasetDir,
      ]).status,
    ).toBe(0)
    expect(
      runNodeCli("scripts/track-c-cont-run-arms.mjs", [
        "--dataset",
        join(datasetDir, "blind-inputs.jsonl"),
        "--fixture-responses",
        armFixturesPath,
        "--seed",
        String(SEED),
        "--out-dir",
        armsDir,
      ]).status,
    ).toBe(0)
    expect(
      runNodeCli("scripts/ab-prepare-evidence.mjs", [
        "--arms-dir",
        armsDir,
        "--arms",
        "arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit",
        "--pairs",
        "arm2_vs_arm0,arm2_vs_arm1",
        "--seed",
        String(SEED),
        "--out-dir",
        blindDir,
      ]).status,
    ).toBe(0)
    expect(
      runNodeCli("scripts/ab-prepare-judge-pool.mjs", [
        "--evidence-dir",
        blindDir,
        "--judges",
        "3",
        "--swap-pairs",
        "--full-window",
        "--seed",
        String(SEED),
      ]).status,
    ).toBe(0)

    const altTelemetryPath = join(runDir, "arm-telemetry-alt.jsonl")
    writeFileSync(
      altTelemetryPath,
      [
        JSON.stringify({ caseId: "book-alpha-ch002", arm: "arm1_pre_retrofit", p0ConsistencyFailed: true }),
        JSON.stringify({ outputFile: "nested/dir/book-beta-ch002-arm1_pre_retrofit.md", p0ConsistencyFailed: true }),
        JSON.stringify({ bookId: "book-alpha", chapterIndex: 3, arm: "arm1_pre_retrofit", p0ConsistencyFailed: true }),
      ].join("\n") + "\n",
      "utf8",
    )

    const judgeRes = runNodeCli("scripts/track-c-cont-judge.mjs", [
      "--judging-dir",
      judgingDir,
      "--judges-config",
      judgesCfgPath,
      "--generator-family",
      "MiniMax",
      "--telemetry",
      altTelemetryPath,
      "--fixture-ballots",
      ballotsFixturePath,
    ])
    expect(judgeRes.status, judgeRes.stderr).toBe(0)

    const secretMap = readJson<{ items: Array<{ id: string; bookId: string; chapterIndex: number; arm: string }> }>(
      join(blindDir, "secret-mapping.json"),
    )
    const idAlpha2 = secretMap.items.find((s) => s.bookId === "book-alpha" && s.chapterIndex === 2 && s.arm === "arm1_pre_retrofit")?.id
    const idBeta2 = secretMap.items.find((s) => s.bookId === "book-beta" && s.chapterIndex === 2 && s.arm === "arm1_pre_retrofit")?.id
    const idAlpha3 = secretMap.items.find((s) => s.bookId === "book-alpha" && s.chapterIndex === 3 && s.arm === "arm1_pre_retrofit")?.id
    expect([idAlpha2, idBeta2, idAlpha3].every(Boolean)).toBe(true)

    const j1Scores = readJson<{ scores: Array<{ id: string; p0ConsistencyFailed: boolean }> }>(
      join(judgingDir, "judge-1-scores.json"),
    )
    for (const targetId of [idAlpha2, idBeta2, idAlpha3]) {
      expect(j1Scores.scores.find((s) => s.id === targetId)?.p0ConsistencyFailed).toBe(true)
    }

    // 清空裁判侧 p0ConsistencyFailed 与 scorer-ballots.json，单独验证 ab-score-aggregate 从 telemetry 解析
    const cleanBallotsDir = join(runDir, "judges-clean-tel-only")
    cpSync(judgingDir, cleanBallotsDir, { recursive: true })
    rmSync(join(cleanBallotsDir, "scorer-ballots.json"), { force: true })
    for (const num of [1, 2, 3]) {
      const sp = join(cleanBallotsDir, `judge-${num}-scores.json`)
      const doc = readJson<{ judgeId: string; model: string; family: string; scores: Array<{ p0ConsistencyFailed: boolean }> }>(sp)
      for (const row of doc.scores) row.p0ConsistencyFailed = false
      writeFileSync(sp, JSON.stringify(doc, null, 2), "utf8")
    }

    const aggRes = runNodeCli("scripts/ab-score-aggregate.mjs", [
      "--evidence-dir",
      blindDir,
      "--ballots-dir",
      cleanBallotsDir,
      "--telemetry",
      altTelemetryPath,
      "--json",
    ])
    expect(aggRes.status, aggRes.stderr).toBe(0)
    const aggReport = JSON.parse(aggRes.stdout) as {
      p0ConsistencyGate: { vetoedCases: Array<{ pairKey: string; vetoedArm: string }> }
    }
    const vetoedPairKeys = aggReport.p0ConsistencyGate.vetoedCases.map((v) => v.pairKey)
    expect(vetoedPairKeys).toContain("book-alpha:ch2:arm2_vs_arm1")
    expect(vetoedPairKeys).toContain("book-beta:ch2:arm2_vs_arm1")
    expect(vetoedPairKeys).toContain("book-alpha:ch3:arm2_vs_arm1")
  }, 45_000)

  it("track-c-cont-run-arms 拒绝 blind-inputs.jsonl 中的 bookId 路径穿越", () => {
    const runDir = makeTempDir("track-c-cont-traversal-")
    const evilBlindPath = join(runDir, "blind-inputs.jsonl")
    const fixturePath = join(runDir, "fixtures.json")
    const armsOutDir = join(runDir, "arms")

    writeFileSync(
      evilBlindPath,
      JSON.stringify({
        caseId: "evil-ch001",
        bookId: "../escape",
        chapterNumber: 1,
        prefixExcerpt: "林远站在门前仔细观察石阶痕迹，确认周边没有异常动静。",
        targetCharsBand: "short_120_300",
        targetLengthHintChars: 240,
      }) + "\n",
      "utf8",
    )
    writeFileSync(
      fixturePath,
      JSON.stringify({ "evil-ch001": { arm0_bare_llm: "林远推开门走进屋内。" } }),
      "utf8",
    )

    const res = runNodeCli("scripts/track-c-cont-run-arms.mjs", [
      "--dataset",
      evilBlindPath,
      "--arms",
      "arm0_bare_llm",
      "--fixture-responses",
      fixturePath,
      "--out-dir",
      armsOutDir,
    ])
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain("非法 bookId")
    expect(existsSync(join(runDir, "escape-ch001-arm0_bare_llm.md"))).toBe(false)
  })
})
