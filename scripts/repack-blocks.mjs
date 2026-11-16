// 重排多层蓝图：底层一个对象都不动；上层按“物流块”整体平移，压成尽量少的层，按生产关系排序。
// 不删任何对象、不新增任何传送带/管道/电线，块内相对位置保持不变。
//
// 用法: node scripts/repack-blocks.mjs <源.sbp> [--name repack-blocks] [--gapX 400] [--gapY 1200] [--manufacturer <制造器模板.sbp>]
// 分两层：粒子加速器 + 核电站一层（加速器零位移），其余机器一层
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
  console.error('用法: node scripts/repack-blocks.mjs <源.sbp> [--name repack-blocks] [--manufacturer <制造器模板.sbp>]');
  process.exit(1);
}
const name = argOf('name', 'repack-blocks');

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

// ---- 1b. 删掉所有指示牌（连同子组件）；底层那根 SignPole_Medium 不是指示牌、且第一层不动，保留
const signRoots = new Set(objs.filter((o) => !o.parentEntityName && cls(o).startsWith('Build_StandaloneWidgetSign')).map((o) => o.instanceName));
objs = objs.filter((o) => !signRoots.has(rootOf(o.instanceName)));
upper = objs.filter((o) => !bottom.has(o.instanceName));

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
// ---- 5. 层：粒子加速器 + 核电站一层（加速器原地不动，否则它的地基/穿层口对不上），其余机器一层
const tileObjs = objs.filter((o) => cls(o) === 'Build_Foundation_8x1_01_C' && o.transform);
const tileZ = [...new Set(tileObjs.map((o) => Math.round(o.transform.translation.z)))].sort((a, b) => a - b);
const upperTileZ = tileZ.filter((z) => z >= TOP_LIMIT);
if (upperTileZ.length < 2) throw new Error(`源蓝图上层地基不足 2 层`);
const srcFloorOf = (z) => upperTileZ.filter((x) => x <= z).at(-1) ?? upperTileZ[0];
/** 这一层地砖铺满的矩形 */
const rectOfFloor = (z) => {
  const t = tileObjs.filter((o) => Math.round(o.transform.translation.z) === z);
  return {
    minX: Math.min(...t.map((o) => o.transform.translation.x)) - TILE / 2,
    maxX: Math.max(...t.map((o) => o.transform.translation.x)) + TILE / 2,
    minY: Math.min(...t.map((o) => o.transform.translation.y)) - TILE / 2,
    maxY: Math.max(...t.map((o) => o.transform.translation.y)) + TILE / 2,
  };
};
const hasCls = (b, c) => b.machines.some((m) => cls(m) === c);
const accelBlocks = blocks.filter((b) => hasCls(b, 'Build_HadronCollider_C'));
if (!accelBlocks.length) throw new Error('源蓝图里没有粒子加速器');
const deckA = srcFloorOf(Math.min(...accelBlocks.map((b) => b.minActorZ))); // 加速器所站的地基
const deckB = upperTileZ[0];
// 加速器层整体降到它下面那层地基的高度：128.5 m → 80.5 m，原来 80.5 m 那层地砖腾出来由它顶替
const deckA2 = upperTileZ.filter((z) => z < deckA).at(-1);
if (deckA2 === undefined) throw new Error(`加速器层 ${deckA} 下面没有更低的地基可落`);
const DZ_A = deckA2 - deckA;
const rectA = rectOfFloor(deckA);
const rectB = rectOfFloor(deckB === deckA ? upperTileZ[1] : deckB);
// 加速器这一层上的东西一律零位移：加速器块本身 + 已经站在这层上的发电机
const pinned = blocks.filter((b) => hasCls(b, 'Build_HadronCollider_C') || srcFloorOf(b.minActorZ) === deckA);
const gens = blocks.filter((b) => !pinned.includes(b) && hasCls(b, 'Build_GeneratorNuclear_C'));
const others = blocks.filter((b) => !pinned.includes(b) && !gens.includes(b));
// 第二层（机器层）的每个小蓝图整块原地转 180°：机器、块内带子、管道、分流器一起转。
// 换成「5 制造器 A」模板的块例外：模板里的水平传送带是照原样画的，整块转 180° 会全部错位，只原样平移。
// 模板克隆的根名都带 _1xxxxxxxx 的克隆号（seq 从 100000000 起），据此认出这些块。
const isTplBlock = (b) => b.machines.some((m) => /_1\d{8}$/.test(m.instanceName));
for (const b of others) if (!isTplBlock(b)) b.rot = 180;

// ---- 5b. 机器朝向：块一律不平移转向。机器层每台机器原地转 180°，带子/管道/地基保持原位
const yawDeg = (q) => {
  if (!q) return 0;
  const d = (Math.atan2(2 * q.w * q.z, 1 - 2 * q.z * q.z) * 180) / Math.PI;
  const r = Math.round(d) % 360; // float32 回读会带 1e-4 级噪声，先取整再归一到 0..359
  return r < 0 ? r + 360 : r;
};
/** 绕 Z 轴 180°：四元数左乘 (0,0,1,0) */
const qy180 = (q) => ({ x: -q.y, y: q.x, z: q.w, w: -q.z });
const withYaw = (deg) => ({ x: 0, y: 0, z: Math.sin((deg * Math.PI) / 360), w: Math.cos((deg * Math.PI) / 360) });

// ---- 6. 装箱：pinned 原位；发电机塞进本层空位；其余块按生产深度成排
const deltaOf = new Map(); // 顶级 actor → {dx,dy,dz}
const report = [];
const boxes = []; // 本层已占的净空盒
const fits = (x, y, b, rect) =>
  x >= rect.minX && x + b.w <= rect.maxX && y >= rect.minY && y + b.d <= rect.maxY &&
  boxes.every((o) => Math.max(Math.max(o.x0 - (x + b.w), x - o.x1), Math.max(o.y0 - (y + b.d), y - o.y1)) >= GAP_X);
const settle = (b, x, y, z, dz = null) => {
  b.newMinX = x;
  b.newMinY = y;
  b.delta = {
    dx: Math.round(x - b.minX),
    dy: Math.round(y - b.minY),
    dz: dz ?? Math.round(z - srcFloorOf(b.minActorZ)),
  };
  if (b.rot) {
    // 小蓝图整块绕自己的中心原地转 180°：块内相对位置不变，地基/带子/管道跟着一起转
    b.delta.rot = 180;
    b.delta.cx = (b.minX + b.maxX) / 2;
    b.delta.cy = (b.minY + b.maxY) / 2;
  }
  for (const o of b.list) deltaOf.set(rootOf(o.instanceName), b.delta);
};

// ---- 6b. 地基：删掉 80.5 m（由降下来的加速器层地基顶替）和 176.5 m 两层，加速器层地基整层下移
const keptFloor = (z) => z === deckB || (z >= deckA && z <= deckA + 1000);
const dropTiles = tiles.filter((t) => !keptFloor(Math.round(t.transform.translation.z)));
const dropTileRoots = new Set(dropTiles.map((t) => rootOf(t.instanceName)));
objs = objs.filter((o) => !dropTileRoots.has(rootOf(o.instanceName)));
upper = objs.filter((o) => !bottom.has(o.instanceName));
tiles = tilesOf(upper);
let shiftedTiles = 0;
for (const t of tiles) {
  if (Math.round(t.transform.translation.z) < deckA) continue;
  deltaOf.set(rootOf(t.instanceName), { dx: 0, dy: 0, dz: DZ_A });
  shiftedTiles++;
}

for (const b of pinned) {
  settle(b, b.minX, b.minY, deckA2, DZ_A);
  b.rect = rectA;
  boxes.push({ x0: b.minX, x1: b.maxX, y0: b.minY, y1: b.maxY });
}
// 发电机：加速器层按横向条带切出空位，从下往上、从左往右填（四周留足布线余量）
const obs = boxes.map((o) => ({ ...o }));
const bandY = [...new Set([rectA.minY, rectA.maxY, ...obs.flatMap((o) => [o.y0, o.y1])])].sort((a, b) => a - b);
const slots = [];
const near = (a, b) => Math.abs(a - b) < 1;
for (let i = 0; i < bandY.length - 1; i++) {
  const y0 = bandY[i];
  const y1 = bandY[i + 1];
  const spans = obs.filter((o) => o.y0 < y1 && o.y1 > y0).sort((a, b) => a.x0 - b.x0);
  const add = (x0, x1) => {
    if (x1 <= x0) return;
    // 上下两侧各有障碍时才退让：同一侧无障碍就不必留缝
    const top = obs.some((o) => near(o.y0, y1) && o.x0 < x1 && o.x1 > x0) ? GAP_X : 0;
    const bot = obs.some((o) => near(o.y1, y0) && o.x0 < x1 && o.x1 > x0) ? GAP_X : 0;
    slots.push({ x0: x0 + (x0 > rectA.minX ? GAP_X : 0), x1: x1 - (x1 < rectA.maxX ? GAP_X : 0), y0: y0 + bot, y1: y1 - top });
  };
  let x = rectA.minX;
  for (const o of spans) {
    add(x, o.x0);
    x = Math.max(x, o.x1);
  }
  add(x, rectA.maxX);
}
slots.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
const genRows = [];
for (const b of [...gens].sort((a, b) => b.depth - a.depth || a.minX - b.minX)) {
  let hit = null;
  for (const s of slots) {
    for (let x = s.x0; x + b.w <= s.x1 + 20; x += 100) {
      // 净空盒坐标带 1 cm 级噪声，条带高度按 20 cm 容差放行；真正的间距由 fits() 保证
      if (s.y0 + b.d <= s.y1 + 20 && fits(x, s.y0, b, rectA)) {
        hit = { x, y: s.y0 };
        break;
      }
    }
    if (hit) break;
  }
  if (!hit) throw new Error(`加速器层放不下 ${b.title}`);
  settle(b, hit.x, hit.y, deckA2);
  b.rect = rectA;
  boxes.push({ x0: hit.x, x1: hit.x + b.w, y0: hit.y, y1: hit.y + b.d });
  genRows.push(b);
}
// 其余块：严格按生产深度排（原料→成品），一排只放 --perRow 块，排不下才另起一排。
// 用户要求每排别塞太满：先按 perRow 少放，装不进 200 m 再逐步加块/排。
const maxW = rectB.maxX - rectB.minX;
const depthBudget = rectB.maxY - rectB.minY;
const ordered = [...others].sort((a, b) => a.depth - b.depth || b.d - a.d || a.minX - b.minX);
const packRows = (cap) => {
  const rs = [];
  for (const b of ordered) {
    const row = rs.at(-1);
    if (!row || row.items.length >= cap || row.used + b.w > maxW) {
      rs.push({ items: [b], h: b.d, used: b.w + GAP_X });
    } else {
      row.items.push(b);
      row.used += b.w + GAP_X;
      row.h = Math.max(row.h, b.d);
    }
  }
  return rs;
};
const measure = (rs) => ({
  w: Math.max(...rs.map((r) => r.items.reduce((n, b) => n + b.w, 0) + GAP_X * (r.items.length - 1))),
  h: rs.reduce((n, r) => n + r.h + GAP_Y, 0) - GAP_Y,
});
let rows = packRows(Number(argOf('perRow', '6')));
while (measure(rows).h > depthBudget && rows.length > 1 && rows.some((r) => r.items.length > 1)) {
  rows = packRows(Math.max(...rows.map((r) => r.items.length)) + 1);
}
let y = rectB.minY;
let usedW = 0;
for (const r of rows) {
  let x = rectB.minX;
  for (const b of r.items) {
    // 每行下对齐：块占据 [y+h-d, y+h]，行底齐平，跨块的传送带/道路在行底成一条线
    settle(b, x, y + r.h - b.d, deckB);
    b.rect = rectB;
    x += b.w + GAP_X;
  }
  usedW = Math.max(usedW, r.items.reduce((n, b) => n + b.w, 0) + GAP_X * (r.items.length - 1));
  y += r.h + GAP_Y;
}
const usedH = y - rectB.minY - GAP_Y;
const genRowMap = new Map();
for (const b of [...genRows].sort((a, b) => a.newMinY - b.newMinY || a.newMinX - b.newMinX)) {
  const k = Math.round(b.newMinY);
  if (!genRowMap.has(k)) genRowMap.set(k, { items: [] });
  genRowMap.get(k).items.push(b);
}
report.push({ f: 0, z: deckA2, rect: rectA, pinned, list: [...pinned, ...genRows], rows: [...genRowMap.values()], usedW: 0, usedH: 0 });
report.push({ f: 1, z: deckB, rect: rectB, pinned: [], list: others, rows, usedW, usedH });
console.log(
  `层 ${(deckA2 / 100).toFixed(1)} m（加速器层，从 ${(deckA / 100).toFixed(1)} m 整层降下 ${(-DZ_A / 100).toFixed(1)} m：原位 ${pinned.length} 块 ＋ 搬入发电机 ${genRows.length} 台）`,
);
console.log(
  `层 ${(deckB / 100).toFixed(1)} m: ${others.length} 块 ${others.reduce((n, b) => n + b.machines.length, 0)} 台，${rows.length} 排，占用 ${(usedW / 100).toFixed(0)} × ${(usedH / 100).toFixed(0)} m / 可用 ${((rectB.maxX - rectB.minX) / 100).toFixed(0)} × ${((rectB.maxY - rectB.minY) / 100).toFixed(0)} m，块面积和 ${(others.reduce((n, b) => n + b.w * b.d, 0) / 10000).toFixed(0)} m²`,
);
if (usedW > rectB.maxX - rectB.minX || usedH > rectB.maxY - rectB.minY) console.warn(`  注意：机器层装不下了`);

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
// 散件里只要有一个贴在加速器层（含 134.5 m 子层）上、且离那种块 4 m 内，整组跟那块走：
// 这些散件是按引用连成组的，组中心可能落在别的块上，靠“最近块中心”会把它们拽走。
// 只比 x/y 会把 80.5 m、176.5 m 两层的电线杆错认成 128.5 m 层的东西，所以这里必须连高度一起看。
const inDeckA = (z) => z >= deckA - 400 && z <= deckA + 2000;
const touchingPinned = (list) => {
  let best = null;
  let bestD = Infinity;
  for (const o of list) {
    if (!o.transform) continue;
    const p = o.transform.translation;
    if (!inDeckA(p.z)) continue;
    for (const b of pinned) {
      const d = Math.hypot(Math.max(b.minX - p.x, 0, p.x - b.maxX), Math.max(b.minY - p.y, 0, p.y - b.maxY));
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
  }
  return bestD <= 400 ? best : null;
};
for (const [, list] of looseGroups) {
  const pts = list.filter((o) => o.transform).map((o) => o.transform.translation);
  const cx = pts.length ? pts.reduce((n, p) => n + p.x, 0) / pts.length : 0;
  const cy = pts.length ? pts.reduce((n, p) => n + p.y, 0) / pts.length : 0;
  const cz = pts.length ? pts.reduce((n, p) => n + p.z, 0) / pts.length : 0;
  const ext = list.flatMap(pointsOf);
  let best = touchingPinned(list);
  let bestD = Infinity;
  // 就近找块：先只在同一层地基上的块里挑，避免 176.5 m 层的散件被判给 40.5 m 层的块、留在半空中
  let pool = blocks;
  if (!best) {
    const fz = srcFloorOf(cz);
    const sameFloor = blocks.filter((b) => srcFloorOf(b.minActorZ) === fz);
    if (sameFloor.length) pool = sameFloor;
  }
  for (const b of best ? [] : pool) {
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
  // 加速器层整层下移：散件跟块走完全一样的位移，绝不为了套进地基框而挪动穿层口/电线杆
  if (d.dx === 0 && d.dy === 0) {
    for (const o of list) deltaOf.set(rootOf(o.instanceName), { ...d });
    continue;
  }
  // 电线/电线杆/标牌可能离块几百米，跟着块搬会拱出本层地基范围；整组平移回来，不拆散连线
  const rect = best.rect;
  const xs0 = Math.min(...ext.map((p) => p[0]));
  const xs1 = Math.max(...ext.map((p) => p[0]));
  const ys0 = Math.min(...ext.map((p) => p[1]));
  const ys1 = Math.max(...ext.map((p) => p[1]));
  let { dx, dy, dz } = d.set ? { dx: 0, dy: 0, dz: 0 } : d;
  // 跟着整块转 180° 的散件：绕块中心一起转，不再拉伸回地基框（旋转后外框不变，夹取会把它们拉歪）
  if (pts.length && !d.rot) {
    if (xs0 + dx < rect.minX) dx = rect.minX - xs0;
    if (xs1 + dx > rect.maxX) dx = rect.maxX - xs1;
    if (ys0 + dy < rect.minY) dy = rect.minY - ys0;
    if (ys1 + dy > rect.maxY) dy = rect.maxY - ys1;
  }
  const out = d.rot ? { dx, dy, dz, rot: d.rot, cx: d.cx, cy: d.cy } : { dx, dy, dz };
  for (const o of list) deltaOf.set(rootOf(o.instanceName), out);
}

// ---- 10. 平移：所有上层对象按它所属顶级 actor 的位移整体搬；第二层的块绕自身中心原地转 180°
/** 带子/管道的样条点与切线是相对 actor 平移的世界偏移，转向时要跟着反号 */
const flipOffsets = (o) => {
  for (const v of o.properties?.mSplineData?.values ?? []) {
    for (const p of Object.values(v.properties ?? {})) {
      const val = p?.value;
      if (val && typeof val.x === 'number' && typeof val.y === 'number') {
        val.x = -val.x;
        val.y = -val.y;
      }
    }
  }
};
const before = new Map(objs.map((o) => [o.instanceName, [...(o.transform ? [o.transform.translation.x, o.transform.translation.y, o.transform.translation.z] : [])]]));
const yawBefore = new Map(objs.filter((o) => o.transform?.rotation).map((o) => [o.instanceName, yawDeg(o.transform.rotation)]));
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
  if (d.rot) {
    t.x = 2 * d.cx - t.x;
    t.y = 2 * d.cy - t.y;
    if (o.transform.rotation) o.transform.rotation = qy180(o.transform.rotation);
    flipOffsets(o);
  }
  t.x += d.dx;
  t.y += d.dy;
  t.z += d.dz;
}

// ---- 10b. 核电站：7 台统一成第一排第三台那台的朝向（加速器保持源朝向，跟地基对齐）
const genActors = objs.filter((o) => !o.parentEntityName && cls(o) === 'Build_GeneratorNuclear_C');
const byYX = [...genActors].sort(
  (a, b) => a.transform.translation.y - b.transform.translation.y || a.transform.translation.x - b.transform.translation.x,
);
const firstRow = byYX.filter((g) => Math.abs(g.transform.translation.y - byYX[0].transform.translation.y) <= 100);
const genRef = firstRow.length >= 3 ? firstRow[2] : byYX[2];
const genYaw = yawDeg(genRef.transform.rotation);
for (const g of genActors) g.transform.rotation = withYaw(genYaw);
const rotatedN = others.filter((b) => b.rot).length;
console.log(
  `第二层 ${rotatedN} 个小蓝图整块原地转 180°，${others.length - rotatedN} 个模板制造器块只平移不转；核电站 ${genActors.length} 台统一 yaw=${genYaw}°（参照 ${genRef.instanceName.split('.').pop()} @(${Math.round(genRef.transform.translation.x)},${Math.round(genRef.transform.translation.y)}）` +
    `，第一排 ${firstRow.length} 台`,
);

// ---- 10c. 核电站燃料仓预装 5 根铀燃料棒（燃料仓第 0 格，第 1 格是水）
const FUEL_ROD = '/Game/FactoryGame/Resource/Parts/NuclearFuelRod/Desc_NuclearFuelRod.Desc_NuclearFuelRod_C';
const FUEL_COUNT = 5;
for (const g of genActors) {
  const inv = objs.find((o) => o.instanceName === g.properties.mFuelInventory?.value?.pathName);
  const rod = inv?.properties?.mInventoryStacks?.values?.[0];
  if (!rod) throw new Error(`${g.instanceName} 找不到燃料仓第 0 格`);
  rod.properties.Item.value.itemReference.pathName = FUEL_ROD;
  rod.properties.NumItems.value = FUEL_COUNT;
}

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
// 地基：机器层那层原地不动，加速器层整层只降 DZ_A，80.5 / 176.5 两层已删除
let badTiles = 0;
for (const t of tiles) {
  const b = backByName.get(t.instanceName);
  const src = before.get(t.instanceName);
  if (!b || !src?.length) {
    badTiles++;
    continue;
  }
  const dz = src[2] >= deckA ? DZ_A : 0;
  if (
    Math.abs(b.transform.translation.x - src[0]) > 1 ||
    Math.abs(b.transform.translation.y - src[1]) > 1 ||
    Math.abs(b.transform.translation.z - (src[2] + dz)) > 1
  )
    badTiles++;
}
if (badTiles) problems.push(`地基有 ${badTiles} 块位移不对`);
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
    const want = d.rot
      ? { x: 2 * d.cx - src[0] + d.dx, y: 2 * d.cy - src[1] + d.dy, z: src[2] + d.dz }
      : d.set ?? { x: src[0] + d.dx, y: src[1] + d.dy, z: src[2] + d.dz };
    // 坐标在文件里是 float32，回读会有 1e-3 cm 级量化误差，超过 1 cm 才算真坏
    const dev = Math.max(Math.abs(b.transform.translation.x - want.x), Math.abs(b.transform.translation.y - want.y), Math.abs(b.transform.translation.z - want.z));
    maxDev = Math.max(maxDev, dev);
    if (dev > 1) relBroken++;
  }
}
if (relBroken) problems.push(`块内相对位置被改坏 ${relBroken} 处`);
// 加速器层整层只许降 DZ_A（地基、穿层口、电线杆都靠它对齐）
for (const b of pinned) if (b.delta.dx || b.delta.dy || b.delta.dz !== DZ_A) problems.push(`${b.title} 没跟着整层下移`);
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
const bottomTileCount = backTiles.filter((o) => bottom.has(o.instanceName)).length;
if (backTiles.length !== bottomTileCount + tiles.length) problems.push(`地砖数不符: ${backTiles.length} ≠ ${bottomTileCount + tiles.length}`);
// 指示牌清空；80.5 m 与 176.5 m 两层地基不再存在
const signLeft = back.objects.filter((o) => cls(o).startsWith('Build_StandaloneWidgetSign'));
if (signLeft.length) problems.push(`还有 ${signLeft.length} 个指示牌`);
const backTileZ = new Set(backTiles.map((o) => Math.round(o.transform.translation.z)));
const accelTileCount = tiles.filter((t) => Math.round(before.get(t.instanceName)[2]) === deckA).length;
const tilesOnA2 = backTiles.filter((o) => Math.round(o.transform.translation.z) === deckA2).length;
if (tilesOnA2 !== accelTileCount) problems.push(`${(deckA2 / 100).toFixed(1)} m 层地砖 ${tilesOnA2} 块，应为搬下来的 ${accelTileCount} 块`);
for (const z of upperTileZ.filter((x) => x > deckA + 1000)) if (backTileZ.has(z)) problems.push(`顶层地基 ${(z / 100).toFixed(1)} m 没删掉`);
// 第二层小蓝图整块转向：块里每个对象（机器/带子/管道/分流器）朝向都该 +180°
let badTurn = 0;
const turnedRoots = new Set([...deltaOf].filter(([, d]) => d.rot).map(([root]) => root));
for (const o of back.objects) {
  if (!o.transform?.rotation || !turnedRoots.has(rootOf(o.instanceName))) continue;
  const want = ((yawBefore.get(o.instanceName) ?? 0) + 180) % 360;
  if (yawDeg(o.transform.rotation) !== want) badTurn++;
}
if (badTurn) problems.push(`${badTurn} 个第二层对象朝向不是源图 +180°`);
const accelActors = pinned.flatMap((b) => b.machines).filter((m) => cls(m) === 'Build_HadronCollider_C');
let accelMoved = 0;
for (const m of accelActors) {
  const o = backByName.get(m.instanceName);
  if (!o || yawDeg(o.transform.rotation) !== (yawBefore.get(m.instanceName) ?? 0)) accelMoved++;
}
if (accelMoved) problems.push(`${accelMoved} 台粒子加速器朝向被改动（会跟地基错位）`);
// 第二层以外的对象（加速器层、地基、散件）朝向一律不许变；核电站统一朝向是要求内的例外
const genSet = new Set(genActors.map((g) => g.instanceName));
let othersTurned = 0;
for (const o of back.objects) {
  if (!o.transform?.rotation || turnedRoots.has(rootOf(o.instanceName)) || genSet.has(o.instanceName)) continue;
  if (yawBefore.get(o.instanceName) === undefined) continue;
  if (yawDeg(o.transform.rotation) !== yawBefore.get(o.instanceName)) othersTurned++;
}
if (othersTurned) problems.push(`第二层以外有 ${othersTurned} 个对象朝向被改动`);
const backGens = back.objects.filter((o) => !o.parentEntityName && cls(o) === 'Build_GeneratorNuclear_C');
if (backGens.length !== genActors.length) problems.push(`核电站数不符: ${backGens.length} ≠ ${genActors.length}`);
const genYaws = new Set(backGens.map((o) => yawDeg(o.transform.rotation)));
if (genYaws.size !== 1) problems.push(`核电站朝向不一致: ${[...genYaws].join(' / ')}`);
let badFuel = 0;
for (const g of backGens) {
  const inv = backByName.get(g.properties.mFuelInventory?.value?.pathName);
  const rod = inv?.properties?.mInventoryStacks?.values?.[0];
  if (rod?.properties?.Item?.value?.itemReference?.pathName !== FUEL_ROD) badFuel++;
  else if (rod.properties.NumItems?.value !== FUEL_COUNT) badFuel++;
}
if (badFuel) problems.push(`${badFuel} 台核电站燃料仓没装 ${FUEL_COUNT} 根铀燃料棒`);

// ---- 13. 布局清单
const lines = [];
const bArea = (l) => l.reduce((n, b) => n + b.w * b.d, 0);
for (const r of report) {
  lines.push(
    `\n=== 第 ${r.f + 1} 层（z=${(r.z / 100).toFixed(1)} m，地基 ${((r.rect.maxX - r.rect.minX) / 100).toFixed(0)} × ${((r.rect.maxY - r.rect.minY) / 100).toFixed(0)} m） ${r.list.length} 块 ${r.list.reduce((n, b) => n + b.machines.length, 0)} 台 ===`,
  );
  for (const b of r.pinned) lines.push(`  原位     ${b.title.padEnd(34)} 99  ${(b.w / 100).toFixed(0)}×${(b.d / 100).toFixed(0)} m`);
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
  `上层块 ${blocks.length} 个 / 机器 ${machines} 台 / 地砖 ${tiles.length} 块（上两层），压成 2 层`,
  `加速器层 ${((rectA.maxX - rectA.minX) / 100).toFixed(0)} × ${((rectA.maxY - rectA.minY) / 100).toFixed(0)} m，z ${(deckA / 100).toFixed(1)} → ${(deckA2 / 100).toFixed(1)} m（原位 ${pinned.length} 块 ＋ 发电机 ${gens.length} 台，地砖下移 ${shiftedTiles} 块）`,
  `机器层 ${((rectB.maxX - rectB.minX) / 100).toFixed(0)} × ${((rectB.maxY - rectB.minY) / 100).toFixed(0)} m，${others.length} 块，块面积和 ${(bArea(others) / 10000).toFixed(0)} m²，填充率 ${((bArea(others) / ((rectB.maxX - rectB.minX) * (rectB.maxY - rectB.minY))) * 100).toFixed(0)}%`,
  `删除地砖 ${dropTiles.length} 块（${(deckA2 / 100).toFixed(0)} m 层 ${dropTiles.filter((t) => Math.round(t.transform.translation.z) === deckA2).length} ＋ 顶层 ${dropTiles.filter((t) => Math.round(t.transform.translation.z) > deckA + 1000).length}），删除指示牌 ${signRoots.size} 个`,
  `第二层 ${rotatedN} 个小蓝图整块原地转 180°（机器＋块内带子/管道一起转，地基不动），${others.length - rotatedN} 个模板制造器块只平移不转；按生产深度 ${rows.length} 排；核电站 ${genActors.length} 台统一 yaw=${genYaw}°，每台燃料仓 ${FUEL_COUNT} 根铀燃料棒`,
  `散件跟随 ${attached} 个（电线/电线杆/穿层口），未归属 ${detachedGroups} 组`,
  ...swapNote,
  `蓝图尺寸 ${Math.round((bounds.maxX - bounds.minX) / 100)} × ${Math.round((bounds.maxY - bounds.minY) / 100)} m`,
  ...lines,
].join('\n');
fs.writeFileSync(`tmp/gen/${name}-layout.txt`, text);
console.log(text.split('\n').slice(0, 7).join('\n'));
if (problems.length) {
  console.error(`\n自检失败 ${problems.length} 条:\n  ${problems.slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log(`\n自检通过：${back.objects.length} 对象，${machines} 台机器，地砖 ${backTiles.length}，底层未动，悬空引用 0`);
console.log(`块间最小净距: ${floorGaps.map((g, i) => `第${i + 1}层 ${(g / 100).toFixed(1)} m`).join(' / ')}（行内 ${GAP_X / 100} m、行间 ${GAP_Y / 100} m）`);
console.log(`产物: ${out}`);
