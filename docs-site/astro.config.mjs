// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// GitHub Pages 部署在 smith-106.github.io/niko-buddy，故 base 为 /niko-buddy/
export default defineConfig({
  site: 'https://smith-106.github.io',
  base: '/niko-buddy/',
  integrations: [
    starlight({
      title: 'Niko Buddy',
      // 中文优先（守 ui-conventions 桌面优先中文优先基线）
      defaultLocale: 'zh',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/Smith-106/niko-buddy' },
      ],
      sidebar: [
        {
          label: '开始',
          items: [
            { label: '首页', link: '/' },
            { label: '下载安装', link: '/download/' },
            { label: '快速开始', link: '/quickstart/' },
          ],
        },
        {
          label: '核心写作与工作室',
          items: [
            { label: '创作工作台与创作中枢', link: '/features/workbench/' },
            { label: '写作工作区', link: '/features/writing-workspace/' },
            { label: '书名工坊', link: '/features/title-studio/' },
            { label: '风格引擎', link: '/features/style-engine/' },
            { label: '反 AI 规则与去 AI 味', link: '/features/anti-ai-rules/' },
            { label: '角色与世界观工作室', link: '/features/world-character-studio/' },
            { label: '伏笔、故事线与编年史', link: '/features/foreshadowing-timeline/' },
            { label: '拆书库', link: '/features/book-analysis/' },
            { label: '导出中心', link: '/features/export-center/' },
            { label: 'MCP、ACP 与 Web Clipper', link: '/features/mcp-acp-guide/' },
          ],
        },
        {
          label: '进阶功能',
          items: [
            { label: '记忆系统', link: '/features/memory/' },
            { label: '角色灵魂', link: '/features/character-soul/' },
            { label: '审查系统', link: '/features/review/' },
            { label: '连续性引擎', link: '/features/continuity-engine/' },
            { label: '连贯性检查', link: '/features/lint/' },
            { label: '图谱', link: '/features/graph/' },
            { label: 'Canon 编辑器', link: '/features/canon-editor/' },
            { label: '资料来源', link: '/features/sources/' },
            { label: '剧情搜索', link: '/features/search/' },
            { label: '故事推演', link: '/features/story-simulation/' },
            { label: '主控 Agent', link: '/features/main-control/' },
            { label: '技能库', link: '/features/skill-library/' },
            { label: '能力指挥', link: '/features/capability-commander/' },
            { label: 'Antigravity ACP', link: '/features/antigravity-acp/' },
            { label: '动态热力 · 风格雷达 · 资产联动', link: '/features/observability-v2180/' },
            { label: '运动热力图', link: '/features/module-heatmap/' },
            { label: '备份与导出', link: '/features/backup-export/' },
            { label: '同步与备份目标', link: '/features/sync-backup/' },
            { label: '互动影游', link: '/features/interactive-film/' },
            { label: '同人模式', link: '/features/fanfic-mode/' },
            { label: '翻译工作台', link: '/features/translation/' },
            { label: '封面生成', link: '/features/cover/' },
            { label: '项目医生', link: '/features/project-doctor/' },
            { label: '回收站', link: '/features/trash/' },
            { label: '设置', link: '/features/settings/' },
          ],
        },
        {
          label: '开发者',
          items: [
            { label: '架构概览', link: '/dev/architecture/' },
            { label: '核心概念', link: '/dev/concepts/' },
            { label: '本地构建', link: '/dev/build/' },
            { label: '工程发行记录', link: '/changelog-engineering/' },
          ],
        },
      ],
      customCss: ['./src/styles/custom.css'],
    }),
  ],
});
