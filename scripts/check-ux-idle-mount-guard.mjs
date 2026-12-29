// SPDX-License-Identifier: MIT
// 自水合反空转守卫门禁：校验核心业务视图均已接入真实 Store / 执行器，防止回退至空转挂载或假闭环模式。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/**
 * 词法级剥离 JS/TS 注释，保留字符串/模板字面量内的 `//` 与 `/*`（#203.9）。
 */
export function stripJsCommentsLexically(source, isTsx = false) {
  const variant = isTsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, source)
  let out = ""
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out += scanner.getTokenText().replace(/[^\n]/g, " ")
    } else {
      out += scanner.getTokenText()
    }
    token = scanner.scan()
  }
  return out
}

/**
 * 基于 TS Compiler AST 校验组件内是否真实存在可达的 JSX 挂载或函数/Store 调用（#203.9）。
 */
export function collectAstReachability(relPath, source) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKind)
  const jsxTags = new Set()
  const calledSymbols = new Set()

  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      jsxTags.add(node.tagName.getText(sf))
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression
      if (ts.isIdentifier(expr)) {
        calledSymbols.add(expr.text)
      } else if (ts.isPropertyAccessExpression(expr)) {
        calledSymbols.add(expr.name.text)
        let root = expr.expression
        while (ts.isPropertyAccessExpression(root)) root = root.expression
        if (ts.isIdentifier(root)) calledSymbols.add(root.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return { jsxTags, calledSymbols }
}

function readTextSafe(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null
}

export function runUxIdleMountGuardCheck(rootDir = DEFAULT_ROOT) {
  const issues = []
  const checkedComponents = []

  function verifyComponent(relPath, spec) {
    const absPath = path.join(rootDir, relPath)
    const raw = readTextSafe(absPath)
    if (raw === null) {
      issues.push(`${relPath}: 文件缺失`)
      return
    }
    checkedComponents.push(relPath)
    const cleaned = stripJsCommentsLexically(raw, relPath.endsWith(".tsx"))
    const { jsxTags, calledSymbols } = collectAstReachability(relPath, raw)

    for (const tag of spec.requiredJsx ?? []) {
      if (!jsxTags.has(tag.name)) {
        issues.push(`${relPath}: ${tag.message}`)
      }
    }
    for (const call of spec.requiredCalls ?? []) {
      if (!calledSymbols.has(call.name)) {
        issues.push(`${relPath}: ${call.message}`)
      }
    }
    for (const rule of spec.forbidden ?? []) {
      if (rule.re.test(cleaned)) {
        issues.push(`${relPath}: ${rule.message}`)
      }
    }
  }

  verifyComponent("src/components/layout/writing-workspace.tsx", {
    requiredJsx: [
      { name: "ChapterDraftDock", message: "未渲染真实草稿停靠区 <ChapterDraftDock />" },
    ],
  })

  verifyComponent("src/components/layout/chapter-draft-dock.tsx", {
    requiredCalls: [
      { name: "useWikiStore", message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/sources/outline-chat-panel.tsx", {
    requiredCalls: [
      { name: "runDeepOutlineGeneration", message: "未调用真实深度大纲生成执行器 runDeepOutlineGeneration" },
    ],
    forbidden: [
      { re: /["']ui\.sources_outline_chat_panel\.(?:k1|outlineDraftThreeActStructure)["']/, message: "禁止回退硬编码三幕大纲模板" },
      { re: /\bprogress\s*:\s*70\b/, message: "禁止硬编码假进度 progress: 70" },
    ],
  })

  verifyComponent("src/components/sources/outline-generator-dialog.tsx", {
    requiredCalls: [
      { name: "runOutlineGenerationTask", message: "未调用真实大纲生成任务 runOutlineGenerationTask" },
    ],
    forbidden: [
      { re: /["']ui\.sources_outline_chat_panel\.(?:k1|outlineDraftThreeActStructure)["']/, message: "禁止回退硬编码三幕大纲模板" },
      { re: /\bprogress\s*:\s*70\b/, message: "禁止硬编码假进度 progress: 70" },
    ],
  })

  verifyComponent("src/components/review/review-center-view.tsx", {
    requiredCalls: [
      { name: "startSixDimensionReviewRun", message: "未调用真实六维审稿执行器 startSixDimensionReviewRun" },
      { name: "useWikiStore", message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/review/review-view.tsx", {
    requiredCalls: [
      { name: "useWikiStore", message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/settings/sections/maintenance-section.tsx", {
    requiredCalls: [
      { name: "runDuplicateDetection", message: "未接入重复检测 runDuplicateDetection" },
      { name: "enqueueMerge", message: "未接入合并入队 enqueueMerge" },
    ],
    requiredJsx: [
      { name: "VectorHealthCard", message: "未挂载向量健康卡片 <VectorHealthCard />" },
    ],
  })

  verifyComponent("src/components/settings/sections/vector-health-card.tsx", {
    requiredCalls: [
      { name: "vectorReconcilePages", message: "未接入向量对账 vectorReconcilePages" },
    ],
  })

  return {
    ok: issues.length === 0,
    summary: {
      checkedComponentCount: checkedComponents.length,
      checkedComponents,
    },
    details: issues.length > 0
      ? issues
      : [`自水合反空转守卫通过：${checkedComponents.length} 个核心业务视图均已接入真实 Store/执行器，0 处假闭环退化`],
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isDirectRun) {
  const report = runUxIdleMountGuardCheck(DEFAULT_ROOT)
  const summary = `[check-ux-idle-mount] checked=${report.summary.checkedComponentCount} ok=${report.ok}`
  if (!report.ok) {
    console.error(`${summary} issues=${report.details.join(" | ")}`)
    process.exit(1)
  }
  console.log(summary)
}
