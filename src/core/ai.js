/**
 * 可玩版的电脑棋手：不依赖外部服务，纯本地启发式。
 *
 * - 入门：看到眼前能成阵、能提子就走，防守较松，会在几个好手里随机挑一个；
 * - 稳健：兼顾子力、自己的下一步阵型机会，以及对手的下一步威胁；
 * - 老练：更重视防守与局面质量，几乎总是选择当前评分最高的一手。
 *
 * 它不会声称自己“算尽六洲棋”。六洲棋完整规则仍有争议，这里只针对本项目的可玩规则。
 */

import {
  GameError,
  applyCapture,
  applyMove,
  applyPlacement,
  getCaptureTargets,
  getLegalMoves,
  scoreForNewPatterns,
  stoneCounts,
} from './game.js';
import { otherSide } from './parser.js';

export const AI_LEVELS = Object.freeze({
  easy: { label: '入门', blurb: '看得到眼前阵型，偶尔会漏掉防守。' },
  normal: { label: '稳健', blurb: '既会抢阵型，也会留意对手的下一步。' },
  hard: { label: '老练', blurb: '更重视防守与局面，选点更克制。' },
});

const WEIGHTS = {
  easy: { material: 100, offense: 6, offenseCount: 0.5, defense: 2.5, defenseCount: 0.2, mobility: 0.15, topK: 5 },
  normal: { material: 122, offense: 17, offenseCount: 2.2, defense: 23, defenseCount: 3.2, mobility: 0.55, topK: 2 },
  hard: { material: 142, offense: 20, offenseCount: 2.6, defense: 33, defenseCount: 4.4, mobility: 0.8, topK: 1 },
};

function inBounds(x, y) {
  return x >= 0 && x < 6 && y >= 0 && y < 6;
}

function maxReward(patterns) {
  return patterns.reduce((best, pattern) => Math.max(best, pattern.reward), 0);
}

/**
 * 站在 side 的立场，扫描“如果现在让我在这一盘上下一步”的所有立即得分机会。
 * 只用来评估局面，不修改真实状态。
 */
export function scanImmediateOpportunities(state, side) {
  const { board, used } = state;
  let total = 0;
  let count = 0;
  let best = 0;
  const sideUsed = used[side];

  if (state.phase === 'place') {
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 6; x += 1) {
        if (board[y][x] !== null) continue;
        board[y][x] = side;
        const reward = maxReward(scoreForNewPatterns(board, side, x, y, sideUsed, { includeLines: false }));
        board[y][x] = null;
        if (reward > 0) {
          total += reward;
          count += 1;
          if (reward > best) best = reward;
        }
      }
    }
    return { total, count, best };
  }

  for (let y = 0; y < 6; y += 1) {
    for (let x = 0; x < 6; x += 1) {
      if (board[y][x] !== side) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const tx = x + dx;
        const ty = y + dy;
        if (!inBounds(tx, ty) || board[ty][tx] !== null) continue;
        board[y][x] = null;
        board[ty][tx] = side;
        const reward = maxReward(scoreForNewPatterns(board, side, tx, ty, sideUsed));
        board[ty][tx] = null;
        board[y][x] = side;
        if (reward > 0) {
          total += reward;
          count += 1;
          if (reward > best) best = reward;
        }
      }
    }
  }
  return { total, count, best };
}

function mobility(board, side) {
  let moves = 0;
  for (let y = 0; y < 6; y += 1) {
    for (let x = 0; x < 6; x += 1) {
      if (board[y][x] !== side) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (inBounds(nx, ny) && board[ny][nx] === null) moves += 1;
      }
    }
  }
  return moves;
}

/**
 * 从 perspective 方视角给一个局面打分；仅用于比较，不是胜率。
 */
export function evaluatePosition(state, perspective, level = 'normal') {
  const weights = WEIGHTS[level] ?? WEIGHTS.normal;
  if (state.result) {
    if (state.result.winner === 'draw') return 0;
    return state.result.winner === perspective ? 100000 : -100000;
  }
  const opponent = otherSide(perspective);
  const counts = stoneCounts(state);
  let score = (counts[perspective] - counts[opponent]) * weights.material;

  const own = scanImmediateOpportunities(state, perspective);
  const foe = scanImmediateOpportunities(state, opponent);
  score += own.total * weights.offense + own.count * weights.offenseCount;
  score -= foe.total * weights.defense + foe.count * weights.defenseCount;

  if (state.phase === 'move') {
    score += (mobility(state.board, perspective) - mobility(state.board, opponent)) * weights.mobility;
  }
  return score;
}

function applyAction(state, action) {
  if (action.type === 'place') return applyPlacement(state, action.x, action.y);
  if (action.type === 'move') return applyMove(state, action.from, action.to);
  if (action.type === 'capture') return applyCapture(state, action.x, action.y);
  throw new GameError(`未知操作：${action.type}`);
}

export function listAiActions(state) {
  if (state.result) return [];
  if (state.pending) return getCaptureTargets(state).map(({ x, y }) => ({ type: 'capture', x, y }));
  if (state.phase === 'place') {
    const actions = [];
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 6; x += 1) {
        if (state.board[y][x] === null) actions.push({ type: 'place', x, y });
      }
    }
    return actions;
  }
  return getLegalMoves(state).map(({ from, to }) => ({ type: 'move', from, to }));
}

function pickByRank(scored, level, rng) {
  const topK = Math.min(WEIGHTS[level]?.topK ?? 1, scored.length);
  if (topK <= 1) return scored[0];
  // 给同一档里的好棋一点变化；入门档更容易走到第 2–5 名。
  return scored[Math.floor(rng() * topK)];
}

function simulatePendingCaptures(state, side, level, rng) {
  let current = state;
  let guard = 0;
  while (current.pending && !current.result && guard < 10) {
    guard += 1;
    // 薅码时双方各移对方一颗；若模拟到对手移子，按“对手会挑最伤我的那颗”处理。
    const adversaryChoosing = current.pending.kind === 'opening' && current.pending.side !== side;
    const choices = [];
    for (const target of getCaptureTargets(current)) {
      const after = applyCapture(current, target.x, target.y);
      const value = evaluatePosition(after, side, level);
      choices.push({ action: { type: 'capture', x: target.x, y: target.y }, after, value });
    }
    choices.sort((a, b) => (adversaryChoosing ? a.value - b.value : b.value - a.value));
    // 模拟时不让“入门”的随机性把整手评估搅乱：用较低档的确定性选择。
    const pick = adversaryChoosing || level === 'easy' ? choices[0] : pickByRank(choices, level, rng);
    current = pick.after;
  }
  return current;
}

/**
 * 为当前行动方选择一步。实际对局每次只返回一个原子操作：
 * 落子 / 移动 / 提掉某一颗子。提子权未行使完时再次调用即可。
 */
export function chooseAiAction(state, level = 'normal', { rng = Math.random } = {}) {
  if (state.result) return null;
  const weights = WEIGHTS[level] ?? WEIGHTS.normal;
  const side = state.pending ? state.pending.side : state.turn;
  const actions = listAiActions(state);
  if (actions.length === 0) return null;

  if (state.pending) {
    const scored = [];
    for (const action of actions) {
      const after = applyCapture(state, action.x, action.y);
      let value = evaluatePosition(after, side, level);
      // 多颗提子权还没行使完时，把后续收益也粗算进来。
      if (after.pending && !after.result) {
        const resolved = simulatePendingCaptures(after, side, level, rng);
        value = evaluatePosition(resolved, side, level);
      }
      scored.push({ action, value: value + rng() * 0.001 });
    }
    scored.sort((a, b) => b.value - a.value);
    return pickByRank(scored, level, rng).action;
  }

  const scored = [];
  for (const action of actions) {
    const after = applyAction(state, action);
    const resolved = after.pending ? simulatePendingCaptures(after, side, level, rng) : after;
    // 对“稳健 / 老练”，顺便看对手下一手最直接的阵型收益；不改动真实盘面。
    let value = evaluatePosition(resolved, side, level);
    if (level !== 'easy' && !resolved.result) {
      const opponent = otherSide(side);
      const foeThreat = scanImmediateOpportunities(resolved, opponent);
      value -= foeThreat.total * (level === 'hard' ? 2.2 : 0.8);
    }
    // 奖励立刻得子的走法：避免 AI 明明能成阵却为了“潜力”放过眼前机会。
    if (action.type === 'place' && resolved.capturedBy[side] > state.capturedBy[side]) {
      value += weights.offense * 0.6;
    }
    scored.push({ action, value: value + rng() * 0.001 });
  }
  scored.sort((a, b) => b.value - a.value);
  return pickByRank(scored, level, rng).action;
}

/** 把 AI 返回的原子操作直接应用到局面（供测试与自动对弈使用）。 */
export function applyAiAction(state, action) {
  return applyAction(state, action);
}
