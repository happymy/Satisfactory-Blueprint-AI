// 从 FactorioLab CSV 生成一张蓝图：机器 → 合流链 → 主干 → 分流树 → 下游，再接电、铺地基。
// 用法: node scripts/gen.mjs [目标物品] [CSV路径]
// 默认只取目标物品及其上游依赖，避免一眼生成 500 台机器的整厂。
import fs from 'node:fs';
import path from 'node:path';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec, MIN_CLOCK } from '../src/lib/spec.js';
import { layout, findOverlaps } from '../src/lib/layout.js';
import { buildMachine, assemble, write, verify, cloneSample, FOUNDATION_CM } from '../src/lib/blueprint.js';
import { addPower } from '../src/lib/power.js';
import { addFloor } from '../src/lib/foundation.js';
import { addBelts, findBeltCrossings, machinePorts, rotatePort } from '../src/lib/belt.js';
import { mergeChain, splitFan, trunkPath, dirOf } from '../src/lib/bus.js';
import { splitTree, treeStats } from '../src/lib/splitter.js';

const target = process.argv[2] ?? 'reinforced-iron-plate';
const csvFile = process.argv[3] ?? 'doc/factoriolab_list.csv';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const ports = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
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

const ROW_WIDTH = 30000; // 一个物品一排，排宽放到 300 m（18 台冶炼器也就 22 m）
const MERGER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Merger/Build_ConveyorAttachmentMerger.Build_ConveyorAttachmentMerger_C';
const SPLITTER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
const mergerPorts = machinePorts(ports, MERGER_PATH).map((p) => rotatePort(p, 0));
const splitterPorts = machinePorts(ports, SPLITTER_PATH).map((p) => rotatePort(p, 90));

const portCache = new Map();
const portsOf = (slug) => {
  if (!portCache.has(slug)) portCache.set(slug, machinePorts(ports, game.machines[slug].buildPath));
  return portCache.get(slug);
};

/** 单台机器的进出料速率（每分钟）：配方基准产能 × 时钟。 */
const rates = (entry) => {
  const r = game.recipes[entry.recipe];
  const crafts = (60 / r.time) * entry.clock;
  return {
    ins: Object.entries(r.in).map(([item, n]) => ({ item, flow: n * crafts })),
    outs: Object.entries(r.out).map(([item, n]) => ({ item, flow: n * crafts })),
  };
};

/**
 * 总线规划（只定拓扑，不定坐标）：每个物品的每个下游行一条总线。
 * 上游整台机器只分给一个下游行（按缺口贪心），避免同一台的产出被拆到两处。
 */
function planBuses(placements) {
  const outlets = new Map();
  const inlets = new Map();
  const push = (map, key, v) => map.set(key, [...(map.get(key) ?? []), v]);
  for (const p of placements) {
    const out = portsOf(p.entry.slug).filter((x) => x.dir === 'out');
    const inp = portsOf(p.entry.slug).filter((x) => x.dir === 'in');
    const r = rates(p.entry);
    r.outs.forEach((o, i) => {
      if (!out[i]) throw new Error(`${p.entry.slug} 的产物 ${o.item} 没有对应的输出口`);
      push(outlets, o.item, { p, portIndex: i, flow: o.flow });
    });
    r.ins.forEach((o, i) => {
      if (!inp[i]) throw new Error(`${p.entry.slug} 的原料 ${o.item} 没有对应的输入口`);
      push(inlets, o.item, { p, portIndex: i, flow: o.flow });
    });
  }

  const buses = [];
  for (const [item, outs] of outlets) {
    const ins = inlets.get(item);
    if (!ins?.length) continue; // 产物没人要（终端产品），先不接
    const groups = [];
    const byRow = new Map();
    for (const leaf of ins) byRow.set(leaf.p.row, [...(byRow.get(leaf.p.row) ?? []), leaf]);
    for (const [row, leaves] of [...byRow].sort((a, b) => a[0] - b[0])) {
      groups.push({ item, row, leaves, producers: [], demand: leaves.reduce((n, l) => n + l.flow, 0), supply: 0 });
    }
    for (const o of [...outs].sort((a, b) => b.flow - a.flow)) {
      let best = groups[0];
      for (const g of groups) if (g.demand - g.supply > best.demand - best.supply) best = g;
      best.producers.push(o);
      best.supply += o.flow;
    }
    for (const g of groups) {
      if (!g.producers.length) continue;
      if (g.producers.some((p) => p.p.row >= g.row)) {
        throw new Error(`${item} 的上游行不早于下游行 ${g.row}，布局顺序有问题`);
      }
      buses.push({ ...g, depth: treeStats(splitTree(g.leaves)).depth });
    }
  }
  return buses;
}

const trial = layout(entries, game, { rowWidth: ROW_WIDTH, breakOn: 'item' });
const clock0 = new Map(entries.map((e) => [e, e.clock]));

/**
 * 按总线实际供料下调时钟：分流树是均分的，一路缺料就整条支路按比例降速。
 * 上游先算（depth 小的在前），下游再按缩小后的需求算缺多少。
 */
function balanceClocks(buses) {
  const eff = new Map(entries.map((e) => [e, e.clock]));
  for (const step of planSorted) {
    for (const bus of buses.filter((b) => b.item === step.item)) {
      const at = (x) => (x.entry.clock > 0 ? eff.get(x.entry) / x.entry.clock : 0);
      const supply = bus.producers.reduce((n, o) => n + o.flow * at(o.p), 0);
      const demand = bus.leaves.reduce((n, l) => n + l.flow * at(l.p), 0);
      if (demand <= 0) continue;
      const scale = Math.min(1, supply / demand);
      if (scale >= 1 - 1e-9) continue;
      for (const l of bus.leaves) {
        const next = Math.round(eff.get(l.p.entry) * scale * 1e4) / 1e4;
        eff.set(l.p.entry, Math.max(MIN_CLOCK, next)); // 游戏时钟下限 1%，再缺料也只能这么低
      }
    }
  }
  for (const e of entries) e.clock = eff.get(e);
}

let trialBuses = planBuses(trial.placements);
balanceClocks(trialBuses);
trialBuses = planBuses(trial.placements); // 时钟变了，流量跟着变，分配可能微调
balanceClocks(trialBuses);

const clockChanges = new Map();
for (const e of entries) {
  const from = clock0.get(e);
  if (e.clock < from - 1e-9) {
    const key = `${e.item}|${from}`;
    const cur = clockChanges.get(key) ?? { item: e.item, from, to: e.clock, count: 0 };
    cur.count += 1;
    cur.to = Math.min(cur.to, e.clock);
    clockChanges.set(key, cur);
  }
}

// 走廊 r（行 r 与 r+1 之间）上半截放行 r 的合流链，下半截放行 r+1 的分流树
const aisleDepths = new Map();
for (const b of trialBuses) aisleDepths.set(b.row, Math.max(aisleDepths.get(b.row) ?? 0, b.depth));
const aisleAt = (r) => 700 + (aisleDepths.get(r + 1) ?? 0) * 1000 + 1200;

const { placements, rows, bounds } = layout(entries, game, { rowWidth: ROW_WIDTH, aisle: aisleAt, breakOn: 'item' });
const overlaps = findOverlaps(placements);
if (overlaps.length) {
  console.error(`布局自检失败：${overlaps.length} 对机器重叠，例如 ${overlaps[0].map((e) => e.slug).join(' × ')}`);
  process.exit(1);
}

let serial = 100000000;
const built = placements.map((p) =>
  Object.assign(p, {
    machine: buildMachine(schema, game, {
      slug: p.entry.slug,
      recipe: p.entry.recipe,
      clock: p.entry.clock,
      position: p.position,
      serial: (serial += 100),
    }),
  }),
);
const machines = built.map((b) => b.machine);
const busPlan = planBuses(placements);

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

// ---- 总线落地：合流链 → 主干（侧向竖井）→ 分流树 ----
const nodeCache = new Map();
const nodeEntity = (node) => {
  if (nodeCache.has(node)) return nodeCache.get(node);
  const isMerger = node.kind === 'merger';
  const e = cloneSample(schema.buildings[isMerger ? MERGER_PATH : SPLITTER_PATH], {
    serial: (serial += 100),
    position: { x: node.x, y: node.y, z: node.z },
    yaw: isMerger ? 0 : 90,
  });
  e.kind = node.kind;
  e.slug = node.kind;
  nodeCache.set(node, e);
  return e;
};

const worldPort = (entity, port) => {
  const t = entity.objects[0].transform.translation;
  return {
    name: port.name,
    pos: { x: t.x + port.offset.x, y: t.y + port.offset.y, z: t.z + port.offset.z },
    dir: dirOf(port.facing),
    entity,
  };
};

const links = [];
const nodes = [];
const sideSlot = new Map([[1, 0], [-1, 0]]);

// 不同总线错开高度：同一段走廊里的总线若同高，链/树的横向走线会与别的总线的竖直走线平面相交。
// 按"占用的走廊区间"贪心染色（corridor r = 第 r 行与第 r+1 行之间），每层 200 cm。
const aisleSpan = (bus) => {
  const from = Math.min(...bus.producers.map((p) => p.p.row));
  const to = bus.row - 1;
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
};
const busZ = new Map();
for (const bus of busPlan) {
  const span = aisleSpan(bus);
  const taken = new Set(
    [...busZ].filter(([b]) => aisleSpan(b).some((a) => span.includes(a))).map(([, z]) => z),
  );
  busZ.set(bus, 100 + 200 * [0, 1, 2, 3].find((l) => !taken.has(100 + 200 * l)));
}

for (const bus of busPlan) {
  const z = busZ.get(bus);
  const producers = bus.producers.map((o) => {
    const entity = o.p.machine;
    return { port: worldPort(entity, portsOf(o.p.entry.slug).filter((x) => x.dir === 'out')[o.portIndex]), flow: o.flow };
  });
  const leaves = bus.leaves.map((l) => {
    const entity = l.p.machine;
    return { port: worldPort(entity, portsOf(l.p.entry.slug).filter((x) => x.dir === 'in')[l.portIndex]), flow: l.flow };
  });

  const merge = mergeChain(producers, mergerPorts, { z });
  nodes.push(...merge.nodes);
  const fan = splitFan(leaves, splitterPorts, { z });
  nodes.push(...fan.nodes);

  // 竖井：合流链出口朝东，所以走布局右侧；出口朝西就左侧
  const side = merge.out.dir === 'west' ? -1 : 1;
  const corridorX = (side === 1 ? bounds.maxX + 800 : bounds.minX - 800) + side * sideSlot.get(side) * 400;
  sideSlot.set(side, sideSlot.get(side) + 1);

  const all = [...merge.edges, ...fan.edges];
  for (const e of all) {
    links.push({
      points: e.points,
      flow: e.flow,
      from: { entity: e.from.node ? nodeEntity(e.from.node) : e.from.entity, port: e.from.name },
      to: { entity: e.to.node ? nodeEntity(e.to.node) : e.to.entity, port: e.to.name },
    });
  }
  links.push({
    points: trunkPath(merge.out, fan.root, corridorX),
    flow: bus.supply,
    from: { entity: merge.out.node ? nodeEntity(merge.out.node) : merge.out.entity, port: merge.out.name },
    to: { entity: nodeEntity(fan.root.node), port: fan.root.name },
  });
}

const beltResult = addBelts(schema, game, { links, serial: () => (serial += 100) });

// 端口自检：一个口只能接一根带子（分流器/合流器的三个出口必须各用一次）
const portUse = new Map();
for (const l of links) {
  for (const end of [l.from, l.to]) {
    const key = `${end.entity.instanceName}|${end.port}`;
    portUse.set(key, [...(portUse.get(key) ?? []), l]);
  }
}
const portConflicts = [...portUse].filter(([, v]) => v.length > 1);
if (portConflicts.length) {
  console.error(
    `端口被两条带子占用 ${portConflicts.length} 处，例如 ${portConflicts[0][0].split('.').pop()} 接了 ${portConflicts[0][1].length} 条`,
  );
  process.exit(1);
}

const overCapacity = links.filter((l) => l.flow > l.speed + 1e-6);
if (overCapacity.length) {
  console.error(`有 ${overCapacity.length} 条链路超过最高级传送带：${overCapacity[0].flow.toFixed(1)}/min`);
  process.exit(1);
}

// 节点自检：不许落在机器占地里，节点之间也不许挤在一起
const nodeProblems = [];
for (const n of nodes) {
  for (const b of built) {
    const a = b.aabb;
    if (n.x > a.minX - 100 && n.x < a.maxX + 100 && n.y > a.minY - 100 && n.y < a.maxY + 100) {
      nodeProblems.push(`${n.kind}（${n.x},${n.y}）压在 ${b.entry.slug} 上`);
    }
  }
  for (const m of nodes) {
    if (m === n) continue;
    if (Math.abs(m.x - n.x) < 300 && Math.abs(m.y - n.y) < 300) {
      nodeProblems.push(`节点 ${n.kind}（${n.x},${n.y}）与 ${m.kind}（${m.x},${m.y}）太近`);
    }
  }
}
if (nodeProblems.length) {
  console.error(`物流节点有问题：\n  ${nodeProblems.slice(0, 5).join('\n  ')}`);
  process.exit(1);
}

const crossings = findBeltCrossings(beltResult.belts, machines, game);
if (beltResult.problems.length || crossings.length) {
  console.error(`走带有问题：\n  ${[...beltResult.problems, ...crossings.slice(0, 5)].join('\n  ')}`);
  process.exit(1);
}

const corridorPad = Math.max(sideSlot.get(1), sideSlot.get(-1)) * 400 + 800;
const floor = addFloor(schema, {
  bounds: {
    minX: bounds.minX - corridorPad,
    maxX: bounds.maxX + corridorPad,
    minY: bounds.minY - 600,
    maxY: bounds.maxY + 600,
  },
  serial: () => (serial += 100),
});

const entities = [
  ...machines,
  ...power.poles,
  ...power.wires,
  ...nodes.map(nodeEntity),
  ...beltResult.belts,
  ...floor.tiles,
];
const blueprint = assemble(schema, game, entities, { bounds: floor.bounds });
const { sbp, cfg } = write(blueprint);
const verifyProblems = verify(schema, game, sbp, cfg, machines, [
  ...power.poles,
  ...power.wires,
  ...nodes.map(nodeEntity),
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
  const mine = entries.filter((e) => e.item === s.item);
  const clocks = mine.map((e) => e.clock);
  const lo = Math.min(...clocks);
  const hi = Math.max(...clocks);
  const label = lo === hi ? `${(lo * 100).toFixed(1)}%` : `${(lo * 100).toFixed(1)}–${(hi * 100).toFixed(1)}%`;
  const note = lo < Math.min(...mine.map((e) => clock0.get(e))) - 1e-9 ? '（按供料降速）' : '';
  console.log(`  ${s.item.padEnd(24)} ${s.machineName.padEnd(20)} ${String(s.count).padStart(3)} 台 × ${label}${note}`);
}
const reduced = [...clockChanges.values()];
if (reduced.length) {
  console.log(
    `\n按供料降速：${reduced.map((c) => `${c.item} ${c.count} 台 ${(c.from * 100).toFixed(1)}%→${(c.to * 100).toFixed(1)}%`).join('、')}`,
  );
}
console.log(
  `\n占地 ${cells(floor.bounds.maxX - floor.bounds.minX)} × ${cells(floor.bounds.maxY - floor.bounds.minY)} 格（${((floor.bounds.maxX - floor.bounds.minX) / 100).toFixed(0)} × ${((floor.bounds.maxY - floor.bounds.minY) / 100).toFixed(0)} m）`,
);
console.log(`电线杆 ${power.stats.poles} 根 / 电线 ${power.stats.wires} 根 / 地基 ${floor.stats.tiles} 块（${floor.stats.columns}×${floor.stats.rows}）`);
console.log(`机器 ${rows.length} 行 / 总线 ${busPlan.length} 条（合流器 ${nodes.filter((n) => n.kind === 'merger').length} 台 / 分流器 ${nodes.filter((n) => n.kind === 'splitter').length} 台）`);
for (const b of busPlan) {
  console.log(
    `  ${b.item.padEnd(22)} 上游 ${String(b.producers.length).padStart(2)} 台 → 下游 ${String(b.leaves.length).padStart(2)} 口（第 ${b.row} 行，${b.supply.toFixed(0)}/${b.demand.toFixed(1)} 每分钟，树深 ${b.depth}）`,
  );
}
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
