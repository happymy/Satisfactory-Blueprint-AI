// 布线接口测试小蓝图：只验接口，不验产线。
//
// 三个场景 + 管道圆角，专门用来在游戏里粘贴后肉眼确认：
//   1. 单台升降机：地面带子 → 上行 8 m → 上层带子
//   2. 两台同轴串联：地面带子 → 上行 → 上行 → 上层带子（验井里接缝对不对齐）
//   3. 一台下行升降机：上层带子 → 下行 → 地面带子（origin 在高端、dz 为负）
//   4. 管道 L 形 / Z 形：验拐角是不是连续圆弧（不是断开的直角）
// 用法: node scripts/gen-interface-test.mjs [--name 名字] [--dir 蓝图目录]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { assemble, write } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { yawFacing } from '../src/lib/lift.js';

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
];
const pipe = addPipes(schema, { links: pipeLinks, serial });

// ---- 升降机：三条带子各走一个场景（flow 780 → Mk5）
// z 起点 100 = 地基顶面（base=0）之上 1 m：真实蓝图里贴地带子和升降机 origin 都在 +100，
// 摆在 0 会整个沉进地基里（游戏内复测踩过）。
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
      { x: -3600, y: -1200, z: 100 },
      { x: -2400, y: -1200, z: 100 },
      { x: -2400, y: -1200, z: 900 },
      { x: -2400, y: -1200, z: 1700 },
      { x: -1400, y: -1200, z: 1700 },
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
];
const belt = addBelts(schema, game, { links: beltLinks, serial });

// ---- 拼蓝图
const entries = [...floor.tiles, ...belt.belts, ...belt.lifts, ...pipe.pipes];
const blueprint = assemble(schema, game, entries, { bounds, z: 3 });
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);

// ---- 自检：每台升降机两端都必须接上带子，且带子端点正好落在嘴上、出线方向与嘴一致
const problems = [...belt.problems, ...pipe.problems];
const r = (v) => Math.round(v * 10) / 10;
const byName = new Map([...belt.belts, ...belt.lifts].map((e) => [e.instanceName, e]));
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
for (const lift of belt.lifts) {
  for (const port of ['ConveyorAny0', 'ConveyorAny1']) {
    const mouth = port === 'ConveyorAny0' ? lift.ports.inp.pos : lift.ports.out.pos;
    const comp = lift.objects.find((o) => o.instanceName === `${lift.instanceName}.${port}`);
    const ref = comp?.properties?.mConnectedComponent?.value?.pathName;
    if (!ref) {
      problems.push(`${port} 没接上带子`);
      continue;
    }
    const peer = byName.get(ref.replace(/\.[^.]+$/, ''));
    if (!peer) {
      problems.push(`${port} 接到了不存在的 ${ref}`);
      continue;
    }
    const ends = peer.kind === 'lift' ? [peer.ports.inp.pos, peer.ports.out.pos] : beltEnds(peer);
    const d = Math.min(
      ...ends.map((e) => Math.hypot(e.x - mouth.x, e.y - mouth.y, e.z - mouth.z)),
    );
    if (d > 1) problems.push(`${port} 与带子端点差 ${r(d)} cm（${peer.instanceName.split('.').pop()}）`);
    if (peer.kind === 'belt') {
      const want = port === 'ConveyorAny0' ? lift.ports.inp.dir : lift.ports.out.dir;
      const got = beltDirAt(peer, mouth);
      if (got && got !== want) problems.push(`${port} 嘴朝 ${want}、带子往 ${got} 走（差 180°，游戏里看着就是嘴拧反了）`);
    }
  }
}

// ---- 自检：带子和升降机不能沉进地基（地板顶面 z=0，真实蓝图里贴地线在 +100）
const FLOOR_TOP = 0;
const groundPts = [];
for (const b of belt.belts) groundPts.push(...beltEnds(b));
for (const l of belt.lifts) groundPts.push(l.ports.inp.pos, l.ports.out.pos);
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
console.log(`地基 ${floor.tiles.length} / 带子 ${belt.belts.length} / 升降机 ${belt.lifts.length} / 管道 ${pipe.pipes.length} / 对象 ${back.objects.length}`);
for (const lift of belt.lifts) {
  const t = lift.objects[0].transform.translation;
  const dz = lift.objects[0].properties.mTopTransform.value.properties.Translation.value.z;
  console.log(
    `  升降机 (${r(t.x)},${r(t.y)},${r(t.z)}) dz=${r(dz)} 入口嘴朝 ${lift.ports.inp.dir} / 出口嘴朝 ${lift.ports.out.dir}`,
  );
}
console.log(problems.length ? `问题 ${problems.length}：\n  ${problems.join('\n  ')}` : '自检通过');
