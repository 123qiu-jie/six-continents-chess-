/**
 * 木纹棋盘渲染器：输出自包含 SVG，供首屏装饰棋盘与回放棋盘共用。
 * 所有 id 都带 prefix，避免同一页面里两个 SVG 的渐变定义冲突。
 */

const VIEW = 640;
const PAD = 58;
const STEP = 104.8;
const RADIUS = 39.5;

// 供对弈页把鼠标 / 触摸位置换算成 0..5 的棋盘坐标。
export const GEOMETRY = Object.freeze({ VIEW, PAD, STEP, RADIUS });

function screenPoint(x, y) {
  return {
    sx: PAD + x * STEP,
    sy: PAD + (5 - y) * STEP,
  };
}

function stoneSvg(prefix, side, x, y, { highlight = false, ghost = false, animate = true } = {}) {
  const { sx, sy } = screenPoint(x, y);
  if (ghost) {
    return `
      <g class="capture-ghost ghost-${side}" transform="translate(${sx} ${sy})" aria-hidden="true">
        <circle r="${RADIUS - 6}" class="ghost-disc ghost-disc-${side}"></circle>
        <circle r="${RADIUS - 5}" class="ghost-ring"></circle>
        <path d="M-12 -12 L12 12 M12 -12 L-12 12" class="ghost-cross"></path>
      </g>`;
  }
  return `
    <g class="stone stone-${side}${highlight && animate ? ' is-latest' : ''}" transform="translate(${sx} ${sy})">
      <g class="stone-pop">
        ${highlight ? `<circle class="latest-halo" r="${RADIUS + 15}"></circle>` : ''}
        <circle class="stone-core stone-core-${side}" r="${RADIUS}" fill="url(#${prefix}-stone-${side})" filter="url(#${prefix}-shadow)"></circle>
        ${highlight ? `<circle class="latest-ring" r="${RADIUS + 8}"></circle>` : ''}
      </g>
    </g>`;
}

export function renderBoardSvg({ board, lastStep = null, prefix = 'board', showLatest = true, animateLatest = true, game = null }) {
  const fibers = Array.from({ length: 6 }, (_, index) => {
    const y = 10 + index * 7.2;
    const bend = index % 2 === 0 ? 5 : -4;
    return `<path d="M0 ${y} C 55 ${y + bend}, 118 ${y - bend}, 180 ${y + bend / 2}" />`;
  }).join('');

  const gridLines = [];
  for (let i = 0; i < 6; i += 1) {
    const pos = PAD + i * STEP;
    const edge = i === 0 || i === 5;
    gridLines.push(
      `<line x1="${PAD}" y1="${pos}" x2="${PAD + STEP * 5}" y2="${pos}" class="${edge ? 'grid-edge' : 'grid-line'}" />`,
      `<line x1="${pos}" y1="${PAD}" x2="${pos}" y2="${PAD + STEP * 5}" class="${edge ? 'grid-edge' : 'grid-line'}" />`,
    );
  }

  const labels = [];
  for (let i = 0; i < 6; i += 1) {
    const pos = PAD + i * STEP;
    labels.push(
      `<text x="${pos}" y="619" text-anchor="middle">${i}</text>`,
      // 屏幕从上到下是 y=5..0：纵轴标签必须与 screenPoint(x,y) 的坐标一致。
      `<text x="23" y="${pos + 4}" text-anchor="middle">${5 - i}</text>`,
    );
  }

  const stones = [];
  if (board) {
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 6; x += 1) {
        const side = board[y][x];
        if (!side) continue;
        const isLatest = Boolean(
          showLatest
          && lastStep
          && lastStep.to
          && lastStep.to.x === x
          && lastStep.to.y === y
          && (lastStep.kind === 'place' || lastStep.kind === 'move'),
        );
        stones.push(stoneSvg(prefix, side, x, y, { highlight: isLatest, animate: animateLatest }));
      }
    }
  }

  let latestMove = '';
  if (showLatest && lastStep && lastStep.kind === 'move') {
    const to = screenPoint(lastStep.to.x, lastStep.to.y);
    const from = screenPoint(lastStep.from.x, lastStep.from.y);
    const dx = to.sx - from.sx;
    const dy = to.sy - from.sy;
    const len = Math.hypot(dx, dy) || 1;
    // 虚线箭头从起点指向终点；终点处由金圈标出刚到达的石子。
    latestMove = `
      <g class="move-trace" aria-hidden="true">
        <line x1="${from.sx}" y1="${from.sy}" x2="${to.sx - (dx / len) * 12}" y2="${to.sy - (dy / len) * 12}" marker-end="url(#${prefix}-arrow)" />
        <circle cx="${from.sx}" cy="${from.sy}" r="6.5" class="move-origin"></circle>
      </g>`;
  }

  // 对弈页：把这一手刚得到提子权的阵型做一层金色底光，解释“为什么能提”。
  const gameScoringGlow = [];
  for (const pattern of game?.highlightPatterns ?? []) {
    if (pattern.type === 'square' && pattern.origin) {
      const bottomLeft = screenPoint(pattern.origin.x, pattern.origin.y);
      const margin = RADIUS + 6;
      gameScoringGlow.push(
        `<rect class="pattern-outline pattern-outline-square" x="${bottomLeft.sx - margin}" y="${bottomLeft.sy - STEP - margin}" width="${STEP + margin * 2}" height="${STEP + margin * 2}" rx="${RADIUS + margin}" />`,
      );
    } else if (pattern.type === 'line' && pattern.points?.length >= 2) {
      const first = screenPoint(pattern.points[0].x, pattern.points[0].y);
      const last = screenPoint(pattern.points[pattern.points.length - 1].x, pattern.points[pattern.points.length - 1].y);
      gameScoringGlow.push(
        `<line class="pattern-beam" x1="${first.sx}" y1="${first.sy}" x2="${last.sx}" y2="${last.sy}" />`,
      );
    }
  }

  const ghosts = [];
  if (showLatest && lastStep && lastStep.newCaptures) {
    for (const capture of lastStep.newCaptures) {
      ghosts.push(stoneSvg(prefix, capture.color, capture.x, capture.y, { ghost: true }));
    }
  }

  // 对弈页的交互提示层：可选的己子、可走的空位、当前选中的子、可提的敌子。
  const gameOverlays = [];
  for (const point of game?.selectable ?? []) {
    const { sx, sy } = screenPoint(point.x, point.y);
    gameOverlays.push(`<circle class="selectable-ring" cx="${sx}" cy="${sy}" r="${RADIUS + 5.5}" />`);
  }
  for (const point of game?.legal ?? []) {
    const { sx, sy } = screenPoint(point.x, point.y);
    const moveMode = game.legalMode === 'move';
    gameOverlays.push(
      `<g class="legal-dot ${moveMode ? 'legal-dot-move' : 'legal-dot-place'}">
        <circle class="legal-halo" cx="${sx}" cy="${sy}" r="${moveMode ? 21 : 12}" />
        <circle class="legal-core" cx="${sx}" cy="${sy}" r="${moveMode ? 11 : 5.4}" />
      </g>`,
    );
  }
  if (game?.selected) {
    const { sx, sy } = screenPoint(game.selected.x, game.selected.y);
    gameOverlays.push(
      `<g class="selected-stone">
        <circle class="selected-halo" cx="${sx}" cy="${sy}" r="${RADIUS + 16}" />
        <circle class="selected-ring" cx="${sx}" cy="${sy}" r="${RADIUS + 8}" />
      </g>`,
    );
  }
  for (const point of game?.captureTargets ?? []) {
    const { sx, sy } = screenPoint(point.x, point.y);
    gameOverlays.push(
      `<g class="capture-target">
        <circle class="target-halo" cx="${sx}" cy="${sy}" r="${RADIUS + 12}" />
        <circle class="target-ring" cx="${sx}" cy="${sy}" r="${RADIUS + 7}" />
        <path class="target-tick" d="M${sx - 8} ${sy - RADIUS - 7}h16 M${sx} ${sy - RADIUS - 15}v16" />
      </g>`,
    );
  }

  return `
  <svg class="board-svg${game ? ' board-svg-game' : ''}" viewBox="0 0 ${VIEW} ${VIEW}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs>
      <radialGradient id="${prefix}-wood" cx="26%" cy="16%" r="105%">
        <stop offset="0" stop-color="#e6bd89" />
        <stop offset="0.42" stop-color="#d4a16d" />
        <stop offset="1" stop-color="#b47d50" />
      </radialGradient>
      <radialGradient id="${prefix}-vignette" cx="50%" cy="46%" r="72%">
        <stop offset="0.55" stop-color="#4b260e" stop-opacity="0" />
        <stop offset="1" stop-color="#3b1d0b" stop-opacity="0.28" />
      </radialGradient>
      <pattern id="${prefix}-fibers" width="180" height="52" patternUnits="userSpaceOnUse" patternTransform="rotate(-4)">
        <g fill="none" stroke="#754421" stroke-width="1.05" stroke-opacity="0.18">${fibers}</g>
      </pattern>
      <radialGradient id="${prefix}-stone-a" cx="32%" cy="27%" r="82%">
        <stop offset="0" stop-color="#6b9a94" />
        <stop offset="0.28" stop-color="#346c69" />
        <stop offset="0.68" stop-color="#194445" />
        <stop offset="1" stop-color="#0a2227" />
      </radialGradient>
      <radialGradient id="${prefix}-stone-b" cx="32%" cy="27%" r="82%">
        <stop offset="0" stop-color="#ffc09d" />
        <stop offset="0.28" stop-color="#ef7e5b" />
        <stop offset="0.68" stop-color="#c9482e" />
        <stop offset="1" stop-color="#872415" />
      </radialGradient>
      <filter id="${prefix}-shadow" x="-50%" y="-50%" width="200%" height="200%">
        <feDropShadow dx="0" dy="5" stdDeviation="4.2" flood-color="#251205" flood-opacity="0.48" />
      </filter>
      <radialGradient id="${prefix}-sheen" cx="50%" cy="50%" r="50%">
        <stop offset="0.55" stop-color="#24150b" stop-opacity="0" />
        <stop offset="1" stop-color="#24150b" stop-opacity="0.36" />
      </radialGradient>
      <marker id="${prefix}-arrow" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M0 1 L9 5 L0 9 z" fill="#ffe7a8" />
      </marker>
    </defs>
    <rect x="0" y="0" width="${VIEW}" height="${VIEW}" rx="20" fill="url(#${prefix}-wood)" />
    <rect x="0" y="0" width="${VIEW}" height="${VIEW}" rx="20" fill="url(#${prefix}-fibers)" />
    <rect x="0" y="0" width="${VIEW}" height="${VIEW}" rx="20" fill="url(#${prefix}-vignette)" />
    <rect x="7" y="7" width="${VIEW - 14}" height="${VIEW - 14}" rx="15" fill="none" stroke="#fff1d7" stroke-opacity="0.22" stroke-width="1.2" />
    <g class="board-grid">${gridLines.join('')}</g>
    <g class="board-labels" aria-hidden="true">${labels.join('')}</g>
    <g class="game-scoring-glow" aria-hidden="true">${gameScoringGlow.join('')}</g>
    ${latestMove}
    <g class="board-stones">${stones.join('')}</g>
    <g class="board-ghosts">${ghosts.join('')}</g>
    <rect x="0" y="0" width="${VIEW}" height="${VIEW}" rx="20" fill="url(#${prefix}-sheen)" pointer-events="none" />
    <g class="game-overlays" aria-hidden="true">${gameOverlays.join('')}</g>
  </svg>`;
}

/**
 * 把棋盘画进宿主元素。
 */
export function paintBoard(host, options) {
  const prefix = options.prefix ?? 'board';
  host.innerHTML = renderBoardSvg({ ...options, prefix });
  if (options.lastStep && options.lastStep.newCaptures?.length) {
    host.classList.add('has-captures');
  } else {
    host.classList.remove('has-captures');
  }
}
