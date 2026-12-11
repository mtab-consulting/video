import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { BuildStamp } from '../extension/src/common/build-info';

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * Отпечаток сборки: короткий sha, время и версия манифеста.
 * Без git (архив исходников) — `dev`; версия тогда остаётся базовой.
 * Четвёртая часть версии — число коммитов до HEAD: в мелком клоне оно
 * неверно, поэтому там её нет.
 */
export function readBuildStamp(root: string, baseVersion: string, now = new Date()): BuildStamp {
  const builtAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const top = git(root, ['rev-parse', '--show-toplevel']);
  // Распакованный архив внутри чужого репозитория не должен брать его sha.
  if (!top || path.resolve(top) !== path.resolve(root)) return { version: baseVersion, commit: 'dev', builtAt };
  const sha = git(root, ['rev-parse', '--short', 'HEAD']);
  if (!sha) return { version: baseVersion, commit: 'dev', builtAt };
  const dirty = (git(root, ['status', '--porcelain', '--untracked-files=no']) ?? '') !== '';
  const shallow = git(root, ['rev-parse', '--is-shallow-repository']) !== 'false';
  const count = shallow ? null : git(root, ['rev-list', '--count', 'HEAD']);
  // Chrome принимает не больше четырёх чисел до 65535.
  const fits = baseVersion.split('.').length <= 3;
  const build = fits && count && /^\d+$/.test(count) && Number(count) <= 65535 ? Number(count) : null;
  return {
    version: build == null ? baseVersion : `${baseVersion}.${build}`,
    commit: dirty ? `${sha}-dirty` : sha,
    builtAt,
  };
}
