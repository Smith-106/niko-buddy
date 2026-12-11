import path from "path"
import { readFileSync } from "fs"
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

// Vite 构建期拆分与预加载排除规则（同时兼容 POSIX `/` 与 Windows `\` 路径分隔符）
const EXCLUDED_PRELOAD_CHUNK_RE =
  /(?:^|[\\/])(?:milkdown-vendor|katex-vendor|graphology-vendor|xyflow-vendor|monaco-vendor|echarts-vendor|cytoscape-vendor|canon|community-summary|thrill-echarts)[-.]/

const REACT_VENDOR_RE = /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/
const UI_CORE_VENDOR_RE = /[\\/]node_modules[\\/](?:clsx|tailwind-merge|zustand|i18next|react-i18next)[\\/]/
const MILKDOWN_VENDOR_RE = /[\\/]node_modules[\\/](?:@milkdown|prosemirror-[^\\/]+|@prosemirror)[\\/]/
const KATEX_VENDOR_RE = /[\\/]node_modules[\\/](?:katex|remark-math|rehype-katex)[\\/]/
const GRAPHOLOGY_VENDOR_RE = /[\\/]node_modules[\\/](?:@react-sigma|sigma|graphology(?:-[^\\/]+)?)[\\/]/
const XYFLOW_VENDOR_RE = /[\\/]node_modules[\\/](?:@xyflow)[\\/]/
const MONACO_VENDOR_RE = /[\\/]node_modules[\\/](?:@monaco-editor|monaco-editor)[\\/]/
const ECHARTS_VENDOR_RE = /[\\/]node_modules[\\/](?:echarts|zrender)[\\/]/
const CYTOSCAPE_VENDOR_RE = /[\\/]node_modules[\\/](?:cytoscape(?:-[^\\/]+)?)[\\/]/
// 启动热路径轻量 novel 模块独立成块，防止被 Rolldown 合并进 1.7MB canon 块
const NOVEL_STARTUP_RE =
  /[\\/]src[\\/]lib[\\/]novel[\\/](?:startup[\\/]|novel-session-status(?:-[^\\/]+)?\.ts|novel-status-construction\.ts|anti-ai-telemetry-(?:sink|wiring)\.ts|book-analysis[\\/]task-persistence\.ts)/

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],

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
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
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
      output: {
        // 使用 Rolldown 原生 codeSplitting + includeDependenciesRecursively: false，
        // 避免 manualChunks 的递归归并把 react 误吸入 @react-sigma 所属的 graphology-vendor，
        // 同时将启动期轻量 novel 模块独立于 1.7MB canon 主块之外。
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            { name: "react-vendor", test: REACT_VENDOR_RE, priority: 100 },
            { name: "ui-core-vendor", test: UI_CORE_VENDOR_RE, priority: 90 },
            { name: "novel-startup", test: NOVEL_STARTUP_RE, priority: 80 },
            { name: "milkdown-vendor", test: MILKDOWN_VENDOR_RE, priority: 50 },
            { name: "katex-vendor", test: KATEX_VENDOR_RE, priority: 50 },
            { name: "graphology-vendor", test: GRAPHOLOGY_VENDOR_RE, priority: 50 },
            { name: "xyflow-vendor", test: XYFLOW_VENDOR_RE, priority: 50 },
            { name: "monaco-vendor", test: MONACO_VENDOR_RE, priority: 50 },
            { name: "echarts-vendor", test: ECHARTS_VENDOR_RE, priority: 50 },
            { name: "cytoscape-vendor", test: CYTOSCAPE_VENDOR_RE, priority: 50 },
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
    // node:test 资产 (node --test 运行, vitest 不收集): residual-rewrite-toolkit
    // 的 smoke spec 用 node:test API, vitest include 模式会匹配 *.spec.mjs 但
    // 0 测试注册 → 文件级 "No test suite found" 失败。排除, 保持其 node --test 运行方式。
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
        // 58 号 C 共识：100/100/100/100 结构性不可达（57A 实测 lines 82%）
        // → 分层阈值：全局基线 + 核心写作主链高保护
        // 注：vitest 支持对象 key 为 glob；此处保留全局四维基线，
        //     核心模块高保护在政策文档中以定向测量命令执行
        //
        // 2026-11-07 棘轮门（用户裁决，覆盖率战役收口后）：四维贴近实测值设门，锁住战役成果，
        // 任何维度回退即 exit 非零 —— 不再是「已知恒红」的战役期临时值。
        // 历史不可达分支登记详见 docs/unreachable-branch-ledger.md。
        // 下调仍受 58 号 C 共识约束：四维不得低于 80/75/80/80。
        statements: 99.9,
        branches: 97,
        functions: 99.5,
        lines: 99.9,
      },
    },
  },
}))
