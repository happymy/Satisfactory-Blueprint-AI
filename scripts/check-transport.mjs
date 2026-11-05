// 块间物流的几何审计：带子/管道是否穿机器、穿地板、互相交叉，端点是否真的落在端口上。
// 用法: node scripts/check-transport.mjs tmp/gen/nuke.sbp
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';

const file = process.argv[2] ?? 'tmp/gen/nuke.sbp';
const di = process.argv.indexOf('--diff');
const diffFile = di > 0 ? process.argv[di + 1] : null;
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const bp = Parser.ParseBlueprintFiles('x', toAB(fs.readFileSync(file)), toAB(fs.readFileSync(file.replace(/\.sbp$/, '.sbpcfg'))), {
  throwErrors: true,
});
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const PORTS = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const cls = (o) => (o.typePath ?? '').split('.').pop() ?? '';
const short = (n) => (n ?? '').slice((n ?? '').lastIndexOf('.') + 1);
const yawOf = (q) => 2 * Math.atan2(q?.z ?? 0, q?.w ?? 1);
const rot = (q, v) => {
  const t = yawOf(q);
  const c = Math.cos(t);
  const s = Math.sin(t);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z };
};
const worldPts = (o) => {
  const t = o.transform.translation;
  return (o.properties?.mSplineData?.values ?? []).map((v) => {
    const r = rot(o.transform.rotation, v.properties.Location.value);
    return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
  });
};

// ---- 建筑实体盒（机器按 game.json 占地，分/合流器 2×2×1.4 m，杆 0.4 m）
const byClass = new Map();
for (const m of Object.values(game.machines)) byClass.set(m.buildPath, m);
const boxes = [];
for (const o of bp.objects) {
  if (!o.transform) continue;
  const c = cls(o);
  let hx, hy, h;
  if (/ConveyorAttachment(Splitter|Merger)/.test(c)) [hx, hy, h] = [100, 100, 140];
  else if (/PowerPoleMk3/.test(c)) [hx, hy, h] = [30, 30, 400];
  else if (/StandaloneWidgetSign/.test(c)) [hx, hy, h] = [60, 10, 100];
  else if (byClass.has(o.typePath)) {
    const f = byClass.get(o.typePath).clearance?.footprint;
    if (!f) continue;
    hx = (f.w * 100) / 2;
    hy = (f.d * 100) / 2;
    h = f.h * 100;
  } else continue;
  const t = o.transform.translation;
  const q = o.transform.rotation;
  // 旋转后的水平包围盒
  const cs = [rot(q, { x: hx, y: hy, z: 0 }), rot(q, { x: -hx, y: hy, z: 0 })];
  const ex = Math.max(Math.abs(cs[0].x), Math.abs(cs[1].x));
  const ey = Math.max(Math.abs(cs[0].y), Math.abs(cs[1].y));
  boxes.push({ name: o.instanceName, c, minX: t.x - ex, maxX: t.x + ex, minY: t.y - ey, maxY: t.y + ey, z0: t.z, z1: t.z + h });
}

// ---- 采样
const sample = (pts, step = 50) => {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const s = k / n;
      out.push({ x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s, z: a.z + (b.z - a.z) * s, i });
    }
  }
  return out;
};
const near = (p, b, pad = 0) => p.x > b.minX + pad && p.x < b.maxX - pad && p.y > b.minY + pad && p.y < b.maxY - pad && p.z > b.z0 + 6 && p.z < b.z1 - 6;

// ---- 地板
const floors = bp.objects.filter((o) => (o.typePath ?? '').includes('/Foundation/'));
const tiles = new Map();
for (const f of floors) {
  const t = f.transform.translation;
  const gx = Math.round((t.x - 400) / 800);
  const gy = Math.round((t.y - 400) / 800);
  tiles.set(`${gx},${gy}`, { top: t.z + 50, bottom: t.z - 50 });
}

// 只审计本次生成的带子/管道：--diff 给一张 --no-transport 的产物，按实例名做差集
let baseNames = null;
if (diffFile) {
  const nb = Parser.ParseBlueprintFiles('x', toAB(fs.readFileSync(diffFile)), toAB(fs.readFileSync(diffFile.replace(/\.sbp$/, '.sbpcfg'))), {
    throwErrors: true,
  });
  baseNames = new Set(nb.objects.map((o) => o.instanceName));
}
const items = [];
for (const o of bp.objects) {
  if (!o.transform) continue;
  const c = cls(o);
  const kind = /ConveyorBeltMk/.test(c) ? 'belt' : /^Build_Pipeline/.test(c) ? 'pipe' : null;
  if (!kind) continue;
  if (baseNames?.has(o.instanceName)) continue;
  const pts = worldPts(o);
  if (pts.length < 2) continue;
  const ends = [o.instanceName + '.ConveyorAny0', o.instanceName + '.ConveyorAny1', o.instanceName + '.PipelineConnection0', o.instanceName + '.PipelineConnection1']
    .map((n) => bp.objects.find((x) => x.instanceName === n))
    .filter(Boolean);
  const linked = ends.map((e) => e.properties?.mConnectedComponent?.value?.pathName ?? '').filter(Boolean);
  items.push({ o, kind, pts, s: sample(pts), linked });
}

// ---- 1) 穿机器 / 穿分合流器 / 穿杆
const hit = new Map();
for (const it of items) {
  for (const b of boxes) {
    // 端点自己的建筑不算（带子本来就贴着它）
    if (it.linked.some((n) => n.startsWith(b.name + '.'))) continue;
    let n = 0;
    let low = 0;
    for (const p of it.s) {
      if (!near(p, b, 20)) continue;
      n++;
      if (p.z - b.z0 < 800) low++;
    }
    if (!n) continue;
    const k = `${it.kind}|${b.c}`;
    if (!hit.has(k)) hit.set(k, { n: 0, low: 0, objs: new Set() });
    hit.get(k).n += n;
    hit.get(k).low += low;
    hit.get(k).objs.add(it.o.instanceName.split('.').pop());
  }
}
console.log(`[穿模] 带子 ${items.filter((i) => i.kind === 'belt').length} / 管道 ${items.filter((i) => i.kind === 'pipe').length}`);
for (const [k, v] of [...hit].sort((a, b) => b[1].n - a[1].n).slice(0, 15)) {
  console.log(`  ${k}：${v.n} 个采样点（低处 ${v.low}）/ ${v.objs.size} 根（如 ${[...v.objs].slice(0, 3).join(', ')}）`);
}
if (!hit.size) console.log('  无');

// ---- 2) 穿地板
let floorHit = 0;
const floorObjs = new Set();
for (const it of items) {
  for (const p of it.s) {
    const gx = Math.floor(p.x / 800);
    const gy = Math.floor(p.y / 800);
    const t = tiles.get(`${gx},${gy}`);
    if (!t) continue;
    if (p.z > t.bottom && p.z < t.top + 5) {
      floorHit++;
      floorObjs.add(it.o.instanceName.split('.').pop());
    }
  }
}
console.log(`[穿地板] ${floorHit} 个采样点 / ${floorObjs.size} 根（如 ${[...floorObjs].slice(0, 4).join(', ')}）`);

// ---- 3) 互相交叉（同高度、XY 相交）
const segX = (it) =>
  it.pts.slice(1).map((b, i) => ({ a: it.pts[i], b, it }));
const segs = items.flatMap(segX);
const cross = [];
for (let i = 0; i < segs.length; i++) {
  for (let j = i + 1; j < segs.length; j++) {
    const A = segs[i];
    const B = segs[j];
    if (A.it === B.it) continue;
    const d1 = Math.abs(A.a.z - B.a.z);
    const d2 = Math.abs(A.b.z - B.b.z);
    if (d1 > 60 || d2 > 60) continue;
    const d = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    const x1 = d(A.a, A.b, B.a);
    const x2 = d(A.a, A.b, B.b);
    const x3 = d(B.a, B.b, A.a);
    const x4 = d(B.a, B.b, A.b);
    if (x1 * x2 < 0 && x3 * x4 < 0) {
      const len = Math.min(Math.hypot(A.b.x - A.a.x, A.b.y - A.a.y), Math.hypot(B.b.x - B.a.x, B.b.y - B.a.y));
      cross.push({ a: A, b: B, len });
    }
  }
}
console.log(`[交叉] ${cross.length} 处`);
for (const c of cross.slice(0, 6)) {
  console.log(
    `  ${c.a.it.kind}#${c.a.it.o.instanceName.split('.').pop()} × ${c.b.it.kind}#${c.b.it.o.instanceName.split('.').pop()} @ (${Math.round(c.a.a.x)},${Math.round(c.a.a.y)}) z≈${Math.round(c.a.a.z)}`,
  );
}

// ---- 4) 端点 vs 端口世界坐标
const byName = new Map(bp.objects.map((o) => [o.instanceName, o]));
const portWorld = (compName) => {
  const dot = compName.lastIndexOf('.');
  const hostName = compName.slice(0, dot);
  const portName = compName.slice(dot + 1);
  const host = byName.get(hostName);
  if (!host?.transform) return null;
  const t = host.transform.translation;
  const table = PORTS[host.typePath];
  const pts = host.properties?.mSplineData?.values;
  if (table?.[portName]) {
    const r = rot(host.transform.rotation, table[portName]);
    return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
  }
  if (pts?.length >= 2) {
    const n = /1$/.test(portName) ? pts.length - 1 : 0;
    const r = rot(host.transform.rotation, pts[n].properties.Location.value);
    return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
  }
  return null; // 交汇/泵这类没有端口表的，位置算不出来，跳过
};
let bad = 0;
const worst = [];
for (const it of items) {
  const ends = [
    { n: it.o.instanceName + '.ConveyorAny0', p: it.pts[0] },
    { n: it.o.instanceName + '.ConveyorAny1', p: it.pts.at(-1) },
    { n: it.o.instanceName + '.PipelineConnection0', p: it.pts[0] },
    { n: it.o.instanceName + '.PipelineConnection1', p: it.pts.at(-1) },
  ];
  for (const e of ends) {
    const comp = byName.get(e.n);
    const target = comp?.properties?.mConnectedComponent?.value?.pathName;
    if (!target) continue;
    const w = portWorld(target);
    if (!w) continue;
    const dist = Math.hypot(w.x - e.p.x, w.y - e.p.y, w.z - e.p.z);
    if (dist > 20) {
      bad++;
      worst.push({ d: dist, it: it.o.instanceName.split('.').pop(), port: short(target), w, p: e.p });
    }
  }
}
console.log(`[端口错位] ${bad} 处（>20 cm）`);
for (const w of worst.sort((a, b) => b.d - a.d).slice(0, 8)) {
  console.log(
    `  ${w.it} → ${w.port}  偏差 ${Math.round(w.d)} cm  应在 (${Math.round(w.w.x)},${Math.round(w.w.y)},${Math.round(w.w.z)}) 实际 (${Math.round(w.p.x)},${Math.round(w.p.y)},${Math.round(w.p.z)})`,
  );
}
