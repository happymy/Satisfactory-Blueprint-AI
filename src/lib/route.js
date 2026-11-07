// 一层之内的正交布线：1 m 栅格 A*，按多层板的"协商拥塞"收口（PathFinder, FPGA 1995）。
//
// 硬障碍 = 机器占地 / 电线杆 / 分合流器 / 竖井。**已布的线不算硬障碍**：
// 每格记 usage（本轮几条线在用）和 hist（历史争用，只增不减），代价
//   c = 1 + 转弯 + hist×histW + usage×presW
// 每轮把所有线全部拆掉重布，重叠的格子 hist 加一；几轮后自然收敛到"每格一条线"。
// 这样先布先得的问题消失，也就不用靠"加大机器盒子"去逼出走廊。
const CELL = 100;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

export function makeGrid({ bounds, blocks = [], poles = [], cell = CELL }) {
  const minIx = Math.floor(bounds.minX / cell);
  const minIy = Math.floor(bounds.minY / cell);
  const nx = Math.round((bounds.maxX - bounds.minX) / cell) + 1;
  const ny = Math.round((bounds.maxY - bounds.minY) / cell) + 1;
  const blocked = new Uint8Array(nx * ny);
  // 机器格属于哪个块（-2 = 不是机器，例如电线杆/分合流器）：
  // 端口整排埋在自己块里是模板密排的必然结果（参考蓝图 tempz1 也一样），
  // 所以走自己的块算合法，走过别人的块不行。
  const owner = new Int16Array(nx * ny).fill(-2);
  // 障碍的种类（只为诊断用）：1 机器 / 2 电线杆 / 3 分合流器 / 4 已布的线
  const KIND = ['', '机器', '电线杆', '分合流器', '线'];
  const kind = new Uint8Array(nx * ny);
  // line = 已经布好的线占的格子：这类障碍不能从上面跨过去（跨过去就是交叉），
  // 机器/节点的占地可以跨——端口本来就在自己机器被放大的占地里。
  const line = new Uint8Array(nx * ny);
  const at = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const inside = (ix, iy) => ix >= minIx && ix < minIx + nx && iy >= minIy && iy < minIy + ny;
  const fill = (rect, grow = 0, what = 1, own = -2) => {
    const x0 = Math.ceil((rect.minX - grow) / cell);
    const x1 = Math.floor((rect.maxX + grow) / cell);
    const y0 = Math.ceil((rect.minY - grow) / cell);
    const y1 = Math.floor((rect.maxY + grow) / cell);
    for (let ix = x0; ix <= x1; ix++)
      for (let iy = y0; iy <= y1; iy++)
        if (inside(ix, iy)) {
          blocked[at(ix, iy)] = 1;
          kind[at(ix, iy)] = what;
          owner[at(ix, iy)] = own;
        }
  };
  for (const b of blocks) fill(b, 0, 1, b.own ?? -2);
  for (const p of poles) fill({ minX: p.x - 100, minY: p.y - 100, maxX: p.x + 100, maxY: p.y + 100 }, 0, 2);
  const free = (ix, iy) => inside(ix, iy) && blocked[at(ix, iy)] === 0;
  const block = (ix, iy, asLine = false, what = 3) => {
    if (!inside(ix, iy)) return;
    const k = at(ix, iy);
    blocked[k] = 1;
    kind[k] = what;
    if (asLine) line[k] = 1;
  };
  const cell1 = (ix, iy) => ({ x: ix * cell, y: iy * cell });
  const ixOf = (x) => Math.round(x / cell);
  const iyOf = (y) => Math.round(y / cell);

  // 协商拥塞用的每格状态：usage = 本轮被几条线用，hist = 历次重叠累积。
  const usage = new Int16Array(nx * ny);
  const hist = new Int32Array(nx * ny);
  const stamp = new Int32Array(nx * ny);

  /** 离 pos 最近的空格（端口在块里时用）。 */
  const nearestFree = (pos, maxR = 6) => {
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

  const aheadFail = { why: '' }; // 诊断：上一次 freeAhead 为什么失败
  /**
   * 端口正前方那一格（带子必须沿端口朝向进出）。
   * 先取 3 m 外那一格：贴着脸走会把同一面墙上其它端口的门口堵死，
   * 留出 3 m 再转弯，隔壁口才有地方出来。3 m 被占就退 2 m、1 m。
   * 再不行就沿法线一直走到 16 m：模板里的机器是零间隙密排的（和参考蓝图 tempz1 一样），
   * 端口往往整排埋在自家块里，出线距离实测 7~15 m。这一段只穿自家块内部，
   * 参考蓝图自己的带子/管子也是这么穿出去的；再往外 A* 就只走空地了。
   */
  const freeAhead = (pos, facing, { lead = 3, maxCells = 24, own = null } = {}) => {
    aheadFail.why = '';
    const cellAt = (d) => ({ ix: ixOf(pos.x) + facing.x * d, iy: iyOf(pos.y) + facing.y * d });
    // 自家的块算能走：端口整排埋在自己块里，只能穿出去
    const open = (k) => blocked[k] === 0 || (own && (owner[k] === own[0] || owner[k] === own[1]));
    // 先退到 3/2/1 m：那几格如果空着就直接出
    for (let d = lead; d >= 1; d--) {
      const c = cellAt(d);
      if (inside(c.ix, c.iy) && open(at(c.ix, c.iy))) return c;
    }
    // 再往外挪：机器/节点占地可以跨，别的线不算硬墙（按 usage 代价让开）
    for (let d = lead + 1; d <= maxCells; d++) {
      const c = cellAt(d);
      if (!inside(c.ix, c.iy)) {
        aheadFail.why = `越界@${d}m`;
        return null;
      }
      if (open(at(c.ix, c.iy))) return c;
    }
    // 都没出去：报最远处那格是谁挡的
    const far = cellAt(maxCells);
    const kk = inside(far.ix, far.iy) ? kind[at(far.ix, far.iy)] : 0;
    aheadFail.why = `${KIND[kk] || '越界'}@${maxCells}m内`;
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

  /** 节点（2×2 m）占的 4 格：(ix..ix+1, iy..iy+1)，节点中心在那块的正中。 */
  const OCC = (ix, iy) => [[ix, iy], [ix + 1, iy], [ix, iy + 1], [ix + 1, iy + 1]];
  const nodeCenter = (ix, iy) => ({ x: (ix + 1) * cell, y: (iy + 1) * cell });
  /** 离 pos 最近的“能放下一个 2×2 m 节点”的位置，占下后返回该点（节点中心）。 */
  const claim = (pos, maxR = 6) => {
    const cx = ixOf(pos.x);
    const cy = iyOf(pos.y);
    const fits = (ix, iy) => OCC(ix, iy).every(([x, y]) => free(x, y));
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
        for (const [ax, ay] of OCC(best.ix, best.iy)) block(ax, ay);
        return nodeCenter(best.ix, best.iy);
      }
    }
    return null;
  };

  /**
   * 节点（分流/合流器）的落点。节点只有一个口朝 `pos`，其余三面都要出线；
   * 塞进机器缝里时垂直于那条缝的两个口必堵（实测 104 条链接死在“口外 3 m 内是机器”）。
   * 所以按“三个方向各能直走多远”打分，优先落进出得去的空地，占地当场占下。
   * @returns {{x:number,y:number,runs:Record<string,number>}|null} runs 按世界方向 "1,0" 等键
   */
  const nodeSpot = (pos, facing, need, { maxR = 14, ring = 8 } = {}) => {
    const si = ixOf(pos.x);
    const sj = iyOf(pos.y);
    const seed = freeAhead(pos, facing);
    if (!seed) return null;
    // 端口常埋在自己块里：从端口前方那格起做一次有限 BFS，节点必须落在够得着的空地
    const key = (ix, iy) => (ix + 8192) * 16384 + (iy + 8192);
    const reach = new Set([key(seed.ix, seed.iy)]);
    const queue = [seed.ix, seed.iy];
    for (let h = 0; h < queue.length && queue.length < 8192; h += 2) {
      const ix = queue[h];
      const iy = queue[h + 1];
      for (const [dx, dy] of DIRS) {
        const x2 = ix + dx;
        const y2 = iy + dy;
        if (Math.hypot(x2 - seed.ix, y2 - seed.iy) > 22) continue;
        if (!free(x2, y2)) continue;
        const k2 = key(x2, y2);
        if (reach.has(k2)) continue;
        reach.add(k2);
        queue.push(x2, y2);
      }
    }
    // 从节点边上一格起沿 dir 能连续走多远（已布的线也算墙：压过去就是交叉）
    const run = (x0, y0, dx, dy) => {
      let n = 0;
      for (let d = 0; d < ring; d++) {
        const x = x0 + dx * d;
        const y = y0 + dy * d;
        if (!inside(x, y) || blocked[at(x, y)] || line[at(x, y)]) break;
        n++;
      }
      return n;
    };
    // 节点占 (ix..ix+1, iy..iy+1)；某方向外侧的那两格（口在节点边上，外面第一格起算）
    const cellsOf = (ix, iy, dx, dy) =>
      dx > 0 ? [[ix + 2, iy], [ix + 2, iy + 1]]
        : dx < 0 ? [[ix - 1, iy], [ix - 1, iy + 1]]
          : dy > 0 ? [[ix, iy + 2], [ix + 1, iy + 2]]
            : [[ix, iy - 1], [ix + 1, iy - 1]];
    let best = null;
    for (let dx = -maxR; dx <= maxR; dx++) {
      for (let dy = -maxR; dy <= maxR; dy++) {
        const ix = si + dx;
        const iy = sj + dy;
        if (!OCC(ix, iy).every(([x, y]) => free(x, y))) continue;
        const runs = {};
        for (const [dx2, dy2] of DIRS) runs[`${dx2},${dy2}`] = Math.max(...cellsOf(ix, iy, dx2, dy2).map(([x, y]) => run(x, y, dx2, dy2)));
        // 单一的那个口（分流器的进 / 合流器的出）朝哪都行，带子会拐；朝回端口那面最省事
        for (const [bx, by] of DIRS) {
          const back = cellsOf(ix, iy, bx, by);
          if (!back.some(([x, y]) => reach.has(key(x, y)))) continue;
          const vals = DIRS.filter(([x, y]) => !(x === bx && y === by))
            .map(([x, y]) => runs[`${x},${y}`])
            .sort((a, b) => b - a);
          const natural = bx === -facing.x && by === -facing.y ? 2.5 : 0;
          const score = vals.slice(0, need).reduce((n, v) => n + v, 0) - 0.12 * Math.hypot(dx, dy) + natural;
          if (!best || score > best.score) best = { score, ix, iy, runs, back: { x: bx, y: by } };
        }
      }
    }
    if (!best) return null;
    for (const [ax, ay] of OCC(best.ix, best.iy)) block(ax, ay);
    return { ...nodeCenter(best.ix, best.iy), runs: best.runs, back: best.back };
  };

  return {
    free, nearestFree, freeAhead, aheadFail, claim, claimRun, nodeSpot, block, cell1, ixOf, iyOf, bounds, blocked, at, nx, ny, minIx, minIy, owner,
    kindAt: (ix, iy) => (inside(ix, iy) ? kind[at(ix, iy)] : -1), KIND, usage, hist, stamp, cell,
  };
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

/** A*：两个栅格点之间，返回拐点折线（世界坐标）。线是软代价，机器是硬墙。 */
export function routeCells(grid, s, t, { turnPenalty = 1.2, histW = 1, presW = 4, own = null } = {}) {
  const { nx, minIx, minIy, blocked, hist, usage, owner } = grid;
  const own0 = own?.[0] ?? -1;
  const own1 = own?.[1] ?? -1;
  // 自己的块（端口所在的那个块）可以穿过去，别人的块是硬墙
  const wall = (k) => blocked[k] !== 0 && owner[k] !== own0 && owner[k] !== own1;
  const key = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const size = nx * Math.max(1, grid.ny);
  const g = new Float64Array(size).fill(Infinity);
  const came = new Int32Array(size).fill(-1);
  const dirIn = new Int8Array(size).fill(-1);
  const done = new Uint8Array(size);
  const sk = key(s.ix, s.iy);
  const tk = key(t.ix, t.iy);
  if (sk === tk) return [grid.cell1(s.ix, s.iy)];
  g[sk] = 0;
  const h = (ix, iy) => Math.abs(ix - t.ix) + Math.abs(iy - t.iy);
  const open = heap();
  open.push({ k: sk, ix: s.ix, iy: s.iy, f: h(s.ix, s.iy) });
  let found = false;
  while (open.size) {
    const cur = open.pop();
    if (done[cur.k]) continue;
    done[cur.k] = 1;
    if (cur.k === tk) {
      found = true;
      break;
    }
    for (const [di, [dx, dy]] of DIRS.entries()) {
      const ix = cur.ix + dx;
      const iy = cur.iy + dy;
      if (ix < minIx || iy < minIy) continue;
      const k = key(ix, iy);
      if (k < 0 || k >= size) continue;
      if (wall(k) || done[k]) continue;
      // 转弯加代价：不加的话等代价路径会走成阶梯，带子碎成一片
      const turn = dirIn[cur.k] >= 0 && dirIn[cur.k] !== di ? turnPenalty : 0;
      const ng = g[cur.k] + 1 + turn + hist[k] * histW + usage[k] * presW;
      if (ng >= g[k] - 1e-9) continue;
      g[k] = ng;
      came[k] = cur.k;
      dirIn[k] = di;
      open.push({ k, ix, iy, f: ng + h(ix, iy) });
    }
  }
  if (!found) return null;
  const cells = [];
  for (let k = tk; k >= 0; k = came[k]) {
    const ix = (k % nx) + minIx;
    const iy = Math.floor(k / nx) + minIy;
    cells.push({ x: ix * CELL, y: iy * CELL });
    if (k === sk) break;
  }
  cells.reverse();
  return compress(cells);
}

/**
 * 端口到端口的一条正交折线：两端都沿端口朝向先走一段直线，中间是栅格 A*。
 * 返回 [{x,y}]（含两端真实端口位置），失败返回 null。
 */
export function orthoPath(grid, from, to, { lead = 3, ...cost } = {}) {
  const own = cost.own ?? null;
  // 接口墙的口（entity 为 null）没有实体、也没有"必须沿朝向出线"的约束：
  // 正前方被机器挡住就从最近的一个空格起头，管子从墙口歪着出去看不出来。
  const pick = (p) => grid.freeAhead(p.pos, p.facing, { lead, own }) ?? (p.entity ? null : grid.nearestFree(p.pos, 8));
  const s = pick(from);
  const t = pick(to);
  if (!s || !t) return null;
  const mid = routeCells(grid, s, t, cost);
  if (!mid) return null;
  return compress([{ x: from.pos.x, y: from.pos.y }, ...mid, { x: to.pos.x, y: to.pos.y }]);
}

/**
 * 把一条折线占的格子记进 usage（同一条线在同一格只算一次）。
 * 带子 2 m 宽、栅格 1 m，按"每格一条线"收口本来就是乐观估计，够用。
 */
export function addUsage(grid, pts, stampId) {
  const { usage, stamp, nx, ny, minIx, minIy } = grid;
  const cell = grid.cell ?? 100;
  if (nx * ny !== usage.length) return;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cell / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const ix = Math.round((a.x + (b.x - a.x) * t) / cell);
      const iy = Math.round((a.y + (b.y - a.y) * t) / cell);
      if (ix < minIx || iy < minIy || ix >= minIx + nx || iy >= minIy + ny) continue;
      const idx = ix - minIx + (iy - minIy) * nx;
      if (stamp[idx] === stampId) continue;
      stamp[idx] = stampId;
      usage[idx]++;
    }
  }
}

/**
 * 诊断：从 s 做一次连通域填充，看 t 在不在里面（尺寸告诉我们是"被围死"还是"起点在死胡同"）。
 */
export function connected(grid, s, t, limit = 2e6) {
  if (!s || !t) return { reach: false, size: 0 };
  const { nx, ny, minIx, minIy, blocked } = grid;
  const key = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const seen = new Uint8Array(nx * ny);
  const q = [s.ix, s.iy];
  seen[key(s.ix, s.iy)] = 1;
  const tk = key(t.ix, t.iy);
  let head = 0;
  let size = 1;
  while (head < q.length && size < limit) {
    const ix = q[head++];
    const iy = q[head++];
    if (key(ix, iy) === tk) return { reach: true, size };
    for (const [dx, dy] of DIRS) {
      const x2 = ix + dx;
      const y2 = iy + dy;
      if (x2 < minIx || y2 < minIy || x2 >= minIx + nx || y2 >= minIy + ny) continue;
      const k = key(x2, y2);
      if (seen[k] || blocked[k]) continue;
      seen[k] = 1;
      size++;
      q.push(x2, y2);
    }
  }
  return { reach: false, size };
}

/**
 * 协商拥塞：每轮全部拆掉重布，重叠格的 hist 加一，直到没有重叠或用完轮数。
 * 返回 { paths, over }（over = 仍重叠的格数修整量，0 表示干净）。
 */
export function negotiate(grid, nets, { rounds = 10, turnPenalty = 1.2, histW = 1, presW = 4 } = {}) {
  let best = null;
  let id = 0;
  for (let round = 0; round < rounds; round++) {
    grid.usage.fill(0);
    const paths = [];
    for (const n of nets) {
      const p = orthoPath(grid, n.from, n.to, { lead: n.lead, turnPenalty, histW, presW, own: n.own });
      paths.push(p);
      if (p) addUsage(grid, p, ++id);
    }
    let over = 0;
    for (const u of grid.usage) if (u > 1) over += u - 1;
    if (process.env.ROUTE_DEBUG) console.error(`    round ${round} over ${over}`);
    if (!best || over < best.over) best = { paths: paths.slice(), over };
    if (over === 0) break;
    for (let k = 0; k < grid.usage.length; k++) if (grid.usage[k] > 1) grid.hist[k] += grid.usage[k] - 1;
  }
  // 把最优解重新记进 usage，后面的批次（低层/短跳）会按代价让开
  grid.usage.fill(0);
  for (const p of best.paths) if (p) addUsage(grid, p, ++id);
  return best;
}

/** 去掉重复点与共线的中间点。 */
export function compress(points) {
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

export { CELL, DIRS };
