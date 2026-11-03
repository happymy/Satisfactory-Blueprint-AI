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
import { addBelts, corridorRoute, findBeltCrossings, machinePorts } from '../src/lib/belt.js';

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

// 每台机器一份条目（同一工段按台数复制）。按依赖深度排序：上游在前，物料沿 +y 流
const depth = new Map();
const depthOf = (item) => {
  if (depth.has(item)) return depth.get(item);
  const step = byItem.get(item);
  if (!step || step.raw) return 0;
  depth.set(item, 0); // 防环
  const d = 1 + Math.max(0, ...step.inputs.map((i) => depthOf(i.item)));
  depth.set(item, d);
  return d;
};
const planSorted = [...plan].sort((a, b) => depthOf(a.item) - depthOf(b.item));
const entries = planSorted.flatMap((s) =>
  Array.from({ length: s.count }, () => ({ item: s.item, slug: s.machine, recipe: s.recipe, clock: s.clock })),
);
const trial = layout(entries, game);

// M3：先只做 1:1 的带子链路（两端都有可用端口），分流/合流后面再做
const ports = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const portsOf = (buildPath) => machinePorts(ports, buildPath);
const world = (p, off) => ({ x: p.position.x + off.x, y: p.position.y + off.y, z: p.position.z + off.z });

// 走廊车道：索引 -1 = 第一行上方，rows.length-1 = 最后一行下方
const laneFor = (rows, aisleIndex) =>
  aisleIndex < 0
    ? rows[0].minY - 300
    : aisleIndex >= rows.length - 1
      ? rows.at(-1).maxY + 300
      : (rows[aisleIndex].maxY + rows[aisleIndex + 1].minY) / 2;

/** 每台机器最多用一遍端口；1:1 直连，上游不够就断在那里。 */
function planLinks(placements, rows) {
  const byItemAt = new Map();
  for (const p of placements) {
    if (!byItemAt.has(p.entry.item)) byItemAt.set(p.entry.item, []);
    byItemAt.get(p.entry.item).push(p);
  }
  const usedOut = new Map();
  const usedIn = new Map();
  const takePort = (map, p, list) => {
    const set = map.get(p) ?? new Set();
    const port = list.find((x) => !set.has(x.name));
    if (!port) return null;
    set.add(port.name);
    map.set(p, set);
    return port;
  };

  const drafts = [];
  for (const step of planSorted) {
    const downs = byItemAt.get(step.item) ?? [];
    for (const input of step.inputs) {
      const upstream = byItem.get(input.item);
      if (!upstream || upstream.raw) continue;
      const outs = portsOf(upstream.machinePath).filter((p) => p.dir === 'out');
      const ins = portsOf(step.machinePath).filter((p) => p.dir === 'in');
      if (!outs.length || !ins.length) continue;
      const ups = byItemAt.get(input.item) ?? [];
      for (const down of downs) {
        const up = ups.find((p) => outs.some((o) => !usedOut.get(p)?.has(o.name)));
        if (!up) break;
        const outPort = takePort(usedOut, up, outs);
        const inPort = takePort(usedIn, down, ins);
        if (!outPort || !inPort) break;
        drafts.push({
          up,
          down,
          outPort,
          inPort,
          aisleFrom: up.row, // 输出口朝 +y：下到本行下方的走廊
          aisleTo: down.row - 1, // 输入口朝 -y：从目标行上方的走廊进来
          flow: input.rate / downs.length,
          start: world(up, outPort.offset),
          end: world(down, inPort.offset),
        });
      }
    }
  }
  return drafts;
}

// 走廊宽度按"最挤的那条走廊"里同时存在的带子数定（每条带子 200 cm 一条车道）
const trialLinks = planLinks(trial.placements, trial.rows);
const aisleUse = new Map();
for (const d of trialLinks) {
  for (const a of new Set([d.aisleFrom, d.aisleTo])) aisleUse.set(a, (aisleUse.get(a) ?? 0) + 1);
}
const aisle = Math.max(600, ...[...aisleUse.values()].map((n) => n * 200 + 400));

const { placements, rows, bounds } = layout(entries, game, { aisle });
const overlaps = findOverlaps(placements);
if (overlaps.length) {
  console.error(`布局自检失败：${overlaps.length} 对机器重叠，例如 ${overlaps[0].map((e) => e.slug).join(' × ')}`);
  process.exit(1);
}

let serial = 100000000;
const built = placements.map((p) => ({
  ...p,
  machine: buildMachine(schema, game, {
    slug: p.entry.slug,
    recipe: p.entry.recipe,
    clock: p.entry.clock,
    position: p.position,
    serial: (serial += 100),
  }),
}));
const machines = built.map((b) => b.machine);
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

// 每条链路在走廊里占一条车道、在竖向通道里占一个槽位，互不重叠
const drafts = planLinks(placements, rows);
const aisleCount = new Map();
for (const d of drafts) {
  for (const a of new Set([d.aisleFrom, d.aisleTo])) aisleCount.set(a, (aisleCount.get(a) ?? 0) + 1);
}
const aisleSlot = new Map();
const sideSlot = new Map([[1, 0], [-1, 0]]);
const links = drafts.map((d) => {
  const laneOffset = (aisleIndex) => {
    const slot = aisleSlot.get(aisleIndex) ?? 0;
    aisleSlot.set(aisleIndex, slot + 1);
    return slot * 200 - ((aisleCount.get(aisleIndex) - 1) * 200) / 2;
  };
  const fromLaneY = laneFor(rows, d.aisleFrom) + laneOffset(d.aisleFrom);
  const toLaneY =
    d.aisleTo === d.aisleFrom ? fromLaneY : laneFor(rows, d.aisleTo) + laneOffset(d.aisleTo);

  const rightX = bounds.maxX + 400;
  const leftX = bounds.minX - 400;
  const costRight = Math.abs(d.start.x - rightX) + Math.abs(d.end.x - rightX);
  const costLeft = Math.abs(d.start.x - leftX) + Math.abs(d.end.x - leftX);
  const side = costRight <= costLeft ? 1 : -1;
  const corridorX = (side === 1 ? rightX : leftX) + side * sideSlot.get(side) * 200;
  sideSlot.set(side, sideSlot.get(side) + 1);

  return {
    points: corridorRoute(d.start, d.end, { fromLaneY, toLaneY, corridorX }),
    flow: d.flow,
    from: { entity: built[placements.indexOf(d.up)].machine, port: d.outPort.name },
    to: { entity: built[placements.indexOf(d.down)].machine, port: d.inPort.name },
  };
});
const corridorPad = Math.max(sideSlot.get(1), sideSlot.get(-1)) * 200 + 400;

const beltResult = addBelts(schema, game, { links, serial: () => (serial += 100) });
const crossings = findBeltCrossings(beltResult.belts, machines, game);
if (beltResult.problems.length || crossings.length) {
  console.error(`走带有问题：\n  ${[...beltResult.problems, ...crossings.slice(0, 5)].join('\n  ')}`);
  process.exit(1);
}

const floor = addFloor(schema, {
  bounds: {
    minX: bounds.minX - corridorPad,
    maxX: bounds.maxX + corridorPad,
    minY: bounds.minY - 600,
    maxY: bounds.maxY + 600,
  },
  serial: () => (serial += 100),
});

const entities = [...machines, ...power.poles, ...power.wires, ...beltResult.belts, ...floor.tiles];
const blueprint = assemble(schema, game, entities, { bounds: floor.bounds });
const { sbp, cfg } = write(blueprint);
const verifyProblems = verify(schema, game, sbp, cfg, machines, [
  ...power.poles,
  ...power.wires,
  ...beltResult.belts,
  ...floor.tiles,
]);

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
console.log(`机器 ${rows.length} 行 / 走廊宽 ${(aisle / 100).toFixed(1)} m（最挤 ${Math.max(...aisleUse.values())} 根带子）`);
console.log(
  `传送带 ${beltResult.stats.belts} 根（${Object.entries(beltResult.stats.levels).map(([k, v]) => `Mk${k}×${v}`).join(' ')}）/ 总长 ${(beltResult.stats.length / 100).toFixed(0)} m / ${links.length} 条链路`,
);
console.log(`尺寸 ${blueprint.header.designerDimension.x}×${blueprint.header.designerDimension.y}×${blueprint.header.designerDimension.z} 格`);
console.log(`对象 ${blueprint.objects.length} 个 → ${base}.sbp`);

if (verifyProblems.length) {
  console.error(`\n回读自检失败：\n  ${verifyProblems.join('\n  ')}`);
  process.exit(1);
}
console.log('回读自检通过');
