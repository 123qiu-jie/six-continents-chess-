import { describeStep, parseRecord } from './core/parser.js';
import { paintBoard } from './ui/board.js';

const $ = (id) => document.getElementById(id);
const PLAY_INTERVAL_MS = 900;

const state = {
  matches: [],
  matchIndex: 0,
  cursor: 0,
  playing: false,
  timer: null,
  rawRows: [],
  moveButtons: [],
};

const dom = {};

function cacheDom() {
  const ids = [
    'record-list', 'sample-banner', 'current-number', 'current-group', 'current-title', 'phase-badge', 'turn-dots',
    'replay-board', 'board-side-note', 'hero-board', 'hero-board-card', 'ply-current', 'ply-total', 'ply-range',
    'btn-first', 'btn-prev', 'btn-play', 'btn-next', 'btn-last', 'jump-boundary', 'move-list', 'step-phase',
    'step-side', 'step-headline', 'step-desc', 'pattern-block', 'step-patterns', 'capture-block', 'step-captures',
    'notes-block', 'step-notes', 'warning-block', 'step-warnings', 'notation-block', 'step-notation', 'stones-total',
    'count-a', 'count-b', 'ratio-a', 'ratio-b', 'count-empty', 'count-captured', 'raw-count', 'raw-lines',
    'stat-records', 'stat-steps', 'stat-captures', 'stat-standard', 'stat-disputed',
  ];
  for (const id of ids) dom[id] = $(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function coord(point) {
  return `(${point.x},${point.y})`;
}

function currentMatch() {
  return state.matches[state.matchIndex];
}

async function boot() {
  cacheDom();
  const response = await fetch('./data/records.json');
  if (!response.ok) throw new Error(`records.json 读取失败：${response.status}`);
  const archive = await response.json();
  state.matches = archive.matches.map((match) => ({ ...match, parsed: parseRecord(match.raw) }));

  renderHero();
  buildRecordCards();
  bindControls();
  selectMatch(0, { initial: true });
}

/* ───────────────────────────── Hero ───────────────────────────── */

function renderHero() {
  const totalSteps = state.matches.reduce((sum, m) => sum + m.parsed.stats.totalSteps, 0);
  const totalCaptures = state.matches.reduce((sum, m) => sum + m.parsed.stats.capturesTotal, 0);
  const standard = state.matches.filter((m) => m.group === 'standard').length;
  const disputed = state.matches.filter((m) => m.group === 'disputed').length;
  dom['stat-records'].textContent = pad2(state.matches.length);
  dom['stat-steps'].textContent = totalSteps;
  dom['stat-captures'].textContent = totalCaptures;
  dom['stat-standard'].textContent = standard;
  dom['stat-disputed'].textContent = disputed;

  // 首屏用 p1 布局刚结束的盘面：密而不挤，也正好是“铺满≠36子”的例证。
  const p1 = state.matches.find((m) => m.id === 'p1').parsed;
  const cursor = p1.phaseBoundary;
  paintBoard(dom['hero-board'], {
    board: p1.timeline[cursor].board,
    lastStep: p1.steps[cursor - 1],
    prefix: 'hero',
  });
}

/* ───────────────────────────── Record cards ───────────────────────────── */

function buildRecordCards() {
  dom['record-list'].replaceChildren();
  state.matches.forEach((match, index) => {
    const button = el('button', 'record-card');
    button.type = 'button';
    button.dataset.matchId = match.id;
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', `打开 ${match.title}，${match.group === 'standard' ? '规范样本' : '存疑样本'}，共 ${match.parsed.stats.totalSteps} 步`);

    const top = el('span', 'record-top');
    top.append(el('span', 'record-no', pad2(index + 1)));
    const tag = el('span', `record-tag ${match.group}`);
    tag.append(el('i'), document.createTextNode(match.group === 'standard' ? '规范样本' : '存疑样本'));
    top.append(tag);

    const meta = el('span', 'record-meta');
    meta.append(el('b', '', match.parsed.stats.totalSteps), document.createTextNode('步'), el('i'), document.createTextNode('谱载提子'), el('b', '', match.parsed.stats.capturesTotal), document.createTextNode('颗'));

    button.append(top, el('span', 'record-title', match.title), el('span', 'record-file', match.file), meta);
    button.addEventListener('click', () => selectMatch(index));
    dom['record-list'].append(button);
  });
}

/* ───────────────────────────── Match selection ───────────────────────────── */

function selectMatch(index, { initial = false } = {}) {
  pause();
  state.matchIndex = index;
  const match = currentMatch();
  // 初次打开先展示布局完成的那一刻，让读者一眼看到盘面；之后可随时回到空盘重播。
  state.cursor = match.parsed.phaseBoundary;

  document.querySelectorAll('.record-card').forEach((card) => {
    const active = card.dataset.matchId === match.id;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-pressed', String(active));
  });

  dom['current-number'].textContent = pad2(index + 1);
  dom['current-group'].textContent = match.group === 'standard' ? '第一组 · 规范样本' : '第二组 · 作者存疑';
  dom['current-title'].textContent = match.title;
  dom['sample-banner'].className = `sample-banner ${match.group}`;
  dom['sample-banner'].innerHTML = match.group === 'standard'
    ? '<span><b>规范样本 · 第一组</b>　按前 3 局的记法可以完整回放：轮流、走位与提子颜色均无异常。具体的吃子资格仍以原作者认可的规则为准。</span>'
    : '<span><b>争议样本 · 作者原话</b>　「另一个人，可能是玩法不一样或者不懂规则」。这里完整保留原稿批注；遇到轮流或补记疑点时右侧会提醒，它不是标准规则判例。</span>';

  buildRawPanel(match);
  buildMoveList(match);

  const total = match.parsed.stats.totalSteps;
  dom['ply-range'].max = String(total);
  dom['ply-total'].textContent = String(total);
  dom['jump-boundary'].textContent = `布局结束 · 第 ${match.parsed.phaseBoundary} 步`;
  if (!initial) {
    const activeCard = dom['record-list'].querySelector('.is-active');
    if (activeCard && activeCard.scrollIntoView) {
      // 手机上的横向卡片带：只做就近横向滚动，不改变页面纵向位置。
      const list = dom['record-list'];
      const cardRect = activeCard.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      if (cardRect.left < listRect.left || cardRect.right > listRect.right) {
        list.scrollBy({ left: cardRect.left - listRect.left - 20, behavior: 'smooth' });
      }
    }
  }
  renderCursor({ timelineAnimate: false });
}

function buildRawPanel(match) {
  dom['raw-lines'].replaceChildren();
  state.rawRows = [];
  const lines = match.parsed.rawLines;
  const visibleCount = lines.length - (lines.length > 1 && lines.at(-1) === '' ? 1 : 0);
  dom['raw-count'].textContent = `共 ${visibleCount} 行`;
  lines.forEach((text, index) => {
    const row = el('div', 'raw-row');
    const trimmed = text.trim();
    if (trimmed === '移动' || trimmed.includes('铺满')) row.classList.add('is-marker');
    row.dataset.line = String(index + 1);
    row.append(el('span', 'raw-no', String(index + 1)), el('span', 'raw-text', text.length ? text : '\u00a0'));
    dom['raw-lines'].append(row);
    state.rawRows.push(row);
  });
  dom['raw-lines'].scrollTop = 0;
}

function buildMoveList(match) {
  dom['move-list'].replaceChildren();
  state.moveButtons = [];
  const { steps, phaseBoundary } = match.parsed;
  for (const step of steps) {
    if (step.phase === 'move' && step.ply === phaseBoundary + 1) {
      const separator = el('span', 'move-separator', '运子');
      separator.setAttribute('aria-hidden', 'true');
      dom['move-list'].append(separator);
    }
    const label = step.kind === 'place'
      ? `${step.side} ${step.to.x},${step.to.y}`
      : `${step.side} ${step.from.x},${step.from.y}→${step.to.x},${step.to.y}`;
    const button = el('button', 'move-chip');
    button.type = 'button';
    button.dataset.ply = String(step.ply);
    button.setAttribute('aria-label', `第 ${step.ply} 步：${label}${step.captures.length ? `，谱载提子 ${step.captures.length} 颗` : ''}`);
    button.append(
      el('span', 'chip-no', pad2(step.ply)),
      el('i', `chip-dot side-${step.side}`),
      el('span', 'chip-label', label),
    );
    if (step.captures.length > 0) {
      button.append(el('span', 'chip-cap', `×${step.captures.length}`));
    }
    button.addEventListener('click', () => setCursor(step.ply, { fromUser: true }));
    dom['move-list'].append(button);
    state.moveButtons.push(button);
  }
  dom['move-list'].scrollLeft = 0;
}

/* ───────────────────────────── Cursor rendering ───────────────────────────── */

function renderCursor({ timelineAnimate = true } = {}) {
  const match = currentMatch();
  const result = match.parsed;
  const total = result.stats.totalSteps;
  const cursor = state.cursor;
  const step = cursor > 0 ? result.steps[cursor - 1] : null;
  const snapshot = result.timeline[cursor];

  // ── board
  paintBoard(dom['replay-board'], {
    board: snapshot.board,
    lastStep: step,
    prefix: 'replay',
  });
  if (!step) {
    const hint = el('div', 'empty-board-hint');
    hint.innerHTML = '<span>空盘</span><small>a 方先行 · 按下播放开始</small>';
    dom['replay-board'].append(hint);
    dom['replay-board'].setAttribute('aria-label', `${match.title}：空棋盘，尚未落子`);
  } else {
    dom['replay-board'].setAttribute('aria-label', `${match.title}，第 ${cursor} 步，${step.side} 方${step.kind === 'place' ? '落子' : '运子'}，盘面 a 方 ${snapshot.counts.a} 子，b 方 ${snapshot.counts.b} 子`);
  }

  // ── phase badge & turn dots
  let phaseText = '空盘';
  let phaseClass = 'start';
  if (step) {
    if (cursor === result.phaseBoundary) {
      phaseText = '布局结束';
      phaseClass = 'place';
    } else if (step.phase === 'place') {
      phaseText = '布局阶段';
      phaseClass = 'place';
    } else {
      phaseText = '运子阶段';
      phaseClass = 'move';
    }
  }
  dom['phase-badge'].textContent = phaseText;
  dom['phase-badge'].className = `phase-badge ${phaseClass}`;
  dom['turn-dots'].innerHTML = `<i class="side-a${step?.side === 'a' ? ' is-on' : ''}"></i><i class="side-b${step?.side === 'b' ? ' is-on' : ''}"></i>`;

  // ── transport
  dom['ply-current'].textContent = String(cursor);
  dom['ply-range'].value = String(cursor);
  dom['ply-range'].style.setProperty('--progress', `${total ? (cursor / total) * 100 : 0}%`);
  dom['ply-range'].setAttribute('aria-valuetext', cursor === 0 ? '空盘，第 0 步' : `第 ${cursor} 步，共 ${total} 步`);
  dom['btn-first'].disabled = cursor === 0;
  dom['btn-prev'].disabled = cursor === 0;
  dom['btn-next'].disabled = cursor >= total;
  dom['btn-last'].disabled = cursor >= total;
  dom['btn-play'].classList.toggle('is-playing', state.playing);
  dom['btn-play'].setAttribute('aria-label', state.playing ? '暂停自动播放' : '自动播放');
  dom['btn-play'].setAttribute('aria-pressed', String(state.playing));

  renderStep(step, result);
  renderCounts(snapshot);
  renderActiveMove(step, timelineAnimate);
  renderRawHighlight(step);
}

function summarizePatterns(labels) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

function renderStep(step, result) {
  if (!step) {
    dom['step-phase'].textContent = '初始盘面';
    dom['step-side'].textContent = '·';
    dom['step-side'].className = 'side-chip is-empty';
    dom['step-headline'].textContent = '空盘待落子';
    dom['step-desc'].textContent = 'a 方先行。按下播放键，或使用键盘方向键 →，从第一颗石子开始回放这一局。';
    dom['pattern-block'].hidden = true;
    dom['capture-block'].hidden = true;
    dom['notes-block'].hidden = true;
    dom['warning-block'].hidden = true;
    dom['notation-block'].hidden = true;
    dom['step-notation'].textContent = '';
    return;
  }

  dom['step-phase'].textContent = step.phase === 'place'
    ? (step.ply === result.phaseBoundary ? '布局完成' : '布局阶段')
    : '运子阶段';
  dom['step-side'].textContent = step.side;
  dom['step-side'].className = `side-chip side-${step.side}`;
  if (step.kind === 'place') {
    dom['step-headline'].innerHTML = `落子 <span class="coord">${step.to.x},${step.to.y}</span>`;
  } else {
    dom['step-headline'].innerHTML = `运子 <span class="coord">${step.from.x},${step.from.y}</span><span class="arrow">→</span><span class="coord">${step.to.x},${step.to.y}</span>`;
  }
  dom['step-desc'].textContent = describeStep(step);

  // 阵型观察
  dom['pattern-block'].hidden = false;
  dom['step-patterns'].replaceChildren();
  const patterns = summarizePatterns(step.patternLabels);
  if (patterns.length === 0) {
    dom['step-patterns'].append(el('span', 'pattern-tag is-none', '没有新成方或三连以上'));
  } else {
    for (const { label, count } of patterns) {
      const tag = el('span', `pattern-tag ${label === '成方' ? 'is-square' : 'is-line'}`);
      tag.append(document.createTextNode(label));
      if (count > 1) tag.append(el('small', '', `×${count}`));
      dom['step-patterns'].append(tag);
    }
  }

  // 谱载提子
  dom['capture-block'].hidden = step.captures.length === 0;
  dom['step-captures'].replaceChildren();
  if (step.captures.length > 0) {
    for (const capture of step.captures) {
      const chip = el('span', 'capture-chip');
      const removed = capture.removedColor;
      chip.append(el('i', removed ? `removed-${removed}` : 'removed-unknown'));
      chip.append(document.createTextNode(`${removed ?? '?'} · (${capture.x},${capture.y})`));
      chip.append(el('small', '', `原谱第 ${capture.line} 行${capture.late ? ' · 补记' : ''}`));
      dom['step-captures'].append(chip);
    }
  }

  // 原稿批注与回放提醒
  dom['notes-block'].hidden = step.notes.length === 0;
  dom['step-notes'].replaceChildren();
  for (const note of step.notes) dom['step-notes'].append(el('div', 'note-item', note));

  dom['warning-block'].hidden = step.warnings.length === 0;
  dom['step-warnings'].replaceChildren();
  for (const warning of step.warnings) dom['step-warnings'].append(el('div', 'warning-item', warning));

  dom['notation-block'].hidden = false;
  dom['step-notation'].textContent = step.notation;
}

function renderCounts(snapshot) {
  const { a, b } = snapshot.counts;
  const total = a + b;
  const captured = snapshot.capturesSoFar.a + snapshot.capturesSoFar.b;
  dom['count-a'].textContent = String(a);
  dom['count-b'].textContent = String(b);
  dom['stones-total'].textContent = `共 ${total} 子`;
  dom['count-empty'].textContent = `空位 ${36 - total}`;
  dom['count-captured'].textContent = `谱载已提 ${captured} 颗`;
  dom['ratio-a'].style.width = `${(a / 36) * 100}%`;
  dom['ratio-b'].style.width = `${(b / 36) * 100}%`;
}

function renderActiveMove(step, animate) {
  for (const button of state.moveButtons) {
    const active = step && Number(button.dataset.ply) === step.ply;
    button.classList.toggle('is-active', active);
    if (active) {
      button.setAttribute('aria-current', 'step');
      const list = dom['move-list'];
      const buttonRect = button.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const target = list.scrollLeft + (buttonRect.left - listRect.left) - (list.clientWidth - button.offsetWidth) / 2;
      list.scrollTo({ left: Math.max(0, target), behavior: animate ? 'smooth' : 'auto' });
    } else {
      button.removeAttribute('aria-current');
    }
  }
}

function renderRawHighlight(step) {
  const lines = new Set(step ? step.sourceLines : []);
  let firstActive = null;
  for (const row of state.rawRows) {
    const active = lines.has(Number(row.dataset.line));
    row.classList.toggle('is-active', active);
    if (active && !firstActive) firstActive = row;
  }
  const panel = dom['raw-lines'];
  if (!firstActive) {
    panel.scrollTop = 0;
    return;
  }
  const rowRect = firstActive.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const rowTopInPanel = rowRect.top - panelRect.top + panel.scrollTop;
  const wanted = rowTopInPanel - Math.max(12, panel.clientHeight * 0.3);
  panel.scrollTop = Math.max(0, wanted);
}

/* ───────────────────────────── Controls & playback ───────────────────────────── */

function setCursor(value, { fromUser = false } = {}) {
  const total = currentMatch().parsed.stats.totalSteps;
  const next = Math.max(0, Math.min(total, Number(value) || 0));
  if (fromUser) pause();
  if (next === state.cursor && !fromUser) return;
  state.cursor = next;
  renderCursor();
}

function stepBy(delta) {
  setCursor(state.cursor + delta, { fromUser: true });
}

function togglePlay() {
  if (state.playing) {
    pause();
    return;
  }
  const total = currentMatch().parsed.stats.totalSteps;
  if (state.cursor >= total) {
    state.cursor = 0;
    renderCursor();
  }
  state.playing = true;
  renderCursor();
  state.timer = window.setInterval(() => {
    const max = currentMatch().parsed.stats.totalSteps;
    if (state.cursor >= max) {
      pause();
      return;
    }
    state.cursor += 1;
    renderCursor();
    if (state.cursor >= max) pause();
  }, PLAY_INTERVAL_MS);
}

function pause() {
  if (state.timer !== null) {
    window.clearInterval(state.timer);
    state.timer = null;
  }
  if (state.playing) {
    state.playing = false;
    if (dom['btn-play']) {
      dom['btn-play'].classList.remove('is-playing');
      dom['btn-play'].setAttribute('aria-label', '自动播放');
      dom['btn-play'].setAttribute('aria-pressed', 'false');
    }
  }
}

function bindControls() {
  dom['btn-first'].addEventListener('click', () => setCursor(0, { fromUser: true }));
  dom['btn-prev'].addEventListener('click', () => stepBy(-1));
  dom['btn-next'].addEventListener('click', () => stepBy(1));
  dom['btn-last'].addEventListener('click', () => setCursor(currentMatch().parsed.stats.totalSteps, { fromUser: true }));
  dom['btn-play'].addEventListener('click', togglePlay);
  dom['jump-boundary'].addEventListener('click', () => setCursor(currentMatch().parsed.phaseBoundary, { fromUser: true }));
  dom['ply-range'].addEventListener('input', (event) => setCursor(Number(event.target.value), { fromUser: true }));

  document.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if (target?.closest?.('a, button, summary')) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepBy(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepBy(-1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setCursor(0, { fromUser: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      setCursor(currentMatch().parsed.stats.totalSteps, { fromUser: true });
    } else if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      togglePlay();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
  });
}

boot().catch((error) => {
  console.error(error);
  const main = document.querySelector('main');
  if (main) {
    const notice = el('div', 'boot-error', '棋谱读取失败。请通过本地服务器打开（npm start），并刷新页面。');
    notice.style.cssText = 'max-width:900px;margin:40px auto;padding:20px;border:1px solid #c54d34;border-radius:12px;background:#fff3e8;color:#7c2d1c;text-align:center';
    main.prepend(notice);
  }
});
