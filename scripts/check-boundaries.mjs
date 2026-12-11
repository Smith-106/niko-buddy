#!/usr/bin/env node
// boundaries 门禁正/负 fixture 回归（T18-G 残留项，2026-09-10）
//
// 动机：2026-09-09 发现 eslint-plugin-boundaries 7.2.0 的 elements 为「目录」匹配，
// 旧配置既把 barrel 自身判为违规（假阳），又可能放过直属深导入（漏判），且「把目录加进
// public」会得到 0 命中的假绿。假绿之所以能存活，是因为只有 lint 计数、没有正/负对照。
// 本脚本用 ESLint API 对 3 条固定导入形态做断言：
//   1) barrel 导入        → 必须放行（0 条 boundaries/dependencies）
//   2) 直属深导入        → 必须命中
//   3) 嵌套深导入        → 必须命中
// 第 2/3 条同时是熔断器：resolver 或元素分类一旦失效（导入无法被归类 → 静默放行），
// 它们会先变成 0 命中并失败，而不是让门禁悄悄假绿。
//
// 用法：node scripts/check-boundaries.mjs（由 npm run lint 串联，CI node-gates 覆盖）

import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import ts from 'typescript'

const WIKI_STORE_SPECIFIER_RE =
  /^(?:@\/stores\/|\.{1,2}\/(?:stores\/)?)wiki-store(?:\.[cm]?[jt]sx?|\/index(?:\.[cm]?[jt]sx?)?)?$/

/**
 * 解析 TS 源码，返回所有指向 `wiki-store` 的运行时依赖（含静态值 import / 副作用 import /
 * 值 re-export / 动态 `import()` / `require()`）；纯类型 `import type` 与全 `type` 具名导入放行。
 */
export function findWikiStoreRuntimeImports(text, fileName = 'store-config-slices.ts') {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const violations = []
  const record = (node) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    violations.push(`L${line + 1}: ${node.getText(sourceFile).replace(/\s+/g, ' ').trim()}`)
  }

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (WIKI_STORE_SPECIFIER_RE.test(node.moduleSpecifier.text)) {
        const clause = node.importClause
        const isTypeOnly =
          Boolean(clause?.isTypeOnly) ||
          Boolean(
            clause &&
              !clause.name &&
              clause.namedBindings &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.length > 0 &&
              clause.namedBindings.elements.every((el) => el.isTypeOnly),
          )
        if (!isTypeOnly) record(node)
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (WIKI_STORE_SPECIFIER_RE.test(node.moduleSpecifier.text)) {
        const isTypeOnly =
          node.isTypeOnly ||
          Boolean(
            node.exportClause &&
              ts.isNamedExports(node.exportClause) &&
              node.exportClause.elements.length > 0 &&
              node.exportClause.elements.every((el) => el.isTypeOnly),
          )
        if (!isTypeOnly) record(node)
      }
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg) && WIKI_STORE_SPECIFIER_RE.test(arg.text)) {
        record(node)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RULE = 'boundaries/dependencies'
// 探针文件本身不入库（lintText 虚拟路径）：只需位于 src/ 下以落入 app 分类。
const PROBE_FILE = path.join(root, 'src', '__boundaries_probe__', 'probe.ts')

const CASES = [
  {
    name: 'barrel 导入必须放行',
    expectation: 'allow',
    code: "import { applyFileEdits } from '@/lib/novel'\n\nexport const probe = applyFileEdits\n",
  },
  {
    name: '受控延迟公开面（动态叶子）必须放行',
    expectation: 'allow',
    code: "export async function probe() {\n  const { applyFileEdits } = await import('@/lib/novel/agent-tools')\n  return applyFileEdits\n}\n",
  },
  {
    name: '内部模块直属深导入必须命中',
    expectation: 'flag',
    code: "import { sanitizeEntitySlug } from '@/lib/novel/graph-adapter'\n\nexport const probe = sanitizeEntitySlug\n",
  },
  {
    name: '内部模块嵌套深导入必须命中',
    expectation: 'flag',
    code: "import type { AnalysisDepth } from '@/lib/novel/book-analysis/types'\n\nexport const probe: AnalysisDepth = 'fast'\n",
  },
  {
    // C6 步骤①：契约层零运行时依赖 —— store-config-slices 不得出现 wiki-store 运行时
    // import（防类型→运行时耦合倒灌）。AST 熔断（与 boundaries/dependencies 正交：
    // 同 element 内互访默认放行，lint 规则拦不住）。
    // 允许 `import type`（含多行与行内 `type` 具名导入）；值 import / 动态 import() 即 FAIL。
    name: 'C6 契约层不得依赖 wiki-store 运行时',
    expectation: 'absent',
    check: () => {
      const file = path.join(root, 'src', 'stores', 'store-config-slices.ts')
      const text = fs.readFileSync(file, 'utf-8')
      const bad = findWikiStoreRuntimeImports(text, file)
      return bad.length === 0 ? null : `发现 wiki-store 运行时 import ${bad.length} 处：${bad[0]}`
    },
  },
  {
    name: 'C7 novel 层不得逆向依赖 stores',
    expectation: 'flag',
    filePath: path.join(root, 'src', 'lib', 'novel', '__boundaries_probe__', 'probe.ts'),
    code: "import { useWikiStore } from '@/stores/wiki-store'",
  },
  {
    name: 'C8 novel 层不得逆向依赖 app 视图',
    expectation: 'flag',
    filePath: path.join(root, 'src', 'lib', 'novel', '__boundaries_probe__', 'probe.ts'),
    code: "import '@/App'",
  },
  {
    name: 'C9 infra 命令层不得依赖 novel 领域',
    expectation: 'flag',
    filePath: path.join(root, 'src', 'commands', '__boundaries_probe__', 'probe.ts'),
    code: "import '@/lib/novel'",
  },
  {
    name: 'C10 infra 命令层不得依赖 stores',
    expectation: 'flag',
    filePath: path.join(root, 'src', 'commands', '__boundaries_probe__', 'probe.ts'),
    code: "import { useWikiStore } from '@/stores/wiki-store'",
  },
  {
    name: 'C11 types 纯类型层不得依赖 shared 运行时',
    expectation: 'flag',
    filePath: path.join(root, 'src', 'types', '__boundaries_probe__', 'probe.ts'),
    code: "import { logger } from '@/lib/utils'",
  },
  {
    name: 'C12 stores 层允许引入 novel host-port 端口注册入口',
    expectation: 'allow',
    filePath: path.join(root, 'src', 'stores', '__boundaries_probe__', 'probe.ts'),
    code: "import { registerNovelHostPorts } from '@/lib/novel/host-port'",
  },
  {
    name: 'C13 app 层允许从 novel/canon 领域子入口导入',
    expectation: 'allow',
    code: "import { CANON_EDGE_KINDS } from '@/lib/novel/canon'",
  },
  {
    name: 'C14 所有 novel 领域子入口（src/lib/novel/*/index.ts）禁止通配符 export *',
    expectation: 'absent',
    check: () => {
      const novelDir = path.join(root, 'src', 'lib', 'novel')
      const domains = fs
        .readdirSync(novelDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(novelDir, e.name, 'index.ts')))
        .map((e) => e.name)
      if (domains.length === 0) {
        return '未发现任何 novel 子域 index.ts'
      }
      for (const domain of domains) {
        const file = path.join(novelDir, domain, 'index.ts')
        const raw = fs.readFileSync(file, 'utf-8')
        const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
        if (/\bexport\s+\*/.test(clean)) {
          return `${domain}/index.ts 存在禁止的 wildcard export *`
        }
      }
      return null
    },
  },
  {
    name: 'C15 shared 非豁免文件不得运行时导入 stores',
    expectation: 'disallow',
    filePath: path.join(root, 'src', 'lib', '__boundaries_probe__', 'probe.ts'),
    code: "import { useWikiStore } from '@/stores/wiki-store'",
  },
  {
    name: 'C16 shared 层不得逆向导入 app 视图层',
    expectation: 'disallow',
    filePath: path.join(root, 'src', 'lib', '__boundaries_probe__', 'probe.ts'),
    code: "import { SidebarPanel } from '@/components/layout/sidebar-panel'",
  },
  {
    name: 'C17 eslint 豁免白名单封顶（novel-deferred<=21, shared-legacy-store<=1, shared-legacy-novel<=0）且零死路径',
    expectation: 'absent',
    check: async () => {
      const { default: eslintConfig } = await import('../eslint.config.js')
      const boundariesBlock = eslintConfig.find((entry) => entry?.settings?.['boundaries/files'])
      const groups = boundariesBlock?.settings?.['boundaries/files'] ?? []
      const deferred = groups.find((g) => g.category === 'novel-deferred')?.pattern ?? []
      const legacy = groups.find((g) => g.category === 'shared-legacy-store')?.pattern ?? []
      const legacyNovel = groups.find((g) => g.category === 'shared-legacy-novel')?.pattern ?? []
      if (deferred.length > 21) {
        return `novel-deferred 白名单膨胀至 ${deferred.length}（上限 21）`
      }
      if (legacy.length > 1) {
        return `shared-legacy-store 白名单膨胀至 ${legacy.length}（上限 1）`
      }
      if (legacyNovel.length > 0) {
        return `shared-legacy-novel 白名单膨胀至 ${legacyNovel.length}（上限 0）`
      }
      const missing = [...deferred, ...legacy, ...legacyNovel].filter((rel) => !fs.existsSync(path.join(root, rel)))
      if (missing.length > 0) {
        return `eslint 豁免清单存在失效路径: ${missing.join(', ')}`
      }
      return null
    },
  },
  {
    name: 'C18 禁止在 tauri-fetch.ts 与测试外直接导入 @tauri-apps/plugin-http',
    expectation: 'absent',
    check: async (eslint) => {
      const prodProbe = path.join(root, 'src', '__boundaries_probe__', 'http_probe.ts')
      const basePath = path.join(root, 'src', 'lib', 'tauri-fetch.ts')
      const staticRes = await eslint.lintText("import { fetch } from '@tauri-apps/plugin-http'\nexport const f = fetch\n", { filePath: prodProbe })
      const dynRes = await eslint.lintText("export async function f() { return import('@tauri-apps/plugin-http') }\n", { filePath: prodProbe })
      const baseRes = await eslint.lintText("export async function f() { return import('@tauri-apps/plugin-http') }\n", { filePath: basePath })
      const hitStatic = staticRes.flatMap((r) => r.messages).some((m) => m.ruleId === 'no-restricted-imports')
      const hitDyn = dynRes.flatMap((r) => r.messages).some((m) => m.ruleId === 'no-restricted-syntax')
      const baseBlocked = baseRes.flatMap((r) => r.messages).some((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax')
      if (!hitStatic || !hitDyn || baseBlocked) {
        return `HTTP 网关门禁异常 (hitStatic=${hitStatic}, hitDyn=${hitDyn}, baseBlocked=${baseBlocked})`
      }
      return null
    },
  },
  {
    name: 'C19 shared 非豁免文件不得运行时深导入 novel 内部模块',
    expectation: 'disallow',
    filePath: path.join(root, 'src', 'lib', '__boundaries_probe__', 'probe.ts'),
    code: "import { loadFtsIndex } from '@/lib/novel/fts-index'",
  },
  {
    name: 'C20 ui 通用组件层允许导入 shared 基础工具（@/lib/myers-diff）',
    expectation: 'allow',
    filePath: path.join(root, 'src', 'components', 'ui', '__boundaries_probe__', 'probe.ts'),
    code: "import { computeMyersDiff } from '@/lib/myers-diff'\n\nexport const probe = computeMyersDiff\n",
  },
  {
    name: 'C21 ui 通用组件层不得逆向依赖 novel 领域子入口（@/lib/novel/tools）',
    expectation: 'disallow',
    filePath: path.join(root, 'src', 'components', 'ui', '__boundaries_probe__', 'probe.ts'),
    code: "import { computeMyersDiff } from '@/lib/novel/tools'\n\nexport const probe = computeMyersDiff\n",
  },
  {
    name: 'C22 ui 通用组件层不得逆向依赖 novel 顶层入口（@/lib/novel）',
    expectation: 'disallow',
    filePath: path.join(root, 'src', 'components', 'ui', '__boundaries_probe__', 'probe.ts'),
    code: "import { applyFileEdits } from '@/lib/novel'\n\nexport const probe = applyFileEdits\n",
  },
  {
    name: 'C23 app 视图层允许导入 ui 通用组件（@/components/ui/button）',
    expectation: 'allow',
    code: "import { Button } from '@/components/ui/button'\n\nexport const probe = Button\n",
  },
]

export async function runBoundariesCheck() {
  const eslint = new ESLint({ cwd: root })
  const failures = []

  for (const testCase of CASES) {
    if (testCase.check) {
      const err = await testCase.check(eslint)
      const passed = err === null
      console.log(`${passed ? 'PASS' : 'FAIL'}  ${testCase.name} — ${passed ? '无运行时 import' : err}`)
      if (!passed) failures.push(testCase.name)
      continue
    }
    const results = await eslint.lintText(testCase.code, { filePath: testCase.filePath ?? PROBE_FILE })
    const messages = results.flatMap((r) => r.messages).filter((m) => m.ruleId === RULE)
    const passed = testCase.expectation === 'allow' ? messages.length === 0 : messages.length > 0
    const detail =
      messages.length > 0
        ? `${messages.length} 条：${messages[0].message}`
        : '0 条（未命中）'
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${testCase.name} — ${detail}`)
    if (!passed) failures.push(testCase.name)
  }

  if (failures.length > 0) {
    console.error(`\n[boundaries] ${failures.length} 个 fixture 未达预期：${failures.join(' / ')}`)
    return 1
  }
  console.log(`\n[boundaries] ${CASES.length}/${CASES.length} fixture 通过`)
  return 0
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    (process.platform === 'win32' &&
      path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()))

if (isDirectRun) {
  process.exit(await runBoundariesCheck())
}
