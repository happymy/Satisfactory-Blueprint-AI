// 从 FactorioLab CSV 生成一张蓝图（当前只摆机器，还没有带子/地基）。
// 用法: node scripts/gen.mjs [目标物品] [CSV路径]
// 默认只取目标物品及其上游依赖，避免一眼生成 500 台机器的整厂。
import fs from 'node:fs';
import path from 'node:path';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { layout, findOverlaps } from '../src/lib/layout.js';
import { buildMachine, assemble, write, verify, FOUNDATION_CM } from '../src/lib/blueprint.js';
import { addPower } from '../src/lib/power.js';
import { addFloor } from '../src/lib/foundation.js';

const target = process.argv[2] ?? 'reinforced-iron-plate';
const csvFile = process.argv[3] ?? 'doc/factoriolab_list.csv';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));
const { steps, problems } = buildSpec(csv, game);
if (problems.length) {
  console.error(`生产计划有问题：\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

// 从目标物品往回找上游：只要它的输入以及输入的输入……
const byItem = new Map(steps.map((s) => [s.item, s]));
if (!byItem.has(target)) {
  console.error(`CSV 里没有 ${target}。可用：${[...byItem.keys()].join(', ')}`);
  process.exit(1);
}
const needed = new Set();
const visit = (item) => {
  if (needed.has(item)) return;
  const step = byItem.get(item);
  if (!step || step.raw) return; // 原料（采矿/抽水）不在本蓝图的加工范围内
  needed.add(item);
  for (const i of step.inputs) visit(i.item);
};
visit(target);

const plan = steps.filter((s) => needed.has(s.item));
const unsupported = plan.filter((s) => !schema.machines[s.machinePath]);
if (unsupported.length) {
  console.error(`schema 缺样本，无法生成：${unsupported.map((s) => s.machineName).join(', ')}`);
  process.exit(1);
}

// 每台机器一份条目（同一工段按台数复制）
const entries = plan.flatMap((s) =>
  Array.from({ length: s.count }, () => ({ slug: s.machine, recipe: s.recipe, clock: s.clock })),
);
const { placements, bounds } = layout(entries, game);
const overlaps = findOverlaps(placements);
if (overlaps.length) {
  console.error(`布局自检失败：${overlaps.length} 对机器重叠，例如 ${overlaps[0].map((e) => e.slug).join(' × ')}`);
  process.exit(1);
}

let serial = 100000000;
const machines = placements.map((p) =>
  buildMachine(schema, game, {
    slug: p.entry.slug,
    recipe: p.entry.recipe,
    clock: p.entry.clock,
    position: p.position,
    serial: (serial += 100),
  }),
);
const power = addPower(schema, {
  machines,
  placements,
  bounds,
  serial: () => (serial += 100),
});
if (power.problems.length) {
  console.error(`接线有问题：\n  ${power.problems.join('\n  ')}`);
  process.exit(1);
}

const floor = addFloor(schema, { bounds: power.bounds, serial: () => (serial += 100) });

const entities = [...machines, ...power.poles, ...power.wires, ...floor.tiles];
const blueprint = assemble(schema, game, entities, { bounds: floor.bounds });
const { sbp, cfg } = write(blueprint);
const verifyProblems = verify(schema, game, sbp, cfg, machines, [...power.poles, ...power.wires, ...floor.tiles]);

const outDir = path.join('tmp', 'gen');
fs.mkdirSync(outDir, { recursive: true });
const base = path.join(outDir, target);
fs.writeFileSync(`${base}.sbp`, sbp);
fs.writeFileSync(`${base}.sbpcfg`, cfg);

const cells = (cm) => (cm / FOUNDATION_CM).toFixed(1);
console.log(`目标 ${target}：${plan.length} 个工段 / ${entries.length} 台机器`);
for (const s of plan) {
  console.log(`  ${s.item.padEnd(24)} ${s.machineName.padEnd(20)} ${String(s.count).padStart(3)} 台 × ${(s.clock * 100).toFixed(1)}%`);
}
console.log(
  `\n占地 ${cells(floor.bounds.maxX - floor.bounds.minX)} × ${cells(floor.bounds.maxY - floor.bounds.minY)} 格（${((floor.bounds.maxX - floor.bounds.minX) / 100).toFixed(0)} × ${((floor.bounds.maxY - floor.bounds.minY) / 100).toFixed(0)} m）`,
);
console.log(`电线杆 ${power.stats.poles} 根 / 电线 ${power.stats.wires} 根 / 地基 ${floor.stats.tiles} 块（${floor.stats.columns}×${floor.stats.rows}）`);
console.log(`尺寸 ${blueprint.header.designerDimension.x}×${blueprint.header.designerDimension.y}×${blueprint.header.designerDimension.z} 格`);
console.log(`对象 ${blueprint.objects.length} 个 → ${base}.sbp`);

if (verifyProblems.length) {
  console.error(`\n回读自检失败：\n  ${verifyProblems.join('\n  ')}`);
  process.exit(1);
}
console.log('回读自检通过');
