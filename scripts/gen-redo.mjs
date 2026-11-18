// 新引擎主脚本（对应 doc/布局布线规则-重写.md）：**纯摆位，零布线**。
// 同配方机器按运力拆成若干组，每组内横向一字排开（下对齐）；组间/跨产品不连任何线，
// 带子/管道/电/地板全部由玩家在游戏里接。
// 用法: node scripts/gen-redo.mjs <CSV路径> [--name redo] [--size 160] [--dump]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { buildMachine, assemble, write, verify } from '../src/lib/blueprint.js';
import { layoutRedo, FLUIDS, MAP_FLUIDS, mustBottom } from '../src/lib/layout-redo.js';

const argOf = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const csvFile = process.argv[2];
if (!csvFile) { console.error('用法: node scripts/gen-redo.mjs <CSV路径> [--name redo] [--size 160] [--dump]'); process.exit(1); }
const name = argOf('name', 'redo');
const sizeM = Number(argOf('size', '160'));
const GAME_DIR = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const CAP_SOLID = 1200; // Mk6 传送带 /min
const CAP_FLUID = 600; // Mk2 管道 /min

// ---- 1. CSV → spec
const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));
const spec = buildSpec(csv, game);
if (spec.problems.length) { console.error('spec 问题:', spec.problems.slice(0, 10)); process.exit(1); }

// ---- 2. 依赖深度（拓扑序，上游在前）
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

// ---- 3. 按运力把每个 step 的机器拆成若干组
// 一组 = 若干台同配方机器横向串接（玩家来接），组内输入输出总量不超过运力上限；超了就再分一组。
// 单台机器的进出流量按它自己的时钟算：recipe.in/out 每份 × 该台的产能倍率。
const NO_RECIPE = new Set(['nuclear-power-plant']);
const yawOf = (machine) =>
  /OilRefinery|GeneratorNuclear/.test(game.machines[machine].buildPath) ? 180 : 0;

const groups = [];
for (const s of plan) {
  const rec = game.recipes[s.recipe];
  // 每台满速时的最大进出流量（取所有 in/out 里最大的那个，决定该台要用多粗的带/管）
  const perMachineFlow = (clock) => {
    let f = 0;
    for (const [item, n] of [...Object.entries(rec.in), ...Object.entries(rec.out)]) {
      const perCraftPerMin = (n * 60) / rec.time; // 100% 时每分钟
      const flow = perCraftPerMin * clock;
      f = Math.max(f, flow / (FLUIDS.has(item) ? CAP_FLUID : CAP_SOLID)); // 占运力的比例
    }
    return f; // 单位：占一根满级带/管的比例
  };
  // 贪心装箱：一台台往当前组装，装到快满（≤1）就开新组
  let cur = [];
  const flush = () => { if (cur.length) { groups.push({ step: s, clocks: cur.slice(), yaw: yawOf(s.machine) }); cur = []; } };
  for (const clock of s.clocks) {
    const use = perMachineFlow(clock);
    if (cur.length && cur.reduce((a, c) => a + perMachineFlow(c), 0) + use > 1) flush();
    cur.push(clock);
  }
  flush();
}

// ---- 4. 布局（纯摆位）
const layout = layoutRedo(groups, game, { size: Math.round(sizeM * 100), pad: 200, gap: 800, aisle: 800, inner: 100 });
if (layout.problems.length) { console.error('布局问题:', layout.problems); process.exit(1); }
const { entries, layers, bounds } = layout;

// ---- 5. 造机器（裸机，朝向由布局给定）
let serialNo = 500000;
const serial = () => serialNo++;
const machines = [];
const entObjs = [];
for (const e of entries) {
  const m = buildMachine(schema, game, {
    slug: e.step.machine,
    recipe: NO_RECIPE.has(e.step.machine) ? null : e.step.recipe,
    clock: e.clock,
    position: e.position,
    yaw: e.yaw,
    serial: serial(),
  });
  e.objects = m.objects;
  e.clocks = [e.clock]; // shareOf 用：本台时钟 / 本产品总时钟
  machines.push(m);
  entObjs.push(...m.objects);
}

// ---- 6. 组装 + 写出（无电力/地板/布线）
const blueprint = assemble(schema, game, entObjs.map((o) => ({ objects: [o] })), {
  bounds, z: Math.ceil((layers.at(-1)?.base + layers.at(-1)?.h ?? 800) / 800) + 1,
});
const { sbp, cfg } = write(blueprint);

// ---- 7. 自检
const problems = verify(schema, game, sbp, cfg, machines, []);
// 朝向统一
for (const e of entries) {
  const want = yawOf(e.step.machine);
  if (e.yaw !== want) problems.push(`${e.step.item} yaw=${e.yaw} 期望 ${want}`);
}
// 分层：有液体输出/吃中间液体的必须在最底档
for (const e of entries) {
  if (mustBottom(e.step) && layers[e.layer].tier !== 0) problems.push(`${e.step.item} 应在最底档却在层 ${e.layer}`);
}
// 同层机器包围盒不压占
for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
  const a = entries[i], b = entries[j];
  if (a.layer !== b.layer) continue;
  const A = a.bounds, B = b.bounds;
  if (A.minX < B.maxX && B.minX < A.maxX && A.minY < B.maxY && B.minY < A.maxY) problems.push(`同层压占: ${a.step.item} / ${b.step.item}`);
}
// 下对齐：同排机器的净空盒南边界（bounds.minY）应一致
for (const layer of layers) for (let ri = 0; ri < layer.rows.length; ri++) {
  const rowE = entries.filter((e) => e.layer === layers.indexOf(layer) && e.row === ri);
  const ys = rowE.map((e) => Math.round(e.bounds.minY));
  if (new Set(ys).size > 1) problems.push(`层 ${layers.indexOf(layer)} 排 ${ri} 未下对齐: ${[...new Set(ys)].join(',')}`);
}

fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp); fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
if (process.argv.includes('--dump')) {
  fs.writeFileSync(`tmp/${name}-layout.json`, JSON.stringify({
    layers: layers.map((l) => ({ tier: l.tier, base: l.base, h: l.h, rows: l.rows.length })),
    entries: entries.map((e) => ({ item: e.step.item, machine: e.step.machine, layer: e.layer, row: e.row, yaw: e.yaw, clock: +e.clock.toFixed(3), group: e.groupIndex, bounds: e.bounds })),
  }, null, 1));
}

console.log(`${name}: ${plan.length} 产品 / ${groups.length} 组 / ${entries.length} 台 / ${layers.length} 层 → ${Math.round((bounds.maxX - bounds.minX) / 100)}×${Math.round((bounds.maxY - bounds.minY) / 100)} m`);
for (const [i, l] of layers.entries()) console.log(`  第 ${i} 层 z=${l.base / 100}..${(l.base + l.h) / 100} m / ${l.tier === 0 ? '液体(最底)' : '其余'} / ${l.rows.length} 排 / ${entries.filter((e) => e.layer === i).length} 台`);
console.log(`  对象 ${blueprint.objects.length}（纯机器，无带/管/电/地板）`);
if (problems.length) { console.error(`自检失败 ${problems.length}:\n  ${problems.slice(0, 15).join('\n  ')}`); process.exit(2); }
console.log('自检通过');
fs.mkdirSync(GAME_DIR, { recursive: true });
fs.copyFileSync(out, path.join(GAME_DIR, `${name}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, `${name}.sbpcfg`));
console.log(`已放入游戏目录: ${GAME_DIR}\\${name}.sbp`);
