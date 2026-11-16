import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sourceDir = path.join(root, 'dist/firefox');
const firefox = process.env.FIREFOX_BINARY || '/Applications/Firefox.app/Contents/MacOS/firefox';

const lint = spawnSync('npx', ['web-ext', 'lint', '--source-dir', sourceDir, '--output', 'json'], {
  cwd: root,
  encoding: 'utf8',
});

if (lint.stdout) console.log(lint.stdout);
if (lint.stderr) console.error(lint.stderr);
if (lint.status !== 0) {
  console.error('web-ext lint не прошёл');
  process.exit(lint.status ?? 1);
}

const parsed = JSON.parse(lint.stdout || '{}') as { errors?: unknown[]; warnings?: unknown[]; count?: number };
const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
if (errors.length > 0) {
  console.error(JSON.stringify(errors, null, 2));
  process.exit(1);
}

console.log(`web-ext lint: ошибок нет, предупреждений ${Array.isArray(parsed.warnings) ? parsed.warnings.length : 0}`);

const version = spawnSync(firefox, ['--version'], { encoding: 'utf8' });
if (version.status !== 0) {
  console.error('Firefox не запустился:', version.stderr || version.stdout);
  process.exit(version.status ?? 1);
}
console.log(version.stdout.trim());
console.log('Временная установка: about:debugging → Этот Firefox → Загрузить временное дополнение → dist/firefox/manifest.json');
