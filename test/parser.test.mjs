import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createBoard, findPatterns, parseRecord, pointKey } from '../src/core/parser.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { matches, source } = JSON.parse(await readFile(path.join(root, 'data/records.json'), 'utf8'));
const byId = Object.fromEntries(matches.map((match) => [match.id, match]));
const parsed = Object.fromEntries(matches.map((match) => [match.id, parseRecord(match.raw)]));

test('归档清单：5 局原始棋谱，压缩包指纹与编目一致', () => {
  assert.deepEqual(matches.map((m) => m.id), ['p1', 'p2', 'p3', 'alt-p1', 'alt-p2']);
  assert.equal(source.archiveSha256, '4cdf82fd67ee524f146f65ec828de511ba1bcf698960fff77be9641c5e874ab1');
  assert.equal(matches.filter((m) => m.group === 'standard').length, 3);
  assert.equal(matches.filter((m) => m.group === 'disputed').length, 2);
});

test('第一组三局：规范步骤、双方各下满 18 子、无格式警告', () => {
  const expected = {
    p1: { totalSteps: 42, moveSteps: 6, capturesTotal: 9, final: { a: 11, b: 16 } },
    p2: { totalSteps: 54, moveSteps: 18, capturesTotal: 11, final: { a: 14, b: 11 } },
    p3: { totalSteps: 40, moveSteps: 4, capturesTotal: 3, final: { a: 17, b: 16 } },
  };
  for (const [id, want] of Object.entries(expected)) {
    const result = parsed[id];
    assert.equal(result.unparsed.length, 0, `${id} 不应有无法解析的行`);
    assert.equal(result.warnings.length, 0, `${id} 不应有轮流/走法警告`);
    assert.equal(result.stats.totalSteps, want.totalSteps);
    assert.equal(result.stats.placeSteps, 36);
    assert.equal(result.stats.moveSteps, want.moveSteps);
    assert.deepEqual(result.stats.placed, { a: 18, b: 18 });
    assert.equal(result.stats.capturesTotal, want.capturesTotal);
    assert.deepEqual(result.stats.finalCounts, want.final);
    assert.equal(result.timeline.length, want.totalSteps + 1);
    assert.equal(result.phaseBoundary, 36);
  }
});

test('每一步都按规则轮换：前三局布局与运子均严格交替', () => {
  for (const id of ['p1', 'p2', 'p3']) {
    const steps = parsed[id].steps;
    for (const phase of ['place', 'move']) {
      const sides = steps.filter((step) => step.phase === phase).map((step) => step.side);
      for (let i = 1; i < sides.length; i += 1) {
        assert.notEqual(sides[i], sides[i - 1], `${id} ${phase} 第 ${i + 1} 步不应同方连走`);
      }
    }
  }
});

test('所有移动都是走到上下左右相邻空点，所有谱载提子都指向对方棋子', () => {
  for (const match of matches) {
    const result = parsed[match.id];
    for (const step of result.steps) {
      if (step.kind === 'move') {
        const distance = Math.abs(step.from.x - step.to.x) + Math.abs(step.from.y - step.to.y);
        assert.equal(distance, 1, `${match.id} #${step.ply} 不是相邻一步`);
        assert.equal(
          step.warnings.some((w) => w.includes('终点') || w.includes('起点')),
          false,
          `${match.id} #${step.ply} 移动起终点有误`,
        );
      }
      for (const capture of step.captures) {
        assert.equal(capture.removedColor === null || capture.removedColor !== step.side, true, `${match.id} #${step.ply} 不应提己方子`);
        assert.equal(capture.removedColor, ['a', 'b'].includes(capture.removedColor) ? capture.removedColor : null);
        if (match.group === 'standard') {
          assert.notEqual(capture.removedColor, step.side === 'a' ? 'a' : 'b');
          assert.notEqual(capture.removedColor, null);
        }
      }
    }
  }
});

test('关键记法：布局阶段指向对方棋子的「落子」其实是提子', () => {
  const step = parsed.p1.steps[20];
  assert.equal(step.notation, 'a 0,1\na 2,1');
  assert.deepEqual(step.to, { x: 0, y: 1 });
  assert.deepEqual(step.patternLabels, ['成方']);
  assert.equal(step.captures.length, 1);
  assert.deepEqual(
    { x: step.captures[0].x, y: step.captures[0].y, removedColor: step.captures[0].removedColor },
    { x: 2, y: 1, removedColor: 'b' },
  );
  // 第 22 个规范步骤（索引 21）之后，2,1 已经空了，且行动方换成了 b。
  const board = parsed.p1.timeline[22].board;
  assert.equal(board[1][2], null);
  assert.equal(parsed.p1.steps[21].side, 'b');
});

test('「铺满 / 已铺满」不代表 36 格全有子', () => {
  assert.deepEqual(parsed.p1.timeline[36].counts, { a: 16, b: 16 });
  assert.deepEqual(parsed.p2.timeline[36].counts, { a: 18, b: 16 });
  assert.deepEqual(parsed.p3.timeline[36].counts, { a: 17, b: 17 });
  assert.equal(parsed.p1.markers.find((m) => m.type === 'placement-end').text, '已铺满');
  assert.match(parsed['alt-p2'].markers.find((m) => m.type === 'placement-end').text, /未铺满/);
  // 原始谱末的斜杠行是布局阶段提子位置汇总，不重复扣除棋子。
  assert.deepEqual(parsed.p1.summaryCaptures[0].coords.map((c) => pointKey(c.x, c.y)), ['5,3', '5,2', '3,0', '2,1']);
});

test('运子阶段的代表步骤：整列六连后一次提 3 颗', () => {
  const step = parsed.p1.steps.find((s) => s.kind === 'move' && s.from.x === 2 && s.from.y === 0);
  assert.ok(step);
  assert.deepEqual(step.from, { x: 2, y: 0 });
  assert.deepEqual(step.to, { x: 3, y: 0 });
  assert.deepEqual(step.patternLabels, ['竖六连']);
  assert.equal(step.sourceLines.length >= 2, true);
  assert.deepEqual(step.captures.map((c) => [pointKey(c.x, c.y), c.removedColor]), [['0,2', 'a'], ['1,2', 'a'], ['1,0', 'a']]);
  assert.equal(step.captures.length, 3);
});

test('第二组：保留作者的保留意见、批注与记谱疑点', () => {
  const alt1 = parsed['alt-p1'];
  assert.match(alt1.headerNotes[0].text, /另一个人，可能是玩法不一样或者不懂规则/);
  assert.deepEqual(alt1.stats.placed, { a: 17, b: 19 });
  assert.deepEqual(alt1.stats.capturedBy.a, { place: 1, move: 0, total: 1 });
  assert.deepEqual(alt1.stats.capturedBy.b, { place: 1, move: 2, total: 3 });
  assert.ok(alt1.warnings.length >= 8);
  assert.deepEqual(alt1.stats.finalCounts, { a: 14, b: 18 });

  // 半角 "(" + 全角 "）" 的混合批注：只取括号外的 0,1 为实际提子。
  const annotated = alt1.steps.find((s) => s.notes.length > 0);
  assert.deepEqual(annotated.notes, ['想拿2,3被对家放回去了']);
  assert.deepEqual(annotated.captures.map((c) => pointKey(c.x, c.y)), ['0,1']);
  assert.equal(annotated.captures[0].late, true);

  const alt2 = parsed['alt-p2'];
  assert.deepEqual(alt2.stats.placed, { a: 17, b: 19 });
  assert.deepEqual(alt2.stats.capturedBy.a.total, 12);
  assert.deepEqual(alt2.stats.capturedBy.b.total, 8);
  assert.deepEqual(alt2.stats.finalCounts, { a: 9, b: 7 });
  assert.deepEqual(
    alt2.steps.filter((s) => s.notes.length > 0).flatMap((s) => s.notes),
    ['想拿3,3不让拿', '4,2和3,0不让拿'],
  );
});

test('全量回放：每一步的棋子增减与时间线记录一致', () => {
  for (const match of matches) {
    const result = parsed[match.id];
    assert.equal(result.timeline.length, result.steps.length + 1);
    let previous = { a: 0, b: 0 };
    for (let i = 0; i < result.steps.length; i += 1) {
      const step = result.steps[i];
      const current = result.timeline[i + 1].counts;
      const expected = { ...previous };
      if (step.kind === 'place') expected[step.side] += 1;
      for (const capture of step.captures) {
        if (capture.removedColor === 'a' || capture.removedColor === 'b') expected[capture.removedColor] -= 1;
      }
      assert.deepEqual(current, expected, `${match.id} #${step.ply}`);
      // 棋盘上的子数与计数吻合，不能有隐形棋子。
      const onBoard = result.timeline[i + 1].board.flat().filter(Boolean).length;
      assert.equal(onBoard, current.a + current.b);
      previous = current;
    }
  }
});

test('阵型观察：成方、多方向连线与去重后的标签', () => {
  const board = createBoard();
  for (const [x, y] of [[1, 1], [2, 1], [1, 2], [2, 2]]) board[y][x] = 'a';
  const square = findPatterns(board, 'a', 2, 2);
  assert.equal(square.squares.length, 1);
  assert.deepEqual(square.squares[0].origin, { x: 1, y: 1 });
  assert.equal(square.lines.length, 0);

  const lineBoard = createBoard();
  for (let d = 0; d < 4; d += 1) lineBoard[1 + d][1 + d] = 'b';
  const diagonal = findPatterns(lineBoard, 'b', 2, 2);
  assert.equal(diagonal.lines.length, 1);
  assert.equal(diagonal.lines[0].code, 'diagUp');
  assert.equal(diagonal.lines[0].length, 4);
  assert.equal(diagonal.lines[0].diagonal, true);
  assert.deepEqual(diagonal.lines[0].ends, [{ x: 1, y: 1 }, { x: 4, y: 4 }]);
});

test('全库合计：250 个可回放步骤、47 颗谱载提子', () => {
  const totalSteps = matches.reduce((sum, m) => sum + parsed[m.id].stats.totalSteps, 0);
  const totalCaptures = matches.reduce((sum, m) => sum + parsed[m.id].stats.capturesTotal, 0);
  assert.equal(totalSteps, 250);
  assert.equal(totalCaptures, 47);
  assert.equal(Object.values(parsed).every((r) => r.unparsed.length === 0), true);
});
