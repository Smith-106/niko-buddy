// SPDX-License-Identifier: MIT
// 自水合反空转守卫门禁：校验核心业务视图均已接入真实 Store / 执行器，防止回退至空转挂载或假闭环模式。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
}

function stripImportLines(source) {
  return source
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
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
    const cleaned = stripJsComments(raw)
    const body = stripImportLines(cleaned)

    for (const rule of spec.required ?? []) {
      if (!rule.re.test(body)) {
        issues.push(`${relPath}: ${rule.message}`)
      }
    }
    for (const rule of spec.forbidden ?? []) {
      if (rule.re.test(cleaned)) {
        issues.push(`${relPath}: ${rule.message}`)
      }
    }
    if (spec.custom) {
      for (const msg of spec.custom(cleaned, body)) {
        issues.push(`${relPath}: ${msg}`)
      }
    }
  }

  verifyComponent("src/components/layout/writing-workspace.tsx", {
    required: [
      { re: /<ChapterDraftDock\b/, message: "未渲染真实草稿停靠区 <ChapterDraftDock />" },
    ],
  })

  verifyComponent("src/components/layout/chapter-draft-dock.tsx", {
    required: [
      { re: /\buseWikiStore\s*(?:\(|\.\s*(?:getState|setState))/, message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/sources/outline-chat-panel.tsx", {
    required: [
      { re: /\brunDeepOutlineGeneration\s*\(/, message: "未调用真实深度大纲生成执行器 runDeepOutlineGeneration" },
    ],
    forbidden: [
      { re: /["']ui\.sources_outline_chat_panel\.(?:k1|outlineDraftThreeActStructure)["']/, message: "禁止回退硬编码三幕大纲模板" },
      { re: /\bprogress\s*:\s*70\b/, message: "禁止硬编码假进度 progress: 70" },
    ],
  })

  verifyComponent("src/components/sources/outline-generator-dialog.tsx", {
    required: [
      { re: /\brunOutlineGenerationTask\s*\(/, message: "未调用真实大纲生成任务 runOutlineGenerationTask" },
    ],
    forbidden: [
      { re: /["']ui\.sources_outline_chat_panel\.(?:k1|outlineDraftThreeActStructure)["']/, message: "禁止回退硬编码三幕大纲模板" },
      { re: /\bprogress\s*:\s*70\b/, message: "禁止硬编码假进度 progress: 70" },
    ],
  })

  verifyComponent("src/components/review/review-center-view.tsx", {
    required: [
      { re: /\bstartSixDimensionReviewRun\s*\(/, message: "未调用真实六维审稿执行器 startSixDimensionReviewRun" },
      { re: /\buseWikiStore\s*(?:\(|\.\s*(?:getState|setState))/, message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/review/review-view.tsx", {
    required: [
      { re: /\buseWikiStore\s*(?:\(|\.\s*(?:getState|setState))/, message: "未接入 useWikiStore 状态源" },
    ],
  })

  verifyComponent("src/components/novel/followup-center-view.tsx", {
    required: [
      { re: /\buseReviewStore\s*(?:\(|\.\s*(?:getState|setState))/, message: "未接入 useReviewStore 状态源" },
      { re: /\bloadRunEventLedgerStore\s*\(/, message: "未接入磁盘事件账本水合 loadRunEventLedgerStore" },
    ],
  })

  verifyComponent("src/components/settings/sections/maintenance-section.tsx", {
    required: [
      { re: /\brunDuplicateDetection\s*\(/, message: "未接入重复检测 runDuplicateDetection" },
      { re: /\benqueueMerge\s*\(/, message: "未接入合并入队 enqueueMerge" },
      { re: /<VectorHealthCard\b/, message: "未挂载向量健康卡片 <VectorHealthCard />" },
    ],
  })

  verifyComponent("src/components/settings/sections/vector-health-card.tsx", {
    required: [
      { re: /\bvectorReconcilePages\s*\(/, message: "未接入向量对账 vectorReconcilePages" },
    ],
  })

  verifyComponent("src/components/layout/content-area.tsx", {
    custom: (_cleaned, body) => {
      const branchMatch = body.match(
        /case\s+["']knowledgeLibrary["']\s*:([\s\S]*?)(?=\bcase\s+["']|\bdefault\s*:|\n\s*\})/,
      )
      if (!branchMatch) {
        return ['缺少 case "knowledgeLibrary" 路由分支']
      }
      if (!/<AssetLibraryView\b/.test(branchMatch[1])) {
        return ['case "knowledgeLibrary" 未挂载 <AssetLibraryView />']
      }
      return []
    },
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
