---
# Starlight 首页：产品官网门面 + 技术文档入口
layout: ../../layouts/Home.astro
title: Niko Buddy
description: 面向长篇小说的记忆型 AI 写作桌面系统
---

import { Card, CardGrid } from '@astrojs/starlight/components';

# Niko Buddy

**面向 200 万～300 万字量级连载小说创作的记忆型 AI 写作桌面系统。**

> 写前自动提取上下文 → 写后自动沉淀章节记忆 → 图谱追踪关系变化 → 审查系统防止崩坏 → 人工确认最终定稿

普通 AI 写作工具的痛点：写到后期 AI 遗忘前文、人物性格不一致、时间线混乱、伏笔丢失。Niko Buddy 通过结构化记忆系统、SQLite FTS5 / 向量 / 图谱混合检索引擎与 Draft-first 安全边界，让 AI 在每次生成时都能“记住”之前的一切，同时提供**面向中文长篇的沉浸式章节写作器（自动首行缩进 / `[[双链]]` / `/` Slash 菜单 / 选区局部润色）**与**设定页 Milkdown 7 编辑器**。

<CardGrid stagger>
  <Card title="✍️ 沉浸式中文写作与设定编辑" icon="pencil">
    章节写作器原生适配中文长篇排版（自动首行缩进、双链引用、Slash 快捷指令、选区润色），角色与世界观设定页配备 Milkdown 7 富文本 Markdown 编辑器。
  </Card>
  <Card title="📚 记忆系统" icon="bookmark">
    章节摄取自动结构化为可检索记忆单元，上下文引擎按优先级组装 token 预算控制的上下文包。
  </Card>
  <Card title="🎭 角色灵魂与世界观" icon="user">
    项目灵魂文档 + 角色视角（NvwaSKILL）+ 角色认知追踪（knows / does_not_know）+ 状态账本。
  </Card>
  <Card title="📖 六大创作工作室" icon="open-book">
    覆盖书名工坊、风格引擎、反 AI 规则、角色与世界观、伏笔与时间线、拆书库，贯通开书策划到精修定稿。
  </Card>
  <Card title="🔍 三重门控与审查系统" icon="magnifier">
    一致性（P0）&gt; 去 AI 味（P1）&gt; 文学质量（P2）固定门控，配合六维审查、事实核查与伏笔债务追踪。
  </Card>
  <Card title="🕸️ 图谱与全格式导出" icon="graph">
    Sigma.js + ForceAtlas2 实体关系网络可视化，支持一键导出 TXT / DOCX / EPUB / PDF 与外部 MCP / ACP 联动。
  </Card>
</CardGrid>

## 立即开始

- **下载安装** → 查看 [下载安装指南](/niko-buddy/download/) 或前往 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases/latest) 获取最新 Windows 安装包
- **快速上手** → 看 [快速开始](/niko-buddy/quickstart/) 配置模型并写第一章
- **探索工作室** → 从 [创作工作台](/niko-buddy/features/workbench/) 了解六大创作工作室与全格式导出中心
- **了解架构** → 看 [架构概览](/niko-buddy/dev/architecture/) 理解 8 层设计

## 技术栈

桌面框架 Tauri 2 · 前端 React 19 + TypeScript + Vite · 样式 Tailwind CSS 4 · 状态 Zustand 5 · 章节写作器（面向中文长篇的沉浸式编辑器）+ 设定页 Milkdown 7 编辑器 · 图谱 Sigma.js 3 · 向量存储 LanceDB · 后端 Rust · 本地优先架构（所有数据存储本地，LLM 调用除外）。

## 适用场景

- **网文日更作者**：保持长篇连载质量、防止人设与战力崩坏
- **小说策划者**：系统管理世界观、势力关系、伏笔账本与多线时间轴
- **AI 辅助写作者**：让大模型在百万字长篇创作中始终记住前文与角色认知边界
- **风格打磨与学习者**：通过拆书库、风格引擎与反 AI 规则沉淀专属个人文风
