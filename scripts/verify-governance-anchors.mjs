/**
 * verify-governance-anchors.mjs — ADR-47 回归防线：治理文档锚点校验。
 *
 * 校验对象（Niko Buddy 单仓 CI 可解析面）：
 *   1. 治理文档声称的仓内 文件:行 锚点真实存在（ADR-47/48 登记行 → arch-decisions.md 小节）。
 *   2. 种子契约文件行数与 eval-gate 底线一致（种子 110 达标钉死）。
 *   3. KB view 产物 builtFrom 非空 sha256（与 ci.yml 自洽步互补）。
 *
 * 校验入口：
 *   node scripts/verify-governance-anchors.mjs
 * exit 0 = 全过；exit 1 = 任一项失败（fail-loud，绝不静默）。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const failures = []
const log = (ok, msg) => {
  console.log(`${ok ? "OK " : "FAIL"} ${msg}`)
  if (!ok) failures.push(msg)
}

// 1. ADR 登记锚点：优先读仓内 docs/arch-decisions.md，不存在才回退 ../.workflow/specs/arch-decisions.md；
//    两者均不可读则 fail-loud（绝不静默跳过）。同时支持小节标题（##/### ADR-xx）与表格行（| ADR-xx |）。
const repoAdrFile = resolve(REPO_ROOT, "docs/arch-decisions.md")
const hubAdrFile = resolve(REPO_ROOT, "../.workflow/specs/arch-decisions.md")
const adrFile = existsSync(repoAdrFile) ? repoAdrFile : existsSync(hubAdrFile) ? hubAdrFile : null
const REGISTERED_ADRS = [
  "ADR-19",
  "ADR-26",
  "ADR-29",
  "ADR-32",
  "ADR-34",
  "ADR-47",
  "ADR-48",
  "ADR-49",
  "ADR-50",
  "ADR-51",
]
if (adrFile) {
  const text = readFileSync(adrFile, "utf8")
  const sourceLabel = adrFile === repoAdrFile ? "docs/arch-decisions.md" : "../.workflow/specs/arch-decisions.md"
  for (const adr of REGISTERED_ADRS) {
    const pattern = new RegExp(`(^#{2,3}\\s+${adr}\\b|^\\|\\s*${adr}\\s*\\|)`, "m")
    const found = pattern.test(text)
    log(found, `${adr} 锚点存在于 ${sourceLabel}`)
  }

  // 1b. 实际校验治理文档内声明的 `file:line` / `file:start-end` 锚点存在性与行号上界（#203.9）
  const anchorFailures = []
  let checkedFileLineCount = 0
  const governanceAnchorDocs = [
    { label: sourceLabel, content: text },
    ...["RELEASING.md", "CONTRIBUTING.md", "SECURITY.md", "docs/README.md"]
      .filter((rel) => existsSync(resolve(REPO_ROOT, rel)))
      .map((rel) => ({ label: rel, content: readFileSync(resolve(REPO_ROOT, rel), "utf8") })),
  ]
  for (const doc of governanceAnchorDocs) {
    const strippedText = doc.content.replace(/```[\s\S]*?```/g, "")
    for (const m of strippedText.matchAll(
      /`((?:src|scripts|docs|src-tauri|e2e|extension|analytics-worker)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?`/g,
    )) {
      checkedFileLineCount += 1
      const relTarget = m[1]
      const startLine = Number(m[2])
      const endLine = m[3] ? Number(m[3]) : startLine
      const absTarget = resolve(REPO_ROOT, relTarget)
      if (!existsSync(absTarget)) {
        anchorFailures.push(`${doc.label} -> ${relTarget}:${startLine}（文件不存在）`)
        continue
      }
      const lineCount = readFileSync(absTarget, "utf8").split(/\r?\n/).length
      if (startLine < 1 || endLine < startLine || endLine > lineCount) {
        anchorFailures.push(
          `${doc.label} -> ${relTarget}:${m[2]}${m[3] ? `-${m[3]}` : ""}（行号越界，文件共 ${lineCount} 行）`,
        )
      }
    }
  }
  log(
    anchorFailures.length === 0,
    `治理文档 file:line 锚点存在性与行界校验 (checked=${checkedFileLineCount})${anchorFailures.length ? ": " + anchorFailures.join("; ") : ""}`,
  )
} else {
  log(false, `arch-decisions.md 缺失（已检查 ${repoAdrFile} 与 ${hubAdrFile}）`)
}

// 2. 种子契约：gov-seed-v1.jsonl ≥ 110 行（GOV_SEED_MIN_SCALE 60+30+20；trap 子校验由 eval-gate.spec 覆盖）
const seedFile = resolve(REPO_ROOT, "docs/p0/gov-seed/gov-seed-v1.jsonl")
if (existsSync(seedFile)) {
  const lines = readFileSync(seedFile, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "")
  log(lines.length >= 110, `种子 gov-seed-v1.jsonl = ${lines.length} 行（底线 110）`)
} else {
  log(false, `种子文件缺失: ${seedFile}`)
}

// 3. KB view 产物自洽（与 ci.yml 步骤互补；本脚本独立可跑，本地门禁亦可用）
const kbViewFile = resolve(REPO_ROOT, "src/lib/novel/kb/kb-routing-view.generated.json")
if (existsSync(kbViewFile)) {
  const view = JSON.parse(readFileSync(kbViewFile, "utf8"))
  const ok = !!view.builtFrom && String(view.builtFrom).startsWith("sha256:")
  log(ok, `KB view builtFrom ${ok ? view.builtFrom : "损坏/缺失"}`)
} else {
  log(false, `KB view 产物缺失: ${kbViewFile}`)
}

// 4. 仓库治理与文档门面文件：CONTRIBUTING.md、SECURITY.md、RELEASING.md、docs/README.md 必须存在且非空
for (const docRel of ["CONTRIBUTING.md", "SECURITY.md", "RELEASING.md", "docs/README.md"]) {
  const docPath = resolve(REPO_ROOT, docRel)
  const nonEmpty = existsSync(docPath) && readFileSync(docPath, "utf8").trim().length > 0
  log(nonEmpty, `治理文档 ${docRel} 存在且非空`)
}

// 4b. RELEASING.md 引用的清理脚本路径必须真实存在
const cleanupScriptRel = "scripts/archive/cleanup-release-assets.mjs"
log(existsSync(resolve(REPO_ROOT, cleanupScriptRel)), `清理脚本 ${cleanupScriptRel} 存在`)

// 5. docs-site/README.md 功能页篇数与 features/*.md 及 astro.config.mjs sidebar 1:1 对齐
const featuresDir = resolve(REPO_ROOT, "docs-site/src/content/docs/features")
const astroConfigPath = resolve(REPO_ROOT, "docs-site/astro.config.mjs")
const docsReadmePath = resolve(REPO_ROOT, "docs-site/README.md")
if (existsSync(featuresDir) && existsSync(astroConfigPath) && existsSync(docsReadmePath)) {
  const featureSlugs = readdirSync(featuresDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.replace(/\.md$/, ""))
    .sort()
  const astroText = readFileSync(astroConfigPath, "utf8")
  const sidebarSlugs = [...astroText.matchAll(/link:\s*['"]\/features\/([a-z0-9-]+)\/['"]/g)]
    .map((m) => m[1])
    .sort()
  const sidebarMatch = JSON.stringify(featureSlugs) === JSON.stringify(sidebarSlugs)
  log(
    sidebarMatch,
    `docs-site features/*.md (${featureSlugs.length}) 与 astro.config.mjs sidebar (${sidebarSlugs.length}) 1:1 一致`,
  )

  const readmeText = readFileSync(docsReadmePath, "utf8")
  const claimedTreeCount = readmeText.match(/功能页（(\d+)\s*篇）/)?.[1]
  const claimedSummaryCount = readmeText.match(/功能页共\s*(\d+)\s*篇/)?.[1]
  const countMatches =
    Number(claimedTreeCount) === featureSlugs.length &&
    Number(claimedSummaryCount) === featureSlugs.length
  log(
    countMatches,
    `docs-site/README.md 功能页计数 (${claimedTreeCount ?? "缺失"}/${claimedSummaryCount ?? "缺失"}) === ${featureSlugs.length}`,
  )

  // 5b. docs-site 根页面与 dev/ 页面存在性 + 内部 Markdown 链接断链检查
  const docsContentRoot = resolve(REPO_ROOT, "docs-site/src/content/docs")
  for (const requiredPage of ["index.md", "download.md", "quickstart.md", "dev/architecture.md", "dev/concepts.md", "dev/build.md"]) {
    log(existsSync(resolve(docsContentRoot, requiredPage)), `docs-site 必需页面存在: ${requiredPage}`)
  }

  function walkMd(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) walkMd(full, out)
      else if (entry.name.endsWith(".md")) out.push(full)
    }
    return out
  }

  function resolveInternalDocTarget(sourceFile, rawHref) {
    const clean = rawHref.split("#")[0].split("?")[0].trim()
    if (!clean) return true
    if (clean.startsWith("/niko-buddy/")) {
      const slug = clean.slice("/niko-buddy/".length).replace(/\/+$/, "")
      if (!slug) return existsSync(resolve(docsContentRoot, "index.md"))
      return (
        existsSync(resolve(docsContentRoot, `${slug}.md`)) ||
        existsSync(resolve(docsContentRoot, slug, "index.md"))
      )
    }
    const baseDir = clean.startsWith("/") ? docsContentRoot : dirname(sourceFile)
    const relTarget = clean.startsWith("/") ? clean.slice(1) : clean
    const candidate = resolve(baseDir, relTarget)
    const normalized = candidate.replace(/\/+$/, "")
    return (
      existsSync(candidate) ||
      existsSync(`${normalized}.md`) ||
      existsSync(resolve(normalized, "index.md"))
    )
  }

  const mdFiles = walkMd(docsContentRoot)
  const brokenLinks = []
  for (const mdFile of mdFiles) {
    const rawText = readFileSync(mdFile, "utf8").replace(/```[\s\S]*?```/g, "")
    for (const match of rawText.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].trim().split(/\s+/)[0]
      if (/^(https?:|mailto:|tel:|#)/i.test(target)) continue
      if (!resolveInternalDocTarget(mdFile, target)) {
        brokenLinks.push(`${mdFile.slice(docsContentRoot.length + 1)} -> ${target}`)
      }
    }
  }
  log(brokenLinks.length === 0, `docs-site 内部链接校验 (扫描 ${mdFiles.length} 页, 断链 ${brokenLinks.length})${brokenLinks.length ? ": " + brokenLinks.slice(0, 5).join(", ") : ""}`)
} else {
  log(false, "docs-site features/astro.config.mjs/README.md 缺失")
}

if (failures.length > 0) {
  console.error(`\nanchor check: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log("\nanchor check: 0 broken / 0 ghost")
