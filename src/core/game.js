/**
 * 六洲棋 · 谱室可玩版规则引擎
 *
 * 民间六洲棋各地说法不一，程序不能假装只有一套“官方规则”。
 * 这套引擎采用一套明确、可测试、适合第一版对弈的简化口径：
 *
 * 1. 6×6 棋盘，每方 18 子；a（墨）先落子，双方轮流在空点落子。
 * 2. 双方各完成 18 次落子后进入运子；按本仓库棋谱的手记顺序，由 b（朱）先运子。
 * 3. 运子每次把自己一颗子移到上下左右相邻的空点。
 * 4. 落子或运子后，观察穿过这颗新子 / 刚到达之子的阵型：
 *      - 成方（2×2 小方格）：得 1 次提子；
 *      - 横、竖、斜的连续三连或四连：得 1 次；
 *      - 连续五连：得 2 次；
 *      - 连续六连：得 3 次。
 *    按本仓库五局手记的实际表现：布局阶段只结算「成方」，
 *    三连及以上的“线”只在运子阶段结算。同一手只取最高分值，不叠加。
 * 5. 每一种具体阵型（固定的格子集合）对每一方只结算一次；
 *    拆散后原样重组不再得分，避免反复摆动同一阵型刷提子。
 * 6. 提子权必须立刻行使：依次点选对方棋子移除；提满或对手已无力再战为止。
 *    本可玩版不设“成型敌子受保护”的限制，任何敌子都可以被选中。
 * 7. 双方都完成 18 次落子后，对方盘面只剩 3 颗或更少时判己方胜。
 *    布局阶段即使盘面暂时被打空也不算输——手里还有没落下的子。
 * 8. 连续 60 个单步没有任何新阵型得分，判和棋；双方都无子可动也判和棋。
 *    一方无子可动但另一方仍可走时，前者跳过该回合。
 *
 * 这些约定写进了游戏内规则卡与 docs/GAME_RULES.md。若将来确认了更具体的地方口径，
 * 只需要替换本文件的结算 / 胜负部分，界面与 AI 无需推倒重来。
 */

import { countStones, createBoard, findPatterns, otherSide, SIZE } from './parser.js';

export const STONES_PER_SIDE = 18;
export const WIN_THRESHOLD = 3;
export const NO_PROGRESS_LIMIT = 60;
export const LINE_REWARDS = Object.freeze({ 3: 1, 4: 1, 5: 2, 6: 3 });
export const SIDE_LABELS = Object.freeze({
  a: { stone: '墨子', color: '墨', player: '墨方' },
  b: { stone: '朱子', color: '朱', player: '朱方' },
});
const NUMERALS = ['零', '一', '二', '三', '四', '五', '六'];

export class GameError extends Error {
  constructor(message, code = 'INVALID') {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

export function createGame() {
  return {
    board: createBoard(),
    turn: 'a',
    phase: 'place',
    placed: { a: 0, b: 0 },
    capturedBy: { a: 0, b: 0 },
    used: { a: new Set(), b: new Set() },
    pending: null,
    result: null,
    noProgress: 0,
    skipped: null,
    notice: null,
    log: [],
  };
}

function cloneScored(pattern) {
  return {
    ...pattern,
    origin: pattern.origin ? { ...pattern.origin } : undefined,
    points: pattern.points ? pattern.points.map((point) => ({ ...point })) : undefined,
  };
}

export function cloneGame(state) {
  return {
    board: state.board.map((row) => row.slice()),
    turn: state.turn,
    phase: state.phase,
    placed: { ...state.placed },
    capturedBy: { ...state.capturedBy },
    used: {
      a: new Set(state.used.a),
      b: new Set(state.used.b),
    },
    pending: state.pending ? { ...state.pending } : null,
    result: state.result ? { ...state.result } : null,
    noProgress: state.noProgress,
    skipped: state.skipped,
    notice: state.notice,
    log: state.log.map((entry) => ({
      ...entry,
      from: entry.from ? { ...entry.from } : undefined,
      to: { ...entry.to },
      scored: entry.scored.map(cloneScored),
      captures: entry.captures.map((capture) => ({ ...capture })),
    })),
  };
}

export function isOver(state) {
  return state.result !== null;
}

export function getLastEntry(state) {
  return state.log.length ? state.log[state.log.length - 1] : null;
}

export function stoneCounts(state) {
  return countStones(state.board);
}

/**
 * 找出穿过 (x,y) 上这颗 side 子的全部阵型中，该方尚未结算过的那些。
 * 返回的每个阵型都带 reward、key 与可用于界面高亮的几何信息。
 */
export function scoreForNewPatterns(board, side, x, y, usedSet, { includeLines = true } = {}) {
  if (board[y]?.[x] !== side) return [];
  const shapes = findPatterns(board, side, x, y);
  const fresh = [];

  for (const square of shapes.squares) {
    const key = `square:${square.origin.x},${square.origin.y}`;
    if (usedSet.has(key)) continue;
    fresh.push({
      key,
      type: 'square',
      label: '成方',
      reward: 1,
      origin: { ...square.origin },
      corners: square.corners.map((point) => ({ ...point })),
    });
  }

  // 按本仓库五局手记的实际表现：布局阶段只有成方带走敌子，
  // 三连、四连、六连等“线”的提子都发生在运子阶段。
  if (!includeLines) return fresh;

  for (const line of shapes.lines) {
    const path = line.points.map((point) => `${point.x},${point.y}`).join('|');
    const key = `line:${line.code}:${path}`;
    if (usedSet.has(key)) continue;
    fresh.push({
      key,
      type: 'line',
      code: line.code,
      label: `${line.label}${NUMERALS[line.length]}连`,
      reward: LINE_REWARDS[line.length],
      length: line.length,
      points: line.points.map((point) => ({ ...point })),
    });
  }

  return fresh;
}

function inBounds(x, y) {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < SIZE && y >= 0 && y < SIZE;
}

function hasAnyLegalMove(board, side) {
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (board[y][x] !== side) continue;
      if (x > 0 && board[y][x - 1] === null) return true;
      if (x < SIZE - 1 && board[y][x + 1] === null) return true;
      if (y > 0 && board[y - 1][x] === null) return true;
      if (y < SIZE - 1 && board[y + 1][x] === null) return true;
    }
  }
  return false;
}

export function hasLegalMove(state, side = state.turn) {
  return hasAnyLegalMove(state.board, side);
}

function assignMoveTurn(state, candidate) {
  const other = otherSide(candidate);
  const candidateCanMove = hasAnyLegalMove(state.board, candidate);
  const otherCanMove = hasAnyLegalMove(state.board, other);
  if (!candidateCanMove && !otherCanMove) {
    state.result = { winner: 'draw', reason: 'blocked' };
    state.skipped = null;
    state.turn = candidate;
    state.notice = '双方都没有可以移动的棋子，本局和棋。';
    return state;
  }
  if (!candidateCanMove) {
    state.turn = other;
    state.skipped = candidate;
    state.notice = `${SIDE_LABELS[candidate].player}没有可以移动的棋子，跳过这一回合。`;
    return state;
  }
  state.turn = candidate;
  state.skipped = null;
  return state;
}

function finishTurn(state) {
  const entry = getLastEntry(state);
  const actor = entry.side;

  if (state.phase === 'place' && state.placed.a >= STONES_PER_SIDE && state.placed.b >= STONES_PER_SIDE) {
    // 布局阶段即使一方盘面暂时被打空，手里也还有未落的子，不算输。
    // 只有双方都完成了 18 次落子，才按盘面剩余子数检查“三子以下”。
    const finalCounts = countStones(state.board);
    if (finalCounts.a <= WIN_THRESHOLD || finalCounts.b <= WIN_THRESHOLD) {
      let winner = actor;
      if (finalCounts.a <= WIN_THRESHOLD && finalCounts.b <= WIN_THRESHOLD) {
        winner = finalCounts.a === finalCounts.b ? 'draw' : (finalCounts.a > finalCounts.b ? 'a' : 'b');
      } else {
        winner = finalCounts.a <= WIN_THRESHOLD ? 'b' : 'a';
      }
      state.result = winner === 'draw' ? { winner: 'draw', reason: 'stones' } : { winner, reason: 'stones' };
      state.noProgress = 0;
      state.notice = null;
      return state;
    }
    // 双方都没有在布局阶段拿到任何提子权时，36 个点会被完全填满。
    // 民间做法是「薅码」：双方各移去对方一颗子，空出运子的位置。
    if (!state.board.some((row) => row.includes(null))) {
      state.noProgress = 0;
      state.turn = 'b';
      state.pending = { kind: 'opening', side: 'b', remaining: 1, total: 1 };
      state.notice = '棋盘已满且布局无人成方提子：按薅码约定，双方各移去对方一颗子让出空位。由朱方先选。';
      return state;
    }
    state.phase = 'move';
    state.noProgress = 0;
    state.notice = '双方十八子已落定，进入运子；按手记次序，后手朱方先行。';
    return assignMoveTurn(state, 'b');
  }

  if (state.noProgress >= NO_PROGRESS_LIMIT) {
    state.result = { winner: 'draw', reason: 'no-progress' };
    state.skipped = null;
    state.notice = `连续 ${NO_PROGRESS_LIMIT} 个单步没有新的阵型得分，本局和棋。`;
    return state;
  }

  if (state.phase === 'place') {
    state.turn = otherSide(actor);
    state.skipped = null;
    return state;
  }
  return assignMoveTurn(state, otherSide(actor));
}

function afterAction(state) {
  const entry = getLastEntry(state);
  if (entry.reward > 0) {
    state.noProgress = 0;
    // 布局阶段对手手里可能还有没落下的子，盘上暂时没有足够敌子可提：
    // 能提多少提多少，提完仍有余额也不再欠着。
    const available = countStones(state.board)[otherSide(entry.side)];
    const actual = Math.min(entry.reward, available);
    if (actual > 0) {
      state.pending = { kind: 'capture', side: entry.side, remaining: actual, total: actual };
      return state;
    }
    return finishTurn(state);
  }
  state.noProgress += 1;
  return finishTurn(state);
}

export function canPlace(state, x, y) {
  return !state.result && !state.pending && state.phase === 'place' && inBounds(x, y) && state.board[y][x] === null;
}

export function applyPlacement(state, x, y) {
  if (state.result) throw new GameError('本局已经结束。');
  if (state.pending) throw new GameError('请先完成提子。');
  if (state.phase !== 'place') throw new GameError('已经进入运子阶段，不能再落新子。');
  if (!inBounds(x, y)) throw new GameError('坐标超出棋盘。');
  if (state.board[y][x] !== null) throw new GameError('这个点已经有棋子了。');

  const next = cloneGame(state);
  const side = next.turn;
  next.board[y][x] = side;
  next.placed[side] += 1;
  next.notice = null;
  next.skipped = null;

  const scored = scoreForNewPatterns(next.board, side, x, y, next.used[side], { includeLines: false });
  for (const pattern of scored) next.used[side].add(pattern.key);
  const reward = scored.reduce((best, pattern) => Math.max(best, pattern.reward), 0);
  next.log.push({
    ply: next.log.length + 1,
    side,
    kind: 'place',
    phase: 'place',
    to: { x, y },
    scored,
    reward,
    captures: [],
  });
  return afterAction(next);
}

export function getLegalMovesFrom(state, from) {
  if (state.result || state.pending || state.phase !== 'move') return [];
  if (!from || !inBounds(from.x, from.y)) return [];
  const side = state.turn;
  if (state.board[from.y][from.x] !== side) return [];
  const moves = [];
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = from.x + dx;
    const y = from.y + dy;
    if (inBounds(x, y) && state.board[y][x] === null) moves.push({ from: { x: from.x, y: from.y }, to: { x, y } });
  }
  return moves;
}

export function getLegalMoves(state, side = state.turn) {
  if (state.result || state.pending || state.phase !== 'move' || side !== state.turn) return [];
  const moves = [];
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (state.board[y][x] !== side) continue;
      moves.push(...getLegalMovesFrom(state, { x, y }));
    }
  }
  return moves;
}

export function applyMove(state, from, to) {
  if (state.result) throw new GameError('本局已经结束。');
  if (state.pending) throw new GameError('请先完成提子。');
  if (state.phase !== 'move') throw new GameError('布局还没有结束。');
  if (!inBounds(from?.x, from?.y) || !inBounds(to?.x, to?.y)) throw new GameError('坐标超出棋盘。');
  const side = state.turn;
  if (state.board[from.y][from.x] !== side) throw new GameError('只能移动自己的棋子。');
  if (state.board[to.y][to.x] !== null) throw new GameError('只能移动到空点。');
  if (Math.abs(from.x - to.x) + Math.abs(from.y - to.y) !== 1) throw new GameError('每次只能沿直线移动到相邻点。');

  const next = cloneGame(state);
  next.board[from.y][from.x] = null;
  next.board[to.y][to.x] = side;
  next.notice = null;
  next.skipped = null;

  const scored = scoreForNewPatterns(next.board, side, to.x, to.y, next.used[side]);
  for (const pattern of scored) next.used[side].add(pattern.key);
  const reward = scored.reduce((best, pattern) => Math.max(best, pattern.reward), 0);
  next.log.push({
    ply: next.log.length + 1,
    side,
    kind: 'move',
    phase: 'move',
    from: { ...from },
    to: { ...to },
    scored,
    reward,
    captures: [],
  });
  return afterAction(next);
}

export function getCaptureTargets(state) {
  if (!state.pending) return [];
  const victim = otherSide(state.pending.side);
  const targets = [];
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (state.board[y][x] === victim) targets.push({ x, y });
    }
  }
  return targets;
}

export function applyCapture(state, x, y) {
  if (state.result) throw new GameError('本局已经结束。');
  if (!state.pending) throw new GameError('现在没有需要行使的提子权。');
  if (state.pending.kind === 'opening') return applyOpeningRemoval(state, x, y);
  if (!inBounds(x, y)) throw new GameError('坐标超出棋盘。');
  const side = state.pending.side;
  const victim = otherSide(side);
  if (state.board[y][x] !== victim) throw new GameError('只能提掉对方的棋子。');

  const next = cloneGame(state);
  const entry = getLastEntry(next);
  next.board[y][x] = null;
  next.capturedBy[side] += 1;
  entry.captures.push({ x, y, color: victim });
  next.pending.remaining -= 1;

  const bothPlaced = next.placed.a >= STONES_PER_SIDE && next.placed.b >= STONES_PER_SIDE;
  if ((next.phase === 'move' || bothPlaced) && countStones(next.board)[victim] <= WIN_THRESHOLD) {
    next.pending = null;
    next.result = { winner: side, reason: 'stones' };
    next.turn = side;
    next.skipped = null;
    next.notice = null;
    return next;
  }
  if (next.pending.remaining <= 0 || countStones(next.board)[victim] === 0) {
    next.pending = null;
    return finishTurn(next);
  }
  return next;
}

/**
 * 「薅码」：满盘且布局阶段没有任何提子时，由 b 先、a 后各移去对方一颗子。
 * 和成阵提子不同，这一步不来自阵型得分；两次移除各记一条 opening 行棋记。
 */
function applyOpeningRemoval(state, x, y) {
  if (!inBounds(x, y)) throw new GameError('坐标超出棋盘。');
  const side = state.pending.side;
  const victim = otherSide(side);
  if (state.board[y][x] !== victim) throw new GameError('薅码只能移去对方的棋子。');
  const next = cloneGame(state);
  next.board[y][x] = null;
  next.capturedBy[side] += 1;
  next.log.push({
    ply: next.log.length + 1,
    side,
    kind: 'opening',
    phase: 'place',
    opening: true,
    to: { x, y },
    scored: [],
    reward: 0,
    captures: [{ x, y, color: victim }],
  });
  if (side === 'b') {
    next.pending = { kind: 'opening', side: 'a', remaining: 1, total: 1 };
    next.turn = 'a';
    next.notice = `${SIDE_LABELS.b.player}已薅去一颗${SIDE_LABELS.a.stone}，空出一个点。轮到${SIDE_LABELS.a.player}移去一颗${SIDE_LABELS.b.stone}。`;
    return next;
  }
  next.pending = null;
  next.phase = 'move';
  next.noProgress = 0;
  next.notice = '双方各薅去对方一颗子，空出了走位；进入运子，按手记次序朱方先行。';
  return assignMoveTurn(next, 'b');
}

export function resign(state, side = state.turn) {
  if (state.result) return state;
  const next = cloneGame(state);
  next.result = { winner: otherSide(side), reason: 'resign' };
  next.pending = null;
  next.skipped = null;
  next.turn = side;
  next.notice = `${SIDE_LABELS[side].player}认输，${SIDE_LABELS[otherSide(side)].player}胜。`;
  return next;
}

/**
 * 当前结果的简短中文描述。
 */
export function describeResult(state) {
  if (!state.result) return '';
  const { winner, reason } = state.result;
  if (winner === 'draw') {
    if (reason === 'blocked') return '双方都无子可动，和棋。';
    if (reason === 'stones') return '双方同时只剩三子以下，和棋。';
    return `连续 ${NO_PROGRESS_LIMIT} 个单步没有新阵型得分，和棋。`;
  }
  const winnerName = SIDE_LABELS[winner].player;
  if (reason === 'resign') return `对方认输，${winnerName}获胜。`;
  if (reason === 'stones') return `${winnerName}把对手提到只剩 3 颗子，获胜！`;
  return `${winnerName}获胜。`;
}
