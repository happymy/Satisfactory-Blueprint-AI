// 传送带：一段直线一段带子，段与段首尾相接，两头接到机器端口上。
//
// 带子实体骨架来自 schema（Build_ConveyorBeltMk*_C + ConveyorAny0/Any1 两个组件），
// 样条点与连接关系由这里重建：mSplineData 首点落在 actor 原点，直线带切线取位移的一半
// （真实蓝图实测：300 cm 的带子切线是 150）。走线只做曼哈顿直角折线，每段一根带。
import { cloneSample } from './blueprint.js';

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

    const chain = [];
    for (let i = 0; i < points.length - 1; i++) {
      chain.push(buildBelt(schema, sample, { from: points[i], to: points[i + 1], serial: serial() }));
    }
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

function buildBelt(schema, sample, { from, to, serial }) {
  const { objects, instanceName, className } = cloneSample(sample, { serial, position: from });
  const actor = objects[0];
  const delta = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  const half = { x: delta.x / 2, y: delta.y / 2, z: delta.z / 2 };

  const point = (location, leave, arrive) => {
    const node = structuredClone(schema.splinePoint);
    node.properties.Location.value = location;
    node.properties.LeaveTangent.value = leave;
    node.properties.ArriveTangent.value = arrive;
    return node;
  };
  actor.properties.mSplineData.values = [
    point({ x: 0, y: 0, z: 0 }, half, half),
    point(delta, half, half),
  ];

  const level = Number(className.match(/Mk(\d+)/)?.[1] ?? 0);
  return {
    objects,
    instanceName,
    className,
    level,
    length: Math.abs(delta.x) + Math.abs(delta.y),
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
    .map(([name, offset]) => ({
      name,
      offset,
      dir: /out/i.test(name) ? 'out' : 'in',
    }));
}

/**
 * 几何自检：带子的直线段不能穿过**别的**机器的净空盒。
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
    };
  });
  const inside = (p, b) => p.x > b.minX && p.x < b.maxX && p.y > b.minY && p.y < b.maxY;
  const problems = [];
  for (const belt of belts) {
    const t = belt.objects[0].transform.translation;
    const points = belt.objects[0].properties.mSplineData.values.map((v) => ({
      x: t.x + v.properties.Location.value.x,
      y: t.y + v.properties.Location.value.y,
    }));
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      for (const box of boxes) {
        if (inside(a, box) || inside(b, box)) continue;
        for (let k = 0; k <= 50; k++) {
          const p = { x: a.x + ((b.x - a.x) * k) / 50, y: a.y + ((b.y - a.y) * k) / 50 };
          if (inside(p, box)) {
            problems.push(`${belt.className}_${belt.instanceName.slice(-6)} 穿过 ${box.label}（${a.x.toFixed(0)},${a.y.toFixed(0)} → ${b.x.toFixed(0)},${b.y.toFixed(0)}）`);
            break;
          }
        }
      }
    }
  }
  return problems;
}
