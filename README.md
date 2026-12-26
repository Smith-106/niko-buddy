<p align="center">
  <img src="src/assets/niko-buddy-logo.png" width="120" alt="Niko Buddy Logo" />
</p>

<h1 align="center">niko-buddy · Niko Buddy</h1>

<p align="center">
  为百万字级长篇小说打造的长程记忆 AI 写作桌面应用
</p>

<p align="center">
  <a href="https://smith-106.github.io/niko-buddy/">
    <img src="https://img.shields.io/badge/docs-smith--106.github.io%2Fniko--buddy-orange?style=flat-square" alt="Docs" />
  </a>
  <a href="https://github.com/Smith-106/niko-buddy/releases">
    <img src="https://img.shields.io/github/v/release/Smith-106/niko-buddy?style=flat-square" alt="Release" />
  </a>
  <img src="https://img.shields.io/badge/version-2.52.0-blue?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-blue?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square" alt="License" />
</p>

<p align="center">
  <a href="https://smith-106.github.io/niko-buddy/">📖 文档站</a> ·
  <a href="https://github.com/Smith-106/niko-buddy/releases">📦 下载安装包</a> ·
  <a href="PRIVACY.md">🔒 隐私与本地数据说明</a> ·
  <a href="https://github.com/Smith-106/niko-buddy/issues">🐛 问题反馈</a>
</p>

---

## 为什么选择 Niko Buddy？

普通 AI 聊天工具写到几十章之后，往往会忘记前文设定、写串人物性格、弄乱时间线、丢掉早期伏笔。**Niko Buddy** 专为 200 万～300 万字量级的长篇连载创作设计，把「回忆前文、生成草稿、一致性把关、定稿沉淀记忆」做成一套作者全程可控的本地写作闭环：

> 写前自动提取上下文 → 草稿区安全生成 → 一致性与去 AI 味审校 → 作者确认定稿并自动沉淀记忆

### 四大核心创作能力

1. **长程记忆与故事事实追踪（Memory & Canon）**：每章定稿自动提取摘要、角色状态、视角认知信息差、伏笔债务与人物关系图谱，开写新章前自动按预算装配相关前情与硬性设定，不再靠手动复制粘贴喂提示词。
2. **Draft-first 草稿安全边界**：AI 生成的正文、大纲调整与批量实体更名默认先进入独立草稿/预览层，只有经你审阅并显式确认后才回写正式章节与记忆库，未采纳内容不会污染全书设定。
3. **多层一致性与去 AI 味审校**：内置固定顺序的质量防线——先守住设定、时间线与人设不穿帮（Consistency），再消除模板化表达与套话（Anti-AI），最后打磨文笔、节奏与钩子（Quality）；高文笔分绝不掩盖剧情矛盾。
4. **本地优先与隐私可控**：你的章节正文、设定档案、向量索引与记忆快照全部以明文 Markdown / JSON 与本地数据库形式存储在你自己的电脑中，支持纯离线模式与本地 Ollama 模型；详细数据边界与外发说明见 [PRIVACY.md](PRIVACY.md)。

### 快速下载与 15 秒开写

- **下载 Windows x64 安装包**：前往 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取 **NSIS 安装包**（`.exe`）或免解压配置的**便携版 ZIP**（附带 `SHA256SUMS.txt` 与 Ed25519 `.sig` 校验文件；当前开源发行未附带商业 Authenticode 证书，首次安装若触发 SmartScreen 提示可核验校验和后放行）。
- **15 秒写下第 1 章**：启动 Niko Buddy 后，在「新建项目」弹窗直接点击 **「15 秒极速开写（直达第 1 章）」**——无需先配置大模型 API Key 或复杂模板，即可自动创建小说目录并直达可编辑的第 1 章正文。
- **按需连接 AI**：随时在设置中填入你自己的模型 API Key（OpenAI 兼容 / Anthropic / Google）、连接本地 Ollama，或启用免 Key 外部 Agent 协作（ACP）。

**适合谁使用？**

- **网文与长篇连载作者**：日更冲量同时守住人设、伏笔与时间线不崩坏
- **世界观与大纲策划者**：用三层大纲、人物工位与关系图谱管理多线群像剧情
- **重视数据归属的创作者**：希望书稿与设定永远留在本地硬盘、可随时导出为 TXT / DOCX / EPUB / PDF
- **拆书学习与风格打磨者**：通过拆书库提取成熟作品的文风宪法与角色视角，形成自己的风格约束

---

<img width="1232" height="836" alt="image" src="https://github.com/user-attachments/assets/66630916-85b8-4865-9477-f5e04706bee3" />
<img width="1239" height="883" alt="image" src="https://github.com/user-attachments/assets/076740be-85ef-4503-842d-565c367aebdc" />
<img width="1201" height="832" alt="image" src="https://github.com/user-attachments/assets/57936132-45b2-4fed-8c80-2c9282fedbf5" />

## 核心功能

### 🎛️ 任务级自定义（v2.9.0）

在「设置 → 小说 → 任务提示词与技能」中可按任务自定义 AI 行为，覆盖五类任务：**正文写作 / 大纲生成 / 六维审查 / 章节摘要 / 设定提取**。

- **追加提示词**：拼接到对应任务提示词尾部，注入个人风格约束、题材偏好、世界观硬规则等
- **技能名单覆盖**：填写技能库中的技能名称（逗号分隔），非空时覆盖内置技能选择（正文/大纲/审查三组意图生效，经技能库存在性校验，缺失名单进入诊断面）
- **零风险等价保证**：空配置与旧行为逐字节一致（三层等价设计：resolver 空安全、builder 空直通、plugin 缺省路径不变），并有专项回归 spec 守护；审查门控（Consistency P0）不受追加提示词影响

### 📚 记忆系统

记忆系统是 Niko Buddy 的核心引擎。每章正式保存后，系统会自动执行**章节摄取**，将正文内容结构化为可检索、可追踪、可复用的记忆单元。

**章节摄取提取的内容：**
- 章节摘要与结尾钩子
- 出场人物、地点、组织、物品
- 关键事件与状态变化
- 人物关系变化与角色认知变化
- 伏笔新增 / 推进 / 回收
- 时间线事件
- 图谱节点与关系边

**上下文引擎（写作前自动触发）：**

每次调用 LLM 写作前，系统自动生成**上下文包**，按优先级组装：

```
用户明确指定 > 当前章节细纲 > 上一章结尾 > Canon 正史规则
> 当前人物状态 > 伏笔状态 > 最近章节摘要 > 最近章节正文片段 > 图谱关系
> 向量搜索结果 > 关键词搜索结果
```

上下文包有 token 预算控制，自动在保证关键信息不遗漏的前提下裁剪内容；发送前还会按当前模型的真实输入上限再次裁剪并重试，避免长章节历史超出接口限制。

**ContextPack 决策回放（v2.6.0+）：**

发送给 LLM 的上下文包在 chat 内提供**可折叠的决策回放面板**，逐条展示当时组入了哪些记忆、各来源检索命中了什么、为何如此取舍顺序，写作者可直接追溯每次生成所用的上下文依据。

**混合检索策略：**
- 最近章节窗口：直接获取最近 N 章的正文片段（长章节同时保留开头与结尾）+ 摘要
- 关键词搜索：BM25 风格的精确匹配
- 向量搜索：语义级别的相似内容检索
- 图谱搜索：沿关系边扩展相关节点
- Canon 规则：强制注入的不可违背设定

**数据存储方式：**

所有记忆数据以项目目录形式本地存储，章节正文保存为 Markdown，快照与状态保存为 JSON。支持导出、备份和索引重建。

**摄取与索引增强（v2.6.0+）：**

- **EPUB/HTML 特化摄取 + 提取器注册表**：导入 EPUB/HTML 参考素材时走特化管线，按文档类型自动分派对应提取器；缓存键已版本化，解析升级后旧缓存自动失效，避免沿用过期提取结果
- **跨页 chunk 指纹去重**：为 chunk 建立 SHA-256 指纹索引，跨页/跨章节的重复片段只入库一次，检索结果更精准、向量库随重复内容增长受控
- **chunk 表自动 compaction + 对账纯函数**：存储自动压缩碎片化记录，并配套纯函数对账校验索引一致性，长线写作下数据不漂移

---
<img width="1235" height="843" alt="image" src="https://github.com/user-attachments/assets/d143793d-70d1-4dc2-915b-d413860727c0" />

### 🎭 角色灵魂系统

角色灵魂系统由两个层面组成：**项目灵魂** 和 **角色视角（NvwaSKILL）**。

**项目灵魂（Soul Doc）：**

每个小说项目可配置独立的写作灵魂文档，定义整部小说的气质基调：
- 叙事气质（沉浸、克制、轻松等）
- 语言风格（口语感、文学感等）
- 节奏控制规则
- 对话规则与心理描写规则
- 冲突写法与感情线规则
- 禁区列表（禁止空泛抒情、禁止所有人物同一说话方式等）

灵魂文档在每次章节生成时自动注入 LLM 提示词，确保全书风格统一。
<img width="1214" height="850" alt="image" src="https://github.com/user-attachments/assets/921ca1f8-6901-416b-9456-1c2c6b3144b0" />

**角色视角（NvwaSKILL）：**

基于 SKILL 框架的角色个性化系统。每个角色视角包含：
- 角色档案与核心设定
- 表达 DNA（说话习惯、用词偏好、句式特征）
- 思维模式与决策风格
- 对话历史与观点参考
- 时间线与关键事件
- 动机、行为模式与代表性台词

系统内置数十个预设角色视角范例（从费曼到鲁迅、从孙悟空到王阳明），用户可参照创建自己小说中的角色模版。也可以通过**拆书库**从已有作品中提取角色，一键加入自定义灵魂库。

**角色认知系统：**

追踪每个角色在每个时间节点"知道什么"和"不知道什么"：
- `knows`：角色已知信息
- `does_not_know`：角色未知信息
- `reader_knows_but_character_does_not`：读者知道但角色不知道的信息（信息差）

这防止了 AI 写作中最常见的错误——让角色知道了不该知道的信息。

**角色工作台（v2.6.0+）：**

角色被识别后会在独立**工作台视图**落位，集中呈现该角色的档案、状态、认知、关系与近期出场，辨识各角色时快速切换独立工位，持续写作时不必在全局图谱中来回翻找。

---

### 📖 拆书库（作品分析）

拆书库是 Niko Buddy 的特色功能，让你能够**拆解成熟作品的写作秘密**，并将其复用到自己的创作中。

**拆书工作流：**
1. 导入小说作品（支持整本/多文件/章节范围选择）
2. 章节自动切分，LLM 精准识别真实出场角色（不再用正则抽取无效候选名）
3. 一键提取**角色 Skill**：6 维度人格分析（公开资料 / 说话风格 / 表达 DNA / 外界看法 / 决策模式 / 时间线）
4. 一键提取**作品文风**：9 维度文风指标 + 风格宪法 + 原文代表样本
5. 将角色 Skill 加入自定义灵魂库，或将文风绑定为当前小说的风格约束

**作品文风提取（9 维度）：**

| 维度 | 说明 |
|------|------|
| 文风宪法 | 8-12 条带理由的硬性写作规则 |
| 叙事视角 | 第几人称、视角切换规则 |
| 对话风格 | 口语化程度、台词密度 |
| 描写密度 | 环境/动作/心理描写的比重 |
| 节奏控制 | 张弛节奏、信息投放速度 |
| 情感处理 | 含蓄外露程度、共情强度 |
| 用词偏好 | 书面/口语、长短句倾向 |
| 段落结构 | 段落长度、过渡方式 |
| 代表样本 | 多段原文片段佐证分析 |

启用文风约束后，每次生成章节时会自动注入文风预设，保障全书风格统一。

**拆书库特性：**
- 支持重新提取角色 / 重新提取文风
- 后台运行：深度提取可后台执行，右下角浮层显示进度，完成后一键跳转结果
- 别名匹配：角色光环支持拼音模糊匹配和简繁转换，昵称也能命中角色设定

---

### 🔍 审查系统

审查系统提供多维度的章节质量把控，分为 **AI 审稿**、**连贯性检查** 和 **角色一致性检查** 三个层面。

**审查中心六维审查：**

| 维度 | 说明 |
|------|------|
| 爽感密度 | 爽点分布是否合理、密度是否足够 |
| 设定自洽 | 战力/地点/时间线等设定是否自相矛盾 |
| 节奏张力 | 叙事节奏是否合理、张弛是否有度 |
| 人设一致 | 角色行为是否偏离人设、对话是否符合性格 |
| 叙事衔接 | 场景转换是否自然、前后文是否衔接 |
| 追读引力 | 章末钩子是否有力、读者期待管理是否到位 |

**AI 审稿流程：**
1. 读取目标章节正文
2. 加载大纲、人物状态、伏笔状态、时间线、角色认知
3. LLM 逐维度检查，输出结构化审稿意见
4. 按严重程度分级：阻塞 / 高 / 中 / 低
5. 提供具体修改建议与原文证据

**章节自评估（v2.6.0+）：**

章节支持结构化自评估，输出 `{score, gap, fix}` 三要素——质量评分、缺口定位与返修建议，返修前即可锁定问题点。

**角色一致性检查（专项能力）：**

审查阶段会专门校验角色是否脱离记忆库设定：
- AI 先从初稿提取所有出场角色，再逐个对照记忆库（角色光环、人物状态、角色认知状态）
- 标注每个角色的命中状态，判断是否脱离设定
- 审查前用初稿正文重新匹配角色光环，补齐配角、新角色登场时的光环注入缺失
- 长章节（>8000 字）自动分段并行审查（最多 3 段覆盖 24000 字）
- 返修后新增阶段 5.5 复审闭环，确认返修是否引入新阻断问题
- 结果在审查中心以独立的"角色命中记忆库报告"面板呈现

**连贯性检查（Lint）：**

自动检测结构性问题：
- 时间线冲突
- 人设崩坏
- 伏笔错乱
- 角色认知越界
- 缺失的关系引用

每个问题输出包含严重程度、类型、原文证据、相关记忆和修改建议。

**事实检查（Fact Check）：**

基于章节快照的事实验证系统，检测新章节中是否存在与既有 Canon 正史矛盾的内容。

**伏笔债务追踪：**

自动统计长期未回收的伏笔，计算债务评分，提醒作者哪些伏笔需要推进或收束。

**阶段断点与伏笔状态增强（v2.6.0+）：**

阶段断点的保留时长（TTL）可配置，过期自动清理，避免断点长期积压；伏笔状态新增 **abandoned（废弃）** 态，用于显式标记作者决定放弃的伏笔，废弃后不再计入活跃债务与回收提醒。

**确定性连续性引擎（v2.4.0+）：**

零 LLM 的机械层连续性预检引擎，双层挂载在生成层与审查层之间：

- **角色缺席检测**（`detectAbsentCharacter`）：角色超过阈值章节未出场则报警
- **支线休眠检测**（`detectDormantThread`）：未 resolved 的 subplot 长期无推进则报警
- **情绪账本**（`emotion-ledger`）：追踪角色情绪弧线变化，生成层前置注入
- **机械 AI 味检测**（`mechanical-slop-detector`）：词库命中式 AI 味打分，审查层前置惩罚

阈值经真实中文长篇样本校准（absent/dormant 双维度），不依赖 LLM 即可确定性检测结构性连续性断裂，再交由审查层语义判定。机械层只做"防退化/检测"，不做"正向选优/语义判定"——正向选优仍归 LLM 审查。

---
<img width="1072" height="780" alt="image" src="https://github.com/user-attachments/assets/a685a212-7a56-4354-b018-f243b9357141" />

### ✍️ 小说写作问题解决方案

针对长篇 AI 写作的常见崩坏问题，Niko Buddy 提供系统性解决方案：

| 问题 | 解决方案 |
|------|----------|
| AI 写到后期遗忘前文 | 章节快照 + 最近章节正文片段 + 混合检索 + 上下文包自动组装 |
| 人物性格前后不一致 | 角色状态追踪 + 灵魂绑定 + 人设一致性审查 + 角色命中记忆库检查 |
| 时间线混乱 | 结构化时间线 + 连贯性检查 + 时间线冲突报警 |
| 伏笔丢失或错乱 | 伏笔追踪器 + 债务评分 + 自动检测未回收伏笔 |
| 角色知道不该知道的信息 | 角色认知系统（knows / does_not_know） |
| AI 生成错误内容污染后续 | 草稿/正式章节分离 + 人工确认后才入库 |
| 大纲执行偏移 | 大纲一致性审查 + 上下文强制注入大纲规则 |
| 生成内容 AI 味重 | 去AI化改写（De-AI）+ 项目灵魂风格控制 + 作品文风约束 |
| 不知道如何写好某种文风 | 拆书库提取成熟作品的 9 维文风，直接复用 |
| 设定散落难以追踪 | 图谱可视化 + 结构化记忆 + 全文搜索 |
| 长章节超出模型上下文 | 发送前按模型真实输入上限自动裁剪并重试 |

**草稿机制：**

AI 生成的章节默认为草稿状态。草稿支持预览、编辑、重新生成、审稿。只有用户确认后才会保存为正式章节并触发记忆摄取。草稿不会污染正式记忆库。

**去AI化改写（De-AI）：**

内置文风转化能力，将 AI 生成的"标准化"文本改写为更贴近人类写作的自然风格，减少模板化表达。

---

### 🕸️ 图谱功能

小说图谱将作品中的所有实体和关系以网络形式可视化呈现。

**节点类型：**
- 人物、地点、组织、物品
- 事件、章节、大纲
- 伏笔、秘密、冲突、时间点

**关系类型：**
- 出场于、发生于、持有
- 敌对、合作、怀疑、隐瞒
- 知道、不知道
- 推进伏笔、回收伏笔、新增伏笔
- 导致、揭示、影响

**图谱构建逻辑：**

图谱数据来源于章节摄取过程。每当正式章节保存后，系统自动从快照中提取图谱节点和关系边，增量更新全局图谱。

**图谱抽取双层精度过滤（v2.6.0+）：**

抽取图谱关系边时先做机械层校验、再做语义层复核，**拦截幻觉边**，避免凭空捏造的人物关系或事件因果污染全局图谱，保证可视化与检索基于可靠边集。

**应用场景：**
- 查看某角色的完整关系网络
- 追踪某个伏笔涉及的所有章节和角色
- 发现孤立节点（缺乏关联的设定）
- 分析剧情线的关键路径

图谱视图基于 Sigma.js + ForceAtlas2 布局，支持社区发现、节点过滤和交互式探索。

**交互（Obsidian 式：单击聚焦，双击落位）：**
- 单击节点 = 选中聚焦：Ego 子图（1~2 跳）、聚光灯高亮与详情抽屉，留在图谱内连续探图，不切走视图
- 双击节点 = 打开对应档案页并切回正文视图，首标题锚点滚动+选中定位
- 右键节点菜单「跳到正文」= 同双击，给不习惯双击的用户显式入口

---

## 其他功能

> 以下为**引擎层**交付（lib + 测试可达；65 号共识 G2 收口：UI 消费面已全部挂载——影游 Play 面板、翻译工作台、同人合并、封面生成、Webhook 配置、项目医生）：

- **大纲管理**：总大纲 → 分卷大纲 → 章节细纲，三级大纲体系；支持 AI 大纲、细化生成、一键提取
- **章节生成**：续写、扩写、改写、润色，多种生成模式；支持章节移动到卷、右键重命名/删除
- **剧情搜索**：关键词 + 语义 + 图谱混合搜索
- **模型管理**：内置预设（DeepSeek、Google、智谱等）多选启用；自定义模型标签式批量管理、批量测试 + 失败重试；「默认模型」机制统筹后台任务
- **数据管理**：一键导出/导入全部数据（AI 会话、大纲、模型、记忆），重装系统可完美恢复
- **界面调节**：全局界面字号调节（85%-130%），中文 / 英文双语界面
- **自动更新**：内置 Tauri Updater，启动时自动检测 GitHub Releases 新版本；Windows 更新前等待主程序释放文件句柄
- **使用说明入口**：章节、大纲、图谱、记忆中心、灵魂、审查、设置等核心功能图标悬停可查看使用说明
- **互动影游**（v2.7.8）：节点图（knot/stitch/choice/end）+ 情感路径评估（喜/怒/哀/惧/惊/惑/决意 → 三轴净值）+ ink/HTML 单文件导出；Play 试玩 `stepPlay` 崩溃续玩幂等
- **同人模式**（v2.7.8）：canon/au/ooc/cp 四模式机械校验 + 正典合并导入器（`proposeCanonMerge` 确定性匹配，`.novel/fanfic-merge-pending.json` Draft-first）
- **翻译工作台**（v2.7.8）：术语表驱动 + 残留检测 + 章节状态机（pending→drafted→reviewed→finalized），分段续跑复用预算机，草稿落 `.novel/translation-drafts/`
- **封面生成**（v2.7.8）：封面 brief 契约 → aspect 表驱动任务组装（竖版 2:3 / 方形 / 横版），provider 端口注入 + 幂等 skip
- **Webhook 守护**（v2.7.8）：run.stalled / run.completed 边沿通知，HMAC 签名请求 + 回调验签（密钥仅函数参数，不入 status.json）
- **自动连写**（v2.7.8）：`advanceBudgetBatch` 批量续写（--count 语义）；卷弧滚动（起承转合 2:3:3:2）；项目医生整链诊断（6 机械项 + 3 形态项，只读）

---

## 技术架构

```
┌─────────────────────────────────────────────────┐
│                   前端 UI 层                      │
│   React 19 + TypeScript + Tailwind CSS + Vite    │
├─────────────────────────────────────────────────┤
│                  状态管理层                        │
│          Zustand (wiki-store, review-store...)    │
├─────────────────────────────────────────────────┤
│                 业务逻辑层                        │
│  novel/ (记忆引擎, 上下文包, 摄取, 审查, 图谱,    │
│         拆书分析, 文风提取, 角色一致性)            │
│  lib/ (LLM客户端, 嵌入, 搜索, 去重, 持久化)      │
├─────────────────────────────────────────────────┤
│              Tauri IPC 通信层                     │
├─────────────────────────────────────────────────┤
│                Rust 后端命令层                     │
│  文件系统 / 向量存储 / PDF提取 / 进程管理 / 代理   │
├─────────────────────────────────────────────────┤
│                  本地文件系统                      │
│        项目目录 (Markdown + JSON + 向量索引)      │
└─────────────────────────────────────────────────┘
```

**技术栈：**

| 层级 | 技术选型 |
|------|----------|
| 桌面框架 | Tauri 2 |
| 前端 | React 19, TypeScript, Vite 8 |
| 样式 | Tailwind CSS 4 |
| 状态管理 | Zustand 5 |
| 富文本编辑 | Milkdown 7 |
| 图谱渲染 | Sigma.js 3 + Graphology |
| 图表/流程图 | Mermaid |
| 简繁转换 | 原生 t2s-map（`scripts/gen-t2s-map.mjs` 生成；v2.4.4 起 LGPL opencc-js 移除） |
| 拼音匹配 | pinyin-pro |
| 后端 | Rust |
| 向量存储 | LanceDB |
| PDF 解析 | PDFium |
| 自动更新 | tauri-plugin-updater |
| CI/CD | GitHub Actions |

**关键技术亮点：**
- 混合检索引擎：关键词 + 向量 + 图谱三路融合，RRF 排序
- Token 预算控制：上下文包自动裁剪，发送前按模型真实输入上限二次裁剪并重试
- 增量式图谱构建：每次摄取只更新变化部分
- 本地优先架构：所有数据存储在本地，无需联网（LLM 调用除外）
- 草稿隔离机制：未确认内容不会污染正式记忆库
- 角色一致性闭环：从别名拼音/简繁模糊匹配到分段并行审查再到返修复审

**Rust 后端与本地存储：**

- **向量存储**：采用 LanceDB 本地向量数据库，章节摄取后的记忆向量直接落盘于项目目录，无需外部服务。
- **IPC 通信**：前端通过 Tauri 的 invoke 调用 src-tauri/src/commands/ 中注册的 Rust 命令（如 vector_search_chunks），所有文件、向量、PDF 操作均在 Rust 侧执行，前端不直接触碰文件系统。注意：`chapter_ingest` 实际在 TypeScript 层实现（`src/lib/novel/chapter/chapter-ingest.ts`），不属于 Rust IPC 命令。
- **PDF 解析**：基于 PDFium 提取参考素材文本，供拆书库与大纲生成消费。
- **进程与代理**：Rust 侧负责后台 LLM 任务调度、默认模型统筹与本地代理转发。

**端到端数据流：**

```mermaid
sequenceDiagram
    participant U as 用户
    participant FE as 前端 React / TS 业务层
    participant DR as "Draft-first 草稿沙箱 (.qm-drafts / .novel/drafts)"
    participant IP as Tauri IPC
    participant RS as Rust 后端
    participant DB as 本地存储 LanceDB JSON MD
    U->>FE: 输入写作指令
    FE->>IP: context-engine.ts 发起章节/向量/状态读取
    IP->>RS: 分发文件系统、LanceDB 与 Canon 命令
    RS->>DB: 读取章节、向量、Canon 与状态
    DB-->>RS: 返回原始数据与检索命中
    RS-->>FE: 返回读取结果
    FE->>DR: 组装上下文包、生成草稿并写入 pending/ready 沙箱（未采纳不污染正式层）
    Note over FE,DR: "固定门控优先级：Consistency (P0) > Anti-AI (P1) > Quality (P2)"
    U->>DR: 审阅并显式确认采纳草稿 (accept)
    DR->>FE: 释放已采纳正文进入正式回填链
    FE->>IP: chapter-ingest.ts 提取记忆并提交回写请求
    IP->>RS: 分发原子写盘、图谱与向量更新命令
    RS->>DB: 回写正式正文、记忆快照、Canon 与向量
```

---

---

## 安装与使用

### 环境要求

- **操作系统**：Windows 10/11（x64）；各标签实际附带资产以 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases) 为准
- **LLM 服务**：需配置至少一个大语言模型 API（支持 OpenAI 兼容接口、Ollama 等）

### 构建期 LLM 环境变量（可选）

以下 `VITE_QMAI_LLM_*` 变量提供**构建期默认** LLM provider（`src/lib/env-llm-defaults.ts` `loadEnvLlmDefault`，composition-root 运行时加载）；未设置时应用启动后仍在设置页手动配置，二者等价。**三者（API_KEY / ENDPOINT / MODEL）同时设置**才生效，缺任一即回退应用内配置。

| 变量 | 说明 | 默认 |
|------|------|------|
| `VITE_QMAI_LLM_API_KEY` | 自定义 LLM provider API key | 无（未设则不启用） |
| `VITE_QMAI_LLM_ENDPOINT` | OpenAI 兼容 endpoint（如 `https://api.example.com/v1`，或 Ollama `http://localhost:11434/v1`） | 无 |
| `VITE_QMAI_LLM_MODEL` | 模型名（如 `gpt-4o` / `qwen2.5:14b`） | 无 |
| `VITE_QMAI_LLM_CONTEXT_SIZE` | 最大上下文（token） | `204800`（非法/非正值回退） |

### 运行时环境变量

以下为**运行时**（非构建期）生效的环境变量，代码已支持但此前 README 未记录；按需设置，缺省走内置默认值。

| 变量 | 说明 | 来源 |
|------|------|------|
| `ANTHROPIC_API_KEY` | Claude 直连场景的 Anthropic API key | `src/lib/llm-config/preset-resolver.ts:206-207` |
| `NOVEL_LOG_JSON` | 启用 JSON 结构化日志（替代纯文本日志输出） | `src/lib/utils.ts:218` |
| `QMAI_CLAUDE_STARTUP_TIMEOUT_SECS` | Claude CLI 启动超时（秒） | `src-tauri/src/commands/claude_cli_launch.rs:29-45` |
| `PDFIUM_DYNAMIC_LIB_PATH` | PDF 引擎动态库路径（四级回退定位 PDFium） | `src-tauri/src/commands/fs_pdf.rs:107-109` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 代理配置（网络请求走系统代理） | `src-tauri/src/proxy.rs:250-260` |

### 离线模式（v2.7.4 起，39 号 G10）

- **开关**：设置页（embedding-section）「离线模式」；状态存 `wiki-store.offlineMode`，localStorage 键 `qmai-offline-mode`（持久化，重启保留）。
- **行为**：开启后 **embedding / rerank 入口短路**（本地无向量/重排，退化为仅关键词/图谱检索路径）。
- **适用**：无 embedding 服务或离线写作场景；非 LLM 离线（LLM 调用仍按模型配置联网）。隔离网络环境可将 `VITE_QMAI_LLM_ENDPOINT` 指向本地 Ollama 或内网网关。

> 注：v2.7.8 是 v2.7 系列收官（notes-only，安装包沿用 v2.7.7），属历史记录，不代表当前版本。
> 注：现行 CI 签名发布流水线（[build.yml](.github/workflows/build.yml)）专注交付 `windows-x64`（NSIS 安装包 + `.sig` + 整目录便携版 ZIP），并附带 `latest.json`、`SHA256SUMS.txt` 与 CycloneDX 1.5 SBOM（不发布 macOS / Linux 安装包）。
> 当前版本号以 `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` 三处 manifest 为唯一真源；**本段不硬编码版本三元组**，本文件其余段落出现的版本编号均为叙述性摘选（顶部徽章/版本摘要不构成版本权威）。
> 源码 tip ≠ 已发布安装包：源码层与发行包仍是不同层，当前主干版本以三份 manifest（`package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml`）为唯一真源，当前发布状态与交付资产以下方「历史版本发布记录」中的当前主干版本节（`release-sync:current`）与 [Releases](https://github.com/Smith-106/niko-buddy/releases) 为准。

### 安装方式

**方式一：下载安装包（推荐）**

前往 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases) 下载最新 Windows x64 安装包（NSIS 安装包或整目录便携版 ZIP）。

### 最快上手（5 分钟）

1. 从 GitHub Releases 下载对应平台安装包，完成安装并启动。
2. 首次启动欢迎屏会展示 **3 步 Writer-first 新手向导**（选择写作基调与深度预设并建书/打开 → 连接模型或零 Key **Antigravity (ACP)** / CLI 本地登录态 → 确认 Draft-first 安全边界与高频快捷键）；也可直接点击「新建小说」在建项弹窗内联配置模型（支持 OpenAI 兼容、Anthropic、Google、Ollama 本地模型），或先跳过模型直接进入本地编辑器。
3. 在写作区或主控台下达写作指令（如「写第 1 章开头」），AI 生成草稿并自动运行一致性与去 AI 味机械门控。
4. 审阅草稿满意后点 **确认采纳**（两步确认），正式入库并自动触发角色/剧情记忆摄取。

> 详细图文指引见 `docs-site` 快速开始（[quickstart.md](docs-site/src/content/docs/quickstart.md)）或应用内「帮助」视图。

### 基本使用流程

1. **新建小说项目**：指定项目名称、项目模板与存放目录（可先点「立即配置」配置模型，或暂不配置直接建项）
2. **导入或生成大纲**：导入已有大纲，或通过 AI 生成；也可从拆书库提取文风作为风格约束
3. **配置模型**：在设置中配置 LLM API 地址和密钥；可设置「默认模型」统筹后台任务
4. **开始写作**：在 AI 对话区输入写作指令（如"继续写第 30 章"）
5. **审阅草稿**：查看生成结果，可编辑、重写或审稿
6. **确认保存**：满意后保存为正式章节，系统自动摄取记忆
7. **查看图谱与审查**：在图谱视图查看人物关系；审查中心查看六维评分与角色命中报告

---

## 项目结构

```
QMAI/
├── src/                          # 前端源码
│   ├── components/               # React 组件
│   │   ├── chat/                 # AI 对话面板
│   │   ├── dashboard/            # 仪表盘
│   │   ├── editor/               # 编辑器与阅读器
│   │   ├── graph/                # 图谱视图
│   │   ├── layout/               # 布局组件（含使用说明入口）
│   │   ├── novel/                # 小说功能组件（灵魂、认知、伏笔、记忆、拆书库等）
│   │   ├── review/               # 审查中心
│   │   ├── search/               # 搜索视图
│   │   ├── settings/             # 设置面板（模型、数据管理、界面等）
│   │   ├── sources/              # 原始资料与大纲管理
│   │   └── ui/                   # 通用 UI 组件
│   ├── lib/                      # 业务逻辑库
│   │   ├── novel/                # 小说核心模块（按领域子目录分层，根目录生产文件封顶 <=50）
│   │   │   ├── book-analysis/    # 拆书库（角色提取、文风提取、别名匹配等）
│   │   │   ├── canon/            # 正典双写、实体向量同步与可观测性
│   │   │   ├── chapter/          # 章节生成、场景拆解、草稿状态机与摄取回填
│   │   │   ├── character/        # 角色光环、状态快照与绑定解析
│   │   │   ├── context/          # 上下文引擎、预算裁剪与双库检索召回
│   │   │   ├── control-plane/    # 主控总管家、战役编排与观测投影
│   │   │   ├── de-ai/            # 机械 AI 味检测与去 AI 化适配
│   │   │   ├── export-kit/       # TXT/DOCX/EPUB/PDF 书稿导出与排版规范化
│   │   │   ├── governance/       # 项目医生整链诊断、安全门与治理工具
│   │   │   ├── memory/           # 快照扫描、双时态记忆与社区摘要
│   │   │   ├── pipeline/         # 状态契约校验与运行事件账本
│   │   │   ├── planning/         # 大纲真源模型、多智能体大纲与伏笔债务
│   │   │   ├── review/           # 六维审校、确定性连续性引擎与信任分级
│   │   │   ├── skills/           # 写作技能库、路由注册与深度档位
│   │   │   └── ...               # 其余专题子域（互动影游、翻译、同人、Webhook 等）
│   │   ├── llm-client.ts         # LLM 客户端
│   │   ├── embedding.ts          # 嵌入向量
│   │   ├── search.ts             # 搜索引擎
│   │   └── ...
│   ├── stores/                   # Zustand 状态仓库
│   ├── i18n/                     # 国际化（中/英）
│   └── commands/                 # Tauri 命令调用层
├── src-tauri/                    # Rust 后端
│   ├── src/
│   │   ├── commands/             # Tauri 命令实现
│   │   ├── lib.rs                # 插件注册与应用初始化
│   │   └── ...
│   ├── Cargo.toml                # Rust 依赖配置
│   └── tauri.conf.json           # Tauri 应用配置
├── skills/                       # 角色 SKILL 数据（应用运行时资源）
├── extension/                    # 浏览器剪藏扩展
├── scripts/                      # 构建与发布脚本
├── .github/workflows/            # CI/CD 工作流
├── package.json                  # 前端依赖与脚本
└── vite.config.ts                # Vite 构建配置
```

---

## 本地开发

### 前置依赖

- Node.js `>=23.6`（本地最低要求，真源见 `package.json` `engines.node`；CI 主门禁与 `analytics-worker` 独立工作区均运行于 Node `24`）
- Rust (stable)
- [Tauri 2 开发环境](https://v2.tauri.app/start/prerequisites/)

### 开发命令

```bash
# 安装前端依赖
npm install

# 启动开发环境（前端 + Tauri 桌面窗口）
npm run tauri dev

# 仅启动前端开发服务器
npm run dev

# 类型检查
npm run typecheck

# 构建桌面便携版
npm run build:portable

# 构建 GitHub 发布版（含签名与 latest.json）
npm run build:github-release
```

---

### 代码规范

- 前端代码使用 TypeScript 严格模式
- Commit Message 遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范
- 新功能请在 `src/lib/novel/` 中集中实现，避免散落到无关模块
- Rust 代码遵循 `cargo fmt` 和 `cargo clippy` 标准

### 质量门槛

- **测试**：`npm test` 串联三个子命令——`test:mocks`（`scripts/lint-character-aura.mjs` + Vitest mock 套件，排除 real-llm/bench 等，graph-view 单测以串行第二跑补齐）+ `test:llm`（real-llm 凭证块）+ `test:cargo`（Rust 测试）；用例总数与通过/跳过数**不硬编码**，取决于实际调用的命令、排除项与环境，历史基线仅作参考（[`../docs/p0/t00-baseline.md`](../docs/p0/t00-baseline.md)，相对 QMAI/ 的 hub 根路径）；新增功能需附带或更新对应测试，PR 合并前须全绿。
- **凭证门控 skipped 块**：凭证门控用例缺 env 时自动跳过，**skipped ≠ PASS**（EXIT=0 只说明被跳过而非通过）；通用运行不给固定 passed/skipped 计数，实际数字随调用命令、排除项与环境变化：
  - `src/lib/iss002-real-llm-token.spec.ts` — 需 `ISS002_REAL_LLM_KEY` + `ISS002_REAL_LLM_BASE`（可选 `ISS002_REAL_LLM_MODEL`）
  - `src/lib/novel/export-kit/export-app-context-pack.real-fs.spec.ts` — 需 `EXPORT_APP_PACK=1` + `EXPORT_APP_PACK_PROJECT` + `EXPORT_APP_PACK_CHAPTER` + `EXPORT_APP_PACK_OUT`
  - `src/lib/novel/kernel/step0-ab-calibration.real-llm.spec.ts` — 需 `STEP0_REAL_LLM_KEY` + `STEP0_REAL_LLM_BASE`（可选 `STEP0_REAL_LLM_MODEL`）；注意 `.env.test.local` 若含 STEP0 凭证则默认跑批中实际运行
  - 设置对应 env 即可激活该块（烧真实 LLM token / 真实 fs 写盘，CI 默认不触发）
- **测试覆盖率**：`test:mocks` **不采集覆盖率**，覆盖率须显式跑 `npm run test:coverage`（通过 `scripts/run-coverage.mjs` 分片执行并单独串联 `graph-view.spec.tsx` 与串行扫描用例，汇总合并 V8 覆盖率；回归棘轮入口为 `npm run test:coverage:ratchet`，对照 `scripts/coverage-baseline.json`）；统计范围（`include`/`exclude` 白名单）与 statements/branches/functions/lines 四维阈值以 `vite.config.ts` 的 `test.coverage` 为唯一真源，本文件不复制阈值数字、也不声明任何当前实测覆盖率；新增源码须同步补齐测试或如实登记于 `docs/unreachable-branch-ledger.md`。
- **类型检查**：`npm run typecheck`（= `tsc --build --force --pretty`）须零错误；**禁止裸 `tsc --noEmit`**——根 tsconfig 为纯 references 结构（`files: []`），裸 `--noEmit` 是空操作假阴性。
- **Lint 门**：`npm run lint`（= `eslint . --max-warnings=0 && node scripts/check-boundaries.mjs`，配置见 `eslint.config.js`）**存在且是 CI 硬门**——`.github/workflows/checks.yml` 显式执行 `npm run lint`，要求 0 error、0 warning（`--max-warnings=0`）；静态风格检查以 `eslint` + `scripts/check-boundaries.mjs` 为准，不靠 `tsc --noEmit`。
- **记忆引擎专项**：`src/lib/novel/` 下核心模块（记忆中心、上下文引擎、审查适配器、连续性引擎等）均有配套 .spec.ts 覆盖，改动相关逻辑时请同步维护。
- **评测基线门（v2.6.3+）**：交付了双轨评测基线门，二者语义独立、不可互相替代：
  - **B 门（synthetic 合成基线）**：`npm run eval:baseline` —— 跑 `scripts/eval-baseline.mjs`，合成语料机械回归对照；预期 `PASS → ESTABLISHED → PASS`。合成基线合法留存作为机械回归基准。
  - **C 门（real 真实语料基线）**：`npm run eval:l3` —— 8 人真实语料 / 6 章 / 80 gold，真实 ContextPack + 同步 L3 连续性引擎聚合；预期 `2 / 2 PASS`。real 基线由本门独立承接，与 vitest 主跑互不混计（real-llm 用例由命名排除表自动跳过）。语料缺失场景（如跨书 crossbook_leak）显式 `SKIP + 告警`，绝不静默 PASS。
  - 快照修复后冻结 digest `3d51e1ad0cb2`（`eval-harness/novel-eval/fixtures/frozen/3d51e1ad0cb2/`），degraded 章节 5→0、OO 221→0；快照为追加式不删，digest 一经冻结不可变。

---

## 历史版本发布记录

> 版本摘要口径：本文件按版本摘选要点，并非逐版完整记录 —— v2.26.5、v2.27.0 等条目未在此逐版列出；完整逐版历史见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)。

<!-- release-sync:current:start -->
## v2.52.0（2026-12-26 同步，当前主干版本）

**当前主干版本（2026-12-26 同步）**：版本号以 `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` 为唯一真源；实际可下载安装包请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取（若 `v2.52.0` tag Release 尚待签发，请直接下载列表中的最新已发布版本，避免访问未创建标签造成 404）。官方仅交付 Windows x64 资产（Windows x64 `niko-buddy_2.52.0_windows_X64.exe` / 便携版 `niko-buddy_2.52.0_windows_X64_portable.zip`，配 `latest.json`、`SHA256SUMS.txt` 与 CycloneDX SBOM）；当前阶段接受未附带商业 Windows Authenticode 签名的开源发行（首次安装可能触发 SmartScreen 提示），应用内自动更新与供应链完整性固定由 Tauri Updater Ed25519 签名（`.sig`）、`SHA256SUMS.txt`、CycloneDX SBOM 与 SLSA 溯源证明保障。

- 完成七波企业级稳定性加固与 Antigravity ACP 全方位升级，新增 session/set_mode、session/list、session/fork、原生 agy 生态探测、多模态图片与 @file 上下文附件、附加工作区目录及沙箱启动选项。
- 支持在设置界面直接修改本地回环 MCP 监听端口（1024-65535，默认 45871，经 mcp-server-port.json 持久化并支持事务式热切换），并将 MCP auth_backoff 429 冷却按客户端隔离，避免子进程退出占槽连坐其他会话。
- 将 MCP 工具面扩展至 112 项并落地外部 Agent 正式控制四支柱：基于 mcp-server-port.json 的 mcp.set_port 与 mcp.sync_client_config、18 个可写 settings.set 设置键、官方 CLI 与环境变量启动契约（--mcp-port / --mcp-autostart / --mcp-scope，fail-closed 拒绝 full/auto）及 ui.navigate 设置分类直达。
- 移除旧版 Monaco 编辑器依赖以缩减包体与内存占用，并将 MCP Bearer Token 复制改为 Rust 原生操作系统剪贴板直写，零暴露给 WebView 且带 45 秒哈希校验自动清空。
- 在不放松任何质量棘轮的前提下补齐 ACP、MCP、同步目标与快照写入路径的 Rust/TS 覆盖率单测，同步 211 条 Tauri IPC 命令与 173 个 DTO 契约，并更新纯 Windows x64 开源发行清单与安全支持周期。
<!-- release-sync:current:end -->

**v2.31.0 Antigravity 写作角色隔离与工作流适配 Phase 1 摘要：**

- 落地 4 档动态 MCP `ToolProfile` 与会话冻结防提权、单行紧凑 JSON 协议、可选字段 `null` 兼容、`rules.get(compact)` / `gate.check_mechanical(compact)` 减负去重、`context.prepare_write(local_only)` 引用计数纯内存离线守卫、纯声明式 `niko-buddy-writer` 插件与一键项目同步、上级代码仓污染预警及一键独立只读复核会话。

**v2.30.0 官方 Google Antigravity 订阅合规适配摘要：**

- 直连未修改官方 `agy acp` 进程的交互式 ACP 工作台、7 项零 LLM 全书生命周期 MCP 工具、彻底退役旧版 `antigravity-cli` 后台封装、SHA-256 本地 MCP 配置漂移追踪及零 API Key 无死锁草稿采纳闭环。

**v2.27.3–v2.29.0 累计面向用户演进：**

- **v2.29.0（2026-11-26）**：汇总三轮多专家全栈评估与加固交付——新增整本 TXT 自动分章导入与批量抽取（单批 60 章）、TXT/DOCX/EPUB/PDF 真实导出与 v2 全书稿备份；严守 Draft-first（追读债迁入采纳锁原子落盘）与门控优先级；`assetProtocol.scope` 收窄为 `[]` 动态按项目授权，补齐 MCP `Host`/`Origin` 校验、Canon 自动压实与 Rust Clippy 零告警；重构响应式模型分工视图、清零 WCAG Level A 无障碍缺陷，启用 ESLint 分层门禁与 CI 离线治理门。

- **v2.28.1（2026-11-22）**：`searchWiki` 增加同路径并发去重与缓存失效守卫；`context.inspect` 改为异步启动与 250ms 有界轮询，优化大项目检索性能与稳定性。
- **v2.28.0（2026-11-21）**：新增只读 MCP 工具 `context.inspect`（回读章节公开配置、精确正文来源、审查窗口、上下文包与六维审稿基座提示词，正文或配置变化时自动拒绝过期快照）；升级 Zod 4.6.7 与 KaTeX 0.18.2 安全依赖；修复故事推演共享提示的过期计时归属。
- **v2.27.6（2026-11-20）**：章节摄取提交前重新读取并校验同一正式章节，遇到正文变更、不可读或取消时返回明确原因；采纳后回传正文来源、标准化快照与 Canon 更新结果，摄取失败时保留已完成的草稿采纳并明确提示。
- **v2.27.5（2026-11-19）**：按正式章节身份读取前情与上一章结尾，统一卷纲与细纲来源选择；修复故事推演、访谈记录与草稿的错误提示归属，并为历史分析恢复补齐取消判定。
- **v2.27.3（2026-11-15）**：修复采纳章节草稿覆盖当前打开章节后编辑区不刷新的问题，并在读取失败或面板重挂边界保护未保存的正文与标题输入。

## v2.27.2（装配 P1 路由归一修复与两项既有交付，历史稳定版 — 已被后续版本接任）

**历史稳定版（2026-11-12 JST 发布，已被后续稳定版接任）**：tag `v2.27.2` 指向 `59cfb725`，Release CI（run 43036064065，attempt 1）success，四资产齐全（`latest.json` + NSIS 安装包 + `.sig` + 便携版）；`prerelease=false`，发布时公开 updater alias 真网络回读的 `latest.json` 的 `version` 为 2.27.2（URL tag-pinned，signature 与真实 `.sig` 匹配）。

本版把三项**已交付**的内容装进真包，不含新功能：

- **P1 角色行为路由归一**（提交 `0cf0815c`，atlas `5f71a7fe`）：生产者侧的 `character_behavior` 在查 `GATE_MAPPING` 之前归一成规范键 `behavioral_repetition`；raw finding、优先级与阈值均未改动。
- **README 交付口径**（提交 `0eaecdb4`）与**公开质量门/平台声明**（提交 `13b37dc5`）。

发布语义：**stable**（`weekly-stable` / `thirty-day-stable` 两项节奏豁免经用户批准并登记，其余同日 / 主干 / 资产 / 签名 / 工程 / 真实安装硬门不豁免，实际节奏门 PASS）。

验证边界：本版的安装证据是**真实 NSIS 覆盖升级 2.27.1 → 2.27.2**（版本读回、已装 EXE 与包内 payload 哈希一致、重启后可用），**不是**应用内 updater 自动升到 2.27.2 的实测 —— 应用内自动升级的实测证据属于 2.27.0 → 2.27.1。**MCP 包级回读仍 pending**：需要一个已安全配置的认证 MCP 客户端与逐会话 Read，才能读取 `app.status` 的 `scope` / `readOnly` 与 `tools/list` 的 `chapter.write` 描述；本节不据此声明 MCP 契约、G5、L9 或 Goal 完成。

## v2.27.1 修复（MCP 自述权限如实回报 + 草稿目录描述纠正，正式稳定版 — 已被 v2.27.2 接任）

外部 Agent 读到的 MCP 自述权限此前与实际闸门相反，本版按请求如实回报：

- **`app.status` 不再恒报只读**：`readOnly` 此前是硬编码 `true`，拿到写授权的会话读到的仍是「只读」，与权限闸门的实际放行相反。现在它表示**本次请求**的有效 scope 是否只读，并同时返回 `scope`（`read` / `settings` / `project` / `auto` / `full`）——`readOnly: false` 只说明该会话有某项写授权，不代表可直写正文（那仍是 `full` 的逐会话授权）。caller scope 经请求局部上下文带入，共享的服务端上下文保持只读基线、不会被某个会话的授权污染；权限检查、工具 `required_scope`、审计与快照路径均未改动。
- **`chapter.write` 描述指向真实草稿目录**：工具描述原写 `.novel/drafts`，而章节草稿的实际目录是 `.qm-drafts`（`.novel/drafts` 仍是合法的记忆草稿区，不受影响）；`required_scope` 仍为 `project`。

发布语义：**stable**（`weekly-stable` / `thirty-day-stable` 两项节奏豁免已由用户批准并登记于 `release-cadence-exemptions.json`，其余硬门不变）。

该版发布时的验收状态（**历史记录**，GitHub Latest 现由 v2.27.2 接任）：tag `v2.27.1` 指向 `e7736d13`，Release CI（run 42913998699）success，四资产齐全且做过本地 digest 校验；该 release 当时为 **stable 且接任 GitHub Latest**（`prerelease=false`，当时线上 `latest.json` 的 `version` = 2.27.1）；v2.27.2 发布后 Latest 已移交给 v2.27.2，本版的发布正文与四资产未变。updater 签名按 Blake2b-512 / Ed25519 双签验签通过（keyId 匹配，artifact 与 trusted comment 双签皆验），并含被篡改 digest 与篡改 trusted comment 的负例拒绝。真实升级路径已实测：应用内 updater 从 2.27.0 升到 2.27.1 后 `FileVersion` / `ProductVersion` / HKCU `DisplayVersion` 均为 2.27.1；已装 EXE 的 SHA-256 与 NSIS 包内 payload 一致，便携版与安装版仅包类型标记（`NSS` / `UNK` 三字节）不同。

> 安装与验签已按上述真机路径验证。但 **MCP 包级回读仍未进行**：新版本安装/升级后 `app.status` 的 `scope` / `readOnly` 返回与 `tools/list` 的 `chapter.write` 描述，都需要一个已安全配置的认证 MCP 连接才能读取；该版发布时该连接缺失（当时探针无监听器、认证请求 0 次；这是该版的记录，不代表本次实时监听结果），故仍 pending。源码层修补另已通过聚焦库测试（103 passed / 0 failed）与独立源码复核。不因本节视为 MCP 契约已验，也不据此声明 G5 / L9 / Goal 完成。

## v2.26.4 新增（主控三档权能补全，正式稳定版）

把「目标 → 成稿」链上的组件真正交到主控手里，按三档权能（配置 / 触发 / 观测）逐项补齐：

- **主控内可配置写作设置**：run 页签新增设置块 —— 章节目标字数、写前门控模式、审稿模型、场景切分开关、门控后文学打磨，并新增项目级 `aiWorkflowMode`（快速 / 标准 / 严格）。与设置页共用同一个 `novelConfig` 落盘入口，两处不会各说一套。`writingModel` 不暴露为控件（写作始终用 AI 会话当前模型）。
- **主控内采纳草稿**：drafts 页签的「采纳」走与章节草稿坞同一个 `acceptChapterDraft`，保留两步确认（第一步只解析目标并探占用，零写盘），采纳后可记忆回填并回报结构化 ingest 结果。
- **主控内重跑门控**：live 页签的「重跑门控」调用深章门控评估，按门渲染通过 / 失败 / 跳过；判定仍归 `buildDecisionGates` 唯一真源，不复制任何规则，未评估的维度如实报「跳过」而不是假通过。
- **四项观测接进轨迹**：深章阶段产出、共识写作（席位 / 互评轮次 / 胜出稿 / 失败席位）、章节标题生成、采纳后的记忆回填，全部落到主控 `activities` 通道并投影进 trace 快照（`fileVersion: 2`，v1 旧快照仍可读）。
- **标题生成开关真正生效**：`autoGenerateChapterTitle` 从「恒真」变成真开关 —— 仅在开关打开且正文无富标题时生成，失败降级为朴素「第N章」不阻断正文，提示词侧的标题要求跟随同一开关。
- **decision-log**：新增 `docs/decision-log/20261104-mainctl-3tier-powers.md`，记录本轮决策与不变量。

## v2.26.3 修复（应用名重复 + 总字数显示，正式稳定版）

无边框改造后顶栏成为唯一的窗口外框，两处观感问题随之一并处理：侧栏顶部不再重复「Niko Buddy」文字（只保留 logo 作为章节列表折叠开关），「总字数」由 12px 低对比灰字改为独立数据块（13px / `font-medium` / `tabular-nums` / `text-foreground/80` + `bg-muted` 底）。

## v2.26.2 修复（无边框窗口真机未生效，正式稳定版）

v2.26.1 把窗口改成无边框后，真机仍显示两条标题栏 —— 原因是 `tauri-plugin-window-state` 默认 `StateFlags::all()` 包含 `DECORATIONS`，启动时用持久化的 `decorated` 值调用 `set_decorations()`，把 `tauri.conf.json` 的 `decorations: false` 又覆盖回 `true`；老用户的状态文件里存的正是 `decorated: true`。本版把 `DECORATIONS` 从恢复集里排除（窗口装饰属静态配置，不该被运行时状态恢复）。

## v2.26.1 修复（重复标题栏，正式稳定版）

修复 Windows 上**两条标题栏叠在一起**：主窗口 `decorations` 从未在 `tauri.conf.json` 里设置（默认 `true`），而应用内 `TitleBar` 自带最小化/最大化/关闭按钮、本就按无边框窗口设计，于是系统又画了一层原生栏 —— 应用名、项目名与三个窗口按钮各重复一次。同时补回此前缺失的四个窗口权限：应用内那三个按钮其实一直是死的，外层 `try/catch` 把权限拒绝静默吞掉了。本版窗口改为无边框，顶栏用 `data-tauri-drag-region="deep"` 承担拖拽与双击最大化；边缘拖拽缩放不受影响。

代价（已知情接受）：失去 Win11 悬停最大化的 Snap Layouts 与标题栏右键系统菜单，无边框窗口为直角、无系统投影。

## v2.26.0 新增（应用内 MCP 控制面 P0–P3，正式稳定版）

正式稳定版（2026-11-03 由内测候选提升为 Latest，已装 v2.25.2 的用户可通过应用内更新器自动升级）。这是把 Niko Buddy 变成**可被外部 Agent 驱动**的写作引擎的第一版：

- **应用内 MCP 服务器**：axum 0.8 回环监听 + `Authorization: Bearer` + MCP `2025-06-18`，**默认不启动**，由设置页「外部控制」显式开启；工具注册表编译期静态登记，不运行时反射。
- **17 个工具**：`ping`、`app.status`、`settings.schema|list|get|set`、`project.state`、`chapter.list|read|write|write_direct`、`canon.query`、`memory.write`、`pipeline.run_chapter|status`、`gate.run`、`undo_last`。写工具一律受写入权威矩阵管辖。
- **会话分档与逐会话授权**：`read` / `settings` / `project` / `full` 四档，`full`（含直写与回滚）只能**逐会话**显式授权、可随时吊销，**不能**在服务启动时授予；`effective_scope(id)` 是唯一权限闸门。
- **直写审计与快照回滚**：`chapter.write_direct` / `undo_last` 走固定顺序「矩阵判定 → 开审计 → before hash → 快照 → 原子写 → after hash → 裁剪 → 审计行」；快照存原始字节 + meta，上限 50 份 / 7 天、索引 0 永不裁剪，`existed=false` 的回滚语义是删除目标，还原前后双校验。
- **修掉一个真实崩溃**：`chapter-window` 的默认参数裸用 `process.env`，而 WebView 没有 `process` 全局 —— 深章管线走到**评审阶段**必抛 `ReferenceError`。此前真机跑深章都在更早的 provider 401 处失败、从未走到评审，所以一直潜伏。已加 WebView 回归用例。

## v2.25.2 新增（同步备份 GitHub 私有仓 + 跨章缓存命中，stable）

正式稳定版（2026-11-02 由内测候选提升为 Latest，已装 v2.24.1 的用户可通过应用内更新器自动升级）：

- **同步备份 GitHub 私有仓**：`GitHubTarget` 三原语已真机验收——≤1MiB 走 contents API 单 PUT、>1MiB 走 Git Data API（blob→tree→commit→ref）、`list` 列举；凭据入系统钥匙串（设备指纹绑定），token 只进 Authorization 头，不落盘不进日志。
- **冲突逐项决策**：默认终态恒为 `keep_both`；`pick_mine`/`pick_theirs` 需显式动作；无基线时仅允许 `keep_both`（UI 禁用其余项），基线可得性如实上报。
- **跨章缓存命中（G6）**：`ContextPack` 新增 `canonRulesBase`，稳定缓存段放项目级规则基线、动态段只放本章时效增量——同一项目跨章节的稳定前缀字节一致，上游前缀缓存才真正命中。切分收敛为单一函数，基线不是前缀时清空稳定段（宁可零缓存，绝不重复渲染规则）。
- **缓存命中口径三层分离**：理论层（字节级最长公共前缀）/ 模拟层（显式 `simulated: true`）/ 线上实测层（只由真读上游 `usage` 产生，未测即为空，绝不拿推演值顶替）。
- **缓存块零截断**：上下文预算裁剪保留带 `cacheControl` 的缓存块，只压每次请求都变的动态段，世界规则基线不会被预算挤掉。

## v2.25.1 新增（统一状态仪表盘 + 主控大屏 P1 转译拓扑，prerelease）

内测候选版（当时未进 Latest；现已被 v2.25.2 接任）：

- **统一状态总览页**：新增 `statusDashboard` 视图，五维只读聚合（人物关系/场景/人物状态/伏笔/正史），全量口径主行 + 视图过滤次行，canon 非 Tauri 降级为空，伏笔行 60 行封顶。
- **图谱维度开关**：侧边栏 10 维开关直驱画布显隐（单写者 hiddenTypes），左侧导航新入口，中英键齐备。
- **主控 P1 拓扑**：有参考阈值 + A/B/C/D 路线桩 + 四形态分支 + 能力池矩阵，控制台只读。

## v2.25.0 架构升级（结构化大纲侧车存储与上下文工程双轨接线，prerelease）

内测候选版（当时未进 Latest；现已被 v2.25.2 接任）：

- **结构化大纲侧车存储**：引入 `.novel/outline-model.json` 作为大纲的结构化真源，由 `outline-model-store.ts` 统一管理；内置三道根形状防御闸（拒绝无 schemaVersion、无 volumes、无关 JSON 等损坏形态），损坏文件恒返回 `{ model: null, error }`，绝不回退空大纲覆盖坏数据；保存前强制执行 `validateOutlineModel` 校验闸；严格采用无尾随换行格式保证 digest 稳定一致。
- **Schema 迁移机制**：建立首个 v1→v2 迁移（补齐章级 pov 视角字段），并在模型校验前执行，确保历史大纲向下兼容平滑升级。
- **上下文工程双轨接线**：`selectActiveEntities`（源 A）优先通过大纲模型 `chapter.entities` 字段精确定位实体；单值匹配直接命中，0 或 ≥2 歧义及空实体数组安全回退至旧版大纲文本扫描；保留全文长文本注入保证底线兜底。
- **解析器增强与置信度真实化**：支持四类前缀、序章/楔子/引子/终章/番外等特殊章节识别及行内粗体标签解析；章号夹取不复用合并既有章（彻底修复第零章与第一章正文吞噬缺陷）；置信度分档扩充为三档 + 分数 + 信号量，且用例经变异测试具备严格可证伪性。

## v2.24.1 修复（图谱边线变细与可视性优化，stable）

正式稳定版（已占 Latest 槽位，支持应用内自动更新）：

- **边线变细、节点回到主体**：大图档边宽由 0.2~1.2px 降到 0.12~0.75px（默认强度 100%，此前 180% 实际为 0.36~2.16px），中图 0.16~1.0px、小图 0.22~1.2px 同比收窄；节点基准同步上调（大图 4→5、中图 5→6，上限 14→15 / 17→18），密集区不再叠成黑网压住节点颜色与标签。
- **强度滑块可调细**：区间由 100~260 改为 40~200（默认 100），存量用户的 180% 仍在新区间内生效；置灰边由固定 0.3 改为按常态边减半（带 0.06 下限），不再比正常关系更粗。
- **透明度与标签限流**：边透明度上限按密度档下调（大图 0.25→0.20、中图 0.34→0.26、小图 0.42→0.32），下限 0.14→0.08；新增 `labelGridCellSize`（默认 90、聚焦 110、全部 40）限制同一网格内的标签数量，缓解中心区文字重叠，悬停与选中仍强制显示标签。
- **存储键重基**：边宽存储键改为 `lk-graph-edge-strength-v2`，已安装用户不会再读回旧默认 180%，统一落到新基准 100%。

## v2.24.0 新增（图谱知识地图化 MVP 三项，前稳定版）

正式稳定版（2026-11-01 由候选版提升为 Latest，v2.24.1 已接任；安装包由 tag Release 构建附上）：

- **节点关系抽屉**：点击图谱任一节点，右侧列出该节点信息与全部直接关联关系（入边/出边分组，含关系名与对端类型）；点关系项即选中并飞入对端节点。数据源取全量图，与头部连接数口径一致。
- **选中态高亮与置灰**：选中节点与其 1 度邻居高亮、其余节点与无关边置灰，点击画布空白取消；悬停时预览悬停节点的完整 1 度邻域；选中与图例批量高亮互斥。
- **图内搜索飞入**：模糊匹配按相关性分档（全等 > 前缀 > 子串 > 仅类型，同级按连接数排序），支持键盘上下选择；选中结果后镜头平滑飞入，并在布局落定后自动校正居中。
- **修复与改进**：抽屉不再遮挡缩放控件；对端被筛选隐藏的关系项标注「已过滤」；抽屉支持 Escape 关闭并移入焦点；搜索框补齐 combobox 语义。
## v2.23.1 修复（草稿索引隔离、无分隔符标题与既有 E2E 清零，前稳定版）

正式稳定版（已占 Latest 槽位，支持应用内自动更新）：

- **草稿索引隔离**：De-AI 另存草稿改用统一常量 `DRAFT_FILENAME_SUFFIX`（`-去AI味稿.md` / `.draft.md` / `.tmp`），判定下沉至 `flattenMdFilesBase` 单入口；章节索引、章节号提取、导出与全文索引不再把草稿混为同号正式章节；反推大纲采样同步排除草稿。
- **标题解析放宽**：无分隔符的章标题（「第一章测试」「第10章初见」「第十七回大闹天空」）可正确解析出章节序号；保留 `(?![章节卷回合])` 负向环视，RV-106 实体名守卫（「第三回合」「第二卷」等非章节）不回退。
- **13 个既有 E2E 失败清零**：修复六组导航下 `expandNavGroups` 未展开二级「更多 (N)」的共享 helper 缺陷，补齐缺失调用，对齐汉化命名与熔断横幅文案；CI 上 Windows 与 Ubuntu 双平台 E2E 测试全部 100% 通过（既有 13 项失败彻底清零）。
- **更新器实测**：通过原生 UI 自动化实测从「设置 → 更新日志 → 检查更新」拉取新版本呈现下载入口。

## v2.23.0 增强（六维评分标明模型、目录平滑迁移与思考预算，prerelease）

内测候选版（不进 Latest）：

- **六维评分标明模型**：结果标明评分模型，同一章节混用不同模型的结果时提示不可直接对比。
- **目录平滑迁移**：旧版项目目录并存时自动合并，以新目录为准，同名冲突备份至 `legacy-conflicts/`，支持整体回滚。
- **长章预算与自动保存**：Anthropic 思考预算不再挤占正文预算（max_tokens = 正文 + 思考）；关闭窗口立即保存。

## v2.22.2 修复（故事推演穿帮封堵与导航提权，prerelease）

同日已有 v2.22.1 prerelease（tag 不可变，不移动），本版不进 Latest，安装包仍用 v2.22.0：

- **穿帮封堵**：全局 recentEventDescs 按黑板 observableBy 过滤，三处决策调用点不再泄漏其他角色内心戏/私聊原文。
- **好感度实名**：【你对其他角色的情感】显示真实姓名（对角色[姓名]（ID）：好感度 X）。
- **原话直通草稿**：草稿生成注入【本节点一手推演事件序列】，台词与关键动作保留推演原话与交锋顺序。
- **导航提权**：故事推演从设置组提至开书组（紧随导演之后），首刷即可见。

## v2.21.1 调整（中文界面与落盘收紧，prerelease）

同日已有 v2.21.0 stable，本版不进 Latest，安装包仍用 v2.21.0：

- **界面**：首屏和报告页的内部英文码改成中文。测试要核对的原文留在无障碍文本里。
- **回填**：当前项目的 Canon 回填覆盖已发现的全部章节快照，不改正文。
- **巡航**：接受失败时不再把正文直接写进正式文件。

## v2.21.0 新增（状态条与第一小时，stable）

用户于 2026-10-22 批准由 prerelease 提升为 stable（同周已有 v2.20.0，节奏豁免已登记）：

- **状态条**：仪表盘、确认门、审查、校注、云备份、快照时间线、PDF 导出复用 StatusChip / MeterBar。错误文案优先，备份不画编造清单，时间线只在选中快照时显示对比。
- **写作入口**：暖纸护眼模式、第一小时能写字、热力三要素、入口分组默认折叠、主 Agent 状态诚实化。
- **文案**：灵魂文档默认 Markdown 阅读，Canon 与通用标签去黑话，空态给出下一步，浅色 muted 对比度达到 AA。

## v2.20.0 调整（全仓重构波，stable）

大文件拆分＋性能批刷＋类型加固，零 public API 变更、线协议与持久化零触碰：

- **拆分**：F1–F15 约 -5670 行（graph-view 冻结 1119 行、llm-provider 131 行、wiki-store 468 行、chat-panel 2731 行，chat-panel.spec 拆 4 文件 196 用例零损失）。
- **批刷**：chat-store 32ms/1KB、三路 CLI 后端 24ms/8KB 聚合、epub/docx/备份大构建 spawn_blocking（按章真进度）。
- **门禁**：typecheck 0、cargo 423 绿、vitest 15441 绿/0 红。

## v2.19.0 新增（15 灰卡转正，prerelease）

15 张灰卡占位全部转正为真实只读视图，planned 注册表清零：

- **WaveA 运行态**：实时执行 / 跟进中心 / 创意中心。
- **WaveB 资产库**：书架 / 类型库 / 故事模式库 / 标题工作室 / 风格引擎 / 防 AI 规则（全部 projectPath 只读装载，风格引擎挂载零写盘）。
- **WaveC 配置数据**：模型路由 / MCP 管理 / 工作流 / 市场雷达 / 帮助 / 导出中心（雷达诚实空态，不伪造条目）。
- 对抗式审查 BLOCK/MAJOR 全修 + 复审 MINOR-1~5 清零；content-area 15 cases + nav 接线，atlas 1077 模块 / gen:check 6/6。

## v2.18.1 修复（对抗式审查落地）

2.18.0 发版后由 grok-4.7(xhigh) 做终局对抗式审查，判 BLOCK（无 P0，6 条 P1），全部修复：

- **模板占位不再被读成数据**：章纲模板 `- 压力级：1-5` 曾被抓成「压力级 1」，风格雷达会显示没人写过的目标节奏。现在子弹解析与定位表都拒绝区间前缀。
- **覆盖判定不再自相矛盾**：原来一条描述命中就放行整行（同行另一条未回填被洗白）、被逗号切开的描述原文在场却判未回填、单字端点（`王` ⊂ `王府`）给出硬结论。现在全部决定性描述都要覆盖，整段描述原样出现即算覆盖，单字端点记 N/A。
- **单字人名不再造假缺口**：单字名在中文里无法可靠判人（「王」在「王府」里、在「王说」里都出现），现在恒 N/A 并列出被跳过的名字。
- **关系候选加上限**：同句共现按 C(n,2) 产出缺口会被「众人都在场」灌满；现在只判可靠名、按句内距离排序、上限 20 条，并恒定声明「共现只是候选，不是结论」。
- **能力矩阵不再是重言式**：原先用技能自己的 kinds 反推角色需求，导致「需要 X」与「有 X」永远同时成立、结构上报不出缺口。需求侧改为写作出稿管线的固定角色（计划/大纲/正文/审稿/改写/知识）。
- **未装载不画结论**：技能库未装载时不再显示「被覆盖角色：0」或「N/A（无命中）」，整段 N/A；雷达背景环在缺值轴时也对齐真实轴角。

## v2.18.0 新增能力

### 三张「如实」的图：动态热力、风格节奏、资产联动

这一批的共同原则是**不造假**：缺真源就写 N/A，不把缺失画成 0，不拿代理指标冒充质量结论。

- **动态工作热力图（进行中）**：真实写作时最想知道的是「跑到哪一步、卡在哪、每阶段烧了多少」。真源是 `.novel/status.json` 的 `stage_metrics`，按「阶段 × 时间桶」聚合 token / 耗时 / partial 计数。投影层是纯函数（时间由调用方注入），无时间戳条目单列 `undated`，超窗口条目计入 `foldedCount`；token / 耗时缺值保持 `null` 而不是 0；页面可见时 5s 轮询、隐藏时暂停、失败保留上次数据并显式报错。三条明确 N/A：无章节轴（`chapterId` 多数无值）、不是实时事件流（status.json 只有聚合）、无质量分真源。
- **风格 / 节奏雷达**：`BookStyleProfile` 的九个风格维度都是自由文本，没有有限数值范围——把它们编成半径就是造假，所以它们只以「目标风格（无数值）」文本列表出现在雷达旁边。半径只放六项**机械代理指标**（篇幅 / 对话节奏 / 段落节奏 / 句式变化 / 场景分段 / 开篇钩子，0–100，来自既有自评估打分器），面板标题与图例都写明「代理指标，不是文学评分」。卷纲定位的压力级 1–5 / 情绪强度 1–10 是另一套量纲，单独用数字卡片展示，不叠进图。没有正文就不画雷达。
- **资产联动一致性（只读诊断）**：资产产物是带 `contentHash` 的不可变快照，自动改写会破坏守恒口径，所以这里只比对、只列清单：角色状态复算 hash 与产物 hash 是否陈旧、快照记录的关系变更是否已回填角色状态（要求端点同名**且**关系文本有实质重叠，避免「同名不同事」被误判成已回填）、以及可选的图谱边缺失/无据对账。关系语义一律 `unknown`，不猜种类；角色状态未装载时整段 N/A，绝不按空集判漂移。

- **Agent 能力矩阵（只读）**：「不同小说、不同场景该派哪个 agent、配哪些技能」原本只能靠翻技能库猜。矩阵把角色声明的 `kinds/stages` 与技能声明的标记取交集，逐行给出可用技能与缺口，并单列「全角色都无人覆盖的能力」和「有技能但没人需要（冗余候选）」。技能库没装载就整段 N/A——不把「没读到」说成「零覆盖」；本面板不生成技能、不改技能库、不决定模型路由。
- **资产提取缺口（只读，续写/拆书共用）**：续写一本旧书时，前作可能压根没有资产库；拆书拆出的场景与人物也要能落进本仓资产。这里找两类缺口：`wiki/entities/characters` 有实体且在正文出现、但角色状态里没有的人；正文同句出现、但双方都没有关系条目的角色对。每条给章号、截断的证据片段，以及**可直接粘去草稿区**的补充建议（不建实体、不改资产）。单字名按最长匹配消歧（「王」不命中「王府」）；世界构建与场景没有结构化真源，一律 N/A，不猜实体。

### 冗余 A 级精简

删掉 `token-estimator.ts`（只被自己的 spec 引用的别名，唯一估算口径本就是 `context-compact.estimateCompactTokens`）。历史阶段曾以 `src/lib/novel/index.ts` 与 `novel-deferred` 作为过渡收口（现行主干已将顶层 god-barrel 与 `novel-deferred` 白名单彻底清零，统一收敛至狭义领域子 barrel `src/lib/novel/<domain>/index.ts`）。

## v2.17.1 历史能力

### 运动热力图：看得见的写作主链

写作系统最容易腐化的地方是**接线**——模块写好了却没人调用，管线走了一半就断。热力图把这件事变成可视的：

- **静态层**：`scripts/gen-module-atlas.mjs` 扫描全仓 `src/**` 建 import 图，从入口做 BFS 判可达，区分 orphan（无人调用）/ specOnly（只有测试引用）/ barrel-only（只经 barrel 暴露），按 12 条主链泳道 + 8 条支撑泳道分类。生成物 `module-atlas.generated.json` 无时间戳、字节可复现，纳入 `gen:check` 字节门禁（当前 1021 模块 / 3598 边）。
- **运行时层**：`module-heat.ts` 纯函数记录每次模块命中（环形缓冲、对数归一、注入式 sink），`campaign-runner` / `autonomous-incubator` / `director-orchestrator` / `chapter-pipeline` 四处埋点，节流落盘 `.novel/telemetry/module-heat.json`。
- **呈现层**：四色图例（当前路径 / 外部依赖 / 返工回路 / 未接线）、六格统计条、主链泳道热度着色、返工回路标记（gate→draft、review→gate）、节点下钻（出入边 / 调用次数 / 最近日志）与未接线清单。

### 主控 Agent：一句话目标 → 可审草稿

「主控 Agent」视图把目标交给 Agent 自主完成：规划 → 只读工具取证（章节 / 记忆 / 大纲 / 上下文 / 任务路由）→ 起草到草稿区。

Draft-first 是硬边界：白名单只有只读工具 + `write_chapter(draftMode=true)`，`write_memory` / `write_outline_node` **不注册**——AI 产出永远先进草稿，accept 后才回填正式正文与记忆。

### 质量自主迭代闭环

复用审查中心六维评分（爽感 / 一致性 / 节奏 / 人物 / 连贯 / 追读），按「中位 ≥9.0、最多 3 轮、最小增益 0.1」循环：评分 → 定向重写（只点名缺口最大的 4 个维度）→ 再评分。**中位达标但仍有弱维不放行**（防止被高分维度掩盖），**重写无实质提升立即停止并保留历史最佳稿**（绝不越改越差）。闭环结果转成 `gate-run` / `retry` / `accept|stage` 事件写入运行事件账本。

### 运行轨迹与工具证据回放

主控 Agent 的每次运行都能逐步回放：输入摘要、完整结果、耗时、失败原因、语义明细，点「展开原始证据」看原始工具输出（≤4000 字符）。快照落 `.novel/telemetry/main-control-trace.json`，重开面板自动载入上一次运行。

## v2.7 系列能力速览

| 波次 | 版本 | 能力 | 核心交付 |
|---|---|---|---|
| — | **v2.21.1** | **中文界面 + 回填/巡航落盘** | 首屏内部英文码改成中文 + Canon 回填覆盖已发现章节 + 巡航接受失败不再直写正文（prerelease，2026-10-22；同日已有 v2.21.0 stable，不进 Latest） |
| — | **v2.21.0** | **状态条 + 第一小时写作** | 仪表盘/确认门/审查/校注/云备份/时间线/PDF 导出复用 StatusChip 与 MeterBar + 暖纸护眼 + 入口折叠 + 文案人话化（stable，2026-10-22；用户批准由 prerelease 提升，同周已有 v2.20.0，节奏豁免已登记） |
| — | **v2.20.0** | **全仓重构波（拆分/批刷/加固）** | F1–F15 约 -5670 行零 API 变更 + 流式批刷 + spawn_blocking + serde alias 加固 + 全量门禁绿（stable，2026-10-21；安装包由 tag 构建验证通过：niko-buddy_2.20.0_windows_X64.exe + portable + sig；同周双 stable 经用户批准，打破“同周 ≤1”惯例） |
| — | **v2.19.0** | **15 灰卡转正（运行态/资产库/配置数据）** | 运行态 3 视图 + 资产库 6 视图 + 配置数据 6 视图（只读装载/诚实空态）+ 对抗审查 BLOCK/MAJOR 全修 + MINOR-1~5 清零（prerelease，2026-10-19） |
| — | **v2.18.1** | **对抗式审查修复（6 P1）** | 模板占位不再被读成压力级 / 覆盖判定不短路不误报 / 单字名恒 N/A / 关系候选上限 20 条 / 能力矩阵需求改管线 / 未装载整段 N/A（stable，2026-10-19） |
| — | **v2.18.0** | **动态工作热力图 + 风格/节奏雷达 + 资产联动诊断** | 阶段×时间桶热力（缺值 null / undated 单列 / 三条 N/A / 5s 轮询失败保留旧数据）+ 六轴机械代理雷达（自由文本风格维度不进半径 / 目标节奏不叠量纲 / 无正文不画）+ 资产联动只读比对（产物 hash 陈旧 / 快照关系未回填 / 图谱边缺多，绝不自动改写产物）+ 冗余 A 级精简（删别名与旧桶）（stable，2026-10-18） |
| — | v2.17.1 | **运动热力图 + 主控 Agent + 质量自主迭代 + 轨迹证据** | 模块接线地图（1021 模块 / 泳道分类 / orphan 识别，gen:check 字节门禁）+ 运行遥测（注入式 sink / 节流落盘）+ 热力图视图（下钻 / 未接线清单）+ 主控 Agent（只读取证 + 草稿产出）+ 六维质量闭环（中位 ≥9.0 / 3 轮 / 无提升即停保留最佳稿）+ 运行轨迹与工具证据回放（stable，2026-10-18） |
| — | v2.17.0 | 工程治理 + 导航/命令面板 + 门控体验 + 安全入口 | 命令面板与导航真源/门控错误态与可用性降级/secret-client 密钥唯一入口/巨文件拆分（deep-chapter 2917→1249、context-engine 2426→1456）/检索公共层/docs 结构索引 （stable，2026-10-17） |
| — | v2.16.0 | 自动化闭环H1/H4/H2-H3+G/H契约层 | 无头驱动器+巡航仲裁接线+弧末结算契约+晋升收拢+结构化记忆（stable，2026-10-16） |
| — | v2.15.1 | UI柔化收纳 + 管线 R1-R3 + AI自检可见化 + #208 E2E 修复 | UI柔化收纳/管线R1-R3/AI自检可见化 + #208 E2E修复（stable，2026-10-15） |
| — | v2.14.6 | J14/J15 + R24 平台期接线 + fixes 批次 + Windows-only | 历史检索反向溯源/诊断中心纵切面 + recommendPostPlateauAction 轮唱复读静默检测（additive，仅建议）+ 新建项目样例章/LLM 默认模型/导入空格行首等修复（Pre-release，2026-10-14） |
| — | v2.14.5 | maestro-odyssey 三轮自动化审计整改 | async 竞态 cancelled 守卫 + a11y aria-label/disclosure + i18n 硬编码中文清零 + 静默失败上屏 + canon chapter_number 校验（notes-only，2026-10-07） |
| — | v2.14.4 | Round15 评估驱动整改 + 供应链卫生 + 仓库清理 | F15 切分闭引号前瞻/EPUB 书名接线/跳过计数/复制失败态 + 许可表补齐归零/门精确豁免 + 删 2MB 冗余 logo（stable，2026-10-04 批准提升） |
| — | v2.14.3 | EPUB 元数据注入 + 中文兜底切分 + UX 反馈补齐 | EpubMeta 可选注入 + 缺省每次新 UUID v4 + docx/epub 共用中文句读兜底切分 + ScheduledScanSummary/toast 反馈/error-boundary 复制刷新/i18n 对称（prerelease） |
| — | v2.14.2 | 技能库卡片溢出修复 | UnifiedSkillLibrary + SkillLibrary 卡片按钮补 w-full min-w-0，名称/说明 truncate 恢复约束 + 全量测试通过 + tsc 0 错 |
| — | v2.14.0 | 巨石拆分专轮 + 六轮内部回归收敛 | context-engine/deep-chapter-generation/story-simulation-view 纯函数剥离 7 子模块（-396 行）+ R1→R6 内部回归整改收敛 + 全量 14406 用例全绿 |
| — | v2.13.0 | 多主角并行织网视图与端侧SLM防穿帮 | 多视点并行织网 (Multi-POV Mesh) + 独立前情切片与视窗隔离 + 本地 Ollama SLM 穿帮极速初筛 + Rust 原生闲时自适应向量压实 + 自主孵化器长程调度 + ISO 12207/25010/25059 质量度量导出 + 新增模块单测补齐 |
| — | v2.12.2 | UI健壮性与无障碍优化 | 消除button嵌套/React水合告警 + 弹窗Escape/遮罩关闭防死锁 + aria/title补全 + 语义token统一 + 双语字典扩充 |
| — | v2.12.1 | 三债清零批次 | 类型债零any + UI债349键i18n/aria/语义token/嵌套修复 + 测试债180新spec（test:mocks 1070/14155+graph75全绿） |
| — | v2.12.0 | 写作主链能力批次 + 导出闭环 | 章节契约/评审举证硬门/verdict解耦 + 指南针/完结清单/上下文压缩 + style_stats rollup/最小返工集/四维度重评 + 三权分立单章编排 repair-loop + PDF导出确认门/导出历史闭环 + confirm批准执行通道/status interrupted态/本地写作路径/凭据恢复/onboarding纵切面 |
| — | v2.11.0 | Capability Commander（A-34） | `select_skills` 从确定性技能查表升级为受约束能力决策层：BM25 召回（复用中文 bigram 排序）→ Rule Filter 硬裁剪（mode/intent/source/autoOnly 能力沙箱）→ LLM Capability DAG 规划（closed-world `capabilityId∈候选集` 防幻觉）→ DAG 验证（id唯一/依赖/DFS环/上限6）→ permission 门控执行 → append-only trace 落 `.novel/capability-traces/trace.jsonl`；`planExecuteEnabled && mode!="fast"` 灰度，失败静默回退查表 |
| 1 | v2.7.0 | 门控地基（历史归档） | **已归档至 `archive/unwired/`（历史架构探索，非当前运行时产品能力）**：原规划的门控解耦 / 模型切换闸 / 版本锁定 / 自动结案 / 审计报告 / Draft-first 原型；现行主链门控与 Draft-first 以 `src/` 实际运行模块为准 |
| 2 | v2.7.1 | 对抗纵深（历史归档） | **已归档至 `archive/unwired/`（历史架构探索，非当前运行时产品能力）**：原 D3 探针 / 灰区审查 / 对抗语料 / 每日回归 / 攻击向量 / 软告警原型 |
| 3 | v2.7.2 | 自动化闭环（历史归档） | **已归档至 `archive/unwired/`（历史架构探索，非当前运行时产品能力）**：原自愈回滚 / 回滚追踪 / 混沌平台 / 结案终态 / W3 干预 / 门控不变量原型 |
| 4 | v2.7.3 | 写作产能（历史归档） | **已归档至 `archive/unwired/`（历史架构探索，非当前运行时产品能力）**：原风格模板自动套用 / 回溯显影 / 记忆自动改写原型 |
| 5 | v2.7.4 | 收敛泛化（历史归档） | **已归档至 `archive/unwired/`（历史架构探索，非当前运行时产品能力）**：原维度收敛 / 跨模型偏差 / 跨语言 F1 原型 |
| 6 | v2.7.7 | 参考池覆盖 v2 | 55 号设计全链：genre 单真源 / EPUB-DOCX reveal / 数值事实检查 / 自重复率激活 / CJK 切分增强 / mojibake 修复默认开启 / RAG 注入审计 / humanizer 115 条模式矩阵 / 覆盖度 L1-L3 100% |
| 7 | v2.7.8 | 三轴 20 缺口落地（64 号实施） | 机制 7（多文件原子事务 / source 五标签 / run kind 8 种 / 批量自动连写 / 卷弧滚动 / 项目医生 / 8 模块零接线收口）+ 检索 6（chunk 标注 / RAG layer-8 注入审计 12/12 覆盖 / 查询分解 / multi-query RRF / FTS5 bigram 索引可重建 / 分支正史绑定）+ 形态 7（互动影游 + Play / 同人四模式 + 正典合并 / 翻译执行链 / 封面 provider / Webhook 守护 / 形态诊断）+ 形态 Skill 5 个（XingshiSkill） |
| 8 | v2.8.0 | 检索实测 + UI 补全 + 隔离加固（R5 线） | KB 影子双臂检索实测 harness（真实码路零镜像，golden 34 双臂 1.000 + paired 不变式）+ 判别力毒化压力臂 v2（治疗-对照：veto +64.7pp vs 无标记对照 0.0pp，先验阈值 fail-loud 入常态套件）+ 设置页 KB 路由/内容装配三区块 + R5 采集触发 UI + 隔离审计 10 面 + consent 显式裁决（三模型 P1 复评综合 9.58，95 三条件式全票 TRUE） |
| 9 | v2.8.1 | 过程债务清偿（post-tag 批次） | B1 补录 5 post-tag 清偿 commits（P1-3 DoD 迁移 vitest / P2-1 cjs→mjs / P2-5 canon 纯移 / R1 kappaAgreement 复活诊断面 / R3 cargo fmt+CI 门）+ B2 eslint 棘轮回紧 163→162（prerelease，10/2 承诺窗口内不发 stable） |
| 10 | v2.8.2 | provider 修复 + 过程债务收敛 | GLM 思考链下发修复（f06b5242）+ provider 层 max_tokens 6000 下限（734a80c9，修复 0 字节/`finish_reason=length`/无评分）；T18 公共导入面收束（458 处导入入单 barrel）+ eslint 棘轮 162→100→0 且 `--max-warnings` 删除；过程债务批次（Python 归零 / PS1 下沉 Node / `.test.ts` 白名单归零 / bench 解耦 / retry sunset 钉 v2.9.0 / eval 沙箱去 new Function / analytics-worker CI 门）；e2e 冷启动根治（ubuntu 4.25→0.25min、windows 失败 6.21min→成功 1.91min）；C1/C2 证据 hash 清单入库（prerelease） |
| 11 | v2.8.3 | 三模型共识缺陷猎取（R1–R4） | 四轮 deepseek-v4-flash + GLM-5.3-flash + qwen3.8-flash 共识审计：7 个未复核高流量面全覆盖（193 findings / 185 LINE-OK / 62 共识点）+ 累计修复 69 项确认缺陷（含 preview-panel / graph-view 两处数据丢失路径）+ 错误面统一 `formatOperationError` + i18n zh/en 双侧 2659 一致 + 反证与评审债反转（全量 12793 tests / e2e 84 全绿） |
| 12 | v2.9.0 | 任务级自定义 + 六维质量改进 + agent 链强化 | 五类任务（正文/大纲/六维审查/摘要/设定提取）可配置追加提示词与技能名单覆盖（设置→小说→任务提示词与技能，空配置逐字节等价 + 三层等价设计回归 spec）+ odyssey-improve 六维 0C/1H/4M/3L：lib→components 反向依赖 7→0 清零（llm-presets/preset-resolver 下沉 llm-config、chat-resume 下沉 lib/chat）+ 共识门控链可观测化 + 未接线 pre-plugin 链死代码清理 + 测试债 issue 化并偿还首项（story-simulation-store 冒烟 spec） |
| 13 | v2.9.1 | 安全修复 + UI 可达性批次 | 互动影游导出页运行时 XSS（CWE-79，FIX-HIGH）修复（f59b1361）+ npm audit fix 7 漏洞（2H/4M/1L）+ CI 依赖审计回归门（0544de22）+ 全局焦点环/禁用态基线 + 键盘可达卡片区 + role 语义修复（94e3eb5d）+ ARIA 嵌套 6 处包裹层重构（role=button 卡内交互控件平级化）+ mermaid 灯箱焦点回移（ee945de6）+ preview 存在性检查响亮报错（0691a58a）+ dashboard 域 H/M/L 处置（37153b3c）（prerelease） |
| 14 | v2.9.3 | 实体物理分层 + 治理审计沉淀 | wiki/entities 走 entity-subdir-resolver 按 entity_subtype 落 5 子目录（335 实体迁入，扁平字面量路径废弃→spec wiki-entities-resolver-contract）+ graph-relevance frontmatter 收敛 canonical（REV-005）+ detective-board `hsl(var(--primary))` 非法 CSS 修复（UI-001）+ 7 个 odyssey session 全库审计 50 findings 沉淀 spec/knowhow/issue 池（prerelease） |

> 说明：上表第 1–5 行（`v2.7.0`–`v2.7.4`）对应未接线原型模块均已移入 `archive/unwired/`，仅作历史架构探索留档，不再列入当前运行时产品能力；现行写作主链、Draft-first 与门控能力以 `src/` 实际运行模块为准。历史收官审计见 [`../docs/niko-buddy-codex-delivery/13-v27-series-final-audit-20260828.md`](../docs/niko-buddy-codex-delivery/13-v27-series-final-audit-20260828.md)。

---

## 许可证

本项目整体采用 [GNU General Public License v3.0 (`GPL-3.0-only`)](LICENSE) 自由开源许可证分发，完整保留上游分叉版权归属（[QMAI](https://github.com/Mochocyang/QMAI) · Mochocyang，[LLM Wiki](https://github.com/nashsu/llm_wiki) · Yong Su）。分叉点 `1fcac3ac` 之后由 `Smith-106` 独立编写、带有 `SPDX-License-Identifier: MIT` 文件头的原创源码单向兼容并入整体 `GPL-3.0-only` 作品分发。详见 [docs/legal/UPSTREAM-PROVENANCE-GPL3.md](docs/legal/UPSTREAM-PROVENANCE-GPL3.md)。

---

## 致谢

- 本项目灵感来源：（webnovel-writer）https://github.com/lingfengQAQ/webnovel-writer
- 项目框架UI设计依托LLM WIKI：https://github.com/nashsu/llm_wiki
- 内置角色灵魂设计参考女娲.skill：https://github.com/alchaincyf/nuwa-skill
- 感谢LINUXDO提供的帮助：https://linux.do/


## 相关链接

- 📖 [文档站](https://smith-106.github.io/niko-buddy/)——产品介绍、功能详解、开发者文档
- 📦 [Releases 下载](https://github.com/Smith-106/niko-buddy/releases)
- 🐛 [问题反馈](https://github.com/Smith-106/niko-buddy/issues)
- 💬 [功能建议](https://github.com/Smith-106/niko-buddy/issues/new)
- 📋 [版本发布说明（Release Notes）](https://github.com/Smith-106/niko-buddy/releases) —— 各版本功能变更与修复记录
- 🗒️ [更新日志（CHANGELOG）](./CHANGELOG.md) —— 仓库内完整版本历史（Keep a Changelog），发布语义与版本锁定说明见文内注记
