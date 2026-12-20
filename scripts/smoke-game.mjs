/**
 * 「对弈台」真实浏览器冒烟测试（Chrome DevTools Protocol，无 npm 依赖）。
 *
 *   npm start                     # 另开终端保持运行
 *   npm run smoke:game
 *   npm run smoke:game -- --screenshots
 *
 * 测试会像真实用户一样点击棋盘交叉点：先与计时型电脑下一手，再在双人对坐模式里
 * 用公开规则引擎推演落点，完整走完一局，核对界面、行棋记、提子权、薅码、运子与终局。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chooseAiAction } from '../src/core/ai.js';
import {
  applyCapture,
  applyMove,
  applyPlacement,
  createGame,
  getLastEntry,
  stoneCounts,
} from '../src/core/game.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = process.env.APP_URL || 'http://127.0.0.1:4173';
const pageUrl = `${baseUrl}/play.html`;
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
const profile = await mkdtemp(path.join(os.tmpdir(), 'sixchess-game-smoke-'));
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
  '--window-size=1280,900',
  'about:blank',
], { stdio: 'ignore', windowsHide: true });

let cdp;
let passed = 0;

function rngFactory(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

try {
  await waitForHttp(`http://127.0.0.1:${port}/json/version`);
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json();
  cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.opened;

  const browserErrors = [];
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    browserErrors.push(`${exceptionDetails.text} ${exceptionDetails.exception?.description ?? ''}`.trim());
  });
  cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type !== 'error') return;
    browserErrors.push(args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
  });
  cdp.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error' && !/favicon\.ico/.test(entry.text)) browserErrors.push(entry.text);
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.bringToFront');
  try {
    await cdp.send('Browser.grantPermissions', {
      origin: baseUrl,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    });
  } catch {
    // 某些 Chrome 版本不支持在页面会话上授权；复制功能还有 execCommand 回退。
  }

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
      await sleep(45);
    }
    throw new Error(`等待超时：${label}`);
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
  const disabled = (selector) => evaluate(`document.getElementById(${JSON.stringify(selector)}).disabled`);
  const hasClass = (selector, name) => evaluate(`document.querySelector(${JSON.stringify(selector)}).classList.contains(${JSON.stringify(name)})`);
  const hidden = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).hidden`);
  const activeMode = () => evaluate("document.querySelector('[data-mode].is-active').dataset.mode");
  const activeLevel = () => evaluate("document.querySelector('[data-level].is-active').dataset.level");

  async function realClick(selector) {
    const point = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await sleep(80);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await sleep(80);
  }

  async function clickPoint(x, y) {
    const result = await evaluate(`(() => {
      const host = document.getElementById('game-board');
      const rect = host.getBoundingClientRect();
      const vx = 58 + ${x} * 104.8;
      const vy = 58 + (5 - ${y}) * 104.8;
      const cx = rect.left + (vx / 640) * rect.width;
      const cy = rect.top + (vy / 640) * rect.height;
      host.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window }));
      return { cx, cy };
    })()`);
    await sleep(12);
    return result;
  }

  async function checkDomMatches(shadow, label) {
    const counts = stoneCounts(shadow);
    assert.equal(await text('#player-a-count'), String(counts.a), `${label}: 墨方子数`);
    assert.equal(await text('#player-b-count'), String(counts.b), `${label}: 朱方子数`);
    assert.equal(await count('#move-log .log-item'), shadow.log.length, `${label}: 行棋记条数`);
  }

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

  async function waitPlayReady(expectedDots = 36) {
    await waitUntil(async () => (await count('#game-board .board-svg-game')) === 1 && (await count('#game-board .legal-dot-place')) === expectedDots, { label: '对弈台前端初始化' });
    await sleep(150);
  }

  await setViewport(1280, 1000);
  await cdp.send('Page.navigate', { url: pageUrl });
  await waitPlayReady(36);

  console.log('\n对弈台 · 真实浏览器交互');

  await check('初始界面：人机对弈、入门档、你执墨先行，36 个空点全部可落', async () => {
    assert.equal(await activeMode(), 'ai');
    assert.equal(await activeLevel(), 'easy');
    assert.equal(await evaluate("document.getElementById('level-switch').classList.contains('is-hidden')"), false);
    assert.equal(await text('#player-a-name'), '你');
    assert.equal(await text('#player-b-name'), '电脑');
    assert.match(await text('#player-b-role'), /入门/);
    assert.equal(await hasClass('#player-a', 'is-active'), true);
    assert.equal(await hasClass('#player-b', 'is-active'), false);
    assert.equal(await text('#turn-title'), '轮到你落子');
    assert.match(await text('#turn-hint'), /第 1 颗墨子/);
    assert.equal(await text('#turn-tag'), '你的回合');
    assert.equal(await text('#turn-chip'), 'a');
    assert.equal(await text('#game-phase-badge'), '布局阶段');
    assert.equal(await text('#game-progress'), '已落 0 / 36 子');
    assert.equal(await text('#phase-pill'), '布局 · 第 1 手');
    assert.equal(await count('#player-a-count'), 1);
    assert.equal(await text('#player-a-count'), '0');
    assert.equal(await text('#player-b-count'), '0');
    assert.equal(await text('#stat-noprog'), '0');
    assert.equal(await count('#game-board .stone'), 0);
    assert.equal(await count('#game-board .legal-dot-place'), 36);
    assert.equal(await count('.log-empty'), 1);
    assert.equal(await disabled('btn-undo'), true);
    assert.equal(await disabled('btn-copy'), true);
    assert.equal(await disabled('btn-resign'), false);
    assert.equal(await hidden('#result-overlay'), true);
    assert.equal(await evaluate("document.body.innerText.includes('\\u4e0a\\u6e38')"), false, '对弈页不应出现旧的外部仓库措辞');
  });

  await check('真实点击落子：你下 (2,3)，电脑思考后自动应以一手，行棋记自动生成', async () => {
    await clickPoint(2, 3);
    assert.equal(await text('#player-a-count'), '1');
    assert.equal(await text('#player-b-count'), '0');
    assert.equal(await text('#turn-title'), '电脑正在落子');
    assert.equal(await hasClass('#turn-panel', 'is-thinking'), true);
    assert.equal(await hasClass('#player-b', 'is-active'), true);
    assert.equal(await count('#game-board .legal-dot-place'), 0, '电脑思考时棋盘不应提示玩家可落点');
    assert.equal(await count('#move-log .log-item'), 1);
    assert.match(await text('#move-log .log-item'), /墨\s*落子\s*2,3/);
    assert.equal(await disabled('btn-undo'), false);
    await waitUntil(async () => (await count('#move-log .log-item')) === 2 && !(await hasClass('#turn-panel', 'is-thinking')), { timeout: 3000, label: '电脑落子回应' });
    assert.equal(await text('#turn-title'), '轮到你落子');
    assert.equal(await text('#player-a-count'), '1');
    assert.equal(await text('#player-b-count'), '1');
    assert.match(await text('#move-log .log-item:nth-child(2)'), /朱\s*落子\s*\d,\d/);
    assert.equal(await text('#game-progress'), '已落 2 / 36 子');
    assert.equal(await count('#game-board .stone'), 2);
    assert.equal(await count('#game-board .legal-dot-place'), 34);
    assert.ok(await count('#game-board .latest-ring') >= 1, '最新一手应有金圈');
    assert.equal(await text('#turn-tag'), '你的回合');
  });

  await check('悔棋：撤回你的落子，也一并撤回电脑的应手，回到空盘', async () => {
    await click('#btn-undo');
    assert.equal(await text('#player-a-count'), '0');
    assert.equal(await text('#player-b-count'), '0');
    assert.equal(await count('#move-log .log-item'), 0);
    assert.equal(await count('.log-empty'), 1);
    assert.equal(await count('#game-board .stone'), 0);
    assert.equal(await count('#game-board .legal-dot-place'), 36);
    assert.equal(await disabled('btn-undo'), true);
    assert.equal(await text('#turn-title'), '轮到你落子');
    assert.match(await text('#toast'), /已撤回/);
  });

  await check('切换「双人对坐」：新开一局，双方名称变化，电脑棋力选择隐藏', async () => {
    await click('[data-mode="local"]');
    assert.equal(await activeMode(), 'local');
    assert.equal(await evaluate("document.getElementById('level-switch').classList.contains('is-hidden')"), true);
    assert.equal(await text('#player-a-name'), '墨方玩家');
    assert.equal(await text('#player-b-name'), '朱方玩家');
    assert.equal(await text('#player-a-role'), '墨方 · 执 a · 先手落子');
    assert.equal(await text('#player-b-role'), '朱方 · 执 b · 运子先走');
    assert.equal(await text('#turn-title'), '轮到墨方落子');
    assert.equal(await text('#turn-tag'), '墨方回合');
    assert.equal(await text('#turn-hint'), '轮到墨方。点击任意发光空点，为墨方放下第 1 颗墨子。');
    assert.equal(await count('#game-board .legal-dot-place'), 36);
    assert.match(await text('#toast'), /双人对坐/);
  });

  for (const [x, y, side] of [[1, 1, '墨'], [5, 5, '朱'], [2, 1, '墨'], [4, 5, '朱'], [1, 2, '墨'], [5, 4, '朱']]) {
    await clickPoint(x, y);
    assert.match(await text('#move-log .log-item:last-child'), new RegExp(`${side}\\s*落子\\s*${x},${y}`));
  }
  assert.equal(await text('#turn-title'), '轮到墨方落子');
  assert.equal(await text('#stat-noprog'), '6');

  await check('布局成方：落 (2,2) 后金色成方亮起，盘面进入「行使提子权」，三颗朱子成为可提目标', async () => {
    await clickPoint(2, 2);
    assert.equal(await text('#turn-title'), '成阵得子！');
    assert.equal(await text('#turn-tag'), '行使提子权');
    assert.equal(await hasClass('#turn-panel', 'is-capture'), true);
    assert.match(await text('#turn-hint'), /这一手新成「成方」/);
    assert.match(await text('#turn-hint'), /还可提 1 颗/);
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify([...document.querySelectorAll('#turn-reward .reward-pill')].map(n => n.textContent))")), ['阵型：成方', '可提 1 颗朱子']);
    assert.equal(await count('#game-board .capture-target'), 3);
    assert.equal(await count('#game-board .legal-dot'), 0);
    assert.equal(await count('#game-board .pattern-outline-square'), 1);
    assert.equal(await count('#game-board .pattern-beam'), 0);
    assert.equal(await count('#game-board .capture-ghost'), 0);
    assert.equal(await text('#player-a-count'), '4');
    assert.equal(await text('#player-b-count'), '3', '棋子在盘仍是 3 颗朱子，等待玩家选择提哪一颗');
    assert.equal(await text('#stat-used-a'), '1');
    assert.equal(await text('#stat-used-b'), '0');
    assert.equal(await text('#stat-noprog'), '0');
    assert.equal(await count('#move-log .log-item'), 7);
    assert.match(await text('#move-log .log-item:last-child'), /墨\s*落子\s*2,2\s*成方 · 得 1 次/);
    assert.equal(await text('#phase-pill'), '布局 · 第 8 手');
  });

  await check('提子权必须点对方：点自己的子被拒绝并提示，不移除任何棋子', async () => {
    await clickPoint(1, 1);
    assert.match(await text('#toast'), /请点选带红橙色虚圈/);
    assert.equal(await count('#game-board .stone'), 7);
    assert.equal(await text('#player-a-count'), '4');
    assert.equal(await text('#turn-title'), '成阵得子！');
    assert.equal(await count('#move-log .log-item'), 7);
  });

  await check('点选朱子 (5,5)：移除目标、留下虚线提子位置，行棋记补上「提」，轮到朱方', async () => {
    await clickPoint(5, 5);
    assert.equal(await text('#player-a-count'), '4');
    assert.equal(await text('#player-b-count'), '2');
    assert.equal(await count('#game-board .stone'), 6);
    assert.equal(await count('#game-board .capture-target'), 0);
    assert.equal(await count('#game-board .capture-ghost'), 1);
    assert.equal(await hasClass('#turn-panel', 'is-capture'), false);
    assert.equal(await text('#turn-title'), '轮到朱方落子');
    assert.equal(await text('#turn-tag'), '朱方回合');
    assert.equal(await text('#stat-captured-a'), '1');
    assert.equal(await text('#stat-captured-b'), '0');
    assert.equal(await text('#stat-used-a'), '1');
    assert.equal(await text('#stat-noprog'), '0', '有阵型得分的这一手把和棋计时清零');
    assert.equal(await count('#move-log .log-item'), 7);
    assert.match(await text('#move-log .log-item:last-child'), /墨\s*落子\s*2,2\s*成方 · 得 1 次\s*提\s*朱5,5/);
    assert.equal(await text('#turn-hint'), '轮到朱方。点击任意发光空点，为朱方放下第 4 颗朱子。');
    assert.equal(await count('#game-board .legal-dot-place'), 30);
  });

  await check('悔棋在提子完成后把整手撤回：恢复成方前的轮次，得分记录、阵型登记与目标圈一并回滚', async () => {
    await click('#btn-undo');
    assert.equal(await text('#turn-title'), '轮到墨方落子');
    assert.equal(await text('#player-a-count'), '3');
    assert.equal(await text('#player-b-count'), '3');
    assert.equal(await count('#game-board .stone'), 6);
    assert.equal(await count('#game-board .capture-target'), 0);
    assert.equal(await count('#game-board .capture-ghost'), 0);
    assert.equal(await count('#game-board .pattern-outline-square'), 0);
    assert.equal(await count('#game-board .legal-dot-place'), 30);
    assert.equal(await count('#move-log .log-item'), 6);
    assert.doesNotMatch(await text('#move-log .log-item:last-child'), /成方/);
    assert.equal(await text('#stat-captured-a'), '0');
    assert.equal(await text('#stat-used-a'), '0');
  });

  await check('新开一局彻底重置：回到空盘，历史、提子、阵型记录清零', async () => {
    await click('#btn-new');
    assert.equal(await activeMode(), 'local');
    assert.equal(await text('#player-a-count'), '0');
    assert.equal(await text('#player-b-count'), '0');
    assert.equal(await count('#game-board .stone'), 0);
    assert.equal(await count('#game-board .legal-dot-place'), 36);
    assert.equal(await count('#move-log .log-item'), 0);
    assert.equal(await disabled('btn-undo'), true);
    assert.equal(await text('#stat-captured-a'), '0');
    assert.equal(await text('#stat-used-a'), '0');
    assert.equal(await text('#turn-title'), '轮到墨方落子');
  });

  await check('满盘且无人成方：36 手交错落子后自动进入「薅码」，双方各选一颗敌子移出', async () => {
    // 国际象棋式染色：a 只占和为偶数的点，b 只占和为奇数的点，互不形成同色 2×2。
    const even = [];
    const odd = [];
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 6; x += 1) ((x + y) % 2 === 0 ? even : odd).push([x, y]);
    }
    for (let i = 0; i < 18; i += 1) {
      await clickPoint(even[i][0], even[i][1]);
      await clickPoint(odd[i][0], odd[i][1]);
    }
    assert.equal(await count('#move-log .log-item'), 36);
    assert.equal(await text('#game-progress'), '已落 36 / 36 子');
    assert.equal(await text('#game-stage-note'), '满盘 · 各薅一子');
    assert.equal(await text('#game-phase-badge'), '薅码让位');
    assert.equal(await hasClass('#game-phase-badge', 'opening'), true);
    assert.equal(await text('#phase-pill'), '薅码 · 朱方选择');
    assert.equal(await text('#turn-title'), '朱方薅码');
    assert.equal(await text('#turn-tag'), '薅码 · 让出空位');
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify([...document.querySelectorAll('#turn-reward .reward-pill')].map(n => n.textContent))")), ['满盘且布局无人成方', '双方各移去对方一颗子']);
    assert.match(await text('#turn-hint'), /请点选一颗带红橙色虚圈的墨子/);
    assert.equal(await count('#game-board .capture-target'), 18);
    assert.equal(await text('#player-a-count'), '18');
    assert.equal(await text('#player-b-count'), '18');
    assert.equal(await text('#stat-noprog'), '0');
    // 朱方移去 (0,0) 的墨子
    await clickPoint(0, 0);
    assert.equal(await text('#player-a-count'), '17');
    assert.equal(await text('#turn-title'), '墨方薅码');
    assert.equal(await text('#phase-pill'), '薅码 · 墨方选择');
    assert.match(await text('#turn-hint'), /朱方已薅去一颗墨子/);
    assert.equal(await count('#game-board .capture-target'), 18);
    assert.equal(await count('#move-log .log-item'), 37);
    assert.match(await text('#move-log .log-item:last-child'), /朱\s*薅码\s*移墨0,0/);
    // 墨方移去 (1,0) 的朱子
    await clickPoint(1, 0);
    assert.equal(await text('#game-phase-badge'), '运子阶段');
    assert.equal(await text('#turn-title'), '轮到朱方运子');
    assert.equal(await text('#turn-tag'), '朱方回合');
    assert.match(await text('#turn-hint'), /进入运子/);
    assert.match(await text('#turn-hint'), /先点选一颗带虚线外圈的己子/);
    assert.equal(await text('#player-a-count'), '17');
    assert.equal(await text('#player-b-count'), '17');
    assert.equal(await text('#stat-captured-a'), '1');
    assert.equal(await text('#stat-captured-b'), '1');
    assert.equal(await count('#move-log .log-item'), 38);
    assert.match(await text('#move-log .log-item:nth-last-child(2)'), /朱\s*薅码\s*移墨0,0/);
    assert.match(await text('#move-log .log-item:last-child'), /墨\s*薅码\s*移朱1,0/);
    assert.equal(await count('#game-board .stone'), 34);
    assert.equal(await count('#game-board .capture-ghost'), 1, '最后一颗被薅走的朱子位置用虚圈标出');
    assert.equal(await count('#game-board .legal-dot-move'), 0);
    assert.ok((await count('#game-board .selectable-ring')) >= 1, '运子阶段应标出可移动的朱子');
    assert.equal(await count('#game-board .legal-dot-place'), 0);
  });

  await check('运子交互：先选己子出现走位光点，斜走被拒绝；直线到相邻空点后记入行棋记', async () => {
    const selectable = await count('#game-board .selectable-ring');
    await clickPoint(0, 1);
    assert.equal(await count('#game-board .selected-ring'), 1);
    assert.equal(await count('#game-board .legal-dot-move'), 1);
    assert.equal(await count('#game-board .selectable-ring'), 0);
    assert.match(await text('#turn-hint'), /已选中 \(0,1\)/);
    // (1,0) 与 (0,1) 斜对角，不是合法相邻直步
    await clickPoint(1, 0);
    assert.match(await text('#toast'), /只能沿直线走到上下左右相邻的空点/);
    assert.equal(await count('#move-log .log-item'), 38);
    assert.equal(await count('#game-board .selected-ring'), 1);
    await clickPoint(0, 0);
    assert.equal(await count('#game-board .selected-ring'), 0);
    assert.equal(await count('#game-board .legal-dot-move'), 0);
    assert.equal(await text('#player-a-count'), '17');
    assert.equal(await text('#player-b-count'), '17');
    assert.equal(await count('#move-log .log-item'), 39);
    assert.match(await text('#move-log .log-item:last-child'), /朱\s*运子\s*0,1→0,0/);
    assert.equal(await text('#turn-title'), '轮到墨方运子');
    assert.equal(await count('#game-board .capture-ghost'), 0);
    assert.ok(await count('#game-board .move-trace') >= 1);
    assert.ok(selectable >= 1);
  });

  await check('复制棋谱：写入剪贴板的是可读文本，包含模式、薅码与运子记录', async () => {
    await realClick('#btn-copy');
    await waitUntil(async () => (await hasClass('#btn-copy', 'is-copied')) || /不允许/.test(await text('#toast') ?? ''), { timeout: 1500, label: '复制按钮反馈' });
    assert.equal(await hasClass('#btn-copy', 'is-copied'), true, '无头 Chrome 应允许复制');
    const copied = await evaluate('navigator.clipboard.readText()');
    assert.match(copied, /六洲棋谱室 · 对弈记/);
    assert.match(copied, /模式：双人对坐/);
    assert.match(copied, /朱\(b\) 薅码：移去对方 墨方 \(0,0\)/);
    assert.match(copied, /墨\(a\) 薅码：移去对方 朱方 \(1,0\)/);
    assert.match(copied, /朱\(b\) 运子 \(0,1\)→\(0,0\)/);
  });

  await check('悔棋（运子步）：退回朱方选子前的局面，保留此前 38 步记录', async () => {
    await click('#btn-undo');
    assert.equal(await count('#move-log .log-item'), 38);
    assert.equal(await text('#turn-title'), '轮到朱方运子');
    assert.equal(await count('#game-board .selected-ring'), 0);
    assert.ok((await count('#game-board .selectable-ring')) >= 1);
  });

  await check('难度的切换只影响电脑档位，不改变当前对局；切回人机后名称、棋力同步', async () => {
    await click('[data-mode="ai"]');
    assert.equal(await activeMode(), 'ai');
    assert.equal(await count('#game-board .stone'), 0);
    await click('[data-level="normal"]');
    assert.equal(await activeLevel(), 'normal');
    assert.match(await text('#player-b-role'), /稳健/);
    assert.match(await text('#toast'), /稳健/);
    await click('[data-level="hard"]');
    assert.equal(await activeLevel(), 'hard');
    assert.match(await text('#player-b-role'), /老练/);
    await click('[data-level="easy"]');
    assert.equal(await activeLevel(), 'easy');
    assert.equal(await evaluate("document.getElementById('level-switch').classList.contains('is-hidden')"), false);
  });

  await check('认输需要二次确认；确认后终局卡出现；看看终局、再来一局正常', async () => {
    await click('#btn-resign');
    assert.equal(await hasClass('#btn-resign', 'is-confirming'), true);
    assert.equal(await hidden('#result-overlay'), true);
    assert.match(await text('#toast'), /再点一次/);
    await click('#btn-resign');
    assert.equal(await hidden('#result-overlay'), false);
    assert.equal(await text('#result-title'), '这局电脑赢了。');
    assert.equal(await text('#result-desc'), '对方认输，朱方获胜。');
    assert.equal(await text('#turn-title'), '这局电脑赢了。');
    assert.equal(await text('#turn-tag'), '对局终了');
    assert.equal(await hasClass('#turn-panel', 'is-over'), true);
    assert.equal(await disabled('btn-resign'), true);
    assert.equal(await disabled('btn-undo'), true, '还没走过任何一手时没有可悔的棋');
    await click('#result-close');
    assert.equal(await hidden('#result-overlay'), true);
    assert.equal(await text('#turn-title'), '这局电脑赢了。');
    await click('#result-again');
    assert.equal(await hidden('#result-overlay'), true);
    assert.equal(await text('#turn-title'), '轮到你落子');
    assert.equal(await count('#game-board .stone'), 0);
    assert.equal(await text('#turn-tag'), '你的回合');
  });

  await check('在界面里完整走完一局双人对弈：从布局、运子、连提直到终局，每一步与规则引擎一致', async () => {
    await click('[data-mode="local"]');
    await click('#btn-new');
    const rng = rngFactory(2);
    let shadow = createGame();
    let guard = 0;
    let inspectedBonus = false;
    while (!shadow.result && guard < 400) {
      guard += 1;
      const action = chooseAiAction(shadow, 'normal', { rng });
      assert.ok(action);
      if (action.type === 'place') {
        await clickPoint(action.x, action.y);
        shadow = applyPlacement(shadow, action.x, action.y);
      } else if (action.type === 'move') {
        await clickPoint(action.from.x, action.from.y);
        if (shadow.turn === 'b' && shadow.phase === 'move') {
          assert.equal(await count('#game-board .selected-ring'), 1, '选择己子后应有选中圈');
          assert.ok((await count('#game-board .legal-dot-move')) >= 1, '选中后可走位置应有光点');
        }
        await clickPoint(action.to.x, action.to.y);
        shadow = applyMove(shadow, action.from, action.to);
      } else {
        await clickPoint(action.x, action.y);
        shadow = applyCapture(shadow, action.x, action.y);
      }
      await checkDomMatches(shadow, `第 ${shadow.log.length} 步`);
      assert.equal(await hidden('#result-overlay'), !(shadow.result && !shadow.pending), '终局时结果卡应可见');
      if (shadow.pending?.kind === 'capture') {
        const victim = shadow.pending.side === 'a' ? 'b' : 'a';
        assert.equal(await count('#game-board .capture-target'), stoneCounts(shadow)[victim], '所有敌子都可被选为提子目标');
        assert.equal(await text('#turn-title'), '成阵得子！');
      }
      if (shadow.pending && shadow.pending.kind === 'capture' && shadow.pending.total >= 2 && !inspectedBonus) {
        inspectedBonus = true;
        const entry = getLastEntry(shadow);
        assert.ok(entry.reward >= 2);
        assert.ok(entry.scored.length >= 1);
        if (wantScreenshots) {
          await evaluate('window.scrollTo(0, 0)');
          await sleep(280);
          await screenshot('14-play-turn-bonus.png');
        }
      }
    }
    assert.ok(shadow.result, '整局应自然终局');
    assert.equal(shadow.log.length, 47, '与测试用 AI 推演一致，共 47 手');
    assert.deepEqual(shadow.result, { winner: 'b', reason: 'stones' });
    assert.equal(inspectedBonus, true, '对局中应出现一次至少得 2 次提子权的运子');
    assert.equal(await hidden('#result-overlay'), false);
    assert.equal(await text('#result-title'), '朱方获胜。');
    assert.match(await text('#result-desc'), /朱方把对手提到只剩 3 颗子，获胜/);
    assert.equal(await text('#turn-title'), '朱方获胜。');
    assert.equal(await text('#turn-tag'), '对局终了');
    assert.equal(await hasClass('#player-b', 'is-winner'), true);
    assert.equal(await hasClass('#player-b', 'is-active'), false);
    assert.equal(await text('#player-a-count'), String(stoneCounts(shadow).a));
    assert.equal(await text('#player-b-count'), String(stoneCounts(shadow).b));
    assert.equal(await count('#move-log .log-item'), 47);
    assert.equal(await disabled('btn-resign'), true);
    if (wantScreenshots) {
      await evaluate('window.scrollTo(0, 0)');
      await sleep(320);
      await screenshot('15-play-result.png');
    }
  });

  await check('桌面 1280 宽度无页面级横向溢出，浏览器控制台全程无错误', async () => {
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true);
    assert.deepEqual(browserErrors, []);
  });

  if (wantScreenshots) {
    console.log('\n对弈台预览图…');
    await click('#btn-new');
    await click('[data-mode="ai"]');
    await click('[data-level="easy"]');
    await setViewport(1440, 1000);
    await evaluate('window.scrollTo(0, 0)');
    await sleep(2550);
    await screenshot('13-play-desktop-initial.png');
    // 真实开一手，等电脑也应一手，作为对局进行中的桌面截图。
    await clickPoint(2, 2);
    await waitUntil(async () => (await count('#move-log .log-item')) === 2 && !(await hasClass('#turn-panel', 'is-thinking')), { timeout: 3000, label: '截图用电脑应手' });
    await evaluate('window.scrollTo(0, 0)');
    await sleep(420);
    await screenshot('16-play-vs-ai.png');

    // 手机：保留同一盘已开局的棋，在 390 宽检查布局。
    await setViewport(390, 844, { dpr: 2, mobile: true });
    await sleep(480);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, '对弈台手机宽度出现页面级横向溢出');
    await evaluate('window.scrollTo(0, 0)');
    await sleep(250);
    await screenshot('17-play-mobile.png');
    await evaluate("window.scrollTo(0, Math.max(0, document.getElementById('playbook').getBoundingClientRect().top + window.scrollY - 66))");
    await sleep(250);
    await screenshot('18-play-mobile-rules.png');
    await setViewport(820, 1100);
    await sleep(260);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, '对弈台平板 820 宽度出现页面级横向溢出');
    console.log('  ✓ 对弈台 390 手机宽度无页面级横向溢出');
    console.log('  ✓ 对弈台 820 平板宽度无页面级横向溢出');
  }

  console.log(`\n对弈台全部通过：${passed} 组真实浏览器检查。`);
} catch (error) {
  console.error('\n对弈台冒烟测试失败：', error);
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
