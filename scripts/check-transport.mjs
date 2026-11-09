// 块间物流的几何审计：带子/管道是否穿机器、穿地板、互相交叉，端点是否真的落在端口上。
// 用法: node scripts/check-transport.mjs tmp/gen/nuke.sbp
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { findBeltOverlaps } from '../src/lib/belt.js';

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
// 完整四元数旋转：机器都只有 yaw，但管道/交汇/泵存的是 Y-180 甚至带俯仰的姿态，
// 只取 yaw 会把端口位置算反（z、w 都是浮点尘埃时 atan2 还会在 0 和 π 之间乱跳）。
const rot = (q, v) => {
  const x = q?.x ?? 0;
  const y = q?.y ?? 0;
  const z = q?.z ?? 0;
  const w = q?.w ?? 1;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  return {
    x: (1 - 2 * (yy + zz)) * v.x + 2 * (x * y - w * z) * v.y + 2 * (x * z + w * y) * v.z,
    y: 2 * (x * y + w * z) * v.x + (1 - 2 * (xx + zz)) * v.y + 2 * (y * z - w * x) * v.z,
    z: 2 * (x * z - w * y) * v.x + 2 * (y * z + w * x) * v.y + (1 - 2 * (xx + yy)) * v.z,
  };
};
const worldPts = (o) => {
  const t = o.transform.translation;
  return (o.properties?.mSplineData?.values ?? []).map((v) => {
    const r = rot(o.transform.rotation, v.properties.Location.value);
    return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
  });
};
// 真实曲线：游戏渲染的是控制点之间的三次样条（Hermite，切线就是 Leave/ArriveTangent），
// 拐弯处弦会切角 —— 按弦量交叉会数错（实测差 60 处）。
const worldCurve = (o, step = 50) => {
  const t = o.transform.translation;
  const vals = o.properties?.mSplineData?.values ?? [];
  if (vals.length < 2) return [];
  const nodes = vals.map((v) => ({
    p: rot(o.transform.rotation, v.properties.Location.value),
    leave: rot(o.transform.rotation, v.properties.LeaveTangent.value),
    arrive: rot(o.transform.rotation, v.properties.ArriveTangent.value),
  }));
  const out = [];
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const d = Math.hypot(b.p.x - a.p.x, b.p.y - a.p.y, b.p.z - a.p.z);
    const n = Math.max(2, Math.ceil(d / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const s = k / n;
      const s2 = s * s;
      const s3 = s2 * s;
      out.push({
        x: t.x + (2 * s3 - 3 * s2 + 1) * a.p.x + (s3 - 2 * s2 + s) * a.leave.x + (-2 * s3 + 3 * s2) * b.p.x + (s3 - s2) * b.arrive.x,
        y: t.y + (2 * s3 - 3 * s2 + 1) * a.p.y + (s3 - 2 * s2 + s) * a.leave.y + (-2 * s3 + 3 * s2) * b.p.y + (s3 - s2) * b.arrive.y,
        z: t.z + (2 * s3 - 3 * s2 + 1) * a.p.z + (s3 - 2 * s2 + s) * a.leave.z + (-2 * s3 + 3 * s2) * b.p.z + (s3 - s2) * b.arrive.z,
      });
    }
  }
  return out;
};

// ---- 建筑实体盒（机器按 game.json 占地，分/合流器 2×2×1.4 m，杆 0.4 m）
const byClass = new Map();
for (const m of Object.values(game.machines)) byClass.set(m.buildPath, m);
const boxes = [];
for (const o of bp.objects) {
  if (!o.transform) continue;
  const c = cls(o);
  const t = o.transform.translation;
  const q = o.transform.rotation;
  let lo;
  let hi;
  let h;
  if (/ConveyorAttachment(Splitter|Merger)/.test(c)) {
    lo = { x: -100, y: -100 };
    hi = { x: 100, y: 100 };
    h = 140;
  } else if (/PowerPoleMk3/.test(c)) {
    lo = { x: -30, y: -30 };
    hi = { x: 30, y: 30 };
    h = 400;
  } else if (/StandaloneWidgetSign/.test(c)) {
    lo = { x: -60, y: -10 };
    hi = { x: 60, y: 10 };
    h = 100;
  } else if (byClass.has(o.typePath)) {
    const cl = byClass.get(o.typePath).clearance;
    const f = cl?.footprint;
    if (!f) continue;
    // 与生成器（transport.js 的 boxOf）一致：用 clearance 的 min/max，而不是 w/d 居中。
    // clearance 盒相对机器原点常常是不对称的（抽水机 y 从 -5 到 +13），
    // 按 w/d 居中会把盒子整体挪位，审计和生成各算各的，判据就对不上。
    lo = cl.min && cl.max ? { x: cl.min.x * 100, y: cl.min.y * 100 } : { x: (-f.w * 100) / 2, y: (-f.d * 100) / 2 };
    hi = cl.min && cl.max ? { x: cl.max.x * 100, y: cl.max.y * 100 } : { x: (f.w * 100) / 2, y: (f.d * 100) / 2 };
    h = f.h * 100;
  } else continue;
  // 旋转后的水平包围盒：四角都转一遍再取极值
  const cs = [
    [lo.x, lo.y],
    [hi.x, lo.y],
    [hi.x, hi.y],
    [lo.x, hi.y],
  ].map(([px, py]) => rot(q, { x: px, y: py, z: 0 }));
  boxes.push({
    name: o.instanceName,
    c,
    minX: t.x + Math.min(...cs.map((v) => v.x)),
    maxX: t.x + Math.max(...cs.map((v) => v.x)),
    minY: t.y + Math.min(...cs.map((v) => v.y)),
    maxY: t.y + Math.max(...cs.map((v) => v.y)),
    z0: t.z,
    z1: t.z + h,
  });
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
  items.push({ o, kind, pts, curve: worldCurve(o), linked });
}

// ---- 1) 穿机器 / 穿分合流器 / 穿杆
const hit = new Map();
for (const it of items) {
  for (const b of boxes) {
    // 端点自己的建筑不算（带子本来就贴着它）
    if (it.linked.some((n) => n.startsWith(b.name + '.'))) continue;
    let n = 0;
    let low = 0;
    for (const p of it.curve) {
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
const beltN = items.filter((i) => i.kind === 'belt').length;
const pipeN = items.filter((i) => i.kind === 'pipe').length;
const hitObjs = (k) =>
  new Set([...hit].filter(([key]) => key.startsWith(k + '|')).flatMap(([, v]) => [...v.objs])).size;
console.log(`[穿模] 带子 ${beltN} / 管道 ${pipeN} 根；有压：带子 ${hitObjs('belt')} / 管道 ${hitObjs('pipe')}`);
for (const [k, v] of [...hit].sort((a, b) => b[1].n - a[1].n).slice(0, 15)) {
  console.log(`  ${k}：${v.n} 个采样点（低处 ${v.low}）/ ${v.objs.size} 根（如 ${[...v.objs].slice(0, 3).join(', ')}）`);
}
if (!hit.size) console.log('  无');

// ---- 2) 穿地板
let floorHit = 0;
const floorObjs = new Set();
const floorDbg = [];
for (const it of items) {
  for (const p of it.curve) {
    const gx = Math.floor(p.x / 800);
    const gy = Math.floor(p.y / 800);
    const t = tiles.get(`${gx},${gy}`);
    if (!t) continue;
    if (p.z > t.bottom && p.z < t.top + 5) {
      floorHit++;
      floorObjs.add(it.o.instanceName.split('.').pop());
      if (floorDbg.length < 8) floorDbg.push({ name: it.o.instanceName.split('.').pop(), p, tile: [gx, gy, t.bottom, t.top] });
    }
  }
}
if (process.env.FLOOR_DEBUG) for (const d of floorDbg) console.log('  dbg', d.name, JSON.stringify(d.p), d.tile);
console.log(`[穿地板] ${floorHit} 个采样点 / ${floorObjs.size} 根（如 ${[...floorObjs].slice(0, 4).join(', ')}）`);

// ---- 3) 互相交叉（同高度、XY 相交）—— 按真实曲线采样，5 m 桶内两两比
const segs = [];
const buckets = new Map();
const BUCKET = 500;
for (const it of items) {
  for (let i = 1; i < it.curve.length; i++) {
    const a = it.curve[i - 1];
    const b = it.curve[i];
    const idx = segs.length;
    segs.push({ a, b, it });
    const x0 = Math.floor(Math.min(a.x, b.x) / BUCKET);
    const x1 = Math.floor(Math.max(a.x, b.x) / BUCKET);
    const y0 = Math.floor(Math.min(a.y, b.y) / BUCKET);
    const y1 = Math.floor(Math.max(a.y, b.y) / BUCKET);
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`;
        let list = buckets.get(k);
        if (!list) buckets.set(k, (list = []));
        list.push(idx);
      }
  }
}
const cross = [];
const seenPair = new Set();
for (const list of buckets.values()) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const ia = list[i];
      const ib = list[j];
      const key = ia < ib ? `${ia},${ib}` : `${ib},${ia}`;
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      const A = segs[ia];
      const B = segs[ib];
      if (A.it === B.it) continue;
      if (Math.abs(A.a.z - B.a.z) > 60 || Math.abs(A.b.z - B.b.z) > 60) continue;
      const d = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
      const x1 = d(A.a, A.b, B.a);
      const x2 = d(A.a, A.b, B.b);
      const x3 = d(B.a, B.b, A.a);
      const x4 = d(B.a, B.b, A.b);
      if (!(x1 * x2 < 0 && x3 * x4 < 0)) continue;
      const den = (A.b.x - A.a.x) * (B.b.y - B.a.y) - (A.b.y - A.a.y) * (B.b.x - B.a.x);
      const tp = ((B.a.x - A.a.x) * (B.b.y - B.a.y) - (B.a.y - A.a.y) * (B.b.x - B.a.x)) / den;
      const at = { x: A.a.x + (A.b.x - A.a.x) * tp, y: A.a.y + (A.b.y - A.a.y) * tp };
      // 接缝不算交叉：同一条链里两根带子首尾相接，交点就落在共用的端点上
      const nearEnd = (s) => Math.hypot(at.x - s.a.x, at.y - s.a.y) < 5 || Math.hypot(at.x - s.b.x, at.y - s.b.y) < 5;
      if (nearEnd(A) || nearEnd(B)) continue;
      cross.push({ a: A, b: B, at });
    }
  }
}
const insideBox = (p) => boxes.find((b) => p.x > b.minX && p.x < b.maxX && p.y > b.minY && p.y < b.maxY && p.z > b.z0 + 6 && p.z < b.z1 - 6);
console.log(`[交叉] ${cross.length} 处（其中 ${cross.filter((c) => insideBox({ ...c.at, z: c.a.a.z })).length} 处落在机器盒子里：带子本来就埋在自己块里，看不到）`);
for (const c of cross.slice(0, process.env.CROSS_DEBUG ? cross.length : 6)) {
  const where = insideBox({ ...c.at, z: c.a.a.z });
  console.log(
    `  ${c.a.it.kind}#${c.a.it.o.instanceName.split('.').pop()} × ${c.b.it.kind}#${c.b.it.o.instanceName.split('.').pop()} @ (${Math.round(c.at.x)},${Math.round(c.at.y)}) z≈${Math.round(c.a.a.z)}${where ? ` [机器内 ${where.c}]` : ''}`,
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
  // 升降机：嘴就在 actor 竖轴上；mIsReversed 会把两端对调（Any0 在顶端）
  if (/ConveyorLiftMk/.test(host.typePath ?? '')) {
    const top = host.properties?.mTopTransform?.value?.properties?.Translation?.value ?? { x: 0, y: 0, z: 0 };
    const r = rot(host.transform.rotation, top);
    const hi = { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
    const rev = !!host.properties?.mIsReversed?.value;
    const atOrigin = (portName === 'ConveyorAny0') !== rev;
    const base = atOrigin ? { x: t.x, y: t.y, z: t.z } : hi;
    // 嘴的外沿在轴线外 200 cm：真实蓝图 40% 的带子接在外沿、60% 接在轴心，游戏两种都认
    const yaw = atOrigin
      ? yawOf(host.properties?.mTopTransform?.value?.properties?.Rotation?.value ?? host.transform.rotation)
      : yawOf(host.transform.rotation);
    return { ...base, alt: { x: base.x + 200 * Math.cos(yaw), y: base.y + 200 * Math.sin(yaw), z: base.z } };
  }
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
    const dTo = (p) => Math.hypot(w.x - p.x, w.y - p.y, w.z - p.z);
    const dist = w.alt ? Math.min(dTo(e.p), dTo(w.alt)) : dTo(e.p);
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

// ---- 5) 游戏建造规则：每段坡度 ≤ 35°、段不能短于 50 cm
// （这两条之前没查：本地全绿、进游戏 1343 根带子报"太陡"，全是按"每一小段"算坡算出来的）
const steep = new Map();
const shortSeg = new Map();
for (const it of items) {
  if (it.kind !== 'belt') continue;
  const n = it.o.instanceName.split('.').pop();
  // 坡度按**真实曲线**量（游戏渲染/校验的就是这条样条）；短段按控制点量（游戏会改写控制点走向）
  for (let i = 1; i < it.curve.length; i++) {
    const a = it.curve[i - 1];
    const b = it.curve[i];
    const dh = Math.hypot(b.x - a.x, b.y - a.y);
    const dz = Math.abs(b.z - a.z);
    if (dh > 1 && dz / dh > 0.705) steep.set(n, +Math.max(steep.get(n) ?? 0, dz / dh).toFixed(2));
  }
  for (let i = 1; i < it.pts.length; i++) {
    const a = it.pts[i - 1];
    const b = it.pts[i];
    const dh = Math.hypot(b.x - a.x, b.y - a.y);
    // 0 cm 段是折角拆出来的重合节点对（真实蓝图就这么写，775 处），不算残段
    if (dh < 50 && Math.abs(b.z - a.z) < 1 && Math.hypot(dh, b.z - a.z) > 1) shortSeg.set(n, Math.round(dh));
  }
}
console.log(`[坡度过陡] ${steep.size} 根（上限 35°）`);
for (const [n, s] of [...steep].sort((a, b) => b[1] - a[1]).slice(0, 6)) console.log(`  belt#${n} 最陡 ${s}`);
console.log(`[短段] ${shortSeg.size} 根（水平 <50 cm，游戏会改写走向）`);
for (const [n, d] of [...shortSeg].slice(0, 6)) console.log(`  belt#${n} ${d} cm`);

// ---- 6) 升降机：写出端口与嘴的真实位置（Any0 = rev ? 顶端 : 原点）差多少
let liftBad = 0;
const liftWorst = [];
for (const o of bp.objects) {
  if (!/ConveyorLiftMk/.test(o.typePath ?? '')) continue;
  const t = o.transform.translation;
  const top = o.properties?.mTopTransform?.value?.properties?.Translation?.value ?? { x: 0, y: 0, z: 0 };
  const r = rot(o.transform.rotation, top);
  const hi = { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
  const rev = !!o.properties?.mIsReversed?.value;
  for (const pn of ['ConveyorAny0', 'ConveyorAny1']) {
    const target = byName.get(`${o.instanceName}.${pn}`)?.properties?.mConnectedComponent?.value?.pathName;
    if (!target) continue;
    const host = byName.get(target.replace(/\.(ConveyorAny\d|PipelineConnection\d)$/, ''));
    if (!host?.transform) continue;
    const hp = worldPts(host);
    if (hp.length < 2) continue;
    const e = target.endsWith('Any0') ? hp[0] : hp.at(-1);
    const w = (pn === 'ConveyorAny0') !== rev ? t : hi;
    const d = Math.hypot(e.x - w.x, e.y - w.y, e.z - w.z);
    // 容差 250：真实蓝图 1234 2.sbp 里同一 yaw 的带子端点，落在 actor 原点与
    // 原点外 200 cm（嘴的外沿）两种都有（yaw0：外沿 32 次 / 原点 24 次），游戏都认。
    if (d > 250) {
      liftBad++;
      liftWorst.push({ d, n: host.instanceName.split('.').pop(), pn });
    }
  }
}
console.log(`[升降机嘴] ${liftBad} 处（>250 cm）`);
for (const w of liftWorst.sort((a, b) => b.d - a.d).slice(0, 6)) console.log(`  ${w.n} ↔ ${w.pn} 偏差 ${Math.round(w.d)} cm`);

// ---- 7) 升降机竖轴：井道（原点↔顶端之间）被别的带子/管道横穿 —— 游戏里那根竖管是实体
const shafts = [];
for (const o of bp.objects) {
  if (!/ConveyorLiftMk/.test(o.typePath ?? '')) continue;
  const t = o.transform.translation;
  const top = o.properties?.mTopTransform?.value?.properties?.Translation?.value ?? { x: 0, y: 0, z: 0 };
  const r = rot(o.transform.rotation, top);
  shafts.push({ name: o.instanceName, x: t.x, y: t.y, zlo: Math.min(t.z, t.z + r.z), zhi: Math.max(t.z, t.z + r.z) });
}
const SCELL = 200;
const sBuckets = new Map();
for (const s of shafts) {
  const k = `${Math.floor(s.x / SCELL)},${Math.floor(s.y / SCELL)}`;
  if (!sBuckets.has(k)) sBuckets.set(k, []);
  sBuckets.get(k).push(s);
}
let shaftBad = 0;
const shaftWorst = [];
for (const it of items) {
  let n = 0;
  let hitShaft = null;
  for (const p of it.curve) {
    const cx = Math.floor(p.x / SCELL);
    const cy = Math.floor(p.y / SCELL);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        for (const s of sBuckets.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (p.z < s.zlo + 60 || p.z > s.zhi - 60) continue;
          if (Math.hypot(p.x - s.x, p.y - s.y) >= 100) continue;
          // 自己连着的升降机不算（带子本来就从它的嘴里出来）
          if (it.linked.some((c) => c.startsWith(s.name + '.'))) continue;
          n++;
          hitShaft ??= s;
        }
      }
  }
  if (n) {
    shaftBad++;
    shaftWorst.push({ n, it: it.o.instanceName.split('.').pop(), s: hitShaft.name.split('.').pop() });
  }
}
console.log(`[竖轴被穿] ${shaftBad} 根带子/管道（离升降机竖轴 <100 cm 且高度在井道内）`);
for (const w of shaftWorst.sort((a, b) => b.n - a.n).slice(0, 6)) console.log(`  #${w.it} × 升降机 #${w.s}：${w.n} 个采样点`);

// ---- 8) 并排侵占：同高度平行段横向间距 <200 cm（带子宽 200，再近就压上了）
const beltObjs = items.filter((i) => i.kind === 'belt').map((i) => ({ className: cls(i.o), instanceName: i.o.instanceName, objects: [i.o] }));
// 只比同一平面：相邻两档差 80 cm，是刻意分层，不算侵占（zTol 120 会把它们算进来）
const side = findBeltOverlaps(beltObjs, { pad: 200, zTol: 40 });
const hard = side.filter((s) => Number(/只差 (-?\d+)/.exec(s)?.[1] ?? 999) < 100).length;
console.log(`[并排侵占] ${side.length} 处（横向 <200 cm 且同向重叠；其中 <100 cm 硬压 ${hard} 处）`);
for (const s of side.slice(0, 6)) console.log(`  ${s}`);
