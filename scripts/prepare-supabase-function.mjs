import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const distDir = join(root, 'dist');
const fnDir = join(root, 'supabase', 'functions', 'findlink-api');
const targetDist = join(fnDir, '_dist');

const shouldBuild = !process.argv.includes('--skip-build');
if (shouldBuild) {
  const npmCli = process.env.npm_execpath;
  if (npmCli) execFileSync(process.execPath, [npmCli, 'run', 'build'], { cwd: root, stdio: 'inherit', windowsHide: true });
  else execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true, windowsHide: true });
}

rmSync(targetDist, { recursive: true, force: true });
mkdirSync(targetDist, { recursive: true });

const entries = [
  join(distDir, 'backend', 'web-handler.js'),
  join(distDir, 'backend', 'config.js'),
  join(distDir, 'backend', 'database.js'),
];

const visited = new Set();
const queue = [...entries];
const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const staticSqliteRe = /^\s*(?:import|export)\b[^'"]*['"]node:sqlite['"]/m;

while (queue.length) {
  const file = resolve(queue.shift());
  if (visited.has(file)) continue;
  visited.add(file);
  if (!file.startsWith(distDir)) throw Error('SUPABASE_TRACE_OUT_OF_DIST: ' + file);
  const content = readFileSync(file, 'utf8');
  if (staticSqliteRe.test(content)) {
    throw Error('SUPABASE_EDGE_FORBIDS_STATIC_SQLITE: ' + relative(distDir, file));
  }
  const rel = relative(distDir, file);
  const dest = join(targetDist, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content, 'utf8');
  importRe.lastIndex = 0;
  let match;
  while ((match = importRe.exec(content)) !== null) {
    const dep = resolve(dirname(file), match[1]);
    if (!existsSync(dep)) throw Error('SUPABASE_MISSING_IMPORT: ' + relative(distDir, dep));
    queue.push(dep);
  }
}

for (const asset of ['admin.html', 'admin-console.css', 'admin-console.js']) {
  const src = join(distDir, 'backend', asset);
  const dest = join(targetDist, 'backend', asset);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

console.log(`SUPABASE_FUNCTION_PREPARED files=${visited.size + 3}`);
