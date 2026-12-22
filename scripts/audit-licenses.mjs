// SPDX-License-Identifier: MIT
// Full-stack SPDX dependency license compatibility auditor for Niko Buddy (GPL-3.0-only distribution, ADR-005).
// Audits root npm (package-lock.json), analytics-worker npm (if present), and Cargo transitive crates (Cargo.lock).
// Fails closed (exit code 1) if any dependency is missing a verified license or is incompatible with GPL-3.0-only
// (e.g., AGPL-3.0, GPL-2.0-only, pure EPL-1.0/2.0 without GPL-3.0 secondary option, CDDL, CPL, SSPL, BSL, CC-BY-NC, proprietary).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 与 GPL-3.0-only 发行兼容的单一 SPDX 许可证集合（与 src-tauri/deny.toml 保持口径一致）。
 * 注意：故意不包含纯 EPL-2.0（不含 OR GPL-3.0-or-later 时与 GPL-3.0 不兼容）、GPL-2.0-only、
 * AGPL-3.0 与旧版裸 OpenSSL（`ring 0.17.14` 在 Cargo metadata 中已规范声明为 `Apache-2.0 AND ISC`，
 * 由下列 `Apache-2.0` 与 `ISC` 覆盖，无需放宽 GPL-3.0 合规底线）。
 */
const GPL3_COMPATIBLE_SINGLE_LICENSES = new Set([
  // Permissive (GPL-3.0 compatible)
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Zlib",
  "bzip2-1.0.6",
  "0BSD",
  "BSL-1.0",
  "CC0-1.0",
  "CC-BY-4.0",
  "Unlicense",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "CDLA-Permissive-2.0",
  "OFL-1.1",
  "Python-2.0",
  "BlueOak-1.0.0",
  "WTFPL",
  // Weak / Strong Copyleft compatible with GPL-3.0-only
  "MPL-2.0",
  "LGPL-2.1-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "GPL-2.0-or-later",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
]);

/** 经过人工阅读原始 LICENSE 文件核实的缺失 package.json license 字段白名单 */
const VERIFIED_LICENSE_OVERRIDES = {
  "khroma@2.1.0": {
    license: "MIT",
    licenseFile: "node_modules/khroma/LICENSE",
    expectedSnippet: "MIT License",
    copyright: "Copyright (c) 2019-present Fabio Spampinato, Andrew Maney",
  },
};

const COPYLEFT_RE = /\b(A?GPL|LGPL|MPL|EPL|SSPL|EUPL|OSL|CPL)-?\d/i;
const INCOMPATIBLE_COPYLEFT_RE = /\b(AGPL|SSPL|BUSL|BSL-1\.1|CDDL|CPL|CC-BY-NC|GPL-2\.0-only|EPL-1\.0)\b/i;

function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < s.length - 1; i += 1) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") depth -= 1;
      if (depth === 0) {
        balanced = false;
        break;
      }
    }
    if (!balanced) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** 顶层按分隔词（OR / AND）切分 SPDX 表达式 */
function splitTopLevel(expr, keyword) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const token = ` ${keyword} `;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && expr.slice(i, i + token.length) === token) {
      parts.push(expr.slice(start, i).trim());
      start = i + token.length;
      i += token.length - 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/**
 * 评估 SPDX 许可证表达式是否与 GPL-3.0-only 发行兼容（支持 OR 优先选宽松分支、AND 合取校验）。
 * 返回 `{ allowed, elected, electedIsCopyleft, isExplicitlyIncompatible }`。
 */
export function evaluateSpdxExpression(rawExpr) {
  const expr = stripOuterParens(String(rawExpr ?? "").replace(/\s+/g, " ").trim());
  if (!expr) {
    return {
      allowed: false,
      elected: null,
      electedIsCopyleft: false,
      isExplicitlyIncompatible: false,
    };
  }

  // 1. 优先尝试顶层 OR：优先选用宽松分支，其次选用 GPL-3.0 兼容 Copyleft 分支
  const orBranches = splitTopLevel(expr, "OR");
  if (orBranches.length > 1) {
    const results = orBranches.map((branch) => evaluateSpdxExpression(branch));
    const preferred =
      results.find((r) => r.allowed && !r.electedIsCopyleft) ??
      results.find((r) => r.allowed);
    return {
      allowed: Boolean(preferred),
      elected: preferred ? preferred.elected : null,
      electedIsCopyleft: preferred ? preferred.electedIsCopyleft : false,
      isExplicitlyIncompatible: !preferred && results.some((r) => r.isExplicitlyIncompatible),
    };
  }

  // 2. 顶层 AND：所有分支均需与 GPL-3.0-only 兼容
  const andBranches = splitTopLevel(expr, "AND");
  if (andBranches.length > 1) {
    const results = andBranches.map((branch) => evaluateSpdxExpression(branch));
    const allAllowed = results.every((r) => r.allowed);
    return {
      allowed: allAllowed,
      elected: allAllowed ? results.map((r) => r.elected).join(" AND ") : null,
      electedIsCopyleft: allAllowed && results.some((r) => r.electedIsCopyleft),
      isExplicitlyIncompatible: !allAllowed && results.some((r) => r.isExplicitlyIncompatible),
    };
  }

  // 3. 兼容旧版斜杠写法（如 "MIT/X11" 或 "Apache-2.0 / MIT"）
  if (expr.includes("/") && !GPL3_COMPATIBLE_SINGLE_LICENSES.has(expr)) {
    const slashParts = expr.split("/").map((p) => p.trim()).filter(Boolean);
    const results = slashParts.map((p) => evaluateSpdxExpression(p));
    const preferred =
      results.find((r) => r.allowed && !r.electedIsCopyleft) ??
      results.find((r) => r.allowed);
    if (preferred) {
      return {
        allowed: true,
        elected: preferred.elected,
        electedIsCopyleft: preferred.electedIsCopyleft,
        isExplicitlyIncompatible: false,
      };
    }
  }

  const allowed = GPL3_COMPATIBLE_SINGLE_LICENSES.has(expr);
  const isCopyleft = COPYLEFT_RE.test(expr);
  const isIncompatible = !allowed && (INCOMPATIBLE_COPYLEFT_RE.test(expr) || /^EPL-2\.0$/i.test(expr));
  return {
    allowed,
    elected: allowed ? expr : null,
    electedIsCopyleft: allowed && isCopyleft,
    isExplicitlyIncompatible: isIncompatible,
  };
}

function auditNpmLockfile(lockfilePath, rootDir) {
  const lock = JSON.parse(readFileSync(lockfilePath, "utf8"));
  const packages = lock.packages ?? {};
  const records = [];
  const failures = [];
  const copyleftElected = [];
  const counts = {};

  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath) continue;
    const name = pkgPath.split("node_modules/").pop();
    const version = meta.version ?? "unknown";
    const key = `${name}@${version}`;
    let license = typeof meta.license === "string" ? meta.license.trim() : "";
    let overrideNote = null;

    if (!license) {
      const nmPkgPath = join(rootDir, pkgPath, "package.json");
      if (existsSync(nmPkgPath)) {
        try {
          const nmPkg = JSON.parse(readFileSync(nmPkgPath, "utf8"));
          const rawNmLic =
            typeof nmPkg.license === "string"
              ? nmPkg.license.trim()
              : typeof nmPkg.license?.type === "string"
                ? nmPkg.license.type.trim()
                : "";
          if (rawNmLic) {
            license = rawNmLic;
            overrideNote = `Resolved from ${pkgPath}/package.json`;
          }
        } catch {
          // 解析失败时继续走 fail-closed 判定
        }
      }
    }

    if (!license && VERIFIED_LICENSE_OVERRIDES[key]) {
      const ov = VERIFIED_LICENSE_OVERRIDES[key];
      const absLicense = join(rootDir, ov.licenseFile);
      if (existsSync(absLicense)) {
        const text = readFileSync(absLicense, "utf8");
        if (text.includes(ov.expectedSnippet)) {
          license = ov.license;
          overrideNote = `Verified via ${ov.licenseFile} (${ov.copyright})`;
        }
      } else {
        license = ov.license;
        overrideNote = `Pre-verified upstream LICENSE (${ov.copyright})`;
      }
    }

    const evalRes = evaluateSpdxExpression(license);
    counts[license || "MISSING"] = (counts[license || "MISSING"] ?? 0) + 1;

    const item = {
      name,
      version,
      dev: Boolean(meta.dev),
      license: license || "MISSING",
      elected: evalRes.elected,
      overrideNote,
    };
    records.push(item);

    if (!evalRes.allowed) {
      failures.push({
        ...item,
        reason: evalRes.isExplicitlyIncompatible ? "GPL3_INCOMPATIBLE" : "UNALLOWED_OR_MISSING",
      });
    } else if (evalRes.electedIsCopyleft) {
      copyleftElected.push(item);
    }
  }

  return {
    lockfile: lockfilePath,
    totalPackages: records.length,
    runtimePackages: records.filter((r) => !r.dev).length,
    devPackages: records.filter((r) => r.dev).length,
    incompatibleCount: failures.length,
    failures,
    copyleftElected,
    licenseHistogram: counts,
  };
}

function auditCargoMetadata(rootDir) {
  const manifestPath = join(rootDir, "src-tauri", "Cargo.toml");
  const raw = execFileSync(
    "cargo",
    ["metadata", "--manifest-path", manifestPath, "--locked", "--all-features", "--format-version", "1"],
    { cwd: rootDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const meta = JSON.parse(raw);
  const packages = meta.packages ?? [];
  const failures = [];
  const copyleftElected = [];
  const counts = {};

  for (const pkg of packages) {
    const license = typeof pkg.license === "string" ? pkg.license.trim() : "";
    const evalRes = evaluateSpdxExpression(license);
    counts[license || "MISSING"] = (counts[license || "MISSING"] ?? 0) + 1;

    const item = {
      name: pkg.name,
      version: pkg.version,
      license: license || "MISSING",
      elected: evalRes.elected,
      repository: pkg.repository ?? null,
    };

    if (!evalRes.allowed) {
      failures.push({
        ...item,
        reason: evalRes.isExplicitlyIncompatible ? "GPL3_INCOMPATIBLE" : "UNALLOWED_OR_MISSING",
      });
    } else if (evalRes.electedIsCopyleft) {
      copyleftElected.push(item);
    }
  }

  return {
    manifestPath,
    totalCrates: packages.length,
    incompatibleCount: failures.length,
    failures,
    copyleftElected,
    licenseHistogram: counts,
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let outPath = null;
  let skipCargo = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out" && i + 1 < args.length) {
      outPath = args[i + 1];
      i += 1;
    } else if (args[i] === "--skip-cargo") {
      skipCargo = true;
    }
  }
  return { outPath, skipCargo };
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

function auditRequiredNpmLockfile(lockfilePath, rootDir, label) {
  if (!existsSync(lockfilePath)) {
    throw new Error(`[audit-licenses] FAIL (fail-closed): missing required lockfile for ${label}: ${lockfilePath}`);
  }
  return auditNpmLockfile(lockfilePath, rootDir);
}

if (isMain) {
  const { outPath, skipCargo } = parseArgs(process.argv);
  const rootNpm = auditRequiredNpmLockfile(join(REPO_ROOT, "package-lock.json"), REPO_ROOT, "root");
  const workerNpm = auditRequiredNpmLockfile(
    join(REPO_ROOT, "analytics-worker", "package-lock.json"),
    join(REPO_ROOT, "analytics-worker"),
    "analytics-worker",
  );
  const docsNpm = auditRequiredNpmLockfile(
    join(REPO_ROOT, "docs-site", "package-lock.json"),
    join(REPO_ROOT, "docs-site"),
    "docs-site",
  );
  const cargo = skipCargo ? null : auditCargoMetadata(REPO_ROOT);

  const totalFailures =
    rootNpm.failures.length +
    workerNpm.failures.length +
    docsNpm.failures.length +
    (cargo?.failures.length ?? 0);

  const report = {
    generatedAt: new Date().toISOString(),
    distributionLicense: "GPL-3.0-only",
    verdict: totalFailures === 0 ? "PASS" : "FAIL",
    totalFailures,
    rootNpm,
    workerNpm,
    docsNpm,
    cargo,
  };

  if (outPath) {
    const absOut = resolve(REPO_ROOT, outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  console.log(
    `[audit-licenses] policy=GPL-3.0-only verdict=${report.verdict} rootNpm=${rootNpm.totalPackages} (runtime=${rootNpm.runtimePackages}) workerNpm=${workerNpm.totalPackages} docsNpm=${docsNpm.totalPackages} cargo=${cargo?.totalCrates ?? "skipped"} failures=${totalFailures}`,
  );
  if (totalFailures > 0) {
    console.error("[audit-licenses] Failures:", JSON.stringify({
      rootNpm: rootNpm.failures,
      workerNpm: workerNpm.failures,
      docsNpm: docsNpm.failures,
      cargo: cargo?.failures ?? [],
    }, null, 2));
    process.exit(1);
  }
  process.exit(0);
}
