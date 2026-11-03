// 从 FactorioLab CSV 生成一张**分层**蓝图。
//
// 用户只给长宽（8 m 格），高度由分层结果自己算：
//   · 物品按拓扑序排（上游在前），消耗液体/气体的工艺（要泵、不能抬高）优先压到最底层；
//   · 逐层往里塞：塞得下就留在这层，塞不下就往上开新层；每层产出不超过 6 级传送带上限（1200/min）。
// 每层内部：机器排成行 → 合流链 → 主干 → 下游分流树；跨层由东侧竖井里的垂直传送带升降机搬运。
// 用法: node scripts/gen.mjs [目标物品] [CSV路径] [--size 长x宽]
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
import { buildLift, pickLiftLevel, placePassthrough, setLiftPassthroughs } from '../src/lib/lift.js';

const target = process.argv[2] ?? 'reinforced-iron-plate';
const csvFile = process.argv[3] ?? 'doc/factoriolab_list.csv';

const argOf = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : null;
};

// --size 长x宽（8 m 格）；第三段可选，只覆盖设计器高度标注
const sizeArg = argOf('size');
const sizeCells = sizeArg ? sizeArg.split(/[x×*]/i).map(Number) : [12, 12];
if (!sizeCells.slice(0, 2).every((n) => Number.isFinite(n) && n > 0)) {
  console.error(`--size 需要 长x宽（格），例如 --size 8x8，收到 ${sizeArg}`);
  process.exit(1);
}
const W_CM = sizeCells[0] * FOUNDATION_CM;
const D_CM = sizeCells[1] * FOUNDATION_CM;

// 东侧一条竖井：x=SHAFT_X 是升降机那一列地基的格心，x=CORRIDOR_X 是主干/竖井的纵向车道。
// 升降机 yaw 0 → 两端的嘴都在端点东边 300，车道再往东 400，正好对着嘴；横向带子不会穿过竖井。
const SHAFT_X = W_CM - 1200;
const CORRIDOR_X = W_CM - 500;
const AREA_X0 = 400; // 机器区左边界（对齐地基网格）
const AREA_RIGHT = W_CM - 1600; // 机器区右边界：留出竖井那一列地基（800）和它的走廊
const ROW_WIDTH = AREA_RIGHT - AREA_X0;
if (ROW_WIDTH < 1600) {
  console.error(`蓝图太窄：${sizeCells[0]} 格只给机器区留下 ${ROW_WIDTH} cm（至少 1600）`);
  process.exit(1);
}
const TAIL = 900; // 最后一排下方还要放它自己的合流链（链在排下方 600）
const FLOW_CAP = 1200; // 6 级传送带运量：一层的产出按这个上限分组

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

// ---- 分层顺序 ----
// 液体/气体：重力送不了，往上走要泵，所以这类工艺尽量放最底；只有"副产物"是流体时不受限。
// 12 种流体 slug 都是游戏固定 ID，配方里的键名就是它们。
const FLUIDS = new Set([
  'water',
  'crude-oil',
  'heavy-oil-residue',
  'polymer-resin',
  'fuel',
  'liquid-turbofuel',
  'liquid-biofuel',
  'sulfuric-acid',
  'nitric-acid',
  'alumina-solution',
  'nitrogen-gas',
  'rocket-fuel',
  'dark-matter-residue',
]);
const fluidConsumer = new Set(
  plan.filter((s) => s.inputs.some((i) => FLUIDS.has(i.item))).map((s) => s.item),
);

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

// 拓扑序 + 流体优先：生产者一定排在自己的消费者之前，所以层号/行号只会往上涨，
// 物料永远是从下层往上层（或同层）走，不需要往下的升降机。
const layerOrder = (() => {
  const done = new Set();
  const inPlan = new Set(plan.map((s) => s.item));
  const order = [];
  while (order.length < plan.length) {
    const ready = plan.filter(
      (s) => !done.has(s.item) && s.inputs.every((i) => !inPlan.has(i.item) || done.has(i.item)),
    );
    if (!ready.length) {
      // 配方成环（游戏里没有，但 CSV 可能给错）：剩下的按深度硬排
      ready.push(...plan.filter((s) => !done.has(s.item)).sort((a, b) => depthOf(a.item) - depthOf(b.item)).slice(0, 1));
    }
    ready.sort(
      (a, b) =>
        (fluidConsumer.has(a.item) ? 0 : 1) - (fluidConsumer.has(b.item) ? 0 : 1) ||
        depthOf(a.item) - depthOf(b.item),
    );
    done.add(ready[0].item);
    order.push(ready[0]);
  }
  return order;
})();

// CSV 是整厂计划，本次蓝图只做目标那条链：产量从目标往下重算，
// 否则中间物品会按整厂的需求造出好几倍的机器（放进来也是白转、白占地方）。
const demand = new Map([[target, byItem.get(target).rate]]);
for (const step of [...layerOrder].reverse()) {
  const need = demand.get(step.item);
  if (need == null) continue;
  const recipe = game.recipes[step.recipe];
  const perCraft = recipe.out[step.item];
  const base = (perCraft * 60) / recipe.time;
  step.rate = need;
  step.count = Math.max(1, Math.ceil(need / base - 1e-9));
  step.clock = Math.min(1, Math.max(MIN_CLOCK, Math.round((need / (step.count * base)) * 1e4) / 1e4));
  const crafts = need / perCraft;
  step.inputs = Object.entries(recipe.in).map(([item, n]) => ({ item, rate: n * crafts }));
  for (const i of step.inputs) {
    if (!needed.has(i.item)) continue;
    demand.set(i.item, (demand.get(i.item) ?? 0) + i.rate);
  }
}

// ---- 层内排布 ----
/** 每排的分流树深度（只看消费者：上游在哪层不影响树形）。 */
function treeDepths(placements) {
  const groups = new Map();
  for (const p of placements) {
    const inp = portsOf(p.entry.slug).filter((x) => x.dir === 'in');
    const r = rates(p.entry);
    r.ins.forEach((o, i) => {
      if (!inp[i]) {
        throw new Error(
          FLUIDS.has(o.item)
            ? `${p.entry.slug} 的原料 ${o.item} 是流体，得走管道，本生成器只连传送带（暂不支持）`
            : `${p.entry.slug} 的原料 ${o.item} 没有对应的输入口`,
        );
      }
      const key = `${p.row}|${o.item}`;
      if (!groups.has(key)) groups.set(key, { row: p.row, item: o.item, leaves: [] });
      groups.get(key).leaves.push({ p, portIndex: i, flow: o.flow });
    });
  }
  const depths = new Map();
  for (const g of groups.values()) {
    const d = treeStats(splitTree(g.leaves)).depth;
    depths.set(g.row, Math.max(depths.get(g.row) ?? 0, d));
  }
  return depths;
}

function planLayer(entries, layerIndex, baseZ = 0) {
  const base = { rowWidth: ROW_WIDTH, originX: AREA_X0, layer: layerIndex, baseZ };
  // 先按最紧的走廊排一遍，拿到"每排的分流树要多深"；第一排的树会伸到布局北边（根口还要再往北 500 走线）
  const probe = layout(entries, game, { ...base, originY: 1200, aisle: 600 });
  const depths = treeDepths(probe.placements);
  const originY = Math.max(1200, 1000 * (depths.get(0) ?? 0) + 1200);
  // 走廊：上一排的合流链（排下方 600）+ 下一排的分流树（每层 1000，根部再让 400）+ 间隔
  const aisleAt = (r) => 1000 * (depths.get(r + 1) ?? 0) + 1500;
  const final = layout(entries, game, { ...base, originY, aisle: aisleAt });
  return { placements: final.placements, rows: final.rows, bounds: final.bounds, depths };
}

const layers = [];
for (const step of layerOrder) {
  const es = Array.from({ length: step.count }, () => ({
    item: step.item,
    slug: step.machine,
    recipe: step.recipe,
    clock: step.clock,
    startClock: step.clock,
  }));
  const cur = layers.at(-1);
  if (cur && cur.flow + step.rate <= FLOW_CAP) {
    const probe = planLayer([...cur.entries, ...es], cur.index);
    if (probe.bounds.maxY + TAIL <= D_CM) {
      cur.steps.push(step);
      cur.entries.push(...es);
      cur.flow += step.rate;
      continue;
    }
  }
  layers.push({ index: layers.length, steps: [step], entries: es, flow: step.rate });
}

/** 层高：放得下最高机器，也放得下该层最高的那条总线（总线每档 200），按 2 m 取整。 */
const layerHeight = (entries, maxSlot = null) => {
  const top = Math.max(0, ...entries.map((e) => (game.machines[e.slug].clearance?.max.z ?? 0) * 100));
  const bus = maxSlot == null ? 900 : 100 + 200 * maxSlot + 300;
  return Math.max(900, Math.ceil(Math.max(top + 150, bus) / 200) * 200);
};
let zCursor = 0;
for (const l of layers) {
  l.baseZ = zCursor;
  l.height = layerHeight(l.entries);
  zCursor += l.height;
}
for (const l of layers) Object.assign(l, planLayer(l.entries, l.index, l.baseZ));

const placements = layers.flatMap((l) => l.placements);
const overlaps = findOverlaps(placements);
if (overlaps.length) {
  console.error(`布局自检失败：${overlaps.length} 对机器重叠，例如 ${overlaps[0].map((e) => e.slug).join(' × ')}`);
  process.exit(1);
}
const overflow = layers.filter((l) => l.bounds.maxY + TAIL > D_CM);
if (overflow.length) {
  console.error(`层超出深度限制：${overflow.map((l) => `第 ${l.index} 层 ${(l.bounds.maxY / 100).toFixed(0)} > ${D_CM / 100} m`).join('、')}`);
  process.exit(1);
}

// ---- 总线规划（跨层）+ 时钟平衡 ----
const inPortsOf = (p) => portsOf(p.entry.slug).filter((x) => x.dir === 'in');
const outPortsOf = (p) => portsOf(p.entry.slug).filter((x) => x.dir === 'out');

/**
 * 一条总线 = **一条生产排**上的若干出口 + **一条消费排**上的一段入口。
 *
 * 合流链只能在自己那排的走廊里横着走、分流树也只能挂一排的入口，所以上下游都不能跨排。
 * 先按需求占比给每条消费排分配上游台数，再把那段上游按生产排切成几条总线、
 * 每条总线按供给占比领走这一段下游机器——供少于求时整排一起降速，不会把某几台机器饿死。
 */
function planBuses(list) {
  const uses = new Map();
  const add = (item, use) => uses.set(item, [...(uses.get(item) ?? []), use]);
  for (const p of list) {
    const outs = outPortsOf(p);
    const ins = inPortsOf(p);
    const r = rates(p.entry);
    r.outs.forEach((o, i) => {
      if (!outs[i]) {
        throw new Error(
          FLUIDS.has(o.item)
            ? `${p.entry.slug} 的产物 ${o.item} 是流体，得走管道，本生成器只连传送带（暂不支持）`
            : `${p.entry.slug} 的产物 ${o.item} 没有对应的输出口`,
        );
      }
      add(o.item, { side: 'out', p, portIndex: i, flow: o.flow });
    });
    r.ins.forEach((o, i) => {
      if (!ins[i]) throw new Error(`${p.entry.slug} 的原料 ${o.item} 没有对应的输入口`);
      add(o.item, { side: 'in', p, portIndex: i, flow: o.flow });
    });
  }

  const order = (a, b) => a.p.layer - b.p.layer || a.p.row - b.p.row || a.p.aabb.minX - b.p.aabb.minX;
  const rowKey = (u) => `${u.p.layer}|${u.p.row}`;
  const buses = [];

  for (const [item, usesOfItem] of uses) {
    const outs = usesOfItem.filter((u) => u.side === 'out').sort(order);
    const ins = usesOfItem.filter((u) => u.side === 'in').sort(order);
    if (!outs.length || !ins.length) continue; // 原料（矿石/水）没有上游，留给玩家自己接

    const cRows = [];
    for (const u of ins) {
      const key = rowKey(u);
      if (!cRows.length || cRows.at(-1).key !== key) cRows.push({ key, leaves: [], demand: 0 });
      const row = cRows.at(-1);
      row.leaves.push(u);
      row.demand += u.flow;
    }
    const totalDemand = cRows.reduce((n, r) => n + r.demand, 0);

    // 每条消费排分到几台上游：按需求占比累计取整，总数正好用完
    let prev = 0;
    let cum = 0;
    const counts = cRows.map((row) => {
      cum += row.demand;
      const k = totalDemand > 0 ? Math.floor((cum / totalDemand) * outs.length) : 0;
      const n = k - prev;
      prev = k;
      return n;
    });
    // 有需求却一台没分到的排，从分得最多的排借一台，免得整排机器没料
    counts.forEach((n, i) => {
      if (n > 0 || cRows[i].demand <= 0) return;
      const best = counts.reduce((b, v, j) => (v > counts[b] ? j : b), 0);
      if (counts[best] > 1) {
        counts[best] -= 1;
        counts[i] = 1;
      }
    });

    let oi = 0;
    for (let ri = 0; ri < cRows.length; ri++) {
      const row = cRows[ri];
      // 这段上游按生产排切块：一台上游只能进自己那排的合流链
      const groups = [];
      let left = counts[ri];
      while (left > 0 && oi < outs.length) {
        const key = rowKey(outs[oi]);
        const g = { producers: [], supply: 0 };
        while (left > 0 && oi < outs.length && rowKey(outs[oi]) === key) {
          g.producers.push(outs[oi]);
          g.supply += outs[oi++].flow;
          left -= 1;
        }
        groups.push(g);
      }
      if (!groups.length) continue;

      // 下游按供给占比切段：供得多的那段多分几台机器
      const totalSupply = groups.reduce((n, g) => n + g.supply, 0);
      let acc = 0;
      let ci = 0;
      for (const g of groups) {
        acc += g.supply;
        const share = totalSupply > 0 ? acc / totalSupply : 1;
        const end = Math.min(row.leaves.length, Math.max(ci + 1, Math.round(share * row.leaves.length)));
        const leaves = row.leaves.slice(ci, end);
        ci = end;
        if (!leaves.length) continue;

        const producerLayer = g.producers[0].p.layer;
        const layer = leaves[0].p.layer;
        if (producerLayer > layer) {
          console.error(`${item}：上游在第 ${producerLayer} 层、下游在第 ${layer} 层，物料得往下走`);
          process.exit(1);
        }
        buses.push({
          item,
          producers: g.producers,
          leaves,
          supply: g.supply,
          demand: leaves.reduce((n, l) => n + l.flow, 0),
          producerLayer,
          layer,
          depth: treeStats(splitTree(leaves)).depth,
        });
      }
    }
  }
  return buses;
}

/**
 * 按总线实际供料下调时钟：分流树是均分的，一路缺料就整条支路按比例降速。
 */
function balanceClocks(buses) {
  const eff = new Map(placements.map((p) => [p.entry, p.entry.clock]));
  for (const step of layerOrder) {
    for (const bus of buses.filter((b) => b.item === step.item)) {
      const at = (x) => (x.p.entry.startClock > 0 ? eff.get(x.p.entry) / x.p.entry.startClock : 0);
      const supply = bus.producers.reduce((n, o) => n + o.flow * at(o), 0);
      const demand = bus.leaves.reduce((n, l) => n + l.flow * at(l), 0);
      if (demand <= 0) continue;
      const scale = Math.min(1, supply / demand);
      if (scale >= 1 - 1e-9) continue;
      for (const l of bus.leaves) {
        const next = Math.round(eff.get(l.p.entry) * scale * 1e4) / 1e4;
        eff.set(l.p.entry, Math.max(MIN_CLOCK, next));
      }
    }
  }
  for (const p of placements) p.entry.clock = eff.get(p.entry);
}

// 总线只规划一次：列车一旦定好，再按实际供料下调时钟（重规划会让分工来回抖）
const busPlan = planBuses(placements);
balanceClocks(busPlan);
balanceClocks(busPlan);

const clockChanges = new Map();
for (const p of placements) {
  const from = p.entry.startClock ?? p.entry.clock;
  if (p.entry.clock < (from ?? p.entry.clock) - 1e-9) {
    const key = `${p.entry.item}|${from}`;
    const cur = clockChanges.get(key) ?? { item: p.entry.item, from, to: p.entry.clock, count: 0 };
    cur.count += 1;
    cur.to = Math.min(cur.to, p.entry.clock);
    clockChanges.set(key, cur);
  }
}

// ---- 总线高度、竖井位置、层高 ----
// 合流链挂在本排南边（机器输出朝 +y），分流树挂在下游排北边；两条都算在排与排之间的走廊里。
const rowY = new Map();
for (const p of placements) {
  const k = `${p.layer}|${p.row}`;
  const r = rowY.get(k) ?? { minY: Infinity, maxY: -Infinity };
  r.minY = Math.min(r.minY, p.aabb.minY);
  r.maxY = Math.max(r.maxY, p.aabb.maxY);
  rowY.set(k, r);
}
const rowEdge = (layer, row) => {
  const r = rowY.get(`${layer}|${row}`);
  if (!r) throw new Error(`找不到第 ${layer} 层第 ${row} 排的机器`);
  return r;
};
const mergeYOf = (bus) => rowEdge(bus.producerLayer, bus.producers[0].p.row).maxY + 600;
const leafYOf = (bus) => rowEdge(bus.layer, bus.leaves[0].p.row).minY - 100;
const rootYOf = (bus) => leafYOf(bus) - bus.depth * 1000 - 400;

// 一根升降机独占一个 800 地板格（地板孔只接一上一下两段），所以每根跨层总线各占一个 y
const liftY = new Map();
for (const bus of busPlan) {
  if (bus.producerLayer === bus.layer) continue;
  const k = liftY.size;
  if (400 + 800 * k + 400 > D_CM) {
    console.error(
      `跨层链路 ${liftY.size + 1} 条，竖井一列只有 ${Math.floor(D_CM / 800)} 个地板格（每根升降机独占一格，地板孔只接一上一下两段）；换更大的尺寸或减少目标数量`,
    );
    process.exit(1);
  }
  liftY.set(bus, 400 + 800 * k);
}
const busSpan = (bus) => {
  const outY = mergeYOf(bus);
  const rootY = rootYOf(bus);
  const y = liftY.get(bus);
  if (y == null) return [[Math.min(outY, rootY), Math.max(outY, rootY)]];
  return [
    [Math.min(outY, y), Math.max(outY, y)],
    [Math.min(y, rootY), Math.max(y, rootY)],
  ];
};
const slotOf = new Map(); // bus → { p, c }
for (const l of layers) {
  const items = [];
  for (const bus of busPlan) {
    const span = busSpan(bus);
    if (bus.producerLayer === l.index) items.push({ bus, kind: 'p', span: span[0] });
    if (bus.layer === l.index) items.push({ bus, kind: 'c', span: span.at(-1) });
  }
  items.sort((a, b) => a.span[0] - b.span[0]);
  const ends = [];
  for (const it of items) {
    let slot = 0;
    while (ends[slot] != null && ends[slot] > it.span[0]) slot += 1;
    ends[slot] = it.span[1];
    const cur = slotOf.get(it.bus) ?? {};
    cur[it.kind] = slot;
    slotOf.set(it.bus, cur);
  }
}
const busZ = (bus, kind) => {
  const base = layers[kind === 'p' ? bus.producerLayer : bus.layer].baseZ;
  return base + 100 + 200 * (slotOf.get(bus)?.[kind] ?? 0);
};

// 每层要放得下最高的那条总线：抬层高，再把这一层及其上面的所有机器一起上移
const maxBusSlot = new Map();
for (const [bus, s] of slotOf) {
  for (const [kind, slot] of Object.entries(s)) {
    const li = kind === 'p' ? bus.producerLayer : bus.layer;
    maxBusSlot.set(li, Math.max(maxBusSlot.get(li) ?? 0, slot));
  }
}
let zTop = 0;
for (const l of layers) {
  const height = layerHeight(l.entries, maxBusSlot.get(l.index) ?? null);
  const dz = zTop - l.baseZ;
  l.baseZ = zTop;
  l.height = height;
  zTop += height;
  for (const p of l.placements) {
    p.position.z += dz;
    p.aabb.minZ += dz;
    p.aabb.maxZ += dz;
    p.baseZ = l.baseZ;
  }
}
const totalHeight = zTop;

// ---- 落地 ----
let serial = 100000000;
const nextSerial = () => (serial += 100);

const built = placements.map((p) =>
  Object.assign(p, {
    machine: buildMachine(schema, game, {
      slug: p.entry.slug,
      recipe: p.entry.recipe,
      clock: p.entry.clock,
      position: p.position,
      serial: nextSerial(),
    }),
  }),
);
const machines = built.map((b) => b.machine);

const floorBounds = { minX: 0, minY: 0, maxX: W_CM, maxY: D_CM };
const power = addPower(schema, {
  machines,
  placements,
  bounds: floorBounds,
  serial: nextSerial,
});
if (power.problems.length) {
  console.error(`接线有问题：\n  ${power.problems.join('\n  ')}`);
  process.exit(1);
}

const nodeCache = new Map();
const nodeEntity = (node) => {
  if (nodeCache.has(node)) return nodeCache.get(node);
  const isMerger = node.kind === 'merger';
  const e = cloneSample(schema.buildings[isMerger ? MERGER_PATH : SPLITTER_PATH], {
    serial: nextSerial(),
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
const outPortOf = (o) => portsOf(o.p.entry.slug).filter((x) => x.dir === 'out')[o.portIndex];
const inPortOf = (l) => portsOf(l.p.entry.slug).filter((x) => x.dir === 'in')[l.portIndex];

const links = [];
const nodes = [];
const lifts = [];
const passthroughs = [];
// 所有总线共用的节点占位表：不同总线的分/合流器不能挤在同一个点上
const nodeAvoid = [];
for (const bus of busPlan) {
  const zp = busZ(bus, 'p');
  const zc = busZ(bus, 'c');
  const producers = bus.producers.map((o) => ({
    port: worldPort(o.p.machine, outPortOf(o)),
    flow: o.flow,
  }));
  const leaves = bus.leaves.map((l) => ({ port: worldPort(l.p.machine, inPortOf(l)), flow: l.flow }));

  const merge = mergeChain(producers, mergerPorts, { z: zp, y: mergeYOf(bus), avoid: nodeAvoid });
  const fan = splitFan(leaves, splitterPorts, { z: zc, leafY: leafYOf(bus), avoid: nodeAvoid });
  nodes.push(...merge.nodes, ...fan.nodes);

  for (const e of [...merge.edges, ...fan.edges]) {
    links.push({
      points: e.points,
      flow: e.flow,
      from: { entity: e.from.node ? nodeEntity(e.from.node) : e.from.entity, port: e.from.name },
      to: { entity: e.to.node ? nodeEntity(e.to.node) : e.to.entity, port: e.to.name },
    });
  }
  const endOf = (port) => ({
    entity: port.node ? nodeEntity(port.node) : port.entity,
    port: port.name,
  });
  const tail = { flow: bus.supply };

  if (bus.producerLayer === bus.layer) {
    links.push({
      ...tail,
      points: trunkPath(merge.out, fan.root, CORRIDOR_X, mergeYOf(bus)),
      from: endOf(merge.out),
      to: endOf(fan.root),
    });
    continue;
  }

  // 跨层：合流链出口 → 竖井 → 升降机 → 竖井 → 目标层分流树根。
  // 升降机每穿过一层地板就切一段，两段在"地板孔"（地板中心 z）对接；孔登记上下两段的端口。
  const shaftY = liftY.get(bus);
  const floorZ = layers
    .filter((l) => l.index > bus.producerLayer && l.index <= bus.layer)
    .map((l) => l.baseZ - 50);
  const stops = [zp, ...floorZ, zc];
  const level = pickLiftLevel(game, bus.supply);
  const segments = stops.slice(1).map((top, i) =>
    buildLift(schema, {
      level,
      bottom: { x: SHAFT_X, y: shaftY, z: stops[i] },
      top: { x: SHAFT_X, y: shaftY, z: top },
      serial: nextSerial(),
    }),
  );
  const passAt = new Map();
  for (let i = 1; i < stops.length - 1; i++) {
    const hole = placePassthrough(schema, {
      position: { x: SHAFT_X, y: shaftY, z: stops[i] },
      serial: nextSerial(),
      below: { entity: segments[i - 1], port: 'ConveyorAny1' },
      above: { entity: segments[i], port: 'ConveyorAny0' },
    });
    passthroughs.push(hole);
    passAt.set(i, hole);
  }
  segments.forEach((seg, j) => setLiftPassthroughs(schema, seg, { under: passAt.get(j), over: passAt.get(j + 1) }));
  lifts.push(...segments);
  const first = segments[0];
  const last = segments.at(-1);
  links.push({
    ...tail,
    points: trunkPath(merge.out, first.ports.inp, CORRIDOR_X, mergeYOf(bus)),
    from: endOf(merge.out),
    to: { entity: first, port: first.ports.inp.name },
  });
  links.push({
    ...tail,
    points: trunkPath(last.ports.out, fan.root, CORRIDOR_X),
    from: { entity: last, port: last.ports.out.name },
    to: endOf(fan.root),
  });
}

const beltResult = addBelts(schema, game, { links, serial: nextSerial });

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

// 节点自检：不许落在同层机器的占地里，节点之间也不许挤在一起
const nodeProblems = [];
for (const n of nodes) {
  for (const b of built) {
    const a = b.aabb;
    const sameLevel = n.z > a.minZ - 200 && n.z < a.maxZ + 200;
    if (!sameLevel) continue;
    if (n.x > a.minX - 100 && n.x < a.maxX + 100 && n.y > a.minY - 100 && n.y < a.maxY + 100) {
      nodeProblems.push(`${n.kind}（${n.x},${n.y},z${n.z}）压在 ${b.entry.slug} 上`);
    }
  }
  for (const m of nodes) {
    if (m === n) continue;
    if (Math.abs(m.z - n.z) > 100) continue;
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

// 地板整块铺满：升降机穿层靠在地板中心盖一个地板孔（真实蓝图里地砖仍在，孔自己挖洞）
const floors = layers.map((l) => addFloor(schema, { bounds: floorBounds, base: l.baseZ, serial: nextSerial }));
const nodeEntities = nodes.map(nodeEntity);

// 越界自检：所有落点（带子按样条点算）都必须在地板范围内
const outside = [];
for (const e of [...machines, ...power.poles, ...nodeEntities, ...lifts, ...passthroughs, ...beltResult.belts]) {
  const actor = e.objects[0];
  const t = actor.transform.translation;
  const pts = actor.properties?.mSplineData?.values?.map((v) => v.properties.Location.value) ?? [{ x: 0, y: 0 }];
  const bad = pts.find((p) => t.x + p.x < 0 || t.y + p.y < 0 || t.x + p.x > W_CM || t.y + p.y > D_CM);
  if (bad) {
    outside.push(
      `${actor.typePath.split('/').pop().split('.')[0]} ${e.instanceName.split('.').pop()}（${(t.x + bad.x).toFixed(0)},${(t.y + bad.y).toFixed(0)}）`,
    );
  }
}
if (outside.length) {
  console.error(`有 ${outside.length} 个实体超出地板：\n  ${outside.slice(0, 5).join('\n  ')}`);
  process.exit(1);
}

const entities = [
  ...machines,
  ...power.poles,
  ...power.wires,
  ...nodeEntities,
  ...lifts,
  ...passthroughs,
  ...beltResult.belts,
  ...floors.flatMap((f) => f.tiles),
];
const blueprint = assemble(schema, game, entities, {
  bounds: floorBounds,
  size: {
    x: Math.round(W_CM / FOUNDATION_CM),
    y: Math.round(D_CM / FOUNDATION_CM),
    z: Math.max(4, Math.ceil(totalHeight / FOUNDATION_CM)),
  },
});
const { sbp, cfg } = write(blueprint);
const verifyProblems = verify(schema, game, sbp, cfg, machines, [
  ...power.poles,
  ...power.wires,
  ...nodeEntities,
  ...lifts,
  ...passthroughs,
  ...beltResult.belts,
  ...floors.flatMap((f) => f.tiles),
]);

const outDir = path.join('tmp', 'gen');
fs.mkdirSync(outDir, { recursive: true });
const base = path.join(outDir, target);
fs.writeFileSync(`${base}.sbp`, sbp);
fs.writeFileSync(`${base}.sbpcfg`, cfg);

const cells = (cm) => (cm / FOUNDATION_CM).toFixed(1);
console.log(`目标 ${target}：${plan.length} 个工段 / ${placements.length} 台机器 / ${layers.length} 层`);
for (const l of layers) {
  const clocks = l.entries.map((e) => e.clock);
  const lo = Math.min(...clocks);
  const hi = Math.max(...clocks);
  const items = l.steps.map((s) => `${s.item}×${s.count}`).join(' + ');
  console.log(
    `  第 ${l.index} 层 z=${(l.baseZ / 100).toFixed(1)}–${((l.baseZ + l.height) / 100).toFixed(1)} m  ${items}  （${l.flow.toFixed(0)}/min，时钟 ${(lo * 100).toFixed(1)}${lo === hi ? '' : `–${(hi * 100).toFixed(1)}`}%）`,
  );
}
const reduced = [...clockChanges.values()];
if (reduced.length) {
  console.log(
    `\n按供料降速：${reduced.map((c) => `${c.item} ${c.count} 台 ${(c.from * 100).toFixed(1)}%→${(c.to * 100).toFixed(1)}%`).join('、')}`,
  );
}
console.log(
  `\n占地 ${sizeCells[0]} × ${sizeCells[1]} 格（${W_CM / 100} × ${D_CM / 100} m），总高 ${(totalHeight / 100).toFixed(1)} m`,
);
console.log(`机器区 ${cells(ROW_WIDTH)} 格宽 / 已用深度 ${cells(Math.max(...layers.map((l) => l.bounds.maxY + TAIL)))} 格`);
console.log(
  `电线杆 ${power.stats.poles} 根 / 电线 ${power.stats.wires} 根 / 地基 ${floors.reduce((n, f) => n + f.stats.tiles, 0)} 块（${layers.length} 层 × ${floors[0].stats.columns}×${floors[0].stats.rows}）`,
);
console.log(
  `总线 ${busPlan.length} 条（合流器 ${nodes.filter((n) => n.kind === 'merger').length} 台 / 分流器 ${nodes.filter((n) => n.kind === 'splitter').length} 台 / 跨层 ${liftY.size} 条：升降机 ${lifts.length} 段 + 地板孔 ${passthroughs.length} 个）`,
);
for (const b of busPlan) {
  const via = b.producerLayer === b.layer ? `第 ${b.layer} 层` : `第 ${b.producerLayer} 层 → 第 ${b.layer} 层`;
  console.log(
    `  ${b.item.padEnd(22)} 上游 ${String(b.producers.length).padStart(2)} 台 → 下游 ${String(b.leaves.length).padStart(2)} 口（${via}，${b.supply.toFixed(0)}/${b.demand.toFixed(1)} 每分钟，树深 ${b.depth}）`,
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
