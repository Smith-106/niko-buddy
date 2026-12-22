---
title: 角色与世界观工作室
description: 集中管理世界观词条、角色状态账本与知识素材库，让百万字长篇设定始终自洽
---

# 角色与世界观工作室

百万字长篇创作最怕“前面写死的人后面又出来说话”“秘籍境界前后对不上”“刚拿到的法宝下一章消失了”。Niko Buddy 将**世界观设定库（`worldLibrary`）**、**状态账本（`stateLedger`）**与**知识库（`knowledgeLibrary`）**联动为一体，帮助你像维护百科一样轻松维护整部作品的世界观与角色档案。

## 三大核心面板

### 1. 世界观设定库（`worldLibrary`）

- 按**角色、物品、地点、势力组织、重大事件**物理分层管理设定档案（位于项目 `wiki/entities/` 下）。
- 设定页内置 **Milkdown 7 富文本 Markdown 编辑器**，支持所见即所得排版与 `[[双链]]` 实体互引。
- 搭配 [角色灵魂](/niko-buddy/features/character-soul/) 与 [图谱](/niko-buddy/features/graph/)，可从任意设定卡片一键追踪人物关系网络。

### 2. 状态账本（`stateLedger`）

- 记录角色在不同章节节点上的**动态状态**：当前所处位置、伤势/修为境界、持有关键道具、与他人的好感度变化与**角色认知边界（`knows` / `does_not_know`）**。
- 当你在写作新章节时，上下文引擎会自动拉取最近出场的角色状态与认知清单，防止角色说出“按剧情他根本不可能知道的秘密”。

### 3. 知识与素材库（`knowledgeLibrary`）

- 集中存放与本书相关的考据资料、历史官制、兵器谱与地图笔记。若通过 [Web Clipper](/niko-buddy/features/mcp-acp-guide/) 剪藏外部网页，资料会落盘于 `<项目目录>/sources/clipped/`，可通过主控 Agent 的 `list_sources` / `read_source_file` 工具或项目目录直接查阅（非资产库或侧栏自动开箱展示）。
- 支持通过 SQLite FTS5 与本地向量混合检索，在写作侧边栏用 `@引用` 精准注入当前章节，不浪费宝贵的上下文窗口。

## 与正史和审查的联动

- 设定与状态变更均遵循 Draft-first 原则：章节定稿采纳后自动提炼状态增量，高风险核心规则可在 [Canon 编辑器](/niko-buddy/features/canon-editor/) 中锁定为不可违背的“正史铁律”。
- 在 [审查系统](/niko-buddy/features/review/) 与 [连续性引擎](/niko-buddy/features/continuity-engine/) 中，任何与状态账本或世界观铁律冲突的正文都会在 P0 一致性门控被优先标出。
