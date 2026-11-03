// M2 打样：用 src/lib/blueprint.js 凭空造机器并按网格摆放，产物供游戏内验证。
// 用法: node scripts/spike-m2.mjs   → tmp/m2/机器摆放测试.sbp
import fs from 'node:fs';
import path from 'node:path';
import { CELL, buildMachine, assemble, write, verify } from '../src/lib/blueprint.js';
import { addPower } from '../src/lib/power.js';

const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));

const layout = [
  { slug: 'constructor-id', recipe: 'iron-plate', clock: 1.0, cell: [0, 0] },
  { slug: 'constructor-id', recipe: 'iron-plate', clock: 2.5, cell: [1, 0] },
  { slug: 'constructor-id', recipe: 'iron-rod', clock: 0.5, cell: [2, 0] },
  { slug: 'assembler', recipe: 'reinforced-iron-plate', clock: 1.5, cell: [0, 1] },
  { slug: 'assembler', recipe: 'reinforced-iron-plate', clock: 1.75, cell: [1, 1] },
  { slug: 'foundry', recipe: 'steel-ingot', clock: 2.0, cell: [2, 1] },
  { slug: 'refinery', recipe: 'plastic', clock: 2.5, cell: [0, 2] },
  { slug: 'manufacturer', recipe: 'computer', clock: 1.25, cell: [1, 2] },
  { slug: 'converter', recipe: 'iron-ore-coal', clock: 1.5, cell: [2, 2] },
  { slug: 'quantum-encoder', recipe: 'power-shard-synthetic', clock: 1.0, cell: [0, 3] },
];

let serial = 100000000;
const machines = layout.map((item) =>
  buildMachine(schema, game, {
    slug: item.slug,
    recipe: item.recipe,
    clock: item.clock,
    position: { x: item.cell[0] * CELL, y: item.cell[1] * CELL, z: 0 },
    serial: (serial += 100),
  }),
);
for (const m of machines) {
  console.log(
    `${game.machines[m.slug].name.padEnd(14)} ${game.recipes[m.recipe].name.padEnd(22)} ${m.clock.toFixed(2)}x  碎片 ${m.shards}`,
  );
}

// 接线打样：三行三种机器，验证"一根杆带多台 + 杆间串联"以及
// 样本机器原本没接电时补写 mWires 的路径（转换器/粒子加速器就是这种）
const placements = layout.map((item, i) => {
  const x = item.cell[0] * CELL;
  const y = item.cell[1] * CELL;
  return {
    entry: item,
    position: { x, y, z: 0 },
    aabb: { minX: x - CELL / 2, minY: y - CELL / 2, maxX: x + CELL / 2, maxY: y + CELL / 2, minZ: 0, maxZ: 0 },
    row: item.cell[1],
  };
});
const power = addPower(schema, { machines, placements, bounds: { minX: 0, minY: 0, maxX: CELL * 3, maxY: CELL * 4 }, serial: () => (serial += 100) });
if (power.problems.length) console.log(`接线问题：${power.problems.join('；')}`);

const blueprint = assemble(schema, game, [...machines, ...power.poles, ...power.wires]);
const { sbp, cfg } = write(blueprint);
const problems = verify(schema, game, sbp, cfg, machines, [...power.poles, ...power.wires]);

const outDir = path.join('tmp', 'm2');fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, '机器摆放测试.sbp'), sbp);
fs.writeFileSync(path.join(outDir, '机器摆放测试.sbpcfg'), cfg);

console.log(
  `\n对象 ${blueprint.objects.length} 个，机器 ${machines.length} 台，电线杆 ${power.stats.poles} 根 / 电线 ${power.stats.wires} 根 → tmp/m2/机器摆放测试.sbp`,
);
console.log(
  `尺寸 ${blueprint.header.designerDimension.x}×${blueprint.header.designerDimension.y}×${blueprint.header.designerDimension.z} 格`,
);
if (problems.length) {
  console.log(`自检失败:\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
} else {
  console.log('自检通过：机器数/配方/时钟/碎片/坐标一致');
}
