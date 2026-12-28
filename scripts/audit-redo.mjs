// 核对生成蓝图与 CSV 的规格是否相符：机器数、配方、时钟、能量碎片、超频。
// 用法: node scripts/audit-redo.mjs <CSV> <蓝图.sbp>
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const { parseFactoriolabCsv } = await import('../src/lib/csv.js');
const { buildSpec } = await import('../src/lib/spec.js');
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const csvFile = process.argv[2] ?? 'demo/factoriolab_list 核电优化配方.csv';
const sbpFile = process.argv[3] ?? 'tmp/gen/group-nuke.sbp';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));
const spec = buildSpec(csv, game);
const bp = Parser.ParseBlueprintFiles('audit', ab(fs.readFileSync(sbpFile)), ab(fs.readFileSync(sbpFile.replace(/\.sbp$/, '.sbpcfg'))), { throwErrors: true });

const problems = [...spec.problems];

// ---- 1. 总机器数（非 raw 工段的 count 之和）
const expectedTotal = spec.steps.filter((s) => !s.raw).reduce((n, s) => n + s.count, 0);
const machineCls = new Set(Object.values(game.machines).map((m) => m.buildPath.split('.').pop()));
const actualMachines = bp.objects.filter((o) => o.transform && machineCls.has((o.typePath ?? '').split('.').pop()));
// 只算生产机器（有 mPendingPotential 或 mCurrentRecipe）
const prodMachines = actualMachines.filter((o) => o.properties?.mPendingPotential || o.properties?.mCurrentRecipe);
console.log(`总机器数: CSV 期望 ${expectedTotal}, 蓝图实际 ${prodMachines.length} ${expectedTotal === prodMachines.length ? '✓' : '✗'}`);
if (expectedTotal !== prodMachines.length) problems.push(`机器数不符 ${expectedTotal} != ${prodMachines.length}`);

// ---- 2. 按配方统计机器数（期望：每个 recipe 的 count；实际：蓝图里 mCurrentRecipe === 该 recipe 的机器数）
const recipeCount = new Map(); // recipePath -> expect count
const nuclearPath = game.machines['nuclear-power-plant'].buildPath;
const nuclearClocks = [];
for (const s of spec.steps.filter((x) => !x.raw)) {
  // 铀、钚工段的裸机没有 mCurrentRecipe，只能按同一机型合并核对。
  if (s.machinePath === nuclearPath) { nuclearClocks.push(...s.clocks); continue; }
  const path = s.recipePath;
  if (!path) continue;
  recipeCount.set(path, (recipeCount.get(path) ?? 0) + s.count);
}
const actualRecipeCount = new Map();
for (const o of prodMachines) {
  const rp = o.properties.mCurrentRecipe?.value?.pathName;
  if (rp) actualRecipeCount.set(rp, (actualRecipeCount.get(rp) ?? 0) + 1);
}
let recipeMismatch = 0;
for (const [path, exp] of recipeCount) {
  const act = actualRecipeCount.get(path) ?? 0;
  if (exp !== act) { recipeMismatch++; if (recipeMismatch <= 12) console.log(`  配方机器数不符 ${path.split('/').pop()}: 期望 ${exp}, 实际 ${act}`); }
}
console.log(`配方机器数: ${recipeCount.size} 个配方, 不符 ${recipeMismatch} ${recipeMismatch === 0 ? '✓' : '✗'}`);
if (recipeMismatch) problems.push(`${recipeMismatch} 个配方机器数不符`);
const nuclear = prodMachines.filter(o => o.typePath === nuclearPath);
if (nuclearClocks.length || nuclear.length) {
  console.log(`核电站(无配方): 期望 ${nuclearClocks.length}, 实际 ${nuclear.length} ${nuclearClocks.length === nuclear.length ? '✓' : '✗'}`);
  if (nuclearClocks.length !== nuclear.length) problems.push(`核电站数不符 ${nuclearClocks.length} != ${nuclear.length}`);
}

// ---- 3. 时钟（超频）：期望每台时钟分布（clocks 数组），实际蓝图 mPendingPotential
// 按配方分组比对：每个 recipe 的时钟多重集
const shardsFor = (clock) => (clock <= 1 ? 0 : Math.ceil((clock - 1) / 0.5));
const clockMismatch = [];
function checkClocks(item, clocks, machines) {
  const wantClocks = clocks.slice().sort((a, b) => a - b);
  const got = machines.map((o) => o.properties.mPendingPotential?.value ?? 1).sort((a, b) => a - b);
  if (wantClocks.length !== got.length) return; // 已在上面报
  for (let i = 0; i < wantClocks.length; i++) {
    if (Math.abs(wantClocks[i] - got[i]) > 1e-3) { clockMismatch.push(`${item}: 期望 ${wantClocks[i].toFixed(2)}, 实际 ${got[i].toFixed(2)}`); break; }
  }
}
checkClocks('nuclear-power-plant', nuclearClocks, nuclear);
for (const s of spec.steps) {
  if (s.raw || s.machinePath === nuclearPath || !s.recipePath) continue;
  checkClocks(s.item, s.clocks, prodMachines.filter(o => o.properties.mCurrentRecipe?.value?.pathName === s.recipePath));
}
console.log(`时钟分布: ${clockMismatch.length} 个工段不符 ${clockMismatch.length === 0 ? '✓' : '✗'}`);
for (const m of clockMismatch.slice(0, 10)) console.log('  ' + m);
if (clockMismatch.length) problems.push(`${clockMismatch.length} 个工段时钟不符`);

// ---- 4. 能量碎片：超频机器要按时钟填够碎片
let shardOk = 0, shardBad = 0, clockedCount = 0;
const byName = new Map(bp.objects.map((o) => [o.instanceName, o]));
for (const o of prodMachines) {
  const clock = o.properties.mPendingPotential?.value ?? 1;
  const invPath = o.properties.mInventoryPotential?.value?.pathName;
  const inv = invPath ? byName.get(invPath) : null;
  const shards = (inv?.properties?.mInventoryStacks?.values ?? []).reduce((n, v) => n + (v.properties?.NumItems?.value || 0), 0);
  if (clock > 1) { clockedCount++; if (shards === shardsFor(clock)) shardOk++; else shardBad++; }
  else if (shards > 0) shardBad++;
}
console.log(`能量碎片: 超频机器 ${clockedCount} 台, 碎片数正确 ${shardOk}, 错误 ${shardBad} ${shardBad === 0 ? '✓' : '✗'}`);
if (shardBad) problems.push(`${shardBad} 台机器碎片数不符`);

// ---- 5. 目标产物：CSV 的 targets
console.log(`\nCSV 目标产物: ${csv.targets.map((t) => `${t.item}@${t.rate}`).join(', ')}`);

console.log(`\n${problems.length ? '核对失败:\n  ' + problems.join('\n  ') : '全部核对通过 ✓'}`);
if (problems.length) process.exitCode = 1;
