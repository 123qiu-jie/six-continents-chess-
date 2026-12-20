import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const archive = '六周对战谱.zip';

/**
 * 原始压缩包解压后的五个文本文件。这里只做编目，不改动任何谱文。
 * group: standard = 作者未质疑的第一组；disputed = 作者注明“可能玩法不同”的第二组。
 */
const catalog = [
  { id: 'p1', title: '对战谱 p1', file: '六周对战谱p1.txt', group: 'standard' },
  { id: 'p2', title: '对战谱 p2', file: '六周对战谱p2.txt', group: 'standard' },
  { id: 'p3', title: '对战谱 p3', file: '六周对战谱p3.txt', group: 'standard' },
  { id: 'alt-p1', title: '对战谱-2 p1', file: '六周对战谱-2-p1.txt', group: 'disputed' },
  { id: 'alt-p2', title: '对战谱-2 p2', file: '六周对战谱-2-p2.txt', group: 'disputed' },
];

const archiveBytes = await readFile(path.join(root, archive));
const archiveSha256 = createHash('sha256').update(archiveBytes).digest('hex');

const matches = [];
for (const entry of catalog) {
  const raw = await readFile(path.join(root, 'data', 'raw', entry.file), 'utf8');
  matches.push({ ...entry, raw });
}

const output = {
  schema: 1,
  source: {
    archive,
    archiveSha256,
    repository: 'https://github.com/123qiu-jie/six-continents-chess-',
    startingCommit: '20e9066a0bee0ab10b29afe5a9cace6639db2ec8702e7634228f5b1a23de6945',
    note: '起点提交只包含 README 与压缩包；data/raw/ 为原始压缩包解压出的逐字副本。',
  },
  matches,
};

await writeFile(path.join(root, 'data', 'records.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8');
console.log(`已生成 data/records.json：${matches.length} 局，归档 SHA-256 ${archiveSha256.slice(0, 12)}…`);
