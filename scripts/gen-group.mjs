// 终版生成器：整块搬小蓝图模板（块内带子/管道/地板原样保留）+ 地板 + 电力 + 超频碎片。
// 布局按重写规则：朝向统一（不转90°）、同产品按运力拆组、整组横向紧挨、液体分档、下对齐。
// 用法: node scripts/gen-group.mjs <CSV> [--name group] [--tpl-dir <目录>] [--size 120] [--dump] [--dir <目录>]
import fs from 'node:fs';
import { runGenerator } from './blueprint-output.mjs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { assemble, write, verify, buildMachine, cloneSample } from '../src/lib/blueprint.js';
import { addBelts } from '../src/lib/belt.js';
import { nuclearBranch } from '../src/lib/routing-ports.js';
import { addFloor, TILE } from '../src/lib/foundation.js';
import { addPower, linkFloors, auditPower } from '../src/lib/power.js';
import { paintPipe } from '../src/lib/pipe.js';
import { paintEntryPipes } from '../src/lib/paint-fluids.js';
import { findEmptyNetActors } from '../src/lib/prune-empty-nets.js';
import { addSign, SIGN_SCALE } from '../src/lib/sign.js';
import { FLUIDS, MAP_FLUIDS, fluidsOf, mustBottom } from '../src/lib/layout-redo.js';
import { loadTemplate, placeTemplate, turner } from '../src/lib/template-block.js';
import { makeNormalizer } from '../src/lib/version-normalize.js';

runGenerator('group', ({csv:csvFile,name,tplDir,size,dump,stage,read,out:stem,layoutPath,protectTemplates}) => {
const pad = 200; // 组四周留白（cm/边）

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
stage('CSV');
const csv = parseFactoriolabCsv(read(csvFile).toString('utf8'));
if (!csv.steps.length || csv.skipped.length) throw new Error('CSV 工段缺失或存在未解析行');
const spec = buildSpec(csv, game);
if (spec.problems.length) throw new Error(spec.problems.slice(0,10).join('；'));
stage('布局');
const byItem = new Map();
for (const s of spec.steps) {
  if (!byItem.has(s.item)) byItem.set(s.item,[]);
  byItem.get(s.item).push(s);
}
const memo = new Map();
const depthOf = (item, seen = new Set()) => {
  if (memo.has(item)) return memo.get(item);
  if (seen.has(item)) return 0;
  seen.add(item);
  const steps = byItem.get(item)?.filter(s=>!s.raw);
  const d = !steps?.length ? 0 : 1 + Math.max(0, ...steps.flatMap(s=>s.inputs.map(i=>depthOf(i.item,seen))));
  memo.set(item, d);
  return d;
};
const plan = spec.steps.filter((s) => !s.raw).sort((a, b) => depthOf(a.item) - depthOf(b.item) || a.item.localeCompare(b.item));
if (!plan.length) throw new Error('没有可布局的加工工段');

// 2. 净空表 + 模板缓存 + v60 规范化器（写回 v46 头必须）
stage('模板');
const clearanceOf = new Map();
for (const m of Object.values(game.machines)) if (m.buildPath && m.clearance) clearanceOf.set(m.buildPath, m.clearance);
const tplCache = new Map();
const machineClass = (slug) => game.machines[slug].buildPath.split('.').pop();
// 包装 loadTemplate：读到的模板对象先做 v60→v46 规范化（幂等，缓存后只做一次）
const loadNormTpl = (dir, file, cls) => {
  const tpl = loadTemplate(dir, file, cls, clearanceOf, tplCache, read);
  if (!tpl._normalized) { tpl.objects = tpl.objects.map((o) => normalize(structuredClone(o))); tpl._normalized = true; }
  return tpl;
};
// v46 样本提供样条/库存外壳模板（精炼厂 C 是 v60，须规范化后才能写进当前 v46 头）
const v46SrcFile = 'blueprints/satble test2/1-4阶段黑盒超市.sbp';
const v46bp = Parser.ParseBlueprintFiles('v46', toAB(read(v46SrcFile)), toAB(read(v46SrcFile.replace(/\.sbp$/, '.sbpcfg'))), { throwErrors: true });
const normalize = makeNormalizer(schema, v46bp.objects);

// 3. 每个 step 按运力拆组，每组分配模板块（块内台数 ≤ 剩余需求）
//    每条输入和输出分别核算：固体 Mk6 带 1200 / 流体 Mk2 管 600。
const groups = [];
const nextRun = new Map();
const problems = [];
function capacityRuns(s) {
  stage('布局');
  const rec = game.recipes[s.recipe];
  // 同配方各路流量均与时钟和成正比；同名进出料分属两路，不能抵扣。
  const lanes = [...Object.entries(rec.in), ...Object.entries(rec.out)].map(([item, n]) => ({
    item, rate: n * 60 / rec.time, cap: FLUIDS.has(item) ? CAP_FLUID : CAP_SOLID,
  }));
  const runs = [[]];
  let acc = 0;
  for (const [i,c] of s.clocks.entries()) {
    const over = lanes.find(p => p.rate * c > p.cap + 1e-6);
    if (over) throw new Error(`${s.item}: 单机 ${over.item} 流量 ${over.rate * c}/min 超过运力 ${over.cap}/min`);
    if ((i && s.recycle?.[i]?.from!==s.recycle?.[i-1]?.from) || lanes.some(p => p.rate * (acc + c) > p.cap + 1e-6)) { runs.push([]); acc = 0; }
    runs.at(-1).push(c); acc += c;
  }
  return runs;
}
const runsByStep=new Map(plan.map(s=>[s,capacityRuns(s)]));
const plants=plan.filter(s=>s.machine==='nuclear-power-plant');
const internalSolids=new Set(plan.flatMap(s=>s.outputs.filter(o=>!FLUIDS.has(o.item)).map(o=>o.item)));
for (const s of plan) {
  const runs=runsByStep.get(s), runCount=runs.length;
  const start=groups.length;
  // 多条满带的余料未必都有可接的合流口。能用整机直供时，保持组数和时钟序列，只提前分组。
  if (!s.recycle && runCount>=3 && !FLUIDS.has(s.item) && s.outputs.length===1) {
    const rate=s.outputs[0].rate/s.clocks.reduce((n,c)=>n+c,0);
    const amounts=plan.flatMap(t=>{
      const recipe=game.recipes[t.recipe];
      if (!recipe.in[s.item]) return [];
      return runsByStep.get(t).map(cs=>cs.reduce((n,c)=>n+c,0)*60*recipe.in[s.item]/recipe.time);
    });
    for (let i=0;i<runs.length-1;i++) {
      let sum=0;
      const cut=runs[i].findIndex(c=>{
        sum+=c*rate;
        return amounts.some(n=>Math.abs(n-sum)<0.0001);
      });
      if (cut<0) break;
      const rest=capacityRuns({...s,clocks:runs.slice(i).flat().slice(cut+1)});
      if (rest.length!==runs.length-i-1) break;
      runs[i].length=cut+1;
      runs.splice(i+1,rest.length,...rest);
      amounts.splice(amounts.findIndex(n=>Math.abs(n-sum)<0.0001),1);
    }
  }
  const runOf=runs.flatMap((cs,i)=>cs.map(()=>i));
  const firstRun=nextRun.get(s.item) ?? 0;
  const bottom = mustBottom(s);
  stage('模板');
  const files = TEMPLATES[s.machine] ?? [];
  // 贪心：每次取能装下且不超过剩余需求的最大块
  const clocks = s.clocks.slice();
  let used = 0;
  let guard = 0;
  while (used < clocks.length && guard++ < 1000) {
    const remain = clocks.length - used;
    // 块不能跨运力组：当前组的剩余台数 = 从 used 起 runOf 相同的一段长度
    const curRun = firstRun+runOf[used];
    let runRemain = 0;
    while (used + runRemain < clocks.length && runOf[used + runRemain] === runOf[used]) runRemain++;
    let chosen = null;
    for (const f of files) {
      let tpl;
      try { tpl = loadNormTpl(tplDir, f, machineClass(s.machine)); }
      catch (e) { problems.push(`${s.item}: 模板 ${f} 不可用（${e.message}）`); continue; }
      if (tpl.count <= remain && tpl.count <= runRemain) { chosen = tpl; break; }
    }
    if (!chosen && s.machine !== 'nuclear-power-plant')
      throw new Error(`${s.item}: 没有适合剩余 ${runRemain} 台 ${s.machine} 的模板。${problems.at(-1) ?? ''}`);
    if (!chosen) {
      // 无模板（含核电站）：造裸机块，每台一个，用净空盒当块尺寸
      const c = game.machines[s.machine].clearance;
      const cw = (c.max.x - c.min.x) * 100, cd = (c.max.y - c.min.y) * 100, h = (c.max.z - c.min.z) * 100;
      const n = runRemain;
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
        groups.push({ step: s, plain: true, count: k, w, d: cd, machineW: cw, originX: -boxMinX, machineMinX: 0, machineMaxX: w, machineMinY: boxMinY, machineMaxY: boxMinY + cd, topZ: h, clocks: clocks.slice(used + placedN, used + placedN + k), yaw: nukeYaw, runGroup: curRun, runCount, bottom });
        placedN += k;
      }
      used += n;
      continue;
    }
    const recycle = s.recycle?.[used] ?? undefined;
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
    if (chosen.hasFloor && (s.machine === 'quantum-encoder' || s.machine === 'converter')) {
      const bx0 = 0, bx1 = T.w; // 砖 bbox 相对 bbox minX
      const by0 = T.minY - firstRot.y, by1 = T.maxY - firstRot.y; // 砖 bbox 相对机器原点
      machineMinX = Math.min(machineMinX, bx0); machineMaxX = Math.max(machineMaxX, bx1);
      machineMinY = Math.min(machineMinY, by0); machineMaxY = Math.max(machineMaxY, by1);
    }
    const machineW = machineMaxX - machineMinX;
    groups.push({ step: s, tpl: chosen, w: T.w, d: T.d, machineW, machineMinX, machineMaxX, machineMinY, machineMaxY, topZ: chosen.topZ, clocks: gClocks, yaw, runGroup: curRun, runCount, bottom, recycle });
  }
  // 独立总线必须在排布时留出升降机走廊。保留多机模板、原料入口和回收组。
  const blocks=groups.slice(start);
  const fuel=plants.some(t=>game.recipes[t.recipe].in[s.item]);
  const uneven=s.clock>1.5*s.tailClock && s.inputs.length && s.inputs.every(i=>internalSolids.has(i.item));
  if (runCount===1 && s.count>1 && blocks.length===s.count && !s.recycle && s.outputs.length===1 &&
      !FLUIDS.has(s.item) && (fuel || uneven)) {
    let index=0;
    for (const [i,g] of blocks.entries()) {
      if (i && (fuel || g.clocks[0]!==blocks[i-1].clocks[0])) index++;
      g.runGroup=firstRun+index;
    }
    for (const g of blocks) g.runCount=index+1;
  }
  nextRun.set(s.item,firstRun+blocks[0].runCount);
}
if (problems.length) { console.warn('分组提示:', problems.slice(0, 10)); }
const templates = [...new Set([v46SrcFile,...groups.filter(g=>g.tpl).map(g=>g.tpl.source)])];
protectTemplates(templates);

// 4. 布局：液体档在底层（同种相邻），其余按依赖；整组不拆散、下对齐、四周留空间
stage('布局');
const gap = 800;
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
// 延续已开始的中间流体，先补齐目标工段的沉底依赖。先移出待排集合以截断回收环。
const pending = new Map(), active = new Set(), bottom = [];
for (const g of groups) if (g.bottom && !isTopLayer(g)) {
  if (!pending.has(g.step)) pending.set(g.step, []);
  pending.get(g.step).push(g);
}
// 回收工段同时进出同种流体，须先排独立消费端，再排回收端和主产端，避免首产首消自环。
const intermediate = item => FLUIDS.has(item) && !MAP_FLUIDS.has(item);
const returns = new Map(), downstream = new Map(), companions = new Map();
for (const source of pending.keys()) {
  const { item } = source;
  if (!intermediate(item)) continue;
  const consumers = [...pending.keys()].filter(s => s.inputs.some(i => i.item === item));
  if (consumers.length < 2) continue;
  const recycle = consumers.find(s => s.outputs.some(o => o.item === item));
  const sink = consumers.find(s => !s.outputs.some(o => o.item === item));
  if (recycle && sink) {
    returns.set(source, { sink, recycle });
    companions.set(sink, source);
    continue;
  }
  // 分支先延续中间液体，避免固体依赖把石油焦提前到燃料之前。
  const next = consumers.find(s => intermediate(s.item));
  if (!next) continue;
  downstream.set(source, next);
  if (consumers.length === 2) companions.set(next, consumers.find(s => s !== next));
}
const placeBottom = step => {
  const blocks = pending.get(step);
  if (!blocks) return;
  pending.delete(step);
  for (const input of step.inputs) for (const source of byItem.get(input.item) ?? []) placeBottom(source);
  const loop = returns.get(step);
  if (loop) {
    placeBottom(loop.sink);
    placeBottom(loop.recycle);
  }
  bottom.push(...blocks);
  for (const item of fluidsOf(step)) if (intermediate(item)) active.add(item);
  if (downstream.has(step)) placeBottom(downstream.get(step));
};
while (pending.size) {
  const steps = [...pending.keys()];
  placeBottom(steps.find(s => fluidsOf(s).some(item => active.has(item))) ?? steps.find(s => returns.has(s)) ?? steps[0]);
}
const top = groups.filter((g) => !g.bottom && !isTopLayer(g));
const topGroups = groups.filter(isTopLayer);
const blockWidth = units => {
  let x = 0, width = 0;
  for (const [i, g] of units.entries()) {
    if (i) x += between(units[i - 1], g);
    width = Math.max(width, x + g.w);
  }
  return width;
};
const packRows = (list, { noGroupSameRow = false } = {}) => {
  const rows = [];
  // 同一运力组整组换行；裸核电块允许逐块换行。
  const byRun = new Map();
  for (const g of list) {
    const key = noGroupSameRow ? g : `${g.step.item}|${g.runGroup}`;
    if (!byRun.has(key)) byRun.set(key, []);
    byRun.get(key).push(g);
  }
  // 两个相邻的分支一起换行。回收环按消费→回收→主产折返，首尾同排，中间一组可占邻排。
  const blocks = [...byRun.values()];
  let cur = [], rightX = pad, d = 0;
  const emit = () => { rows.push({ units: cur, w: rightX, d }); };
  for (const [i, units] of blocks.entries()) {
    const partner = companions.get(units[0].step);
    if (partner && units[0].runCount === 1) {
      const loop = returns.get(partner);
      const j = i + (loop ? 2 : 1), other = blocks[j];
      if (other?.[0].step === partner && other[0].runCount === 1 &&
          (!loop || blocks[i + 1][0].step === loop.recycle) && blockWidth([...units, ...other]) <= size) {
        units.push(...other);
        blocks.splice(j, 1);
      }
    }
    const width = blockWidth(units);
    // 整组可放下时只收窄外沿留白，组间净空仍由 between 保证。
    const margin = width <= size ? Math.min(pad, size - width) : pad;
    const last = cur.at(-1);
    if (last && last.dx + between(last, units[0]) + width + pad > size + 1e-6) { emit(); cur = []; rightX = pad; d = 0; }
    for (const g of units) {
      const prev = cur.at(-1);
      g.dx = prev ? prev.dx + between(prev, g) : margin;
      cur.push(g);
      rightX = Math.max(rightX, g.dx + g.w);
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

// 最顶层（核电 + 粒子加速器）：都豁免"同组同行"（占地大），统一按层宽装箱、可拆多行、彼此混排。
if (topGroups.length) {
  const npp = topGroups.filter((g) => g.step.machine === 'nuclear-power-plant');
  const particles = topGroups.filter((g) => g.step.machine === 'particle-accelerator');
  const rows = [];
  // 粒子加速器每排最多 2 台。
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
function nuclearBelts(machine,recipe,yaw) {
  const actor=machine.objects[0], result=[];
  for (const side of ['in','out']) {
    if (!Object.keys(recipe[side]).some(item=>!FLUIDS.has(item))) continue;
    const {name,path,port,position,points}=nuclearBranch(actor,side);
    const fitting=cloneSample(schema.buildings[path],{position,yaw,serial:serial()});
    const ends=[{entity:machine,port:name},{entity:fitting,port}];
    if (side==='in') ends.reverse();
    const {belts,problems}=addBelts(schema,game,{serial,links:[{from:ends[0],to:ends[1],points,flow:1200}]});
    if (problems.length || belts.length!==1) throw new Error(`核电 ${name} 短带异常：${problems.join('；')}`);
    result.push(...fitting.objects,...belts[0].objects);
  }
  return result;
}
// 底层按产消计划编号，折返时主产端与消费端同行；坐标、行号均由实际装箱决定。
const placed = [...bottom];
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
          const mx = pos.x + g.originX + i * (g.machineW + 100);
          const m = buildMachine(schema, game, { slug: g.step.machine, recipe: NO_RECIPE.has(g.step.machine) ? null : g.step.recipe, clock: g.clocks[i], position: { x: mx, y: pos.y, z: zTop }, yaw: g.yaw, serial: serial() });
          objs.push(...m.objects,...nuclearBelts(m,game.recipes[g.step.recipe],g.yaw));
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
        if (g.tpl.hasFloor && brickAnchor !== undefined) {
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
      if (!g.bottom || isTopLayer(g)) placed.push(g);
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
  const pumps = g.objects.filter(o => o.transform && /Build_PipelinePump/.test(o.typePath)).length;
  for (const m of g.machineEntities) {
    powerMachines.push(m);
    powerPlacements.push({ aabb: { minX: g.dx, minY: g.south, maxX: g.dx + g.w, maxY: g.south + g.d }, layer: g.layerIdx, row: g.rowIdx, baseZ: g.baseZ,
      pumps: m === g.machineEntities[0] ? pumps : 0 });
  }
}
const power = addPower(schema, { machines: powerMachines, placements: powerPlacements, bounds, game, serial });
if (power.problems.length) console.warn('电力提示:', power.problems.slice(0, 5));

// 6.5 按运力组出牌，牌数值取该运力组的 clocks 占比。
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
  const inText = step.inputs.map((i) => `${zh(i.item)}${fmtRate(i.rate * share)}`).join(',') || '无需物料';
  const routes = consumeGroups.get(step.item) ?? 0;
  const outText = `${(step.outputs ?? []).map((o) => `${zh(o.item)}${fmtRate(o.rate * share)}`).join(',')}${routes >= 2 ? ',' + routes + 'x' : ''}`;
  // 两块牌一起避让，保留原组中心和上下顺序。
  const nearby=signSpecs.filter(s=>Math.abs(s.y-cy)<1 && Math.abs(s.x-x)<2*SIGN_HALF_W);
  let z=zOut;
  for (const s of nearby.sort((a,b)=>a.z-b.z)) {
    if (Math.abs(s.z-z)<2*SIGN_STEP_Z) z=s.z+2*SIGN_STEP_Z;
  }
  signSpecs.push({ x, y: cy, z, inText, outText });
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
const floors = [], corners = [];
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
  if (!layerTiles.length) throw new Error(`第 ${li} 层没有可用红砖`);
  const marker=layerTiles[0].objects[0];
  paintPipe(marker,[1,0,0]);
  corners.push({...marker.transform.translation,z:layer.base});
}
const mainPole=linkFloors(schema,power,corners,serial);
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
stage('写回或复制');
const blueprint = assemble(schema, game, allEntries, { bounds: signBounds, z: Math.ceil(zTop / 800) + 1 });
const { sbp, cfg } = write(blueprint);

// 9. 自检（回读/引用/后缀 + 碎片数）
stage('审计');
const verifyProblems = verify(schema, game, sbp, cfg, [], [...placed.flatMap((g) => g.objects.map((o) => ({ objects: [o] }))), ...floors, ...power.poles, ...power.wires, ...signs.map((s) => ({ objects: s.objects }))]);
const back = Parser.ParseBlueprintFiles('v', toAB(sbp), toAB(cfg), { throwErrors: true });
const grid=auditPower(back.objects,layers,undefined,{mainPole,pendingPumps:true,
  machines:powerMachines.map(m=>({instance:m.objects[0].instanceName}))});
console.log(`  总进线杆 ${mainPole}，可达机器 ${grid.reachedMachines}，剩余接口 ${grid.free}`);
const issues = [...verifyProblems, ...broken, ...settings];
// 自检：每根电线杆脚下必须有地板砖。
// 杆原点 z = 站立平面（砖顶面），砖原点 z = 砖顶面-50（厚 100 的砖，原点在中心），故杆 z = 砖 z + 50。
for (const pole of power.poles) {
  const p = pole.objects[0].transform.translation;
  const wantTileZ = Math.round(p.z - 50);
  if (!allFloorKeys.has(`${Math.round(p.x)},${Math.round(p.y)},${wantTileZ}`)) issues.push(`电线杆 (${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}) 脚下没有地板砖（应有一块 z=${wantTileZ} 的砖）`);
}

if (issues.length) throw new Error(`自检问题 ${issues.length}：${issues.slice(0,15).join('；')}`);
stage('写回或复制');
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `${stem}.sbp`;
fs.writeFileSync(out, sbp); fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
if (dump) {
  // 机器归属映射：供步骤2组内布线用。每台机器 → {组, 产品, 层, 机器slug, 朝向}
  const machineMap = [];
  for (const [group, g] of placed.entries()) for (const m of g.machineEntities) {
    const o = m.objects.find((x) => x.properties?.mPendingPotential);
    if (!o) continue;
    const t = o.transform.translation;
    machineMap.push({ instance: o.instanceName, group, item: g.step.item, layer: g.layerIdx, slug: m.slug,
      pos: { x: t.x, y: t.y, z: t.z }, yaw: Math.round(Math.atan2(2 * ((o.transform.rotation?.w ?? 1) * (o.transform.rotation?.z ?? 0)), 1 - 2 * ((o.transform.rotation?.z ?? 0) ** 2)) * 180 / Math.PI) });
  }
  // entries：每组一个完整 entry（对象 instanceName 列表 + bounds），供 gen-wire 用 collectPorts 找块对外自由端口。
  // runGroup/row/machineMinX/MaxX 是布线识别"同组（紧邻机器）"的权威字段——避免用 bbox gap 误连跨行块。
  const entryMap = placed.map((g, idx) => ({
    item: g.step.item, recipe:g.step.recipe, slug: g.step.machine, layer: g.layerIdx, group: idx,
    runGroup: g.runGroup ?? 0, row: g.rowIdx, recycle:g.recycle,
    machineMinX: g.machineMinX, machineMaxX: g.machineMaxX,
    bounds: { minX: g.dx, minY: g.south, maxX: g.dx + g.w, maxY: g.south + g.d },
    objects: g.objects.map((o) => o.instanceName),
  }));
  fs.writeFileSync(layoutPath, JSON.stringify({
    mainPole,
    layers: layers.map((l) => ({ tier: l.tier, base: l.base, h: l.h, rows: l.rows.length })),
    groups: placed.map((g) => ({ item: g.step.item, count: g.clocks.length, bottom: g.bottom, layer: g.layerIdx, runGroup: g.runGroup ?? 0, row: g.rowIdx })),
    machines: machineMap,
    entries: entryMap,
  }, null, 1));
}

console.log(`${name}: ${plan.length} 产品 / ${groups.length} 组 / ${layers.length} 层 → ${Math.round((bounds.maxX - bounds.minX) / 100)}×${Math.round((bounds.maxY - bounds.minY) / 100)} m`);
for (const [i, l] of layers.entries()) console.log(`  第 ${i} 层 z=${l.base / 100}..${(l.base + l.h) / 100} m / ${l.tier === 0 ? '液体(最底)' : '其余'} / ${l.rows.length} 排`);
console.log(`  对象 ${back.objects.length} / 地板 ${floors.length} / 电线杆 ${power.poles.length} / 电线 ${power.wires.length} / 删除空网 ${pruned} / 提示牌 ${signs.length}`);
return {blueprint:back,gameVersion:game.version,templates,audits:['verify','auditPower'],
  checks:[['check-blueprint',out],['check-layout',out],['audit-redo',csvFile,out]]};
});
