import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  checkNodeEngineCompatibility,
  checkWorkflowHygiene,
  checkWorkflowLedgers,
  formatCommandFailureTail,
  parseDoctorArgs,
  runDoctor,
} from './doctor.mjs';

describe('doctor CLI helpers (A-21)', () => {
  it('parses --skip-typecheck flag cleanly', () => {
    expect(parseDoctorArgs([])).toEqual({ skipTypecheck: false });
    expect(parseDoctorArgs(['--skip-typecheck'])).toEqual({ skipTypecheck: true });
  });

  it('validates Node.js version against package.json engines.node', () => {
    const pkg = { engines: { node: '>=23.6' } };
    expect(checkNodeEngineCompatibility(pkg, 'v24.0.1').ok).toBe(true);
    expect(checkNodeEngineCompatibility(pkg, 'v23.6.0').ok).toBe(true);
    const low = checkNodeEngineCompatibility(pkg, 'v20.11.0');
    expect(low.ok).toBe(false);
    expect(low.message).toContain('>=23.6');

    const missing = checkNodeEngineCompatibility({}, 'v24.0.0');
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain('engines.node');
  });

  it('treats absent ../.workflow/ as INFO without error or warn in standalone mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-standalone-'));
    try {
      const missingWorkflow = join(dir, '.workflow');
      expect(checkWorkflowHygiene(missingWorkflow).status).toBe('info');
      expect(checkWorkflowLedgers(missingWorkflow).status).toBe('info');

      const qmaiDir = join(dir, 'QMAI');
      mkdirSync(join(qmaiDir, 'src-tauri', 'src'), { recursive: true });
      writeFileSync(join(qmaiDir, 'package.json'), JSON.stringify({ engines: { node: '>=23.6' } }), 'utf8');
      writeFileSync(join(qmaiDir, 'src-tauri', 'src', 'lib.rs'), 'fn run() { tauri::generate_handler![] }\n', 'utf8');

      const exitCode = runDoctor(['--skip-typecheck'], {
        qmaiRoot: qmaiDir,
        hubRoot: dir,
        nodeVersion: 'v24.0.0',
      });
      expect(exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces up to 25 tail lines when typecheck:force fails and invokes typecheck:force by default', () => {
    const longLines = Array.from({ length: 40 }, (_, i) => `err-line-${i + 1}`).join('\n');
    const tail = formatCommandFailureTail({ stdout: longLines, stderr: 'final-error' }, 25);
    expect(tail).toHaveLength(25);
    expect(tail[0]).toBe('err-line-17');
    expect(tail[24]).toBe('final-error');

    const dir = mkdtempSync(join(tmpdir(), 'doctor-tc-'));
    try {
      const qmaiDir = join(dir, 'QMAI');
      mkdirSync(join(qmaiDir, 'src-tauri', 'src'), { recursive: true });
      writeFileSync(join(qmaiDir, 'package.json'), JSON.stringify({ engines: { node: '>=23.6' } }), 'utf8');
      writeFileSync(join(qmaiDir, 'src-tauri', 'src', 'lib.rs'), 'fn run() { tauri::generate_handler![] }\n', 'utf8');

      const execFn = vi.fn(() => {
        throw Object.assign(new Error('failed'), { stdout: 'src/a.ts(1,1): error TS2304' });
      });
      const exitCode = runDoctor([], { qmaiRoot: qmaiDir, hubRoot: dir, nodeVersion: 'v24.0.0', execFn });
      expect(execFn).toHaveBeenCalledWith('npm run typecheck:force', expect.any(Object));
      expect(exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
