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
import { addFloor, TILE } from '../src/lib/foundation.js';
import { addPower } from '../src/lib/power.js';
import { paintPipe } from '../src/lib/pipe.js';
import { paintEntryPipes } from '../src/lib/paint-fluids.js';
import { findEmptyNetActors } from '../src/lib/prune-empty-nets.js';
import { addSign, SIGN_SCALE } from '../src/lib/sign.js';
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
const size = Math.round(Number(argOf('size', '120')) * 100);
const pad = 200; // 组四周留白（cm/边）
const GAME_DIR = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const SIGN = JSON.parse(fs.readFileSync('src/data/sign-huge.json', 'utf8'));
const ITEM_ZH = JSON.parse(fs.readFileSync('src/data/item-zh.json', 'utf8'));
const zh = (item) => ITEM_ZH[item] ?? game.recipes[item]?.name ?? item;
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
  manufacturer: ['5 制造器 C.sbp', '5 制造器 A.sbp', '5 制造器.sbp'],
  // 精炼厂 C 在入库的重写模板目录（相对 tplDir 的子目录）
  refinery: ['blueprints/重写模板/精炼厂C.sbp', '6 精炼厂 B.sbp', '6 精炼厂.sbp'],
  blender: ['7 搅拌器 C.sbp', '7 搅拌器 A.sbp', '7 搅拌器.sbp'],
  packager: ['8 灌装机.sbp'],
  // 多层地基机器用 2026-11-26 新建的 A 版（无自带砖、端口预留完整）；旧版留作回退。
  'particle-accelerator': ['粒子加速器 A .sbp', '粒子加速站 可垂直堆叠 5级传送带.sbp'],
  converter: ['转化站 A.sbp', '转化站 可垂直堆叠.sbp', '激发态光子物质.sbp'],
  'quantum-encoder': ['量子编码站 A.sbp', '量子编码器 可垂直堆叠.sbp'],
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
//    产品总流量超过运力就拆组：固体 Mk6 带 1200 / 液体 Mk2 管 600。
//    「同产品超运力拆多组」是硬规则——氧化铝溶液 625>600 必须拆 2 组，不能整机紧挨算 1 组。
const groups = [];
const problems = [];
// 运力按产品（含副产）是否有流体判断
const capOfStep = (s) => (s.outputs ?? []).some((o) => FLUIDS.has(o.item)) ? CAP_FLUID : CAP_SOLID;
for (const s of plan) {
  const rec = game.recipes[s.recipe];
  // 先把 step 的机器按累计流量切成若干运力组：每组总流量 ≤ 运力。
  // 例：氧化铝溶液 625>600 → clocks[2.5,2.5,0.2] 切成 [2.5,2.5]=600 + [0.2]=25 两组。
  const totalClock = s.clocks.reduce((a, b) => a + b, 0) || 1;
  const cap = capOfStep(s);
  const runOf = []; // 每台机器属于哪个运力组
  let run = 0, acc = 0;
  for (const c of s.clocks) {
    const flow = s.rate * c / totalClock;
    if (acc > 0 && acc + flow > cap + 1e-6) { run++; acc = 0; }
    runOf.push(run); acc += flow;
  }
  const runCount = run + 1;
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
    // 块不能跨运力组：当前组的剩余台数 = 从 used 起 runOf 相同的一段长度
    const curRun = runOf[used];
    let runRemain = 0;
    while (used + runRemain < clocks.length && runOf[used + runRemain] === curRun) runRemain++;
    let chosen = null;
    for (const f of files) {
      let tpl;
      try { tpl = loadNormTpl(tplDir, f, machineClass(s.machine)); }
      catch (e) { problems.push(`${s.item}: 模板 ${f} 不可用（${e.message}）`); continue; }
      if (tpl.count <= remain && tpl.count <= runRemain) { chosen = tpl; break; }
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
        const nukeYaw = /GeneratorNuclear/.test(game.machines[s.machine].buildPath) ? 180 : 0;
        // 净空盒相对机器原点的偏移：yaw=180 时 min=-max、max=-min
        const boxMinX = nukeYaw === 180 ? -c.max.x * 100 : c.min.x * 100;
        const boxMinY = nukeYaw === 180 ? -c.max.y * 100 : c.min.y * 100;
        groups.push({ step: s, plain: true, count: k, w, d: cd, machineW: cw, machineMinX: boxMinX, machineMaxX: boxMinX + cw, machineMinY: boxMinY, machineMaxY: boxMinY + cd, topZ: h, clocks: clocks.slice(used + placedN, used + placedN + k), yaw: nukeYaw, runGroup: runOf[used + placedN] ?? 0, runCount, bottom: hasFluidOutput(s) || eatsIntermediateFluid(s), fluids: [...new Set([...s.inputs, ...s.outputs].filter((i) => FLUIDS.has(i.item)).map((i) => i.item))].sort().join(',') });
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
    // 始终用 turner（哪怕 yaw=0）：yaw=0 的旧简写对象缺 minX/rotateQ，
    // placeTemplate 要用 T.minX 算 dx、用 T.rotateQ 转四元数，缺了会算成 NaN。
    const T = turner(chosen, yaw);
    // 机器净空盒 X 范围（相对旋转后 bbox minX），用于 between 精确对齐机器边界。
    // 精确算法：最终机器原点 = T.turn(模板机器位置)；净空盒角点 = 原点 + rot(原始偏移, 目标yaw)；
    //   相对 bbox = 角点 - T.minX。之前误用 T.turn 转净空盒偏移（多转一次）或居中近似，都不准。
    const cl = game.machines[s.machine].clearance;
    const mxs = [], mys = [];
    const h = (targetYaw * Math.PI) / 180;
    const cs = Math.cos(h), sn = Math.sin(h);
    const firstRot = T.turn(chosen.firstPos); // 下对齐参照：placeTemplate 把这台机器原点放在 position.y
    for (const o of chosen.objects) {
      if (!o.transform || !(o.typePath ?? '').endsWith(`.${machineClass(s.machine)}`)) continue;
      const finalOrigin = T.turn(o.transform.translation);
      for (const cx of [cl.min.x * 100, cl.max.x * 100]) for (const cy of [cl.min.y * 100, cl.max.y * 100]) {
        const rx = cx * cs - cy * sn; // 净空盒偏移按目标 yaw 旋转（targetYaw 0/180 不交换）
        const ry = cx * sn + cy * cs;
        mxs.push(finalOrigin.x + rx - T.minX); // X 相对 bbox（between 用）
        mys.push(finalOrigin.y + ry - firstRot.y); // Y 相对机器原点（g.south 基准，行间距/地基用）
      }
    }
    let machineMinX = mxs.length ? Math.min(...mxs) : 0;
    let machineMaxX = mxs.length ? Math.max(...mxs) : T.w;
    let machineMinY = mys.length ? Math.min(...mys) : 0;
    let machineMaxY = mys.length ? Math.max(...mys) : T.d;
    // 自带砖的机器：砖占地可能超出 game.json 净空盒（量子编码器砖宽2400>净空盒2200、
    // 转化站砖深2500>净空盒1600），按净空盒贴合会让砖互相压住（少一列地基/行间没间隔）。
    // 只对这两个机器用「净空盒 ∪ 砖bbox」修正对应方向；其他模板保持原净空盒逻辑（避免管道外伸导致机器隔多地基）。
    if (s.machine === 'quantum-encoder' || s.machine === 'converter') {
      const bx0 = 0, bx1 = T.w; // 砖 bbox 相对 bbox minX
      const by0 = T.minY - firstRot.y, by1 = T.maxY - firstRot.y; // 砖 bbox 相对机器原点
      machineMinX = Math.min(machineMinX, bx0); machineMaxX = Math.max(machineMaxX, bx1);
      machineMinY = Math.min(machineMinY, by0); machineMaxY = Math.max(machineMaxY, by1);
    }
    const machineW = machineMaxX - machineMinX;
    groups.push({ step: s, tpl: chosen, w: T.w, d: T.d, machineW, machineMinX, machineMaxX, machineMinY, machineMaxY, topZ: chosen.topZ, clocks: gClocks, yaw, runGroup: runOf[used - gClocks.length] ?? 0, runCount, bottom: hasFluidOutput(s) || eatsIntermediateFluid(s), fluids: [...new Set([...s.inputs, ...s.outputs].filter((i) => FLUIDS.has(i.item)).map((i) => i.item))].sort().join(',') });
  }
}
if (problems.length) { console.warn('分组提示:', problems.slice(0, 10)); }

// 4. 布局：液体档在底层（同种相邻），其余按依赖；整组不拆散、下对齐、四周留空间
// gap=组间距基准、aisle=行间距基准。用户要求行/组间距 ≤2 地基、尽量 1 地基。
// row.d 已含 2*pad(400cm) + 模板 bbox 外伸，aisle 再叠加会让实际 AABB 间距达 2.5~3 地基，
// 故 aisle 取 0，让 2pad+外伸 自己构成约 1~2 地基的间隙。
const gap = 800, aisle = 0;
// 同一产品拆出的多块之间紧贴（间距 0）；不同产品之间留 gap。
// 「同组机器中间不留空间、只首尾留」——首尾由 pad 提供，块内机器由模板自带紧贴。
// 块间距按「机器净空盒」算，不是块包围盒（模板管道外伸会让 bbox 紧贴但机器隔一个多地基）。
// between 返回「b.dx - a.dx」：
//   a 的机器净空盒右边界 = a.dx + a.machineMaxX；b 的左边界 = b.dx + b.machineMinX。
//   要让两者贴合（+desired）：b.dx - a.dx = a.machineMaxX - b.machineMinX + desired。
const between = (a, b) => {
  // 同一产品 + 同一运力组 → 紧贴（0）；不同产品、或同产品不同运力组 → 留 1 地基（gap）。
  const sameGroup = a.step.item === b.step.item && a.runGroup === b.runGroup;
  const desired = sameGroup ? 0 : gap;
  return a.machineMaxX - b.machineMinX + desired;
};
// 最顶层：核电站 + 所有粒子加速器（用户要求两者同层）
const isTopLayer = (g) => g.step.machine === 'nuclear-power-plant' || g.step.machine === 'particle-accelerator';
const bottom = groups.filter((g) => g.bottom && !isTopLayer(g)).sort((a, b) => a.fluids.localeCompare(b.fluids) || a.step.item.localeCompare(b.step.item));
const top = groups.filter((g) => !g.bottom && !isTopLayer(g));
const topGroups = groups.filter(isTopLayer);
const packRows = (list, { noGroupSameRow = false } = {}) => {
  const rows = [];
  // 同产品(item)的所有块聚合成一个不可分割的产品块——保证同组机器在同一行。
  // 例外：核电站(noGroupSameRow)体积大，用户要求豁免同组同行，可多行排布省面积。
  const productBlocks = [];
  const byItem = new Map();
  for (const g of list) {
    if (noGroupSameRow) { productBlocks.push({ item: g.step.item, units: [g] }); continue; }
    // 按 (产品, 运力组) 聚合成物理组：组内机器紧邻、组间留 gap（between 已处理）。
    // 同一产品的多个运力组仍是相邻的产品块 → 会被顺序装进同一行（除非一行装不下才换行）。
    const key = `${g.step.item}|${g.runGroup ?? 0}`;
    if (!byItem.has(key)) { const b = { item: g.step.item, units: [] }; byItem.set(key, b); productBlocks.push(b); }
    byItem.get(key).units.push(g);
  }
  // 产品块宽度（bbox）：首块宽 + 后续每块 between 位移 + 末块宽
  for (const pb of productBlocks) {
    pb.w = pb.units[0]?.w ?? 0;
    for (let i = 1; i < pb.units.length; i++) pb.w += between(pb.units[i - 1], pb.units[i]) + pb.units[i].w;
    pb.d = Math.max(...pb.units.map((u) => u.d));
  }
  // 顺序装箱（保持 list 顺序=生产关系/液体排序）。不用 First-Fit-Decreasing：
  // 重排会打乱 between 依赖的相邻关系并暴露净空盒精度问题，导致机器压占（实测 Blender 压占 200cm）。
  let cur = [], rightX = pad, d = 0;
  const emit = () => { rows.push({ units: cur, w: rightX, d }); };
  for (const pb of productBlocks) {
    const sep = cur.length ? gap + 2 * pad : 0;
    if (cur.length && rightX + sep + pb.w > size) { emit(); cur = []; rightX = pad; d = 0; }
    for (let i = 0; i < pb.units.length; i++) {
      const g = pb.units[i];
      let dx;
      if (i === 0) dx = cur.length ? (cur.at(-1).dx + cur.at(-1).w + gap + 2 * pad - pad) : pad;
      else dx = cur.at(-1).dx + between(cur.at(-1), g);
      cur.push({ ...g, dx });
      rightX = Math.max(rightX, dx + g.w);
      d = Math.max(d, g.d + 2 * pad);
    }
  }
  if (cur.length) emit();
  return rows;
};
const layers = [];
const place = (rows, tier) => {
  if (!rows.length) return;
  const nl = { tier, rows, depth: rows.reduce((n, r) => n + r.d, 0), base: 0, h: 0 };
  layers.push(nl);
};
// 平衡每层占用：液体排全部留在最底层（沉底规则），固体排平分到两层。
// 排已在 packRows 里按 size 装箱、同组同行已保证，这里只重新分配整排，不拆组。
const bottomRows = packRows(bottom), topRows = packRows(top);
const cut = Math.max(bottomRows.length, Math.ceil((bottomRows.length + topRows.length) / 2));
place([...bottomRows, ...topRows.slice(0, cut - bottomRows.length)], 0);
place(topRows.slice(cut - bottomRows.length), 1);
// 注：不用"省层后处理"——它把稀疏尾层的组逐个塞进前面层任意排，会拆散同组机器。
// 用户硬要求：同组机器必须在同一行。同 item 的块已在 packRows 里聚合成不可分割的产品块。

// 最顶层（核电 + 粒子加速器）：都豁免"同组同行"（占地大），统一按层宽装箱、可拆多行、彼此混排。
if (topGroups.length) {
  const npp = topGroups.filter((g) => g.step.machine === 'nuclear-power-plant');
  const particles = topGroups.filter((g) => g.step.machine === 'particle-accelerator');
  const rows = [];
  // 粒子加速器 2×2：每 2 台并排一行（同 item 净空盒紧贴、自带砖拼成一片），共 2 行。
  for (let i = 0; i < particles.length; i += 2) {
    const pair = particles.slice(i, i + 2);
    const units = [];
    let dx = pad;
    for (const g of pair) {
      if (units.length) dx += between(units.at(-1), g);
      units.push({ ...g, dx });
    }
    rows.push({ units, w: Math.max(...units.map((u) => u.dx + u.w)), d: Math.max(...units.map((u) => u.d)) });
  }
  // 核电仍豁免同组同行、按层宽多行排布
  rows.push(...packRows(npp, { noGroupSameRow: true }));
  const nl = { tier: 2, rows, depth: rows.reduce((n, r) => n + r.d, 0), base: 0, h: 0 };
  layers.push(nl);
}

// 5. 落位 + 搬模板
let serialNo = 600000;
const serial = () => serialNo++;
const placed = [];
let pruned = 0;
const broken = [], settings = [];
const ownTilesByLayer = layers.map(() => new Set());
let zTop = 0;
let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
for (const layer of layers) {
  layer.base = zTop;
  let maxH = 0;
  // 北侧（红砖方向，y 小的一侧）行间距精确 2 地基：本行机器 AABB 北边界 = 上一行 AABB 南边界 + 1600。
  // pos.y=south+pad 是机器原点基准；机器 AABB = 原点 + machineMinY/machineMaxY（净空盒相对原点）。
  let prevMaxY = null;
  for (const row of layer.rows) {
    const rowMinY = Math.min(...row.units.map((g) => g.machineMinY));
    const south = prevMaxY === null ? 0 : prevMaxY + 2 * 800 - pad - rowMinY;
    for (const g of row.units) {
      // 整组右移 pad：让机器 AABB（净空盒补偿后）落在红砖右边恰好 1 地基，不贴染色列。
      // §1 落点吸到 1m(100cm) 网格：净空盒算出的 south 可能带小数，这里向下吸附——
      // 用 round 会把北侧行距从 2.00 推到 2.06 地基（超 2 上限），floor 得到 1.94 仍合规。
      // y 向下吸附到 100cm：净空盒算出的 south 可能带小数（§1）。x 不吸附——
      // 模板块内部机器相对砖有小数偏移，吸附块起点无法消除 x 非整百，反而会挤掉组间距造成机器重叠。
      const pos = { x: g.dx + pad, y: Math.floor((south + pad) / 100) * 100, z: zTop };
      let r;
      if (g.plain) {
        g.actualY = pos.y;
        // 裸机块：核电站等无模板的机器。按 clocks 逐台摆，带配方/时钟/碎片。
        const objs = [], ents = [], shardsN = [];
        for (let i = 0; i < g.clocks.length; i++) {
          // 补偿净空盒负偏移：让机器 AABB minX 落在 pos.x（地基内），不探出左边界。
          const mx = pos.x - g.machineMinX + i * (g.machineW + 100);
          const m = buildMachine(schema, game, { slug: g.step.machine, recipe: NO_RECIPE.has(g.step.machine) ? null : g.step.recipe, clock: g.clocks[i], position: { x: mx, y: pos.y, z: zTop }, yaw: g.yaw, serial: serial() });
          objs.push(...m.objects);
          ents.push({ objects: m.objects, slug: g.step.machine });
          shardsN.push(m.shards);
        }
        r = { objects: objs, ownTiles: [], machineEntities: ents, shards: shardsN };
      } else {
        // 补偿机器净空盒探出 bbox 左边的部分，保证机器站在地基内、距红砖 ≥1 地基
        const fixPos = { ...pos, x: pos.x - Math.min(0, g.machineMinX) };
        // 自带砖的模板：不改模板砖、不补砖——只调整摆放 y，让自带砖格点与生成地基（800k+400）对齐。
        // 粒子加速器 yaw=180，placeTemplate 会翻转坐标，实测锚点 800k+700 已对齐（勿动）。
        // 量子编码器/转化站 yaw=0，实测全部自带砖相对机器偏移 mod800 固定（600/500），
        // 锚点 y≡600 / y≡700 使砖心 ≡400 (mod800)。
        const brickAnchor = { 'particle-accelerator': 700, 'quantum-encoder': 600, converter: 700 }[g.step.machine];
        if (brickAnchor !== undefined) {
          fixPos.y = Math.round((pos.y - brickAnchor) / 800) * 800 + brickAnchor;
        }
        g.actualY = fixPos.y;
        r = placeTemplate(g.tpl, { position: fixPos, yaw: g.yaw, serial, schema, game, step: g.step, clocks: g.clocks, broken, settings });
      }
      // 按配方给这一组的管道染色（跟随流的液体）
      paintEntryPipes(r.objects, game.recipes[g.step.recipe]);
      // 删除配方没对应物料的物流链（管/泵/阀门/接头/带子/升降机/分离合并器），保留机器/地基/支架/电线
      const toDel = findEmptyNetActors(r.objects, game.recipes[g.step.recipe], g.step.machine);
      if (toDel.size) {
        // 删 actor 的同时删它的子组件（instanceName 以 "actor." 开头），否则子组件引用被删对象 → 悬空引用
        r.objects = r.objects.filter((o) => !toDel.has(o.instanceName) && ![...toDel].some((d) => o.instanceName?.startsWith(d + '.')));
        r.machineEntities = r.machineEntities.filter((e) => !toDel.has(e.objects[0]?.instanceName));
        // 清理保留对象里指向被删 actor 的引用（否则 verify 报悬空引用）
        const P = 'Persistent_Level:PersistentLevel.';
        const clearRefs = (v) => {
          if (!v || typeof v !== 'object') return;
          if (typeof v.pathName === 'string' && v.pathName.startsWith(P)) {
            const ent = P + v.pathName.slice(P.length).split('.')[0];
            if (toDel.has(ent)) v.pathName = '';
          }
          for (const x of Object.values(v)) clearRefs(x);
        };
        for (const o of r.objects) { clearRefs(o.properties); clearRefs(o.specialProperties); }
        pruned += toDel.size;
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
    prevMaxY = Math.max(...row.units.map((g) => g.actualY + g.machineMaxY));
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
const power = addPower(schema, { machines: powerMachines, placements: powerPlacements, bounds, game, serial });
if (power.problems.length) console.warn('电力提示:', power.problems.slice(0, 5));

// 6.5 按运力组出牌：分组在布局阶段已按「产品总流量 > 运力就拆」算好（每块的 runGroup/runCount），
// 这里直接用 runGroup 聚合，牌数值取该运力组的 clocks 占比。
// 输出牌 Nx = 供给下游几组机器（下游拆几组就贡献几，1 路不写）。
// 牌体严格按参考蓝图：Huge scale=1、16x8m；输出牌在下、输入牌在上，Z 间距 800cm，位置在该组机器中心。
const SIGN_HALF_W = 800 * SIGN_SCALE, SIGN_HALF_H = 400 * SIGN_SCALE;
const SIGN_STEP_Z = SIGN_HALF_H * 2; // 800cm = 参考蓝图的 Z 间距
const fmtRate = (v) => (v >= 10 ? String(Math.round(v)) : v >= 1 ? String(Math.round(v * 10) / 10) : String(Math.round(v * 100) / 100));
// 下游消费者按运力组数（plan 里每个 step 的 runCount —— 从布局块里取）
const stepRunCount = new Map();
for (const g of placed) stepRunCount.set(g.step, Math.max(stepRunCount.get(g.step) ?? 0, g.runCount ?? 1));
const consumeGroups = new Map();
for (const s of plan) for (const i of s.inputs ?? []) {
  consumeGroups.set(i.item, (consumeGroups.get(i.item) ?? 0) + (stepRunCount.get(s) ?? 1));
}
// 按 (产品, 运力组) 聚合布局块
const blocksByRun = new Map();
for (const g of placed) {
  const key = `${g.step.item}|${g.runGroup ?? 0}`;
  if (!blocksByRun.has(key)) blocksByRun.set(key, []);
  blocksByRun.get(key).push(g);
}
const signSpecs = []; // {x,y,zOut,inText,outText}
for (const [key, blocks0] of blocksByRun) {
  const blocks = [...blocks0].sort((a, b) => a.dx - b.dx);
  const step = blocks[0].step;
  const totalClock = step.clocks.reduce((a, b) => a + b, 0);
  const gClock = blocks.reduce((a, b) => a + b.clocks.reduce((x, y) => x + y, 0), 0);
  const share = totalClock ? gClock / totalClock : 1;
  const x = blocks.reduce((a, b) => a + b.dx + b.w / 2, 0) / blocks.length;
  const cy = blocks.reduce((a, b) => a + b.south + b.d / 2, 0) / blocks.length;
  const zOut = Math.max(...blocks.map((b) => b.baseZ + b.topZ)) + 200 + SIGN_HALF_H;
  const inText = (step.inputs ?? []).map((i) => `${zh(i.item)}${fmtRate(i.rate * share)}`).join(',');
  const routes = consumeGroups.get(step.item) ?? 0;
  const outText = `${(step.outputs ?? []).map((o) => `${zh(o.item)}${fmtRate(o.rate * share)}`).join(',')}${routes >= 2 ? ',' + routes + 'x' : ''}`;
  signSpecs.push({ x, y: cy, z: zOut, inText, outText });
}
// 同层同 y 的牌位按 x 排序：相邻 x 差 < 牌宽(1600cm) 的交替抬高 800cm，避免牌面横向搭接。
const lanes = new Map();
for (const s of signSpecs) {
  const k = `${Math.round(s.y / 100)}-${Math.round(s.z / 1000)}`;
  if (!lanes.has(k)) lanes.set(k, []);
  lanes.get(k).push(s);
}
for (const arr of lanes.values()) {
  arr.sort((a, b) => a.x - b.x);
  let lift = 0, prevX = -Infinity;
  for (const s of arr) {
    if (s.x - prevX < 1600) lift = lift ? 0 : SIGN_STEP_Z; // 与上块搭接 → 换到另一高度
    else lift = 0;
    s.z += lift; prevX = s.x;
  }
}
const signs = [];
for (const s of signSpecs) {
  signs.push(addSign(SIGN, { position: { x: s.x, y: s.y, z: s.z }, yaw: 180, name: s.outText, serial: serial() }));
  signs.push(addSign(SIGN, { position: { x: s.x, y: s.y, z: s.z + SIGN_STEP_Z }, yaw: 180, name: s.inText, serial: serial() }));
}
console.log(`  提示牌: ${signs.length} 块（按运力分组，Nx=供下游机器组数）`);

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
  // X 方向：地板左边距取 1400cm（含 pad=200），让行首机器距红砖（地板第一列）≤2 地基——用户要求。
  // Y 方向：机器净空盒向四周伸出（核电深 42m、半深 2100cm），仍用 3 格（2400cm）覆盖，否则机器探出地基。
  const MARGIN_X = 900, MARGIN_Y = 2400;
  const rect = {
    minX: Math.min(...es.map((e) => e.dx), ...polePts.map((p) => p.x)) - MARGIN_X,
    minY: Math.min(minY, ...polePts.map((p) => p.y)) - MARGIN_Y,
    maxX: Math.max(...es.map((e) => e.dx + e.w), ...polePts.map((p) => p.x)) + MARGIN_X,
    maxY: Math.max(maxY, ...polePts.map((p) => p.y)) + MARGIN_Y,
  };
  // 顶层没有粒子加速器时，首排核电的北侧走廊会超出按原点预留的三格。
  for (const g of es) if (g.step.machine === 'nuclear-power-plant') {
    rect.minX = Math.min(rect.minX, g.dx + pad - TILE);
    rect.maxX = Math.max(rect.maxX, g.dx + pad + g.w + TILE);
    rect.minY = Math.min(rect.minY, g.actualY + g.machineMinY - TILE);
    rect.maxY = Math.max(rect.maxY, g.actualY + g.machineMaxY + TILE);
  }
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
const allEntries = [...placed.flatMap((g) => g.objects.map((o) => ({ objects: [o] }))), ...floors.map((f) => ({ objects: f.objects })), ...power.poles, ...power.wires, ...signs.map((s) => ({ objects: s.objects }))];
// 提示牌 X 可能超出机器布局 bounds（错开的牌位），设计尺寸要覆盖它们，否则游戏里牌可能被裁在蓝图外。
// 只影响 header.designerDimension；地板已在上面用原 bounds 铺好，不会在牌下方多铺砖。
const signXs = signs.map((s) => s.objects[0].transform.translation.x);
const signBounds = {
  ...bounds,
  minX: Math.min(bounds.minX, Math.min(...signXs) - SIGN_HALF_W),
  maxX: Math.max(bounds.maxX, Math.max(...signXs) + SIGN_HALF_W),
};
const blueprint = assemble(schema, game, allEntries, { bounds: signBounds, z: Math.ceil(zTop / 800) + 1 });
const { sbp, cfg } = write(blueprint);

// 9. 自检（回读/引用/后缀 + 碎片数）
const verifyProblems = verify(schema, game, sbp, cfg, [], [...placed.flatMap((g) => g.objects.map((o) => ({ objects: [o] }))), ...floors, ...power.poles, ...power.wires, ...signs.map((s) => ({ objects: s.objects }))]);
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
  // entries：每组一个完整 entry（对象 instanceName 列表 + bounds），供 gen-wire 用 collectPorts 找块对外自由端口。
  // runGroup/row/machineMinX/MaxX 是布线识别"同组（紧邻机器）"的权威字段——避免用 bbox gap 误连跨行块。
  const entryMap = placed.map((g, idx) => ({
    item: g.step.item, slug: g.step.machine, layer: g.layerIdx, group: idx,
    runGroup: g.runGroup ?? 0, row: g.rowIdx,
    machineMinX: g.machineMinX, machineMaxX: g.machineMaxX,
    bounds: { minX: g.dx, minY: g.south, maxX: g.dx + g.w, maxY: g.south + g.d },
    objects: g.objects.map((o) => o.instanceName),
  }));
  fs.writeFileSync(`tmp/${name}-layout.json`, JSON.stringify({
    layers: layers.map((l) => ({ tier: l.tier, base: l.base, h: l.h, rows: l.rows.length })),
    groups: placed.map((g) => ({ item: g.step.item, count: g.clocks.length, bottom: g.bottom, layer: g.layerIdx, runGroup: g.runGroup ?? 0, row: g.rowIdx })),
    machines: machineMap,
    entries: entryMap,
  }, null, 1));
}

console.log(`${name}: ${plan.length} 产品 / ${groups.length} 组 / ${layers.length} 层 → ${Math.round((bounds.maxX - bounds.minX) / 100)}×${Math.round((bounds.maxY - bounds.minY) / 100)} m`);
for (const [i, l] of layers.entries()) console.log(`  第 ${i} 层 z=${l.base / 100}..${(l.base + l.h) / 100} m / ${l.tier === 0 ? '液体(最底)' : '其余'} / ${l.rows.length} 排`);
console.log(`  对象 ${back.objects.length} / 地板 ${floors.length} / 电线杆 ${power.poles.length} / 电线 ${power.wires.length} / 删除空网 ${pruned} / 提示牌 ${signs.length}`);
if (issues.length) { console.error(`问题 ${issues.length}:\n  ${issues.slice(0, 15).join('\n  ')}`); process.exit(2); }
console.log('自检通过');
fs.mkdirSync(GAME_DIR, { recursive: true });
fs.copyFileSync(out, path.join(GAME_DIR, `${name}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, `${name}.sbpcfg`));
console.log(`已放入游戏目录: ${GAME_DIR}\\${name}.sbp`);
