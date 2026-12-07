// ESLint flat config — 依赖方向门禁（boundaries/dependencies）+ 高信号代码质量/安全分层门禁。
//
// 1. 依赖方向门禁（narrow-interface whitelist）：
//    元素类型分层（首匹配优先，顺序敏感）：
//      - novel  —— src/lib/novel 领域本体；对外静态公开入口为顶层 barrel
//        （src/lib/novel/index.ts）与各子目录 barrel（src/lib/novel/*/index.ts），
//        动态按需加载走受控 `novel-deferred` 21 模块白名单。
//      - shared —— src/lib 其余共享基础层（与 novel 同属领域依赖闭包）。
//      - app    —— src 下其余一切（UI/IPC/编排层），仅可经 novel-barrel 或
//        novel-deferred 进入 novel 领域。
//    正/负 fixture 回归 `scripts/check-boundaries.mjs` 由 `npm run lint` 串联，
//    防止「元素分类失效→静默假绿」重现。
//
// 2. 分层高信号代码质量与安全规则（R3-E01）：
//    - Tier 1（error，CI 硬门）：react-hooks/rules-of-hooks（显式单规则，禁展开 v7 recommended）、
//      no-unsanitized/{method,property}、@typescript-eslint/ban-ts-comment、no-debugger。
//    - Tier 2（warn，渐进治理）：react-hooks/exhaustive-deps、@typescript-eslint/no-explicit-any
//      （测试与 src/test-helpers/** 豁免 no-explicit-any；src/**/*.generated.ts 豁免 ban-ts-comment）。

import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import reactHooks from 'eslint-plugin-react-hooks';
import noUnsanitized from 'eslint-plugin-no-unsanitized';
import globals from 'globals';

export default tseslint.config(
  // 全局忽略：构建产物 / Rust 侧 / 测试临时 / 配置文件，不进入 boundaries 判定
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      'src-tauri/**',
      'public/**',
      'docs/**',
      'docs-site/**',
      'analytics-worker/**',
      'archive/**',
      'e2e/**',
      'extension/**',
      'playwright.config.ts',
      'vite.config.ts',
      'eslint.config.js',
      '.claude/**',
      '.codex-temp/**',
      '.worktrees/**',
      'superpowers*/**',
      'SKILL/**',
    ],
  },

  // 分层高信号代码质量/安全规则（Tier 1 error + Tier 2 warn）。
  // 注意：eslint-plugin-react-hooks v7 的 configs.recommended 含 React Compiler 规则，
  // 此处仅显式启用核心规则，严禁展开 recommended；reportUnusedDisableDirectives 设为 error
  // 以捕获失效或多余的 eslint-disable 注释。
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'react-hooks': reactHooks,
      'no-unsanitized': noUnsanitized,
    },
    rules: {
      // Tier 1（error）：Hooks 正确性、原生 DOM XSS 防护、禁无理由类型静默、禁遗留 debugger
      'react-hooks/rules-of-hooks': 'error',
      'no-unsanitized/method': 'error',
      'no-unsanitized/property': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      'no-debugger': 'error',
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: 'Use getHttpFetch() from "@/lib/tauri-fetch" instead of bare fetch().',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@tauri-apps/plugin-http',
              message: 'Use getHttpFetch() or getTauriPluginFetch() from "@/lib/tauri-fetch" instead of importing @tauri-apps/plugin-http directly.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "ImportExpression[source.value='@tauri-apps/plugin-http']",
          message: 'Use getHttpFetch() or getTauriPluginFetch() from "@/lib/tauri-fetch" instead of importing @tauri-apps/plugin-http directly.',
        },
      ],
      // Tier 2（warn）：依赖数组完整性与显式 any 渐进收口
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },

  // 测试文件与测试脚手架：豁免 no-explicit-any（保留 Tier 1 全部 error 安全/Hooks 底线）
  {
    files: [
      'src/**/*.spec.{ts,tsx,js,jsx}',
      'src/**/*.test.{ts,tsx,js,jsx}',
      'src/test-helpers/**/*.{ts,tsx,js,jsx}',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-restricted-globals': 'off',
      'no-restricted-imports': 'off',
      'no-restricted-syntax': 'off',
    },
  },

  // tauri-fetch 本身是出站 HTTP 封装底座，允许内部处理原生 fetch、plugin-http 与回退
  {
    files: ['src/lib/tauri-fetch.ts'],
    rules: {
      'no-restricted-globals': 'off',
      'no-restricted-imports': 'off',
      'no-restricted-syntax': 'off',
    },
  },

  // 生成物豁免：如 src/lib/novel/t2s-map.generated.ts 头部含生成器产出的 // @ts-nocheck，
  // 须保留逐字节可复现性（gen:check）而不触发 ban-ts-comment。
  {
    files: ['src/**/*.generated.ts'],
    rules: {
      '@typescript-eslint/ban-ts-comment': 'off',
    },
  },

  // TS/TSX 解析基底（非类型感知，避免拉起完整 TS 服务）
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { sourceType: 'module', ecmaVersion: 2022 },
      globals: { ...globals.browser, ...globals.node },
    },
  },

  // eslint-plugin-boundaries：novel 窄接口依赖方向门禁
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    plugins: { boundaries },
    settings: {
      // 别名解析（tsconfig.app.json paths: "@/*" -> "./src/*"）
      'import/resolver': {
        typescript: { alwaysTryTypes: true },
      },
      // v7 语义（2026-09-10 T18-G 迁移）：elements 只匹配「目录」，无法用文件粒度描述
      // v7 语义（2026-09-10 T18-G 迁移）：elements 只匹配「目录」，无法用文件粒度描述
      // 「barrel 公开、同目录其它文件私有」。因此元素退到目录粒度，公开面改由 file
      // descriptors（boundaries/files）+ 依赖策略里的 file 选择器表达（首匹配优先）：
      //   types  = 纯 DTO / 配置类型契约（src/types）
      //   i18n   = 多语言词表（src/i18n）
      //   infra  = IPC / 命令封装（src/commands）
      //   novel  = 领域本体（src/lib/novel）
      //   shared = 共享基础层（src/lib 其余部分）
      //   stores = Zustand 状态层（src/stores）
      //   app    = UI/编排层（src 其余）：仅可经 barrel / deferred 进入 novel。
      'boundaries/elements': [
        {
          type: 'types',
          pattern: 'src/types',
          capture: ['element'],
        },
        {
          type: 'i18n',
          pattern: 'src/i18n',
          capture: ['element'],
        },
        {
          type: 'infra',
          pattern: 'src/commands',
          capture: ['element'],
        },
        {
          type: 'novel',
          pattern: 'src/lib/novel',
          capture: ['element'],
        },
        {
          type: 'shared',
          pattern: 'src/lib',
          capture: ['element'],
        },
        {
          type: 'stores',
          pattern: 'src/stores',
          capture: ['element'],
        },
        {
          type: 'app',
          pattern: 'src',
          capture: ['element'],
        },
      ],
      // 文件类别（仅文件粒度可用，与 elements 的目录粒度互补）：
      //   novel-barrel   —— novel 的静态公开入口：顶层 barrel + 子目录 barrel。
      //   novel-deferred —— 受控的「延迟公开面」：T18 决策明文「动态 await import() 保留
      //     叶子模块」（走 barrel 会把 145 模块图拖进延迟路径，实测单次冷加载 8.4s），
      //     故显式声明允许按需加载的叶子模块。
      //   novel-port     —— host-port 端口契约入口，供 stores 层注册实现及 shared 层只读访问宿主状态，app 层禁止直连。
      'boundaries/files': [
        {
          category: 'novel-barrel',
          pattern: ['src/lib/novel/index.ts', 'src/lib/novel/*/index.ts'],
        },
        {
          category: 'novel-deferred',
          pattern: [
            'src/lib/novel/agent-parser.ts',
            'src/lib/novel/agent-tools.ts',
            'src/lib/novel/canon-dual-write.ts',
            'src/lib/novel/chapter-ingest.ts',
            'src/lib/novel/context-engine.ts',
            'src/lib/novel/consensus-writing.ts',
            'src/lib/novel/de-ai-adapter.ts',
            'src/lib/novel/deep-chapter-generation.ts',
            'src/lib/novel/delete-source-memory.ts',
            'src/lib/novel/memory-center.ts',
            'src/lib/novel/project-meta.ts',
            'src/lib/novel/residual-campaign.ts',
            'src/lib/novel/review-adapter.ts',
            'src/lib/novel/search-adapter.ts',
            // G3（TASK-004）：批量提取扫库/范围选择/队列。UI（知识树 / 图谱右键）与
            // sidebar-panel-import 的批量通道一律 `await import()` 按需加载——走 barrel
            // 会把整张 novel 模块图拖进延迟路径（见上方 T18 决策）。故登记为受控延迟叶子。
            'src/lib/novel/snapshot-scanner.ts',
            'src/lib/novel/book-analysis/analysis-engine.ts',
            'src/lib/novel/book-analysis/character-disk-store.ts',
            'src/lib/novel/book-analysis/character-extraction-engine.ts',
            'src/lib/novel/book-analysis/character-llm-recognizer.ts',
            'src/lib/novel/book-analysis/simple-extraction-engine.ts',
            'src/lib/novel/book-analysis/skill-generator.ts',
          ],
        },
        {
          category: 'novel-port',
          pattern: ['src/lib/novel/host-port.ts'],
        },
        {
          category: 'shared-legacy-store',
          pattern: [
            'src/lib/agent/tools/run-chapter-workflow.ts',
            'src/lib/agent/tools/trim-context.ts',
            'src/lib/auto-save.ts',
            'src/lib/backup/import.ts',
            'src/lib/composition-root.ts',
            'src/lib/dedup-queue.ts',
            'src/lib/endpoint-probe.ts',
            'src/lib/ingest-prompts.ts',
            'src/lib/ingest-queue.ts',
            'src/lib/ingest.ts',
            'src/lib/lint.ts',
            'src/lib/mcp/context-inspection-projection.ts',
            'src/lib/mcp/pipeline-tasks.ts',
            'src/lib/mcp/settings-writers.ts',
            'src/lib/mcp/state-bridge.ts',
            'src/lib/project-activation.ts',
            'src/lib/project-file-sync.ts',
            'src/lib/project-refresh.ts',
            'src/lib/rerank.ts',
            'src/lib/reset-project-state.ts',
            'src/lib/scheduled-import.ts',
            'src/lib/search.ts',
            'src/lib/sweep-reviews.ts',
            'src/lib/wiki-graph.ts',
          ],
        },
        {
          category: 'shared-legacy-novel',
          pattern: [
            'src/lib/agent/required-tools-gate.ts',
            'src/lib/agent/tool-executor.ts',
            'src/lib/agent/tools/outline-list-helpers.ts',
            'src/lib/doctor-extras.ts',
            'src/lib/export/pdf-export-gate.ts',
            'src/lib/graph-node-page.ts',
            'src/lib/graph-relevance.ts',
            'src/lib/llm-metrics.ts',
            'src/lib/project-mutex.ts',
            'src/lib/project-store.ts',
            'src/lib/reference/search.ts',
            'src/lib/rerank.ts',
            'src/lib/search.ts',
            'src/lib/user-memory/rules-weight.ts',
            'src/lib/wiki-fts-sync.ts',
            'src/lib/wiki-graph.ts',
          ],
        },
      ],
      'boundaries/include': ['src/**/*.{ts,tsx,js,jsx}'],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            {
              from: { element: { type: 'types' } },
              allow: [{ to: { element: { type: 'types' } } }],
            },
            {
              from: { element: { type: 'i18n' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
              ],
            },
            {
              from: { element: { type: 'infra' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
                { to: { element: { type: 'infra' } } },
                { to: { element: { type: 'shared' } } },
              ],
            },
            // novel 域严禁逆向依赖 stores / app，仅通过 host-port 端口注入访问宿主状态。
            {
              from: { element: { type: 'novel' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
                { to: { element: { type: 'infra' } } },
                { to: { element: { type: 'shared' } } },
                { to: { element: { type: 'novel' } } },
              ],
            },
            // shared：维持非 novel 共享工具闭包；对 stores 仅允许纯 type import 与锁定历史白名单，对 novel 仅允许 barrel / deferred / host-port、纯 type import 与锁定历史白名单，禁止逆向依赖 app。
            {
              from: { element: { type: 'shared' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
                { to: { element: { type: 'infra' } } },
                { to: { element: { type: 'shared' } } },
                {
                  to: {
                    element: { type: 'novel' },
                    file: { categories: ['novel-barrel', 'novel-deferred', 'novel-port'] },
                  },
                },
                { to: { element: { type: 'novel' } }, dependency: { kind: 'type' } },
                { to: { element: { type: 'stores' } }, dependency: { kind: 'type' } },
              ],
            },
            {
              from: { element: { type: 'shared' }, file: { categories: ['shared-legacy-store'] } },
              allow: [
                { to: { element: { type: 'stores' } } },
              ],
            },
            {
              from: { element: { type: 'shared' }, file: { categories: ['shared-legacy-novel'] } },
              allow: [
                { to: { element: { type: 'novel' } } },
              ],
            },
            // stores 允许注入 host-port 并按窄接口使用 novel-barrel / novel-deferred。
            {
              from: { element: { type: 'stores' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
                { to: { element: { type: 'infra' } } },
                { to: { element: { type: 'shared' } } },
                { to: { element: { type: 'stores' } } },
                {
                  to: {
                    element: { type: 'novel' },
                    file: { categories: ['novel-barrel', 'novel-deferred', 'novel-port'] },
                  },
                },
              ],
            },
            // app 层只能经 novel-barrel 或 novel-deferred 进入 novel，不允许直连 host-port。
            {
              from: { element: { type: 'app' } },
              allow: [
                { to: { element: { type: 'types' } } },
                { to: { element: { type: 'i18n' } } },
                { to: { element: { type: 'infra' } } },
                { to: { element: { type: 'shared' } } },
                { to: { element: { type: 'stores' } } },
                { to: { element: { type: 'app' } } },
                {
                  to: {
                    element: { type: 'novel' },
                    file: { categories: ['novel-barrel', 'novel-deferred'] },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  },
  // 测试、基准与测试脚手架文件豁免 boundaries/dependencies（允许 vi.mock("@/stores/...") 与组件单测互引）
  {
    files: [
      'src/**/*.{spec,test,bench}.{ts,tsx,js,jsx}',
      'src/test-helpers/**/*.{ts,tsx,js,jsx}',
    ],
    rules: {
      'boundaries/dependencies': 'off',
    },
  },
  // Node 脚本与评测 harness（scripts/**、eval-harness/**）：仅启用 Tier 1 error 级守卫，
  // 保持 `--max-warnings=0` 零噪音，并隔离于 src/** 依赖边界规则之外。
  {
    files: ['scripts/**/*.{js,mjs,cjs,ts,mts}', 'eval-harness/**/*.{js,mjs,cjs,ts,mts}'],
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { sourceType: 'module', ecmaVersion: 2022 },
      globals: { ...globals.node },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      'no-debugger': 'error',
    },
  },
);
