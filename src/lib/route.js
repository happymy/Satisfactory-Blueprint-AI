// 一层之内的正交布线：1 m 栅格 A*，按多层板的"协商拥塞"收口（PathFinder, FPGA 1995）。
//
// 硬障碍 = 机器占地 / 电线杆 / 分合流器 / 竖井。**已布的线不算硬障碍**：
// 每格记 usage（本轮几条线在用）和 hist（历史争用，只增不减），代价
//   c = 1 + 转弯 + hist×histW + usage×presW
// 每轮把所有线全部拆掉重布，重叠的格子 hist 加一；几轮后自然收敛到"每格一条线"。
// 这样先布先得的问题消失，也就不用靠"加大机器盒子"去逼出走廊。
const CELL = 100;
// 口本身被机器盒子罩住时，最多沿朝向穿出这么多米再起步（模板盒比真实网格大一圈）
const SPILL = 800;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

export function makeGrid({ bounds, blocks = [], poles = [], cell = CELL }) {
  const minIx = Math.floor(bounds.minX / cell);
  const minIy = Math.floor(bounds.minY / cell);
  const nx = Math.round((bounds.maxX - bounds.minX) / cell) + 1;
  const ny = Math.round((bounds.maxY - bounds.minY) / cell) + 1;
  const blocked = new Uint8Array(nx * ny);
  // 机器格：`blocked` 是机器**本体**（带子绝对不能进），`ring` 是本体外扩 1 m 的净距带
  // （带子可以走，但加代价绕开）。端口就长在机器边界上，出口第一格必然落在净距带里，
  // 把它当硬墙会让所有端口都"出不去"；本体当墙既能穿过净距带出线，又不会穿机器。
  const ring = new Uint8Array(nx * ny);
  // 障碍的种类（只为诊断用）：1 机器 / 2 电线杆 / 3 分合流器 / 4 已布的线
  const KIND = ['', '机器', '电线杆', '分合流器', '线'];
  const kind = new Uint8Array(nx * ny);
  // 诊断用：这一格是哪台机器占的（-1 = 不是机器）
  const who = new Int32Array(nx * ny).fill(-1);
  const whoNames = [];
  const whoOf = (name) => {
    if (!name) return -1;
    let i = whoNames.indexOf(name);
    if (i < 0) i = whoNames.push(name) - 1;
    return i;
  };
  // line = 已经布好的线占的格子：这类障碍不能从上面跨过去（跨过去就是交叉），
  // 机器/节点的占地可以跨——端口本来就在自己机器被放大的占地里。
  const line = new Uint8Array(nx * ny);
  const at = (ix, iy) => ix - minIx + (iy - minIy) * nx;
  const inside = (ix, iy) => ix >= minIx && ix < minIx + nx && iy >= minIy && iy < minIy + ny;
  const fill = (rect, grow = 0, what = 1, hard = true, name = null) => {
    const x0 = Math.ceil((rect.minX - grow) / cell);
    const x1 = Math.floor((rect.maxX + grow) / cell);
    const y0 = Math.ceil((rect.minY - grow) / cell);
    const y1 = Math.floor((rect.maxY + grow) / cell);
    for (let ix = x0; ix <= x1; ix++)
      for (let iy = y0; iy <= y1; iy++)
        if (inside(ix, iy)) {
          const k = at(ix, iy);
          if (hard) blocked[k] = 1;
          else if (!blocked[k]) ring[k] = 1;
          kind[k] = what;
          if (what === 1) who[k] = whoOf(name);
        }
  };
  for (const b of blocks) {
    fill(b, 0, 1, false, b.who); // 外扩盒 = 净距带
    if (b.core) fill(b.core, 0, 1, true, b.who);
    else fill(b, 0, 1, true, b.who); // 没给本体就整块当墙（分合流器/竖井等）
  }
  for (const p of poles) fill({ minX: p.x - 100, minY: p.y - 100, maxX: p.x + 100, maxY: p.y + 100 }, 0, 2);
  // 「空」= 不在机器本体、也不在净距带里：节点/竖井落点和端口正面都按这个判。
  // 走线（A*）另有规则：本体是墙，净距带只加代价。
  const free = (ix, iy) => inside(ix, iy) && blocked[at(ix, iy)] === 0 && ring[at(ix, iy)] === 0;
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
  // pad = 本轮被几条线的**两侧 1 m** 覆盖（带子宽 2 m）：只进代价，不算重叠，
  // 否则垂直交叉点旁边那一格会被当成重叠，逼着线绕开交叉、反而撞出更多交叉。
  const usage = new Int16Array(nx * ny);
  const pad = new Int16Array(nx * ny);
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
   * 端口正前方 lead 米处那一格。这一路上不能有机器**本体**：带子不能穿机器。
   * 净距带里可以走（端口本来就长在机器边界上，第一格必然在净距带里），
   * 否则每个端口都会"出不去"。
   *
   * 例外：模板里的机器/分合流器是按真实网格摆的，盒子（clearance）比网格大一圈，
   * 常把口本身罩在盒子里（如精炼厂的口在盒内 3 m、楼层上的分合流器 21 m 高）。
   * 这种口沿朝向直线穿出盒子起步——否则整块模板的链接全部"口被堵"。
   * 只要口自己没被罩住，就严格按 lead 查，不会多穿任何机器。
   */
  const freeAhead = (pos, facing, { lead = 3, self = null } = {}) => {
    aheadFail.why = '';
    const ix0 = ixOf(pos.x);
    const iy0 = iyOf(pos.y);
    const spill = inside(ix0, iy0) && blocked[at(ix0, iy0)] !== 0 && kind[at(ix0, iy0)] === 1;
    if (spill) {
      for (let d = 1; d <= SPILL; d++) {
        const ix = ix0 + facing.x * d;
        const iy = iy0 + facing.y * d;
        if (!inside(ix, iy)) {
          aheadFail.why = `越界@${d}m`;
          return null;
        }
        if (blocked[at(ix, iy)] === 0) return { ix, iy };
      }
      aheadFail.why = `盒子>${SPILL}m`;
      return null;
    }
    let c = null;
    for (let d = 1; d <= lead; d++) {
      c = { ix: ix0 + facing.x * d, iy: iy0 + facing.y * d };
      if (!inside(c.ix, c.iy)) {
        aheadFail.why = `越界@${d}m`;
        return null;
      }
      const k = at(c.ix, c.iy);
      if (blocked[k] !== 0) {
        const n = whoNames[who[k]];
        const tag = n ? `${String(n).replace(/^Build_|_C_\d+$/g, '')}${n === self ? '<自己>' : ''}` : '';
        aheadFail.why = `${KIND[kind[k]]}${tag ? `(${tag})` : ''}@${d}m`;
        return null;
      }
    }
    return c;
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
  /**
   * 节点（2×2 m）能不能落在这里：四个边的口是它的接线起点，外面**那一圈格子必须真空着**，
   * 否则带子从口里 1 m 就是机器本体（实测 183 处分流器 / 91 处合流器死在这）。
   */
  const SKIRT = [[-1, 0], [-1, 1], [2, 0], [2, 1], [0, -1], [1, -1], [0, 2], [1, 2]];
  const nodeFits = (ix, iy) =>
    OCC(ix, iy).every(([x, y]) => free(x, y)) && SKIRT.every(([dx, dy]) => inside(ix + dx, iy + dy) && !blocked[at(ix + dx, iy + dy)]);

  /** 离 pos 最近的“能放下一个 2×2 m 节点”的位置，占下后返回该点（节点中心）。 */
  const claim = (pos, maxR = 6) => {
    const cx = ixOf(pos.x);
    const cy = iyOf(pos.y);
    const fits = nodeFits;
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
    // 从节点边上一格起沿 dir 能连续走多远（已布的线也算墙：压过去就是交叉）。
    // 机器**本体**是墙，净距带可以走（和 A* 同一套规则），否则 5 m 宽的过道里
    // 节点只有两面能出线，三进口的合流器永远找不到位置。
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
        if (!nodeFits(ix, iy)) continue;
        const runs = {};        for (const [dx2, dy2] of DIRS) runs[`${dx2},${dy2}`] = Math.max(...cellsOf(ix, iy, dx2, dy2).map(([x, y]) => run(x, y, dx2, dy2)));
        // 单一的那个口（分流器的进 / 合流器的出）朝哪都行，带子会拐；朝回端口那面最省事
        for (const [bx, by] of DIRS) {
          const back = cellsOf(ix, iy, bx, by);
          if (!back.some(([x, y]) => reach.has(key(x, y)))) continue;
          const vals = DIRS.filter(([x, y]) => !(x === bx && y === by))
            .map(([x, y]) => runs[`${x},${y}`])
            .sort((a, b) => b - a);
          const natural = bx === -facing.x && by === -facing.y ? 2.5 : 0;
          // 口外第一格空着还不够：带子要直着出去 2 m 才能转弯，跑不满 2 格的口重罚
          const score = vals.slice(0, need).reduce((n, v) => n + (v >= 2 ? v : v - 20), 0) - 0.12 * Math.hypot(dx, dy) + natural;
          if (!best || score > best.score) best = { score, ix, iy, runs, back: { x: bx, y: by } };
        }
      }
    }
    if (!best) return null;
    for (const [ax, ay] of OCC(best.ix, best.iy)) block(ax, ay);
    return { ...nodeCenter(best.ix, best.iy), runs: best.runs, back: best.back };
  };

  return {
    free, nearestFree, freeAhead, aheadFail, claim, claimRun, nodeSpot, block, cell1, ixOf, iyOf, bounds, blocked, ring, kind, at, nx, ny, minIx, minIy,
    kindAt: (ix, iy) => (inside(ix, iy) ? kind[at(ix, iy)] : -1), KIND, usage, pad, hist, stamp, cell,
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
export function routeCells(grid, s, t, { turnPenalty = 1.2, histW = 1, presW = 4, ringW = 6 } = {}) {
  const { nx, minIx, minIy, blocked, ring, hist, usage, pad } = grid;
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
      if (blocked[k] || done[k]) continue;
      // 转弯加代价：不加的话等代价路径会走成阶梯，带子碎成一片
      const turn = dirIn[cur.k] >= 0 && dirIn[cur.k] !== di ? turnPenalty : 0;
      const ng = g[cur.k] + 1 + turn + hist[k] * histW + usage[k] * presW + pad[k] * presW * 0.5 + (ring[k] ? ringW : 0);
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
  // 接口墙的口（entity 为 null）没有实体、也没有"必须沿朝向出线"的约束：
  // 正前方被机器挡住就从最近的一个空格起头，管子从墙口歪着出去看不出来。
  // 先试完整 lead；口外 2~3 m 有机器本体时退到 1 m 起步（带子从口里出来就转，
  // 游戏允许，只是不好看）。节点塞在机器缝里时只有 1 m 空间，不退这一步整条链接就废了。
  const pick = (p) => {
    for (const l of lead > 1 ? [lead, 1] : [lead]) {
      const c = grid.freeAhead(p.pos, p.facing, { lead: l, self: p.self ?? null });
      if (c) return c;
    }
    return p.entity ? null : grid.nearestFree(p.pos, 8);
  };
  const s = pick(from);
  const t = pick(to);
  // 两个口面对面、只隔 1~4 m（典型：机器出口 ↔ 旁边的合流器进口）：中间根本没有空格，
  // A* 起不了步，但游戏里这根带子就是直接连过去。沿直线查一下没穿机器本体就行。
  // 实测给这条直线也加拥塞检查会更糟（带子 1435→1605 根、交叉 130→171）：
  // 这类短接头本来就没地方绕，逼它绕只会绕到别人身上。
  const hop = facingHop(grid, from, to);
  if (hop) return hop;
  if (!s || !t) return null;
  const mid = routeCells(grid, s, t, cost);
  if (!mid) return null;
  return compress([{ x: from.pos.x, y: from.pos.y }, ...mid, { x: to.pos.x, y: to.pos.y }]);
}

/** 两个口正对、距离 1~4 m、直线上没有机器本体 → 直接两点连过去。 */
function facingHop(grid, from, to) {
  const dx = to.pos.x - from.pos.x;
  const dy = to.pos.y - from.pos.y;
  const d = Math.hypot(dx, dy);
  if (d < 100 || d > 400) return null;
  const ux = dx / d;
  const uy = dy / d;
  if (from.facing.x * ux + from.facing.y * uy < 0.7) return null;
  if (to.facing.x * -ux + to.facing.y * -uy < 0.7) return null;
  for (let f = 0.25; f < 0.8; f += 0.125) {
    const ix = grid.ixOf(from.pos.x + dx * f);
    const iy = grid.iyOf(from.pos.y + dy * f);
    if (grid.blocked[grid.at(ix, iy)]) return null; // 中间夹着机器本体
  }
  return [{ x: from.pos.x, y: from.pos.y }, { x: to.pos.x, y: to.pos.y }];
}

/**
 * 把一条折线占的格子记进 usage（同一条线在同一格只算一次）。
 * 带子 2 m 宽、栅格 1 m，按"每格一条线"收口本来就是乐观估计，够用。
 */
export function addUsage(grid, pts, stampId) {
  const { usage, pad, stamp, nx, ny, minIx, minIy } = grid;
  const cell = grid.cell ?? 100;
  if (nx * ny !== usage.length) return;
  // 带子宽 2 m：沿法线那一格也被它罩着。只记进 pad（纯代价），平行线自然会隔 2 m，
  // 但垂直交叉不会因此被当成重叠。
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    let ox = 0;
    let oy = 0;
    if (len > 1e-6) {
      let px = -(b.y - a.y) / len;
      let py = (b.x - a.x) / len;
      if (px < -1e-9 || (Math.abs(px) < 1e-9 && py < 0)) {
        px = -px;
        py = -py;
      }
      ox = Math.round(px);
      oy = Math.round(py);
    }
    const n = Math.max(1, Math.ceil(len / (cell / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const ix = Math.round((a.x + (b.x - a.x) * t) / cell);
      const iy = Math.round((a.y + (b.y - a.y) * t) / cell);
      if (ix < minIx || iy < minIy || ix >= minIx + nx || iy >= minIy + ny) continue;
      const idx = ix - minIx + (iy - minIy) * nx;
      if (stamp[idx] === stampId) continue;
      stamp[idx] = stampId;
      usage[idx]++;
      // 带子宽 2 m：法线那一格也算它的占位。实测两侧都标会让线到处绕：
      // 带子 1435→1605 根、交叉 130→171，只换来 1 m 平行线 38→33 处，不值。
      // 只标一侧（方向无关，固定取法线正方向），另一侧靠 usage 兜着。
      const x = ix + ox;
      const y = iy + oy;
      if (ox || oy) {
        if (x >= minIx && y >= minIy && x < minIx + nx && y < minIy + ny) pad[x - minIx + (y - minIy) * nx]++;
      }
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
    grid.pad.fill(0);
    const paths = [];
    for (const n of nets) {
      const p = orthoPath(grid, n.from, n.to, { lead: n.lead, turnPenalty, histW, presW });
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
  grid.pad.fill(0);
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
