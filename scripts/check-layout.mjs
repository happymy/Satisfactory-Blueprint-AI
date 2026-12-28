// 独立核对一张分层蓝图：层分布、脚下地板、核电一圈、层间净空、机器压占、电线杆落点。
// 用法: node scripts/check-layout.mjs tmp/gen/xxx.sbp
// 与生成器自带的自检互相独立：这里只读文件、按 game.json 的占地重新算一遍。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const file = process.argv[2];
if (!file) {
  console.error('用法: node scripts/check-layout.mjs <蓝图.sbp>');
  process.exit(1);
}
const bp = Parser.ParseBlueprintFiles('x', toAB(fs.readFileSync(file)), toAB(fs.readFileSync(file.replace(/\.sbp$/, '.sbpcfg'))), {
  throwErrors: true,
});
const TILE = 800;
const floors = bp.objects.filter((o) => (o.typePath ?? '').includes('/Foundation/'));
const tiles = new Set(
  floors.map((o) => {
    const t = o.transform.translation;
    return `${Math.round(t.x)},${Math.round(t.y)},${Math.round(t.z)}`;
  }),
);
const floorZ = [...new Set(floors.map((o) => Math.round(o.transform.translation.z)))].sort((a, b) => a - b);
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const byClass = new Map();
for (const m of Object.values(game.machines)) byClass.set(m.buildPath.split('.').pop(), m);
const boxOf = (m) => {
  const cls = (m.typePath ?? '').split('.').pop();
  const c = byClass.get(cls)?.clearance;
  const t = m.transform.translation;
  // 压占只看实体占地（净空盒带端口余量，模板里本来就互相重叠）
  // 机器旋转 90° 时 footprint 的 w/d 交换，不交换会把旋转后的机器误判压占
  const q = m.transform.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
  const yaw = Math.round(Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) * 180 / Math.PI);
  const quarter = Math.abs(yaw) === 90;
  const w = (quarter ? (c?.footprint?.d ?? 8) : (c?.footprint?.w ?? 8)) / 2 * 100;
  const h = (quarter ? (c?.footprint?.w ?? 8) : (c?.footprint?.d ?? 8)) / 2 * 100;
  return { cls, t, hx: w, hy: h, z: Math.round(t.z), h: (c?.footprint?.h ?? 12) * 100 };
};
const machines = bp.objects.filter((o) => o.transform && o.properties?.mPendingPotential).map(boxOf);
console.log('机器', machines.length, '/ 地板', floors.length, '/ 对象', bp.objects.length, '/ 地板 z', floorZ.map((z) => z / 100).join(' / '));
const bases = [...new Set(machines.map((m) => m.z))].sort((a, b) => a - b);
console.log('机器 z 档：', bases.map((z) => `${z / 100}m×${machines.filter((m) => m.z === z).length}`).join('  '));

// 每台机器脚下必须踩满地板；裸机台（没有模板自带地板）还要外扩一圈
let miss = 0;
let ringMiss = 0;
const isPlain = new Set(['Build_GeneratorNuclear_C']);
for (const m of machines) {
  // 脚下最近的楼层：地板原点 + 50cm 就是板面
  const below = floorZ.filter((z) => z + 50 <= m.z + 5);
  const fz = below.length ? below[below.length - 1] : m.z - 50;
  const RING = isPlain.has(m.cls) ? 800 : 0;
  for (let gx = Math.floor((m.t.x - m.hx - RING) / TILE); gx * TILE < m.t.x + m.hx + RING; gx++) {
    for (let gy = Math.floor((m.t.y - m.hy - RING) / TILE); gy * TILE < m.t.y + m.hy + RING; gy++) {
      if (!tiles.has(`${gx * TILE + 400},${gy * TILE + 400},${fz}`)) {
        if (RING) ringMiss++;
        else miss++;
      }
    }
  }
}
console.log(`机器脚下缺地板 ${miss} 格 / 核电一圈缺 ${ringMiss} 格`);

// 楼层净空：每层地板之上最高机器顶，到上一层地板还剩多少
let lowClearance = false;
for (let i = 0; i < floorZ.length; i++) {
  const fz = floorZ[i];
  const on = machines.filter((m) => m.z >= fz && m.z < (floorZ[i + 1] ?? Infinity));
  const top = Math.max(0, ...on.map((m) => m.z - fz + m.h));
  const next = floorZ[i + 1];
  if (next !== undefined && next - fz - top < 400) lowClearance = true;
  console.log(
    `  楼板 ${fz / 100}m：${on.length} 台 / 最高顶 ${(fz + top) / 100}m` +
      (next ? ` / 上板 ${next / 100}m → 净空 ${(next - fz - top) / 100}m` : ''),
  );
}

// 同一高度带的机器不许互相压占
const clash = [];
for (let i = 0; i < machines.length; i++) {
  for (let j = i + 1; j < machines.length; j++) {
    const a = machines[i];
    const b = machines[j];
    if (a.z !== b.z) continue;
    // 1cm 容差：模板搬用的浮点累积误差（如 1400.00012）会让正好贴合的机器被误判压占
    const EPS = 1;
    if (a.t.x - a.hx < b.t.x + b.hx - EPS && b.t.x - b.hx < a.t.x + a.hx - EPS && a.t.y - a.hy < b.t.y + b.hy - EPS && b.t.y - b.hy < a.t.y + a.hy - EPS) {
      clash.push(`${a.cls}#${i} × ${b.cls}#${j}`);
    }
  }
}
console.log('机器互相压占', clash.length, clash.slice(0, 3).join(' , '));

// 布线：每根电线的两端都得是真实存在的组件；每根电线杆脚下要有板
const names = new Set(bp.objects.map((o) => o.instanceName));
const wires = bp.objects.filter((o) => (o.typePath ?? '').includes('PowerLine'));
let wireBad = 0;
for (const w of wires) {
  for (const end of [w.specialProperties?.source, w.specialProperties?.target]) {
    if (!end?.pathName || !names.has(end.pathName)) wireBad++;
  }
}
const poles = bp.objects.filter((o) => (o.typePath ?? '').includes('PowerPoleMk3'));
let poleBare = 0;
for (const p of poles) {
  const t = p.transform.translation;
  const gx = Math.floor(t.x / TILE) * TILE + 400;
  const gy = Math.floor(t.y / TILE) * TILE + 400;
  if (!tiles.has(`${gx},${gy},${Math.round(t.z) - 50}`)) poleBare++;
}
console.log(`电线 ${wires.length} 根 / 端点缺失 ${wireBad} / Mk3 电线杆 ${poles.length} 根 / 脚下没板 ${poleBare} 根`);
if (lowClearance) console.error('楼层净空不足 4 m');
if (miss || ringMiss || lowClearance || clash.length || wireBad || poleBare) process.exitCode = 1;
