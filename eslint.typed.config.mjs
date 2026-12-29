// Type-aware ESLint config (D5.2 — `npm run lint:typed`)
//
// 独立于快速 `eslint.config.js` 运行（需完整 TS 类型程序，约 35-50s），在 CI `node-gates`
// 强制执行高信号异步/Promise 缺陷防线：
//   - @typescript-eslint/no-floating-promises（禁止遗漏 await / .catch / void）
//   - @typescript-eslint/no-misused-promises（禁止将 Promise 误用于布尔条件或期望 void 的回调）
//   - @typescript-eslint/await-thenable（禁止对非 Thenable 值无意义 await）

import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import tseslint from 'typescript-eslint';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default tseslint.config(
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
      'scripts/archive/**',
      'scripts/**/*.d.mts',
      'extension/**',
      'eval-harness/**',
      'src/**/*.spec.{ts,tsx,js,jsx}',
      'src/**/*.test.{ts,tsx,js,jsx}',
      'src/**/*.bench.{ts,tsx,js,jsx}',
      'src/test-helpers/**',
      'src/**/*.generated.ts',
    ],
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.app.json',
        tsconfigRootDir: __dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { ignoreVoid: true, ignoreIIFE: true },
      ],
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/await-thenable': 'error',
    },
  },
  // #203.11: e2e/ 与 scripts/ 异步/Promise 缺陷防线（no-floating-promises / no-misused-promises / await-thenable）
  {
    files: ['e2e/**/*.ts', 'scripts/**/*.{mjs,mts}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.eslint-typed.json',
        tsconfigRootDir: __dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { ignoreVoid: true, ignoreIIFE: true },
      ],
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/await-thenable': 'error',
    },
  },
);
