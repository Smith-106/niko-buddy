# Skills 技能系统

本目录包含应用运行时及构建期需要的 skill 资源，包括写作路由技能、网文技法知识库和去 AI 味 skill。

## 目录结构

```
skills/
├── SkillHub/               # 8 大类写作/角色技能路由（99 个 SKILL.md，构建期 import.meta.glob 内联）
├── web-novel-craft/        # 网文创作技法知识库（51 篇 Markdown 指南，7 大主题子目录；构建期经 web-novel-craft-seed.ts 接入内置技能库、UI 与只读 MCP 检索）
├── good-writing/           # 观点/科普写作规则集（SKILL.md 与风格样本参考，运行时由 de-ai-adapter.ts 动态读取）
└── de-ai-writing/          # 去 AI 味规则包与参考文档（SKILL.md 由 de-ai-skill-editor.tsx ?raw 内联）
    └── references/
        ├── ai-trace-index.md       # AI痕迹轻量索引
        ├── ai-trace-detector.md    # 24项AI痕迹检测详解
        └── translation-guardrails.md # 翻译护栏规则
```

## 去AI味skill（de-ai-writing/）

通用去AI味技能的参考文档，供深入了解去AI味规则使用。

### 核心文件

- **ai-trace-index.md** - AI痕迹Top 5-10优先清单
- **ai-trace-detector.md** - 24项AI痕迹检测详解（词汇层、句式层、叙事层、逻辑层、风格层）
- **translation-guardrails.md** - 翻译任务的结构保真规则

### 去AI味规则使用

默认去 AI 味规则来自 `skills/de-ai-writing/SKILL.md`（由 `src/components/novel/de-ai-skill-editor.tsx` 通过 Vite `?raw` 在构建期内联）。用户可通过项目目录覆盖或扩写（优先级：`.niko-buddy/de-ai-skills.json` → `de-ai-skills.json` → `de-ai-skill.txt`）：

1. 在项目根目录创建 `de-ai-skill.txt`（或 `.niko-buddy/de-ai-skills.json`）
2. 写入自定义规则
3. 系统优先读取项目自定义规则并回退至内置规则

## 自定义角色视角

应用支持创建自定义角色视角，存储在：
```
<项目>/.qmai/character-auras/<id>-<name>-perspective/
```

自定义角色与内置角色共存，可以随时创建、编辑、删除。

## 技术说明

- 内置角色视角在应用打包时会被复制到应用资源目录
- 便携版：skills 文件夹直接在 exe 旁边
- 安装版：skills 在安装目录的 _up_ 子目录中
- 运行时加载逻辑：项目目录 → exe目录 → 资源目录（多路径回退）

## 贡献

如需添加新的内置角色视角，请遵循现有的SKILL.md格式：

```markdown
---
name: character-name-perspective
description: |
  角色简介和灵魂定位
---

# 角色名 · 角色灵魂操作系统

## 角色扮演规则
...

## 核心心智模型
...

## 表达特征
...
```

---

**注意与打包说明**：本目录包含应用运行时及构建期必需的技能资源，请勿删除或重命名。`src-tauri/tauri.conf.json` 将本目录打包进桌面安装包资源：
- 运行时磁盘消费：`src/lib/novel/de-ai/de-ai-adapter.ts` 动态解析 `skills/good-writing/SKILL.md`。
- 构建期内联资产：`src/components/novel/de-ai-skill-editor.tsx`（`skills/de-ai-writing/SKILL.md?raw`）、`src/lib/novel/skills/skill-hub-seed.ts`（`import.meta.glob("../../../../skills/SkillHub/**/SKILL.md")`）与 `src/lib/novel/skills/web-novel-craft-seed.ts`（`import.meta.glob("../../../../skills/web-novel-craft/**/*.md")`）。
