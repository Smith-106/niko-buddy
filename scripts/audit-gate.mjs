#!/usr/bin/env node
// Dependency audit gate（替代裸 `npm audit --audit-level=high`，2026-10-03）。
//
// 动机：GHSA-vfj7-8cjw-p6xm（braces stack-exhaustion，range <=3.0.3）覆盖 braces
// 最新版，上游暂无 patch。裸 audit 门对此类「无修复版」advisory 永久红灯，
// 逼人用 --force 倒退依赖（曾拒：boundaries 1.1.1 / shadcn 1.0.0 倒退建议）。
// 本门做法：JSON 全量审查 + 显式例外清单 + fail-closed 报文校验。例外必须逐条记录
// 理由与复查条件，非清单 high/critical、网络错或报文畸形一律失败。门禁只增不减。
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toMessage(err) {
  return err instanceof Error ? err.message : String(err)
}

// 例外清单：每条必须有 advisory URL + 接受理由 + 自动复查条件
export const AUDIT_EXCEPTIONS = [
  {
    url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm',
    targets: ['root'],
    devOnly: true,
    reason:
      'braces stack-exhaustion；range <=3.0.3 覆盖最新版，上游无 patch；' +
      '经由 eslint-plugin-boundaries(dev-only lint 门禁，不进生产 bundle) 传递引入；' +
      '生产可达性：构建产物 CSS/JS 不含 braces（服务静态文件，无用户输入进 glob 模式）。',
    // 复查条件：任一条件成立或查询异常即例外失效（fail-closed，逼人工复审）
    revalidate: (exec = execSync) => {
      try {
        const raw = exec('npm view braces version --json', { encoding: 'utf8' })
        if (typeof raw !== 'string' || raw.trim().length === 0) {
          return 'braces 版本复查返回空结果（fail-closed）'
        }
        const braces = JSON.parse(raw)
        const vers = Array.isArray(braces) ? braces : [braces]
        const latest = vers[vers.length - 1]
        if (typeof latest !== 'string' || latest.trim().length === 0) {
          return 'braces 版本复查响应缺少有效版本号（fail-closed）'
        }
        if (latest !== '3.0.3') {
          return `braces 已发布新版 ${latest}，请复审 GHSA-vfj7-8cjw-p6xm 是否已修复并移除例外`
        }
        return null
      } catch (err) {
        return `braces 版本复查失败（fail-closed）：${toMessage(err)}`
      }
    },
  },
]

/**
 * 解析并强校验 `npm audit --json` 原始输出（E5-02 fail-closed）。
 * 拒绝空串、非 JSON、`report.error`、缺失或非法的 `vulnerabilities` 与
 * `metadata.vulnerabilities`，彻底封堵网络失败/畸形响应假绿。
 */
export function parseAndValidateAuditReport(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('AUDIT-GATE-FAIL: npm audit output is empty')
  }

  let report
  try {
    report = JSON.parse(raw)
  } catch (err) {
    throw new Error(`AUDIT-GATE-FAIL: npm audit output is not valid JSON (${toMessage(err)})`)
  }

  if (!isPlainObject(report)) {
    throw new Error('AUDIT-GATE-FAIL: npm audit report must be a JSON object')
  }

  if (report.error !== undefined && report.error !== null) {
    const code = isPlainObject(report.error) && typeof report.error.code === 'string'
      ? report.error.code
      : 'UNKNOWN'
    const summary = isPlainObject(report.error) && typeof report.error.summary === 'string'
      ? report.error.summary
      : toMessage(report.error)
    throw new Error(`AUDIT-GATE-FAIL: npm audit returned error (${code}): ${summary}`)
  }

  if (!isPlainObject(report.vulnerabilities)) {
    throw new Error('AUDIT-GATE-FAIL: npm audit report missing valid vulnerabilities object')
  }

  for (const [name, entry] of Object.entries(report.vulnerabilities)) {
    if (!isPlainObject(entry)) {
      throw new Error(`AUDIT-GATE-FAIL: invalid vulnerability entry for "${name}"`)
    }
  }

  if (!isPlainObject(report.metadata) || !isPlainObject(report.metadata.vulnerabilities)) {
    throw new Error('AUDIT-GATE-FAIL: npm audit report missing valid metadata.vulnerabilities')
  }

  const metaVulns = report.metadata.vulnerabilities
  for (const level of ['high', 'critical']) {
    const count = metaVulns[level]
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`AUDIT-GATE-FAIL: invalid metadata.vulnerabilities.${level}`)
    }
  }

  let actualHigh = 0
  let actualCritical = 0
  for (const entry of Object.values(report.vulnerabilities)) {
    if (entry.severity === 'high') actualHigh += 1
    else if (entry.severity === 'critical') actualCritical += 1
  }

  if (actualHigh !== metaVulns.high || actualCritical !== metaVulns.critical) {
    throw new Error(
      `AUDIT-GATE-FAIL: metadata.vulnerabilities mismatch (metadata high=${metaVulns.high}, critical=${metaVulns.critical}; actual high=${actualHigh}, critical=${actualCritical})`,
    )
  }

  return report
}

/**
 * 基于已校验的 audit 报告与例外清单评估 high/critical 漏洞。
 */
export function evaluateAuditReport(report, options = {}) {
  const exceptions = options.exceptions ?? AUDIT_EXCEPTIONS
  const targetLabel = options.targetLabel ?? 'root'
  const devNodes = options.devNodes ?? null
  if (!isPlainObject(report) || !isPlainObject(report.vulnerabilities)) {
    throw new Error('AUDIT-GATE-FAIL: invalid report passed to evaluateAuditReport')
  }

  const vulns = report.vulnerabilities
  // 收集条目根因 advisory URL：via 字符串是包名（沿链递归），对象是 advisory 本体
  function rootUrls(name, seen = new Set()) {
    if (seen.has(name)) return []
    seen.add(name)
    const v = vulns[name]
    if (!isPlainObject(v)) return []
    const urls = []
    for (const x of Array.isArray(v.via) ? v.via : []) {
      if (isPlainObject(x) && typeof x.url === 'string' && x.url) urls.push(x.url)
      else if (typeof x === 'string') urls.push(...rootUrls(x, seen))
    }
    return [...new Set(urls)]
  }

  function isEntryDevOnly(v) {
    if (!devNodes) return false
    const nodes = Array.isArray(v.nodes) ? v.nodes : []
    if (nodes.length === 0) return false
    return nodes.every((nodePath) => devNodes.get(nodePath) === true)
  }

  const excepted = []
  const offenders = []
  const applicableExceptions = exceptions.filter(
    (e) => !Array.isArray(e.targets) || e.targets.includes(targetLabel),
  )
  const excByUrl = new Map(applicableExceptions.map((e) => [e.url, e]))

  for (const [name, v] of Object.entries(vulns)) {
    if (v.severity !== 'high' && v.severity !== 'critical') continue
    const urls = rootUrls(name)
    // F15（arch -0.3）：advisory 级 + target 级 + devOnly 级精确豁免；
    // 任一非例外 advisory、跨 workspace 泄漏或进入生产依赖链即红灯。空 urls 永不豁免。
    const uncovered = urls.filter((u) => {
      const exc = excByUrl.get(u)
      if (!exc) return true
      if (exc.devOnly && !isEntryDevOnly(v)) return true
      return false
    })
    if (urls.length > 0 && uncovered.length === 0) {
      const exc = excByUrl.get(urls[0])
      excepted.push({
        name,
        severity: v.severity,
        urls,
        reason: exc?.reason ?? '',
      })
    } else {
      offenders.push(`${v.severity} ${name} <- ${uncovered.join(',') || urls.join(',') || 'no-advisory-url'}`)
    }
  }

  const metaVulns = report.metadata?.vulnerabilities ?? {}
  return {
    ok: offenders.length === 0,
    excepted,
    offenders,
    counts: {
      low: Number(metaVulns.low ?? 0),
      moderate: Number(metaVulns.moderate ?? 0),
      high: Number(metaVulns.high ?? 0),
      critical: Number(metaVulns.critical ?? 0),
    },
  }
}

export const DEFAULT_AUDIT_TARGETS = [
  { label: 'root', command: 'npm audit --json', lockfile: 'package-lock.json' },
  { label: 'analytics-worker', command: 'npm --prefix analytics-worker audit --json', lockfile: 'analytics-worker/package-lock.json' },
  { label: 'docs-site', command: 'npm --prefix docs-site audit --json', lockfile: 'docs-site/package-lock.json' },
]

export function loadLockDevNodes(lockfileRel) {
  if (!lockfileRel) return null
  const abs = path.resolve(REPO_ROOT, lockfileRel)
  if (!existsSync(abs)) {
    throw new Error(`AUDIT-GATE-FAIL: lockfile missing: ${lockfileRel}`)
  }
  let lock
  try {
    lock = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    throw new Error(`AUDIT-GATE-FAIL: lockfile is not valid JSON (${lockfileRel}): ${toMessage(err)}`)
  }
  if (!isPlainObject(lock?.packages)) {
    throw new Error(`AUDIT-GATE-FAIL: lockfile missing valid packages map: ${lockfileRel}`)
  }
  const map = new Map()
  for (const [pkgPath, meta] of Object.entries(lock.packages)) {
    if (!pkgPath || !isPlainObject(meta)) continue
    map.set(pkgPath, meta.dev === true || meta.devOptional === true)
  }
  return map
}

/**
 * 运行完整依赖审计门禁（支持依赖注入，便于离线毫秒级单测）。
 * 返回进程退出码：0 表示通过，1 表示阻断（fail-closed）。
 */
export function runAuditGate(deps = {}) {
  const exec = deps.exec ?? execSync
  const exceptions = deps.exceptions ?? AUDIT_EXCEPTIONS
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  const targets =
    deps.targets ??
    (deps.exec ? [DEFAULT_AUDIT_TARGETS[0]] : DEFAULT_AUDIT_TARGETS)

  let failed = false
  let sawAnyExcepted = false

  for (const target of targets) {
    let raw
    try {
      raw = exec(target.command, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    } catch (e) {
      // npm audit 存在漏洞时返回 exit 1，JSON 报告位于 stdout；若无有效 stdout 则 fail-closed
      if (typeof e?.stdout === 'string') {
        raw = e.stdout
      } else if (Buffer.isBuffer(e?.stdout)) {
        raw = e.stdout.toString('utf8')
      } else {
        error(`AUDIT-GATE-FAIL [${target.label}]: npm audit execution failed without stdout: ${toMessage(e)}`)
        return 1
      }
    }

    let report
    try {
      report = parseAndValidateAuditReport(raw)
    } catch (e) {
      const msg = toMessage(e)
      error(msg.startsWith('AUDIT-GATE-FAIL') ? msg : `AUDIT-GATE-FAIL [${target.label}]: ${msg}`)
      return 1
    }

    let devNodes
    try {
      devNodes =
        deps.devNodes !== undefined
          ? deps.devNodes
          : (deps.loadLockDevNodes ?? loadLockDevNodes)(target.lockfile, target)
    } catch (e) {
      const msg = toMessage(e)
      error(msg.startsWith('AUDIT-GATE-FAIL') ? msg : `AUDIT-GATE-FAIL [${target.label}]: ${msg}`)
      return 1
    }
    const { excepted, offenders, counts } = evaluateAuditReport(report, {
      exceptions,
      targetLabel: target.label,
      devNodes,
    })
    if (counts.moderate > 0 || counts.low > 0) {
      log(`AUDIT-INFO [${target.label}]: moderate=${counts.moderate}, low=${counts.low} (tracked, non-blocking)`)
    }
    if (excepted.length > 0) sawAnyExcepted = true
    for (const item of excepted) {
      log(`EXCEPT [${target.label}] ${item.severity} ${item.name} <- ${item.urls.join(',')}\n  reason: ${item.reason}`)
    }

    if (offenders.length > 0) {
      error(`AUDIT-GATE-FAIL [${target.label}] ${offenders.length} non-excepted high/critical:`)
      for (const o of offenders) error(`  ${o}`)
      failed = true
    }
  }

  // 例外复查：条件触发或复查失败即阻断（fail-closed）
  for (const exc of exceptions) {
    const msg = exc.revalidate(exec)
    if (msg) {
      error(`REVALIDATE-FAIL ${exc.url}: ${msg}`)
      failed = true
    }
  }

  if (failed) return 1
  log(
    `AUDIT-GATE-PASS: no non-excepted high/critical vulnerabilities (targets=${targets.map((t) => t.label).join(',')}${sawAnyExcepted ? ', excepted=verified' : ''})`,
  )
  return 0
}

// 仅在 CLI 直接作为主入口运行时执行，保证模块 import 零副作用
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(runAuditGate())
}
