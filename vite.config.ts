import path from "path"
import { readFileSync } from "fs"
import { execFileSync } from "child_process"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const host = process.env.TAURI_DEV_HOST

// 端口可由环境变量覆盖（默认 2420，与 tauri devUrl / vite server 保持一致）。
// 必要性：桌面端 `npm run tauri dev` 会长期占用 2420，而 playwright 的
// `reuseExistingServer` 会**静默复用开发服务器**，使 e2e 退化为 dev 模式验证
// （且 dev 的 watcher 忽略非 i18n 的 `**/*.json`，本地数据改动不触发整页重载）。显式指定 QMAI_PORT
// 可让 e2e 在空闲端口上跑真正的 `vite build` 产物。
const port = Number(process.env.QMAI_PORT ?? 2420)

// Read version from package.json at config-load time so the Settings
// UI can show the running app version without duplicating the string.
const pkgJson = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "package.json"), "utf-8"))

function resolveBuildGitSha(): string {
  const envSha = (process.env.GITHUB_SHA ?? process.env.VITE_APP_GIT_SHA ?? "").trim()
  if (envSha) return envSha.slice(0, 7)
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return out || "dev"
  } catch {
    return "dev"
  }
}

const appGitSha = resolveBuildGitSha()
const appBuildTime = new Date().toISOString()

// Vite 构建期拆分与预加载排除规则（同时兼容 POSIX `/` 与 Windows `\` 路径分隔符）
const EXCLUDED_PRELOAD_CHUNK_RE =
  /(?:^|[\\/])(?:milkdown-vendor|graphology-vendor|xyflow-vendor|echarts-vendor|mermaid-vendor|pinyin-vendor|web-novel-craft-data|character-aura-data|canon|community-summary|thrill-echarts|novel-longform-engines|novel-review-gates|novel-stage-d-kits|novel-w4-moat|novel-packs-data|novel-deai-lexicons|novel-book-analysis|novel-export-kit|anti-ai-candidate-pool)[-.]/

const REACT_VENDOR_RE = /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/
const UI_CORE_VENDOR_RE =
  /[\\/]node_modules[\\/](?:clsx|tailwind-merge|zustand|i18next|react-i18next|lucide-react|@tauri-apps)[\\/]/
const MILKDOWN_VENDOR_RE = /[\\/]node_modules[\\/](?:@milkdown|prosemirror-[^\\/]+|@prosemirror)[\\/]/
const GRAPHOLOGY_VENDOR_RE = /[\\/]node_modules[\\/](?:@react-sigma|sigma|graphology(?:-[^\\/]+)?)[\\/]/
const XYFLOW_VENDOR_RE = /[\\/]node_modules[\\/](?:@xyflow)[\\/]/
const ECHARTS_VENDOR_RE = /[\\/]node_modules[\\/](?:echarts|zrender)[\\/]/
const MERMAID_VENDOR_RE = /[\\/]node_modules[\\/]mermaid[\\/]/
const PINYIN_VENDOR_RE = /[\\/]node_modules[\\/]pinyin-pro[\\/]/

// SLIM-14: 应用已彻底移除 LaTeX/KaTeX，但 mermaid 仍通过动态 import("katex") 声明传递依赖。
// 在生产构建期将其解析为轻量空桩，避免 Rolldown 将 katex 吸入 mermaid-vendor chunk。
const KATEX_STUB_ID = "\0virtual:katex-disabled"
const stripKatexPlugin = {
  name: "qmai-strip-katex",
  enforce: "pre" as const,
  resolveId(id: string) {
    return id === "katex" || id.startsWith("katex/") ? KATEX_STUB_ID : null
  },
  load(id: string) {
    if (id !== KATEX_STUB_ID) return null
    return "export const renderToString = (s) => String(s ?? '');\nexport default { renderToString };\n"
  },
}

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), stripKatexPlugin],

  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      // 浏览器/Tauri-webview 环境 node:* 外部化崩溃 shim（vitest 走真 Node，不 alias）：
      // 生产主路径零 fs（内嵌种子），shim 保证模块求值不崩、FS 路径降级。
      ...(process.env.VITEST
        ? {}
        : {
            "node:fs/promises": path.resolve(import.meta.dirname, "./src/lib/novel/browser-fs-shim.ts"),
            "node:fs": path.resolve(import.meta.dirname, "./src/lib/novel/browser-fs-shim.ts"),
            "node:path": path.resolve(import.meta.dirname, "./src/lib/novel/browser-path-shim.ts"),
            "node:url": path.resolve(import.meta.dirname, "./src/lib/novel/browser-url-shim.ts"),
            "node:crypto": path.resolve(import.meta.dirname, "./src/lib/novel/browser-crypto-shim.ts"),
          }),
    },
  },

  define: {
    __APP_VERSION__: JSON.stringify(pkgJson.version),
    __BUILD_TIME__: JSON.stringify(appBuildTime),
    __APP_GIT_SHA__: JSON.stringify(appGitSha),
    __APP_BUILD_TIME__: JSON.stringify(appBuildTime),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  build: {
    chunkSizeWarningLimit: 700,
    modulePreload: {
      resolveDependencies(_filename: string, deps: string[]) {
        return deps.filter((dep) => !EXCLUDED_PRELOAD_CHUNK_RE.test(dep))
      },
    },
    rolldownOptions: {
      preserveEntrySignatures: false as const,
      output: {
        // 使用 Rolldown 原生 codeSplitting + priority 优先级：
        // 高优先级 react-vendor (100) / ui-core-vendor (90) 防止底层库被吸入业务/重型 vendor，
        // 同时保持默认依赖归并避免跨 chunk 循环初始化导致 TDZ 崩溃。
        codeSplitting: {
          inlineChunks: {
            maxSize: 192 * 1024,
          },
          groups: [
            { name: "preload-helper", test: /vite[\\/]preload-helper/, priority: 110, includeDependenciesRecursively: false },
            { name: "react-vendor", test: REACT_VENDOR_RE, priority: 100 },
            { name: "ui-core-vendor", test: UI_CORE_VENDOR_RE, priority: 90, includeDependenciesRecursively: false },
            { name: "milkdown-vendor", test: MILKDOWN_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "graphology-vendor", test: GRAPHOLOGY_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "xyflow-vendor", test: XYFLOW_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "echarts-vendor", test: ECHARTS_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "mermaid-vendor", test: MERMAID_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "pinyin-vendor", test: PINYIN_VENDOR_RE, priority: 50, includeDependenciesRecursively: false },
            { name: "web-novel-craft-data", test: /[\\/]skills[\\/]web-novel-craft[\\/]|[\\/]web-novel-craft-raw\.ts$/, priority: 60, includeDependenciesRecursively: false },
            { name: "character-aura-data", test: /[\\/]character-aura-builtin\.ts$/, priority: 60, includeDependenciesRecursively: false },
            { name: "startup", test: /[\\/]src[\\/]lib[\\/]novel[\\/](?:startup[\\/]|novel-session-status\.ts$|lifecycle-types\.ts$|de-ai[\\/]anti-ai-telemetry-(?:sink|wiring)\.ts$|book-analysis[\\/]task-persistence\.ts$|pipeline[\\/](?:novel-session-status-[^\\/]+|pipeline-event-recorder|run-event-ledger(?:-store)?)\.ts$|kernel[\\/]novel-status-construction\.ts$|governance[\\/]auto-arm-status\.ts$|planning[\\/]director-modes\.ts$|book-optimization[\\/]schema\.ts$|de-ai-batch[\\/]types\.ts$|chapter[\\/](?:draft-adoption-gate|chapter-save-strategy|write-review-split)\.ts$)/, priority: 58, includeDependenciesRecursively: false },
            { name: "novel-packs-data", test: /[\\/]src[\\/]lib[\\/]novel[\\/]packs[\\/]/, priority: 55, includeDependenciesRecursively: false },
            { name: "novel-deai-lexicons", test: /[\\/]src[\\/]lib[\\/]novel[\\/]de-ai[\\/](?:mechanical-slop-|avoid-ai-|anti-overcorrection-|rhythm-|de-ai-semantic-)/, priority: 55, includeDependenciesRecursively: false },
            { name: "novel-book-analysis", test: /[\\/]src[\\/]lib[\\/]novel[\\/]book-analysis[\\/]/, priority: 55, includeDependenciesRecursively: false },
            { name: "novel-export-kit", test: /[\\/]src[\\/]lib[\\/]novel[\\/]export-kit[\\/]/, priority: 55, includeDependenciesRecursively: false },
            { name: "novel-longform-engines", test: /[\\/]src[\\/]lib[\\/]novel[\\/](?:review[\\/]zero-frame-seam-verifier|canon[\\/]declarative-invariants-commerce|control-plane[\\/]batch-unit-orchestrator|memory[\\/]ledger-hygiene|context[\\/]context-budget-pruner)\.ts$/, priority: 56, includeDependenciesRecursively: false },
            { name: "novel-review-gates", test: /[\\/]src[\\/]lib[\\/]novel[\\/](?:review[\\/](?:unified-mechanical-gate|commercial-conversion-audit|setup-payoff-sufficiency|outline-drift-audit|character-voice-audit)|control-plane[\\/]pipeline-recipe|canon[\\/](?:wiki-living-docs|world-constraint-gate)|planning[\\/]spatiotemporal-guard|skills[\\/]prompt-overrides-store)\.ts$/, priority: 56, includeDependenciesRecursively: false },
            { name: "novel-stage-d-kits", test: /[\\/]src[\\/]lib[\\/]novel[\\/](?:planning[\\/](?:cliffhanger-slicer|canonical-terms|story-timeline-axis)|chapter[\\/](?:chapter-refactor-planner|draft-cherry-pick)|review[\\/](?:cast-pov-balance|social-address-gate|offline-zh-proofread))\.ts$/, priority: 56, includeDependenciesRecursively: false },
            { name: "novel-w4-moat", test: /[\\/]src[\\/]lib[\\/](?:novel[\\/](?:chapter[\\/](?:chapter-title-audit|chapter-title-sync(?:-transforms)?)|control-plane[\\/](?:batch-unit-scorecard-isolation|remaster-campaign|review-ledger)|governance[\\/]retcon-workflow|memory[\\/]author-global-assets|review[\\/](?:macro-scale-inflation-audit|offline-zh-proofread-helpers|platform-telemetry-attribution|unified-mechanical-gate-helpers))|mcp[\\/](?:draft-record-review-ledger|remaster-commit-gate-helpers|w4-exposure-(?:handlers|helpers)|w4-industrial-handlers))\.ts$/, priority: 56, includeDependenciesRecursively: false },
          ],
        },
      },
    },
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  // 显式绑 127.0.0.1：Chromium（playwright/WebView2）把 localhost 硬编码解析为
  // 127.0.0.1，而 Node verbatim DNS 在 macOS 上优先 ::1——CI E2E 曾因 vite 只绑
  // ::1 导致页面空白（root 空 → playwright 判 hidden）。绑 IPv4 loopback 三平台通。
  server: {
    port,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 2421,
        }
      : undefined,
    watch: {
      ignored: [
        "**/src-tauri/**",
        "**/node_modules/**",
        "**/dist/**",
        "**/.vite/**",
        "**/.novel/**",
        "**/chapters/**",
        "**/wiki/**",
        "**/target/**",
        "**/*.snapshot.*",
        (filePath: string) =>
          filePath.endsWith(".json") &&
          !/[\\/]src[\\/]i18n[\\/][^\\/]+\.json$/i.test(filePath),
        "**/*.store",
      ],
    },
  },

  // E2E 服务端口与 server 一致（R4）：playwright 在本端口上跑 `vite preview`（构建
  // 产物），而非 `vite dev`。dev 形态下首个请求要按需 transform 整图（barrel 后 145
  // 模块），CI runner 上曾反复撞穿 beforeEach 的 `#root` 等待从而被 120s 超时硬扛；
  // 预构建产物把冷启动从「按需 transform」降为「读一份 JS」，同端口对齐使 baseURL 不变。
  preview: {
    port,
    strictPort: true,
    host: host || "127.0.0.1",
  },

  test: {
    environment: "node",
    // Include bench files alongside test/spec so `npm run bench` works.
    // Default test:mocks/test:llm commands exclude *.bench.ts via their
    // own --exclude patterns or don't glob them.
    include: [
      "**/*.{test,spec}.?(c|m)[jt]s?(x)",
      "**/*.bench.ts",
    ],
    // node:test 资产 (由 `npm run test:scripts:extra` 与 CI checks.yml 显式运行, vitest 不收集):
    // residual-rewrite-toolkit 的 smoke spec 用 node:test API, vitest include 模式会匹配
    // *.spec.mjs 但 0 测试注册 → 文件级 "No test suite found" 失败。排除, 保持其 node --test 运行方式。
    // 注意: 显式 exclude 会覆盖 vitest 默认排除 (node_modules/dist 等), 必须完整继承。
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "e2e/**",
      "archive/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
      "scripts/residual-rewrite-toolkit.spec.mjs",
    ],
    // Loads .env.test.local into process.env for real-LLM tests.
    // The loader itself is a no-op if the file is absent, so this is
    // safe to keep on for every test run.
    setupFiles: [
      "./src/test-helpers/load-test-env.ts",
      "./src/test-helpers/setup-i18n-mock.ts",
      "./src/test-helpers/setup-novel-host.ts",
    ],
    // R2-E01: 三组设置组件并发竞态已根治，摘除过期 CI retry: 2，保持确定性 loud fail。
    retry: 0,
    // T18 barrel 收口（2026-09-08）：单入口 barrel 使「首个动态 import」的冷加载
    // 面显著变大（实测 chapter-ingest / reset-project-state 冷加载 ~7.2s，
    // 击穿默认 5s → 假红；见 docs 报告 P1-6 与 flaky 台账）。默认提升到 15s
    // （≈2× 实测量），让超时报警仍对真回归敏感，不用 retry 掩盖。
    testTimeout: 15000,
    // T5 flaky 治理（2026-08-23）+ E5-01 Vitest 4 迁移：forks pool 全量并发下 worker
    // 启动握手超时（B 类）+ 5s testTimeout 被 CPU 争抢击穿（A 类）——通过顶层 pool + maxWorkers
    // 限流到 4 worker（替代已废弃的 poolOptions.forks.maxWorkers）；代价是全量跑更慢（263-344s → ~400-500s）。
    pool: "forks",
    maxWorkers: 4,
    // 覆盖率基线（2026-08-16 战役启动）：全口径 s/l/b/f，目标 100%（白名单排除）
    // 测量命令：npm run test:coverage
    // 白名单（7 项，analyze 冻结）：
    //   src/main.tsx 入口 / src/i18n/index.ts 初始化副作用 / src/config/help-links.ts 纯 URL 数据 /
    //   src/types/*.ts 纯 interface / src/test-helpers/** 测试工具 / src/vite-env.d.ts 类型声明
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.{spec,test}.ts",
        "src/**/*.{spec,test}.tsx",
        "src/**/*.d.ts",
        "src/main.tsx",
        "src/i18n/index.ts",
        "src/config/help-links.ts",
        "src/types/**",
        "src/test-helpers/**",
        "src/lib/novel/vendor/**",
        "src/lib/novel/__fixtures__/**",
      ],
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: {
        // 覆盖率门禁三层口径说明（诚实对齐，避免文档与配置语义冲突）：
        // 1. 58 号 C 共识底线：全仓四维绝不得下调低于 80/75/80/80；
        // 2. CI 日常防回退棘轮（权威硬门）：`npm run test:coverage:ratchet` 读取
        //    `scripts/coverage-baseline.json`（只升不降，每次改动不得低于已锁定实测基线）；
        // 3. 本处 `vite.config.ts` 阈值（99.9/97/99.5/99.9）：用于定向高保护战役收口目标上限；
        //    历史不可达分支登记详见 `docs/unreachable-branch-ledger.md`。
        statements: 99.9,
        branches: 97,
        functions: 99.5,
        lines: 99.9,
      },
    },
  },
}))
