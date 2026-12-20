#!/usr/bin/env node
/**
 * doctor.mjs — QMAI / Niko Buddy 项目健康体检 CLI 工具
 *
 * 对应 QMAI/src/lib/novel/governance/doctor.ts 契约，提供无头 CLI 诊断：
 * 1. 校验 Node.js 版本满足 package.json `engines.node`
 * 2. 动态扫描 src-tauri/src 中的 #[tauri::command] 声明并与 src-tauri/src/lib.rs 注册 1:1 比对
 * 3. 检查可选父目录 .workflow/ 临时文件与分片账本（独立单仓无 .workflow 时 [INFO] 跳过）
 * 4. 检查全量 TypeScript 编译状态 (npm run typecheck:force，支持 --skip-typecheck)
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_QMAI_ROOT = resolve(__dirname, '..');

export function parseDoctorArgs(argv = []) {
  return {
    skipTypecheck: argv.includes('--skip-typecheck'),
  };
}

function parseSemverTuple(raw) {
  const match = String(raw ?? '').trim().match(/v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemverTuple(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function checkNodeEngineCompatibility(pkgJson, currentVersion = process.version) {
  const required = pkgJson?.engines?.node;
  if (typeof required !== 'string' || !required.trim()) {
    return {
      ok: false,
      required: null,
      actual: currentVersion,
      message: 'package.json 缺少 engines.node 声明',
    };
  }
  const minMatch = required.trim().match(/^>=\s*(.+)$/);
  const minTuple = minMatch ? parseSemverTuple(minMatch[1]) : null;
  const actualTuple = parseSemverTuple(currentVersion);
  if (!minTuple || !actualTuple) {
    return {
      ok: false,
      required,
      actual: currentVersion,
      message: `无法解析 Node 版本约束: required="${required}" actual="${currentVersion}"`,
    };
  }
  const ok = compareSemverTuple(actualTuple, minTuple) >= 0;
  return {
    ok,
    required: required.trim(),
    actual: currentVersion,
    message: ok
      ? `Node.js ${currentVersion} 满足 engines.node (${required.trim()})`
      : `Node.js ${currentVersion} 不满足 package.json engines.node (${required.trim()})`,
  };
}

export function walkRsFiles(dir, list = []) {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) {
      walkRsFiles(full, list);
    } else if (entry.endsWith('.rs')) {
      list.push(full);
    }
  }
  return list;
}

export function scanRustCommands(rustSrcDir) {
  const declared = new Set();
  let commentRefs = 0;
  for (const file of walkRsFiles(rustSrcDir)) {
    const code = readFileSync(file, 'utf8');
    for (const line of code.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (
        trimmed.includes('#[tauri::command') &&
        (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*'))
      ) {
        commentRefs++;
      }
    }
    for (const attr of code.matchAll(/^[ \t]*#\[tauri::command[^\]]*\]/gm)) {
      const rest = code.slice(attr.index + attr[0].length);
      const fnMatch = rest.match(
        /^((?:\s*(?:\/\/[^\n]*|\/\/![^\n]*|#\[[^\]]*\])\r?\n|\s)*)\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>]*>)?\s*\(/,
      );
      if (fnMatch) {
        declared.add(fnMatch[2]);
      }
    }
  }
  return { declared, commentRefs };
}

export function parseGenerateHandler(libRsPath) {
  const lib = readFileSync(libRsPath, 'utf8');
  const block = lib.match(/generate_handler!\s*\[([\s\S]*?)\]/);
  if (!block) return null;
  return block[1]
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split('::').pop().trim());
}

export function checkWorkflowHygiene(workflowDir) {
  if (!existsSync(workflowDir)) {
    return {
      status: 'info',
      tmpFiles: [],
      message: '未检测到可选父目录 ../.workflow/，独立单仓模式跳过工地临时文件检查',
    };
  }
  const allWorkflowFiles = readdirSync(workflowDir);
  const tmpFiles = allWorkflowFiles.filter(
    (f) => f.startsWith('tmp-') && (f.endsWith('.json') || f.endsWith('.err') || f.endsWith('.txt')),
  );
  if (tmpFiles.length > 0) {
    return {
      status: 'warn',
      tmpFiles,
      message: `存在 ${tmpFiles.length} 个未清理的 .workflow/tmp-* 临时文件: ${tmpFiles.slice(0, 5).join(', ')}`,
    };
  }
  return {
    status: 'ok',
    tmpFiles: [],
    message: '无临时残留文件 (0 垃圾)',
  };
}

export function checkWorkflowLedgers(workflowDir, indexJsonPath = resolve(workflowDir, 'ledgers', 'index.json')) {
  if (!existsSync(workflowDir)) {
    return {
      status: 'info',
      message: '未检测到可选父目录 ../.workflow/，独立单仓模式跳过分片账本检查',
    };
  }
  if (!existsSync(indexJsonPath)) {
    return {
      status: 'error',
      message: '分片账本 index.json 不存在',
    };
  }
  const indexData = JSON.parse(readFileSync(indexJsonPath, 'utf8'));
  return {
    status: 'ok',
    totalTasks: indexData.overall?.totalTasks ?? 0,
    completedTasks: indexData.overall?.completedTasks ?? 0,
    message: '分片账本索引结构完好',
  };
}

export function formatCommandFailureTail(err, maxLines = 25) {
  const chunks = [];
  if (err && typeof err === 'object') {
    if (err.stdout) chunks.push(Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : String(err.stdout));
    if (err.stderr) chunks.push(Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : String(err.stderr));
    if (chunks.length === 0 && err.message) chunks.push(String(err.message));
  } else if (err) {
    chunks.push(String(err));
  }
  const lines = chunks
    .join('\n')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1));
  if (lines.length === 0) return [];
  return lines.slice(-maxLines);
}

function checkTauriCommandsSection(qmaiRoot, findings) {
  console.log('[体检项 2/5] 扫描后端 Rust Tauri 命令声明与 lib.rs 注册一致性...');
  try {
    const rustSrcDir = resolve(qmaiRoot, 'src-tauri', 'src');
    const libRsPath = resolve(rustSrcDir, 'lib.rs');
    const { declared, commentRefs } = scanRustCommands(rustSrcDir);
    const registered = parseGenerateHandler(libRsPath);
    console.log(
      `  -> 源码实测声明 #[tauri::command]: ${declared.size} 个真实命令函数 (另有 ${commentRefs} 处注释引用，非命令)`,
    );
    if (registered === null) {
      findings.push({ severity: 'error', message: 'src-tauri/src/lib.rs 未找到 generate_handler![...] 注册清单' });
      return;
    }
    const registeredSet = new Set(registered);
    const unregistered = [...declared].filter((name) => !registeredSet.has(name));
    const undeclared = [...registeredSet].filter((name) => !declared.has(name));
    if (unregistered.length === 0 && undeclared.length === 0) {
      console.log(`  [OK] Tauri 真实命令声明 (${declared.size}) 与 lib.rs generate_handler! (${registered.length}) 严格 1:1 对齐`);
      return;
    }
    if (unregistered.length > 0) {
      findings.push({
        severity: 'error',
        message: `已声明 #[tauri::command] 但未在 lib.rs 注册 (${unregistered.length}): ${unregistered.join(', ')}`,
      });
    }
    if (undeclared.length > 0) {
      findings.push({
        severity: 'error',
        message: `已在 lib.rs 注册但未找到 #[tauri::command] 声明 (${undeclared.length}): ${undeclared.join(', ')}`,
      });
    }
  } catch (e) {
    findings.push({ severity: 'error', message: 'Tauri 命令扫描失败: ' + e.message });
  }
}

export function runDoctor(argv = process.argv.slice(2), opts = {}) {
  const qmaiRoot = opts.qmaiRoot ?? DEFAULT_QMAI_ROOT;
  const hubRoot = opts.hubRoot ?? resolve(qmaiRoot, '..');
  const workflowDir = resolve(hubRoot, '.workflow');
  const { skipTypecheck } = parseDoctorArgs(argv);
  const findings = [];

  console.log('======================================================');
  console.log('   QMAI / Niko Buddy 项目健康体检 (Doctor CLI)');
  console.log('======================================================\n');

  console.log('[体检项 1/5] 校验 Node.js 运行版本与 package.json engines.node...');
  try {
    const pkgJson = JSON.parse(readFileSync(resolve(qmaiRoot, 'package.json'), 'utf8'));
    const nodeCheck = checkNodeEngineCompatibility(pkgJson, opts.nodeVersion ?? process.version);
    if (nodeCheck.ok) {
      console.log(`  [OK] ${nodeCheck.message}`);
    } else {
      findings.push({ severity: 'error', message: nodeCheck.message });
    }
  } catch (e) {
    findings.push({ severity: 'error', message: '读取 package.json 失败: ' + e.message });
  }

  checkTauriCommandsSection(qmaiRoot, findings);

  console.log('\n[体检项 3/5] 检查可选父目录 .workflow 临时文件残留...');
  const hygiene = checkWorkflowHygiene(workflowDir);
  if (hygiene.status === 'info') {
    console.log(`  [INFO] ${hygiene.message}`);
  } else if (hygiene.status === 'warn') {
    findings.push({ severity: 'warn', message: hygiene.message });
    console.warn(`  [WARN] ${hygiene.message}`);
  } else {
    console.log(`  [OK] ${hygiene.message}`);
  }

  console.log('\n[体检项 4/5] 检查可选父目录 .workflow 分片账本 (Sharded Ledgers)...');
  const ledger = checkWorkflowLedgers(workflowDir);
  if (ledger.status === 'info') {
    console.log(`  [INFO] ${ledger.message}`);
  } else if (ledger.status === 'error') {
    findings.push({ severity: 'error', message: ledger.message });
  } else {
    console.log(`  -> 分片总任务: ${ledger.totalTasks}，已完成: ${ledger.completedTasks}`);
    console.log(`  [OK] ${ledger.message}`);
  }

  console.log('\n[体检项 5/5] 全量类型检查 (npm run typecheck:force)...');
  if (skipTypecheck) {
    console.log('  [INFO] 已传 --skip-typecheck，跳过全量类型检查');
  } else {
    try {
      const execFn = opts.execFn ?? execSync;
      execFn('npm run typecheck:force', { cwd: qmaiRoot, stdio: 'pipe', encoding: 'utf8' });
      console.log('  [OK] TypeScript 0 错误');
    } catch (e) {
      const tail = formatCommandFailureTail(e, 25);
      findings.push({ severity: 'error', message: 'TypeScript 类型检查报错 (npm run typecheck:force)' });
      if (tail.length > 0) {
        console.error('  [ERROR] typecheck:force 输出尾部:');
        for (const line of tail) console.error(`    ${line}`);
      }
    }
  }

  console.log('\n======================================================');
  console.log('   Doctor 体检报告汇总');
  console.log('======================================================');
  if (findings.length === 0) {
    console.log('[PASS] 恭喜！系统全部体检项健康，无任何告警！');
  } else {
    findings.forEach((f) => {
      console.log(`[${f.severity.toUpperCase()}] ${f.message}`);
    });
  }
  console.log('======================================================');
  return findings.some((f) => f.severity === 'error') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runDoctor();
}
