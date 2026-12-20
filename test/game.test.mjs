import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseAiAction } from '../src/core/ai.js';
import {
  GameError,
  NO_PROGRESS_LIMIT,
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
  scoreForNewPatterns,
  stoneCounts,
} from '../src/core/game.js';

function put(state, side, cells) {
  for (const [x, y] of cells) state.board[y][x] = side;
  return state;
}

function rngFactory(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

test('初始局面：6×6 空盘，墨方先手，布局阶段', () => {
  const state = createGame();
  assert.equal(state.board.length, 6);
  assert.equal(state.board.flat().filter(Boolean).length, 0);
  assert.equal(state.turn, 'a');
  assert.equal(state.phase, 'place');
  assert.deepEqual(state.placed, { a: 0, b: 0 });
  assert.deepEqual(state.capturedBy, { a: 0, b: 0 });
  assert.equal(state.pending, null);
  assert.equal(state.result, null);
  assert.deepEqual(state.log, []);
  assert.equal(state.used.a.size, 0);
  assert.equal(state.used.b.size, 0);
});

test('阵型几何：成方、横竖斜连线的长度与分值', () => {
  // 成方
  let board = Array.from({ length: 6 }, () => Array(6).fill(null));
  put({ board }, 'a', [[1, 1], [2, 1], [1, 2]]);
  board[2][2] = 'a';
  let fresh = scoreForNewPatterns(board, 'a', 2, 2, new Set());
  assert.equal(fresh.filter((p) => p.type === 'square').length, 1);
  assert.equal(fresh.find((p) => p.type === 'square').key, 'square:1,1');
  assert.equal(fresh.find((p) => p.type === 'square').reward, 1);
  // 布局阶段只看成方
  fresh = scoreForNewPatterns(board, 'a', 2, 2, new Set(), { includeLines: false });
  assert.deepEqual(fresh.map((p) => p.label), ['成方']);

  // 横线 3 / 4 / 5 / 6 连的分值与极大连续段
  const expectations = [
    { cells: [[0, 3], [1, 3]], reward: 1, length: 3, label: '横三连' },
    { cells: [[0, 3], [1, 3], [3, 3]], reward: 1, length: 4, label: '横四连' },
    { cells: [[0, 3], [1, 3], [3, 3], [4, 3]], reward: 2, length: 5, label: '横五连' },
    { cells: [[0, 3], [1, 3], [3, 3], [4, 3], [5, 3]], reward: 3, length: 6, label: '横六连' },
  ];
  for (const expected of expectations) {
    board = Array.from({ length: 6 }, () => Array(6).fill(null));
    put({ board }, 'a', [...expected.cells, [2, 3]]);
    fresh = scoreForNewPatterns(board, 'a', 2, 3, new Set());
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].label, expected.label);
    assert.equal(fresh[0].reward, expected.reward);
    assert.equal(fresh[0].length, expected.length);
    assert.deepEqual(fresh[0].points[0], { x: 0, y: 3 });
  }

  // 斜线五连
  board = Array.from({ length: 6 }, () => Array(6).fill(null));
  put({ board }, 'a', [[0, 0], [1, 1], [3, 3], [4, 4]]);
  board[2][2] = 'a';
  fresh = scoreForNewPatterns(board, 'a', 2, 2, new Set());
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].label, '斜五连');
  assert.equal(fresh[0].reward, 2);

  // 同一颗新子同时成方 + 横五连：返回两个阵型，但由规则层只取最高分。
  board = Array.from({ length: 6 }, () => Array(6).fill(null));
  put({ board }, 'a', [[1, 1], [2, 1], [1, 2], [0, 2], [3, 2], [4, 2]]);
  board[2][2] = 'a';
  fresh = scoreForNewPatterns(board, 'a', 2, 2, new Set());
  assert.deepEqual(fresh.map((p) => [p.type, p.reward]).sort(), [['line', 2], ['square', 1]]);
});

test('布局阶段：成方得 1 次提子权，必须选择对方棋子；提完才换手', () => {
  let state = createGame();
  const sequence = [
    ['a', 1, 1], ['b', 4, 4], ['a', 2, 1], ['b', 4, 3], ['a', 1, 2], ['b', 3, 4], ['a', 2, 2],
  ];
  for (const [side, x, y] of sequence) {
    assert.equal(state.turn, side);
    state = applyPlacement(state, x, y);
  }
  const entry = getLastEntry(state);
  assert.equal(entry.side, 'a');
  assert.equal(entry.reward, 1);
  assert.deepEqual(entry.scored.map((p) => p.label), ['成方']);
  assert.deepEqual(state.pending, { kind: 'capture', side: 'a', remaining: 1, total: 1 });
  assert.equal(state.turn, 'a');
  assert.equal(state.used.a.has('square:1,1'), true);
  assert.equal(getCaptureTargets(state).length, 3);
  assert.throws(() => applyPlacement(state, 0, 0), GameError);
  assert.throws(() => applyCapture(state, 2, 2), GameError);
  assert.throws(() => applyCapture(state, 9, 9), GameError);
  const captured = applyCapture(state, 4, 4);
  assert.equal(captured.pending, null);
  assert.equal(captured.turn, 'b');
  assert.equal(captured.board[4][4], null);
  assert.deepEqual(captured.capturedBy, { a: 1, b: 0 });
  assert.deepEqual(getLastEntry(captured).captures, [{ x: 4, y: 4, color: 'b' }]);
  assert.equal(captured.result, null, '布局尚未结束，把对手打到两子也不算输');
  assert.deepEqual(stoneCounts(captured), { a: 4, b: 2 });
  // 每方每种阵型只计一次
  assert.deepEqual(scoreForNewPatterns(captured.board, 'a', 2, 2, captured.used.a, { includeLines: false }), []);
});

test('同一手只取最高分值：成方 + 横五连 = 可提 2 子，不叠加成 3', () => {
  const state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  // 墨子从 (2,3) 运到 (2,2)：同时完成左下角的成方，并把第 2 行连成五颗。
  put(state, 'a', [[1, 1], [2, 1], [1, 2], [0, 2], [3, 2], [4, 2], [2, 3]]);
  put(state, 'b', [[5, 5], [4, 5], [3, 5], [5, 4], [4, 4], [3, 4]]);
  const next = applyMove(state, { x: 2, y: 3 }, { x: 2, y: 2 });
  assert.deepEqual(getLastEntry(next).scored.map((p) => p.label).sort(), ['横五连', '成方'].sort());
  assert.equal(getLastEntry(next).reward, 2);
  assert.equal(next.pending.total, 2);
  assert.equal(next.used.a.size, 2, '两个新阵型都登记为已使用，只是提子权取最高');
  // 用掉一次提子权后仍要再选一颗
  let after = applyCapture(next, 5, 5);
  assert.equal(after.pending.remaining, 1);
  assert.equal(after.turn, 'a');
  after = applyCapture(after, 4, 5);
  assert.equal(after.pending, null);
  assert.equal(after.turn, 'b');
  assert.equal(getLastEntry(after).captures.length, 2);
});

test('提子权不会欠账：对手盘上暂时没有足够棋子时，能提多少提多少', () => {
  const state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  put(state, 'a', [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 1]]);
  put(state, 'b', [[5, 5], [4, 5]]);
  // 墨方移到 (5,0) 形成横六连：名义上得 3 次提子权，但盘上只有 2 颗朱子。
  const scored = applyMove(state, { x: 5, y: 1 }, { x: 5, y: 0 });
  assert.equal(getLastEntry(scored).reward, 3);
  assert.equal(scored.pending.total, 2, '只欠盘上实际存在的 2 颗');
  // 提到对手只剩 3 子即胜，不必把余额用完。
  const after = applyCapture(scored, 5, 5);
  assert.equal(after.pending, null);
  assert.deepEqual(after.result, { winner: 'a', reason: 'stones' });
  assert.equal(after.capturedBy.a, 1);
  assert.deepEqual(stoneCounts(after), { a: 6, b: 1 });
});

test('运子阶段：相邻空点合法，其余走法全部拒绝', () => {
  const state = createGame();
  state.phase = 'move';
  state.turn = 'a';
  state.placed = { a: 18, b: 18 };
  put(state, 'a', [[0, 0], [2, 2]]);
  put(state, 'b', [[1, 0]]);
  assert.deepEqual(getLegalMovesFrom(state, { x: 0, y: 0 }), [{ from: { x: 0, y: 0 }, to: { x: 0, y: 1 } }]);
  assert.throws(() => applyMove(state, { x: 0, y: 0 }, { x: 2, y: 0 }), /相邻/);
  assert.throws(() => applyMove(state, { x: 0, y: 0 }, { x: 1, y: 0 }), /空点/);
  assert.throws(() => applyMove(state, { x: 1, y: 0 }, { x: 1, y: 1 }), /自己的棋子/);
  assert.deepEqual(getLegalMoves(state, 'b'), []);
  const moved = applyMove(state, { x: 2, y: 2 }, { x: 2, y: 3 });
  assert.equal(moved.board[2][2], null);
  assert.equal(moved.board[3][2], 'a');
  assert.equal(moved.turn, 'b');
  assert.equal(moved.log.length, 1);
  assert.equal(moved.log[0].kind, 'move');
});

test('运子成线得分并登记阵型；原样重组不再得分', () => {
  let state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  put(state, 'a', [[0, 0], [1, 0], [2, 1]]);
  put(state, 'b', [[5, 5]]);
  state = applyMove(state, { x: 2, y: 1 }, { x: 2, y: 0 });
  const entry = getLastEntry(state);
  assert.equal(entry.reward, 1);
  assert.deepEqual(entry.scored.map((p) => p.label), ['横三连']);
  assert.deepEqual(state.pending, { kind: 'capture', side: 'a', remaining: 1, total: 1 });
  assert.equal(state.used.a.has('line:h:0,0|1,0|2,0'), true);
  // 棋盘上现在的横三连已经登记过；直接检查同一组格子不再出新分。
  assert.deepEqual(scoreForNewPatterns(state.board, 'a', 1, 0, state.used.a).filter((p) => p.type === 'line'), []);
});

test('布局满十八手且有提子留下的空位：直接转入运子，由后手朱方先运', () => {
  const state = createGame();
  // 棋盘作国际象棋式交错染色，每方 18 点，没有任何同色 2×2。
  for (let y = 0; y < 6; y += 1) {
    for (let x = 0; x < 6; x += 1) {
      state.board[y][x] = (x + y) % 2 === 0 ? 'a' : 'b';
    }
  }
  // (0,5) 是留给 b 的最后一手；(0,4) 是此前被提的一颗墨子，留下一个邻接 b 子的空位。
  state.board[5][0] = null;
  state.board[4][0] = null;
  state.turn = 'b';
  state.placed = { a: 18, b: 17 };
  assert.deepEqual(stoneCounts(state), { a: 17, b: 17 });
  const next = applyPlacement(state, 0, 5);
  assert.equal(getLastEntry(next).reward, 0);
  assert.equal(next.phase, 'move');
  assert.equal(next.turn, 'b');
  assert.equal(next.placed.b, 18);
  assert.match(next.notice, /进入运子/);
  assert.equal(next.noProgress, 0);
  assert.ok(getLegalMoves(next).length > 0);
  assert.throws(() => applyPlacement(next, 0, 1), /运子阶段/);
});

test('满盘且布局无人得分：先薅码，朱方先移墨子、墨方再移朱子，然后朱方先运', () => {
  const state = createGame();
  for (let y = 0; y < 6; y += 1) {
    for (let x = 0; x < 6; x += 1) state.board[y][x] = (x + y) % 2 === 0 ? 'a' : 'b';
  }
  state.board[5][0] = null; // (0,5) 是 b 点
  state.turn = 'b';
  state.placed = { a: 18, b: 17 };
  let next = applyPlacement(state, 0, 5);
  assert.equal(next.phase, 'place');
  assert.deepEqual(next.pending, { kind: 'opening', side: 'b', remaining: 1, total: 1 });
  assert.equal(next.turn, 'b');
  assert.match(next.notice, /薅码/);
  assert.throws(() => applyPlacement(next, 0, 1), GameError);
  assert.equal(getCaptureTargets(next).length, 18);
  // 朱方先移去一颗墨子
  next = applyCapture(next, 0, 0);
  assert.equal(next.board[0][0], null);
  assert.deepEqual(next.pending, { kind: 'opening', side: 'a', remaining: 1, total: 1 });
  assert.equal(next.turn, 'a');
  assert.equal(getLastEntry(next).kind, 'opening');
  assert.deepEqual(getLastEntry(next).captures, [{ x: 0, y: 0, color: 'a' }]);
  // 墨方再移去一颗朱子，空出两个点后才进入运子
  next = applyCapture(next, 5, 4);
  assert.equal(next.pending, null);
  assert.equal(next.phase, 'move');
  assert.equal(next.turn, 'b');
  assert.equal(next.board[4][5], null);
  assert.deepEqual(stoneCounts(next), { a: 17, b: 17 });
  assert.deepEqual(next.capturedBy, { a: 1, b: 1 });
  assert.equal(next.log.at(-1).kind, 'opening');
  assert.match(next.notice, /进入运子/);
  assert.ok(getLegalMoves(next).length > 0);
});

test('胜负：布局完成后对手只剩 3 子即胜；认输与和棋原因可读', () => {
  const state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  put(state, 'a', [[0, 0], [1, 0], [2, 1]]);
  put(state, 'b', [[3, 5], [4, 5], [5, 5], [5, 4]]);
  let next = applyMove(state, { x: 2, y: 1 }, { x: 2, y: 0 });
  assert.equal(next.pending.remaining, 1);
  next = applyCapture(next, 5, 5);
  assert.deepEqual(next.result, { winner: 'a', reason: 'stones' });
  assert.equal(next.pending, null);
  assert.equal(next.turn, 'a');
  assert.deepEqual(stoneCounts(next), { a: 3, b: 3 });
  assert.match(describeResult(next), /墨方.*获胜/);
  assert.throws(() => applyMove(next, { x: 0, y: 0 }, { x: 0, y: 1 }), /已经结束/);

  const resigned = resign(createGame(), 'a');
  assert.deepEqual(resigned.result, { winner: 'b', reason: 'resign' });
  assert.match(describeResult(resigned), /认输，朱方获胜/);
  assert.equal(describeResult(createGame()), '');
});

test('和棋计时：连续 60 个无得分单步自动和棋', () => {
  const state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  state.noProgress = NO_PROGRESS_LIMIT - 1;
  put(state, 'a', [[0, 0]]);
  put(state, 'b', [[5, 5]]);
  const next = applyMove(state, { x: 0, y: 0 }, { x: 0, y: 1 });
  assert.deepEqual(next.result, { winner: 'draw', reason: 'no-progress' });
  assert.equal(next.turn, 'a');
  assert.match(describeResult(next), /和棋/);
});

test('不可变状态：副本的提子与悔改不会污染原局面', () => {
  const state = createGame();
  state.phase = 'move';
  state.placed = { a: 18, b: 18 };
  put(state, 'a', [[0, 0], [1, 0], [2, 1]]);
  put(state, 'b', [[5, 5]]);
  const moved = applyMove(state, { x: 2, y: 1 }, { x: 2, y: 0 });
  const copy = cloneGame(moved);
  const captured = applyCapture(copy, 5, 5);
  assert.deepEqual(stoneCounts(captured), { a: 3, b: 0 }, '新局面应已胜利并移除 b');
  assert.deepEqual(stoneCounts(copy), { a: 3, b: 1 }, '作为快照的副本不被后续动作改写');
  assert.deepEqual(stoneCounts(moved), { a: 3, b: 1 }, '更早的原局面也仍保留 b');
  assert.equal(moved.pending.remaining, 1);
  assert.equal(captured.result.winner, 'a');
});

function selfPlay(aLevel, bLevel, seed, maxSteps = 400) {
  const rng = rngFactory(seed);
  let state = createGame();
  let guard = 0;
  while (!state.result && guard < maxSteps) {
    guard += 1;
    const side = state.pending ? state.pending.side : state.turn;
    const action = chooseAiAction(state, side === 'a' ? aLevel : bLevel, { rng });
    assert.ok(action, 'AI 应始终给出合法动作');
    if (action.type === 'place') state = applyPlacement(state, action.x, action.y);
    else if (action.type === 'move') state = applyMove(state, action.from, action.to);
    else state = applyCapture(state, action.x, action.y);
  }
  return state;
}

test('本地电脑棋手：每个档位都能合法行动，自对弈可终局', () => {
  for (const [aLevel, bLevel, seed] of [['easy', 'easy', 7], ['normal', 'easy', 11], ['hard', 'normal', 5]]) {
    const final = selfPlay(aLevel, bLevel, seed);
    assert.ok(final.result, `${aLevel} vs ${bLevel} 应在步数上限内结束`);
    assert.ok(['a', 'b', 'draw'].includes(final.result.winner));
    assert.ok(final.log.length >= 5);
    assert.ok(stoneCounts(final).a + stoneCounts(final).b < 36, '对局中应实际发生过提子');
  }
  // 提子权阶段，AI 只返回合法的 capture 动作。
  let state = createGame();
  put(state, 'a', [[1, 1], [2, 1], [1, 2]]);
  state.placed = { a: 3, b: 3 };
  put(state, 'b', [[4, 4], [5, 5]]);
  state.turn = 'a';
  state = applyPlacement(state, 2, 2);
  assert.ok(state.pending);
  for (const level of ['easy', 'normal', 'hard']) {
    for (let i = 0; i < 4; i += 1) {
      const action = chooseAiAction(state, level, { rng: rngFactory(30 + i) });
      assert.equal(action.type, 'capture');
      assert.equal(state.board[action.y][action.x], 'b');
    }
  }
});

test('同档不同种子：入门档不如稳健档稳定，棋局统计覆盖布局与运子', () => {
  let normalWins = 0;
  let totalFinished = 0;
  let movementReached = 0;
  for (let seed = 1; seed <= 4; seed += 1) {
    const easyAsA = selfPlay('easy', 'normal', seed);
    if (easyAsA.result) totalFinished += 1;
    if (easyAsA.result?.winner === 'b') normalWins += 1;
    if (easyAsA.placed.a >= 18 && easyAsA.placed.b >= 18) movementReached += 1;
  }
  assert.equal(totalFinished, 4);
  assert.ok(normalWins >= 3, '稳健档作为后手对入门档应赢多输少');
  assert.ok(movementReached >= 1, '对局不应只在布局阶段结束，应能进入运子');
});
