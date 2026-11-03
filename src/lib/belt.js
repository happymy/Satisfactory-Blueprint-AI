// 传送带：**一条折线一根带子**，样条点就是折线的拐点（直角弯在带子内部完成，不会断开）。
//
// 带子实体骨架来自 schema（Build_ConveyorBeltMk*_C + ConveyorAny0/Any1 两个组件），
// 样条点与连接关系由这里重建：mSplineData 首点落在 actor 原点，每点的切线取**自己那段**
// 位移的一半（真实蓝图实测：300 cm 的带子切线是 150；斜段按 3D 长度算）。
// 整条折线长度超过单根带子上限（真实蓝图实测最长 5600 cm）时按段切开，首尾相接。
import { cloneSample } from './blueprint.js';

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
      Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y, p.z - points[i - 1].z) > 1e-6,
  );

/**
 * 一根直线带子（或一组首尾相接的带子）铺在 points 上，并接到两端端口。
 * @param {{points: {x:number,y:number,z:number}[], flow: number, from: {entity: object, port: string}, to: {entity: object, port: string}}} link
 */
export function addBelts(schema, game, { links, serial }) {
  const belts = [];
  const problems = [];

  for (const link of links) {
    const { level, speed } = pickBelt(game, link.flow);
    const sample = schema.buildings?.[BELT_PATH[level]];
    if (!sample) {
      problems.push(`schema 里没有传送带 Mk${level} 的样本`);
      continue;
    }
    const points = dedupe(link.points);
    if (points.length < 2) {
      problems.push(`走线不足两个点（${link.from.entity.className} → ${link.to.entity.className}）`);
      continue;
    }

    const chain = splitPolyline(points).map((pts) =>
      buildBelt(schema, sample, { path: splinePath(pts), serial: serial() }),
    );
    // 段与段首尾相接
    for (let i = 0; i < chain.length - 1; i++) {
      connect(schema, chain[i], OUTPUT, chain[i + 1], INPUT);
    }
    // 两头接机器端口
    if (link.from?.entity) connect(schema, link.from.entity, link.from.port, chain[0], INPUT);
    if (link.to?.entity) connect(schema, chain.at(-1), OUTPUT, link.to.entity, link.to.port);

    belts.push(...chain);
    link.speed = speed;
  }

  return {
    belts,
    problems,
    stats: {
      belts: belts.length,
      length: belts.reduce((n, b) => n + b.length, 0),
      levels: belts.reduce((m, b) => ({ ...m, [b.level]: (m[b.level] ?? 0) + 1 }), {}),
    },
  };
}

/** 折线按单根带子的长度上限切开（只在超长处切，拐点尽量留在同一根带子里）。 */
function splitPolyline(points) {
  const lerp = (a, b, t) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  });
  const parts = [];
  let current = [points[0]];
  let used = 0;
  for (let i = 1; i < points.length; i++) {
    let a = points[i - 1];
    let segLen = dist(a, points[i]);
    while (used + segLen > MAX_BELT && segLen > 1e-6) {
      const t = (MAX_BELT - used) / segLen;
      if (t <= 1e-6) {
        parts.push(current);
        current = [a];
        used = 0;
        continue;
      }
      const mid = lerp(a, points[i], t);
      current.push(mid);
      parts.push(current);
      a = mid;
      segLen = dist(a, points[i]);
      current = [a];
      used = 0;
    }
    current.push(points[i]);
    used += segLen;
  }
  if (current.length > 1) parts.push(current);
  return parts;
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const scale = (v, k) => ({ x: v.x * k, y: v.y * k, z: v.z * k });
const ZERO = { x: 0, y: 0, z: 0 };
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
 * 切点切线沿各自那段的方向、模长 0.55r（圆角贝塞尔的标准系数），
 * 直段两端仍取「自己那段位移的一半」。
 */
export function splinePath(points, { radius = 300 } = {}) {
  const n = points.length;
  const dirs = [];
  for (let i = 0; i < n - 1; i++) dirs.push(unit3(points[i], points[i + 1]));

  const nodes = [];
  nodes.push({
    p: points[0],
    arrive: ZERO,
    leave: scale(dirs[0], dist(points[0], points[1]) / 2),
  });
  for (let i = 1; i < n - 1; i++) {
    const uIn = dirs[i - 1];
    const uOut = dirs[i];
    const straight = uIn.x * uOut.x + uIn.y * uOut.y > 0.9999;
    if (straight) {
      nodes.push({
        p: points[i],
        arrive: scale(uIn, dist(points[i - 1], points[i]) / 2),
        leave: scale(uOut, dist(points[i], points[i + 1]) / 2),
      });
      continue;
    }
    const r = Math.min(radius, dist(points[i - 1], points[i]) * 0.4, dist(points[i], points[i + 1]) * 0.4);
    if (r < 1) {
      nodes.push({
        p: points[i],
        arrive: scale(uIn, dist(points[i - 1], points[i]) / 2),
        leave: scale(uOut, dist(points[i], points[i + 1]) / 2),
      });
      continue;
    }
    const a = { x: points[i].x - uIn.x * r, y: points[i].y - uIn.y * r, z: points[i].z };
    const b = { x: points[i].x + uOut.x * r, y: points[i].y + uOut.y * r, z: points[i].z };
    nodes.push({ p: a, arrive: scale(uIn, dist(nodes.at(-1).p, a) / 2), leave: scale(uIn, r * 0.55) });
    nodes.push({ p: b, arrive: scale(uOut, r * 0.55), leave: scale(uOut, dist(b, points[i + 1]) / 2) });
  }
  const last = n - 1;
  if (last >= 1) {
    nodes.push({
      p: points[last],
      arrive: scale(dirs[last - 1], dist(nodes.at(-1).p, points[last]) / 2),
      leave: ZERO,
    });
  }
  return nodes;
}

function buildBelt(schema, sample, { path, serial }) {
  const origin = path[0].p;
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: origin });
  const actor = objects[0];

  const point = (location, leave, arrive) => {
    const node = structuredClone(schema.splinePoint);
    node.properties.Location.value = location;
    node.properties.LeaveTangent.value = leave;
    node.properties.ArriveTangent.value = arrive;
    return node;
  };
  actor.properties.mSplineData.values = path.map((node) =>
    point(
      { x: node.p.x - origin.x, y: node.p.y - origin.y, z: node.p.z - origin.z },
      node.leave,
      node.arrive,
    ),
  );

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
function connect(schema, a, aPort, b, bPort) {
  const aComp = findComponent(a, aPort);
  const bComp = findComponent(b, bPort);
  if (!aComp || !bComp) return false;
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
 * 几何自检：带子的直线段不能穿过**别的**机器的净空盒（三维：XY 走线上、高度也对得上才算）。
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
