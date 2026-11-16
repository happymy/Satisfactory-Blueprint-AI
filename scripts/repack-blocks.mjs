// 重排多层蓝图：底层一个对象都不动；上层按“物流块”整体平移，压成尽量少的层，按生产关系排序。
// 不删任何对象、不新增任何传送带/管道/电线，块内相对位置保持不变。
//
// 用法: node scripts/repack-blocks.mjs <源.sbp> [--name repack-blocks] [--floors 1] [--gapX 400] [--gapY 1200] [--manufacturer <制造器模板.sbp>]
// 产物: tmp/gen/<name>.sbp / .sbpcfg，+ tmp/gen/<name>-layout.txt（行号/组号/产品清单）
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { assemble, write } from '../src/lib/blueprint.js';

const argOf = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const src = process.argv[2];
if (!src) {
  console.error('用法: node scripts/repack-blocks.mjs <源.sbp> [--name repack-blocks] [--floors 3]');
  process.exit(1);
}
const name = argOf('name', 'repack-blocks');
const floorCount = Number(argOf('floors', '1'));

const PREFIX = 'Persistent_Level:PersistentLevel.';
const TOP_LIMIT = 4000; // 站位低于 40 m 的一律算底层
const GAP_X = Number(argOf('gapX', '400')); // 行内块间 4 m（底层行内实际 0–5 m）
const GAP_Y = Number(argOf('gapY', '1200')); // 行间走廊 12 m（底层行间实际 11–16 m）
const TILE = 800; // 地基 8×8 m
const POWER = /PowerLine|PowerPole|PowerSwitch/;

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const bp = Parser.ParseBlueprintFiles('src', toAB(fs.readFileSync(src)), toAB(fs.readFileSync(src.replace(/\.sbp$/i, '.sbpcfg'))), { throwErrors: true });

let objs = bp.objects;
const cls = (o) => (o.typePath ?? '').split('.').pop();
const rootOf = (n) => PREFIX + n.slice(PREFIX.length).split('.')[0];
const machineClasses = new Map(
  Object.entries(game.machines).filter(([, m]) => m.buildPath).map(([slug, m]) => [m.buildPath.split('.').pop(), slug]),
);
const clearanceOf = new Map(Object.values(game.machines).filter((m) => m.clearance).map((m) => [m.buildPath, m.clearance]));
const recipeByPath = new Map(Object.entries(game.recipes).filter(([, r]) => r.path).map(([item, r]) => [r.path, { item, ...r }]));
const children = new Map();
for (const o of objs) {
  if (!o.parentEntityName) continue;
  if (!children.has(o.parentEntityName)) children.set(o.parentEntityName, []);
  children.get(o.parentEntityName).push(o);
}

// ---- 1. 底层：站位在 40 m 以下的一律不动（连同它的全部子组件）
const bottom = new Set();
const stack = [];
for (const o of objs) {
  if (o.parentEntityName) continue;
  if ((o.transform?.translation?.z ?? 0) < TOP_LIMIT) {
    bottom.add(o.instanceName);
    stack.push(o.instanceName);
  }
}
while (stack.length) {
  for (const c of children.get(stack.pop()) ?? []) {
    if (bottom.has(c.instanceName)) continue;
    bottom.add(c.instanceName);
    stack.push(c.instanceName);
  }
}
let upper = objs.filter((o) => !bottom.has(o.instanceName));

// ---- 2. 上层分块：物流连通域（mConnectedComponent），电力网络不参与合并
const makeUF = () => {
  const uf = new Map();
  const find = (a) => {
    if (!uf.has(a)) uf.set(a, a);
    let r = a;
    while (uf.get(r) !== r) r = uf.get(r);
    while (uf.get(a) !== r) {
      const n = uf.get(a);
      uf.set(a, r);
      a = n;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) uf.set(ra, rb);
  };
  return { find, union };
};
const groupUpper = (list) => {
  const { find, union } = makeUF();
  const roots = new Set(list.map((o) => rootOf(o.instanceName)));
  for (const r of roots) find(r);
  for (const o of list) {
    if (POWER.test(cls(o))) continue;
    const c = o.properties?.mConnectedComponent?.value?.pathName;
    if (!c || !c.startsWith(PREFIX)) continue;
    const rb = rootOf(c);
    if (!roots.has(rb)) continue;
    union(rootOf(o.instanceName), rb);
  }
  const groups = new Map();
  for (const o of list) {
    const r = find(rootOf(o.instanceName));
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(o);
  }
  return groups;
};

// ---- 3. 块几何：机器按净空盒，其余按 actor 平移点
const rotXY = (q, x, y) => {
  if (!q) return { x, y };
  const ix = q.w * x - q.z * y;
  const iy = q.w * y + q.z * x;
  const iz = q.x * y - q.y * x;
  const iw = -q.x * x - q.y * y;
  return {
    x: ix * q.w - iw * q.x - iy * q.z + iz * q.y,
    y: iy * q.w - iw * q.y + ix * q.z - iz * q.x,
  };
};
/** actor 平移点 + 样条各点（带子/管道会伸出去几十米） */
const pointsOf = (o) => {
  const t = o.transform?.translation;
  if (!t) return [];
  const out = [[t.x, t.y]];
  for (const v of o.properties?.mSplineData?.values ?? []) {
    const l = v.properties?.Location?.value;
    if (l) out.push([t.x + l.x, t.y + l.y]);
  }
  return out;
};
const boxOf = (m) => {
  const c = clearanceOf.get(m.typePath);
  if (!c) return [[-400, -400], [400, 400]];
  return [[c.min.x, c.min.y], [c.max.x, c.min.y], [c.min.x, c.max.y], [c.max.x, c.max.y]]
    .map(([x, y]) => rotXY(m.transform.rotation, x * 100, y * 100))
    .map((p) => [p.x, p.y]);
};

const tilesOf = (list) => list.filter((o) => cls(o) === 'Build_Foundation_8x1_01_C');

const buildBlocks = (groups) => {
  const tileRoots = new Set(tilesOf(upper).map((o) => o.instanceName));
  const blocks = [];
  const looseRoots = new Set();
  for (const [root, list] of groups) {
    const machines = list.filter((o) => o.transform && machineClasses.has(cls(o)));
    if (!machines.length) {
      if (!tileRoots.has(root)) looseRoots.add(root);
      continue;
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity;
    for (const m of machines) {
      const t = m.transform.translation;
      for (const [x, y] of boxOf(m)) {
        minX = Math.min(minX, t.x + x);
        maxX = Math.max(maxX, t.x + x);
        minY = Math.min(minY, t.y + y);
        maxY = Math.max(maxY, t.y + y);
      }
      minZ = Math.min(minZ, t.z);
    }
    for (const o of list) {
      if (!o.transform || machines.includes(o)) continue;
      for (const [x, y] of pointsOf(o)) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    const items = new Map();
    for (const m of machines) {
      const rp = m.properties?.mCurrentRecipe?.value?.pathName;
      const item = rp ? (recipeByPath.get(rp)?.item ?? machineClasses.get(cls(m))) : '(发电机)';
      items.set(item, (items.get(item) ?? 0) + 1);
    }
    // 块真正站在哪层地基上：看块内所有对象（带子/管道也在内）的最低点，不只看机器
    const minActorZ = Math.min(...list.filter((o) => o.transform).map((o) => o.transform.translation.z));
    blocks.push({ root, list, machines, items, minX, maxX, minY, maxY, minZ, minActorZ, w: maxX - minX, d: maxY - minY });
  }
  return { blocks, looseRoots };
};

let tiles = tilesOf(upper);
let groups = groupUpper(upper);
let { blocks, looseRoots } = buildBlocks(groups);

// ---- 3b. 制造器块整块换成 --manufacturer 指定的模板（保留原机器的配方与时钟）
const manTplPath = argOf('manufacturer', null);
const swapNote = [];
if (manTplPath) {
  const tpl = Parser.ParseBlueprintFiles('src', toAB(fs.readFileSync(manTplPath)), toAB(fs.readFileSync(manTplPath.replace(/\.sbp$/i, '.sbpcfg'))), { throwErrors: true }).objects;
  const tplMach = tpl.find((o) => !o.parentEntityName && cls(o) === 'Build_ManufacturerMk1_C');
  if (!tplMach) throw new Error(`模板 ${manTplPath} 里没有制造器`);
  const yawOf = (q) => (q ? Math.atan2(2 * q.w * q.z, 1 - 2 * q.z * q.z) : 0);
  const qmul = (a, b) => ({
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  });
  const tailOf = (n) => n.slice(PREFIX.length).split('.').slice(1).join('.');
  // 带子/升降机统一升到 Mk6（模板本身是 Mk1）：改类名 + typePath，子组件名跟着父根一起改名
  const UP = new Map([
    ['Build_ConveyorBeltMk1_C', 'Build_ConveyorBeltMk6_C'],
    ['Build_ConveyorLiftMk1_C', 'Build_ConveyorLiftMk6_C'],
  ]);
  const mk6Path = new Map();
  for (const o of objs) {
    if (cls(o) === 'Build_ConveyorBeltMk6_C') mk6Path.set('Build_ConveyorBeltMk1_C', o.typePath);
    if (cls(o) === 'Build_ConveyorLiftMk6_C') mk6Path.set('Build_ConveyorLiftMk1_C', o.typePath);
  }

  const gone = new Set(); // 被整块删掉的对象
  const revived = new Map(); // 旧对象名 → 同尾/同类的克隆名（外部引用改指这里）
  const fresh = [];
  const order = []; // 模板里出现过的根（去前缀），按出现顺序
  for (const o of tpl) {
    const r = o.instanceName.slice(PREFIX.length).split('.')[0];
    if (!order.includes(r)) order.push(r);
  }
  let seq = 100000000;
  let swapped = 0;
  for (const b of blocks) {
    const old = b.machines.find((m) => cls(m) === 'Build_ManufacturerMk1_C');
    if (!old) continue;
    const dyaw = yawOf(old.transform.rotation) - yawOf(tplMach.transform.rotation);
    const cos = Math.cos(dyaw);
    const sin = Math.sin(dyaw);
    const om = old.transform.translation;
    const tm = tplMach.transform.translation;
    const rootRename = new Map();
    for (const r of order) {
      const base = r.replace(/_\d+$/, '');
      rootRename.set(r, `${UP.get(base) ?? base}_${seq++}`);
    }
    const rename = (n) => {
      const [root, ...tail] = n.slice(PREFIX.length).split('.');
      return PREFIX + (rootRename.get(root) ?? root) + tail.map((t) => `.${t}`).join('');
    };
    const fix = (v) => {
      if (!v || typeof v !== 'object') return;
      if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) v.pathName = rename(v.pathName);
      for (const x of Object.values(v)) fix(x);
    };
    const clones = tpl.map((o) => {
      const c = JSON.parse(JSON.stringify(o));
      c.instanceName = rename(o.instanceName);
      if (o.parentEntityName) c.parentEntityName = rename(o.parentEntityName);
      if (UP.has(cls(o))) c.typePath = mk6Path.get(cls(o)) ?? o.typePath.replace(/Mk1/g, 'Mk6');
      fix(c.properties);
      fix(c.specialProperties);
      if (c.transform) {
        const p = o.transform.translation;
        const dx = p.x - tm.x;
        const dy = p.y - tm.y;
        c.transform.translation = { x: om.x + dx * cos - dy * sin, y: om.y + dx * sin + dy * cos, z: om.z + (p.z - tm.z) };
        c.transform.rotation = qmul({ x: 0, y: 0, z: Math.sin(dyaw / 2), w: Math.cos(dyaw / 2) }, o.transform.rotation);
      }
      return c;
    });
    // 模板机器没有配方：沿用原机器的配方、时钟、潜能
    const nm = clones.find((o) => !o.parentEntityName && cls(o) === 'Build_ManufacturerMk1_C');
    for (const k of ['mCurrentRecipe', 'mPendingPotential', 'mInventoryPotential']) {
      if (old.properties?.[k]) nm.properties[k] = JSON.parse(JSON.stringify(old.properties[k]));
    }
    for (const o of b.list) {
      gone.add(o.instanceName);
      const tail = tailOf(o.instanceName);
      const hit =
        (tail && clones.find((c) => tailOf(c.instanceName) === tail)) ||
        clones.find((c) => !c.parentEntityName && cls(c) === cls(o)) ||
        clones.find((c) => cls(c) === cls(o));
      if (hit) revived.set(o.instanceName, hit.instanceName);
    }
    fresh.push(...clones);
    swapped++;
  }
  if (!swapped) throw new Error('源蓝图里没有制造器块');
  if (fresh.some((o) => UP.has(cls(o)))) throw new Error('模板里还有 Mk1 带子/升降机没升级');
  objs = objs.filter((o) => !gone.has(o.instanceName)).concat(fresh);
  const fixOld = (v) => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.pathName === 'string' && revived.has(v.pathName)) v.pathName = revived.get(v.pathName);
    for (const x of Object.values(v)) fixOld(x);
  };
  for (const o of objs) {
    fixOld(o.properties);
    fixOld(o.specialProperties);
  }
  console.log(`制造器块 ${swapped} 个换成模板：${gone.size} 对象删、${fresh.length} 对象加`);
  swapNote.push(`制造器块 ${swapped} 个换成 ${manTplPath.split(/[\\/]/).pop()}：删 ${gone.size} 对象、加 ${fresh.length} 对象，配方与时钟沿用原机器`);

  upper = objs.filter((o) => !bottom.has(o.instanceName));
  tiles = tilesOf(upper);
  groups = groupUpper(upper);
  ({ blocks, looseRoots } = buildBlocks(groups));
}


// ---- 4. 生产深度（原料=0，越接近成品越大）
const depthMemo = new Map();
const depthOf = (item) => {
  if (depthMemo.has(item)) return depthMemo.get(item);
  depthMemo.set(item, 0); // 防环
  const ins = Object.keys(game.recipes[item]?.in ?? {});
  const d = ins.length ? 1 + Math.max(...ins.map(depthOf)) : 0;
  depthMemo.set(item, d);
  return d;
};
for (const b of blocks) {
  b.depth = Math.max(...[...b.items.keys()].map((i) => (i === '(发电机)' ? 99 : depthOf(i))));
  b.title = [...b.items].map(([k, v]) => `${k}×${v}`).join(' + ');
}

// ---- 5. 层：沿用源蓝图已有的地基高度，取最低的 floorCount 层
const tileZ = [...new Set(objs.filter((o) => cls(o) === 'Build_Foundation_8x1_01_C' && o.transform).map((o) => Math.round(o.transform.translation.z)))].sort((a, b) => a - b);
const upperTileZ = tileZ.filter((z) => z >= TOP_LIMIT);
const floorZ = upperTileZ.slice(0, floorCount);
if (floorZ.length < floorCount) throw new Error(`源蓝图上层只有 ${floorZ.length} 个地基高度，不够 ${floorCount} 层`);

// 机器可用区：面积基准 = 最底层地基矩形（192 × 200 m）。块只搬上层，压在这一层之上
const baseTiles = objs.filter((o) => cls(o) === 'Build_Foundation_8x1_01_C' && o.transform && o.transform.translation.z < TOP_LIMIT);
const packRect = {
  minX: Math.min(...baseTiles.map((o) => o.transform.translation.x)) - TILE / 2,
  maxX: Math.max(...baseTiles.map((o) => o.transform.translation.x)) + TILE / 2,
  minY: Math.min(...baseTiles.map((o) => o.transform.translation.y)) - TILE / 2,
  maxY: Math.max(...baseTiles.map((o) => o.transform.translation.y)) + TILE / 2,
};

// ---- 6. 分层：按生产深度排序，同一产品的块不拆开，按面积贪心填层
blocks.sort((a, b) => a.depth - b.depth || b.w * b.d - a.w * a.d || a.minX - b.minX);
const totalArea = blocks.reduce((n, b) => n + b.w * b.d, 0);
const runs = [];
for (const b of blocks) {
  const last = runs.at(-1);
  if (last && last.title === b.title) last.items.push(b);
  else runs.push({ title: b.title, items: [b], area: 0 });
  runs.at(-1).area += b.w * b.d;
}
const share = totalArea / floorCount;
const perFloorBlocks = Array.from({ length: floorCount }, () => []);
let f = 0;
let acc = 0;
for (const r of runs) {
  if (f < floorCount - 1 && perFloorBlocks[f].length && acc + r.area > share) {
    f++;
    acc = 0;
  }
  perFloorBlocks[f].push(...r.items);
  acc += r.area;
}

// ---- 7. 装箱（按生产深度顺序，能塞进已有排的矮块就补空，塞不进才开新排）
const deltaOf = new Map(); // 顶级 actor → {dx,dy,dz}
const report = [];
const srcFloorOf = (z) => upperTileZ.filter((x) => x <= z).at(-1) ?? upperTileZ[0];
for (let f = 0; f < floorCount; f++) {
  const list = perFloorBlocks[f];
  const rows = [];
  const maxW = packRect.maxX - packRect.minX;
  // 先放高的块：矮块才能补进高排的空位，排数（总高）最少
  for (const b of [...list].sort((a, b) => b.d - a.d || a.depth - b.depth)) {
    const row = rows.find((r) => r.used + b.w <= maxW && b.d <= r.h);
    if (row) {
      row.items.push(b);
      row.used += b.w + GAP_X;
    } else {
      rows.push({ items: [b], h: b.d, used: b.w + GAP_X });
    }
  }
  // 排从上到下按生产深度排（原料最上，成品/发电最下）
  rows.sort((a, b) => Math.min(...a.items.map((x) => x.depth)) - Math.min(...b.items.map((x) => x.depth)));
  rows.forEach((r) => r.items.sort((a, b) => a.depth - b.depth || a.minX - b.minX));

  let y = packRect.minY;
  let usedW = 0;
  for (const r of rows) {
    let x = packRect.minX;
    for (const b of r.items) {
      b.newMinX = x;
      b.newMinY = y;
      x += b.w + GAP_X;
    }
    usedW = Math.max(usedW, r.items.reduce((n, b) => n + b.w, 0) + GAP_X * (r.items.length - 1));
    y += r.h + GAP_Y;
  }
  const usedH = y - packRect.minY - GAP_Y;
  for (const b of list) {
    const dz = floorZ[f] - srcFloorOf(b.minActorZ);
    const d = { dx: Math.round(b.newMinX - b.minX), dy: Math.round(b.newMinY - b.minY), dz: Math.round(dz) };
    b.delta = d;
    for (const o of b.list) deltaOf.set(rootOf(o.instanceName), d);
  }
  report.push({ f, z: floorZ[f], list, rows, usedW, usedH, area: list.reduce((n, b) => n + b.w * b.d, 0) });
  console.log(
    `层 ${(floorZ[f] / 100).toFixed(1)} m: ${list.length} 块 ${list.reduce((n, b) => n + b.machines.length, 0)} 台，${rows.length} 排，占用 ${(usedW / 100).toFixed(0)} × ${(usedH / 100).toFixed(0)} m，块面积和 ${(list.reduce((n, b) => n + b.w * b.d, 0) / 10000).toFixed(0)} m²`,
  );
  if (usedW > packRect.maxX - packRect.minX || usedH > packRect.maxY - packRect.minY) console.warn(`  注意：层 ${f + 1} 装不下了`);
}

// ---- 8. 散件（电线/电线杆/标牌/穿层升降机/支撑）：按互相引用的整体就近跟块走
const loose = upper.filter((o) => looseRoots.has(rootOf(o.instanceName)));
const { find, union } = makeUF();
for (const o of loose) find(rootOf(o.instanceName));
const refsOf = (v, out) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) out.add(rootOf(v.pathName));
  for (const x of Object.values(v)) refsOf(x, out);
};
for (const o of loose) {
  const refs = new Set();
  refsOf(o.properties, refs);
  if (o.specialProperties) refsOf(o.specialProperties, refs);
  for (const r of refs) {
    if (!looseRoots.has(r)) continue;
    union(rootOf(o.instanceName), r);
  }
}
const looseGroups = new Map();
for (const o of loose) {
  const r = find(rootOf(o.instanceName));
  if (!looseGroups.has(r)) looseGroups.set(r, []);
  looseGroups.get(r).push(o);
}
let attached = 0;
let detachedGroups = 0;
for (const [, list] of looseGroups) {
  const pts = list.filter((o) => o.transform).map((o) => o.transform.translation);
  const cx = pts.length ? pts.reduce((n, p) => n + p.x, 0) / pts.length : 0;
  const cy = pts.length ? pts.reduce((n, p) => n + p.y, 0) / pts.length : 0;
  const ext = list.flatMap(pointsOf);
  let best = null;
  let bestD = Infinity;
  for (const b of blocks) {
    const bx = (b.minX + b.maxX) / 2;
    const by = (b.minY + b.maxY) / 2;
    const d = (bx - cx) ** 2 + (by - cy) ** 2;
    if (d < bestD) {
      bestD = d;
      best = b;
    }
  }
  if (!best) {
    detachedGroups++;
    continue;
  }
  attached += list.length;
  const d = deltaOf.get(best.root) ?? { dx: 0, dy: 0, dz: 0 };
  // 电线/电线杆/标牌可能离块几百米，跟着块搬会拱出本层地基范围；整组平移回来，不拆散连线
  const xs0 = Math.min(...ext.map((p) => p[0]));
  const xs1 = Math.max(...ext.map((p) => p[0]));
  const ys0 = Math.min(...ext.map((p) => p[1]));
  const ys1 = Math.max(...ext.map((p) => p[1]));
  let { dx, dy, dz } = d.set ? { dx: 0, dy: 0, dz: 0 } : d;
  if (pts.length) {
    if (xs0 + dx < packRect.minX) dx = packRect.minX - xs0;
    if (xs1 + dx > packRect.maxX) dx = packRect.maxX - xs1;
    if (ys0 + dy < packRect.minY) dy = packRect.minY - ys0;
    if (ys1 + dy > packRect.maxY) dy = packRect.maxY - ys1;
  }
  for (const o of list) deltaOf.set(rootOf(o.instanceName), { dx, dy, dz });
}

// ---- 9. 地基：不参与搬运，源图上层 1776 块地砖原地不动（也不重铺）

// ---- 10. 平移：所有上层对象按它所属顶级 actor 的位移整体搬
const movedRoots = new Set(deltaOf.keys());
const before = new Map(objs.map((o) => [o.instanceName, [...(o.transform ? [o.transform.translation.x, o.transform.translation.y, o.transform.translation.z] : [])]]));
for (const o of upper) {
  if (!o.transform) continue;
  const d = deltaOf.get(rootOf(o.instanceName));
  if (!d) continue;
  const t = o.transform.translation;
  if (d.set) {
    t.x = d.set.x;
    t.y = d.set.y;
    t.z = d.set.z;
    continue;
  }
  t.x += d.dx;
  t.y += d.dy;
  t.z += d.dz;
}
const stillUpper = upper.filter((o) => o.transform && !movedRoots.has(rootOf(o.instanceName)));

// ---- 11. 写文件（结构体 tag / Byte / 背包状态修正同 repack-upper）
const finalObjects = objs;
for (const o of finalObjects) {
  for (const v of Object.values(o.properties ?? {})) {
    if (v?.type !== 'ArrayProperty' || v.structTag) continue;
    const subtype = v.propertyTagType?.children?.[0]?.children?.[0]?.name;
    if (!subtype) continue;
    v.structTag = {
      propertyName: v.name,
      binarySize: 0,
      propertyTagType: { name: 'StructProperty', children: [{ name: subtype, children: [] }] },
      propertyType: 'StructProperty',
      index: 0,
      subtype,
      structGuid: [0, 0, 0, 0],
    };
  }
}
const normalizeByte = (props) => {
  for (const v of Object.values(props ?? {})) {
    if (v?.type === 'ByteProperty' && v.value && v.value.type === undefined) v.value.type = 'None';
    if (v?.type === 'StructProperty') normalizeByte(v.value?.properties);
    if (Array.isArray(v?.values)) for (const x of v.values) normalizeByte(x?.properties);
  }
};
const normalizeItemState = (v) => {
  if (!v || typeof v !== 'object') return;
  if (v.itemReference && v.legacyItemStateActor !== undefined) {
    v.itemState = { hasValidStruct: false };
    delete v.legacyItemStateActor;
  }
  for (const x of Object.values(v)) normalizeItemState(x);
};
for (const o of finalObjects) {
  normalizeByte(o.properties);
  normalizeItemState(o.properties);
  normalizeItemState(o.specialProperties);
}

const byRoot = new Map();
for (const o of objs) {
  const r = rootOf(o.instanceName);
  if (!byRoot.has(r)) byRoot.set(r, []);
  byRoot.get(r).push(o);
}
const entries = [...byRoot].map(([r, list]) => ({
  slug: machineClasses.get(cls(list.find((o) => o.transform && machineClasses.has(cls(o))) ?? list[0])),
  objects: list,
}));

const pts = objs.filter((o) => o.transform).map((o) => o.transform.translation);
const bounds = {
  minX: Math.min(...pts.map((p) => p.x)) - 400,
  maxX: Math.max(...pts.map((p) => p.x)) + 400,
  minY: Math.min(...pts.map((p) => p.y)) - 400,
  maxY: Math.max(...pts.map((p) => p.y)) + 400,
  maxZ: Math.max(...pts.map((p) => p.z)),
};
const blueprint = assemble(schema, game, entries, { bounds, z: Math.ceil(bounds.maxZ / TILE) + 2 });
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/i, '.sbpcfg'), cfg);

// ---- 12. 自检
const back = Parser.ParseBlueprintFiles(name, toAB(sbp), toAB(cfg), { throwErrors: true });
const backByName = new Map(back.objects.map((o) => [o.instanceName, o]));
const problems = [];
if (back.objects.length !== objs.length) problems.push(`对象数不符: ${objs.length} → ${back.objects.length}`);
if (backByName.size !== back.objects.length) problems.push(`实例名重复 ${back.objects.length - backByName.size} 个`);
const missing = objs.filter((o) => !backByName.has(o.instanceName));
if (missing.length) problems.push(`丢失 ${missing.length} 个对象: ${missing.slice(0, 3).map((o) => o.instanceName).join(', ')}`);
const allNames = new Set(back.objects.map((o) => o.instanceName));
const badRefs = new Set();
const collect = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX) && !allNames.has(rootOf(v.pathName))) badRefs.add(v.pathName);
  for (const x of Object.values(v)) collect(x);
};
for (const o of back.objects) {
  collect(o.properties);
  collect(o.specialProperties);
}
if (badRefs.size) problems.push(`悬空引用 ${badRefs.size}`);
// 底层一个都不能动
let bottomMoved = 0;
for (const o of back.objects) {
  if (!bottom.has(o.instanceName) || !o.transform) continue;
  const b = backByName.get(o.instanceName);
  const src = before.get(o.instanceName);
  if (!src.length) continue;
  if (b.transform.translation.x !== src[0] || b.transform.translation.y !== src[1] || b.transform.translation.z !== src[2]) bottomMoved++;
}
if (bottomMoved) problems.push(`底层有 ${bottomMoved} 个对象被移动`);
// 地基原地不动
const notMoved = new Set(stillUpper.map((o) => o.instanceName));
const movedTiles = tiles.filter((t) => !notMoved.has(t.instanceName));
if (movedTiles.length) problems.push(`地基有 ${movedTiles.length} 块被搬动`);
// 块内相对位置不变
let relBroken = 0;
let maxDev = 0;
for (const [root, list] of byRoot) {
  if (bottom.has(list[0].instanceName)) continue;
  const d = deltaOf.get(root);
  if (!d) continue;
  for (const o of list) {
    if (!o.transform) continue;
    const b = backByName.get(o.instanceName);
    const src = before.get(o.instanceName);
    if (!src.length) continue;
    const want = d.set ?? { x: src[0] + d.dx, y: src[1] + d.dy, z: src[2] + d.dz };
    // 坐标在文件里是 float32，回读会有 1e-3 cm 级量化误差，超过 1 cm 才算真坏
    const dev = Math.max(Math.abs(b.transform.translation.x - want.x), Math.abs(b.transform.translation.y - want.y), Math.abs(b.transform.translation.z - want.z));
    maxDev = Math.max(maxDev, dev);
    if (dev > 1) relBroken++;
  }
}
if (relBroken) problems.push(`块内相对位置被改坏 ${relBroken} 处`);
// 机器数 / 配方 / 时钟
let machines = 0;
for (const b of blocks) {
  for (const m of b.machines) {
    const o = backByName.get(m.instanceName);
    machines++;
    if (o.properties?.mCurrentRecipe?.value?.pathName !== m.properties?.mCurrentRecipe?.value?.pathName) problems.push(`${m.instanceName.split('.').pop()} 配方变了`);
    if (Math.abs((o.properties?.mPendingPotential?.value ?? 1) - (m.properties?.mPendingPotential?.value ?? 1)) > 1e-5) problems.push(`${m.instanceName.split('.').pop()} 时钟变了`);
  }
}
if (machines !== blocks.reduce((n, b) => n + b.machines.length, 0)) problems.push('机器数不符');
// 同层块不能互相压住，且块间净距不少于布线余量
const floorGaps = [];
for (const r of report) {
  const boxes = r.list.map((b) => ({ name: b.title, minX: b.newMinX, maxX: b.newMinX + b.w, minY: b.newMinY, maxY: b.newMinY + b.d }));
  let minGap = Infinity;
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const c = boxes[j];
      if (a.minX < c.maxX && c.minX < a.maxX && a.minY < c.maxY && c.minY < a.maxY) problems.push(`层 ${r.f + 1} 块重叠: ${a.name} / ${c.name}`);
      const gx = Math.max(a.minX - c.maxX, c.minX - a.maxX);
      const gy = Math.max(a.minY - c.maxY, c.minY - a.maxY);
      minGap = Math.min(minGap, Math.max(gx, gy, 0));
    }
  floorGaps.push(minGap);
  if (minGap < GAP_X - 10) problems.push(`层 ${r.f + 1} 块间净距只有 ${(minGap / 100).toFixed(1)} m，小于 ${GAP_X / 100} m`);
}
const backTiles = back.objects.filter((o) => cls(o) === 'Build_Foundation_8x1_01_C');
if (backTiles.length !== 600 + tiles.length) problems.push(`地砖数不符: ${backTiles.length} ≠ ${600 + tiles.length}`);

// ---- 13. 布局清单
const lines = [];
for (const r of report) {
  lines.push(
    `\n=== 第 ${r.f + 1} 层（z=${(r.z / 100).toFixed(1)} m） ${r.list.length} 块 ${r.list.reduce((n, b) => n + b.machines.length, 0)} 台，占用 ${(r.usedW / 100).toFixed(0)} × ${(r.usedH / 100).toFixed(0)} m ===`,
  );
  r.rows.forEach((row, ri) => {
    row.items.forEach((b, gi) => {
      lines.push(
        `  第${String(ri + 1).padStart(2)}排 第${gi + 1}组 ${b.title.padEnd(34)} ${[...b.items.keys()].map((k) => (k === '(发电机)' ? 99 : depthOf(k))).join(',').padStart(2)}  ${(b.w / 100).toFixed(0)}×${(b.d / 100).toFixed(0)} m`,
      );
    });
  });
}
const text = [
  `源蓝图: ${src}`,
  `对象 ${objs.length} 个（底层 ${objs.length - upper.length} 不动，上层 ${upper.length} 全部保留平移）`,
  `上层块 ${blocks.length} 个 / 机器 ${machines} 台 / 原地砖 ${tiles.length} 块，压成 ${floorCount} 层`,
  `每层机器可用 ${((packRect.maxX - packRect.minX) / 100).toFixed(0)} × ${((packRect.maxY - packRect.minY) / 100).toFixed(0)} m（面积基准 = 底层地基），块面积和 ${(totalArea / 10000).toFixed(0)} m²，填充率 ${((totalArea / ((packRect.maxX - packRect.minX) * (packRect.maxY - packRect.minY))) * 100).toFixed(0)}%）`,
  `散件跟随 ${attached} 个（电线/电线杆/标牌/穿层口），未归属 ${detachedGroups} 组`,
  ...swapNote,
  `蓝图尺寸 ${Math.round((bounds.maxX - bounds.minX) / 100)} × ${Math.round((bounds.maxY - bounds.minY) / 100)} m`,
  ...lines,
].join('\n');
fs.writeFileSync(`tmp/gen/${name}-layout.txt`, text);
console.log(text.split('\n').slice(0, 6).join('\n'));
if (problems.length) {
  console.error(`\n自检失败 ${problems.length} 条:\n  ${problems.slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log(`\n自检通过：${back.objects.length} 对象，${machines} 台机器，地砖 ${backTiles.length}，底层未动，悬空引用 0`);
console.log(`块间最小净距: ${floorGaps.map((g, i) => `第${i + 1}层 ${(g / 100).toFixed(1)} m`).join(' / ')}（行内 ${GAP_X / 100} m、行间 ${GAP_Y / 100} m）`);
console.log(`产物: ${out}`);
