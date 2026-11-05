// 一层之内的正交布线：1 m 栅格 A*。
//
// 障碍是同一层里别的分块、电线杆、已经摆好的分/合流器；已经走过的格子只加软惩罚
// （允许复用走廊，但优先走空着的地方）。起点/终点常落在分块内部（模板把空口留在块里），
// 所以先把端口吸附到最近的空格，再从那里开始搜；端口到空格那一段直连。
const CELL = 100;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

export function makeGrid({ bounds, blocks = [], poles = [], cell = CELL }) {
  const minIx = Math.floor(bounds.minX / cell);
  const minIy = Math.floor(bounds.minY / cell);
  const nx = Math.round((bounds.maxX - bounds.minX) / cell) + 1;
  const ny = Math.round((bounds.maxY - bounds.minY) / cell) + 1;
  const blocked = new Uint8Array(nx * ny);
  const at = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const inside = (ix, iy) => ix >= minIx && ix < minIx + nx && iy >= minIy && iy < minIy + ny;
  const fill = (rect, grow = 0) => {
    const x0 = Math.ceil((rect.minX - grow) / cell);
    const x1 = Math.floor((rect.maxX + grow) / cell);
    const y0 = Math.ceil((rect.minY - grow) / cell);
    const y1 = Math.floor((rect.maxY + grow) / cell);
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) if (inside(ix, iy)) blocked[at(ix, iy)] = 1;
  };
  for (const b of blocks) fill(b);
  for (const p of poles) fill({ minX: p.x - 100, minY: p.y - 100, maxX: p.x + 100, maxY: p.y + 100 });
  const free = (ix, iy) => inside(ix, iy) && blocked[at(ix, iy)] === 0;
  const cell1 = (ix, iy) => ({ x: ix * cell, y: iy * cell });
  const ixOf = (x) => Math.round(x / cell);
  const iyOf = (y) => Math.round(y / cell);

  /** 离 pos 最近的空格（端口在块里时用）。 */
  const nearestFree = (pos, maxR = 40) => {
    const cx = ixOf(pos.x);
    const cy = iyOf(pos.y);
    if (free(cx, cy)) return { ix: cx, iy: cy };
    for (let r = 1; r <= maxR; r++) {
      let best = null;
      let bestD = Infinity;
      for (let dx = -r; dx <= r; dx++) {
        for (const dy of [-r, r]) {
          const ix = cx + dx;
          const iy = cy + dy;
          if (!free(ix, iy)) continue;
          const d = Math.hypot(ix - cx, iy - cy);
          if (d < bestD) {
            bestD = d;
            best = { ix, iy };
          }
        }
      }
      for (let dy = -r + 1; dy < r; dy++) {
        for (const dx of [-r, r]) {
          const ix = cx + dx;
          const iy = cy + dy;
          if (!free(ix, iy)) continue;
          const d = Math.hypot(ix - cx, iy - cy);
          if (d < bestD) {
            bestD = d;
            best = { ix, iy };
          }
        }
      }
      if (best) return best;
    }
    return null;
  };

  /** 一整排 count 个节点的落点：沿 dir 排（每个节点 2×2 m，间距 400）。 */
  const claimRun = (pos, count, dir = { x: 1, y: 0 }, gap = 400) => {
    const spots = [];
    let at = pos;
    for (let i = 0; i < count; i++) {
      const c = claim(at);
      if (!c) return null;
      spots.push(c);
      at = { x: c.x + dir.x * gap, y: c.y + dir.y * gap };
    }
    return spots;
  };

  /** 离 pos 最近的“能放下一个 2×2 m 节点”的位置，占下后返回该点。 */
  const claim = (pos, maxR = 40) => {
    const cx = ixOf(pos.x);
    const cy = iyOf(pos.y);
    const fits = (ix, iy) => free(ix, iy) && free(ix + 1, iy) && free(ix, iy + 1) && free(ix + 1, iy + 1);
    for (let r = 0; r <= maxR; r++) {
      let best = null;
      let bestD = Infinity;
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const ix = cx + dx;
          const iy = cy + dy;
          if (!fits(ix, iy)) continue;
          const d = Math.hypot(dx, dy);
          if (d < bestD) {
            bestD = d;
            best = { ix, iy };
          }
        }
      }
      if (best) {
        for (const [ax, ay] of [[0, 0], [1, 0], [0, 1], [1, 1]]) blocked[at(best.ix + ax, best.iy + ay)] = 1;
        return cell1(best.ix, best.iy);
      }
    }
    return null;
  };

  return { free, nearestFree, claim, claimRun, cell1, ixOf, iyOf, bounds, blocked, at, nx, ny, minIx, minIy };
}

/** 二叉堆（按 f 排序）。 */
function heap() {
  const a = [];
  const push = (node) => {
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  };
  return { push, pop, get size() { return a.length; } };
}

/**
 * A*：从 from 到 to（世界坐标），返回折线（含两端真实端口位置）。
 * used：已占格子的 Map，命中加代价，避免所有带子挤在同一条线上。
 */
export function route(grid, from, to, { used = new Map(), reusePenalty = 8, turnPenalty = 0.6 } = {}) {
  const s = grid.nearestFree(from);
  const t = grid.nearestFree(to);
  if (!s || !t) return null;
  const { nx, minIx, minIy, blocked } = grid;
  const key = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const size = nx * Math.max(1, grid.ny);
  const g = new Float64Array(size).fill(Infinity);
  const came = new Int32Array(size).fill(-1);
  const dirIn = new Int8Array(size).fill(-1);
  const done = new Uint8Array(size);
  const sk = key(s.ix, s.iy);
  const tk = key(t.ix, t.iy);
  g[sk] = 0;
  const h = (ix, iy) => Math.abs(ix - t.ix) + Math.abs(iy - t.iy);
  const open = heap();
  open.push({ k: sk, ix: s.ix, iy: s.iy, f: h(s.ix, s.iy) });
  while (open.size) {
    const cur = open.pop();
    if (done[cur.k]) continue;
    done[cur.k] = 1;
    if (cur.k === tk) break;
    for (const [di, [dx, dy]] of DIRS.entries()) {
      const ix = cur.ix + dx;
      const iy = cur.iy + dy;
      if (ix < minIx || iy < minIy) continue;
      const k = key(ix, iy);
      if (k < 0 || k >= size) continue;
      if (blocked[k] || done[k]) continue;
      // 上一个格子来的方向不同就加转弯代价：不加的话等代价路径会走成阶梯，带子碎成一片
      const turn = dirIn[cur.k] >= 0 && dirIn[cur.k] !== di ? turnPenalty : 0;
      const step = 1 + turn + (used.has(`${ix},${iy}`) ? reusePenalty : 0);
      const ng = g[cur.k] + step;
      if (ng >= g[k] - 1e-9) continue;
      g[k] = ng;
      came[k] = cur.k;
      dirIn[k] = di;
      open.push({ k, ix, iy, f: ng + h(ix, iy) });
    }
  }
  if (came[tk] < 0 && tk !== sk) return null;
  const cells = [];
  for (let k = tk; k >= 0; k = came[k]) {
    const ix = (k % nx) + minIx;
    const iy = Math.floor(k / nx) + minIy;
    cells.push({ x: ix * CELL, y: iy * CELL });
    if (k === sk) break;
  }
  cells.reverse();
  for (const p of cells) {
    const ix = Math.round(p.x / CELL);
    const iy = Math.round(p.y / CELL);
    used.set(`${ix},${iy}`, (used.get(`${ix},${iy}`) ?? 0) + 1);
  }
  // 端口 → 吸附点 → 网格折线 → 吸附点 → 端口
  const points = [{ x: from.x, y: from.y }, ...cells, { x: to.x, y: to.y }];
  return compress(points);
}

/** 去掉重复点与共线的中间点。 */
function compress(points) {
  const out = [];
  for (const p of points) {
    const last = out.at(-1);
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < 1e-6) continue;
    out.push({ x: p.x, y: p.y });
  }
  const keep = [];
  for (let i = 0; i < out.length; i++) {
    if (i === 0 || i === out.length - 1) {
      keep.push(out[i]);
      continue;
    }
    const a = out[i - 1];
    const b = out[i];
    const c = out[i + 1];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) > 1e-6) keep.push(b);
  }
  return keep;
}

/** 折线按长度线性插值高度：起点 z0、终点 z1。 */
export function withZ(points, z0, z1) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const d = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    seg.push(d);
    total += d;
  }
  let acc = 0;
  return points.map((p, i) => {
    if (i > 0) acc += seg[i - 1];
    const t = total > 0 ? acc / total : 0;
    return { x: p.x, y: p.y, z: z0 + (z1 - z0) * t };
  });
}
