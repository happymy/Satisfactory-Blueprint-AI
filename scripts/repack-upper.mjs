// 把一张已布线的多层蓝图重排：底层原样保留，其余层只留机器、按 CSV 顺序重排、重铺地基，布线全删。
//
// 用法: node scripts/repack-upper.mjs <源.sbp> <CSV> [--name repack-upper] [--width 0]
// 产物: tmp/gen/<name>.sbp / .sbpcfg，+ tmp/gen/<name>-layout.txt（行号/组号/产品清单）
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { assemble, write } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';

const argOf = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const src = process.argv[2];
const csvFile = process.argv[3];
if (!src || !csvFile) {
  console.error('用法: node scripts/repack-upper.mjs <源.sbp> <CSV> [--name repack-upper] [--width 0]');
  process.exit(1);
}
const name = argOf('name', 'repack-upper');
const fixedWidth = Math.round(Number(argOf('width', '0')) * 100);

const PREFIX = 'Persistent_Level:PersistentLevel.';
const FLOOR_CM = 4000; // 一层 40 m
const GAP_X = 400; // 同一产品行内两台之间 4 m
const GAP_Y = 800; // 行与行之间 8 m
const TOP_LIMIT = 4000; // z 小于 40 m 的对象算底层，原样保留

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const bp = Parser.ParseBlueprintFiles('src', toAB(fs.readFileSync(src)), toAB(fs.readFileSync(src.replace(/\.sbp$/i, '.sbpcfg'))), { throwErrors: true });
const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));

const cls = (o) => (o.typePath ?? '').split('.').pop();
const machineClasses = new Map(
  Object.entries(game.machines).filter(([, m]) => m.buildPath).map(([slug, m]) => [m.buildPath.split('.').pop(), slug]),
);
const clearanceOf = new Map(Object.values(game.machines).filter((m) => m.clearance).map((m) => [m.buildPath, m.clearance]));
const recipeByPath = new Map(Object.entries(game.recipes).filter(([, r]) => r.path).map(([item, r]) => [r.path, { item, ...r }]));
const csvIdx = new Map(csv.steps.map((s, i) => [s.recipe, i]));

// ---- 1. 判定保留：底层全部保留，上层只保留机器（连同它的组件）
const children = new Map();
for (const o of bp.objects) {
  if (!o.parentEntityName) continue;
  if (!children.has(o.parentEntityName)) children.set(o.parentEntityName, []);
  children.get(o.parentEntityName).push(o);
}
/** 顶层的最高点：升降机看 mTopTransform，带子/管道看样条点（都是相对 actor 的局部坐标） */
function topZ(o) {
  const t = o.transform?.translation;
  if (!t) return 0;
  let z = t.z;
  const liftTop = o.properties?.mTopTransform?.value?.properties?.Translation?.value?.z;
  if (typeof liftTop === 'number') z = Math.max(z, t.z + liftTop);
  for (const v of o.properties?.mSplineData?.values ?? []) {
    const l = v.properties?.Location?.value;
    if (l) z = Math.max(z, t.z + l.z);
  }
  return z;
}

const keptTop = bp.objects.filter((o) => !o.parentEntityName && (topZ(o) < TOP_LIMIT || machineClasses.has(cls(o))));
const kept = new Set(keptTop.map((o) => o.instanceName));
const queue = [...keptTop];
while (queue.length) {
  for (const c of children.get(queue.pop().instanceName) ?? []) {
    if (kept.has(c.instanceName)) continue;
    kept.add(c.instanceName);
    queue.push(c);
  }
}
const keptObjects = bp.objects.filter((o) => kept.has(o.instanceName));
const removed = bp.objects.filter((o) => !kept.has(o.instanceName));

// ---- 2. 清掉指向已删对象的引用（管口/电线/带子）；未连接的端口在文件里就是没有这个属性
const isDangling = (v) =>
  typeof v?.pathName === 'string' &&
  v.pathName.startsWith(PREFIX) &&
  !kept.has(PREFIX + v.pathName.slice(PREFIX.length).split('.')[0]);
const deepClean = (node) => {
  if (!node || typeof node !== 'object') return;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (isDangling(v)) delete node[k];
    else if (Array.isArray(v)) {
      const rest = v.filter((x) => !isDangling(x));
      if (!rest.length) delete node[k];
      else {
        node[k] = rest;
        rest.forEach(deepClean);
      }
    } else deepClean(v);
  }
};
let clearedRefs = 0;
for (const o of keptObjects) {
  for (const k of Object.keys(o.properties ?? {})) {
    const p = o.properties[k];
    if (!p || typeof p !== 'object') continue;
    if (isDangling(p.value)) {
      delete o.properties[k];
      clearedRefs++;
      continue;
    }
    if (Array.isArray(p.values)) {
      const rest = p.values.filter((v) => !isDangling(v));
      if (rest.length !== p.values.length) clearedRefs += p.values.length - rest.length;
      if (!rest.length) {
        delete o.properties[k];
        continue;
      }
      p.values = rest;
      rest.forEach(deepClean);
      continue;
    }
    deepClean(p.value);
  }
  if (o.specialProperties) deepClean(o.specialProperties);
}

// 结构体数组的 tag 必须完整：新版存档解析出来没有 structTag，按 schema 的旧版 header 写回会崩
// （同 scripts/extract-sign.mjs 的处理；binarySize 由游戏按内容重算）
for (const o of keptObjects) {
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

// ByteProperty 要带枚举名、老背包条目要转成新版空状态（同 gen-flat / extract-sign 的处理）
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
for (const o of keptObjects) {
  normalizeByte(o.properties);
  normalizeItemState(o.properties);
  normalizeItemState(o.specialProperties);
}

// ---- 3. 上层机器按 CSV 顺序重排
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
/** 机器世界轴对齐占地盒（净空盒按机器自身朝向转一遍） */
function boxOf(m) {
  const t = m.transform.translation;
  const c = clearanceOf.get(m.typePath);
  if (!c) return { w: 800, d: 800, ox: 400, oy: 400, localMinX: -400, localMinY: -400 };
  const pts = [[c.min.x, c.min.y], [c.max.x, c.min.y], [c.min.x, c.max.y], [c.max.x, c.max.y]].map(([x, y]) =>
    rotXY(m.transform.rotation, x * 100, y * 100),
  );
  const minX = Math.min(...pts.map((p) => p.x));
  const maxX = Math.max(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y));
  const maxY = Math.max(...pts.map((p) => p.y));
  return { w: maxX - minX, d: maxY - minY, ox: -minX, oy: -minY, localMinX: minX, localMinY: minY };
}

let serialNo = 900000;
const serial = () => serialNo++;
const floors = new Map();
for (const m of keptObjects) {
  if (!m.transform || !machineClasses.has(cls(m))) continue;
  const z = Math.round(m.transform.translation.z);
  if (z < TOP_LIMIT) continue; // 底层不动
  if (!floors.has(z)) floors.set(z, []);
  const rp = m.properties?.mCurrentRecipe?.value?.pathName;
  const rec = rp ? recipeByPath.get(rp) : null;
  const item = rec?.item ?? '(发电机)';
  floors.set(z, [...(floors.get(z) ?? []), { actor: m, item, key: rec?.item ?? `~${machineClasses.get(cls(m))}`, order: rec ? (csvIdx.get(rec.item) ?? 900) : 901, clock: m.properties?.mPendingPotential?.value ?? 1, box: boxOf(m), oldX: m.transform.translation.x, oldY: m.transform.translation.y }]);
}

const report = [];
const entries = [];
// 保留但既不是机器也不是零件的对象（底层带子/管道/地基/标牌）整体算一组
const machinesInKept = new Set(
  keptObjects.filter((o) => o.transform && machineClasses.has(cls(o))).map((o) => o.instanceName),
);
const machineHeadOf = new Map();
for (const o of keptObjects) {
  const head = PREFIX + o.instanceName.slice(PREFIX.length).split('.')[0];
  machineHeadOf.set(o.instanceName, head);
}
const byHead = new Map();
for (const o of keptObjects) {
  const head = machineHeadOf.get(o.instanceName);
  if (!byHead.has(head)) byHead.set(head, []);
  byHead.get(head).push(o);
}

function rowsOf(list, maxW) {
  const groups = [];
  for (const m of list) {
    const last = groups.at(-1);
    if (last && last.key === m.key) last.items.push(m);
    else groups.push({ key: m.key, items: [m] });
  }
  const rows = [];
  for (const g of groups) {
    // 同一产品连成一排；排超过宽度上限就均分成几条（避免 4+1 这种尾巴），组号继续往下数
    const wide = Math.max(...g.items.map((i) => i.box.w));
    const per = Math.max(1, Math.floor((maxW + GAP_X) / (wide + GAP_X)));
    const size = Math.ceil(g.items.length / Math.ceil(g.items.length / per));
    for (let i = 0; i < g.items.length; i += size) {
      const items = g.items.slice(i, i + size);
      rows.push({
        key: g.key,
        items,
        w: items.reduce((n, x) => n + x.box.w, 0) + GAP_X * (items.length - 1),
        d: Math.max(...items.map((x) => x.box.d)),
      });
    }
  }
  return rows;
}
function packFloor(list, maxW) {
  const shelves = [];
  for (const r of rowsOf(list, maxW)) {
    const s = shelves.at(-1);
    if (s && s.w + GAP_Y + r.w <= maxW) {
      s.rows.push(r);
      s.w += GAP_Y + r.w;
      s.d = Math.max(s.d, r.d);
    } else shelves.push({ rows: [r], w: r.w, d: r.d });
  }
  return { shelves, w: Math.max(...shelves.map((s) => s.w)), d: shelves.reduce((n, s) => n + s.d, 0) + GAP_Y * (shelves.length - 1) };
}

for (const z of [...floors.keys()].sort((a, b) => a - b)) {
  const list = floors.get(z).sort((a, b) => a.order - b.order || a.oldX - b.oldX);
  const oldBox = {
    minX: Math.min(...list.map((m) => m.oldX + m.box.localMinX)),
    maxX: Math.max(...list.map((m) => m.oldX + m.box.localMinX + m.box.w)),
    minY: Math.min(...list.map((m) => m.oldY + m.box.localMinY)),
    maxY: Math.max(...list.map((m) => m.oldY + m.box.localMinY + m.box.d)),
  };

  // 每层宽度上限（默认 160 m，蓝图长宽是全局的，各层都控制在这个宽度内整张图才不至于被撑长）
  const pack = packFloor(list, fixedWidth || 16000);
  const width = fixedWidth || 16000;

  let y = 0;
  for (const s of pack.shelves) {
    let x = 0;
    for (const r of s.rows) {
      let cx = x;
      for (const m of r.items) {
        m.newX = cx + m.box.ox;
        m.newY = y + m.box.oy;
        cx += m.box.w + GAP_X;
      }
      x += r.w + GAP_Y;
    }
    y += s.d + GAP_Y;
  }
  const newBox = {
    minX: Math.min(...list.map((m) => m.newX + m.box.localMinX)),
    maxX: Math.max(...list.map((m) => m.newX + m.box.localMinX + m.box.w)),
    minY: Math.min(...list.map((m) => m.newY + m.box.localMinY)),
    maxY: Math.max(...list.map((m) => m.newY + m.box.localMinY + m.box.d)),
  };
  // 整层挪到原点居中
  const dx = -Math.round((newBox.minX + newBox.maxX) / 2);
  const dy = -Math.round((newBox.minY + newBox.maxY) / 2);
  for (const m of list) {
    const t = m.actor.transform.translation;
    t.x = Math.round(m.newX + dx);
    t.y = Math.round(m.newY + dy);
    t.z = Math.round(t.z);
    for (const c of children.get(m.actor.instanceName) ?? []) {
      if (!c.transform) continue;
      c.transform.translation.x = Math.round(c.transform.translation.x + (m.newX + dx - m.oldX));
      c.transform.translation.y = Math.round(c.transform.translation.y + (m.newY + dy - m.oldY));
    }
  }

  const rect = { minX: newBox.minX + dx, minY: newBox.minY + dy, maxX: newBox.maxX + dx, maxY: newBox.maxY + dy };
  const floor = addFloor(schema, { bounds: rect, base: z, serial });
  report.push({ z, list, rect, pack, oldBox, width, tiles: floor.stats.tiles });
  entries.push(...floor.tiles.map((t) => ({ objects: t.objects })));
  console.log(
    `层 ${(z / 100).toFixed(0)} m: ${list.length} 台，行 ${pack.shelves.reduce((n, s) => n + s.rows.length, 0)} 条，` +
      `宽 ${(rect.maxX - rect.minX) / 100} × 深 ${(rect.maxY - rect.minY) / 100} m（原 ${(oldBox.maxX - oldBox.minX) / 100} × ${(oldBox.maxY - oldBox.minY) / 100} m），地砖 ${floor.stats.tiles}`,
  );
}

// ---- 4. 组装：每台机器一组（连同组件），其余保留对象算一组
for (const [head, objs] of byHead) {
  const slug = machinesInKept.has(head) ? machineClasses.get(cls(objs[0])) : undefined;
  entries.push({ slug, objects: objs });
}
const bounds = (() => {
  const pts = keptObjects.filter((o) => o.transform).map((o) => o.transform.translation);
  for (const e of entries) for (const o of e.objects) if (o.transform && !kept.has(o.instanceName)) pts.push(o.transform.translation);
  const minX = Math.min(...pts.map((p) => p.x)) - 400;
  const maxX = Math.max(...pts.map((p) => p.x)) + 400;
  const minY = Math.min(...pts.map((p) => p.y)) - 400;
  const maxY = Math.max(...pts.map((p) => p.y)) + 400;
  const maxZ = Math.max(...pts.map((p) => p.z));
  return { minX, minY, maxX, maxY, maxZ };
})();
const blueprint = assemble(schema, game, entries, { bounds, z: Math.ceil(bounds.maxZ / 800) + 2 });
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/i, '.sbpcfg'), cfg);

// ---- 5. 自检：对象数、悬空引用、机器配方/时钟、地砖数量
const back = Parser.ParseBlueprintFiles(name, toAB(sbp), toAB(cfg), { throwErrors: true });
const backNames = new Set(back.objects.map((o) => o.instanceName));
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
const dangling = [...refs].filter((r) => !backNames.has(PREFIX + r.slice(PREFIX.length).split('.')[0]));
const before = new Map(keptObjects.filter((o) => o.transform && machineClasses.has(cls(o))).map((o) => [o.instanceName, o]));
const problems = [];
if (back.objects.length !== blueprint.objects.length) problems.push(`对象数不符: ${blueprint.objects.length} → ${back.objects.length}`);
if (dangling.length) problems.push(`悬空引用 ${dangling.length}: ${dangling.slice(0, 3).join(', ')}`);
let machines = 0;
for (const o of back.objects) {
  if (!o.transform || !machineClasses.has(cls(o))) continue;
  machines++;
  const b = before.get(o.instanceName);
  if (!b) {
    problems.push(`${o.instanceName.split('.').pop()} 回读多出机器`);
    continue;
  }
  const rp = b.properties?.mCurrentRecipe?.value?.pathName ?? null;
  if ((o.properties?.mCurrentRecipe?.value?.pathName ?? null) !== rp) problems.push(`${o.instanceName.split('.').pop()} 配方变了`);
  const c0 = b.properties?.mPendingPotential?.value ?? 1;
  const c1 = o.properties?.mPendingPotential?.value ?? 1;
  if (Math.abs(c0 - c1) > 1e-5) problems.push(`${o.instanceName.split('.').pop()} 时钟变了 ${c0} → ${c1}`);
}
if (machines !== before.size) problems.push(`机器数不符: ${before.size} → ${machines}`);
// 同层机器不能互相压住
for (const r of report) {
  const boxes = r.list.map((m) => ({
    name: `${m.item}@${Math.round(m.actor.transform.translation.x / 100)},${Math.round(m.actor.transform.translation.y / 100)}`,
    minX: m.actor.transform.translation.x + m.box.localMinX,
    maxX: m.actor.transform.translation.x + m.box.localMinX + m.box.w,
    minY: m.actor.transform.translation.y + m.box.localMinY,
    maxY: m.actor.transform.translation.y + m.box.localMinY + m.box.d,
  }));
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY) {
        problems.push(`层 ${(r.z / 100).toFixed(0)} m 机器重叠: ${a.name} / ${b.name}`);
      }
    }
}
const tiles = back.objects.filter((o) => (o.typePath ?? '').includes('/Foundation/')).length;
const keptTiles = keptObjects.filter((o) => (o.typePath ?? '').includes('/Foundation/')).length;

// 删掉的东西按类统计（只报可能被误删的关键件）
const removedClasses = new Map();
for (const o of removed) removedClasses.set(cls(o), (removedClasses.get(cls(o)) ?? 0) + 1);
const notable = [...removedClasses].filter(([c]) => /Sink|Storage|Container|Dimensional|Sign|Generator/.test(c));

// ---- 6. 布局清单（行号/组号/产品）
const lines = [];
for (const r of report) {
  lines.push(`\n=== 层 ${(r.z / 100).toFixed(0)} m  ${r.list.length} 台  宽 ${(r.rect.maxX - r.rect.minX) / 100} × 深 ${(r.rect.maxY - r.rect.minY) / 100} m ===`);
  let row = 0;
  for (const s of r.pack.shelves) {
    for (const rw of s.rows) {
      row++;
      let g = 0;
      for (const m of rw.items) {
        g++;
        const slug = machineClasses.get(cls(m.actor));
        lines.push(`  第${String(row).padStart(2)}行 第${g}组 ${m.item.padEnd(30)} ${slug.padEnd(20)} ${String(Math.round(m.clock * 100)).padStart(4)}%  ×1`);
      }
    }
  }
}
const text = [
  `源蓝图: ${src}`,
  `保留 ${keptObjects.length} 对象（含底层全部），删除 ${removed.length} 对象（上层布线/地基/标牌）`,
  `清理指向已删对象的引用 ${clearedRefs} 处`,
  `机器 ${before.size} 台，地砖 保留 ${keptTiles} + 新铺 ${tiles - keptTiles}`,
  `蓝图尺寸 ${Math.round((bounds.maxX - bounds.minX) / 100)} × ${Math.round((bounds.maxY - bounds.minY) / 100)} m`,
  ...report.map((r) => `层 ${(r.z / 100).toFixed(0)} m 旧占地 ${Math.round((r.oldBox.maxX - r.oldBox.minX) / 100)} × ${Math.round((r.oldBox.maxY - r.oldBox.minY) / 100)} → 新 ${Math.round((r.rect.maxX - r.rect.minX) / 100)} × ${Math.round((r.rect.maxY - r.rect.minY) / 100)}`),
  ...lines,
].join('\n');
fs.writeFileSync(`tmp/gen/${name}-layout.txt`, text);
console.log(text.split('\n').slice(0, 12).join('\n'));
if (notable.length) console.log('注意：被删掉的非机器对象里含 ' + notable.map(([c, n]) => `${c}×${n}`).join(', '));
if (problems.length) {
  console.error(`\n自检失败 ${problems.length} 条:\n  ${problems.slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log(`\n自检通过：${back.objects.length} 对象，${machines} 台机器，悬空引用 0`);
console.log(`产物: ${out}`);
