// 块间物流：同层用传送带 / 管道接起来，跨层走竖井（升降机 / 竖管）。
//
// 每个分块对外只有 1 个固体进口（分流器 Input1）和 1 个固体出口（合流器 Output1），
// 但一个产品往往有多个生产块、多个消费块，所以要补分流/合流节点：
//   · 一个出口喂 n 个消费块 → 串 n-1 个分流器；
//   · 一个进口吃 k 个生产块 → 串 k-1 个合流器。
// 一条带子只走一种物料（不许混带，混了就要处理溢出的问题）。
//
// 走线（2026-11 重写）：
//   · 一层一个 1 m 栅格，机器占地 / 电线杆 / 分合流器 / 竖井都是硬障碍；
//     已经布好的线不是硬障碍，而是按"占用/历史争用"算代价，多轮全拆重布收敛（协商拥塞）。
//   · 三个高度档 = 多层板的走线层：1 = 沿 X、2 = 沿 Y，各占一个**绝对巡航平面**
//     （层底 + 80 的整数倍）。每条直段按自己的方向挑平面，坡只出现在直段开头，
//     到位后平走到段尾，所以垂直相交的两条线在高度上必然差 80 cm。
//     参考蓝图 tempz1 的带子层间距就是 0.6~0.8 m，跨层靠升降机，不靠长坡。
//   · 端口必须沿朝向**直着**出线，路上不能有机器：带子不能穿机器，
//     所以端口埋在自家块里就直接判失败（换口 / 报没布通），不硬穿。
//   · 两端沿端口朝向先走一段直线再转弯（游戏按端口方向重算走向，斜插会把分/合流器拧 90°）。
//   · 所有对外接口（进水 / 进油 / 进氮气 / 副产出口）统一排在最底层 -Y 边的接口墙上，
//     一条管线一个口，按物料分组排队，方便从外面接。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { addBelts, rotateXY } from './belt.js';
import { addPipes } from './pipe.js';
import { buildLift, pickLiftLevel, placePassthrough, setLiftPassthroughs } from './lift.js';
import { collectPorts, MERGER_PATH, SPLITTER_PATH } from './ports.js';
import { connected, compress, makeGrid, negotiate } from './route.js';

const FLUIDS = new Set([
  'water', 'crude-oil', 'heavy-oil-residue', 'polymer-resin', 'fuel', 'liquid-turbofuel',
  'liquid-biofuel', 'sulfuric-acid', 'nitric-acid', 'alumina-solution', 'nitrogen-gas',
  'rocket-fuel', 'dark-matter-residue', 'liquid-dark-matter-residue', 'dissolved-silica',
  'excited-photonic-matter',
]);

// 走线高度档（cm，相对端口高度）。这是 PCB 的"走线层"：
//   1 = 沿 X 的主干     2 = 沿 Y 的主干     （0 = 端口平面，只作为"抬不上去"时的退路）
// 档间差 200 cm：老的电池蓝图实测走线高度按 2 m 步进（150/250/550/750/950/1150），
// 200 远大于审计的 60 cm 判据，垂直交叉的两条线不可能被算成碰撞。
const BANDS = [0, 200, 400]; // 三档（值是档高，栅格每档一张；档 0 的栅格留着当"整层地形"用）
const NEGOTIATE_ROUNDS = 25;
// 转弯代价：等代价时 A* 会走成阶梯，一段 10 m 的路能拐 6 次、碎成 7 根带子。
// 抬高转弯代价，路径自然变成"长直段 + 少数拐角"，横平竖直也才看得过去。
const TURN_PENALTY = 8;
// 已被别的线占的格子值多少「绕路」：原来 4，绕 4 格就宁可直接穿过去，
// 实测同 band 残重叠 711 格（同平面 XY 重叠 = 实打实的穿模）。
const PRES_W = 30;
const IFACE_STEP = 200; // 接口墙上相邻两个口间距

const shareOf = (e) => {
  const total = e.step.clocks.reduce((a, c) => a + c, 0) || 1;
  return e.clocks.reduce((a, c) => a + c, 0) / total;
};

// 分/合流器自己的口（与 ports.json 一致）：节点按 yaw 转，口的位置和朝向跟着转。
const NODE_PORT = {
  merger: { Input1: { x: -100, y: 0 }, Input2: { x: 0, y: 100 }, Input3: { x: 0, y: -100 }, Output1: { x: 100, y: 0 } },
  splitter: { Input1: { x: -100, y: 0 }, Output1: { x: 100, y: 0 }, Output2: { x: 0, y: 100 }, Output3: { x: 0, y: -100 } },
};

const DEG = 180 / Math.PI;
/** 诊断用：打印端口周围 9×9 m 的栅格（# 机器本体 / r 净距带 / n 节点 / | 已布的线 / . 空） */
const gridMap = (grid, pos, facing) => {
  if (!grid) return '';
  const cx = grid.ixOf(pos.x);
  const cy = grid.iyOf(pos.y);
  const ax = cx + (facing?.x ?? 0);
  const ay = cy + (facing?.y ?? 0);
  const rows = [];
  for (let dy = 4; dy >= -4; dy--) {
    let s = '';
    for (let dx = -4; dx <= 4; dx++) {
      const ix = cx + dx;
      const iy = cy + dy;
      if (ix < grid.minIx || iy < grid.minIy || ix >= grid.minIx + grid.nx || iy >= grid.minIy + grid.ny) {
        s += '?';
        continue;
      }
      if (ix === cx && iy === cy) s += 'P';
      else if (ix === ax && iy === ay) s += 'A';
      else {
        const k = grid.at(ix, iy);
        s += grid.blocked[k] ? (grid.kind?.[k] === 3 ? 'n' : '#') : grid.ring[k] ? 'r' : '·';
      }
    }
    rows.push(`    ${s}`);
  }
  return rows.join('\n') + '\n';
};
const axis = (v) => {
  if (Math.hypot(v.x, v.y) < 1e-6) return { x: 1, y: 0 };
  return Math.abs(v.x) >= Math.abs(v.y) ? { x: Math.sign(v.x), y: 0 } : { x: 0, y: Math.sign(v.y) };
};
const yawOf = (v) => Math.round(Math.atan2(v.y, v.x) * DEG) % 360;

const dedupe = (pts) =>
  pts.filter(
    (p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y, p.z - pts[i - 1].z) > 25,
  );

const span = (pts) =>
  pts.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - pts[i].x, p.y - pts[i].y, p.z - pts[i].z), 0);

/**
 * 一台机器的水平包围盒（建筑只有 yaw）。
 *
 * 用 clearance 的 min/max 而不是 footprint 的 w/d：clearance 盒相对机器原点是不对称的
 * （例：抽水机 y 从 -500 到 +1300），按 w/d 居中摆会把盒子整体挪位，
 * 一半的机器会凭空多出/少掉 1~4 m 的走廊。
 * grow 是给带子留的净距：块与块之间只有 2×pad（默认 5 m），grow 取 200 时
 * 隔壁机器的盒子已经把整条缝吃掉，端口前 3~6 m 全是障碍、出不去；
 * 取 100 才留得下 1~2 格走廊（贴机走线，和参考蓝图一致）。
 */
const boxOf = (o, machineByPath, grow = 100) => {
  const m = machineByPath.get(o.typePath);
  const c = m?.clearance;
  if (!c) return null;
  const f = c.footprint;
  const lo = c.min && c.max ? { x: c.min.x * 100, y: c.min.y * 100 } : { x: (-f.w * 100) / 2, y: (-f.d * 100) / 2 };
  const hi = c.min && c.max ? { x: c.max.x * 100, y: c.max.y * 100 } : { x: (f.w * 100) / 2, y: (f.d * 100) / 2 };
  const t = o.transform.translation;
  const q = o.transform.rotation;
  const yaw = 2 * Math.atan2(q?.z ?? 0, q?.w ?? 1);
  const cs = Math.cos(yaw);
  const sn = Math.sin(yaw);
  const rect = (g) => {
    const xs = [];
    const ys = [];
    for (const [px, py] of [[lo.x, lo.y], [hi.x, lo.y], [hi.x, hi.y], [lo.x, hi.y]]) {
      xs.push(t.x + px * cs - py * sn);
      ys.push(t.y + px * sn + py * cs);
    }
    return { minX: Math.min(...xs) - g, minY: Math.min(...ys) - g, maxX: Math.max(...xs) + g, maxY: Math.max(...ys) + g };
  };
  // core = 机器本体（带子绝对不能进）；返回的盒子是本体外扩 grow 的净距带（走线可穿、加代价）
  const core = rect(0);
  return { ...rect(grow), core };
};

/**
 * 2D 折线 → 3D。游戏规则只有两条：**每段坡度 ≤ 35°**，每段不能太短。
 * 所以高度不能按“每一小段”算坡：拐角后面常接一段 60~70 cm 的短段，
 * 80 cm 的抬升挤在里面就是 1.16 的坡（游戏直接拒绝）。这里按**整条直段**算：
 * 坡只出现在直段开头，到位后平走到段尾，换向时高度已经稳定。
 */
// 33° → 28°：圆角把直角切成圆弧后，坡上那一段的水平投影缩短到 1/1.27，
// 局部坡度会涨到名义值的 1.27 倍（0.65 实测 0.83，游戏报"太陡"）。0.5×1.27 = 0.63 留余量。
const MIN_STEP = 100; // 段短于 1 m 时游戏会改写走向
const VSTEP_MIN = 150; // 竖直段两侧至少留的直段（升降机要落在直段中间）

/** 去掉“近重合 + 近共线”的中间点：否则高度只能在这几厘米里完成，坡度必然爆表。 */
const cleanPath = (pts) => {
  const P = compress(pts);
  const out = [];
  for (const p of P) {
    while (out.length >= 2) {
      const a = out[out.length - 2];
      const b = out[out.length - 1];
      const ab = Math.hypot(b.x - a.x, b.y - a.y);
      if (ab < 1 || Math.hypot(p.x - b.x, p.y - b.y) >= MIN_STEP) break;
      const perp = Math.abs((b.x - a.x) * (p.y - b.y) - (b.y - a.y) * (p.x - b.x)) / ab;
      if (perp >= 20) break;
      out.pop();
    }
    out.push(p);
  }
  return out;
};

// 45° 切角：老的电池蓝图实测 16 段斜线，长 264~287 cm（2×2 m 的对角线 283）。
// 水平直角拐点沿两边各退 200 cm，插一段 45° 斜线，再被 splinePath 圆成弧。
const CHAMFER = 200;

/**
 * 水平直角拐点切 45°。竖直段旁边的拐点不切（升降机两个嘴必须落在直段中间），
 * 两侧直段各留 ≥ CHAMFER + MIN_STEP，切完还剩 1 m 直段。
 * 一段两头都切时两头各吃 200，所以这一段的长度要 ≥ 500 —— 否则两个切点会互相越过，
 * 折线在拐角处倒退 100 cm（实测：300 cm 的台阶被切成了 45° 的锯齿）。
 */
export function chamferCorners(pts) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  let taken = 0; // 当前这一段开头已经被上一个切角吃掉多少
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1];
    const p = pts[i];
    const b = pts[i + 1];
    const hIn = Math.hypot(p.x - a.x, p.y - a.y);
    const hOut = Math.hypot(b.x - p.x, b.y - p.y);
    const flat = Math.abs(p.z - a.z) < 1 && Math.abs(b.z - p.z) < 1;
    if (flat && hIn - taken >= CHAMFER + MIN_STEP && hOut >= CHAMFER + MIN_STEP) {
      const uIn = { x: (p.x - a.x) / hIn, y: (p.y - a.y) / hIn };
      const uOut = { x: (b.x - p.x) / hOut, y: (b.y - p.y) / hOut };
      if (Math.abs(uIn.x * uOut.y - uIn.y * uOut.x) > 0.99) {
        out.push({ x: p.x - uIn.x * CHAMFER, y: p.y - uIn.y * CHAMFER, z: p.z });
        out.push({ x: p.x + uOut.x * CHAMFER, y: p.y + uOut.y * CHAMFER, z: p.z });
        taken = CHAMFER;
        continue;
      }
    }
    out.push(p);
    taken = 0;
  }
  out.push(pts.at(-1));
  return out;
}

// 交叉驼峰：两条同高度的线在 XY 相交时，把其中一条抬起来 —— 抬升与落下都是**竖直段**
// （带子 = 升降机、管道 = 竖管），中间是一段平顶，游戏里就是一座"门"形小桥。
// 抬升高度取 300：巡航平面是 200 的整数倍，300 离任何一条巡航平面都 ≥ 100（审计判据 60）。
const HUMP_H = 300;
const HUMP_HALF = 200; // 平顶半宽：游戏最小转弯半径 2 m，桥面至少留两个 2 m 才像样
const HUMP_ROOM = 200; // 竖直段到直段端头的净距

/** 折线里的水平直段（竖直段跳过）。 */
const runsOf = (points) => {
  const out = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1) continue;
    if (Math.abs(b.z - a.z) > 1) continue;
    out.push({ a, b, i });
  }
  return out;
};

const segCross = (A, B) => {
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const x1 = cross(A.a, A.b, B.a);
  const x2 = cross(A.a, A.b, B.b);
  const x3 = cross(B.a, B.b, A.a);
  const x4 = cross(B.a, B.b, A.b);
  if (!(x1 * x2 < 0 && x3 * x4 < 0)) return null;
  const den = (A.b.x - A.a.x) * (B.b.y - B.a.y) - (A.b.y - A.a.y) * (B.b.x - B.a.x);
  if (Math.abs(den) < 1e-9) return null;
  const t = ((B.a.x - A.a.x) * (B.b.y - B.a.y) - (B.a.y - A.a.y) * (B.b.x - B.a.x)) / den;
  return { x: A.a.x + (A.b.x - A.a.x) * t, y: A.a.y + (A.b.y - A.a.y) * t, t };
};

/**
 * 在 link 的交叉点 at 处塞一座"门"形驼峰：
 *   …平走(z) → 竖升(z+H) → 平顶(z+H) → 竖降(z) → 平走(z)…
 * 只在交叉点所在的水平直段里插；两侧净距不够就放弃（换另一条线抬）。
 */
function insertHump(link, at) {
  const P = link.points;
  for (let i = 1; i < P.length; i++) {
    const a = P[i - 1];
    const b = P[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1 || Math.abs(b.z - a.z) > 1) continue;
    const t = ((at.x - a.x) * dx + (at.y - a.y) * dy) / (len * len);
    if (t <= 0 || t >= 1) continue;
    if (Math.hypot(at.x - (a.x + dx * t), at.y - (a.y + dy * t)) > 2) continue;
    const u = len * t;
    if (u < HUMP_HALF + HUMP_ROOM || len - u < HUMP_HALF + HUMP_ROOM) return false;
    const ux = dx / len;
    const uy = dy / len;
    const p = (d, z) => ({ x: a.x + ux * d, y: a.y + uy * d, z });
    P.splice(
      i,
      0,
      p(u - HUMP_HALF, a.z),
      p(u - HUMP_HALF, a.z + HUMP_H),
      p(u + HUMP_HALF, a.z + HUMP_H),
      p(u + HUMP_HALF, a.z),
    );
    return true;
  }
  return false;
}

/** 同高度（z 差 ≤60）、XY 相交的两条水平直段。 */
function findCrossings(links) {
  const runs = [];
  for (const l of links) if (l.points?.length >= 2) for (const r of runsOf(l.points)) runs.push({ ...r, l });
  const out = [];
  for (let i = 0; i < runs.length; i++)
    for (let j = i + 1; j < runs.length; j++) {
      const A = runs[i];
      const B = runs[j];
      if (A.l === B.l) continue;
      if (Math.abs(A.a.z - B.a.z) > 60) continue;
      const at = segCross(A, B);
      if (at) out.push({ A, B, at });
    }
  return out;
}

function addCrossingHumps(links) {
  const before = findCrossings(links).length;
  let made = 0;
  for (let round = 0; round < 8; round++) {
    const found = findCrossings(links);
    if (!found.length) break;
    let fixed = 0;
    for (const c of found) {
      // 抬"直段更长"的那条：竖直段要落在直段中间
      const room = (s) =>
        Math.min(Math.hypot(c.at.x - s.a.x, c.at.y - s.a.y), Math.hypot(c.at.x - s.b.x, c.at.y - s.b.y));
      const order = room(c.B) > room(c.A) ? [c.B, c.A] : [c.A, c.B];
      for (const s of order) {
        if (!insertHump(s.l, c.at)) continue;
        s.l.humped = true;
        fixed += 1;
        made += 1;
        break;
      }
    }
    if (!fixed) break;
  }
  return { before, made, after: findCrossings(links).length };
}

/** 驼峰塞不下的交叉：把整条线抬到 plane+240（竖段位置不变，只改高度）。 */
function shiftCrossings(links) {
  let moved = 0;
  for (let round = 0; round < 4; round++) {
    const found = findCrossings(links);
    if (!found.length) break;
    let fixed = 0;
    for (const c of found) {
      for (const l of [c.A.l, c.B.l]) {
        if (!l.raw || l.humped || l.shifted) continue;
        const p = stairPath(l.raw, l.z0, l.z1, l.px + HUMP_H, l.py + HUMP_H);
        if (!p) continue;
        l.points = p;
        l.shifted = true;
        fixed += 1;
        moved += 1;
        break;
      }
    }
    if (!fixed) break;
  }
  return moved;
}

/**
 * 折线 → 带高度：**每段按自己的方向挑巡航平面**（沿 X 的段走 px、沿 Y 的段走 py），
 * 方向变了就在拐角前用一段竖直跳换平面。这样任意两条垂直相交的线永远差 80 cm，
 * 不会出现"同一高度交叉"。
 * 竖直段只能落在水平直段中间（两侧各留 VSTEP_MIN）：升降机两个嘴在同一根竖轴上，
 * 上下两截带子必须沿同一条直线进出。段太短放不下就留在这个平面，下一段再换。
 */
const stairPath = (pts, z0, z1, px, py) => {
  const P = cleanPath(pts);
  if (P.length < 2) return null;
  const lens = P.slice(1).map((b, i) => Math.hypot(b.x - P[i].x, b.y - P[i].y));
  const n = lens.length;
  if (lens.reduce((a, b) => a + b, 0) < 1) return null;
  const startD = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    startD.push(acc);
    acc += lens[i];
  }
  const total = acc;
  const at = (d) => {
    let a = 0;
    for (let i = 0; i < n; i++) {
      if (a + lens[i] >= d - 1e-6 || i === n - 1) {
        const t = lens[i] < 1e-6 ? 0 : (d - a) / lens[i];
        return { x: P[i].x + (P[i + 1].x - P[i].x) * t, y: P[i].y + (P[i + 1].y - P[i].y) * t };
      }
      a += lens[i];
    }
    return { x: P.at(-1).x, y: P.at(-1).y };
  };
  const steps = [];
  let h = z0;
  let last = -1e9; // 上一个竖直段的弧长位置
  const put = (d, to) => {
    steps.push({ d, from: h, to });
    h = to;
    last = d;
  };
  const room = (d) => d >= last + VSTEP_MIN;
  for (let i = 0; i < n; i++) {
    // 最后一段直接贴目标高度（进端口），不在这一段里抬
    const alongX = Math.abs(P[i + 1].x - P[i].x) >= Math.abs(P[i + 1].y - P[i].y);
    const want = i === n - 1 ? z1 : Math.max((alongX ? px : py) || px || py || 0, z0, z1);
    if (Math.abs(want - h) < 1) continue;
    // 抬/落在段尾前 VSTEP_MIN（拐角本身就在新平面上）；首段抬早一点，别贴着端口高度跑长路
    const dEnd = startD[i] + lens[i] - VSTEP_MIN;
    const dStart = startD[i] + VSTEP_MIN;
    const opts = i === 0 ? [dStart, dEnd] : [dEnd, dStart];
    for (const d of opts) {
      if (d <= startD[i] + 1 || d >= startD[i] + lens[i] - 1 || !room(d)) continue;
      put(d, want);
      break;
    }
  }
  // 收尾：落到目标端口高度。优先落在最后一段的段尾前；塞不下就落在段尾（= 端口正上方，
  // 升降机直接竖到端口）——否则带子会悬在巡航平面上，接不上端口（实测 7 处差 4.6~23.8 m）。
  if (Math.abs(z1 - h) > 1) {
    for (let i = n - 1; i >= 0 && Math.abs(z1 - h) > 1; i--) {
      const end = startD[i] + lens[i];
      for (const d of [end - VSTEP_MIN, startD[i] + VSTEP_MIN, end, startD[i]]) {
        if (d < startD[i] - 1 || d > end + 1 || !room(d)) continue;
        put(d, z1);
        break;
      }
    }
  }
  const out = [];
  const emit = (p, z) => {
    const lastP = out.at(-1);
    if (lastP && Math.hypot(p.x - lastP.x, p.y - lastP.y) < 1e-6 && Math.abs(z - lastP.z) < 1e-6) return;
    out.push({ x: p.x, y: p.y, z });
  };
  let si = 0;
  let z = z0;
  const flush = (d) => {
    while (si < steps.length && steps[si].d <= d + 1e-6) {
      const s = steps[si];
      si += 1;
      emit(at(s.d), s.from);
      emit(at(s.d), s.to);
      z = s.to;
    }
  };
  emit(P[0], z0);
  flush(0);
  let d = 0;
  for (let i = 1; i < P.length; i++) {
    d += lens[i - 1];
    flush(d);
    emit(P[i], z);
  }
  flush(total);
  return out;
};

/**
 * @param {{entries: object[], layers: object[], layerRect: object[], poles: object[], serial: () => number, crossLayer?: boolean}} opts
 */
export function addTransport(schema, game, { entries, layers, layerRect, poles = [], rings = [], serial, crossLayer = true }) {
  const out = {
    belts: [],
    pipes: [],
    nodes: [],
    lifts: [],
    passthroughs: [],
    holes: [],
    interface: [],
    problems: [],
    stats: { links: 0, belts: 0, splitters: 0, mergers: 0, length: 0, bands: {} },
  };
  const machineByPath = new Map(Object.values(game.machines).map((m) => [m.buildPath, m]));
  entries.forEach((e, i) => {
    e.idx = i;
  });
  const blockRef = (entry, host) => ({ objects: entry.objects, instanceName: host.instanceName });

  // ---- 每层的高程：机器占地是硬障碍，每个高度层一张独立的栅格
  const floorRect = (r) => ({
    minX: Math.floor(r.minX / 800) * 800,
    minY: Math.floor(r.minY / 800) * 800,
    maxX: Math.ceil(r.maxX / 800) * 800,
    maxY: Math.ceil(r.maxY / 800) * 800,
  });
  const grids = layers.map((layer, li) => {
    const rect = layerRect[li];
    if (!rect) return null;
    const obstacles = entries
      .filter((e) => e.layer === li)
      .flatMap((e) =>
        e.objects.map((o) => {
          const b = o.transform && o.properties?.mPendingPotential ? boxOf(o, machineByPath) : null;
          return b ? { ...b, who: o.instanceName } : null;
        }),
      )
      .filter(Boolean);
    const polePts = poles
      .filter((p) => Math.abs(p.objects[0].transform.translation.z - layer.base) < 400)
      .map((p) => p.objects[0].transform.translation);
    const bands = BANDS.map(() => makeGrid({ bounds: floorRect(rect), blocks: obstacles, poles: polePts }));
    if (process.env.TRACE_GRID) {
      const b = bands[0];
      let freeCells = 0;
      for (const v of b.blocked) if (!v) freeCells++;
      console.error(`grid L${li} ${b.nx}x${b.ny} 障碍 ${obstacles.length} 空闲 ${((100 * freeCells) / b.blocked.length).toFixed(1)}%`);
      fs.writeFileSync(`tmp/grid-${li}.json`, JSON.stringify({ nx: b.nx, ny: b.ny, minX: b.bounds.minX, minY: b.bounds.minY, obstacles, blocked: Array.from(b.blocked).join('') }));
    }
    return { bands, base: bands[0] };
  });

  // ---- 端口对象：{ entity, port, pos, facing }
  const blockPort = (entry, p) => ({
    // 行接口桩没有实体：带子/管子到桩就断头，留给跨层阶段再接
    entity: entry.stub ? null : blockRef(entry, p.host),
    port: p.name,
    pos: p.pos,
    facing: axis(p.facing ?? { x: 1, y: 0 }),
    self: p.host?.instanceName ?? null,
    block: entry.step.item,
  });
  const nodePort = (node, name) => {
    const t = node.objects[0].transform.translation;
    const off = NODE_PORT[node.kind][name];
    const r = rotateXY({ x: off.x, y: off.y, z: 0 }, node.yaw);
    return {
      entity: node,
      port: name,
      pos: { x: t.x + r.x, y: t.y + r.y, z: t.z },
      facing: axis(r),
      block: '节点',
    };
  };

  // ---- 生产/消费能力（按块分摊）
  const producers = new Map(); // item -> [{ entry, left }]
  entries.forEach((e, idx) => {
    e.idx = idx;
    const share = shareOf(e);
    for (const o of e.step.outputs) {
      if (FLUIDS.has(o.item)) continue;
      if (!producers.has(o.item)) producers.set(o.item, []);
      producers.get(o.item).push({ entry: e, left: o.rate * share });
    }
  });

  // ---- 端口表：先建出来，行接口桩要用它判断本行端口朝哪一侧
  const portCache = new Map(entries.map((e) => [e, collectPorts(e)]));
  const freeIn = new Map();
  const freeOut = new Map();
  for (const e of entries) {
    freeIn.set(e, [...portCache.get(e).solidIn].reverse());
    freeOut.set(e, [...portCache.get(e).solidOut].reverse());
  }
  // ---- 行接口桩：每行每种物料一个桩，立在行外 10 m 的走廊里。桩是虚拟生产者/消费者，
  // 只负责把这一行的进料/出料接出来；跨层阶段再把两行的桩接起来。
  // 侧别按该行同类端口的多数朝向定（背对背双排：进料朝走廊、出料朝外）。
  const STUB_D = 1000;
  const rowBox = new Map();
  for (const e of entries) {
    const k = `${e.layer}|${e.shelf ?? 0}`;
    const b = rowBox.get(k) ?? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    rowBox.set(k, {
      minX: Math.min(b.minX, e.bounds.minX),
      minY: Math.min(b.minY, e.bounds.minY),
      maxX: Math.max(b.maxX, e.bounds.maxX),
      maxY: Math.max(b.maxY, e.bounds.maxY),
    });
  }
  const rowPorts = (e, dir, item) =>
    entries
      .filter(
        (o) =>
          o.layer === e.layer &&
          (o.shelf ?? 0) === (e.shelf ?? 0) &&
          (dir === 'in' ? o.step.inputs : o.step.outputs).some((s) => s.item === item),
      )
      .flatMap((o) => {
        const c = portCache.get(o);
        const solid = dir === 'in' ? c.solidIn : c.solidOut;
        if (solid.length) return solid;
        const fluid = dir === 'in' ? c.fluidIn : c.fluidOut;
        return fluid.length ? fluid : (c.fluidAny ?? []);
      });
  const stubs = new Map(); // `${li}|${si}|${dir}|${item}` -> entry
  // 桩的口不限额：同一行里几家生产块都往出料桩送，就一档一档排开，不挤在一个点上
  const lanes = new Map(); // `${li}|${si}|${dir}` -> 下一个档位
  const stubPort = (entry) => {
    const k = `${entry.layer}|${entry.shelf}|${entry.dir}`;
    const n = lanes.get(k) ?? 0;
    lanes.set(k, n + 1);
    return {
      host: null,
      name: '行接口',
      pos: { x: entry.box.minX + 400 + n * 600, y: entry.stubY, z: entry.stubZ },
      facing: { x: 0, y: entry.dir === 'in' ? -entry.side : entry.side },
    };
  };
  const stubOf = (host, dir, item) => {
    const li = host.layer;
    const si = host.shelf ?? 0;
    const key = `${li}|${si}|${dir}|${item}`;
    if (stubs.has(key)) return stubs.get(key);
    const box = rowBox.get(`${li}|${si}`) ?? host.bounds;
    const ports = rowPorts(host, dir, item);
    const side = ports.reduce((n, p) => n + Math.sign(p.facing.y ?? 0), 0) >= 0 ? 1 : -1;
    // 桩离行边的距离：行外那一侧有多宽就走一半（走廊 16 m 走 8 m、产品间隔 8 m 走 4 m），
    // 免得桩戳进隔壁行的机器里
    let space = Infinity;
    for (const [k, b] of rowBox) {
      if (!k.startsWith(`${li}|`) || k === `${li}|${si}`) continue;
      const gapTo = side > 0 ? b.minY - box.maxY : box.minY - b.maxY;
      if (gapTo > 0) space = Math.min(space, gapTo);
    }
    const off = Math.min(STUB_D, Math.max(300, Math.floor((space === Infinity ? STUB_D * 2 : space) / 2)));
    const entry = {
      stub: true,
      idx: -(stubs.size + 1),
      layer: li,
      shelf: si,
      dir,
      side,
      box,
      stubY: (side > 0 ? box.maxY : box.minY) + side * off,
      stubZ: ports[0]?.pos.z ?? host.base ?? 0,
      bounds: box,
      base: host.base ?? 0,
      step: { item: '行接口', inputs: [], outputs: [] },
      objects: [],
    };
    stubs.set(key, entry);
    return entry;
  };

  // ---- 固体链接：消费块先吃同层产量，不够再从别的层拉（跨层走竖井里的升降机）
  const links = [];
  const layerGap = (p, e) => Math.abs(p.entry.layer - e.layer);
  for (const e of entries) {
    const share = shareOf(e);
    for (const i of e.step.inputs) {
      if (FLUIDS.has(i.item)) continue;
      const pool = (producers.get(i.item) ?? []).filter((p) => p.left > 1e-6);
      const src = crossLayer
        ? [
            ...pool.filter((p) => p.entry.layer === e.layer),
            ...pool.filter((p) => p.entry.layer !== e.layer).sort((a, b) => layerGap(a, e) - layerGap(b, e)),
          ]
        : pool.filter((p) => p.entry.layer === e.layer);
      if (!src.length && crossLayer) continue; // 地图资源，没有生产块
      let need = i.rate * share;
      const parts = [];
      for (const p of src) {
        if (need <= 1e-6) break;
        const take = Math.min(p.left, need);
        p.left -= take;
        need -= take;
        parts.push({ producer: p.entry, flow: take });
      }
      if (need > 1e-6) {
        // 跨层阶段：缺的料先记在行接口桩上（本行自己一头接进来）
        if (crossLayer) out.problems.push(`${e.step.item} 的 ${i.item} 缺 ${Math.round(need)}/min（产量不够）`);
        else parts.push({ producer: stubOf(e, 'in', i.item), flow: need });
      }
      if (parts.length) links.push({ consumer: e, item: i.item, parts });
    }
  }
  // 出口桩：同层没人要的产量（含所有本来要跨层的料）接到本行接口，留给跨层阶段
  if (!crossLayer) {
    for (const [item, pool] of producers) {
      for (const p of pool) {
        if (p.left <= 1e-6) continue;
        links.push({ consumer: stubOf(p.entry, 'out', item), item, parts: [{ producer: p.entry, flow: p.left }] });
        p.left = 0;
      }
    }
  }

  // ---- 端口分配：每个链接一个进口，每个 (生产块,物料) 一个出口
  // 先挑“口外 3 m 内没有机器”的那一个：模板里同一块的机器常常挤在别人的口前面，
  // 挑中这种口，带子/管子在端口就出不去（实测 97/128 条失败死在这里）。
  // 先把 lead 3 的口分完；剩下的口如果 1 m 外是空的也算能用（节点挤在机器缝里时
  // 口外只有 1 m，硬要 3 m 就整条链接布不出去）。
  const mouthLead = (e, p) => {
    const g = grids[e.layer]?.base;
    if (!g) return 0;
    if (g.freeAhead(p.pos, p.facing, { lead: 3, self: p.host?.instanceName ?? null })) return 3;
    if (g.freeAhead(p.pos, p.facing, { lead: 1, self: p.host?.instanceName ?? null })) return 1;
    return -1;
  };
  // 端口挑法：先看"口外通不通"（lead 3 > 1 > 堵），再挑**离块两侧（±Y 边）最近**的那个 ——
  // 块与块在 X 方向紧贴，只有 ±Y 面朝走廊，中间的口出来就是隔壁块的机器。
  const edgeDist = (e, p) => {
    const b = e.bounds;
    if (!b) return 0;
    return Math.min(Math.abs(p.pos.y - b.minY), Math.abs(p.pos.y - b.maxY));
  };
  const pick = (e, list) => {
    // 行接口桩：口不限额，每要一次就多排一档
    if (e.stub) return stubPort(e);
    if (!list?.length) return null;
    const ranked = list
      .map((p, i) => ({ p, i, lead: mouthLead(e, p), edge: edgeDist(e, p) }))
      .filter((r) => r.lead > 0)
      .sort((a, b) => b.lead - a.lead || a.edge - b.edge);
    if (ranked.length) {
      list.splice(ranked[0].i, 1);
      return ranked[0].p;
    }
    const p = list.pop();
    if (process.env.PORT_DEBUG) console.error(`PORT_FALLBACK ${e.step.item} ${p.name} host ${String(p.host?.instanceName).split('.').pop()} ${grids[e.layer]?.base ? grids[e.layer].base.aheadFail.why : ''}`);
    return p;
  };
  const groups = new Map(); // `${producer.idx}|${item}` -> { producer, item, consumers: [{ link, flow }] }
  const wiredIn = new Set();
  const wiredOut = new Set();
  if (process.env.PORT_SCAN) {
    const hist = {};
    let n = 0;
    for (const e of entries) {
      const g = grids[e.layer]?.base;
      if (!g) continue;
      for (const p of [...portCache.get(e).solidIn, ...portCache.get(e).solidOut]) {
        n++;
        let d = 0;
        for (let k = 1; k <= 30; k++) {
          if (g.free(g.ixOf(p.pos.x) + p.facing.x * k, g.iyOf(p.pos.y) + p.facing.y * k)) { d = k; break; }
        }
        const key = d ? `${d}` : '≥30';
        hist[key] = (hist[key] ?? 0) + 1;
      }
    }
    console.error(`端口出线距离（m，从端口沿法线到第一个空格）${n} 个口的直方图：`, JSON.stringify(hist));
    if (process.env.PORT_SCAN === 'exit') process.exit(0);
  }
  for (const link of links) {
    link.inPort = pick(link.consumer, freeIn.get(link.consumer));
    if (!link.inPort) {
      out.problems.push(`${link.consumer.step.item} 没有空的固体进口（需要 ${link.item}）`);
      continue;
    }
    wiredIn.add(link.consumer.idx);
    for (const p of link.parts) {
      const key = `${p.producer.idx}|${link.item}`;
      if (!groups.has(key)) groups.set(key, { producer: p.producer, item: link.item, consumers: [] });
      groups.get(key).consumers.push({ link, flow: p.flow });
      wiredOut.add(p.producer.idx);
    }
  }
  for (const g of groups.values()) {
    g.port = pick(g.producer, freeOut.get(g.producer));
    if (!g.port) out.problems.push(`${g.producer.step.item} 没有空的固体出口（${g.item}）`);
  }

  const nodeAt = (kind, pos, yaw) => {
    const e = cloneSample(schema.buildings[kind === 'merger' ? MERGER_PATH : SPLITTER_PATH], {
      serial: serial(),
      position: pos,
      yaw,
    });
    e.kind = kind;
    e.yaw = yaw;
    out.nodes.push(e);
    out.stats[kind === 'merger' ? 'mergers' : 'splitters'] += 1;
    return e;
  };

  // ---- 节点：消费侧合流链、生产侧分流链（先摆节点，它们也是走线的障碍）
  for (const link of links) {
    if (!link.inPort) continue;
    const li = link.consumer.layer;
    const grid = grids[li]?.base;
    if (!grid) continue;
    const total = link.parts.reduce((n, p) => n + p.flow, 0);
    link.final = { ...blockPort(link.consumer, link.inPort), flow: total };
    if (link.parts.length < 2) continue;
    const facing = link.final.facing;
    // 合流器放在消费口外侧，Output1 朝回消费口（yaw 让 +X 转到 -facing）
    const yaw = yawOf({ x: -facing.x, y: -facing.y });
    // 一台合流器有三个进口：≤3 路就一台搞定，不再排链（链要在机器缝里找位置，容易挤成死结）
    if (link.parts.length <= 3) {
      const sp = grid.nodeSpot(link.final.pos, facing, link.parts.length);
      let node = null;
      let runs = null;
      if (sp) {
        node = nodeAt('merger', { x: sp.x, y: sp.y, z: link.final.pos.z }, yawOf(sp.back));
        runs = sp.runs;
      } else {
        const c = grid.claim(link.final.pos, 6);
        if (c) node = nodeAt('merger', { x: c.x, y: c.y, z: link.final.pos.z }, yaw);
      }
      if (!node) {
        out.problems.push(`${link.consumer.step.item} 的 ${link.item} 合流器没地方摆`);
        continue;
      }
      link.nodes = [node];
      // 三个进口按"能直走多远"排序：通得远的口先分给生产块（堵死的口派了链接也白搭）
      const ins = ['Input1', 'Input2', 'Input3'].map((n) => {
        const p = nodePort(node, n);
        return { p, run: runs ? runs[`${p.facing.x},${p.facing.y}`] ?? 0 : 0 };
      });
      if (runs) ins.sort((a, b) => b.run - a.run);
      link.parts.forEach((p, i) => {
        p.target = { ...ins[i].p };
      });
      link.final = { ...nodePort(node, 'Output1'), flow: total, tail: true };
      continue;
    }
    const spots = grid.claimRun(link.final.pos, link.parts.length - 1, facing);
    if (!spots) {
      out.problems.push(`${link.consumer.step.item} 的 ${link.item} 合流器没地方摆`);
      continue;
    }
    // 远端在前：链从远往近流，最后一台的 Output1 正对消费口
    const nodes = spots.reverse().map((p) => nodeAt('merger', { x: p.x, y: p.y, z: link.final.pos.z }, yaw));
    link.nodes = nodes;
    link.parts.forEach((p, i) => {
      p.target = i === 0 ? nodePort(nodes[0], 'Input1') : nodePort(nodes[i - 1], 'Input2');
    });
    link.final = { ...nodePort(nodes.at(-1), 'Output1'), flow: total, tail: true };
  }
  for (const g of groups.values()) {
    if (!g.port) continue;
    const li = g.producer.layer;
    const grid = grids[li]?.base;
    if (!grid) continue;
    const total = g.consumers.reduce((n, c) => n + c.flow, 0);
    g.source = { ...blockPort(g.producer, g.port), flow: total };
    if (g.consumers.length < 2) {
      g.consumers[0].source = g.source;
      continue;
    }
    const facing = g.source.facing;
    // 分流器沿出口朝外排，Input1 朝回出口（yaw 让 -X 转到 -facing）
    const yaw = yawOf(facing);
    // 一台分流器有三个出口：≤3 家就一台搞定
    if (g.consumers.length <= 3) {
      const sp = grid.nodeSpot(g.source.pos, facing, g.consumers.length);
      let node = null;
      let runs = null;
      if (sp) {
        node = nodeAt('splitter', { x: sp.x, y: sp.y, z: g.source.pos.z }, yawOf({ x: -sp.back.x, y: -sp.back.y }));
        runs = sp.runs;
      } else {
        const c = grid.claim(g.source.pos, 6);
        if (c) node = nodeAt('splitter', { x: c.x, y: c.y, z: g.source.pos.z }, yaw);
      }
      if (!node) {
        out.problems.push(`${g.producer.step.item} 的 ${g.item} 分流器没地方摆`);
        g.consumers.forEach((c) => (c.source = g.source));
        continue;
      }
      g.nodes = [node];
      // 三个出口按"能直走多远"排序：通得远的口先分给消费块，避免把链接派给堵死的口
      const outs = ['Output1', 'Output2', 'Output3'].map((n) => {
        const p = nodePort(node, n);
        return { p, run: runs ? runs[`${p.facing.x},${p.facing.y}`] ?? 0 : 0 };
      });
      if (runs) outs.sort((a, b) => b.run - a.run);
      g.consumers.forEach((c, i) => {
        c.source = { ...outs[i].p };
      });
      continue;
    }
    const spots = grid.claimRun(g.source.pos, g.consumers.length - 1, facing);
    if (!spots) {
      out.problems.push(`${g.producer.step.item} 的 ${g.item} 分流器没地方摆`);
      g.consumers.forEach((c) => (c.source = g.source));
      continue;
    }
    const nodes = spots.map((p) => nodeAt('splitter', { x: p.x, y: p.y, z: g.source.pos.z }, yaw));
    g.nodes = nodes;
    g.consumers.forEach((c, i) => {
      // n 个消费块、n-1 个分流器：前 n-1 个走 Output2，最后一个走末尾的 Output1
      c.source = i < nodes.length
        ? { ...nodePort(nodes[i], 'Output2') }
        : { ...nodePort(nodes.at(-1), 'Output1') };
    });
    for (let i = 0; i < nodes.length - 1; i++) {
      nodes[i].next = nodePort(nodes[i + 1], 'Input1');
    }
  }

  // 固体多余产量：没有消费块要，带子会堵死上游（这里不混带、不做溢出，只能报出来）
  const surplus = new Map();
  for (const [item, pool] of producers) {
    const left = pool.reduce((n, p) => n + Math.max(0, p.left), 0);
    if (left > 1) surplus.set(item, (surplus.get(item) ?? 0) + left);
  }
  for (const [item, left] of surplus) {
    out.problems.push(`固体 ${item} 多出 ${Math.round(left)}/min 没人要（上游会堵）`);
  }

  // ---- 走线登记：同层的直接路由，跨层的先找竖井
  const routes = []; // { kind, from, to, la, lb, flow, item }
  const crossParts = [];
  for (const g of groups.values()) {
    if (!g.source) continue;
    if (g.nodes?.length) {
      routes.push({ kind: 'belt', from: g.source, to: nodePort(g.nodes[0], 'Input1'), flow: g.source.flow, la: g.producer.layer, lb: g.producer.layer, item: g.item, tag: `${g.producer.step.item} 分流` });
      for (let i = 0; i < g.nodes.length - 1; i++) {
        routes.push({ kind: 'belt', from: nodePort(g.nodes[i], 'Output1'), to: nodePort(g.nodes[i + 1], 'Input1'), flow: g.source.flow, la: g.producer.layer, lb: g.producer.layer, item: g.item, tag: `${g.producer.step.item} 分流链` });
      }
    }
  }
  for (const link of links) {
    if (!link.inPort) continue;
    if (link.nodes?.length) {
      for (let i = 0; i < link.nodes.length - 1; i++) {
        routes.push({ kind: 'belt', from: nodePort(link.nodes[i], 'Output1'), to: nodePort(link.nodes[i + 1], 'Input1'), flow: link.final.flow, la: link.consumer.layer, lb: link.consumer.layer, item: link.item, tag: `${link.consumer.step.item} 合流链` });
      }
      routes.push({
        kind: 'belt',
        from: { ...nodePort(link.nodes.at(-1), 'Output1'), flow: link.final.flow },
        to: { ...blockPort(link.consumer, link.inPort), flow: link.final.flow },
        flow: link.final.flow,
        la: link.consumer.layer,
        lb: link.consumer.layer,
        item: link.item,
        tag: `${link.consumer.step.item} 合流->块`,
      });
    }
    for (const p of link.parts) {
      const src = groups.get(`${p.producer.idx}|${link.item}`)?.consumers.find((c) => c.link === link)?.source;
      const target = p.target ?? link.final;
      if (!src || !target) continue;
      const r = { kind: 'belt', from: src, to: target, flow: p.flow, item: link.item, la: p.producer.layer, lb: link.consumer.layer, tag: `${p.producer.step.item}->${link.consumer.step.item}` };
      if (r.la === r.lb) routes.push(r);
      else crossParts.push(r);
      out.stats.links += 1;
    }
  }

  // 一条带子只走一种物料：同一个分/合流器上的所有接口必须是同一种物料。
  const nodeItems = new Map();
  for (const leg of routes) {
    for (const end of [leg.from, leg.to]) {
      const name = end?.entity?.instanceName;
      if (!name || !/ConveyorAttachment(Splitter|Merger)/.test(name)) continue;
      if (!nodeItems.has(name)) nodeItems.set(name, new Set());
      nodeItems.get(name).add(leg.item);
    }
  }
  for (const [name, items] of nodeItems) {
    if (items.size > 1) out.problems.push(`分/合流器 ${name.split('.').pop()} 混了 ${[...items].join('/')}（不许混带）`);
  }

  // ---- 竖井落点：经过的每一层的每个高度层都要空着
  const breaksRing = (x, y, li) =>
    rings.some(
      (r) =>
        r.layer === li &&
        x + 400 > r.minX &&
        x - 400 < r.maxX &&
        y + 400 > r.minY &&
        y - 400 < r.maxY,
    );
  const riserAt = (la, lb, a, b, { used = null, extra = null } = {}) => {
    const lo = Math.min(la, lb);
    const hi = Math.max(la, lb);
    const gs = [];
    for (let i = lo; i <= hi; i++) if (grids[i]) gs.push(grids[i]);
    if (gs.length !== hi - lo + 1) return null;
    const b0 = gs[0].base.bounds;
    let best = null;
    let bestD = Infinity;
    for (let x = b0.minX + 200; x <= b0.maxX - 200; x += 400) {
      for (let y = b0.minY + 200; y <= b0.maxY - 200; y += 400) {
        if (used?.has(`${x},${y}`)) continue;
        if (!gs.every((g) => g.bands.every((bg) => bg.free(bg.ixOf(x), bg.iyOf(y))))) continue;
        if (hi > lo && [...Array(hi - lo + 1)].some((_, k) => breaksRing(x, y, lo + k + 1))) continue;
        const tag = extra ? extra(x, y) : true;
        if (!tag) continue;
        const d = Math.hypot(x - a.x, y - a.y) + Math.hypot(x - b.x, y - b.y);
        if (d < bestD) {
          bestD = d;
          best = { x, y, tag };
        }
      }
    }
    return best;
  };
  const blockRiser = (x, y, la, lb) => {
    for (let i = Math.min(la, lb); i <= Math.max(la, lb); i++) {
      const g = grids[i];
      if (!g) continue;
      for (const bg of g.bands) bg.block(bg.ixOf(x), bg.iyOf(y), true, 4);
    }
  };

  // ---- 跨层固体：竖井里串一串升降机，每穿一层地板切一段、在孔里对接。
  const liftUsed = new Set();
  const lifts = [];
  const passthroughs = [];
  const holes = [];
  const buildShaft = (part) => {
    const { la, lb } = part;
    if (!grids[la] || !grids[lb] || la === lb) return false;
    const spot = riserAt(la, lb, part.from.pos, part.to.pos, {
      used: liftUsed,
      // 竖井两端的"嘴"（升降机端口在井外 3 m）：朝生产块那一侧的嘴都得是空格，
      // 而且嘴再往外 1~3 m 也要空——带子从嘴里出来要在那儿起步，只留 3 m 一格的话
      // 后面就是机器，布线会在起点被判"端口外被堵住"（实测 50 条链接死在这）。
      extra: (x, y) => {
        const f = axis({ x: part.from.pos.x - x, y: part.from.pos.y - y });
        const clear = (g) => {
          const ix = g.ixOf(x);
          const iy = g.iyOf(y);
          // 1 m 那格就是带子从嘴里出来踏的第一格，必须空；再往外 2~6 m 也要空，
          // 否则带子起步后立刻撞机器（freeAhead 判"端口外被堵住"）
          for (let d = 1; d <= 6; d++) {
            const c = { ix: ix + f.x * d, iy: iy + f.y * d };
            if (!g.free(c.ix, c.iy) || g.blocked[g.at(c.ix, c.iy)]) return false;
          }
          return true;
        };
        if (!clear(grids[la].base) || !clear(grids[lb].base)) return null;
        return f;
      },
    });
    if (!spot) return false;
    liftUsed.add(`${spot.x},${spot.y}`);
    blockRiser(spot.x, spot.y, la, lb);
    const F = spot.tag;
    const yaw = yawOf(F);
    // 另一头的嘴朝消费端：顶端嘴的方向跟下端独立（真实蓝图 9 台里 4 台顶端朝向不同），
    // 两端都用同一个朝向时，带子会从井道里反向穿出去（v9 实测的升降机接口错位）。
    const Fb = axis({ x: part.to.pos.x - spot.x, y: part.to.pos.y - spot.y });
    const level = pickLiftLevel(game, part.flow);
    const zA = part.from.pos.z;
    const zB = part.to.pos.z;
    const down = zB < zA;
    if (Math.abs(zB - zA) < 200) return false;
    const stops = down
      ? [zA, ...layers.map((l) => l.base - 50).filter((z) => z < zA && z > zB), zB].sort((p, q) => q - p)
      : [zA, ...layers.map((l) => l.base - 50).filter((z) => z > zA && z < zB), zB].sort((p, q) => p - q);
    if (new Set(stops).size < 2) return false;
    // 一段一台升降机，**从入口建到出口**：上行入口在下、下行入口在上（dz 为负），
    // 和真实存档一致（origin = 入口，ConveyorAny0 = 入口）。这样上一段的出口和下一段的入口
    // 正好落在同一个 z，串起来不会错位。
    const lastSeg = stops.length - 2;
    const segs = stops.slice(1).map((s, i) =>
      buildLift(schema, {
        level,
        bottom: { x: spot.x, y: spot.y, z: stops[i] },
        top: { x: spot.x, y: spot.y, z: s },
        serial: serial(),
        // yaw 是入口嘴（origin 端）带子向外延伸的方向，也就是来源那一侧。
        // 远端嘴：实测 总线26（topYaw = yawOf(Fb)）上行顶端 554 个里 57 个对、497 个反；
        // 改 +180 之后 554 个全反 —— 说明「朝消费端的直线方向」本来就不是带子离开嘴的方向，
        // 这里先按实测更好的那一条写，别再加 180。
        // 井里的接缝一律朝来源侧（那几处嘴埋在楼板孔里，朝向不影响外观）。
        yaw,
        topYaw: i === lastSeg ? yawOf(Fb) : yaw,
      }),
    );
    const at = new Map();
    for (let i = 1; i < stops.length - 1; i++) {
      // 地板孔：孔下面是"终点在孔里"的那一段，上面是"起点在孔里"的那一段
      const below = down ? segs[i] : segs[i - 1];
      const above = down ? segs[i - 1] : segs[i];
      const hole = placePassthrough(schema, {
        position: { x: spot.x, y: spot.y, z: stops[i] },
        serial: serial(),
        below: { entity: below, port: down ? 'ConveyorAny0' : 'ConveyorAny1' },
        above: { entity: above, port: down ? 'ConveyorAny1' : 'ConveyorAny0' },
      });
      passthroughs.push(hole);
      at.set(i, hole);
    }
    segs.forEach((seg, j) => setLiftPassthroughs(schema, seg, { under: at.get(j), over: at.get(j + 1) }));
    for (const z of stops.slice(1, -1)) {
      const li = layers.findIndex((l) => l.base - 50 === z);
      if (li > 0) holes.push({ x: spot.x, y: spot.y, layer: li });
    }
    lifts.push(...segs);
    const first = segs[0];
    const last = segs.at(-1);
    const mouthAt = (seg, name, facing) => ({
      entity: seg,
      port: name,
      pos: (name === 'ConveyorAny0' ? seg.ports.inp : seg.ports.out).pos,
      facing,
    });
    if (process.env.MOUTH_DEBUG) {
      for (const seg of segs) {
        const t = seg.objects[0].transform.translation;
        console.error(
          `MOUTH ${seg.instanceName.split('.').pop()} actor (${Math.round(t.x)},${Math.round(t.y)},${Math.round(t.z)}) inp (${Math.round(seg.ports.inp.pos.x)},${Math.round(seg.ports.inp.pos.y)},${Math.round(seg.ports.inp.pos.z)}) out (${Math.round(seg.ports.out.pos.x)},${Math.round(seg.ports.out.pos.y)},${Math.round(seg.ports.out.pos.z)}) F ${F.x},${F.y}`,
        );
      }
    }
    // 每段的 origin 都在入口：一律 ConveyorAny0 进、ConveyorAny1 出（上行下行都一样）
    routes.push({ kind: 'belt', from: part.from, to: mouthAt(first, 'ConveyorAny0', F), flow: part.flow, la, lb: la, item: part.item });
    routes.push({ kind: 'belt', from: mouthAt(last, 'ConveyorAny1', Fb), to: part.to, flow: part.flow, la: lb, lb, item: part.item });
    out.stats.crossLayer = (out.stats.crossLayer ?? 0) + 1;
    return true;
  };
  // 跨层的先建竖井（它要占位置），再和同层的线一起排
  let noRiser = 0;
  for (const part of crossParts) {
    if (!crossLayer) {
      noRiser += 1;
      continue;
    }
    if (!buildShaft(part)) out.problems.push(`${part.item} 第 ${part.la}→${part.lb} 层没找到竖井位置，没接`);
  }
  if (noRiser) out.stats.noRiser = noRiser;

  // ---- 接口墙：地图液体从最底层 -Y 边一个口一个口接进来（副产出口也排在这里）
  const MAP_FLUID = new Set(['water', 'crude-oil', 'nitrogen-gas']);
  const fluidLinks = [];
  const demandOf = new Map();
  const producersByFluid = new Map();
  const producedOf = new Map();
  const fluidAny = new Map(entries.map((e) => [e, [...(portCache.get(e).fluidAny ?? [])]]));
  const take = (e, kind) => {
    // 先拿已经判明进/出的口，再拿没判明的；同类里有多个就挑口外没挡住的
    return pick(e, portCache.get(e)[kind]) ?? pick(e, fluidAny.get(e));
  };
  for (const e of entries) {
    const share = shareOf(e);
    for (const o of e.step.outputs) {
      if (!FLUIDS.has(o.item)) continue;
      if (!producersByFluid.has(o.item)) producersByFluid.set(o.item, []);
      producersByFluid.get(o.item).push({ entry: e, left: o.rate * share });
      producedOf.set(o.item, (producedOf.get(o.item) ?? 0) + o.rate * share);
    }
  }

  const FLUID_CAP = 600;
  const center = (e) => ({
    x: (e.bounds.minX + e.bounds.maxX) / 2,
    y: (e.bounds.minY + e.bounds.maxY) / 2,
  });
  // 对外接口先登记，最后统一排队分口（同一个物料挨在一起）
  const edgeDemands = [];
  const edgeLink = (e, sink, flow, item, kind = 'in') => {
    const to = blockPort(e, sink);
    edgeDemands.push({ entry: e, to, flow, item, kind });
    return true;
  };

  for (const e of entries) {
    const share = shareOf(e);
    for (const i of e.step.inputs) {
      if (!FLUIDS.has(i.item)) continue;
      const want = i.rate * share;
      if (want <= 1e-6) continue;
      demandOf.set(i.item, (demandOf.get(i.item) ?? 0) + want);
      const pool = producersByFluid.get(i.item) ?? [];
      let spare = portCache.get(e).fluidIn.length + (portCache.get(e).fluidAny ?? []).length;
      let need = want;
      let moved = 0;
      let inline = 0;

      // 1) 内部副产：挑一股能整根吞下的产量；占一个口后剩下的需求还得有口可用
      for (;;) {
        if (need <= 1e-6) break;
        const src = pool
          .filter((p) => !p.dead && p.left > 1e-6)
          .sort(
            (a, b) =>
              b.left - a.left ||
              (a.entry.layer === e.layer ? 0 : 1e7) + Math.hypot(center(a.entry).x - e.bounds.minX, 0) -
                ((b.entry.layer === e.layer ? 0 : 1e7) + Math.hypot(center(b.entry).x - e.bounds.minX, 0)),
          )[0];
        if (!src) break;
        if (MAP_FLUID.has(i.item)) {
          const rest = Math.max(0, need - Math.min(src.left, FLUID_CAP));
          if (inline + 1 + Math.ceil(rest / FLUID_CAP) > spare) break;
        }
        const sink = take(e, 'fluidIn');
        if (!sink) break;
        const port = take(src.entry, 'fluidOut');
        if (!port) {
          src.dead = true;
          break;
        }
        const from = blockPort(src.entry, port);
        const to = blockPort(e, sink);
        const flow = Math.min(FLUID_CAP, need, src.left);
        src.left -= flow;
        if (!crossLayer && src.entry.layer !== e.layer) {
          // 跨层管先不接：两头各留一个行接口桩
          const o = stubOf(src.entry, 'out', i.item);
          const n = stubOf(e, 'in', i.item);
          fluidLinks.push({ from, to: blockPort(o, stubPort(o)), la: src.entry.layer, lb: src.entry.layer, flow, item: i.item });
          fluidLinks.push({ from: blockPort(n, stubPort(n)), to, la: e.layer, lb: e.layer, flow, item: i.item });
        } else fluidLinks.push({ from, to, la: src.entry.layer, lb: e.layer, flow, item: i.item });
        wiredIn.add(e.idx);
        wiredOut.add(src.entry.idx);
        moved += flow;
        need -= flow;
        inline += 1;
        spare -= 1;
      }

      // 2) 剩下的：地图液体从接口墙补水，一根管最多 600/min
      while (need > 1e-6) {
        if (!MAP_FLUID.has(i.item)) break;
        const sink = take(e, 'fluidIn');
        if (!sink) {
          out.problems.push(`${e.step.item} 的 ${i.item} 没有空管口（还差 ${Math.round(need)}/min）`);
          break;
        }
        const flow = Math.min(FLUID_CAP, need);
        if (!crossLayer && e.layer !== 0) {
          const n = stubOf(e, 'in', i.item);
          fluidLinks.push({ from: blockPort(n, stubPort(n)), to: blockPort(e, sink), la: e.layer, lb: e.layer, flow, item: i.item });
        } else edgeLink(e, sink, flow, i.item, 'in');
        wiredIn.add(e.idx);
        moved += flow;
        need -= flow;
      }
      if (moved + 1 < want) {
        out.problems.push(`${e.step.item} 的 ${i.item} 只接了 ${Math.round(moved)}/${Math.round(want)}/min`);
      }
    }
  }

  // 没被消费掉的副产液体：也接到接口墙，不然生产块会堵死
  for (const [item, pool] of producersByFluid) {
    for (const p of pool) {
      if (p.dead || p.left <= 1e-6) continue;
      const port = take(p.entry, 'fluidOut');
      if (!port) continue;
      const from = blockPort(p.entry, port);
      wiredOut.add(p.entry.idx);
      if (!crossLayer && p.entry.layer !== 0) {
        const o = stubOf(p.entry, 'out', item);
        fluidLinks.push({ from, to: blockPort(o, stubPort(o)), la: p.entry.layer, lb: p.entry.layer, flow: p.left, item });
        p.left = 0;
        continue;
      }
      edgeDemands.push({ entry: p.entry, from, to: null, flow: p.left, item, kind: 'out' });
      out.problems.push(`副产 ${item} ${Math.round(p.left)}/min（${p.entry.step.item}）接到接口墙，需玩家接走`);
      p.left = 0;
    }
  }
  // CSV 本身不平衡时（产出 < 需求），逐块报"只接了 x/y"很误导，只报一条总量
  for (const [item, want] of demandOf) {
    if (MAP_FLUID.has(item)) continue;
    const made = producedOf.get(item) ?? 0;
    if (made + 1 < want) {
      out.problems.push(`液体总量不足：${item} 需求 ${Math.round(want)}/min > 产出 ${Math.round(made)}/min（CSV 配方本身不平衡）`);
    }
  }

  // 接口墙排口：同一个物料一组，组内流量大的靠前
  const ifaceRect = layerRect[0] ? floorRect(layerRect[0]) : null;
  const ifaceZ = layers[0]?.base ?? 0;
  edgeDemands.sort((a, b) => a.item.localeCompare(b.item) || b.flow - a.flow);
  if (ifaceRect) {
    const rows = Math.max(1, Math.ceil(edgeDemands.length / Math.floor((ifaceRect.maxX - ifaceRect.minX - 800) / IFACE_STEP)));
    edgeDemands.forEach((d, i) => {
      const perRow = Math.floor((ifaceRect.maxX - ifaceRect.minX - 800) / IFACE_STEP);
      const col = i % perRow;
      const row = Math.floor(i / perRow);
      d.slot = {
        x: ifaceRect.minX + 400 + col * IFACE_STEP,
        y: ifaceRect.minY + 400 + row * IFACE_STEP,
        z: ifaceZ,
      };
      void rows;
      out.interface.push({ item: d.item, flow: Math.round(d.flow), dir: d.kind, pos: d.slot });
    });
    for (const d of edgeDemands) {
      if (!d.slot) continue;
      // 管口抬离地板 1.2 m：贴地跑会跟地板砖撞在一起（审计判 z 落在地板砖厚度内 = 穿地板）
      const from = { entity: null, port: null, pos: { x: d.slot.x, y: d.slot.y, z: d.slot.z + 120 }, facing: { x: 0, y: 1 } };
      if (d.to) {
        fluidLinks.push({ from, to: d.to, la: 0, lb: d.entry.layer, flow: d.flow, item: d.item, wall: true });
      } else {
        fluidLinks.push({ from: d.from, to: from, la: d.entry.layer, lb: 0, flow: d.flow, item: d.item, wall: true });
      }
    }
  }

  // ---- 统一布线：按「层 × 高度档」分组做协商拥塞，再把二维折线拉成 3D。
  // 高度档 = PCB 的走线层：0 = 端口平面（短跳、管口引出），1 = 沿 X 主干，2 = 沿 Y 主干。
  // 方向分工之后 X 线与 Y 线差着两档高度，平面交叉在高度上就错开了；
  // 同一档里剩下的争用交给 usage/hist 多轮拆布（先布的不再先得）。
  const plan = [];
  for (const f of fluidLinks) plan.push({ kind: 'pipe', ...f });
  for (const r of routes) plan.push({ kind: 'belt', ...r });
  if (process.env.FLUID_DEBUG) {
    for (const f of fluidLinks) {
      const n = (p) => `${p?.entity?.instanceName?.split('.').pop() ?? '墙'}.${p?.port ?? '-'} (${Math.round(p?.pos?.x)},${Math.round(p?.pos?.y)},${Math.round(p?.pos?.z)})`;
      console.error(`FLINK ${f.item} ${n(f.from)} → ${n(f.to)}`);
    }
  }
  const riserUsed = new Set();

  // 每条链接拆成 1~2 段「同层腿」；跨层管先定竖井，竖井两头各一段
  const jobs = [];
  let noRiserFluid = 0;
  for (const r of plan) {
    if (r.la === r.lb) {
      jobs.push({ r, legs: [{ li: r.la, from: r.from, to: r.to }] });
      continue;
    }
    if (r.kind !== 'pipe') continue; // 跨层带子已经在 buildShaft 里建成竖井
    if (!crossLayer) {
      noRiserFluid += 1;
      continue;
    }
    const spot = riserAt(r.la, r.lb, r.from.pos, r.to.pos, { used: riserUsed });
    if (!spot) {
      out.problems.push(`${r.item} 第 ${r.la}→${r.lb} 层没找到竖井位置，没接`);
      continue;
    }
    riserUsed.add(`${spot.x},${spot.y}`);
    blockRiser(spot.x, spot.y, r.la, r.lb);
    const fa = axis({ x: r.from.pos.x - spot.x, y: r.from.pos.y - spot.y });
    const fb = axis({ x: r.to.pos.x - spot.x, y: r.to.pos.y - spot.y });
    jobs.push({
      r,
      legs: [
        { li: r.la, from: r.from, to: { pos: { x: spot.x, y: spot.y, z: r.from.pos.z }, facing: fa } },
        { li: r.lb, from: { pos: { x: spot.x, y: spot.y, z: r.to.pos.z }, facing: fb }, to: r.to },
      ],
    });
    for (let li = Math.min(r.la, r.lb) + 1; li <= Math.max(r.la, r.lb); li++) {
      if (layers[li]?.base != null) holes.push({ x: spot.x, y: spot.y, layer: li });
    }
    out.stats.risers = (out.stats.risers ?? 0) + 1;
  }
  if (noRiserFluid) out.stats.noRiserFluid = noRiserFluid;

  const straightOf = (a, b) => Math.hypot(b.pos.x - a.pos.x, b.pos.y - a.pos.y);
  // 每一层先算一个"最高端口"，巡航平面从它往上一档一档排：
  //   plane(li, band) = 层底 + ceil((最高端口-层底)/200)*200 + band*200
  // 同一层同一档的线全落在同一平面上，两条线只要 XY 相交就一定差 200 cm（审计判据 60 cm）。
  // 之前按 max(z0,z1)+band 算，两端口高度差 20 cm 就能让不同档撞到同一个 z。
  const planeTop = new Map();
  for (const j of jobs) {
    for (const leg of j.legs) {
      const base = layers[leg.li]?.base ?? 0;
      const z = Math.max(leg.from.pos.z, leg.to.pos.z) - base;
      planeTop.set(leg.li, Math.max(planeTop.get(leg.li) ?? 0, z));
    }
  }
  // 管道整体再抬 120 cm：管道和带子同档时原来会落在同一个平面（实测 76 处带子/管道贴脸），
  // 抬开一档的高度就互不干涉了（管道口径 ~50 cm，120 够穿）。
  const planeOf = (li, band, kind) => {
    if (!band) return 0;
    const base = layers[li]?.base ?? 0;
    const off = Math.ceil((planeTop.get(li) ?? 0) / 200) * 200;
    return base + off + band * 200 + (kind === 'pipe' ? 120 : 0);
  };
  // 方向分工：沿 X 的走 band 1，沿 Y 的走 band 2，两者差 200 cm。
  // 档位只看方向：沿 X 走 1 档、沿 Y 走 2 档。抬不抬得起来要等路径出来再看长度
  // （端口直线距离 5 m、路却绕了 20 m 的链接很多，按距离判会把它按在端口平面上一路平推，跟别的线打架）。
  const bandOf = (a, b) => {
    const dx = Math.abs(b.pos.x - a.pos.x);
    const dy = Math.abs(b.pos.y - a.pos.y);
    return dx >= dy ? 1 : 2;
  };
  // 端口格是禁区：另一条线正好压在这个口上，两根带子就在同一高度撞在一起
  // （实测 713 处这种 T 形重叠）。用 hist 加一笔软代价（不走 usage：它每轮清零），
  // A* 会主动绕开，绕不开也不会因此断链。
  for (const e of entries) {
    const g = grids[e.layer];
    if (!g) continue;
    const c = portCache.get(e);
    for (const p of [...c.solidIn, ...c.solidOut, ...c.fluidIn, ...c.fluidOut]) {
      for (const band of g.bands) {
        const ix = band.ixOf(p.pos.x);
        const iy = band.iyOf(p.pos.y);
        if (ix < band.minIx || iy < band.minIy || ix >= band.minIx + band.nx || iy >= band.minIy + band.ny) continue;
        band.hist[band.at(ix, iy)] += 4;
      }
    }
  }

  // 按档分栅格：同一档的线才争用（同档同平面，共格=真重叠）；不同档差 80 cm，
  // 竖直交叉是允许的，不参与争用。实测合成一张栅格反而更差（交叉 51 → 96）。
  const byGrid = new Map();
  for (const j of jobs) {
    for (const leg of j.legs) {
      leg.band = bandOf(leg.from, leg.to);
      leg.kind = j.r.kind;
      leg.lead = straightOf(leg.from, leg.to) < 500 ? 1 : 3;
      const key = `${leg.li}|${leg.band}`;
      if (!byGrid.has(key)) byGrid.set(key, []);
      byGrid.get(key).push(leg);
    }
  }
  const routeAll = () => {
    for (const [key, legs] of byGrid) {
      const [li, band] = key.split('|').map(Number);
      const grid = grids[li]?.bands[band];
      if (!grid) continue;
      // 管道优先占位：同一档里先排管道，传送带随后绕开（用户要求的"先管后带"）
      legs.sort(
        (a, b) =>
          (a.kind === 'pipe' ? 0 : 1) - (b.kind === 'pipe' ? 0 : 1) ||
          straightOf(a.from, a.to) - straightOf(b.from, b.to),
      );
      const res = negotiate(
        grid,
        legs.map((l) => ({ from: l.from, to: l.to, lead: l.lead })),
        { rounds: NEGOTIATE_ROUNDS, presW: PRES_W, turnPenalty: TURN_PENALTY },
      );
      legs.forEach((l, i) => (l.pts = res.paths[i]));
      out.stats.overlap = (out.stats.overlap ?? 0) + res.over;
      if (process.env.ROUTE_DEBUG) {
        const failed = res.paths.filter((p) => !p).length;
        console.error(`  L${li} band${band}：${legs.length} 条，残重叠 ${res.over}，没路径 ${failed}，栅格 ${grid.nx}x${grid.ny}`);
      }
    }
  };
  routeAll();
  // 升降机井道是实体，别的线不能横穿。竖段位置只有布完才定，所以走第二遍：
  // 把上一遍算出的竖轴格加成软障碍（hist），再重布一次 —— 井道不会被穿，自己的线照样过。
  // 一遍不够：重布后竖段会挪位置，新井道又没人避。反复三轮，旧的也一直记着。
  for (let pass = 0; pass < 3; pass++) {
    const shaftCells = new Map();
    for (const j of jobs) {
      for (const leg of j.legs) {
        if (!leg.pts) continue;
        const p = planeOf(leg.li, leg.band, leg.kind);
        const z = stairPath(leg.pts, leg.from.pos.z, leg.to.pos.z, p, p);
        if (!z) continue;
        for (let i = 1; i < z.length; i++) {
          if (Math.hypot(z[i].x - z[i - 1].x, z[i].y - z[i - 1].y) > 1 || Math.abs(z[i].z - z[i - 1].z) < 1) continue;
          const zlo = Math.min(z[i - 1].z, z[i].z);
          const zhi = Math.max(z[i - 1].z, z[i].z);
          // 井道穿楼板：竖段跨过的**每一层每一档**都要标，否则上层/邻层的线在别的栅格里
          // 照样从井道旁边 1 m 擦过去（跨层 83 条，竖轴被穿一直下不来）。
          for (let li2 = 0; li2 < layers.length; li2++) {
            for (let b2 = 0; b2 < BANDS.length; b2++) {
              const grid = grids[li2]?.bands[b2];
              if (!grid) continue;
              const p2 = planeOf(li2, b2, leg.kind);
              if (p2 < zlo - 1 || p2 > zhi + 1) continue;
              const ix = grid.ixOf(z[i].x);
              const iy = grid.iyOf(z[i].y);
              if (ix < grid.minIx || iy < grid.minIy || ix >= grid.minIx + grid.nx || iy >= grid.minIy + grid.ny) continue;
              // 升降机是 2×2 m 的实体：只标轴心那一格，别的线从旁边 1 m 擦过去照样穿模
              // （审计口径 <100 cm）。轴心 + 四邻一起标，软代价 30/格，绕不过去时还能过。
              // 试过 ±2 m（5×5）：带子 1600→2006、交叉 114→168、竖轴被穿 45→74，全面变差。
              for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const x = ix + dx;
                const y = iy + dy;
                if (x < grid.minIx || y < grid.minIy || x >= grid.minIx + grid.nx || y >= grid.minIy + grid.ny) continue;
                shaftCells.set(`${li2}|${b2}|${x}|${y}`, { grid, idx: grid.at(x, y) });
              }
            }
          }
        }
      }
    }
    if (!shaftCells.size) break;
    for (const { grid, idx } of shaftCells.values()) grid.hist[idx] += 30;
    routeAll();
    if (process.env.ROUTE_DEBUG) console.error(`[井道] 第 ${pass + 1} 轮 ${shaftCells.size} 格加成障碍，重布一遍`);
  }

  let why = '';
  const beltLinks = [];
  const pipeLinks = [];
  for (const j of jobs) {
    const r = j.r;
    let bad = null;
    const parts = [];
    for (const leg of j.legs) {
      const grid = grids[leg.li]?.bands[leg.band];
      if (!leg.pts) {
        if (!grid) {
          bad = '这一层没有栅格';
          break;
        }
        // 和 orthoPath 同一套：先试 lead，堵了退到 1 m
        const ahead = (p) => {
          for (const l of leg.lead > 1 ? [leg.lead, 1] : [leg.lead]) {
            const c = grid.freeAhead(p.pos, p.facing, { lead: l, self: p.self ?? null });
            if (c) return { c };
          }
          return { why: grid.aheadFail.why };
        };
        const sp = ahead(leg.from);
        const tp = ahead(leg.to);
        if (!sp.c) bad = `出口外被堵住（${sp.why}）`;
        else if (!tp.c) bad = `入口外被堵住（${tp.why}）`;
        else if (process.env.REACH_DEBUG) {
          const c = connected(grid, sp.c, tp.c);
          bad = `栅格上绕不过去（连通域 ${c.size}/${grid.nx * grid.ny} 格，可达 ${c.reach}）`;
        } else bad = '栅格上绕不过去';
        break;
      }
      // 整条线用一个平面：沿 X 的线走 1 档、沿 Y 的走 2 档，两条不同方向的线差 80 cm
      const px = planeOf(leg.li, leg.band, leg.kind);
      const py = px;
      const z = stairPath(leg.pts, leg.from.pos.z, leg.to.pos.z, px, py);
      if (!z) {
        bad = '走线太短';
        break;
      }
      leg.px = px;
      leg.py = py;
      parts.push(z);
      out.stats.bands[leg.band] = (out.stats.bands[leg.band] ?? 0) + 1;
    }
    if (bad) {
      if (process.env.PORT_DEBUG) console.error(`MAP ${r.item} ${bad}\n${gridMap(grids[r.la]?.base, r.from.pos, r.from.facing)}${gridMap(grids[r.lb]?.base, r.to.pos, r.to.facing)}`);
      out.problems.push(`${r.tag ?? r.item}：${r.item} 从第 ${r.la} 层到第 ${r.lb} 层没布通（${r.kind === 'belt' ? '带子' : '管子'}：${bad}；到 ${r.to.block ?? ''} ${r.to.port ?? '-'}）${process.env.PORT_DEBUG ? ` [from (${Math.round(r.from.pos.x)},${Math.round(r.from.pos.y)},${Math.round(r.from.pos.z)}) facing ${r.from.facing?.x},${r.from.facing?.y} host ${r.from.entity?.instanceName?.split('.').pop()} | to (${Math.round(r.to.pos.x)},${Math.round(r.to.pos.y)},${Math.round(r.to.pos.z)}) facing ${r.to.facing?.x},${r.to.facing?.y} host ${r.to.entity?.instanceName?.split('.').pop()}]` : ''}`);
      why = bad;
      continue;
    }
    const pts = parts.length === 1 ? parts[0] : dedupe(parts.flat());
    if (span(pts) <= 50) continue;
    if (process.env.PATH_DEBUG && pts.some((p) => Math.hypot(p.x - Number(process.env.PATH_DEBUG_X ?? 7700), p.y - Number(process.env.PATH_DEBUG_Y ?? 8100)) < 400))
      console.error(`PATH ${r.tag} ${r.item} legs=${j.legs.length} ${pts.map((p) => `(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})`).join(' ')}`);
    if (process.env.SLOPE_DEBUG) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const dh = Math.hypot(b.x - a.x, b.y - a.y);
        if (dh > 1 && Math.abs(b.z - a.z) / dh > 0.705)
          console.error(
            `STEEP ${r.tag} ${r.item} ${r.kind} legs=${j.legs.length} 段 ${Math.round(dh)}cm 坡 ${(Math.abs(b.z - a.z) / dh).toFixed(2)} (${Math.round(a.x)},${Math.round(a.y)},${Math.round(a.z)}) → (${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.z)})`,
          );
      }
    }
    const link =
      r.kind === 'belt'
        ? { points: pts, flow: r.flow, from: r.from, to: r.to, kind: 'belt' }
        : { points: pts, flow: r.flow, item: r.item, kind: 'pipe', from: r.from?.entity ? r.from : null, to: r.to?.entity ? r.to : null };
    // 直段太短塞不下驼峰时，退而把整条线抬到第三层（plane + 240）：
    // 竖段位置已经选好，重算一遍高度就行，不需要额外长度。
    if (j.legs.length === 1) {
      const leg = j.legs[0];
      link.raw = leg.pts.map((p) => ({ x: p.x, y: p.y }));
      link.z0 = leg.from.pos.z;
      link.z1 = leg.to.pos.z;
      link.px = leg.px;
      link.py = leg.py;
    }
    (r.kind === 'belt' ? beltLinks : pipeLinks).push(link);
  }

  // 交叉处做"门"形驼峰：同高度的两条线在 XY 相交时，抬其中一条 +240 cm
  // （两端各一段竖直升降、中间 3 m 平顶），游戏里就是一座小桥。
  const hump = addCrossingHumps([...beltLinks, ...pipeLinks]);
  const shifted = shiftCrossings([...beltLinks, ...pipeLinks]);
  // 拐角切 45°：放在驼峰之后，驼峰自己的竖直段不会被切。
  // 只管带子：管道走的是圆角样条，切 45° 反而把拐角拆成两个半径不足的小弯（游戏里看着是断的）。
  for (const link of beltLinks) link.points = chamferCorners(link.points);
  if (process.env.ROUTE_DEBUG)
    console.error(`[驼峰] 交叉 ${hump.before} 处 → 驼峰 ${hump.made} / 整条抬高 ${shifted} → 剩 ${hump.after} 处`);

  const belt = addBelts(schema, game, { links: beltLinks, serial });
  out.belts = belt.belts;
  out.lifts = [...lifts, ...belt.lifts];
  out.passthroughs = passthroughs;
  out.problems.push(...belt.problems);
  out.stats.belts = belt.stats.belts;
  out.stats.length = belt.stats.length;

  const pipe = addPipes(schema, { links: pipeLinks, serial });
  out.pipes = pipe.pipes;
  out.holes = holes;
  out.stats.pipes = pipe.stats.pipes;
  out.stats.pipeLength = pipe.stats.length;
  out.stats.pipeOpen = pipe.stats.open;
  out.stats.fluidLinks = pipeLinks.length;
  out.problems.push(...pipe.problems);

  if (process.argv.includes('--dump')) {
    const name = process.argv[process.argv.indexOf('--name') + 1];
    fs.writeFileSync(
      `tmp/legs-${name}.json`,
      JSON.stringify(
        beltLinks.map((l) => ({
          from: { name: l.from.entity?.instanceName ?? '(行接口)', port: l.from.port },
          to: { name: l.to.entity?.instanceName ?? '(行接口)', port: l.to.port },
          flow: l.flow,
          points: l.points,
        })),
        null,
        1,
      ),
    );
    fs.writeFileSync(
      `tmp/fluid-${name}.json`,
      JSON.stringify(
        pipeLinks.map((l) => ({
          item: l.item,
          flow: Math.round(l.flow),
          from: l.from ? `${l.from.entity.instanceName}.${l.from.port}` : '(接口墙)',
          to: l.to ? `${l.to.entity.instanceName}.${l.to.port}` : '(接口墙)',
          points: l.points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) })),
        })),
        null,
        1,
      ),
    );
  }

  out.wiredIn = wiredIn;
  out.wiredOut = wiredOut;
  out.stats.stubs = stubs.size;
  return out;
}
