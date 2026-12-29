// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// Phase 3 Wave 3C：web-novel-craft 轻量元数据索引（仅 frontmatter 字段，不含正文），
// 避免将 51 份 Markdown 指南正文以 eager:true 打入主 JS bundle。正文由 web-novel-craft-raw.ts 按需懒加载。

export interface WebNovelCraftMetadataEntry {
  readonly path: string
  readonly folder: string
  readonly name: string
  readonly description: string
  readonly tags: readonly string[]
  readonly stages?: readonly string[]
}

export const WEB_NOVEL_CRAFT_METADATA: readonly WebNovelCraftMetadataEntry[] = [
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/action-combat-choreography.md",
    "folder": "scene-craft",
    "name": "action-combat-choreography",
    "description": "规范动作与战斗场景的空间站位、力线传导、博弈代价与短句节奏控制",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "action-choreography"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/apocalypse-survival-paradigm.md",
    "folder": "genres",
    "name": "apocalypse-survival-paradigm",
    "description": "末世求生与废土重建题材的物资消耗账本、庇护所防线、人性边界与秩序演化手册",
    "tags": [
      "web-novel-craft",
      "genre",
      "apocalypse-survival"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/chapter-beat-sheet-planning.md",
    "folder": "architecture",
    "name": "chapter-beat-sheet-planning",
    "description": "长篇连载小说单章细纲（Beat Sheet）与张力节拍规划手册，规范单章价值转换、冲突梯度、断章钩子与多章节奏调度。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "chapter-beat-sheet"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/chapter-pacing-and-hooks.md",
    "folder": "editorial-deai",
    "name": "chapter-pacing-and-hooks",
    "description": "长篇连载章节节奏诊断、微张力曲线调控与章末追读钩子去套路化改写手册，面向审稿修订与 De-AI 调音阶段。",
    "tags": [
      "web-novel-craft",
      "editorial-deai",
      "chapter-pacing",
      "hooks"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/character-arc-and-chemistry.md",
    "folder": "editorial-deai",
    "name": "character-arc-and-chemistry",
    "description": "人物弧光质感与对手戏化学反应修辞手册，治理 AI 角色扁平化、圣母说教腔及语音指纹同质化问题。",
    "tags": [
      "web-novel-craft",
      "de-ai",
      "editorial",
      "character-chemistry"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/cliche-blacklist-and-rewrites.md",
    "folder": "editorial-deai",
    "name": "cliche-blacklist-and-rewrites",
    "description": "网文陈词滥调黑名单与场景化重写手册，系统整治微表情套路、生理反应流水线与廉价气氛八股。",
    "tags": [
      "web-novel-craft",
      "de-ai",
      "editorial",
      "cliche-blacklist"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/breather-chapters-and-deceleration.md",
    "folder": "serialization-ops",
    "name": "craft-breather-chapters",
    "description": "高潮后的缓冲章与日常调速艺术：战利品清算、人情余温、暗线播种与防审美疲劳。",
    "tags": [
      "web-novel-craft",
      "pacing",
      "breather",
      "daily-life"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/cliffhanger-taxonomy-matrix.md",
    "folder": "serialization-ops",
    "name": "craft-cliffhanger-taxonomy",
    "description": "章末断章与悬念钩子 12 型分类矩阵：精准控制期待感而非廉价强行截断。",
    "tags": [
      "web-novel-craft",
      "cliffhanger",
      "hooks",
      "retention"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/combat-economy-and-terrain.md",
    "folder": "serialization-ops",
    "name": "craft-combat-economy",
    "description": "战术地形与战斗资源消耗设计：以体能、弹药、灵力、伤势与环境互动取代站桩对波。",
    "tags": [
      "web-novel-craft",
      "combat",
      "tactics",
      "action"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/dialogue-negotiation-tactics.md",
    "folder": "serialization-ops",
    "name": "craft-dialogue-negotiation",
    "description": "谈判桌与言语交锋微操指南：锚定效应、沉默施压、揭底牌时机与留后手话术。",
    "tags": [
      "web-novel-craft",
      "dialogue",
      "negotiation",
      "tension"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/dual-timeline-mystery-weaving.md",
    "folder": "serialization-ops",
    "name": "craft-dual-timeline-mystery",
    "description": "双时间线与伏笔反转编织法：线索公平投放、误导红鲱鱼设计与双时态正史核对。",
    "tags": [
      "web-novel-craft",
      "mystery",
      "timeline",
      "foreshadowing"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/economy-and-logistics-worldbuilding.md",
    "folder": "serialization-ops",
    "name": "craft-economy-logistics",
    "description": "世界观经济、粮草与资源供给线设计：用稀缺货币、税制与物流瓶颈驱动真实剧情冲突。",
    "tags": [
      "web-novel-craft",
      "worldbuilding",
      "economy",
      "logistics"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/ending-and-epilogue-closure.md",
    "folder": "serialization-ops",
    "name": "craft-ending-epilogue",
    "description": "长篇大结局与番外收束手册：回收全部核心伏笔、兑现角色终极抉择与避免烂尾仓促。",
    "tags": [
      "web-novel-craft",
      "ending",
      "epilogue",
      "closure"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/ensemble-cast-spotlight-rotation.md",
    "folder": "serialization-ops",
    "name": "craft-ensemble-spotlight",
    "description": "长篇群像戏聚光灯轮换术：防止配角工具人化、控制出场间隔与多主角弧光交错。",
    "tags": [
      "web-novel-craft",
      "ensemble",
      "characters",
      "structure"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/golden-chapter-retention-engineering.md",
    "folder": "serialization-ops",
    "name": "craft-golden-chapter-retention",
    "description": "黄金三章与前三十章追读留存工程：开篇抛钩、期待感兑现周期与试水推转化率控制。",
    "tags": [
      "web-novel-craft",
      "serialization",
      "retention",
      "opening"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/arc-midpoint-reversal-design.md",
    "folder": "serialization-ops",
    "name": "craft-midpoint-reversal",
    "description": "中段大反转（Midpoint Shift）工程：让主角从被动应对转为主动入局的关键转折设计。",
    "tags": [
      "web-novel-craft",
      "midpoint",
      "structure",
      "turning-point"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/political-intrigue-mechanics.md",
    "folder": "serialization-ops",
    "name": "craft-political-intrigue",
    "description": "权谋与多方博弈结构设计：利益三角、信息不对称、借刀杀人、替罪羊与筹码置换。",
    "tags": [
      "web-novel-craft",
      "intrigue",
      "politics",
      "strategy"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/power-creep-recovery-playbook.md",
    "folder": "serialization-ops",
    "name": "craft-power-creep-recovery",
    "description": "战力崩坏止损与境界换图重塑指南：软重置、规则博弈替代数值对撞与旧体系保值。",
    "tags": [
      "web-novel-craft",
      "power-system",
      "balance",
      "longform"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/antagonist-scheme-ledger.md",
    "folder": "templates",
    "name": "craft-template-antagonist-scheme-ledger",
    "description": "净室原创写作结构化模板「高智商反派资源网与反制预案账本模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "antagonist-scheme-ledger"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/book-bible-master-template.md",
    "folder": "templates",
    "name": "craft-template-book-bible-master-template",
    "description": "净室原创写作结构化模板「百万字长篇系列总设定圣经模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "book-bible-master-template"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/character-7d-dossier-template.md",
    "folder": "templates",
    "name": "craft-template-character-7d-dossier-template",
    "description": "净室原创写作结构化模板「主角与核心配角七维人格光环建档模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "character-7d-dossier-template"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/faction-geopolitics-matrix.md",
    "folder": "templates",
    "name": "craft-template-faction-geopolitics-matrix",
    "description": "净室原创写作结构化模板「多方势力地缘、经济与利益摩擦矩阵模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "faction-geopolitics-matrix"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/foreshadowing-bitemporal-ledger.md",
    "folder": "templates",
    "name": "craft-template-foreshadowing-bitemporal-ledger",
    "description": "净室原创写作结构化模板「双时态伏笔埋设—推进—回收台账模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "foreshadowing-bitemporal-ledger"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/golden-three-chapters-blueprint.md",
    "folder": "templates",
    "name": "craft-template-golden-three-chapters-blueprint",
    "description": "净室原创写作结构化模板「黄金三章高留存开篇节拍表模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "golden-three-chapters-blueprint"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/mystery-clue-fairness-chart.md",
    "folder": "templates",
    "name": "craft-template-mystery-clue-fairness-chart",
    "description": "净室原创写作结构化模板「推理悬疑公平线索与时间表核验表模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "mystery-clue-fairness-chart"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/pre-publish-quality-gate-sheet.md",
    "folder": "templates",
    "name": "craft-template-pre-publish-quality-gate-sheet",
    "description": "净室原创写作结构化模板「单章出稿前 13 阶段与零模型门禁终检表模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "pre-publish-quality-gate-sheet"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/scene-beat-conflict-sheet.md",
    "folder": "templates",
    "name": "craft-template-scene-beat-conflict-sheet",
    "description": "净室原创写作结构化模板「单章三幕场景节拍与阻力核算表模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "scene-beat-conflict-sheet"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/templates/volume-blueprint-template.md",
    "folder": "templates",
    "name": "craft-template-volume-blueprint-template",
    "description": "净室原创写作结构化模板「单卷 20—30 万字剧情弧与高潮汇流蓝图模板」，可直接复制到项目 wiki/ 或大纲目录使用。",
    "tags": [
      "web-novel-craft",
      "template",
      "volume-blueprint-template"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/villain-competence-engineering.md",
    "folder": "serialization-ops",
    "name": "craft-villain-competence",
    "description": "高智商反派与势均力敌对手塑造：反派资源网、反制预案、阶段性胜利与体面退场。",
    "tags": [
      "web-novel-craft",
      "villain",
      "antagonist",
      "conflict"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/serialization-ops/volume-climax-choreography.md",
    "folder": "serialization-ops",
    "name": "craft-volume-climax-choreography",
    "description": "卷末大高潮交响编排：多线汇流、底牌交错掀开、代价兑现与下一卷新地图无缝接轨。",
    "tags": [
      "web-novel-craft",
      "climax",
      "volume",
      "pacing"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/dialogue-subtext-voice.md",
    "folder": "scene-craft",
    "name": "dialogue-subtext-voice",
    "description": "强化人物对白中的潜台词博弈、话语权拉扯与不可互换的个人声纹塑造",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "dialogue-subtext"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/editorial-revision-playbook.md",
    "folder": "editorial-deai",
    "name": "editorial-revision-playbook",
    "description": "四遍法编辑台精修作业手册，规范审校、微创改写与终稿输出的门禁流程、视角守恒及防过度改写边界。",
    "tags": [
      "web-novel-craft",
      "de-ai",
      "editorial",
      "revision-playbook"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/emotional-hooks-pacing-curve.md",
    "folder": "scene-craft",
    "name": "emotional-hooks-pacing-curve",
    "description": "控制单章与跨章情绪波形、泄压间隔与五大章末钩子的追读牵引机制",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "pacing-hooks"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/faction-conflict-matrix.md",
    "folder": "architecture",
    "name": "faction-conflict-matrix",
    "description": "长篇网络小说势力格局与多方博弈矩阵手册，规范利益诉求、资源依存、动态博弈推演与防降智反派护栏。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "faction-conflict"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/fine-grained-deai-lexicon.md",
    "folder": "editorial-deai",
    "name": "fine-grained-deai-lexicon",
    "description": "面向中文网文的细粒度去 AI 词表与微观词法替换手册，覆盖高危过渡词、虚化情绪词与感官动词分级治理。",
    "tags": [
      "web-novel-craft",
      "de-ai",
      "editorial",
      "lexicon"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/foreshadowing-payoff-ledger.md",
    "folder": "scene-craft",
    "name": "foreshadowing-payoff-ledger",
    "description": "建立长篇伏笔台账与四步埋线回收协议，实现「事前自然伪装、事后直呼必然」的高收益反转",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "foreshadowing-payoff"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/golden-three-chapters-opening.md",
    "folder": "scene-craft",
    "name": "golden-three-chapters-opening",
    "description": "拆解网文黄金前三章的注意力经济、冲突切入、金手指兑现与跨章钩子设计法则",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "opening-craft"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/hard-scifi-world-paradigm.md",
    "folder": "genres",
    "name": "hard-scifi-world-paradigm",
    "description": "硬科幻世界观构建、技术铁律约束、奇观敬畏感与文明尺度的连载创作指南",
    "tags": [
      "web-novel-craft",
      "genre",
      "hard-scifi"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/historical-strategy-paradigm.md",
    "folder": "genres",
    "name": "historical-strategy-paradigm",
    "description": "历史架空与权谋争霸题材的制度约束、后勤账本、派系博弈与时代厚重感手册",
    "tags": [
      "web-novel-craft",
      "genre",
      "historical-strategy"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/light-novel-character-paradigm.md",
    "folder": "genres",
    "name": "light-novel-character-paradigm",
    "description": "轻小说与群像角色驱动题材的萌点反差、人际张力网、吐槽节奏与情感兑现指南",
    "tags": [
      "web-novel-craft",
      "genre",
      "light-novel"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/longform-book-volume-outline.md",
    "folder": "architecture",
    "name": "longform-book-volume-outline",
    "description": "百万字级长篇小说全书总纲与分卷大纲架构手册，涵盖核心母题、双线推进、卷级闭环设计及防注水防烂尾机制。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "book-volume-outline"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/multi-pov-information-asymmetry.md",
    "folder": "architecture",
    "name": "multi-pov-information-asymmetry",
    "description": "长篇多视角（Multi-POV）信息不对称架构、角色认知边界账本与悬念张力分配指南，防范全知泄密与跨视角穿帮。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "multi-pov",
      "cognitive-boundary"
    ],
    "stages": [
      "planning",
      "writing",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/power-system-balancing.md",
    "folder": "architecture",
    "name": "power-system-balancing",
    "description": "长篇网络小说力量体系设计与战力平衡手册，建立阶位锚定、代价转换、克制矩阵及防战力通胀审计机制。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "power-system"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/scene-craft/sensory-scene-immersion.md",
    "folder": "scene-craft",
    "name": "sensory-scene-immersion",
    "description": "建立具身感官写作模型，通过视角过滤、动词化感官与微环境变化构建强沉浸场景",
    "tags": [
      "web-novel-craft",
      "scene-craft",
      "sensory-immersion"
    ],
    "stages": [
      "drafting",
      "rewrite",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/editorial-deai/sentence-rhythm-diagnostics.md",
    "folder": "editorial-deai",
    "name": "sentence-rhythm-diagnostics",
    "description": "中文网文句法节奏诊断与段落呼吸感调控手册，量化排查均等长句麻木症、排比泛滥与对白标签失衡。",
    "tags": [
      "web-novel-craft",
      "de-ai",
      "editorial",
      "sentence-rhythm"
    ],
    "stages": [
      "review",
      "rewrite",
      "output"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/suspense-mystery-paradigm.md",
    "folder": "genres",
    "name": "suspense-mystery-paradigm",
    "description": "悬疑推理与规则诡计题材的线索投放、红鲱鱼误导与信息差闭环创作手册",
    "tags": [
      "web-novel-craft",
      "genre",
      "suspense-mystery"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/timeline-canon-continuity.md",
    "folder": "architecture",
    "name": "timeline-canon-continuity",
    "description": "长篇连载小说时间线账本、正典事实库维护与防吃书（Retcon）校验手册，确保跨卷时空逻辑、人物认知边界与伏笔闭环。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "timeline-canon"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/urban-career-business-paradigm.md",
    "folder": "genres",
    "name": "urban-career-business-paradigm",
    "description": "都市职场与商战创业题材的信息差博弈、现金流约束与现实逻辑锚点创作手册",
    "tags": [
      "web-novel-craft",
      "genre",
      "urban-business"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/_shared/SERIALIZATION-AND-TEMPLATE-PROTOCOL.md",
    "folder": "_shared",
    "name": "web-novel-craft-shared-serialization-and-template-protocol",
    "description": "Web-Novel-Craft 共享协议：长篇连载工程四大力学模型、四阶段推进模板、13 阶段深写协同与结构化工作区模板规范。",
    "tags": [
      "web-novel-craft",
      "shared-protocol",
      "serialization-ops",
      "templates"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/architecture/worldbuilding-constitution-guide.md",
    "folder": "architecture",
    "name": "worldbuilding-constitution-guide",
    "description": "长篇网络小说世界观根本大法架构手册，规范底层公理、社会生态推导与跨卷设定防崩塌守则。",
    "tags": [
      "web-novel-craft",
      "architecture",
      "worldbuilding"
    ],
    "stages": [
      "planning",
      "review"
    ]
  },
  {
    "path": "../../../../skills/web-novel-craft/genres/xuanhuan-xianxia-paradigm.md",
    "folder": "genres",
    "name": "xuanhuan-xianxia-paradigm",
    "description": "玄幻与仙侠长篇连载的境界节奏、因果代价、冲突阶梯与爽点闭环创作指南",
    "tags": [
      "web-novel-craft",
      "genre",
      "xuanhuan-xianxia"
    ],
    "stages": [
      "planning",
      "drafting",
      "review"
    ]
  }
] as const
