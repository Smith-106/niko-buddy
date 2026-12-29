// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// Phase 3 Wave 3C：SkillHub 轻量元数据索引（仅 name/description/folder/path，不含正文），
// 避免将 99 份 SKILL.md 正文以 eager:true 打入主 JS bundle。正文由 skill-hub-seed.ts 按需懒加载。

export interface SkillHubMetadataEntry {
  readonly path: string
  readonly folder: string
  readonly name: string
  readonly description: string
}

export const SKILL_HUB_METADATA: readonly SkillHubMetadataEntry[] = [
  {
    "path": "../../../../skills/SkillHub/QualitySkill/aigc-platform-compliance-kit/SKILL.md",
    "folder": "QualitySkill",
    "name": "aigc-platform-compliance-kit",
    "description": "中文网文平台（起点/番茄/晋江）AIGC 风控三门特征、法规标识要求、文本对冲技法与原创自证留痕包。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/anti-ai-polish/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "anti-ai-polish",
    "description": "Use when revising fiction to reduce AI-like prose, template phrasing, explanatory narration, generic summaries, or mechanical emotional writing."
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-attribute-positioning/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-attribute-positioning",
    "description": "当单章缺少清晰的情绪标签、章节属性、章节功能、读者期待或存在理由时使用；适用于章节定位、情绪标签、章节属性、这一章该写什么、过渡章、高潮章、反转章等请求；不用于正文润色。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-emotion-curve/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-emotion-curve",
    "description": "当单章需要设计情绪节奏、情绪起伏、读者感受控制，或需要修复章节太平、太炸、憋屈无释放等问题时使用；适用于情绪线、情绪曲线、情绪节奏、爽点释放等请求；不用于全书情绪规划。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-foreshadow-hook/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-foreshadow-hook",
    "description": "当单章需要设计伏笔、线索回收、下一章钩子、悬念结尾或追读理由时使用；适用于伏笔、钩子、结尾、追读、下一章、回收旧坑、挖新坑等请求；不用于不需要延续钩子的封闭独立场景。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-four-beat-flow/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-four-beat-flow",
    "description": "当单章需要可执行的四段式结构、场景推进或节奏规划时使用；适用于四段式、开篇入戏、中段冲突、核心爆点、结尾钩子、章节节奏等请求；应在章节定位和浓缩剧情关键词明确后使用。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-keyword-conditions/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-keyword-conditions",
    "description": "当单章已有大概目的，但缺少可落地的浓缩剧情、关键词、必要条件、相遇逻辑、意外原因、关键道具或场景材料时使用；适用于关键词、必要条件、浓缩剧情、场景条件、相遇设计、意外原因等请求；应在章节定位明确后使用。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-outline-assembler/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-outline-assembler",
    "description": "当章节定位、浓缩剧情关键词、四段式、情绪曲线、画面细节、伏笔钩子需要合并成一个可写作章纲时使用；适用于汇总章纲、完整章纲、合并章纲、可写作章纲等请求；应在主要组件存在后使用。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-outline-builder/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-outline-builder",
    "description": "当用户需要把小说大纲、分卷大纲、上一章状态或一个章节灵感整理成可写作的单章章纲时使用；适用于章纲、单章细纲、章节推进、下一章怎么写、这一章怎么写等请求；不用于全书大纲或正文润色。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/chapter-visual-detail/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "chapter-visual-detail",
    "description": "当章纲或场景缺少画面感、具体细节、动作微细节、环境情绪或信息暗线时使用；适用于画面感、细节、动作细节、环境细节、暗线细节、写得空等请求；不单独用于抽象剧情规划。"
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/character-antagonist-mirror-and-pressure/SKILL.md",
    "folder": "JueseSkill",
    "name": "character-antagonist-mirror-and-pressure",
    "description": "高魅力宿敌镜像与四级压迫反派系统：设计阶段 Boss、核心宿敌、对立阵营或修复「反派降智/像经验包」问题时使用；构建反派自洽信念、主角暗面镜像、四级压迫梯度与优雅退场法。"
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/character-design/SKILL.md",
    "folder": "JueseSkill",
    "name": "character-design",
    "description": "Use when designing protagonists, heroines, villains, supporting roles, motivations, fears, beliefs, flaws, or character arcs."
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/character-ensemble-ecology-and-chemistry/SKILL.md",
    "folder": "JueseSkill",
    "name": "character-ensemble-ecology-and-chemistry",
    "description": "群像卡司生态位与化学反应矩阵：在设计多主角、小队阵容、宗门/组织群像或编写多人对手戏时使用；分配六大叙事生态位、构建三角冲突关系网，杜绝配角工具人化与群戏抢戏失焦。"
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/character-graceful-exit-and-legacy-arc/SKILL.md",
    "folder": "JueseSkill",
    "name": "character-graceful-exit-and-legacy-arc",
    "description": "群像人物优雅退场、牺牲美学与精神遗产：安排重要配角/导师/盟友/宿敌战死、隐退或暂别主线时使用；防止无效发刀与角色烂尾，用「因果闭环 + 生前未竟微小日常 + 遗产交接」最大化余韵与弧光推力。"
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/character-voice-fingerprint-and-micro-actions/SKILL.md",
    "folder": "JueseSkill",
    "name": "character-voice-fingerprint-and-micro-actions",
    "description": "角色语言指纹、社交面具与躯体微动作设计：写多人对话、修掉「全员一个腔调/AI 翻译腔」或强化角色辨识度时使用；为每个核心人物建立遮名可辨的语言特征、公开/私下两套语态与压力微动作。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/combat-action/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "combat-action",
    "description": "Use when writing combat, action scenes, duels, power display, tactical fights, or high-martial battle chapters."
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/craft-cinematic-blocking-and-sensory-immersion/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "craft-cinematic-blocking-and-sensory-immersion",
    "description": "电影感镜头调度、五感通感与时代道具切片法：编写重头场景、动作打斗、历史/异世界氛围浸入或修复「画面干瘪/像大纲/静态说明文」时使用；以四景别切换、动态描写与非视觉感官锚点拉满代入感。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/craft-combat-tactics-and-terrain-chess/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "craft-combat-tactics-and-terrain-chess",
    "description": "高潮战斗调度与地形机关博弈棋局：编写核心生死战、跨阶反杀、多人混战或动作名场面时使用；打破玄幻武侠纯数值对波疲劳，从距离/地形/视野/体力消耗/心理诈术五维写出张力与质感。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/craft-dialogue-sparring-and-status-play/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "craft-dialogue-sparring-and-status-play",
    "description": "高手对白交锋、地位逆转与话语压迫学：编写针锋相对的嘴炮博弈、上位者问责、套话试探、公堂辩驳或装逼打脸文戏时使用；通过地位差攻防、答非所问、借力打力与一话双用写出极强阅读爽感。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/craft-emotional-tension-and-crisis-escalation/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "craft-emotional-tension-and-crisis-escalation",
    "description": "情感张力曲线、危机阶梯升级、受压抑情绪微信号与防狗血煽情：用于章纲情绪编排与高压对手戏设计，通过非语言信号、共情杠杆与心理学真实性拉升读者代入感。"
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/craft-faction-politics-and-conspiracy/SKILL.md",
    "folder": "SheDingSkill",
    "name": "craft-faction-politics-and-conspiracy",
    "description": "多势力政治权谋与阳谋陷阱大手法：编排朝堂派系、宗门内斗、多势力结盟背刺与谈判博弈时使用；通过利益铁三角、阳谋二选一模型、代理人冲突与底牌出牌顺序写出高可信度智斗权力戏。"
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/craft-midbook-midpoint-and-climax-architecture/SKILL.md",
    "folder": "DagangSkill",
    "name": "craft-midbook-midpoint-and-climax-architecture",
    "description": "长篇中段防塌陷、中点反转（Midpoint）、TRDs 转折与高潮危机兑现架构：用于卷纲/总纲中后段结构诊断与重构，解决第二幕拖沓失速、反转生硬与反高潮问题。"
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/craft-mystery-clue-fairplay-and-red-herring/SKILL.md",
    "folder": "SheDingSkill",
    "name": "craft-mystery-clue-fairplay-and-red-herring",
    "description": "悬疑与推理公平线索、核诡信息结构、红鲱鱼防廉价纪律与零巧合原则：用于设计规则怪谈、探案推理、幕后黑手、多方信息差博弈及反转伏笔审计，杜绝机械降神与无因果误导。"
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/craft-opening-hook-promise-and-inciting-incident/SKILL.md",
    "folder": "DagangSkill",
    "name": "craft-opening-hook-promise-and-inciting-incident",
    "description": "小说开篇契约、LOCK 冲突建模与激励事件切入：用于设计总纲开局、黄金三章、第一页钩子或重构「前几千字平淡慢热/堆砌前史」的开篇；以撕开稳态、三重死亡赌注与读者契约兑现为核心。"
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/craft-power-economy-and-map-escalation/SKILL.md",
    "folder": "SheDingSkill",
    "name": "craft-power-economy-and-map-escalation",
    "description": "力量体系、社会经济生态与长篇换地图防崩盘：搭建修炼/超凡/科技/金手指体系、设计势力资源垄断，或长篇跨卷换地图升级时使用；防数值通胀、防旧人物废纸化、让设定自带冲突发动机。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/craft-scene-sequel-beats-and-pov-discipline/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "craft-scene-sequel-beats-and-pov-discipline",
    "description": "场景行动-反应节拍（Beat）、Scene-Sequel 呼吸节奏、章末悬崖挂壁与单一视角防游离纪律：正文起草与逐章审稿必用，专治「场景平推注水/人物策略原地打转/同场景多脑内窥视」。"
  },
  {
    "path": "../../../../skills/SkillHub/QualitySkill/craft-self-editing-revision-and-prose-tightening/SKILL.md",
    "folder": "QualitySkill",
    "name": "craft-self-editing-revision-and-prose-tightening",
    "description": "小说自编辑、二稿删水提纯、叙事镜头校准与句法韵律精修：用于完稿后的结构勇断、Show vs Tell 替换、过滤词清理与句长节奏打磨（严守 P0 连续性不退让）。"
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/craft-worldview-coherence-and-belief-arc/SKILL.md",
    "folder": "SheDingSkill",
    "name": "craft-worldview-coherence-and-belief-arc",
    "description": "世界观内在同一性、力量/魔法八问代价律与主角误信演化弧：用于设计奇幻/科幻/修真/规则类世界底座，防止「战力崩坏、机械降神、百科旅游手册式倾倒设定」与人物脱离世界脱节。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/detect-ai-flavor-nine-signals/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "detect-ai-flavor-nine-signals",
    "description": "对网文/小说章节执行九信号 AI 味诊断、prose-review 15 分双锚校验、L1 机械 slop 清除与去 AI 味八步手术式重写（对齐 niko-buddy P1 Anti-AI 门禁）。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/dialogue-emotion/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "dialogue-emotion",
    "description": "Use when writing or revising dialogue, emotional beats, subtext, relationship tension, or character voice in fiction."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/entertainment-livestream-esports/SKILL.md",
    "folder": "TicaiSkill",
    "name": "entertainment-livestream-esports",
    "description": "Use when generating or analyzing entertainment industry, livestream, account operation, esports, performance, or public-feedback outlines."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/faction-system/SKILL.md",
    "folder": "SheDingSkill",
    "name": "faction-system",
    "description": "Use when designing factions, sects, families, companies, agencies, organizations, camps, rivals, or political power structures."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/family-drama-short/SKILL.md",
    "folder": "TicaiSkill",
    "name": "family-drama-short",
    "description": "Use when generating or analyzing short family-drama, social reality, revenge-face-slap, ordinary-person counterattack, or世情 short outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/farming-business-adventure/SKILL.md",
    "folder": "TicaiSkill",
    "name": "farming-business-adventure",
    "description": "Use when generating or analyzing farming, business, management, trade, merchant, settlement, or adventure-economy outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-book-transmigration/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-book-transmigration",
    "description": "Use when generating or analyzing female-oriented book transmigration, cannon-fodder awakening, plot correction, villain rescue, or original-story reversal outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-chasing-wife/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-chasing-wife",
    "description": "Use when generating or analyzing female-oriented chasing-wife, regret, crematorium romance, dog-blood romance, or hurt-comfort reversal outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-family-pampering-child/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-family-pampering-child",
    "description": "Use when generating or analyzing female-oriented family pampering,团宠, cute child, found family, mistaken identity, or healing family outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-farming-business/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-farming-business",
    "description": "Use when generating or analyzing female-oriented farming, business building, household management, countryside entrepreneurship, or ancient/period commerce outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-house-palace/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-house-palace",
    "description": "Use when generating or analyzing female-oriented ancient romance, house fighting, palace fighting, rebirth revenge, or power-in-family outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-modern-romance/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-modern-romance",
    "description": "Use when generating or analyzing female-oriented modern romance, modern imagination, relationship, marriage, or contemporary emotional outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-mystery-republic/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-mystery-republic",
    "description": "Use when generating or analyzing female-oriented suspense, mystery romance, Republican-era romance, investigation romance, or emotional mystery outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-period-rebirth/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-period-rebirth",
    "description": "Use when generating or analyzing female-oriented period,年代, rebirth, family counterattack, marriage choice, or era-specific romance outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-possessive-romance/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-possessive-romance",
    "description": "Use when generating or analyzing female-oriented possessive romance, forced love, power-difference romance, emotional control, or strong push-pull outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-rebirth-revenge/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-rebirth-revenge",
    "description": "Use when generating or analyzing female-oriented rebirth revenge, information-gap counterattack, family betrayal, marriage reversal, or layered revenge outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-rich-family-ceo/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-rich-family-ceo",
    "description": "Use when generating or analyzing female-oriented rich-family, CEO, elite romance, arranged marriage, or sweet-pet power romance outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-secret-love-reunion/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-secret-love-reunion",
    "description": "Use when generating or analyzing female-oriented secret love, long-time crush, reunion romance, broken mirror, second chance, or emotional healing outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-substitute-romance/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-substitute-romance",
    "description": "Use when generating or analyzing substitute romance, white-moonlight, mistaken identity, identity reversal, or self-worth awakening outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-workplace-youth-sweet/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-workplace-youth-sweet",
    "description": "Use when generating or analyzing workplace romance, youth sweet romance, campus romance, healing romance, or soft emotional growth outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/female-xuanhuan-fantasy/SKILL.md",
    "folder": "TicaiSkill",
    "name": "female-xuanhuan-fantasy",
    "description": "Use when generating or analyzing female-oriented fantasy, xianxia romance, fantasy romance, or cultivation romance outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/foreshadowing-suspense/SKILL.md",
    "folder": "SheDingSkill",
    "name": "foreshadowing-suspense",
    "description": "Use when designing foreshadowing, clues, suspense, reveals, mystery payoff, hidden identity, or information-release rhythm."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/idea-market-positioning/SKILL.md",
    "folder": "SheDingSkill",
    "name": "idea-market-positioning",
    "description": "Use when turning a raw story idea into genre positioning, audience promise, selling points, emotional direction, or project-start evaluation."
  },
  {
    "path": "../../../../skills/SkillHub/XingshiSkill/interactive-film/SKILL.md",
    "folder": "XingshiSkill",
    "name": "interactive-film",
    "description": "Use when designing or exporting interactive film / choose-your-path game stories. Structures story as ink-compatible node graph (knot/stitch/choice/end) with choices and emotional evaluation."
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/long-form-drafting/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "long-form-drafting",
    "description": "Use when writing long-form serial-fiction chapters from confirmed outlines, chapter outlines, previous chapter endings, or serial continuity constraints."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-beast-taming/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-beast-taming",
    "description": "Use when generating or analyzing male-oriented beast taming, pet evolution, monster partner, creature collection, or battle companion outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-behind-the-scenes/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-behind-the-scenes",
    "description": "Use when generating or analyzing male-oriented behind-the-scenes, mastermind, hidden controller, organization puppet, or secret-layout outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-history-alt-history/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-history-alt-history",
    "description": "Use when generating or analyzing history, alternate history, war spy, period, or knowledge-gap driven outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-infinite-sci-fi-apocalypse/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-infinite-sci-fi-apocalypse",
    "description": "Use when generating or analyzing infinite-flow, sci-fi, apocalypse, survival, game-instance, or mission-based speculative outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-longevity-flow/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-longevity-flow",
    "description": "Use when generating or analyzing male-oriented longevity, immortal watcher, time-span, generation change, or long-life cultivation outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-lord-building/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-lord-building",
    "description": "Use when generating or analyzing male-oriented lord, territory building, kingdom management, base construction, farming-war, or infrastructure expansion outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-mortal-cultivation/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-mortal-cultivation",
    "description": "Use when generating or analyzing male-oriented mortal cultivation, cautious survival, low-talent progression, resource calculation, or凡人流 outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-simulator-loop/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-simulator-loop",
    "description": "Use when generating or analyzing male-oriented simulator, life simulation, repeated deduction, future preview, save-load, or loop-based outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-son-in-law-counterattack/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-son-in-law-counterattack",
    "description": "Use when generating or analyzing male-oriented son-in-law, hidden identity, family humiliation, counterattack, or social face-slap outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-urban-highmartial/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-urban-highmartial",
    "description": "Use when generating or analyzing male-oriented urban, urban ability, urban high-martial, spiritual-revival, or modern power fantasy outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-urban-system/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-urban-system",
    "description": "Use when generating or analyzing male-oriented urban imagination, system-flow, cheat, golden-finger, or concept-driven serial-fiction outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-villain-protagonist/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-villain-protagonist",
    "description": "Use when generating or analyzing male-oriented villain protagonist, counter-fate, anti-hero, fate stealing, or original-protagonist opposition outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/male-xuanhuan-xianxia/SKILL.md",
    "folder": "TicaiSkill",
    "name": "male-xuanhuan-xianxia",
    "description": "Use when generating or analyzing male-oriented xuanhuan, xianxia, cultivation, high-martial, or upgrade fantasy outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/map-progression/SKILL.md",
    "folder": "SheDingSkill",
    "name": "map-progression",
    "description": "Use when designing maps, location changes, new stages, city-to-world expansion, dungeon progression, or environment upgrades."
  },
  {
    "path": "../../../../skills/SkillHub/QualitySkill/novel-continuity-p0-gate-audit/SKILL.md",
    "folder": "QualitySkill",
    "name": "novel-continuity-p0-gate-audit",
    "description": "长篇小说 P0 一致性硬门禁审计：核查人物生死在场、时间线空间守恒、伏笔台账（3 章逾期告警）、公平线索链与主从弧连续性（对齐 niko-buddy T23/T24 continuity-pack）。"
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/novel-craft-school-and-expert-selector/SKILL.md",
    "folder": "DagangSkill",
    "name": "novel-craft-school-and-expert-selector",
    "description": "写作专家、大写作手法与角色体系自适应配装总控：新书立项、切换分卷风格、或不确定该启用哪些 Skills/Rules 时调用；按题材、阶段与叙事基调自动推荐最优专家+大手法+角色框架组合并规避风格冲突。"
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/novel-dual-kb-research-and-injection/SKILL.md",
    "folder": "SheDingSkill",
    "name": "novel-dual-kb-research-and-injection",
    "description": "niko-buddy 多层知识库（LanceDB 本书记忆 + WeKnora 小说三库[写作技法库/小说素材与人文库/理工与计算机库] + Nowledge Mem）精确分流路由、防幻觉核验与冰山法则无痕注入工作流。"
  },
  {
    "path": "../../../../skills/SkillHub/QualitySkill/novel-finale-three-precepts-audit/SKILL.md",
    "folder": "QualitySkill",
    "name": "novel-finale-three-precepts-audit",
    "description": "终局高潮与卷末/全书收束终审：核验王祥「结局三戒」、禁机械降神、主从线回收闭环与终局章告警升格（对齐 niko-buddy T23/T28 finale-three-precepts）。"
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/novel-ghost-wound-and-wish-motive-chain/SKILL.md",
    "folder": "JueseSkill",
    "name": "novel-ghost-wound-and-wish-motive-chain",
    "description": "用「幽灵/旧伤外化」「愿望-动机-行动链」与「单角色 ≤ 2 个显著细节书签」塑造立体人物（对齐 niko-buddy T28 技法包）。"
  },
  {
    "path": "../../../../skills/SkillHub/ZhanggangSkill/novel-thrill-loop-delay-pacing/SKILL.md",
    "folder": "ZhanggangSkill",
    "name": "novel-thrill-loop-delay-pacing",
    "description": "编排长篇小说的爽点循环、危机延宕、张弛曲线、四型断章与中段防塌陷诊断（融合王祥《网络文学创作原理》与 niko-buddy T28 量化门禁）。"
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/outline-final-assembler/SKILL.md",
    "folder": "DagangSkill",
    "name": "outline-final-assembler",
    "description": "Use when all major novel outline components exist and need to be merged into a complete usable outline, or when checking whether the outline is ready for the opening three chapters. Trigger on 合并大纲, 完整大纲, 黄金三章, 开篇检查, outline assembly. Do not use before plot, hook, goals, character, cast, and worldbuilding are present."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/outline-master-builder/SKILL.md",
    "folder": "DagangSkill",
    "name": "outline-master-builder",
    "description": "Use when the user wants to write genre fiction, serial fiction, or a novel outline and needs AI to guide them from a rough idea to a usable complete outline. Also use when the user says 大纲, 小说大纲, 网文大纲, 开书, 设定太乱, 不知道怎么写大纲. Do not use for pure summary, literary critique, or editing finished prose."
  },
  {
    "path": "../../../../skills/SkillHub/QualitySkill/outline-quality-check/SKILL.md",
    "folder": "QualitySkill",
    "name": "outline-quality-check",
    "description": "Use when AI outline, chapter outline, character, setting, foreshadowing, or outline save requests need quality review before storage or follow-up generation."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/outline-supporting-cast/SKILL.md",
    "folder": "DagangSkill",
    "name": "outline-supporting-cast",
    "description": "Use when a novel outline needs supporting characters that serve the protagonist and mainline, including mentor, love interest, benefactor, loyal subordinate, rival, antagonist, or partner. Trigger on 配角, 角色关系, 师傅, 女主, 贵人, 下属, 反派, supporting cast. Do not use before protagonist design exists."
  },
  {
    "path": "../../../../skills/SkillHub/XingshiSkill/play-world/SKILL.md",
    "folder": "XingshiSkill",
    "name": "play-world",
    "description": "Use when running, replaying, or debugging an interactive story play session. Steps through the story graph one node at a time, renders frames for the player, and supports crash-resume replay."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/power-system/SKILL.md",
    "folder": "SheDingSkill",
    "name": "power-system",
    "description": "Use when designing power systems, golden fingers, abilities, cultivation levels, systems, upgrades, costs, or countermeasures."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/protagonist-plot-fit/SKILL.md",
    "folder": "DagangSkill",
    "name": "protagonist-plot-fit",
    "description": "Use when a novel protagonist or main character needs to be designed from the plot, hook, and power system rather than from generic traits. Trigger on 主角人设, 角色设定, 人设服务剧情, 主角性格, character fit. Do not use for full cast planning; use supporting-cast for配角."
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/relationship-emotion/SKILL.md",
    "folder": "JueseSkill",
    "name": "relationship-emotion",
    "description": "Use when designing romance lines, relationship tension, CP progression, emotional beats, trust, betrayal, or push-pull dynamics."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/rule-mystery-suspense/SKILL.md",
    "folder": "TicaiSkill",
    "name": "rule-mystery-suspense",
    "description": "Use when generating or analyzing rule mystery, strange rules, suspense, supernatural suspense, investigation, or puzzle-solving outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/short-death-regret/SKILL.md",
    "folder": "TicaiSkill",
    "name": "short-death-regret",
    "description": "Use when generating or analyzing short death-regret, after-death remorse, soul witness, irreversible loss, or late-truth emotional outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/ZhengwenSkill/short-form-drafting/SKILL.md",
    "folder": "ZhengwenSkill",
    "name": "short-form-drafting",
    "description": "Use when writing short fiction, Zhihu-style stories, emotional reversal shorts, or compact three-act story drafts."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/short-marriage-betrayal/SKILL.md",
    "folder": "TicaiSkill",
    "name": "short-marriage-betrayal",
    "description": "Use when generating or analyzing short marriage betrayal, affair, property transfer, spouse counterattack, divorce revenge, or emotional evidence-chain outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/short-public-trial-face-slap/SKILL.md",
    "folder": "TicaiSkill",
    "name": "short-public-trial-face-slap",
    "description": "Use when generating or analyzing short public trial, public face-slap, evidence reveal, reputation reversal, judgment scene, or staged confrontation outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/short-rebirth-revenge/SKILL.md",
    "folder": "TicaiSkill",
    "name": "short-rebirth-revenge",
    "description": "Use when generating or analyzing short rebirth revenge, first-choice reversal, information-gap counterattack, quick face-slap, or regret correction outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/short-soul-perspective/SKILL.md",
    "folder": "TicaiSkill",
    "name": "short-soul-perspective",
    "description": "Use when generating or analyzing short soul-perspective, ghost witness, powerless observer, posthumous truth, or supernatural emotional outlines and chapter outlines."
  },
  {
    "path": "../../../../skills/SkillHub/XingshiSkill/story-cover/SKILL.md",
    "folder": "XingshiSkill",
    "name": "story-cover",
    "description": "Use when generating a book cover brief, cover image prompt, or visual identity for a novel project. Produces provider-agnostic cover contracts (subject/composition/palette/mood) that any external image provider can consume."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/story-goal-ladder/SKILL.md",
    "folder": "DagangSkill",
    "name": "story-goal-ladder",
    "description": "Use when a novel outline needs staged goals, mainline progression, arc milestones, long-form serial structure, or a way to keep the protagonist moving. Trigger on 阶段目标, 主线推进, 十万字目标, 篇章目标, 长篇结构, goal ladder. Do not use for isolated scene polishing."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/story-plot-seed/SKILL.md",
    "folder": "DagangSkill",
    "name": "story-plot-seed",
    "description": "Use when the user has a novel or webnovel idea but lacks a clear plot skeleton, story premise, or 500-word outline seed. Trigger on 剧情骨架, 故事梗概, 小说创意, 不知道主线, 开头想法, premise. Do not use for detailed chapter outlines or worldbuilding-first requests."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/story-selling-point/SKILL.md",
    "folder": "DagangSkill",
    "name": "story-selling-point",
    "description": "Use when a novel idea has a basic plot but lacks a clear hook, differentiator, commercial selling point, or answer to 为什么读者要看这本. Trigger on 卖点, 爽点, 亮点, 差异化, 凭什么看, hook. Do not use before there is at least a rough plot seed."
  },
  {
    "path": "../../../../skills/SkillHub/XingshiSkill/storyboard/SKILL.md",
    "folder": "XingshiSkill",
    "name": "storyboard",
    "description": "Use when breaking a story into screenplay-style scenes with slug, dialogue, action, and optional emotional beat. Supports logline-to-scene layering for film-like narrative planning."
  },
  {
    "path": "../../../../skills/SkillHub/JueseSkill/supporting-cast/SKILL.md",
    "folder": "JueseSkill",
    "name": "supporting-cast",
    "description": "Use when designing supporting cast, allies, rivals, mentors, villains, group dynamics, or role functions around the protagonist."
  },
  {
    "path": "../../../../skills/SkillHub/XingshiSkill/translation/SKILL.md",
    "folder": "XingshiSkill",
    "name": "translation",
    "description": "Use when translating novel chapters to another language while preserving style, terminology, and consistency. Covers glossary-driven translation, residual-term checking, and per-chapter status progression."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/western-fantasy-cosmic-dark/SKILL.md",
    "folder": "TicaiSkill",
    "name": "western-fantasy-cosmic-dark",
    "description": "Use when generating or analyzing western fantasy, knight fantasy, cosmic horror, Cthulhu-like, dark, conquest, or domination-oriented outlines."
  },
  {
    "path": "../../../../skills/SkillHub/SheDingSkill/world-rules/SKILL.md",
    "folder": "SheDingSkill",
    "name": "world-rules",
    "description": "Use when designing world rules, taboos, social systems, supernatural laws, setting consistency, or rule constraints for outlines."
  },
  {
    "path": "../../../../skills/SkillHub/DagangSkill/worldbuilding-outline-last/SKILL.md",
    "folder": "DagangSkill",
    "name": "worldbuilding-outline-last",
    "description": "Use when a novel outline needs worldbuilding after plot, hook, goals, and characters are known, or when the user is overbuilding lore before the story works. Trigger on 世界观, 设定太多, 境界, 等级, 宗门, 背景故事, worldbuilding. Do not use to create lore before the story premise exists."
  },
  {
    "path": "../../../../skills/SkillHub/TicaiSkill/zhihu-short/SKILL.md",
    "folder": "TicaiSkill",
    "name": "zhihu-short",
    "description": "Use when generating or analyzing Zhihu-style short fiction, high-hook short stories, emotional judgment, reversal, or first-person confession outlines."
  }
] as const
