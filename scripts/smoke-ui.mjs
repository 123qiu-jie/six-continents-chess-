/**
 * 可选的真实浏览器冒烟测试（零 npm 依赖，通过 Chrome DevTools Protocol 驱动本机 Chrome）。
 *
 *   npm run smoke
 *   npm run smoke -- --screenshots   # 同时更新 docs/screenshots/ 下的预览图
 *
 * 需要本机安装 Chrome / Chromium / Edge；普通单元测试仍是 `npm test`，不依赖浏览器。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = process.env.APP_URL || 'http://127.0.0.1:4173';
const wantScreenshots = process.argv.includes('--screenshots');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const chromePath = chromeCandidates.find((candidate) => existsSync(candidate));
if (!chromePath) {
  console.error('未找到 Chrome / Chromium / Edge。可用环境变量 CHROME_PATH 指定浏览器路径。');
  process.exit(2);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch (error) {
      lastError = error;
    }
    await sleep(120);
  }
  throw new Error(`无法连接 ${url}：${lastError?.message ?? '超时'}`);
}

class Cdp {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
    });
  }

  async send(method, params = {}) {
    await this.opened;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }
}

const port = await freePort();
const profile = await mkdtemp(path.join(os.tmpdir(), 'sixchess-smoke-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--mute-audio',
  '--remote-allow-origins=*',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  '--window-size=1440,900',
  'about:blank',
], { stdio: 'ignore', windowsHide: true });

let cdp;
let passed = 0;

try {
  await waitForHttp(`http://127.0.0.1:${port}/json/version`);
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json();
  cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.opened;

  const browserErrors = [];
  const ignoreLog = (text) => /favicon\.ico/.test(text);
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    browserErrors.push(`${exceptionDetails.text} ${exceptionDetails.exception?.description ?? ''}`.trim());
  });
  cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type !== 'error') return;
    const text = args.map((arg) => arg.value ?? arg.description ?? '').join(' ');
    if (!ignoreLog(text)) browserErrors.push(text);
  });
  cdp.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error' && !ignoreLog(entry.text)) browserErrors.push(entry.text);
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');

  async function evaluate(expression) {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    return response.result.value;
  }

  async function waitUntil(predicate, { timeout = 5000, label = '条件' } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await sleep(50);
    }
    throw new Error(`等待超时：${label}`);
  }

  async function waitHydrated(expectedChips = 42) {
    await waitUntil(async () => (await evaluate("document.querySelectorAll('.move-chip').length")) === expectedChips, { label: `前端水合（${expectedChips} 个逐手索引）` });
    await sleep(120);
  }

  async function setViewport(width, height, { dpr = 1, mobile = false } = {}) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
  }

  async function screenshot(filename) {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const dir = path.join(root, 'docs', 'screenshots');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, filename), Buffer.from(result.data, 'base64'));
    console.log(`  📸 docs/screenshots/${filename}`);
  }

  const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, ' ').trim()`);
  const count = (selector) => evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const setSlider = (value) => evaluate(`(() => { const r = document.getElementById('ply-range'); r.value = '${value}'; r.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const activeRawLines = () => evaluate("[...document.querySelectorAll('.raw-row.is-active')].map((row) => Number(row.dataset.line))");
  const keydown = (key) => evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);

  async function check(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      console.error(`  ✗ ${name}`);
      throw error;
    }
  }

  await setViewport(1280, 800);
  await cdp.send('Page.navigate', { url: baseUrl });
  await waitHydrated(42);
  await sleep(650);

  console.log('\n桌面端 · 1280 × 800');

  await check('首屏与默认档位：打开第一局，停在布局完成第 36 步', async () => {
    assert.equal(await text('#current-title'), '对战谱 p1');
    assert.equal(await count('.record-card'), 5);
    assert.equal(await count('.record-card.is-active'), 1);
    assert.equal(await evaluate("document.querySelector('.record-card.is-active').dataset.matchId"), 'p1');
    assert.equal(await text('#ply-current'), '36');
    assert.equal(await text('#ply-total'), '42');
    assert.equal(await text('#phase-badge'), '布局结束');
    assert.equal(await text('#step-phase'), '布局完成');
    assert.match(await text('#step-headline'), /落子 0,5/);
    assert.equal(await text('#count-a'), '16');
    assert.equal(await text('#count-b'), '16');
    assert.equal(await text('#stones-total'), '共 32 子');
    assert.equal(await text('#count-empty'), '空位 4');
    assert.equal(await text('#count-captured'), '谱载已提 4 颗');
    assert.equal(await count('#replay-board .stone'), 32);
    assert.equal(await count('#replay-board .stone.is-latest'), 1);
    assert.equal(await count('#hero-board .stone'), 32);
    assert.deepEqual(await activeRawLines(), [44]);
    assert.equal(await text('#step-notation'), 'b 0,5');
    assert.equal(await count('.move-chip'), 42);
    assert.equal(await count('.move-chip.is-active'), 1);
    assert.equal(await text('.move-chip.is-active .chip-label'), 'b 0,5');
    assert.equal(await text('#raw-count'), '共 58 行');
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify([...document.querySelectorAll('.evidence-mark')].map(n => n.textContent.trim()))")), ['从棋谱里可以直接验证', '还需要向原作者确认']);
  });

  await check('下一步 #37：b 运子到 5,2，提掉 a(4,0)，显示虚线空圈与移动轨迹', async () => {
    await click('#btn-next');
    assert.equal(await text('#ply-current'), '37');
    assert.equal(await text('#phase-badge'), '运子阶段');
    assert.equal(await text('#step-phase'), '运子阶段');
    assert.match(await text('#step-headline'), /^运子 5,1→5,2$/);
    assert.equal(await text('#step-side'), 'b');
    assert.equal(await count('#replay-board .stone'), 31);
    assert.equal(await count('#replay-board .stone.is-latest'), 1);
    assert.equal(await count('#replay-board .capture-ghost'), 1);
    assert.equal(await count('#replay-board .move-trace'), 1);
    assert.equal(await count('#step-captures .capture-chip'), 1);
    assert.match(await text('#step-captures'), /a · \(4,0\)/);
    assert.match(await text('#step-patterns'), /斜四连/);
    assert.deepEqual(await activeRawLines(), [50, 51]);
    assert.equal(await text('#step-notation'), 'b 5,1-5,2 b /4,0');
    assert.equal(await text('#count-a'), '15');
    assert.equal(await text('#count-b'), '16');
    assert.equal(await text('#stones-total'), '共 31 子');
    assert.equal(await text('#count-empty'), '空位 5');
    assert.equal(await text('#count-captured'), '谱载已提 5 颗');
    assert.equal(await text('.move-chip.is-active .chip-label'), 'b 5,1→5,2');
    assert.match(await evaluate("document.querySelector('#replay-board').getAttribute('aria-label')"), /第 37 步.*a 方 15 子.*b 方 16 子/);
  });

  await check('下一步 #38：a 运子无提子，提子块与空圈消失', async () => {
    await click('#btn-next');
    assert.equal(await text('#ply-current'), '38');
    assert.match(await text('#step-headline'), /^运子 1,1→2,1$/);
    assert.equal(await count('#replay-board .capture-ghost'), 0);
    assert.equal(await count('#replay-board .stone.is-latest'), 1);
    assert.equal(await count('#replay-board .move-trace'), 1);
    assert.equal(await evaluate("document.getElementById('capture-block').hidden"), true);
    assert.equal(await text('.move-chip.is-active .chip-label'), 'a 1,1→2,1');
    assert.equal(await count('.move-chip.is-active .chip-cap'), 0);
    assert.deepEqual(await activeRawLines(), [52]);
    assert.equal(await text('#count-a'), '15');
    assert.equal(await text('#count-b'), '16');
    assert.equal(await text('#step-desc'), 'a 方把石子从 (1,1) 移到相邻的 (2,1)。');
    assert.equal(await count('#step-patterns .pattern-tag.is-none'), 1);
  });

  await check('下一步 #39：完整竖六连，一步提 3 颗，三个提子虚圈同时出现', async () => {
    await click('#btn-next');
    assert.equal(await text('#ply-current'), '39');
    assert.match(await text('#step-headline'), /^运子 2,0→3,0$/);
    assert.equal(await count('#replay-board .capture-ghost'), 3);
    assert.equal(await count('#step-captures .capture-chip'), 3);
    assert.match(await text('#step-captures'), /a · \(0,2\).*a · \(1,2\).*a · \(1,0\)/);
    assert.match(await text('#step-captures'), /原谱第 54 行/);
    assert.match(await text('#step-patterns'), /竖六连/);
    assert.match(await text('#step-desc'), /新形成竖六连。按谱载提子 3 颗：a\(0,2\)、a\(1,2\)、a\(1,0\)。/);
    assert.deepEqual(await activeRawLines(), [53, 54]);
    assert.equal(await text('#count-a'), '12');
    assert.equal(await text('#count-b'), '16');
    assert.equal(await text('#stones-total'), '共 28 子');
    assert.equal(await text('#count-empty'), '空位 8');
    assert.equal(await text('#count-captured'), '谱载已提 8 颗');
    assert.equal(await count('#replay-board .stone'), 28);
    assert.match(await text('.move-chip.is-active'), /×3/);
  });

  await check('回到空盘：滑块归零，棋盘清空，出现空盘引导', async () => {
    await setSlider(0);
    assert.equal(await text('#ply-current'), '0');
    assert.equal(await text('#phase-badge'), '空盘');
    assert.equal(await text('#step-phase'), '初始盘面');
    assert.equal(await text('#step-headline'), '空盘待落子');
    assert.equal(await count('#replay-board .stone'), 0);
    assert.equal(await count('#replay-board .capture-ghost'), 0);
    assert.equal(await count('#replay-board .empty-board-hint'), 1);
    assert.equal(await text('#count-a'), '0');
    assert.equal(await text('#count-b'), '0');
    assert.equal(await text('#stones-total'), '共 0 子');
    assert.equal(await text('#count-captured'), '谱载已提 0 颗');
    assert.equal(await count('.move-chip.is-active'), 0);
    assert.deepEqual(await activeRawLines(), []);
    assert.equal(await evaluate("document.getElementById('pattern-block').hidden"), true);
    assert.equal(await evaluate("document.getElementById('notation-block').hidden"), true);
    assert.equal(await evaluate("document.getElementById('btn-first').disabled"), true);
    assert.equal(await evaluate("document.getElementById('btn-prev').disabled"), true);
    assert.equal(await evaluate("document.getElementById('btn-next').disabled"), false);
    assert.match(await evaluate("document.querySelector('#replay-board').getAttribute('aria-label')"), /空棋盘/);
    assert.match(await text('#step-desc'), /a 方先行/);
  });

  await check('「布局结束」快捷点与键盘方向键、空格播放/暂停', async () => {
    await click('#jump-boundary');
    assert.equal(await text('#ply-current'), '36');
    await setSlider(0);
    await keydown('ArrowRight');
    assert.equal(await text('#ply-current'), '1');
    assert.match(await text('#step-headline'), /^落子 1,1$/);
    assert.equal(await count('#replay-board .stone'), 1);
    assert.equal(await count('#replay-board .stone.is-latest'), 1);
    await keydown(' ');
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')"), true);
    await keydown(' ');
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')"), false);
  });

  await check('自动播放走到终点自动停下，再按播放从空盘重新开始', async () => {
    await setSlider(41);
    assert.equal(await text('#ply-current'), '41');
    await click('#btn-play');
    assert.equal(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')"), true);
    await waitUntil(async () => (await text('#ply-current')) === '42' && !(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')")), { timeout: 2500, label: '自动播放到第 42 步' });
    assert.equal(await messageAtEnd(), true);
    async function messageAtEnd() {
      return (await evaluate("document.getElementById('btn-next').disabled")) === true && (await count('#replay-board .stone')) === 27;
    }
    assert.equal(await text('#count-a'), '11');
    assert.equal(await text('#count-b'), '16');
    await click('#btn-play');
    await sleep(100);
    assert.equal(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')"), true);
    assert.equal(Number(await text('#ply-current')) <= 1, true);
    await waitUntil(async () => Number(await text('#ply-current')) >= 1, { timeout: 1600, label: '自动播放继续前进' });
    await click('#btn-play');
    const pausedAt = await text('#ply-current');
    await sleep(1050);
    assert.equal(await text('#ply-current'), pausedAt);
    assert.equal(await evaluate("document.getElementById('btn-play').classList.contains('is-playing')"), false);
  });

  await check('切换第二组 alt-p2：显示作者原话、存疑样式、74 步与疑点提醒', async () => {
    await click('.record-card[data-match-id="alt-p2"]');
    assert.equal(await text('#current-title'), '对战谱-2 p2');
    assert.equal(await evaluate("document.querySelector('.record-card.is-active').dataset.matchId"), 'alt-p2');
    assert.match(await evaluate("document.getElementById('sample-banner').className"), /disputed/);
    assert.match(await text('#sample-banner'), /另一个人，可能是玩法不一样或者不懂规则/);
    assert.equal(await text('#ply-total'), '74');
    assert.equal(await text('#ply-current'), '36');
    assert.equal(await count('.move-chip'), 74);
    assert.equal(await text('#count-a'), '16');
    assert.equal(await text('#count-b'), '18');
    assert.equal(await text('#stones-total'), '共 34 子');
    assert.ok((await count('#warning-block .warning-item')) >= 1);
    assert.match(await text('#warning-block'), /同一方连续落子/);
  });

  await check('争议现场：alt-p2 第 42 步保留「想拿3,3不让拿」批注，实际只提 b(0,1)', async () => {
    await click('.move-chip[data-ply="42"]');
    assert.equal(await text('#ply-current'), '42');
    assert.match(await text('#step-headline'), /^运子 3,2→2,2$/);
    assert.equal(await count('#step-notes .note-item'), 1);
    assert.equal(await text('#step-notes .note-item'), '想拿3,3不让拿');
    assert.equal(await count('#warning-block .warning-item'), 0);
    assert.equal(await evaluate("document.getElementById('notes-block').hidden"), false);
    assert.deepEqual(await activeRawLines(), [58, 59]);
    assert.match(await text('#step-notation'), /想拿3,3不让拿/);
    assert.equal(await count('#replay-board .capture-ghost'), 1);
    assert.equal(await count('#replay-board .stone.is-latest'), 1);
    assert.equal(await count('#replay-board .move-trace'), 1);
    assert.equal(await count('#step-captures .capture-chip'), 1);
    assert.match(await text('#step-captures'), /b · \(0,1\)/);
    assert.match(await text('#step-captures'), /原谱第 59 行/);
    assert.equal(await text('#count-a'), '14');
    assert.equal(await text('#count-b'), '16');
    assert.equal(await text('#stones-total'), '共 30 子');
    assert.equal(await text('#count-captured'), '谱载已提 6 颗');
    assert.match(await text('#step-patterns'), /成方/);
    assert.match(await text('#step-desc'), /按谱载提子 1 颗：b\(0,1\)/);
  });

  await check('争议补记：alt-p1 第 34 步保留「想拿2,3被对家放回去了」，括号内坐标不算提子', async () => {
    await click('.record-card[data-match-id="alt-p1"]');
    assert.equal(await text('#current-title'), '对战谱-2 p1');
    assert.equal(await text('#ply-total'), '40');
    assert.equal(await text('#count-a'), '16');
    assert.equal(await text('#count-b'), '18');
    await click('.move-chip[data-ply="34"]');
    assert.equal(await text('#ply-current'), '34');
    assert.match(await text('#step-headline'), /^落子 1,0$/);
    assert.equal(await text('#step-notes .note-item'), '想拿2,3被对家放回去了');
    assert.deepEqual(await activeRawLines(), [39, 45]);
    assert.equal(await count('#step-captures .capture-chip'), 1);
    assert.match(await text('#step-captures'), /b · \(0,1\)/);
    assert.match(await text('#step-captures'), /原谱第 45 行 · 补记/);
    assert.match(await text('#warning-block'), /补记或存在分歧/);
    assert.match(await text('#step-notation'), /a\/\(想拿2,3被对家放回去了）0,1/);
    assert.equal(await count('#replay-board .capture-ghost'), 1);
  });

  await check('回到规范样本：p2 第 45 步竖四连后提 a(4,1)，不与争议样本混淆', async () => {
    await click('.record-card[data-match-id="p2"]');
    assert.equal(await text('#current-title'), '对战谱 p2');
    assert.equal(await text('#ply-total'), '54');
    assert.match(await evaluate("document.getElementById('sample-banner').className"), /standard/);
    assert.equal(await count('#warning-block .warning-item'), 0);
    assert.equal(await count('.move-chip'), 54);
    await click('.move-chip[data-ply="45"]');
    assert.equal(await text('#ply-current'), '45');
    assert.match(await text('#step-headline'), /^运子 2,3→3,3$/);
    assert.match(await text('#step-patterns'), /竖四连/);
    assert.doesNotMatch(await text('#step-patterns'), /成方/);
    assert.equal(await count('#step-captures .capture-chip'), 1);
    assert.match(await text('#step-captures'), /a · \(4,1\)/);
    assert.deepEqual(await activeRawLines(), [60, 61]);
    assert.equal(await count('#replay-board .capture-ghost'), 1);
    assert.equal(await evaluate("document.getElementById('notes-block').hidden"), true);
  });

  await check('桌面 1280 宽度无页面级横向溢出，浏览器控制台无错误', async () => {
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    assert.deepEqual(browserErrors, []);
  });

  if (wantScreenshots) {
    console.log('\n生成预览图…');
    await setViewport(1440, 900);
    await cdp.send('Page.navigate', { url: baseUrl });
    await waitHydrated(42);
    await evaluate('window.scrollTo(0, 0)');
    await sleep(1250);
    await screenshot('01-overview.png');

    await click('.move-chip[data-ply="39"]');
    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('workbench').getBoundingClientRect().top + window.scrollY - 98))");
    await sleep(620);
    await screenshot('02-replay-capture.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('notes').getBoundingClientRect().top + window.scrollY - 76))");
    await sleep(360);
    await screenshot('06-desktop-field-notes.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('about').getBoundingClientRect().top + window.scrollY - 76))");
    await sleep(360);
    await screenshot('09-desktop-source.png');

    await click('.record-card[data-match-id="alt-p2"]');
    await click('.move-chip[data-ply="42"]');
    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('workbench').getBoundingClientRect().top + window.scrollY - 98))");
    await sleep(620);
    await screenshot('03-disputed-note.png');

    await setViewport(390, 844, { dpr: 2, mobile: true });
    await click('.record-card[data-match-id="p1"]');
    await evaluate('window.scrollTo(0, 0)');
    await sleep(1250);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, '手机宽度出现页面级横向溢出');
    await screenshot('04-mobile-overview.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('atlas').getBoundingClientRect().top + window.scrollY - 70))");
    await sleep(360);
    await screenshot('07-mobile-atlas.png');

    await click('.move-chip[data-ply="39"]');
    await evaluate("window.scrollTo(0, Math.max(0, document.querySelector('.board-stage').getBoundingClientRect().top + window.scrollY - 82))");
    await sleep(620);
    await screenshot('05-mobile-replay.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('notes').getBoundingClientRect().top + window.scrollY - 66))");
    await sleep(360);
    await screenshot('08-mobile-field-notes.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.querySelector('.pattern-deck').getBoundingClientRect().top + window.scrollY - 80))");
    await sleep(360);
    await screenshot('10-mobile-patterns.png');

    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('about').getBoundingClientRect().top + window.scrollY - 66))");
    await sleep(360);
    await screenshot('11-mobile-source.png');

    await setViewport(820, 1100);
    await sleep(250);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, '820 宽度出现页面级横向溢出');
    console.log('  ✓ 移动端 390 宽度无页面级横向溢出');
    console.log('  ✓ 平板 820 宽度无页面级横向溢出');
  }

  console.log(`\n全部通过：${passed} 组真实浏览器检查。`);
} catch (error) {
  console.error('\n冒烟测试失败：', error);
  process.exitCode = 1;
} finally {
  try {
    cdp?.ws.close();
  } catch {}
  try {
    chrome.kill();
  } catch {}
  await sleep(350);
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {});
}
