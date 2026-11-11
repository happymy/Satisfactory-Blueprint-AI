// 布线接口测试小蓝图：只验接口，不验产线。
//
// 六个场景 + 管道圆角，专门用来在游戏里粘贴后肉眼确认：
//   1. 单台升降机：地面带子 → 上行 8 m → 上层带子
//   2. 两台升降机跨一层楼：地面带子 → 上行 → 楼板孔 → 上行 → 上层带子（真实井道做法）
//   3. 一台下行升降机：上层带子 → 下行 → 地面带子（origin 在高端、dz 为负）
//   4. 管道 L 形 / Z 形：验拐角是不是连续圆弧（不是断开的直角）
//   5. 两台升降机直接对接、不穿地基（照 `学习 蓝图01`：两个端头错开 4 m，互相登记）
//   6. 水管水平走 → 90° 立起来（6a 一根管 3D 圆角 / 6b 两根管直角相接）
// 用法: node scripts/gen-interface-test.mjs [--name 名字] [--dir 蓝图目录]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { assemble, write } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addBelts, connect } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { buildLift, placePassthrough, setLiftPassthroughs, yawFacing } from '../src/lib/lift.js';

const argOf = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const name = argOf('name', 'AI布线 接口测试1');
const dir = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
let serialNo = 900000;
const serial = () => serialNo++;

// 5×5 地基（40 m 见方），顶面 z=0
const bounds = { minX: -4000, minY: -4000, maxX: 0, maxY: 0 };
const floor = addFloor(schema, { bounds, base: 0, serial });

// ---- 管道：L 形（一个弯）、Z 形（两个反向弯），管心离地 2 m
const pipeLinks = [
  {
    item: 'water',
    points: [
      { x: -3600, y: -3600, z: 200 },
      { x: -2000, y: -3600, z: 200 },
      { x: -2000, y: -2800, z: 200 },
    ],
  },
  {
    item: 'fuel',
    points: [
      { x: -1600, y: -3600, z: 200 },
      { x: -800, y: -3600, z: 200 },
      { x: -800, y: -2800, z: 200 },
      { x: -400, y: -2800, z: 200 },
    ],
  },
  // 场景 6：水管水平走 → 90° 立起来。6a 一根管、拐角按 3D 圆角（半径 100）；
  // 6b 当前总线做法：竖直段单独一根管，拐角处两根首尾相接（直角）。
  {
    item: 'water',
    curve: true,
    points: [
      { x: -1800, y: -3200, z: 200 },
      { x: -1200, y: -3200, z: 200 },
      { x: -1200, y: -3200, z: 1800 },
    ],
  },
  {
    item: 'water',
    points: [
      { x: -1800, y: -3000, z: 200 },
      { x: -1200, y: -3000, z: 200 },
      { x: -1200, y: -3000, z: 1800 },
    ],
  },
];
const pipe = addPipes(schema, { links: pipeLinks, serial });

// ---- 升降机：三条带子各走一个场景（flow 780 → Mk5）
// z 起点 100 = 地基顶面（base=0）之上 1 m：真实蓝图里贴地带子和升降机 origin 都在 +100，
// 摆在 0 会整个沉进地基里（游戏内复测踩过）。
//
// 场景 2 是"跨一层楼"的真实做法：两台升降机在楼板孔（FoundationPassthrough_Lift）上下对接，
// 两端的嘴都落在孔心 z 上（tempz1 42 个孔、老的电池 8 个孔，孔 z 与两端嘴 z 全部相等）。
// 不能把两台升降机直接端对端串起来——没有孔隔开时两个端头就叠在同一个点上。
const LIFT_LEVEL = 5;
const S2 = { x: -2000, y: -1200 }; // 楼板孔正好在 8 m 地砖中心
const s2Lower = buildLift(schema, {
  level: LIFT_LEVEL,
  bottom: { x: S2.x, y: S2.y, z: 100 },
  top: { x: S2.x, y: S2.y, z: 850 },
  serial: serial(),
  yaw: 180,
  topYaw: 180, // 接缝：朝来源侧，和下一段的下嘴同向
});
const s2Upper = buildLift(schema, {
  level: LIFT_LEVEL,
  bottom: { x: S2.x, y: S2.y, z: 850 },
  top: { x: S2.x, y: S2.y, z: 1700 },
  serial: serial(),
  yaw: 180,
  topYaw: 180, // 顶端嘴背对消费侧（上行井的顶端嘴要比出线方向反 180°）
});
const s2Hole = placePassthrough(schema, {
  position: { x: S2.x, y: S2.y, z: 850 },
  serial: serial(),
  below: { entity: s2Lower, port: 'ConveyorAny1' },
  above: { entity: s2Upper, port: 'ConveyorAny0' },
});
setLiftPassthroughs(schema, s2Lower, { over: s2Hole });
setLiftPassthroughs(schema, s2Upper, { under: s2Hole });
// 二层楼板（只铺孔周围 2×2 块，够看清孔开在楼板里）
const floor2 = addFloor(schema, { bounds: { minX: -2400, minY: -1600, maxX: -800, maxY: -800 }, base: 900, serial });

// 场景 5：两台升降机直接对接、不穿地基（照 `学习 蓝图01` 的接法：两个端头错开 4 m 互相登记，
// 底下那台的顶端嘴背对着上面那台，上面那台的下嘴朝着底下那台）。
const S5 = { x: -3200, y: -2400, dx: 400 };
const s5Lower = buildLift(schema, {
  level: LIFT_LEVEL,
  bottom: { x: S5.x, y: S5.y, z: 100 },
  top: { x: S5.x, y: S5.y, z: 500 },
  serial: serial(),
  yaw: 180,
  topYaw: 180, // 顶端嘴背对接过来的那台（它在东边）
});
const s5Upper = buildLift(schema, {
  level: LIFT_LEVEL,
  bottom: { x: S5.x + S5.dx, y: S5.y, z: 500 },
  top: { x: S5.x + S5.dx, y: S5.y, z: 900 },
  serial: serial(),
  yaw: 180, // 下嘴朝着底下那台（它在西边）
  topYaw: 180, // 顶端嘴背对出线方向（带子往东）
});
connect(schema, s5Lower, 'ConveyorAny1', s5Upper, 'ConveyorAny0');

const beltLinks = [
  {
    item: 'iron-plate',
    flow: 780,
    points: [
      { x: -3600, y: -2000, z: 100 },
      { x: -2000, y: -2000, z: 100 },
      { x: -2000, y: -2000, z: 900 },
      { x: -1200, y: -2000, z: 900 },
    ],
  },
  {
    item: 'iron-plate',
    flow: 780,
    points: [
      { x: -3600, y: S2.y, z: 100 },
      { x: S2.x, y: S2.y, z: 100 },
    ],
    to: { entity: s2Lower, port: 'ConveyorAny0' },
  },
  {
    item: 'iron-plate',
    flow: 780,
    from: { entity: s2Upper, port: 'ConveyorAny1' },
    points: [
      { x: S2.x, y: S2.y, z: 1700 },
      { x: -1400, y: S2.y, z: 1700 },
    ],
  },
  {
    item: 'iron-plate',
    flow: 780,
    points: [
      { x: -600, y: -400, z: 900 },
      { x: -2200, y: -400, z: 900 },
      { x: -2200, y: -400, z: 100 },
      { x: -3400, y: -400, z: 100 },
    ],
  },
  {
    item: 'iron-plate',
    flow: 780,
    points: [
      { x: -3600, y: S5.y, z: 100 },
      { x: S5.x, y: S5.y, z: 100 },
    ],
    to: { entity: s5Lower, port: 'ConveyorAny0' },
  },
  {
    item: 'iron-plate',
    flow: 780,
    from: { entity: s5Upper, port: 'ConveyorAny1' },
    points: [
      { x: S5.x + S5.dx, y: S5.y, z: 900 },
      { x: -1800, y: S5.y, z: 900 },
    ],
  },
];
const belt = addBelts(schema, game, { links: beltLinks, serial });

// ---- 拼蓝图
const entries = [
  ...floor.tiles,
  ...floor2.tiles,
  ...belt.belts,
  ...belt.lifts,
  s2Lower,
  s2Upper,
  s2Hole,
  s5Lower,
  s5Upper,
  ...pipe.pipes,
];
const blueprint = assemble(schema, game, entries, { bounds, z: 3 });
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);

// ---- 自检：每台升降机两端都必须接上带子/楼板孔，端点重合、出线方向与嘴一致
const problems = [...belt.problems, ...pipe.problems];
const OPP = { east: 'west', west: 'east', south: 'north', north: 'south' };
const r = (v) => Math.round(v * 10) / 10;
const allLifts = [...belt.lifts, s2Lower, s2Upper, s5Lower, s5Upper];
const byName = new Map([...belt.belts, ...allLifts, s2Hole].map((e) => [e.instanceName, e]));
// 楼板孔是单向记录的：孔记着上下两台升降机的哪个口，升降机那头是 null
const holeLinks = new Map();
for (const key of ['mBottomSnappedConnection', 'mTopSnappedConnection']) {
  const ref = s2Hole.objects[0].properties[key]?.value?.pathName;
  if (ref) holeLinks.set(ref.replace('Persistent_Level:PersistentLevel.', ''), { z: s2Hole.objects[0].transform.translation.z });
}
const beltEnds = (entity) => {
  const t = entity.objects[0].transform.translation;
  const pts = entity.objects[0].properties.mSplineData.values.map((v) => v.properties.Location.value);
  return [pts[0], pts.at(-1)].map((p) => ({ x: p.x + t.x, y: p.y + t.y, z: p.z + t.z }));
};
// 带子从端点 p 出发、前 150 cm 的方向（游戏里嘴就是朝这个方向开的口）
const beltDirAt = (entity, p) => {
  const t = entity.objects[0].transform.translation;
  const pts = entity.objects[0].properties.mSplineData.values.map((v) => ({
    x: v.properties.Location.value.x + t.x,
    y: v.properties.Location.value.y + t.y,
  }));
  const fwd = Math.hypot(pts[0].x - p.x, pts[0].y - p.y) < Math.hypot(pts.at(-1).x - p.x, pts.at(-1).y - p.y);
  const seq = fwd ? pts : [...pts].reverse();
  let acc = 0;
  for (let i = 1; i < seq.length; i++) {
    acc += Math.hypot(seq[i].x - seq[i - 1].x, seq[i].y - seq[i - 1].y);
    if (acc >= 150) return yawFacing((Math.atan2(seq[i].y - seq[0].y, seq[i].x - seq[0].x) * 180) / Math.PI).dir;
  }
  return null;
};
for (const lift of allLifts) {
  for (const port of ['ConveyorAny0', 'ConveyorAny1']) {
    const mouth = port === 'ConveyorAny0' ? lift.ports.inp.pos : lift.ports.out.pos;
    const comp = lift.objects.find((o) => o.instanceName === `${lift.instanceName}.${port}`);
    const ref = comp?.properties?.mConnectedComponent?.value?.pathName;
    const hole = holeLinks.get(`${lift.instanceName.replace('Persistent_Level:PersistentLevel.', '')}.${port}`);
    if (!ref && hole) {
      // 真实蓝图里升降机这头不写 mConnectedComponent（null），只有孔单向记着它
      const dz = Math.abs(hole.z - mouth.z);
      if (dz > 1) problems.push(`${port} 与楼板孔差 ${r(dz)} cm`);
      continue;
    }
    if (!ref) {
      problems.push(`${port} 没接上带子`);
      continue;
    }
    const peer = byName.get(ref.replace(/\.[^.]+$/, ''));
    if (!peer) {
      problems.push(`${port} 接到了不存在的 ${ref}`);
      continue;
    }
    const peerPort = ref.split('.').at(-1);
    const ends = peer.kind === 'lift'
      ? [peerPort === 'ConveyorAny0' ? peer.ports.inp.pos : peer.ports.out.pos]
      : beltEnds(peer);
    const d = Math.min(
      ...ends.map((e) => Math.hypot(e.x - mouth.x, e.y - mouth.y, e.z - mouth.z)),
    );
    // 升降机对升降机可以错开接（`学习 蓝图01` 里两个端头错开 400 cm），带子必须落在嘴上
    const tol = peer.kind === 'lift' ? 450 : 1;
    if (d > tol) problems.push(`${port} 与带子端点差 ${r(d)} cm（${peer.instanceName.split('.').pop()}）`);
    if (peer.kind === 'belt') {
      const base = port === 'ConveyorAny0' ? lift.ports.inp.dir : lift.ports.out.dir;
      // 上行井的顶端嘴要背对出线方向（游戏内实测），其余嘴都朝带子
      const up = lift.ports.out.pos.z > lift.ports.inp.pos.z;
      const want = port === 'ConveyorAny1' && up ? OPP[base] : base;
      const got = beltDirAt(peer, mouth);
      if (got && got !== want) problems.push(`${port} 嘴朝 ${want}、带子往 ${got} 走（差 180°，游戏里看着就是嘴拧反了）`);
    }
  }
}
// 两台升降机不许端对端直接串：没有楼板孔隔开时两个端头会叠在同一个点上
const holeZ = [...holeLinks.values()].map((h) => h.z);
for (const a of allLifts) {
  for (const b of allLifts) {
    if (a === b) continue;
    const o = a.ports.out.pos;
    const i = b.ports.inp.pos;
    if (Math.hypot(o.x - i.x, o.y - i.y, o.z - i.z) >= 100) continue;
    if (holeZ.some((z) => Math.abs(z - o.z) < 1)) continue;
    problems.push(`两台升降机的端头叠在一起（${a.instanceName.split('.').pop()} / ${b.instanceName.split('.').pop()}）`);
  }
}

// ---- 自检：带子和升降机不能沉进地基（地板顶面 z=0，真实蓝图里贴地线在 +100）
const FLOOR_TOP = 0;
const groundPts = [];
for (const b of belt.belts) groundPts.push(...beltEnds(b));
for (const l of allLifts) groundPts.push(l.ports.inp.pos, l.ports.out.pos);
const sunk = groundPts.filter((p) => p.z < FLOOR_TOP + 100 - 1);
if (sunk.length) problems.push(`有 ${sunk.length} 个端点低于地板顶面 +100（最低 ${r(Math.min(...sunk.map((p) => p.z)))}）`);

// 回读：引用不许悬空、对象数要对得上
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const back = Parser.ParseBlueprintFiles(name, toAB(sbp), toAB(cfg), { throwErrors: true });
const PREFIX = 'Persistent_Level:PersistentLevel.';
const names = new Set(back.objects.map((o) => o.instanceName));
const refs = new Set();
const collect = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) refs.add(v.pathName);
  for (const x of Object.values(v)) collect(x);
};
for (const o of back.objects) {
  collect(o.properties);
  collect(o.specialProperties);
}
for (const ref of refs) {
  const head = ref.slice(PREFIX.length).split('.')[0];
  if (!names.has(PREFIX + head)) problems.push(`悬空引用 ${ref}`);
}
if (back.objects.length !== entries.reduce((n, e) => n + e.objects.length, 0)) {
  problems.push(`对象数对不上：回读 ${back.objects.length}`);
}

// ---- 拷进游戏蓝图目录（不覆盖已有文件）
fs.mkdirSync(dir, { recursive: true });
let finalName = name;
for (let i = 2; fs.existsSync(path.join(dir, `${finalName}.sbp`)); i++) finalName = `${name.replace(/\d+$/, '')}${i}`;
fs.copyFileSync(out, path.join(dir, `${finalName}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(dir, `${finalName}.sbpcfg`));

console.log(`蓝图 ${finalName} → ${dir}`);
console.log(`地基 ${floor.tiles.length + floor2.tiles.length} / 带子 ${belt.belts.length} / 升降机 ${allLifts.length} / 楼板孔 1 / 管道 ${pipe.pipes.length} / 对象 ${back.objects.length}`);
for (const lift of allLifts) {
  const t = lift.objects[0].transform.translation;
  const dz = lift.objects[0].properties.mTopTransform.value.properties.Translation.value.z;
  console.log(
    `  升降机 (${r(t.x)},${r(t.y)},${r(t.z)}) dz=${r(dz)} 入口嘴朝 ${lift.ports.inp.dir} / 出口嘴朝 ${lift.ports.out.dir}`,
  );
}
console.log(`  楼板孔 (${r(s2Hole.objects[0].transform.translation.x)},${r(s2Hole.objects[0].transform.translation.y)},${r(s2Hole.objects[0].transform.translation.z)})`);
console.log(problems.length ? `问题 ${problems.length}：\n  ${problems.join('\n  ')}` : '自检通过');
