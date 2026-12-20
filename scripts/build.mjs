/**
 * 零依赖静态构建：把运行所需文件复制到 dist/，可直接部署到任意静态站点。
 */
import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const entries = ['index.html', 'play.html', 'assets', 'src', 'data', 'docs'];

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const entry of entries) {
  await cp(path.join(root, entry), path.join(dist, entry), { recursive: true });
}

// 构建后的最小自检：入口、脚本、样式、归档数据与原始谱文必须都在。
const required = [
  'index.html',
  'play.html',
  'assets/styles.css',
  'assets/play.css',
  'assets/favicon.svg',
  'src/main.js',
  'src/core/parser.js',
  'src/ui/board.js',
  'src/core/game.js',
  'src/core/ai.js',
  'src/play.js',
  'data/records.json',
  'data/raw/六周对战谱p1.txt',
  'docs/RULES.md',
  'docs/GAME_RULES.md',
];
for (const relative of required) {
  const info = await stat(path.join(dist, relative));
  if (!info.isFile() || info.size === 0) throw new Error(`构建结果缺少文件：${relative}`);
}
const records = JSON.parse(await readFile(path.join(dist, 'data/records.json'), 'utf8'));
if (records.matches.length !== 5) throw new Error('构建结果中的棋谱数量不是 5');
console.log(`构建完成：dist/（${entries.length} 项，5 局棋谱，全部自检通过）`);
