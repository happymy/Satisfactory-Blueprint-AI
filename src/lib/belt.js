// 传送带：**一条折线一根带子**，样条点就是折线的拐点（直角弯在带子内部完成，不会断开）。
//
// 带子实体骨架来自 schema（Build_ConveyorBeltMk*_C + ConveyorAny0/Any1 两个组件），
// 样条点与连接关系由这里重建：mSplineData 首点落在 actor 原点，每点的切线取**自己那段**
// 位移的一半（真实蓝图实测：300 cm 的带子切线是 150；斜段按 3D 长度算）。
// 整条折线长度超过单根带子上限（真实蓝图实测最长 5600 cm）时按段切开，首尾相接。
import { cloneSample } from './blueprint.js';
import { setV46Spline } from './version-normalize.js';
import { attachPassthrough, buildLift, holePoints, pickLiftLevel, validLiftHeight } from './lift.js';

const MAX_BELT = 5000;

const INPUT = 'ConveyorAny0'; // FCD_INPUT
const OUTPUT = 'ConveyorAny1'; // FCD_OUTPUT
const BELT_PATH = {
  1: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk1/Build_ConveyorBeltMk1.Build_ConveyorBeltMk1_C',
  2: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk2/Build_ConveyorBeltMk2.Build_ConveyorBeltMk2_C',
  3: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk3/Build_ConveyorBeltMk3.Build_ConveyorBeltMk3_C',
  4: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk4/Build_ConveyorBeltMk4.Build_ConveyorBeltMk4_C',
  5: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk5/Build_ConveyorBeltMk5.Build_ConveyorBeltMk5_C',
  6: '/Game/FactoryGame/Buildable/Factory/ConveyorBeltMk6/Build_ConveyorBeltMk6.Build_ConveyorBeltMk6_C',
};

/** 按流量挑最低够用的等级（items/min）。 */
export function pickBelt(game, flow) {
  const levels = Object.entries(game.belts)
    .map(([k, b]) => ({ level: Number(k.replace('mk', '')), speed: b.speed }))
    .sort((a, b) => a.speed - b.speed);
  return levels.find((l) => l.speed >= flow - 1e-6) ?? levels.at(-1);
}

/** 给走线补上出入口的直角段：出口朝 +y，入口朝 -y，中间在 laneY 这条走廊里横穿。 */
export function manhattan(start, end, laneY) {
  const points = [{ x: start.x, y: start.y, z: start.z }, { x: start.x, y: laneY, z: start.z }];
  if (Math.abs(end.x - start.x) > 1e-6) points.push({ x: end.x, y: laneY, z: end.z });
  points.push({ x: end.x, y: end.y, z: end.z });
  return dedupe(points);
}

/**
 * 走廊 + 侧向竖向通道的走线：出端口 → 下方走廊 → 侧向通道 → 目标行上方走廊 → 进端口。
 * 侧向通道在布局外面，所以竖向穿行不会碰任何机器。
 */
export function corridorRoute(start, end, { fromLaneY, toLaneY, corridorX }) {
  return dedupe([
    start,
    { x: start.x, y: fromLaneY, z: start.z },
    { x: corridorX, y: fromLaneY, z: start.z },
    { x: corridorX, y: toLaneY, z: end.z },
    { x: end.x, y: toLaneY, z: end.z },
    end,
  ]);
}

const dedupe = (points) =>
  points.filter(
    (p, i) =>
      i === 0 ||
      Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y, p.z - points[i - 1].z) > 25,
  );

/**
 * 一根直线带子（或一组首尾相接的带子）铺在 points 上，并接到两端端口。
 * @param {{points: {x:number,y:number,z:number}[], flow: number, from: {entity: object, port: string}, to: {entity: object, port: string}}} link
 */
export function addBelts(schema, game, { links, serial }) {
  const belts = [];
  const lifts = [];
  const passthroughs = [];
  const problems = [];

  for (const link of links) {
    const { level, speed } = pickBelt(game, link.flow);
    const sample = schema.buildings?.[BELT_PATH[level]];
    if (!sample) {
      problems.push(`schema 里没有传送带 Mk${level} 的样本`);
      continue;
    }
    const holes=holePoints(link);
    const invalid = link.points.findIndex((b,i,pts) => i && b.z !== pts[i-1].z &&
      Math.hypot(b.x-pts[i-1].x,b.y-pts[i-1].y)<1 && !validLiftHeight(b.z-pts[i-1].z,Number(holes.has(b))+Number(holes.has(pts[i-1]))));
    if (invalid > 0) {
      problems.push(`第 ${invalid} 段升降机高度须为 4～48 整米，超高请分井接续`);
      continue;
    }
    const points = dedupe(link.points);
    // 两端 20~30 cm 的尾巴（栅格抖动留下的）游戏会改写走向：并进端点
    while (points.length > 2 && dist(points.at(-1), points.at(-2)) < 50) points.splice(-2, 1);
    while (points.length > 2 && dist(points[0], points[1]) < 50) points.splice(1, 1);
    if (points.length < 2) {
      problems.push(`走线不足两个点（${link.from?.entity?.className ?? '行接口'} → ${link.to?.entity?.className ?? '行接口'}）`);
      continue;
    }

    // 横平竖直：水平段是一根根直带子，竖直段换升降机（带子不能竖着爬）
    let prev = link.from?.entity ? { entity: link.from.entity, port: link.from.port } : null;
    for (const piece of splitVertical(points)) {
      if (piece.kind === 'lift') {
        const lift = makeLift(schema, game, piece, link, serial, holes);
        if (holes.has(piece.a)) passthroughs.push(attachPassthrough(schema,{
          ...holes.get(piece.a),serial:serial(),ascending:piece.b.z>piece.a.z,before:prev.entity,after:lift,
        }));
        if (prev) connect(schema, prev.entity, prev.port, lift, lift.ports.inp.name);
        lifts.push(lift);
        prev = { entity: lift, port: lift.ports.out.name };
        continue;
      }
      const chain = splitSpline(splinePath(piece.pts), MAX_BELT).map((path) =>
        buildBelt(schema, sample, { path, serial: serial() }),
      );
      if (!chain.length) continue;
      for (let i = 0; i < chain.length - 1; i++) connect(schema, chain[i], OUTPUT, chain[i + 1], INPUT);
      if (prev) connect(schema, prev.entity, prev.port, chain[0], INPUT);
      prev = { entity: chain.at(-1), port: OUTPUT };
      belts.push(...chain);
    }
    if (prev && link.to?.entity) connect(schema, prev.entity, prev.port, link.to.entity, link.to.port);
    link.speed = speed;
    if (process.env.TRACE) console.error('belt', Math.round(belts.reduce((n, b) => n + b.length, 0)), points.length);
  }

  return {
    belts,
    lifts,
    passthroughs,
    problems,
    stats: {
      belts: belts.length,
      length: belts.reduce((n, b) => n + b.length, 0),
      levels: belts.reduce((m, b) => ({ ...m, [b.level]: (m[b.level] ?? 0) + 1 }), {}),
    },
  };
}

/**
 * 折线按"竖直段"拆件：水平折线一根/串带子，竖直段一台升降机。
 * 升降机两个嘴同向（都在 actor 竖轴上、朝同一面），所以竖直段只能落在直段中间；
 * 相邻两段的方向就是升降机的 yaw。
 */
export function splitVertical(points) {
  const pieces = [];
  let run = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1 && Math.abs(b.z - a.z) > 1) {
      pieces.push({ kind: 'belt', pts: run });
      pieces.push({ kind: 'lift', a, b });
      run = [b];
    } else run.push(b);
  }
  pieces.push({ kind: 'belt', pts: run });
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.kind !== 'lift') continue;
    const before = pieces.slice(0, i).reverse().find((q) => q.kind === 'belt' && q.pts.length >= 2);
    const after = pieces.slice(i + 1).find((q) => q.kind === 'belt' && q.pts.length >= 2);
    // dirIn = 进升降机时的行进方向；dirOut = 出升降机后的行进方向
    p.dirIn = before ? unit2(before.pts.at(-2), before.pts.at(-1)) : null;
    p.dirOut = after ? unit2(after.pts[0], after.pts[1]) : null;
  }
  return pieces.filter((p) => p.kind === 'lift' || p.pts.length >= 2);
}

const unit2 = (a, b) => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l = Math.hypot(dx, dy);
  return l < 1e-6 ? null : { x: dx / l, y: dy / l };
};

function makeLift(schema, game, { a, b, dirIn, dirOut }, link, serial, holes) {
  // 嘴方向铁律：必须是 0/90/180/270。unit2 可能给出斜向（折线圆角），不 snap 会让
  // yawFacing() 抛错 → buildLift 被 catch 吞掉 → 升降机漏建 → 垂直口错位/漏连。
  const snap90 = (d) => (((Math.round((Math.atan2(d.y, d.x) * 180) / Math.PI / 90) * 90) % 360) + 360) % 360;
  // 嘴要朝着带子那一侧：入口嘴朝来向的反面，出口嘴朝去向（存档 624 处下端接嘴实测）
  const inDir = dirIn ?? link.from?.facing ?? dirOut;
  const outDir = dirOut ?? link.to?.facing ?? dirIn;
  // 嘴朝「接在这头的带子往外延伸」方向：入口朝来向反面、出口朝去向。两端同一规矩，
  // 上行/下行都不翻转（lift.js 复测：翻转会让井顶/井底嘴整整反 180°）。
  const yaw = inDir ? snap90({ x: -inDir.x, y: -inDir.y }) : 0;
  const topYaw = outDir ? snap90(outDir) : yaw;
  return buildLift(schema, {
    level: pickLiftLevel(game, link.flow),
    bottom: a,
    top: b,
    serial: serial(),
    snaps:Number(holes.has(a))+Number(holes.has(b)),
    yaw:holes.has(a) ? (holes.get(a).yaw+180)%360 : yaw,
    topYaw:holes.get(b)?.yaw ?? topYaw,
  });
}

/**
 * 折线切段：默认（corners=true）在每个拐点断开，一段直线一根带子；
 * 带子走 corners=false —— 一根带子含拐点、由 splinePath 圆角平滑（直角弯不断开）。
 * 超长的直段再按长度上限切。
 */
export function splitPolyline(points, max = MAX_BELT, { corners = true } = {}) {
  if (!corners) return chop(points, max);
  const runs = [];
  let run = [points[0]];
  for (let i = 1; i < points.length; i++) {
    run.push(points[i]);
    const b = points[i];
    const a = points[i - 1];
    const c = points[i + 1];
    // 只在 XY 上判拐弯：桥的斜坡是同一条直线上抬，不算拐点
    const turn = c && Math.abs((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)) > 1;
    if (turn) {
      runs.push(run);
      run = [b];
    }
  }
  if (run.length > 1) runs.push(run);
  // 太短的直段（栅格上一步的抖动）并回上一段，否则会被当成碎片丢掉、把链路断开
  const merged = [];
  for (const r of runs) {
    const prev = merged.at(-1);
    const len = prev ? dist(r[0], r.at(-1)) : Infinity;
    if (prev && len < 50) prev.push(...r.slice(1));
    else merged.push(r);
  }
  return merged.flatMap((pts) => chop(pts, max));
}

function chop(points, max = MAX_BELT) {
  const lerp = (a, b, t) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  });
  const parts = [];
  let head = null; // 队首退化成一点时的暂存，等下一段来了并进去，别把链路头丢掉
  const emit = (pts) => {
    if (pts.length < 2) return;
    if (dist(pts[0], pts.at(-1)) > 25) {
      parts.push(head ? [...head, ...pts.slice(1)] : pts);
      head = null;
    } else if (parts.length) parts.at(-1).push(...pts.slice(1));
    else head = pts;
  };
  let current = [points[0]];
  let used = 0;
  for (let i = 1; i < points.length; i++) {
    let a = points[i - 1];
    let segLen = dist(a, points[i]);
    while (used + segLen > max && segLen > 1e-6) {
      // 切点落在离拐点不到 50 cm 的地方会切出一小截废段（游戏会改写走向）：
      // 这点余量并进当前这根（实测单根上限 5600，超 50 cm 无妨）
      if (max - used < 50 || segLen - (max - used) < 50) break;
      const t = (max - used) / segLen;
      if (t <= 1e-6) {
        emit(current);
        current = [a];
        used = 0;
        continue;
      }
      const mid = lerp(a, points[i], t);
      current.push(mid);
      emit(current);
      a = mid;
      segLen = dist(a, points[i]);
      current = [a];
      used = 0;
    }
    current.push(points[i]);
    used += segLen;
  }
  emit(current);
  return parts;
}

/**
 * 控制点 → 真实曲线采样（Hermite；切线就是 Leave/ArriveTangent）。
 * 游戏渲染和校验的是这条样条，不是控制点之间的弦 —— 数交叉、量坡度都要按它算。
 */
export function sampleSpline(nodes, step = 50) {
  const out = [];
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const d = dist(a.p, b.p);
    const n = Math.max(2, Math.ceil(d / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const s = k / n;
      const s2 = s * s;
      const s3 = s2 * s;
      const h00 = 2 * s3 - 3 * s2 + 1;
      const h10 = s3 - 2 * s2 + s;
      const h01 = -2 * s3 + 3 * s2;
      const h11 = s3 - s2;
      out.push({
        x: h00 * a.p.x + h10 * a.leave.x + h01 * b.p.x + h11 * b.arrive.x,
        y: h00 * a.p.y + h10 * a.leave.y + h01 * b.p.y + h11 * b.arrive.y,
        z: h00 * a.p.z + h10 * a.leave.z + h01 * b.p.z + h11 * b.arrive.z,
      });
    }
  }
  return out;
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const scale = (v, k) => ({ x: v.x * k, y: v.y * k, z: v.z * k });
/** 单位向量（含 z）：斜带子的切线要跟上升角一致；水平段的 z=0，与已验证的形状完全一致。 */
const unit3 = (a, b) => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const l = Math.hypot(dx, dy, dz);
  return l < 1e-6 ? { x: 0, y: 0, z: 0 } : { x: dx / l, y: dy / l, z: dz / l };
};

/**
 * 折线 → 样条点：每个拐点削成圆弧（沿两边各退 r 插入两个切点），
 * 切点切线沿各自那段的方向。
 *
 * 切线是**导数**（Unreal 的 Hermite 口径，贝塞尔控制柄 = 切线/3），不是控制柄本身：
 * 实测人类蓝图 90° 圆角 r=100 的两端切线是 1.6r（= 3 × 0.55r，正好是圆弧的控制柄系数）。
 * 早先按"切线就是控制柄"写 0.55r，游戏渲染出来的圆角只有 1/3 大，看着像直角被啃掉一块。
 */
const ARC_HANDLE = 1.65; // = 3 × 0.55

export function splinePath(points, { radius = 300, fixedRadius = false, bend } = {}) {
  const n = points.length;
  const dirs = [];
  for (let i = 0; i < n - 1; i++) dirs.push(unit3(points[i], points[i + 1]));

  // 折角 → 两个重合节点，各自切向连续（真实蓝图全是这个手法：零长段两端切线都是 1 cm）。
  // 单节点 arrive≠leave 时游戏会把带子拧转、把管道拉断 —— 实测 v9 带子 750 处、管道 1090 处。
  const nodes = [];
  const kink = (i, uIn, uOut) => {
    nodes.push({
      p: points[i],
      arrive: scale(uIn, dist(points[i - 1], points[i]) / 2),
      leave: scale(uIn, 1),
    });
    nodes.push({
      p: points[i],
      arrive: scale(uOut, 1),
      leave: scale(uOut, dist(points[i], points[i + 1]) / 2),
    });
  };

  nodes.push({
    p: points[0],
    // 首尾没有相邻段，切线取 1 cm 同向（真实蓝图也是这样，写 0 会被游戏当"自动"重算）
    arrive: scale(dirs[0], 1),
    leave: scale(dirs[0], dist(points[0], points[1]) / 2),
  });
  for (let i = 1; i < n - 1; i++) {
    const uIn = dirs[i - 1];
    const uOut = dirs[i];
    const straight = uIn.x * uOut.x + uIn.y * uOut.y + uIn.z * uOut.z > 0.9999;
    if (straight) {
      nodes.push({
        p: points[i],
        arrive: scale(uIn, dist(points[i - 1], points[i]) / 2),
        leave: scale(uOut, dist(points[i], points[i + 1]) / 2),
      });
      continue;
    }
    // 圆角半径不能把段吃光：两侧各退 r 后中间要留 ≥60 cm，圆角本身的弦也要 ≥50 cm
    // （r ≥ 40 → 弦 56 cm），否则相邻两个圆角把 1 m 的段切成 1~20 cm 的残段，
    // 游戏会改写走向（实测 7 根）。不够就干脆不圆角 —— 拐点仍在同一根带子里，不会断。
    const lenIn = dist(points[i - 1], points[i]);
    const lenOut = dist(points[i], points[i + 1]);
    const r = fixedRadius ? radius : Math.min(radius, (lenIn - 60) / 2, (lenOut - 60) / 2);
    if (r < 40) {
      kink(i, uIn, uOut);
      continue;
    }
    // 切点必须落在**各自那段的三维直线**上（z 也跟着退），
    // 否则把整段的爬升压到退后的那一小截里，坡度直接爆表（实测 326 根带子报"太陡"）。
    const {before,after,tangent} = bend ? bend(uIn) : {before:r,after:r,tangent:r*ARC_HANDLE};
    const a = { x: points[i].x - uIn.x * before, y: points[i].y - uIn.y * before, z: points[i].z - uIn.z * before };
    const b = { x: points[i].x + uOut.x * after, y: points[i].y + uOut.y * after, z: points[i].z + uOut.z * after };
    const arrive = scale(uIn, dist(nodes.at(-1).p, a) / 2);
    if (bend) nodes.at(-1).leave = arrive;
    nodes.push({ p: a, arrive, leave: scale(uIn, tangent) });
    nodes.push({ p: b, arrive: scale(uOut, tangent), leave: scale(uOut, dist(b, points[i + 1]) / 2) });
  }
  const last = n - 1;
  if (last >= 1) {
    nodes.push({
      p: points[last],
      arrive: scale(dirs[last - 1], dist(nodes.at(-1).p, points[last]) / 2),
      leave: scale(dirs[last - 1], 1),
    });
  }
  if (!fixedRadius) redistributeZ(points, nodes);
  clampTangents(nodes);
  return nodes;
}

/**
 * 切线模长不许超过相邻节点间距的 1.5 倍 —— 人类蓝图就是这个口径
 * （100 cm 的段用 50；圆角两端 1.6r 对 1.41r 的弦，正好在限内）。
 * 超了三次样条会冲出节点、绕成小圈：实测最差 1223 倍，管道看着像断成一团。
 * 只缩模长不改方向，z 分量一起缩。
 */
function clampTangents(nodes) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const prev = nodes[i - 1];
    const next = nodes[i + 1];
    // 重合节点（折角拆出来的零长段）不夹：夹到 0 会让那一端的切向消失
    if (prev && dist(prev.p, n.p) > 1e-6) n.arrive = clampTo(n.arrive, dist(prev.p, n.p) * 1.5);
    if (next && dist(n.p, next.p) > 1e-6) n.leave = clampTo(n.leave, dist(n.p, next.p) * 1.5);
  }
}

const clampTo = (v, max) => {
  const m = Math.hypot(v.x, v.y, v.z);
  return m > max && m > 1e-6 ? scale(v, max / m) : v;
};

/**
 * 圆角把路径在水平方向缩短了（直角处折线走 2r，圆弧只走 πr/2），
 * 而 z 是按折线长度分配的 —— 拐弯处的爬升被压进更短的弧线里，坡度 0.65 涨到 0.92，
 * 游戏直接报"太陡"。这里按**实际曲线**的水平弧长重分一次 z：弧长用弦长·(θ/2)/sin(θ/2) 计，
 * 整条再拉伸回原总长（保证末端 z 还是端口高度），起点 z 不变。
 */
function redistributeZ(points, nodes) {
  const hz = [0];
  for (let i = 1; i < points.length; i++) {
    const h = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    // 竖直段（竖管/竖井）水平不前进：按水平长度重分会把整根的爬升抹平，直接不动它
    if (h < 0.5 * Math.hypot(h, points[i].z - points[i - 1].z)) return;
    hz.push(hz[i - 1] + h);
  }
  const totalH = hz.at(-1);
  if (!(totalH > 1) || nodes.length < 2) return;

  const hs = [0];
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const chord = Math.hypot(b.p.x - a.p.x, b.p.y - a.p.y);
    const la = Math.hypot(a.leave.x, a.leave.y);
    const lb = Math.hypot(b.arrive.x, b.arrive.y);
    let k = 1;
    if (la > 1e-6 && lb > 1e-6) {
      const cos = (a.leave.x * b.arrive.x + a.leave.y * b.arrive.y) / (la * lb);
      const th = Math.acos(Math.max(-1, Math.min(1, cos)));
      if (th > 1e-3) k = th / 2 / Math.sin(th / 2);
    }
    hs.push(hs[i - 1] + chord * k);
  }
  const scale = totalH / hs.at(-1);

  const zAt = (h) => {
    let j = 1;
    while (j < hz.length - 1 && hz[j] < h) j++;
    const t = Math.max(0, Math.min(1, (h - hz[j - 1]) / Math.max(1e-6, hz[j] - hz[j - 1])));
    return points[j - 1].z + (points[j].z - points[j - 1].z) * t;
  };
  for (let i = 0; i < nodes.length; i++) nodes[i].p = { ...nodes[i].p, z: zAt(hs[i] * scale) };
  // 切线也要跟着改：原来切线的 z 分量按旧坡度算，比新的段内坡度陡，
  // 样条在节点之间就会先冲高再回落，局部坡度照样爆表（实测 50 根报太陡）。
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const hx = Math.hypot(b.p.x - a.p.x, b.p.y - a.p.y);
    if (hx < 1e-6) continue;
    const slope = (b.p.z - a.p.z) / hx;
    const lz = Math.hypot(a.leave.x, a.leave.y);
    if (lz > 1e-6) a.leave.z = slope * lz;
    const az = Math.hypot(b.arrive.x, b.arrive.y);
    if (az > 1e-6) b.arrive.z = slope * az;
  }
}

// 先成弧，再在相切点或直段中间断开；用两条切角腿长保守估计弧长。
export function splitSpline(nodes, max) {
  const parts = [];
  let run = [nodes[0]], used = 0;
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i-1], b = nodes[i], d = dist(a.p,b.p);
    const dir = unit3(a.p,b.p);
    const straight = [a.leave,b.arrive].every(t => t.x*dir.x+t.y*dir.y+t.z*dir.z >= 0.99999*Math.hypot(t.x,t.y,t.z));
    const count = straight ? Math.max(1,Math.ceil(d/max)) : 1;
    const length = straight ? d/count : d*Math.SQRT2;
    for (let k = 1; k <= count; k++) {
      const last = run.at(-1);
      if (used + length > max && run.length > 1) {
        parts.push(run);
        run = [last];
        used = 0;
      }
      if (count === 1) run.push(b);
      else {
        const offset = scale(dir,k*length);
        const p = k === count ? b.p : { x:a.p.x+offset.x, y:a.p.y+offset.y, z:a.p.z+offset.z };
        const tangent = scale(dir,length/2);
        run[run.length-1] = { ...last, leave:tangent };
        run.push({ p, arrive:tangent, leave:k === count ? b.leave : tangent });
      }
      used += length;
    }
  }
  if (run.length > 1) parts.push(run);
  return parts;
}

function buildBelt(schema, sample, { path, serial }) {
  const origin = path[0].p;
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: origin });
  const actor = objects[0];

  setV46Spline(actor, path, schema.splinePoint);
  // 游戏 1.2.6 的带子视觉创建(GetBeltSourceSplinesOrdered)要求 mCustomizationData，
  // schema 带子样本缺这个字段 → 建造时崩(TArray resize 2^31)。从真实样本深拷贝补上。
  if (!actor.properties.mCustomizationData && schema.beltCustomization) {
    actor.properties.mCustomizationData = structuredClone(schema.beltCustomization);
  }

  const level = Number(className.match(/Mk(\d+)/)?.[1] ?? 0);
  return {
    objects,
    instanceName,
    className,
    level,
    length: path.slice(1).reduce((n, node, i) => n + dist(path[i].p, node.p), 0),
    comp: (name) => `${instanceName}.${name}`,
  };
}

/** 双向登记两端组件的 mConnectedComponent（游戏按组件重算走向，缺一半就断）。 */
export function connect(schema, a, aPort, b, bPort) {
  const aComp = findComponent(a, aPort);
  const bComp = findComponent(b, bPort);
  if (!aComp || !bComp) throw new Error(`缺少端口 ${a.instanceName}.${aPort} / ${b.instanceName}.${bPort}`);
  if (aComp === bComp) throw new Error(`端口自环 ${aComp.instanceName}`);
  for (const [comp, other] of [[aComp, bComp], [bComp, aComp]]) {
    const target = comp.properties?.mConnectedComponent?.value?.pathName;
    if (target && target !== other.instanceName) throw new Error(`端口已占用 ${comp.instanceName} → ${target}`);
  }
  setRef(schema, aComp, b, bPort);
  setRef(schema, bComp, a, aPort);
  return true;
}

function findComponent(entity, port) {
  return entity.objects.find((o) => o.instanceName === `${entity.instanceName}.${port}`);
}

// 节点形态照抄真实样本：手写属性节点写不回去（真机验证过）
function setRef(schema, comp, peerEntity, peerPort) {
  const node = structuredClone(schema.connectionRef);
  node.value.levelName = 'Persistent_Level';
  node.value.pathName = `${peerEntity.instanceName}.${peerPort}`;
  comp.properties ??= {};
  comp.properties.mConnectedComponent = node;
}

/** 机器的端口组件（供接线用）：只看带子能接的端口，输入/输出按名字区分。 */
export function machinePorts(ports, buildPath) {
  const list = ports[buildPath] ?? {};
  return Object.entries(list)
    .filter(([name]) => !/pipe|hyper/i.test(name))
    .map(([name, offset]) => {
      // 端口朝向：机器/分流器的带子口都在 ±x / ±y 面上，取偏移里更长的轴（端口可能不在正中）
      const ax = Math.abs(offset.x) >= Math.abs(offset.y);
      return {
        name,
        offset,
        facing: ax
          ? { x: Math.sign(offset.x), y: 0 }
          : { x: 0, y: Math.sign(offset.y) },
        dir: /out/i.test(name) ? 'out' : 'in',
      };
    });
}

/**
 * 端口外的一个引导点：带子必须**沿端口朝向**进出，否则游戏会把分/合流器拧转 90°
 * （实测：带子从 -y 斜插进 -x 朝向的入口，分流器整体转了 90°、所有带子错位）。
 */
export function portLead(port, worldPosition, lead = 400) {
  return {
    x: worldPosition.x + port.facing.x * lead,
    y: worldPosition.y + port.facing.y * lead,
    z: worldPosition.z,
  };
}

/** 绕 z 轴转角度（与游戏 yaw 同向），用于分流器朝向和它的端口。 */
export function rotateXY({ x, y, z }, deg) {
  const t = (deg * Math.PI) / 180;
  return { x: x * Math.cos(t) - y * Math.sin(t), y: x * Math.sin(t) + y * Math.cos(t), z };
}

/** 端口跟着建筑一起转：offset 与 facing 都要转，否则带子会插错方向。 */
export function rotatePort(port, deg) {
  return { ...port, offset: rotateXY(port.offset, deg), facing: rotateXY(port.facing, deg) };
}

/**
 * 端口 → 引导点 → 中间拐点 → 引导点 → 端口。
 * 引导点长度按两端距离的一半截断：正对着接的时候两侧引导点会互相越过，带子就折回去了。
 */
export function portPath(from, fromPort, to, toPort, via = [], lead = 400) {
  const l = Math.min(lead, Math.hypot(to.x - from.x, to.y - from.y) / 2);
  return dedupe([from, portLead(fromPort, from, l), ...via, portLead(toPort, to, l), to]);
}

/**
 * 带子互穿自检：两条带子（不同带子、或同一根带子折回来）的直线段在**同一高度**上靠得太近
 * （带子宽 100，中心线间距 < 90 就是压在一起）就算重叠。首尾相接的两段不算（那是同一串带子）。
 */
export function findBeltOverlaps(belts, { pad = 90, zTol = 120 } = {}) {
  const segs = [];
  for (const belt of belts) {
    const t = belt.objects[0].transform.translation;
    const pts = belt.objects[0].properties.mSplineData.values.map((v) => ({
      x: t.x + v.properties.Location.value.x,
      y: t.y + v.properties.Location.value.y,
      z: t.z + v.properties.Location.value.z,
    }));
    for (let i = 1; i < pts.length; i++) segs.push({ label: `${belt.className}_${belt.instanceName.slice(-6)}`, a: pts[i - 1], b: pts[i] });
  }
  const sameSpot = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 1 && Math.abs(p.z - q.z) < 1;
  // 按高度分桶：只比同高度、相邻一档的段
  const buckets = new Map();
  for (const s of segs) {
    const k = Math.round(Math.min(s.a.z, s.b.z) / 100);
    buckets.set(k, [...(buckets.get(k) ?? []), s]);
  }
  const problems = [];
  for (const [k, list] of buckets) {
    const near = [...list, ...(buckets.get(k + 1) ?? [])];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < near.length; j++) {
        const s = list[i];
        const t = near[j];
        if (sameSpot(s.a, t.a) || sameSpot(s.a, t.b) || sameSpot(s.b, t.a) || sameSpot(s.b, t.b)) continue;
        if (Math.abs((s.a.z + s.b.z) / 2 - (t.a.z + t.b.z) / 2) > zTol) continue;
        const ls = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
        const lt = Math.hypot(t.b.x - t.a.x, t.b.y - t.a.y);
        if (ls < 50 || lt < 50) continue; // 拐角削圆留下的碎段（几个 cm），不是真车道
        // 平行车道要留 90（两条带子并排贴着走）；只是交叉的话必须真的压上才算
        const cross = Math.abs((s.b.x - s.a.x) * (t.b.y - t.a.y) - (s.b.y - s.a.y) * (t.b.x - t.a.x)) / (ls * lt);
        const ux = (s.b.x - s.a.x) / ls;
        const uy = (s.b.y - s.a.y) / ls;
        const proj = [t.a, t.b].map((p) => (p.x - s.a.x) * ux + (p.y - s.a.y) * uy).sort((a, b) => a - b);
        const lateral = Math.abs((t.a.x - s.a.x) * uy - (t.a.y - s.a.y) * ux);
        // 并排算不算冲突：两段要在同一条线上重叠着走（首尾相接、前后错开的不算重叠）
        const sideBySide = cross < 0.34 && Math.min(ls, proj[1]) - Math.max(0, proj[0]) > 50 && lateral < pad;
        const d = segDistXY(s.a, s.b, t.a, t.b);
        if (d < 5 || sideBySide) {
          const fmt = (p) => `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
          problems.push(
            `${s.label} ${fmt(s.a)}→${fmt(s.b)} 与 ${t.label} ${fmt(t.a)}→${fmt(t.b)} 只差 ${d.toFixed(0)} cm`,
          );
        }
      }
    }
  }
  return problems;
}

const segDistXY = (a, b, c, d) => {
  const cross = (a.x - c.x) * (d.y - c.y) - (a.y - c.y) * (d.x - c.x);
  const cross2 = (b.x - c.x) * (d.y - c.y) - (b.y - c.y) * (d.x - c.x);
  const cross3 = (c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x);
  const cross4 = (d.x - a.x) * (b.y - a.y) - (d.y - a.y) * (b.x - a.x);
  if (cross * cross2 < 0 && cross3 * cross4 < 0) return 0;
  const pt = (p, x, y) => {
    const dx = y.x - x.x;
    const dy = y.y - x.y;
    const len2 = dx * dx + dy * dy;
    const f = len2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((p.x - x.x) * dx + (p.y - x.y) * dy) / len2));
    return Math.hypot(p.x - (x.x + dx * f), p.y - (x.y + dy * f));
  };
  return Math.min(pt(a, c, d), pt(b, c, d), pt(c, a, b), pt(d, a, b));
};

/**
 * 端点所在机器自己的盒子不算（带子本来就是从它的端口里出来的）。
 */
export function findBeltCrossings(belts, machines, game) {
  const boxes = machines.map((m) => {
    const c = game.machines[m.slug]?.clearance;
    const t = m.objects[0].transform.translation;
    return {
      label: m.slug,
      minX: t.x + c.min.x * 100,
      maxX: t.x + c.max.x * 100,
      minY: t.y + c.min.y * 100,
      maxY: t.y + c.max.y * 100,
      minZ: t.z + c.min.z * 100,
      maxZ: t.z + c.max.z * 100,
    };
  });
  const inside = (p, b) => p.x > b.minX && p.x < b.maxX && p.y > b.minY && p.y < b.maxY;
  const inZ = (z, b) => z > b.minZ && z < b.maxZ;
  const problems = [];
  for (const belt of belts) {
    const t = belt.objects[0].transform.translation;
    const points = belt.objects[0].properties.mSplineData.values.map((v) => ({
      x: t.x + v.properties.Location.value.x,
      y: t.y + v.properties.Location.value.y,
      z: t.z + v.properties.Location.value.z,
    }));
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      for (const box of boxes) {
        if (inside(a, box) || inside(b, box)) continue;
        for (let k = 0; k <= 50; k++) {
          const f = k / 50;
          const p = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
          if (inside(p, box) && inZ(p.z, box)) {
            problems.push(`${belt.className}_${belt.instanceName.slice(-6)} 穿过 ${box.label}（${a.x.toFixed(0)},${a.y.toFixed(0)},${a.z.toFixed(0)} → ${b.x.toFixed(0)},${b.y.toFixed(0)},${b.z.toFixed(0)}）`);
            break;
          }
        }
      }
    }
  }
  return problems;
}
