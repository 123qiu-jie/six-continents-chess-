import { AI_LEVELS, applyAiAction, chooseAiAction } from './core/ai.js';
import {
  SIDE_LABELS,
  applyCapture,
  applyMove,
  applyPlacement,
  cloneGame,
  createGame,
  describeResult,
  getCaptureTargets,
  getLastEntry,
  getLegalMoves,
  getLegalMovesFrom,
  resign,
  stoneCounts,
} from './core/game.js';
import { otherSide } from './core/parser.js';
import { GEOMETRY, paintBoard } from './ui/board.js';

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const THINK_DELAY = { easy: 560, normal: 640, hard: 740 };
const CAPTURE_DELAY = 360;

const app = {
  mode: 'ai',
  level: 'easy',
  humanSide: 'a',
  state: createGame(),
  history: [],
  selected: null,
  aiTimer: null,
  aiThinking: false,
  resultDismissed: false,
  resignArmed: false,
  resignTimer: null,
  toastTimer: null,
  copyTimer: null,
};

const dom = {};

function cacheDom() {
  const ids = [
    'level-switch', 'btn-new', 'player-a', 'player-b', 'player-a-name', 'player-b-name', 'player-a-chip',
    'player-b-chip', 'player-a-role', 'player-b-role', 'player-a-count', 'player-b-count', 'game-phase-badge',
    'game-progress', 'game-stage-note', 'game-board', 'result-overlay', 'result-seal', 'result-title',
    'result-desc', 'result-again', 'result-close', 'turn-panel', 'turn-tag', 'turn-chip', 'turn-title', 'turn-hint',
    'turn-reward', 'phase-pill', 'phase-step-place', 'phase-step-move', 'stat-captured-a', 'stat-captured-b',
    'stat-used-a', 'stat-used-b', 'stat-noprog', 'btn-undo', 'btn-resign', 'btn-copy', 'log-count', 'move-log',
    'toast',
  ];
  for (const id of ids) dom[id] = $(id);
}

function boot() {
  cacheDom();
  app.copyButtonHtml = dom['btn-copy'].innerHTML;
  bindToolbar();
  bindBoard();
  bindGameActions();
  render();
}

function aiSide() {
  return otherSide(app.humanSide);
}

function humanMayAct(side) {
  return app.mode === 'local' || side === app.humanSide;
}

function aiShouldAct() {
  if (app.mode !== 'ai' || app.state.result) return false;
  if (app.state.pending) return app.state.pending.side === aiSide();
  return app.state.turn === aiSide();
}

function cancelAi() {
  if (app.aiTimer !== null) {
    window.clearTimeout(app.aiTimer);
    app.aiTimer = null;
  }
  app.aiThinking = false;
}

function sideLabel(side, short = false) {
  if (short) return side === 'a' ? '墨' : '朱';
  return SIDE_LABELS[side].player;
}

function pointName(point) {
  return `(${point.x},${point.y})`;
}

/* ───────────────────────────── Toast ───────────────────────────── */

function showToast(message, duration = 2300) {
  if (app.toastTimer !== null) window.clearTimeout(app.toastTimer);
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  // 先让浏览器看到 display，再加入过渡类。
  window.requestAnimationFrame(() => {
    dom.toast.classList.add('is-visible');
  });
  app.toastTimer = window.setTimeout(() => {
    dom.toast.classList.remove('is-visible');
    app.toastTimer = window.setTimeout(() => {
      dom.toast.hidden = true;
      app.toastTimer = null;
    }, 260);
  }, duration);
}

/* ───────────────────────────── Toolbar & controls ───────────────────────────── */

function bindToolbar() {
  document.querySelectorAll('[data-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      if (app.mode === button.dataset.mode) return;
      app.mode = button.dataset.mode;
      startNewGame(false);
      showToast(app.mode === 'ai' ? '人机对弈：你执墨子先落子。' : '双人对坐：墨方先手，朱方后手。');
    });
  });
  document.querySelectorAll('[data-level]').forEach((button) => {
    button.addEventListener('click', () => {
      if (app.level === button.dataset.level) return;
      app.level = button.dataset.level;
      render();
      showToast(`电脑棋力已切换为「${AI_LEVELS[app.level].label}」。`);
    });
  });
  dom['btn-new'].addEventListener('click', () => {
    startNewGame(false);
    showToast(app.mode === 'ai' ? `新的一局：你执墨先行，电脑「${AI_LEVELS[app.level].label}」执朱。` : '新的一局：墨方先手，朱方后手。');
  });
  dom['result-again'].addEventListener('click', () => {
    startNewGame(false);
  });
}

function startNewGame(silent = true) {
  cancelAi();
  resetResign();
  app.state = createGame();
  app.history = [];
  app.selected = null;
  app.resultDismissed = false;
  app.aiThinking = false;
  render();
  syncAi();
  if (!silent) dom['result-overlay'].hidden = true;
}

function resetResign() {
  if (app.resignTimer !== null) {
    window.clearTimeout(app.resignTimer);
    app.resignTimer = null;
  }
  app.resignArmed = false;
}

function bindGameActions() {
  dom['btn-undo'].addEventListener('click', undo);
  dom['btn-resign'].addEventListener('click', handleResign);
  dom['btn-copy'].addEventListener('click', copyNotation);
  dom['result-close'].addEventListener('click', () => {
    app.resultDismissed = true;
    dom['result-overlay'].hidden = true;
  });
  document.addEventListener('visibilitychange', () => {
    // 页面切到后台时不急；回来后重新安排尚未执行的电脑回合。
    if (!document.hidden && app.mode === 'ai' && !app.state.result && app.aiTimer === null) {
      if (aiShouldAct()) {
        app.aiThinking = false;
        syncAi(260);
      }
    }
  });
}

/* ───────────────────────────── AI scheduling ───────────────────────────── */

function syncAi(delay = null) {
  if (!aiShouldAct()) {
    const hadState = app.aiTimer !== null || app.aiThinking;
    cancelAi();
    if (hadState) render();
    return;
  }
  if (app.aiTimer !== null) window.clearTimeout(app.aiTimer);
  app.aiThinking = true;
  render();
  const wait = delay ?? (app.state.pending ? CAPTURE_DELAY : THINK_DELAY[app.level] ?? 640);
  app.aiTimer = window.setTimeout(runAiStep, wait);
}

function runAiStep() {
  app.aiTimer = null;
  if (!aiShouldAct()) {
    app.aiThinking = false;
    render();
    return;
  }
  let next;
  try {
    const action = chooseAiAction(app.state, app.level, { rng: Math.random });
    if (!action) throw new Error('电脑没有找到可用的一手');
    next = applyAiAction(app.state, action);
  } catch (error) {
    console.error(error);
    app.aiThinking = false;
    render();
    showToast('电脑这一步没有算出来，请悔棋或新开一局。');
    return;
  }
  resetResign();
  app.state = next;
  app.selected = null;
  app.resultDismissed = false;
  app.aiThinking = aiShouldAct();
  render();
  syncAi();
}

/* ───────────────────────────── Human actions ───────────────────────────── */

function beginTag(point) {
  return point ? `(${point.x},${point.y})` : '';
}

function makeHumanAction(action) {
  const current = app.state;
  if (current.result || current.pending) return;
  const actor = current.turn;
  if (!humanMayAct(actor)) return;
  let next;
  try {
    if (action.type === 'place') next = applyPlacement(current, action.x, action.y);
    else if (action.type === 'move') next = applyMove(current, action.from, action.to);
    else return;
  } catch (error) {
    if (error instanceof Error) showToast(error.message);
    return;
  }
  resetResign();
  app.history.push(cloneGame(current));
  app.state = next;
  app.selected = null;
  app.resultDismissed = false;
  render();
  syncAi();
}

function makeHumanCapture(x, y) {
  const current = app.state;
  if (!current.pending) return;
  if (!humanMayAct(current.pending.side)) return;
  let next;
  try {
    next = applyCapture(current, x, y);
  } catch (error) {
    if (error instanceof Error) showToast(error.message);
    return;
  }
  resetResign();
  app.state = next;
  app.selected = null;
  if (next.result) app.resultDismissed = false;
  render();
  syncAi();
}

function undo() {
  if (app.history.length === 0) {
    showToast('还没有可以撤回的一手。');
    return;
  }
  cancelAi();
  resetResign();
  app.state = app.history.pop();
  app.selected = null;
  app.resultDismissed = false;
  app.aiThinking = false;
  render();
  showToast(app.mode === 'ai' ? '已撤回你上一手（连同电脑的应手）。' : '已撤回上一步。');
  syncAi();
}

function handleResign() {
  const state = app.state;
  if (state.result) return;
  const resigningSide = app.mode === 'ai' ? app.humanSide : state.pending ? state.pending.side : state.turn;
  if (!app.resignArmed) {
    app.resignArmed = true;
    renderControls();
    showToast(`再点一次「认输」，确认由${sideLabel(resigningSide)}认输。`, 2800);
    app.resignTimer = window.setTimeout(() => {
      app.resignArmed = false;
      app.resignTimer = null;
      renderControls();
    }, 2800);
    return;
  }
  resetResign();
  cancelAi();
  app.state = resign(state, resigningSide);
  app.selected = null;
  app.resultDismissed = false;
  app.aiThinking = false;
  render();
}

/* ───────────────────────────── Board input ───────────────────────────── */

function bindBoard() {
  dom['game-board'].addEventListener('click', onBoardClick);
  dom['game-board'].addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && app.selected) {
      app.selected = null;
      render();
    }
  });
}

function eventToPoint(event) {
  const rect = dom['game-board'].getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const px = ((event.clientX - rect.left) / rect.width) * GEOMETRY.VIEW;
  const py = ((event.clientY - rect.top) / rect.height) * GEOMETRY.VIEW;
  const gx = Math.round((px - GEOMETRY.PAD) / GEOMETRY.STEP);
  const gy = 5 - Math.round((py - GEOMETRY.PAD) / GEOMETRY.STEP);
  if (gx < 0 || gx > 5 || gy < 0 || gy > 5) return null;
  const sx = GEOMETRY.PAD + gx * GEOMETRY.STEP;
  const sy = GEOMETRY.PAD + (5 - gy) * GEOMETRY.STEP;
  if (Math.hypot(px - sx, py - sy) > GEOMETRY.STEP * 0.49) return null;
  return { x: gx, y: gy };
}

function onBoardClick(event) {
  const point = eventToPoint(event);
  if (!point) return;
  const state = app.state;
  if (state.result) {
    showToast('本局已经结束，可以点「再来一局」或「悔棋」。');
    return;
  }
  if (state.pending) {
    const actor = state.pending.side;
    if (!humanMayAct(actor)) return;
    const victim = otherSide(actor);
    if (state.board[point.y][point.x] !== victim) {
      showToast(state.pending.kind === 'opening'
        ? `请点选一颗带红橙色虚圈的${SIDE_LABELS[victim].stone}，把它移出棋盘。`
        : `请点选带红橙色虚圈的${SIDE_LABELS[victim].stone}，还可提 ${state.pending.remaining} 颗。`);
      return;
    }
    makeHumanCapture(point.x, point.y);
    return;
  }

  const actor = state.turn;
  if (!humanMayAct(actor)) return;
  const occupant = state.board[point.y][point.x];

  if (state.phase === 'place') {
    if (occupant !== null) {
      showToast(occupant === actor ? '这里已经有你的子了，请选一个发光的空点。' : '这个点已经被对方占了。');
      return;
    }
    makeHumanAction({ type: 'place', x: point.x, y: point.y });
    return;
  }

  // 运子阶段
  if (occupant === actor) {
    if (app.selected && app.selected.x === point.x && app.selected.y === point.y) {
      app.selected = null;
      render();
      return;
    }
    if (getLegalMovesFrom(state, point).length === 0) {
      showToast('这颗子四周都走不了，换一颗己子试试。');
      return;
    }
    app.selected = { x: point.x, y: point.y };
    render();
    return;
  }
  if (occupant !== null) {
    showToast('运子只能走到相邻空点；成阵后才能点选敌子提掉。');
    return;
  }
  if (!app.selected) {
    showToast('先点选一颗带虚线外圈的己方棋子。');
    return;
  }
  const allowed = getLegalMovesFrom(state, app.selected).some((move) => move.to.x === point.x && move.to.y === point.y);
  if (!allowed) {
    showToast('只能沿直线走到上下左右相邻的空点。');
    return;
  }
  makeHumanAction({ type: 'move', from: { ...app.selected }, to: { x: point.x, y: point.y } });
}

/* ───────────────────────────── Rendering ───────────────────────────── */

function render() {
  const state = app.state;
  renderControls();
  renderPlayers(state);
  renderTurn(state);
  renderInfo(state);
  renderLog(state);
  renderBoard(state);
  renderResult(state);
}

function renderControls() {
  document.querySelectorAll('[data-mode]').forEach((button) => {
    const active = button.dataset.mode === app.mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-level]').forEach((button) => {
    const active = button.dataset.level === app.level;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  dom['level-switch'].classList.toggle('is-hidden', app.mode !== 'ai');
  dom['btn-undo'].disabled = app.history.length === 0;
  dom['btn-resign'].disabled = Boolean(app.state.result);
  dom['btn-resign'].classList.toggle('is-confirming', app.resignArmed);
  dom['btn-copy'].disabled = app.state.log.length === 0;
}

function renderPlayers(state) {
  const counts = stoneCounts(state);
  dom['player-a-count'].textContent = String(counts.a);
  dom['player-b-count'].textContent = String(counts.b);

  if (app.mode === 'ai') {
    dom['player-a-name'].textContent = '你';
    dom['player-a-chip'].textContent = '先手';
    dom['player-a-role'].textContent = '墨方 · 执 a · 先手落子';
    dom['player-b-name'].textContent = '电脑';
    dom['player-b-chip'].textContent = '后手';
    dom['player-b-role'].textContent = `朱方 · 执 b · 「${AI_LEVELS[app.level].label}」棋力`;
  } else {
    dom['player-a-name'].textContent = '墨方玩家';
    dom['player-a-chip'].textContent = '先手';
    dom['player-a-role'].textContent = '墨方 · 执 a · 先手落子';
    dom['player-b-name'].textContent = '朱方玩家';
    dom['player-b-chip'].textContent = '后手';
    dom['player-b-role'].textContent = '朱方 · 执 b · 运子先走';
  }

  for (const side of ['a', 'b']) {
    const card = dom[`player-${side}`];
    const active = !state.result && state.turn === side;
    const winner = state.result?.winner === side;
    card.classList.toggle('is-active', active);
    card.classList.toggle('is-winner', winner);
  }
}

function renderTurn(state) {
  const panel = dom['turn-panel'];
  const entry = getLastEntry(state);
  let classes = 'turn-panel';
  let tag = '';
  let chipText = '';
  let chipClass = 'side-chip side-a';
  let title = '';
  let hint = '';
  let rewards = [];

  if (state.result) {
    classes += ' is-over';
    tag = '对局终了';
    const { winner } = state.result;
    if (winner === 'draw') {
      chipText = '和';
      chipClass = 'side-chip is-empty';
      title = '握手言和。';
    } else {
      chipText = winner;
      chipClass = `side-chip side-${winner}`;
      if (app.mode === 'ai') title = winner === app.humanSide ? '你赢了。' : '这局电脑赢了。';
      else title = `${sideLabel(winner)}获胜。`;
    }
    hint = describeResult(state);
    if (app.mode === 'ai' && winner === aiSide()) {
      hint += ' 可以悔棋复盘刚才的选择，或换一档棋力再来一局。';
    } else if (winner === app.humanSide && app.mode === 'ai') {
      hint += ' 好棋。还想再下一盘吗？';
    }
  } else if (state.pending) {
    const { kind, side, remaining, total } = state.pending;
    const victim = otherSide(side);
    classes += ' is-capture';
    chipText = side;
    chipClass = `side-chip side-${side}`;
    if (kind === 'opening') {
      classes += ' is-opening';
      tag = '薅码 · 让出空位';
      rewards = ['满盘且布局无人成方', '双方各移去对方一颗子'];
      if (humanMayAct(side)) {
        title = app.mode === 'ai' ? '轮到你薅码' : `${sideLabel(side)}薅码`;
        hint = `${state.notice ?? ''} 请点选一颗带红橙色虚圈的${SIDE_LABELS[victim].stone}，把它移出棋盘。`;
      } else {
        classes += ' is-thinking';
        title = '电脑正在薅码';
        hint = `${state.notice ?? ''} 电脑会挑一颗${SIDE_LABELS[victim].stone}移出棋盘，让出可走的空位。`;
      }
    } else {
      tag = '行使提子权';
      const bestLabels = [...new Set((entry?.scored ?? []).filter((p) => p.reward === entry.reward).map((p) => p.label))];
      const labelText = bestLabels.length ? bestLabels.join('、') : '新阵型';
      rewards = [`阵型：${labelText}`, `可提 ${total} 颗${SIDE_LABELS[victim].stone}`];
      if (humanMayAct(side)) {
        title = '成阵得子！';
        hint = `这一手新成「${labelText}」。请点选敌方的${SIDE_LABELS[victim].stone}移除，还可提 ${remaining} 颗。`;
      } else {
        classes += ' is-thinking';
        title = '电脑正在提子';
        hint = `电脑成阵「${labelText}」，正在依次选择要提掉的${SIDE_LABELS[victim].stone}。`;
      }
    }
  } else {
    const actor = state.turn;
    const aiTurn = app.mode === 'ai' && actor === aiSide();
    const verb = state.phase === 'place' ? '落子' : '运子';
    chipText = actor;
    chipClass = `side-chip side-${actor}`;
    if (aiTurn) {
      classes += ' is-thinking';
      tag = '电脑回合';
      title = `电脑正在${verb}`;
      hint = state.phase === 'place'
        ? `电脑正在布局，为朱方放下第 ${state.placed.b + 1} 颗子。`
        : '电脑正在寻找可以成阵或阻断你的位置。';
    } else if (app.mode === 'ai') {
      tag = '你的回合';
      title = state.phase === 'place' ? '轮到你落子' : '轮到你运子';
      if (state.phase === 'place') {
        hint = `点击任意发光的空点，落下你的第 ${state.placed[actor] + 1} 颗墨子。`;
      } else if (app.selected) {
        hint = `已选中 ${pointName(app.selected)}。点击周围发光的空位移动，或改选另一颗己子。`;
      } else {
        hint = '先点选一颗带虚线外圈的己方棋子，再点相邻的发光空位。每颗子每次只能走一格。';
      }
    } else {
      tag = `${sideLabel(actor)}回合`;
      title = `轮到${sideLabel(actor)}${verb}`;
      if (state.phase === 'place') {
        hint = `轮到${sideLabel(actor)}。点击任意发光空点，为${sideLabel(actor, true)}方放下第 ${state.placed[actor] + 1} 颗${SIDE_LABELS[actor].stone}。`;
      } else if (app.selected) {
        hint = `${sideLabel(actor)}已选中 ${pointName(app.selected)}。点击发光空位移动，或改选另一颗己子。`;
      } else {
        hint = `轮到${sideLabel(actor)}运子。先点选一颗带虚线外圈的己子，再点相邻的发光空位。`;
      }
    }
    if (state.notice) hint = `${state.notice} ${hint}`;
  }

  panel.className = classes;
  dom['turn-tag'].textContent = tag;
  dom['turn-chip'].textContent = chipText;
  dom['turn-chip'].className = chipClass;
  dom['turn-title'].textContent = title;
  dom['turn-hint'].textContent = hint;
  dom['turn-reward'].replaceChildren();
  if (rewards.length > 0) {
    for (const reward of rewards) dom['turn-reward'].append(el('span', 'reward-pill', reward));
    dom['turn-reward'].hidden = false;
  } else {
    dom['turn-reward'].hidden = true;
  }
}

function renderInfo(state) {
  const counts = stoneCounts(state);
  const moved = state.log.filter((entry) => entry.kind === 'move').length;
  if (state.result) {
    dom['game-phase-badge'].textContent = '终局';
    dom['game-phase-badge'].className = 'game-phase-badge over';
    dom['game-progress'].textContent = `共 ${state.log.length} 手`;
    dom['game-stage-note'].textContent = '对局终局';
    dom['phase-pill'].textContent = `终局 · ${state.log.length} 手`;
  } else if (state.pending?.kind === 'opening') {
    dom['game-phase-badge'].textContent = '薅码让位';
    dom['game-phase-badge'].className = 'game-phase-badge opening';
    dom['game-progress'].textContent = `已落 ${state.placed.a + state.placed.b} / 36 子`;
    dom['game-stage-note'].textContent = '满盘 · 各薅一子';
    dom['phase-pill'].textContent = `薅码 · ${sideLabel(state.pending.side)}选择`;
  } else if (state.phase === 'place') {
    dom['game-phase-badge'].textContent = '布局阶段';
    dom['game-phase-badge'].className = 'game-phase-badge place';
    dom['game-progress'].textContent = `已落 ${state.placed.a + state.placed.b} / 36 子`;
    dom['game-stage-note'].textContent = '墨方先行';
    dom['phase-pill'].textContent = `布局 · 第 ${state.log.length + 1} 手`;
  } else {
    dom['game-phase-badge'].textContent = '运子阶段';
    dom['game-phase-badge'].className = 'game-phase-badge move';
    dom['game-progress'].textContent = `盘面 ${counts.a + counts.b} 子 · 已运 ${moved} 步`;
    dom['game-stage-note'].textContent = state.turn === 'b' ? '运子 · 朱方先行' : '运子 · 轮流走子';
    dom['phase-pill'].textContent = `运子 · 第 ${state.log.length + 1} 手`;
  }
  dom['phase-step-place'].className = `phase-step${state.phase === 'place' ? ' is-active' : ' is-past'}`;
  dom['phase-step-move'].className = `phase-step phase-step-move${state.phase === 'move' ? ' is-active' : ''}`;
  dom['stat-captured-a'].textContent = String(state.capturedBy.a);
  dom['stat-captured-b'].textContent = String(state.capturedBy.b);
  dom['stat-used-a'].textContent = String(state.used.a.size);
  dom['stat-used-b'].textContent = String(state.used.b.size);
  dom['stat-noprog'].textContent = String(state.noProgress);
}

function bestLabelsOf(entry) {
  return [...new Set((entry.scored ?? []).filter((pattern) => pattern.reward === entry.reward).map((pattern) => pattern.label))];
}

function renderLog(state) {
  dom['move-log'].replaceChildren();
  if (state.log.length === 0) {
    const empty = el('li', 'log-empty');
    empty.append(el('b', '', '这盘棋还是空白。'), document.createTextNode('第一手落下后，棋谱会自动记在这里，也可以一键复制。'));
    dom['move-log'].append(empty);
    dom['log-count'].textContent = '尚未落子';
    return;
  }
  dom['log-count'].textContent = `${state.log.length} 手${state.phase === 'move' && state.placed.a >= 18 ? ' · 运子' : ''}${state.result ? ' · 终局' : ''}`;
    state.log.forEach((entry, index) => {
    const item = el('li', `log-item log-side-${entry.side}${index === state.log.length - 1 ? ' is-latest' : ''}`);
    const main = el('div', 'log-main');
    if (entry.kind === 'opening') {
      main.append(el('b', '', sideLabel(entry.side, true)), el('span', '', '薅码'), el('code', '', `移${sideLabel(otherSide(entry.side), true)}${entry.to.x},${entry.to.y}`));
    } else {
      main.append(el('b', '', sideLabel(entry.side, true)), el('span', '', entry.kind === 'place' ? '落子' : '运子'));
      main.append(el('code', '', entry.kind === 'place' ? `${entry.to.x},${entry.to.y}` : `${entry.from.x},${entry.from.y}→${entry.to.x},${entry.to.y}`));
    }
    if (entry.reward > 0) {
      const labels = bestLabelsOf(entry);
      const gain = el('span', 'log-gain', `${labels.join('、')} · 得 ${entry.reward} 次`);
      gain.title = entry.scored.map((pattern) => `${pattern.label}（提子权 ${pattern.reward}）`).join('；');
      main.append(gain);
    }
    const body = el('div', 'log-body');
    body.append(main);
    if (entry.captures.length > 0 && entry.kind !== 'opening') {
      const caps = el('div', 'log-caps');
      caps.append(document.createTextNode('提'));
      for (const capture of entry.captures) {
        caps.append(el('span', '', `${sideLabel(capture.color, true)}${capture.x},${capture.y}`));
      }
      body.append(caps);
    }
    item.append(el('span', 'log-no', String(entry.ply).padStart(2, '0')), el('i', `log-dot side-${entry.side}`), body);
    dom['move-log'].append(item);
  });
  dom['move-log'].scrollTop = dom['move-log'].scrollHeight;
}

function renderBoard(state) {
  const entry = getLastEntry(state);
  const actor = state.pending ? state.pending.side : state.turn;
  const controlsActor = !state.result && humanMayAct(actor);
  const userCanPlay = controlsActor && !(app.mode === 'ai' && app.aiThinking);
  const overlay = {
    selected: null,
    legal: [],
    legalMode: null,
    selectable: [],
    captureTargets: [],
    highlightPatterns: entry?.scored ?? [],
  };

  if (state.pending) {
    if (userCanPlay) overlay.captureTargets = getCaptureTargets(state);
  } else if (userCanPlay) {
    if (state.phase === 'place') {
      overlay.legalMode = 'place';
      for (let y = 0; y < 6; y += 1) {
        for (let x = 0; x < 6; x += 1) {
          if (state.board[y][x] === null) overlay.legal.push({ x, y });
        }
      }
    } else if (app.selected) {
      overlay.selected = { ...app.selected };
      overlay.legalMode = 'move';
      overlay.legal = getLegalMovesFrom(state, app.selected).map((move) => move.to);
    } else {
      const seen = new Set();
      for (const move of getLegalMoves(state)) {
        const key = `${move.from.x},${move.from.y}`;
        if (!seen.has(key)) {
          seen.add(key);
          overlay.selectable.push(move.from);
        }
      }
    }
  }

  const lastStep = entry
    ? {
        kind: entry.kind,
        from: entry.from,
        to: entry.to,
        newCaptures: entry.captures.map((capture) => ({ x: capture.x, y: capture.y, color: capture.color })),
      }
    : null;

  paintBoard(dom['game-board'], {
    board: state.board,
    lastStep,
    prefix: 'game',
    animateLatest: false,
    game: overlay,
  });
  dom['game-board'].classList.toggle('is-clickable', overlay.legal.length > 0 || overlay.captureTargets.length > 0 || (userCanPlay && state.phase === 'move' && !state.result && overlay.selectable.length > 0));

  const counts = stoneCounts(state);
  const phaseName = state.result ? '对局终局' : state.phase === 'place' ? '布局阶段' : '运子阶段';
  dom['game-board'].setAttribute(
    'aria-label',
    state.log.length === 0
      ? '六洲棋空棋盘，6乘6，坐标从0到5。墨方先行。'
      : `六洲棋棋盘，${phaseName}，第 ${state.log.length} 手之后。墨方 ${counts.a} 子，朱方 ${counts.b} 子。${state.result ? describeResult(state) : ''}`,
  );
}

function renderResult(state) {
  if (!state.result || app.resultDismissed) {
    dom['result-overlay'].hidden = true;
    return;
  }
  const { winner } = state.result;
  let title;
  let seal;
  let sealClass = 'result-seal';
  if (winner === 'draw') {
    title = '握手言和。';
    seal = '和';
    sealClass += ' is-draw';
  } else if (app.mode === 'ai' && winner !== app.humanSide) {
    title = '这局电脑赢了。';
    seal = '负';
    sealClass += ' is-loss';
  } else if (app.mode === 'ai') {
    title = '你赢了。';
    seal = '胜';
  } else {
    title = `${sideLabel(winner)}获胜。`;
    seal = '胜';
  }
  dom['result-seal'].textContent = seal;
  dom['result-seal'].className = sealClass;
  dom['result-title'].textContent = title;
  dom['result-desc'].textContent = `${describeResult(state)}${app.mode === 'ai' && winner === app.humanSide ? ' 墨方还剩 ' + stoneCounts(state).a + ' 子，朱方 ' + stoneCounts(state).b + ' 子。' : ''}`;
  dom['result-overlay'].hidden = false;
}

/* ───────────────────────────── Copy notation ───────────────────────────── */

function buildNotationText() {
  const state = app.state;
  const lines = ['六洲棋谱室 · 对弈记', '规则：谱室可玩版 v1（简化口径）'];
  if (app.mode === 'ai') lines.push(`模式：人机对弈 · 你执墨先行 · 电脑执朱 · 棋力「${AI_LEVELS[app.level].label}」`);
  else lines.push('模式：双人对坐 · 墨方先手 · 朱方后手');
  lines.push('');
  for (const entry of state.log) {
    const who = entry.side === 'a' ? '墨(a)' : '朱(b)';
    if (entry.kind === 'opening') {
      lines.push(`${String(entry.ply).padStart(2, '0')}. ${who} 薅码：移去对方 ${sideLabel(otherSide(entry.side), true)}方 (${entry.to.x},${entry.to.y})`);
    } else {
      const move = entry.kind === 'place' ? `落子 (${entry.to.x},${entry.to.y})` : `运子 (${entry.from.x},${entry.from.y})→(${entry.to.x},${entry.to.y})`;
      let line = `${String(entry.ply).padStart(2, '0')}. ${who} ${move}`;
      if (entry.reward > 0) line += `  [${entry.scored.map((p) => `${p.label}·${p.reward}次`).join('，')}]`;
      if (entry.captures.length > 0) line += `  提：${entry.captures.map((c) => `${c.color}(${c.x},${c.y})`).join(' ')}`;
      lines.push(line);
    }
  }
  if (state.log.length === 0) lines.push('（尚未落子）');
  if (state.result) {
    lines.push('', `结果：${describeResult(state)}`, `盘面：墨 ${stoneCounts(state).a} 子，朱 ${stoneCounts(state).b} 子`);
  }
  return lines.join('\n');
}

async function writeClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 某些浏览器需要用户授权或只允许安全上下文；退回 execCommand。
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

async function copyNotation() {
  if (app.state.log.length === 0) return;
  const ok = await writeClipboard(buildNotationText());
  if (!ok) {
    showToast('当前浏览器不允许自动复制，可以手动选中行棋记。');
    return;
  }
  if (app.copyTimer !== null) window.clearTimeout(app.copyTimer);
  dom['btn-copy'].classList.add('is-copied');
  dom['btn-copy'].lastChild.textContent = ' 已复制';
  showToast('棋谱已复制到剪贴板，可直接粘贴留存。');
  app.copyTimer = window.setTimeout(() => {
    dom['btn-copy'].classList.remove('is-copied');
    dom['btn-copy'].innerHTML = app.copyButtonHtml;
    app.copyTimer = null;
  }, 1700);
}

boot();
