// 终版生成器：整块搬小蓝图模板（块内带子/管道/地板原样保留）+ 地板 + 电力 + 超频碎片。
// 布局按重写规则：朝向统一（不转90°）、同产品按运力拆组、整组横向紧挨、液体分档、下对齐。
// 不做跨组/跨产品布线——全由玩家接。
// 用法: node scripts/gen-group.mjs <CSV> [--name group] [--tpl-dir <目录>] [--size 160] [--dump]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { assemble, write, verify, buildMachine } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addPower } from '../src/lib/power.js';
import { paintPipe } from '../src/lib/pipe.js';
import { FLUIDS, MAP_FLUIDS, hasFluidOutput, eatsIntermediateFluid } from '../src/lib/layout-redo.js';
import { loadTemplate, placeTemplate, turner } from '../src/lib/template-block.js';
import { makeNormalizer } from '../src/lib/version-normalize.js';

const argOf = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const csvFile = process.argv[2];
if (!csvFile) { console.error('用法: node scripts/gen-group.mjs <CSV> [--name group] [--tpl-dir 目录] [--size 160]'); process.exit(1); }
const name = argOf('name', 'group');
const tplDir = argOf('tpl-dir', 'blueprints/satble test2');
const size = Math.round(Number(argOf('size', '160')) * 100);
const pad = 200; // 组四周留白（cm/边）
const GAME_DIR = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const CAP_SOLID = 1200, CAP_FLUID = 600;
const NO_RECIPE = new Set(['nuclear-power-plant']);
// 绕 z 轴旋转点（完整角度 yaw），用于算机器净空盒旋转后的 X 范围
const rotXY = (x, y, yaw) => {
  const h = (yaw * Math.PI) / 180;
  return { x: x * Math.cos(h) - y * Math.sin(h), y: x * Math.sin(h) + y * Math.cos(h) };
};
const NUCLEAR_FUELS = [
  '/Game/FactoryGame/Resource/Parts/NuclearFuelRod/Desc_NuclearFuelRod.Desc_NuclearFuelRod_C',
  '/Game/FactoryGame/Resource/Parts/NuclearFuelRods/Desc_PlutoniumFuelRods.Desc_PlutoniumFuelRods_C',
  '/Game/FactoryGame/Resource/Parts/PlutoniumFuel/Desc_FicsoniumFuelRod.Desc_FicsoniumFuelRod_C',
];

// 机器 slug → 模板文件（按块内台数从多到少；制造器/精炼厂用新入库的模板）
const TEMPLATES = {
  smelter: ['1 冶炼器x5.sbp', '1 冶炼器x3.sbp', '1 冶炼器.sbp'],
  foundry: ['2 铸造器x3.sbp', '2 铸造器.sbp'],
  'constructor-id': ['3 构造器x3.sbp', '3 构造器.sbp'],
  constructor: ['3 构造器x3.sbp', '3 构造器.sbp'],
  assembler: ['4 组装器x3.sbp', '4 组装器.sbp'],
  manufacturer: ['5 制造器 A.sbp', '5 制造器.sbp'],
  // 精炼厂 C 在入库的重写模板目录（相对 tplDir 的子目录）
  refinery: ['blueprints/重写模板/精炼厂C.sbp', '6 精炼厂 B.sbp', '6 精炼厂.sbp'],
  blender: ['7 搅拌器 A.sbp', '7 搅拌器.sbp'],
  packager: ['8 灌装机.sbp'],
  'particle-accelerator': ['粒子加速站 可垂直堆叠 5级传送带.sbp'],
  converter: ['激发态光子物质.sbp'],
};

// 1. CSV → spec → 依赖深度排序
const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));
const spec = buildSpec(csv, game);
if (spec.problems.length) { console.error('spec 问题:', spec.problems.slice(0, 10)); process.exit(1); }
const byItem = new Map(spec.steps.map((s) => [s.item, s]));
const memo = new Map();
const depthOf = (item, seen = new Set()) => {
  if (memo.has(item)) return memo.get(item);
  if (seen.has(item)) return 0;
  seen.add(item);
  const s = byItem.get(item);
  const d = !s || s.raw ? 0 : 1 + Math.max(0, ...s.inputs.filter((i) => byItem.has(i.item) && !byItem.get(i.item).raw).map((i) => depthOf(i.item, seen)));
  memo.set(item, d);
  return d;
};
const plan = spec.steps.filter((s) => !s.raw).sort((a, b) => depthOf(a.item) - depthOf(b.item) || a.item.localeCompare(b.item));

// 2. 净空表 + 模板缓存 + v60 规范化器（写回 v46 头必须）
const clearanceOf = new Map();
for (const m of Object.values(game.machines)) if (m.buildPath && m.clearance) clearanceOf.set(m.buildPath, m.clearance);
const tplCache = new Map();
const machineClass = (slug) => game.machines[slug].buildPath.split('.').pop();
// 包装 loadTemplate：读到的模板对象先做 v60→v46 规范化（幂等，缓存后只做一次）
const loadNormTpl = (dir, file, cls) => {
  const tpl = loadTemplate(dir, file, cls, clearanceOf, tplCache);
  if (!tpl._normalized) { tpl.objects = tpl.objects.map((o) => normalize(structuredClone(o))); tpl._normalized = true; }
  return tpl;
};
// v46 样本提供样条/库存外壳模板（精炼厂 C 是 v60，须规范化后才能写进当前 v46 头）
const v46SrcFile = 'blueprints/satble test2/1-4阶段黑盒超市.sbp';
const v46bp = Parser.ParseBlueprintFiles('v46', toAB(fs.readFileSync(v46SrcFile)), toAB(fs.readFileSync(v46SrcFile.replace(/\.sbp$/, '.sbpcfg'))), { throwErrors: true });
const normalize = makeNormalizer(schema, v46bp.objects);

// 3. 每个 step 按运力拆组，每组分配模板块（块内台数 ≤ 剩余需求）
//    一台机器占的运力 = 该台每路 in/out 流量 / 上限，取最大
const groups = [];
const problems = [];
for (const s of plan) {
  const rec = game.recipes[s.recipe];
  const capUse = (clock) => {
    let f = 0;
    for (const [item, n] of [...Object.entries(rec.in), ...Object.entries(rec.out)]) {
      f = Math.max(f, ((n * 60) / rec.time * clock) / (FLUIDS.has(item) ? CAP_FLUID : CAP_SOLID));
    }
    return f;
  };
  const files = TEMPLATES[s.machine] ?? [];
  // 贪心：每次取能装下且不超过剩余需求的最大块
  const clocks = s.clocks.slice();
  let used = 0;
  let guard = 0;
  while (used < clocks.length && guard++ < 1000) {
    const remain = clocks.length - used;
    let chosen = null;
    for (const f of files) {
      let tpl;
      try { tpl = loadNormTpl(tplDir, f, machineClass(s.machine)); }
      catch (e) { problems.push(`${s.item}: 模板 ${f} 不可用（${e.message}）`); continue; }
      if (tpl.count <= remain) { chosen = tpl; break; }
    }
    if (!chosen) {
      // 没有装得下的模板：用最小模板（可能超需求，但至少摆得下；剩余台数不足时时钟按余数）
      for (const f of files) {
        try { chosen = loadNormTpl(tplDir, f, machineClass(s.machine)); break; } catch {}
      }
    }
    const isNuclear = s.machine === 'nuclear-power-plant';
    if (!chosen) {
      // 无模板（含核电站）：造裸机块，每台一个，用净空盒当块尺寸
      const c = game.machines[s.machine].clearance;
      const cw = (c.max.x - c.min.x) * 100, cd = (c.max.y - c.min.y) * 100, h = (c.max.z - c.min.z) * 100;
      const n = remain;
      // 裸机块按每层宽度拆成多行子串：每行最多 k 台，避免整组 252m 塞进 160m 层。
      const perRow = Math.max(1, Math.floor((size - 2 * pad) / (cw + 100)));
      let placedN = 0;
      while (placedN < n) {
        const k = Math.min(perRow, n - placedN);
        const w = k * cw + (k - 1) * 100;
        groups.push({ step: s, plain: true, count: k, w, d: cd, machineW: cw, machineMinX: 0, machineMaxX: w, topZ: h, clocks: clocks.slice(used + placedN, used + placedN + k), yaw: /GeneratorNuclear/.test(game.machines[s.machine].buildPath) ? 180 : 0, bottom: hasFluidOutput(s) || eatsIntermediateFluid(s), fluids: [...new Set([...s.inputs, ...s.outputs].filter((i) => FLUIDS.has(i.item)).map((i) => i.item))].sort().join(',') });
        placedN += k;
      }
      used += n;
      continue;
    }
    const gClocks = clocks.slice(used, used + chosen.count);
    used += chosen.count;
    // 统一朝向：多数机器目标 yaw=0（输入朝南），精炼厂/核电端口相反目标 180。
    // 旋转角 = 目标 − 模板原始 yaw（搅拌器原始 -90 → 转 +90「逆时针 90°」；冶炼器 x5 原始 -90 → 转 +90 变横排）。
    // 用 placeTemplate 整体旋转（机器+带子+管道+升降机+地基一起转），不是只转机器。
    // 目标朝向：精炼厂/核电端口在 +Y → 180；粒子加速器按用户要求 180；其余 0（输入朝南）
    const targetYaw = /OilRefinery|GeneratorNuclear|HadronCollider/.test(game.machines[s.machine].buildPath) ? 180 : 0;
    const yaw = ((targetYaw - chosen.origYaw + 540) % 360) - 180; // 归一到 (-180,180]
    const T = yaw ? turner(chosen, yaw) : { w: chosen.w, d: chosen.d, turn: (p) => p };
    // 机器净空盒旋转后的 w/d 与 inset：yaw=±90 时 w/d 交换，inset 用 turn 后的机器原点 - 旋转后 bbox minX。
    const cl = game.machines[s.machine].clearance;
    // 块内所有机器旋转后的净空盒 X 范围（相对旋转后 bbox minX）。
    // 用机器对象真实 transform + 净空盒角点算，保证 between 精确对齐机器边界、不重叠。
    const mxs = [];
    for (const o of chosen.objects) {
      if (!o.transform || !(o.typePath ?? '').endsWith(`.${machineClass(s.machine)}`)) continue;
      const t = o.transform.translation;
      for (const cx of [cl.min.x * 100, cl.max.x * 100]) for (const cy of [cl.min.y * 100, cl.max.y * 100]) {
        const r = T.turn({ x: t.x + cx, y: t.y + cy });
        mxs.push(r.x);
      }
    }
    const machineMinX = (mxs.length ? Math.min(...mxs) : T.minX) - T.minX;
    const machineMaxX = (mxs.length ? Math.max(...mxs) : T.maxX) - T.minX;
    const machineW = machineMaxX - machineMinX;
    groups.push({ step: s, tpl: chosen, w: T.w, d: T.d, machineW, machineMinX, machineMaxX, topZ: chosen.topZ, clocks: gClocks, yaw, bottom: hasFluidOutput(s) || eatsIntermediateFluid(s), fluids: [...new Set([...s.inputs, ...s.outputs].filter((i) => FLUIDS.has(i.item)).map((i) => i.item))].sort().join(',') });
  }
}
if (problems.length) { console.warn('分组提示:', problems.slice(0, 10)); }

// 4. 布局：液体档在底层（同种相邻），其余按依赖；整组不拆散、下对齐、四周留空间
const gap = 800, aisle = 800;
// 同一产品拆出的多块之间紧贴（间距 0）；不同产品之间留 gap。
// 「同组机器中间不留空间、只首尾留」——首尾由 pad 提供，块内机器由模板自带紧贴。
// 块间距按「机器净空盒」算，不是块包围盒（模板管道外伸会让 bbox 紧贴但机器隔一个多地基）。
// 目标：同产品机器净空盒紧贴（空隙 0）；不同产品机器之间留一个地基（gap）。
// 机器 a 原点 = a.dx + a.inset；要 b原点 - a原点 = a.machineW + desired
//   → b.dx = a.dx + a.inset - b.inset + a.machineW + desired
const between = (a, b) => {
  const desired = a.step.item === b.step.item ? 0 : gap;
  // 让 b 的机器净空盒左边界贴 a 的右边界（+desired）：b.dx = a.dx + a.machineMaxX - b.machineMinX + desired
  // 用净空盒边界而非机器原点/块 bbox，保证机器紧贴且不重叠（管道外伸不占机器间距）。
  return a.machineMaxX - b.machineMinX + desired;
};
// 最顶层：核电站 + 所有粒子加速器（用户要求两者同层）
const isTopLayer = (g) => g.step.machine === 'nuclear-power-plant' || g.step.machine === 'particle-accelerator';
const bottom = groups.filter((g) => g.bottom && !isTopLayer(g)).sort((a, b) => a.fluids.localeCompare(b.fluids) || a.step.item.localeCompare(b.step.item));
const top = groups.filter((g) => !g.bottom && !isTopLayer(g));
const topGroups = groups.filter(isTopLayer);
const packRows = (list) => {
  const rows = [];
  let cur = [], maxRight = pad, d = 0; // maxRight=本排已占最右
  const emit = () => {
    rows.push({ units: cur, w: maxRight + pad, d });
  };
  for (const g of list) {
    // 候选：第一块落在行首 pad；后续块 bbox 左下角 = 上一块 dx + between
    const candDx = cur.length ? cur.at(-1).dx + between(cur.at(-1), g) : pad;
    const candRight = candDx + g.w;
    if (cur.length && candRight + pad > size) { emit(); cur = []; maxRight = pad; d = 0; }
    const dx = cur.length ? cur.at(-1).dx + between(cur.at(-1), g) : pad;
    cur.push({ ...g, dx });
    maxRight = Math.max(maxRight, dx + g.w);
    d = Math.max(d, g.d + 2 * pad);
  }
  if (cur.length) emit();
  return rows;
};
const layers = [];
const place = (rows, tier, preferTop) => {
  for (const row of rows) {
    let target = null;
    if (preferTop && layers.length) target = layers.at(-1);
    else for (let i = layers.length - 1; i >= 0; i--) if (layers[i].tier === tier) { target = layers[i]; break; }
    // 层深上限比 size 放宽 40%：允许一层多塞几排，避免为几台机器单独开一层（省层）。
    const depthLimit = size * 1.4;
    const nextDepth = (target?.depth ?? 0) + row.d + (target ? aisle : 0);
    if (!target || nextDepth > depthLimit) { const nl = { tier, rows: [], depth: 0, base: 0, h: 0 }; nl.rows.push(row); nl.depth = row.d; layers.push(nl); }
    else { target.rows.push(row); target.depth = nextDepth; }
  }
};
place(packRows(bottom), 0, false);
place(packRows(top), 1, true);

// 省层：最后那个稀疏的固体层（行数少）的组，尝试塞进前面同档层的现有排的 X 空隙。
// 每排宽度上限 size；把该排 units + 待塞组重新 pack，若仍 ≤ size 就合并，删掉稀疏层。
{
  const solidLayers = layers.map((l, i) => ({ l, i })).filter(({ l }) => l.tier === 1);
  if (solidLayers.length > 1) {
    const last = solidLayers.at(-1); // 最上面的固体层（可能只有1排）
    const spare = last.l.rows.flatMap((r) => r.units); // 该层所有组
    // 尝试把每个 spare 组塞进前面层的某排
    let allMerged = true;
    for (const g of spare) {
      let done = false;
      for (const { l } of solidLayers.slice(0, -1)) {
        for (let ri = 0; ri < l.rows.length; ri++) {
          // 重排：该排现有组 + g，按 X 排，看总宽是否 ≤ size
          const combined = [...l.rows[ri].units, g];
          const test = packRows(combined);
          if (test.length === 1 && test[0].w <= size) {
            l.rows[ri] = test[0]; // 用重排后的排（dx 已重算）
            done = true; break;
          }
        }
        if (done) break;
      }
      if (!done) { allMerged = false; break; }
    }
    if (allMerged) {
      // 整层组都塞进去了，删除该层
      layers.splice(last.i, 1);
      console.log(`省层: 稀疏固体层已并入其它层（省 1 层）`);
    }
  }
}

// 最顶层（核电 + 粒子加速器）：所有排放同一层，不限 depth（多行），按依赖深度排
if (topGroups.length) {
  const rows = packRows(topGroups);
  const nl = { tier: 2, rows, depth: rows.reduce((n, r) => n + r.d + aisle, 0), base: 0, h: 0 };
  layers.push(nl);
}

// 5. 落位 + 搬模板
let serialNo = 600000;
const serial = () => serialNo++;
const placed = [];
const broken = [], settings = [];
const ownTilesByLayer = layers.map(() => new Set());
let zTop = 0;
let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
for (const layer of layers) {
  layer.base = zTop;
  let maxH = 0;
  let y = 0;
  for (const row of layer.rows) {
    const south = y;
    for (const g of row.units) {
      const pos = { x: g.dx, y: south + pad, z: zTop };
      let r;
      if (g.plain) {
        // 裸机块：核电站等无模板的机器。按 clocks 逐台摆，带配方/时钟/碎片。
        const objs = [], ents = [], shardsN = [];
        for (let i = 0; i < g.clocks.length; i++) {
          const m = buildMachine(schema, game, { slug: g.step.machine, recipe: NO_RECIPE.has(g.step.machine) ? null : g.step.recipe, clock: g.clocks[i], position: { x: pos.x + i * (g.machineW + 100), y: pos.y, z: zTop }, yaw: g.yaw, serial: serial() });
          objs.push(...m.objects);
          ents.push({ objects: m.objects, slug: g.step.machine });
          shardsN.push(m.shards);
        }
        r = { objects: objs, ownTiles: [], machineEntities: ents, shards: shardsN };
      } else {
        r = placeTemplate(g.tpl, { position: pos, yaw: g.yaw, serial, schema, game, step: g.step, clocks: g.clocks, broken, settings });
      }
      g.objects = r.objects;
      g.ownTiles = r.ownTiles;
      g.machineEntities = r.machineEntities;
      g.layerIdx = layers.indexOf(layer);
      g.rowIdx = layer.rows.indexOf(row);
      g.baseZ = zTop;
      g.south = south + pad;
      for (const t of r.ownTiles) ownTilesByLayer[layers.indexOf(layer)].add(t);
      maxH = Math.max(maxH, g.topZ);
      minX = Math.min(minX, g.dx); maxX = Math.max(maxX, g.dx + g.w);
      minY = Math.min(minY, south + pad); maxY = Math.max(maxY, south + pad + g.d);
      placed.push(g);
    }
    y += row.d + aisle;
  }
  // 层高 = 最高机器 + 4m 净空、取整 8m，再加用户要求的 16m（每层都加）
  layer.h = Math.ceil((maxH + 400) / 800) * 800 + 1600;
  zTop += layer.h;
}
const bounds = { minX, minY, maxX, maxY };

// 6. 电力（每层一张网，每机一根线）。模板块里的机器逐个接电，placement 用块包围盒近似即可。
const powerMachines = [];
const powerPlacements = [];
for (const g of placed) {
  for (const m of g.machineEntities) {
    powerMachines.push(m);
    powerPlacements.push({ aabb: { minX: g.dx, minY: g.south, maxX: g.dx + g.w, maxY: g.south + g.d }, layer: g.layerIdx, row: g.rowIdx, baseZ: g.baseZ });
  }
}
const power = addPower(schema, { machines: powerMachines, placements: powerPlacements, bounds, serial });
if (power.problems.length) console.warn('电力提示:', power.problems.slice(0, 5));

// 7. 地板（每层一张，跳过模板自带地砖）。bounds 纳入该层所有电线杆落点，确保杆脚有砖、不悬空。
const polesByLayer = new Map();
for (const pole of power.poles) {
  const p = pole.objects[0].transform.translation;
  for (const [li, layer] of layers.entries()) {
    if (Math.abs(p.z - layer.base) < 400) { if (!polesByLayer.has(li)) polesByLayer.set(li, []); polesByLayer.get(li).push(p); break; }
  }
}
const floors = [];
for (const [li, layer] of layers.entries()) {
  const es = placed.filter((g) => g.layerIdx === li);
  if (!es.length && !polesByLayer.has(li)) continue;
  const polePts = polesByLayer.get(li) ?? [];
  // 机器原点在 g.dx/g.south，但净空盒向四周伸出（核电深 42m、半深 2100cm）；
  // 地板要覆盖净空盒，四周多扩 3 格（2400cm）——尤其第一行南边要补一行地基，否则机器探出地基。
  const FLOOR_MARGIN = 2400;
  const rect = {
    minX: Math.min(...es.map((e) => e.dx), ...polePts.map((p) => p.x)) - FLOOR_MARGIN,
    minY: Math.min(minY, ...polePts.map((p) => p.y)) - FLOOR_MARGIN,
    maxX: Math.max(...es.map((e) => e.dx + e.w), ...polePts.map((p) => p.x)) + FLOOR_MARGIN,
    maxY: Math.max(maxY, ...polePts.map((p) => p.y)) + FLOOR_MARGIN,
  };
  const f = addFloor(schema, { bounds: rect, base: layer.base, serial });
  const layerTiles = [];
  for (const tile of f.tiles) {
    const p = tile.objects[0].transform.translation;
    if (ownTilesByLayer[li].has(`${Math.round(p.x)},${Math.round(p.y)}`)) continue;
    layerTiles.push(tile);
    floors.push(tile);
  }
  // 方向验证防护：游戏里方向是相对的，把每层第一行第一列（x 最小、y 最小）的地基涂红作为固定参照。
  if (layerTiles.length) {
    let marker = layerTiles[0];
    const mp = marker.objects[0].transform.translation;
    for (const tile of layerTiles) {
      const p = tile.objects[0].transform.translation;
      if (p.x < mp.x - 1 || (Math.abs(p.x - mp.x) < 1 && p.y < mp.y - 1)) { marker = tile; mp.x = p.x; mp.y = p.y; }
    }
    paintPipe(marker.objects[0], [1, 0, 0]); // 红色
  }
}
// 自检用的砖集合：新铺的地板 + 模板自带的地砖（后者被 addFloor 去重跳过，但确实存在）
const allFloorKeys = new Set(floors.map((f) => { const p = f.objects[0].transform.translation; return `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`; }));
for (const g of placed) {
  for (const o of g.objects) {
    if (!(o.typePath ?? '').includes('/Foundation/') || !o.transform) continue;
    const p = o.transform.translation;
    allFloorKeys.add(`${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`);
  }
}

// 8. 组装 + 写出
const allEntries = [...placed.flatMap((g) => g.objects.map((o) => ({ objects: [o] }))), ...floors.map((f) => ({ objects: f.objects })), ...power.poles, ...power.wires];
const blueprint = assemble(schema, game, allEntries, { bounds, z: Math.ceil(zTop / 800) + 1 });
const { sbp, cfg } = write(blueprint);

// 9. 自检（回读/引用/后缀 + 碎片数）
const verifyProblems = verify(schema, game, sbp, cfg, [], [...placed.flatMap((g) => g.objects.map((o) => ({ objects: [o] }))), ...floors, ...power.poles, ...power.wires]);
const back = Parser.ParseBlueprintFiles('v', toAB(sbp), toAB(cfg), { throwErrors: true });
const issues = [...verifyProblems, ...broken, ...settings];
// 自检：每根电线杆脚下必须有地板砖。
// 杆原点 z = 站立平面（砖顶面），砖原点 z = 砖顶面-50（厚 100 的砖，原点在中心），故杆 z = 砖 z + 50。
for (const pole of power.poles) {
  const p = pole.objects[0].transform.translation;
  const wantTileZ = Math.round(p.z - 50);
  if (!allFloorKeys.has(`${Math.round(p.x)},${Math.round(p.y)},${wantTileZ}`)) issues.push(`电线杆 (${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}) 脚下没有地板砖（应有一块 z=${wantTileZ} 的砖）`);
}

fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp); fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
if (process.argv.includes('--dump')) {
  // 机器归属映射：供步骤2组内布线用。每台机器 → {组, 产品, 层, 机器slug, 朝向}
  const machineMap = [];
  for (const g of placed) for (const m of g.machineEntities) {
    const o = m.objects.find((x) => x.properties?.mPendingPotential);
    if (!o) continue;
    const t = o.transform.translation;
    machineMap.push({ instance: o.instanceName, group: g.groupIndex, item: g.step.item, layer: g.layerIdx, slug: m.slug,
      pos: { x: t.x, y: t.y, z: t.z }, yaw: Math.round(Math.atan2(2 * ((o.transform.rotation?.w ?? 1) * (o.transform.rotation?.z ?? 0)), 1 - 2 * ((o.transform.rotation?.z ?? 0) ** 2)) * 180 / Math.PI) });
  }
  // entries：每组一个完整 entry（对象 instanceName 列表 + bounds），供 gen-wire 用 collectPorts 找块对外自由端口
  const entryMap = placed.map((g, idx) => ({
    item: g.step.item, slug: g.step.machine, layer: g.layerIdx, group: idx,
    bounds: { minX: g.dx, minY: g.south, maxX: g.dx + g.w, maxY: g.south + g.d },
    objects: g.objects.map((o) => o.instanceName),
  }));
  fs.writeFileSync(`tmp/${name}-layout.json`, JSON.stringify({
    layers: layers.map((l) => ({ tier: l.tier, base: l.base, h: l.h, rows: l.rows.length })),
    groups: placed.map((g) => ({ item: g.step.item, count: g.clocks.length, bottom: g.bottom, layer: g.layerIdx })),
    machines: machineMap,
    entries: entryMap,
  }, null, 1));
}

console.log(`${name}: ${plan.length} 产品 / ${groups.length} 组 / ${layers.length} 层 → ${Math.round((bounds.maxX - bounds.minX) / 100)}×${Math.round((bounds.maxY - bounds.minY) / 100)} m`);
for (const [i, l] of layers.entries()) console.log(`  第 ${i} 层 z=${l.base / 100}..${(l.base + l.h) / 100} m / ${l.tier === 0 ? '液体(最底)' : '其余'} / ${l.rows.length} 排`);
console.log(`  对象 ${back.objects.length} / 地板 ${floors.length} / 电线杆 ${power.poles.length} / 电线 ${power.wires.length}`);
if (issues.length) { console.error(`问题 ${issues.length}:\n  ${issues.slice(0, 15).join('\n  ')}`); process.exit(2); }
console.log('自检通过');
fs.mkdirSync(GAME_DIR, { recursive: true });
fs.copyFileSync(out, path.join(GAME_DIR, `${name}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, `${name}.sbpcfg`));
console.log(`已放入游戏目录: ${GAME_DIR}\\${name}.sbp`);
