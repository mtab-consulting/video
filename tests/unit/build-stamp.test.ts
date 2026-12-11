import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readBuildStamp } from '../../scripts/build-stamp';
import { BUILD_STAMP, describeBuild, shortBuild } from '../../extension/src/common/build-info';
import { buildDiagnosticReport } from '../../extension/src/common/report';
import { createSession, finalizeSession } from '../../extension/src/discovery/candidate-manager';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const stamp = { version: '0.1.0.12', commit: 'c95aaa5', builtAt: '2026-12-11T07:00:00Z' };

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('отпечаток в диагностическом отчёте', () => {
  it('первое поле отчёта — версия, commit и время сборки', () => {
    const session = createSession(1, 'https://example.test/watch?token=supersecret');
    finalizeSession(session, 1_000);
    const report = buildDiagnosticReport(session, stamp);
    expect(Object.keys(report)[0]).toBe('build');
    expect(report.build).toBe('Universal Video Detector 0.1.0.12, commit c95aaa5, собрано 2026-12-11T07:00:00Z');
    const lines = JSON.stringify(report, null, 2).split('\n');
    expect(lines[1]).toContain('0.1.0.12');
    expect(lines[1]).toContain('commit c95aaa5');
    expect(lines[1]).toContain('2026-12-11T07:00:00Z');
  });

  it('без сборки отчёт честно говорит dev', () => {
    const session = createSession(1, 'https://example.test/');
    finalizeSession(session, 1_000);
    expect(BUILD_STAMP.commit).toBe('dev');
    expect(buildDiagnosticReport(session).build).toBe(describeBuild(BUILD_STAMP));
    expect(shortBuild(stamp)).toBe('Сборка 0.1.0.12 · commit c95aaa5 · 2026-12-11T07:00:00Z');
  });
});

describe('readBuildStamp', () => {
  const now = new Date('2026-12-11T07:00:00.123Z');

  it('без git отдаёт dev и базовую версию, не падая', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-nogit-'));
    expect(readBuildStamp(dir, '0.1.0', now)).toEqual({ version: '0.1.0', commit: 'dev', builtAt: '2026-12-11T07:00:00Z' });
  });

  it.runIf(gitAvailable())('в чужом репозитории не берёт его sha', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-outer-'));
    execFileSync('git', ['init', '-q'], { cwd: outer });
    const inner = path.join(outer, 'archive');
    fs.mkdirSync(inner);
    expect(readBuildStamp(inner, '0.1.0', now).commit).toBe('dev');
  });

  it.runIf(gitAvailable())('в рабочем клоне берёт короткий sha и номер коммита', () => {
    const result = readBuildStamp(root, '0.1.0', now);
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    expect(result.commit.replace(/-dirty$/, '')).toBe(sha);
    expect(result.version).toMatch(/^0\.1\.0(\.\d+)?$/);
  });

  it.runIf(gitAvailable())('не дописывает пятую часть к версии из четырёх чисел', () => {
    expect(readBuildStamp(root, '1.2.3.4', now).version).toBe('1.2.3.4');
  });
});
