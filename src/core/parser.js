/**
 * 六洲棋手抄棋谱解析器
 *
 * 设计原则：
 * 1. 只忠实地把原始文本规范化为可回放的步骤，不擅自“修正”疑点；
 * 2. 所有偏离轮流次序的记法都作为 warning 保留下来；
 * 3. 棋盘约定：board[y][x]，x 从左到右 0..5，y 从下到上 0..5。
 */

export const SIZE = 6;
export const SIDES = ['a', 'b'];

export function createBoard() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(null));
}

export function cloneBoard(board) {
  return board.map((row) => row.slice());
}

export function otherSide(side) {
  return side === 'a' ? 'b' : 'a';
}

export function countStones(board) {
  const counts = { a: 0, b: 0 };
  for (const row of board) {
    for (const cell of row) {
      if (cell === 'a' || cell === 'b') counts[cell] += 1;
    }
  }
  return counts;
}

export function pointKey(x, y) {
  return `${x},${y}`;
}

export function inBounds(x, y) {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < SIZE && y >= 0 && y < SIZE;
}

/**
 * 查找刚落子 / 刚移动到 (x, y) 的这颗子所参与的新阵型。
 *
 * 这里只做几何观察，不判定“是否应当吃子”：
 * - 方：四个同色子占满一个 1×1 小方格（成方）；
 * - 线：穿过新子的横 / 竖 / 两条斜线上，连续同色子达到 3 颗及以上。
 *
 * 某些地方规则只把特定长度、接触特定边线的斜线算作“成集”，
 * 因此返回每条线的完整信息，把解释权留给规则层与界面。
 */
export function findPatterns(board, side, x, y) {
  if (board[y]?.[x] !== side) return { squares: [], lines: [] };

  const squares = [];
  for (let left = x - 1; left <= x; left += 1) {
    for (let bottom = y - 1; bottom <= y; bottom += 1) {
      if (left < 0 || bottom < 0 || left + 1 >= SIZE || bottom + 1 >= SIZE) continue;
      const corners = [
        [left, bottom],
        [left + 1, bottom],
        [left, bottom + 1],
        [left + 1, bottom + 1],
      ];
      if (corners.every(([cx, cy]) => board[cy][cx] === side)) {
        squares.push({
          origin: { x: left, y: bottom },
          corners: corners.map(([cx, cy]) => ({ x: cx, y: cy })),
        });
      }
    }
  }

  const definitions = [
    { code: 'h', label: '横', dx: 1, dy: 0 },
    { code: 'v', label: '竖', dx: 0, dy: 1 },
    { code: 'diagUp', label: '斜', dx: 1, dy: 1 },
    { code: 'diagDown', label: '斜', dx: 1, dy: -1 },
  ];

  const lines = [];
  for (const definition of definitions) {
    const { code, label, dx, dy } = definition;
    const points = [{ x, y }];
    for (const sign of [1, -1]) {
      let step = 1;
      while (true) {
        const nx = x + sign * dx * step;
        const ny = y + sign * dy * step;
        if (!inBounds(nx, ny) || board[ny][nx] !== side) break;
        points.push({ x: nx, y: ny });
        step += 1;
      }
    }
    if (points.length >= 3) {
      // 沿 dx,dy 方向排序，让首尾两端可读、可检验。
      points.sort((p, q) => (p.x * dx + p.y * dy) - (q.x * dx + q.y * dy));
      const first = points[0];
      const last = points[points.length - 1];
      lines.push({
        code,
        label,
        length: points.length,
        points,
        ends: [first, last],
        diagonal: dx !== 0 && dy !== 0,
        borderEnds: borderEndsOf(first, last),
      });
    }
  }

  return { squares, lines };
}

function borderEndsOf(first, last) {
  const edges = (p) => {
    const result = [];
    if (p.x === 0) result.push('left');
    if (p.x === SIZE - 1) result.push('right');
    if (p.y === 0) result.push('bottom');
    if (p.y === SIZE - 1) result.push('top');
    return result;
  };
  return [edges(first), edges(last)];
}

/**
 * 给一步棋的观察结果起界面用的短标签。
 */
export function patternLabels(patterns) {
  const labels = [];
  for (const square of patterns.squares) labels.push('成方');
  for (const line of patterns.lines) {
    labels.push(`${line.label}${'零一二三四五六七八九'[line.length] ?? line.length}连`);
  }
  return labels;
}

const MOVE_RE = /^([ab])\s+(\d+)\s*,\s*(\d+)\s*-\s*(\d+)\s*,\s*(\d+)$/;
const SLASH_RE = /^([ab])\s*\/\s*(.*)$/;
const PLACE_RE = /^([ab])\s+(\d+)\s*,\s*(\d+)$/;

// 原稿混用过半角 "(" 与全角 "）"（见 -2-p1），所以开、闭括号分别匹配。
const PARENTHETICAL_RE = /[（(]([^）)]*)[）)]/g;

function extractParentheticals(text) {
  const notes = [];
  for (const match of text.matchAll(PARENTHETICAL_RE)) {
    const note = (match[1] ?? '').trim();
    if (note) notes.push(note);
  }
  return notes;
}

function extractCoordinates(text) {
  const cleaned = text.replace(PARENTHETICAL_RE, ' ');
  const coords = [];
  const pattern = /(\d+)\s*,\s*(\d+)/g;
  let match;
  while ((match = pattern.exec(cleaned)) !== null) {
    coords.push({ x: Number(match[1]), y: Number(match[2]) });
  }
  return coords;
}

/**
 * 解析一局文本棋谱。
 * @param {string} raw 原始棋谱全文
 * @returns 规范化后的对局对象
 */
export function parseRecord(raw) {
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  const steps = [];
  const headerNotes = [];
  const summaryCaptures = [];
  const markers = [];
  const unparsed = [];
  const rawBoard = createBoard();
  let phase = 'place';
  let lastPlaceSide = null;
  let lastMoveSide = null;

  function baseStep(fields) {
    return {
      ply: steps.length + 1,
      captures: [],
      notes: [],
      warnings: [],
      sourceLines: [],
      ...fields,
    };
  }

  function lastStepBy(side, wantedPhase) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].side === side && steps[i].phase === wantedPhase) return steps[i];
    }
    return null;
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const s = rawLines[i].trim();
    if (!s) continue;

    if (s === '移动') {
      markers.push({ line: lineNo, type: 'movement', text: s });
      phase = 'move';
      continue;
    }
    if (s.includes('铺满')) {
      markers.push({ line: lineNo, type: 'placement-end', text: s });
      continue;
    }
    if (s.startsWith('从0开始') || s.startsWith('另一个人')) {
      headerNotes.push({ line: lineNo, text: s });
      continue;
    }
    if (s.startsWith('/')) {
      summaryCaptures.push({ line: lineNo, coords: extractCoordinates(s), text: s });
      continue;
    }

    const moveMatch = s.match(MOVE_RE);
    if (moveMatch) {
      const [, side, x1, y1, x2, y2] = moveMatch;
      const from = { x: Number(x1), y: Number(y1) };
      const to = { x: Number(x2), y: Number(y2) };
      const warnings = [];
      if (phase !== 'move') warnings.push('移动记号出现在布局阶段，已按移动处理。');
      if (!inBounds(from.x, from.y) || !inBounds(to.x, to.y)) warnings.push('移动坐标超出 0–5 的范围。');
      if (rawBoard[from.y]?.[from.x] !== side) {
        warnings.push(`起点 (${from.x},${from.y}) 在谱面上不是 ${side} 方之子。`);
      }
      if (inBounds(to.x, to.y) && rawBoard[to.y][to.x] !== null) {
        warnings.push(`终点 (${to.x},${to.y}) 在谱面上已有子。`);
      }
      if (Math.abs(from.x - to.x) + Math.abs(from.y - to.y) !== 1) {
        warnings.push('这一步不是走到上下左右相邻的点。');
      }
      if (lastMoveSide === side) {
        warnings.push('按前 3 局的记法，这里应是对方运子，却再次出现同一方。');
      }
      if (inBounds(from.x, from.y) && rawBoard[from.y][from.x] === side) rawBoard[from.y][from.x] = null;
      if (inBounds(to.x, to.y)) rawBoard[to.y][to.x] = side;
      steps.push(baseStep({
        phase: 'move',
        side,
        kind: 'move',
        from,
        to,
        warnings,
        sourceLines: [lineNo],
        notation: s,
      }));
      lastMoveSide = side;
      continue;
    }

    const slashMatch = s.match(SLASH_RE);
    if (slashMatch) {
      const [, side, rest] = slashMatch;
      const coords = extractCoordinates(rest);
      const notes = extractParentheticals(rest);
      const target = lastStepBy(side, phase);
      if (!target) {
        unparsed.push({ line: lineNo, text: s, reason: '提子记录找不到同一方的上一手。' });
        continue;
      }
      const wasLast = steps[steps.length - 1] === target;
      if (!wasLast) {
        target.warnings.push(
          phase === 'move'
            ? '这条提子写在对方行动之后，按字面不属于紧接着的上一手，已归到该方最近一手。'
            : '这条提子写在对方落子之后；按前 3 局的轮流写法，疑似补记或存在分歧，已归到该方最近一次布局。',
        );
      }
      for (const { x, y } of coords) {
        const color = inBounds(x, y) ? rawBoard[y][x] : undefined;
        if (color !== otherSide(side)) {
          target.warnings.push(`谱载提掉 (${x},${y})，但按字面回放到此格是${color === null ? '空格' : color ? ` ${color} 方子` : '越界坐标'}。`);
        }
        if (inBounds(x, y)) rawBoard[y][x] = null;
        target.captures.push({ x, y, color: color ?? null, line: lineNo, late: !wasLast });
      }
      target.notes.push(...notes);
      target.sourceLines.push(lineNo);
      target.notation += `\n${s}`;
      continue;
    }

    const placeMatch = s.match(PLACE_RE);
    if (placeMatch) {
      const [, side, xs, ys] = placeMatch;
      const x = Number(xs);
      const y = Number(ys);
      if (!inBounds(x, y)) {
        unparsed.push({ line: lineNo, text: s, reason: '落子坐标超出 0–5 的范围。' });
        continue;
      }
      const occupant = rawBoard[y][x];
      if (phase === 'place' && occupant === null) {
        const warnings = [];
        if (lastPlaceSide === side) {
          warnings.push('按前 3 局的轮流记法，这里同一方连续落子；也可能是另一种玩法或漏记了对方的回合。');
        }
        rawBoard[y][x] = side;
        steps.push(baseStep({
          phase: 'place',
          side,
          kind: 'place',
          to: { x, y },
          warnings,
          sourceLines: [lineNo],
          notation: s,
        }));
        lastPlaceSide = side;
        continue;
      }
      if (phase === 'place' && occupant !== null && occupant !== side) {
        // 前 3 局的核心记法：布局阶段，成型方把自己的“提子动作”
        // 也写成同一方的一个坐标；它指向对方的子，意思是提掉它。
        const target = lastStepBy(side, 'place');
        if (!target) {
          unparsed.push({ line: lineNo, text: s, reason: '布局阶段指向对方棋子的记录找不到同一方的上一手。' });
          continue;
        }
        const wasLast = steps[steps.length - 1] === target;
        if (!wasLast) {
          target.warnings.push('这条布局提子写在对方行动之后，已归到该方最近一次落子。');
        }
        rawBoard[y][x] = null;
        target.captures.push({ x, y, color: occupant, line: lineNo, late: !wasLast });
        target.sourceLines.push(lineNo);
        target.notation += `\n${s}`;
        continue;
      }
      if (phase === 'move') {
        unparsed.push({ line: lineNo, text: s, reason: '运子阶段出现了不带连字符的落子式记法。' });
        continue;
      }
      // 落在己方子上：保留为异常，不修改盘面。
      unparsed.push({ line: lineNo, text: s, reason: '布局阶段落在了己方棋子上。' });
      continue;
    }

    if (steps.length === 0) {
      headerNotes.push({ line: lineNo, text: s });
    } else {
      unparsed.push({ line: lineNo, text: s, reason: '无法识别的谱面文字，已原样保留。' });
    }
  }

  // 规范化回放：按归一后的 steps 顺序重新走一遍，得到每一步之后的盘面。
  const board = createBoard();
  const timeline = [{
    board: cloneBoard(board),
    counts: countStones(board),
    capturesSoFar: { a: 0, b: 0 },
    patterns: null,
  }];
  const capturesSoFar = { a: 0, b: 0 };

  for (const step of steps) {
    step.patterns = { squares: [], lines: [] };
    step.newCaptures = [];
    if (step.kind === 'place') {
      board[step.to.y][step.to.x] = step.side;
      step.patterns = findPatterns(board, step.side, step.to.x, step.to.y);
    } else {
      board[step.from.y][step.from.x] = null;
      board[step.to.y][step.to.x] = step.side;
      step.patterns = findPatterns(board, step.side, step.to.x, step.to.y);
    }
    for (const capture of step.captures) {
      const actual = inBounds(capture.x, capture.y) ? board[capture.y][capture.x] : null;
      capture.removedColor = actual;
      if (actual !== null) {
        board[capture.y][capture.x] = null;
        step.newCaptures.push({ x: capture.x, y: capture.y, color: actual });
        if (actual === 'a' || actual === 'b') capturesSoFar[actual] += 1;
      }
    }
    step.patternLabels = patternLabels(step.patterns);
    timeline.push({
      board: cloneBoard(board),
      counts: countStones(board),
      capturesSoFar: { ...capturesSoFar },
      patterns: step.patterns,
    });
  }

  const phaseBoundary = steps.filter((step) => step.phase === 'place').length;
  const allWarnings = [];
  for (const step of steps) {
    for (const warning of step.warnings) allWarnings.push({ ply: step.ply, line: step.sourceLines[0], warning });
  }
  for (const item of unparsed) allWarnings.push({ ply: null, line: item.line, warning: item.reason });

  return {
    rawLines,
    headerNotes,
    markers,
    summaryCaptures,
    unparsed,
    steps,
    timeline,
    phaseBoundary,
    stats: buildStats(steps, timeline),
    warnings: allWarnings,
  };
}

function buildStats(steps, timeline) {
  const stats = {
    totalSteps: steps.length,
    placeSteps: 0,
    moveSteps: 0,
    placed: { a: 0, b: 0 },
    capturedDuringPlacement: { a: 0, b: 0 },
    capturedDuringMovement: { a: 0, b: 0 },
    capturedBy: {
      a: { place: 0, move: 0, total: 0 },
      b: { place: 0, move: 0, total: 0 },
    },
    capturesTotal: 0,
    warningCount: 0,
    finalCounts: { ...timeline[timeline.length - 1].counts },
  };
  for (const step of steps) {
    if (step.kind === 'place') {
      stats.placeSteps += 1;
      stats.placed[step.side] += 1;
    } else {
      stats.moveSteps += 1;
    }
    for (const capture of step.captures) {
      if (capture.removedColor === 'a' || capture.removedColor === 'b') {
        stats.capturesTotal += 1;
        if (step.phase === 'place') stats.capturedDuringPlacement[capture.removedColor] += 1;
        else stats.capturedDuringMovement[capture.removedColor] += 1;
        if (capture.removedColor !== step.side) {
          if (step.phase === 'place') stats.capturedBy[step.side].place += 1;
          else stats.capturedBy[step.side].move += 1;
          stats.capturedBy[step.side].total += 1;
        }
      } else {
        stats.capturesTotal += 1;
      }
    }
    stats.warningCount += step.warnings.length;
  }
  return stats;
}

/**
 * 把一步棋翻译成适合界面展示的中文说明。
 */
export function describeStep(step) {
  if (!step) return '';
  const pos = (p) => `(${p.x},${p.y})`;
  const parts = [];
  if (step.kind === 'place') {
    parts.push(`${step.side} 方在 ${pos(step.to)} 落子。`);
  } else {
    parts.push(`${step.side} 方把石子从 ${pos(step.from)} 移到相邻的 ${pos(step.to)}。`);
  }
  const labels = step.patternLabels ?? [];
  if (labels.length > 0) {
    const unique = [...new Set(labels)];
    parts.push(`新形成${unique.includes('成方') ? '成方' : ''}${unique.some((l) => l !== '成方') && unique.includes('成方') ? '，以及' : ''}${unique.filter((l) => l !== '成方').join('、')}。`);
  }
  if (step.captures.length > 0) {
    const valid = step.newCaptures ?? step.captures;
    const list = valid.map((c) => `${c.color ?? '?'}${pos(c)}`).join('、');
    parts.push(`按谱载提子 ${step.captures.length} 颗${list ? `：${list}` : ''}。`);
  }
  return parts.join('');
}
