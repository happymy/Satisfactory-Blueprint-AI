// 块间物流：同层固体用传送带接起来。
//
// 每个分块对外只有 1 个固体进口（分流器 Input1）和 1 个固体出口（合流器 Output1），
// 但一个产品往往有多个生产块、多个消费块，所以要补分流/合流节点：
//   · 一个出口喂 n 个消费块 → 串 n-1 个分流器（均分＋堵口溢出，末端只拿自己那份）；
//   · 一个进口吃 k 个生产块 → 串 k-1 个合流器。
// 节点摆在端口附近的走廊空格里，节点之间用 2 m 短带子连，长距离走 route.js 的 A*。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';import { addBelts } from './belt.js';
import { addPipes } from './pipe.js';
import { collectPorts, MERGER_PATH, SPLITTER_PATH } from './ports.js';
import { makeGrid, route, withZ } from './route.js';

const FLUIDS = new Set([
  'water', 'crude-oil', 'heavy-oil-residue', 'polymer-resin', 'fuel', 'liquid-turbofuel',
  'liquid-biofuel', 'sulfuric-acid', 'nitric-acid', 'alumina-solution', 'nitrogen-gas',
  'rocket-fuel', 'dark-matter-residue', 'liquid-dark-matter-residue', 'dissolved-silica',
  'excited-photonic-matter',
]);

const shareOf = (e) => {
  const total = e.step.clocks.reduce((a, c) => a + c, 0) || 1;
  return e.clocks.reduce((a, c) => a + c, 0) / total;
};

const OFFSET = {
  merger: { Input1: { x: -100, y: 0 }, Input2: { x: 0, y: 100 }, Output1: { x: 100, y: 0 } },
  splitter: { Input1: { x: -100, y: 0 }, Output1: { x: 100, y: 0 }, Output2: { x: 0, y: 100 } },
};

/**
 * @param {{entries: object[], layers: object[], layerRect: object[], poles: object[], serial: () => number}} opts
 */
export function addTransport(schema, game, { entries, layers, layerRect, poles = [], rings = [], serial }) {
  const out = { belts: [], nodes: [], problems: [], stats: { links: 0, belts: 0, splitters: 0, mergers: 0, length: 0 } };
  const blockRef = (entry, host) => ({ objects: entry.objects, instanceName: host.instanceName });
  const nodePos = (entity, port) => {
    const t = entity.objects[0].transform.translation;
    const o = OFFSET[entity.kind][port];
    return { x: t.x + o.x, y: t.y + o.y, z: t.z };
  };

  // ---- 每层的栅格（走廊、块外空地）
  const floorRect = (r) => ({
    minX: Math.floor(r.minX / 800) * 800,
    minY: Math.floor(r.minY / 800) * 800,
    maxX: Math.ceil(r.maxX / 800) * 800,
    maxY: Math.ceil(r.maxY / 800) * 800,
  });
  const grids = layers.map((layer, li) => {
    const rect = layerRect[li];
    if (!rect) return null;
    return makeGrid({
      bounds: floorRect(rect),
      blocks: entries.filter((e) => e.layer === li).map((e) => e.bounds),
      poles: poles
        .filter((p) => Math.abs(p.objects[0].transform.translation.z - layer.base) < 400)
        .map((p) => p.objects[0].transform.translation),
    });
  });
  const used = layers.map(() => new Map());

  // ---- 生产/消费能力（按块分摊）
  const producers = new Map(); // item -> [{ entry, left }]
  entries.forEach((e, idx) => {
    e.idx = idx;
    const share = shareOf(e);
    for (const o of e.step.outputs) {
      if (FLUIDS.has(o.item)) continue;
      if (!producers.has(o.item)) producers.set(o.item, []);
      producers.get(o.item).push({ entry: e, left: o.rate * share });
    }
  });

  // ---- 同层固体链接：消费块按需从同层生产块取料
  const links = [];
  for (const e of entries) {
    const share = shareOf(e);
    for (const i of e.step.inputs) {
      if (FLUIDS.has(i.item)) continue;
      const src = (producers.get(i.item) ?? []).filter((p) => p.entry.layer === e.layer && p.left > 1e-6);
      if (!src.length) continue; // 地图资源或跨层供给，本阶段不接
      let need = i.rate * share;
      const parts = [];
      for (const p of src) {
        if (need <= 1e-6) break;
        const take = Math.min(p.left, need);
        p.left -= take;
        need -= take;
        parts.push({ producer: p.entry, flow: take });
      }
      if (need > 1e-6) out.problems.push(`${e.step.item} 的 ${i.item} 缺 ${Math.round(need)}/min（同层产量不够）`);
      if (parts.length) links.push({ consumer: e, item: i.item, parts });
    }
  }

  // ---- 端口分配：每个链接一个进口，每个 (生产块,物料) 一个出口
  const freeIn = new Map();
  const freeOut = new Map();
  for (const e of entries) {
    freeIn.set(e, [...(collectPorts(e).solidIn ?? [])].reverse());
    freeOut.set(e, [...(collectPorts(e).solidOut ?? [])].reverse());
  }
  const groups = new Map(); // `${producer.idx}|${item}` -> { producer, item, consumers: [{ link, flow }] }
  for (const link of links) {
    link.inPort = freeIn.get(link.consumer)?.pop() ?? null;
    if (!link.inPort) {
      out.problems.push(`${link.consumer.step.item} 没有空的固体进口（需要 ${link.item}）`);
      continue;
    }
    for (const p of link.parts) {
      const key = `${p.producer.idx}|${link.item}`;
      if (!groups.has(key)) groups.set(key, { producer: p.producer, item: link.item, consumers: [] });
      groups.get(key).consumers.push({ link, flow: p.flow });
    }
  }
  for (const g of groups.values()) {
    g.port = freeOut.get(g.producer)?.pop() ?? null;
    if (!g.port) out.problems.push(`${g.producer.step.item} 没有空的固体出口（${g.item}）`);
  }

  const nodeAt = (kind, pos) => {
    const e = cloneSample(schema.buildings[kind === 'merger' ? MERGER_PATH : SPLITTER_PATH], {
      serial: serial(),
      position: pos,
      yaw: 0,
    });
    e.kind = kind;
    out.nodes.push(e);
    out.stats[kind === 'merger' ? 'mergers' : 'splitters'] += 1;
    return e;
  };

  // ---- 节点：消费侧合流链、生产侧分流链
  for (const link of links) {
    if (!link.inPort) continue;
    const li = link.consumer.layer;
    const grid = grids[li];
    if (!grid) continue;
    const total = link.parts.reduce((n, p) => n + p.flow, 0);
    link.final = {
      entity: blockRef(link.consumer, link.inPort.host),
      port: link.inPort.name,
      pos: link.inPort.pos,
      flow: total,
    };
    if (link.parts.length < 2) continue;
    const spots = grid.claimRun(link.inPort.pos, link.parts.length - 1);
    if (!spots) {
      out.problems.push(`${link.consumer.step.item} 的 ${link.item} 合流器没地方摆`);
      continue;
    }
    const nodes = spots.map((p) => nodeAt('merger', { x: p.x, y: p.y, z: link.inPort.pos.z }));
    link.nodes = nodes;
    link.parts.forEach((p, i) => {
      p.target = i === 0
        ? { entity: nodes[0], port: 'Input1', pos: nodePos(nodes[0], 'Input1') }
        : { entity: nodes[i - 1], port: 'Input2', pos: nodePos(nodes[i - 1], 'Input2') };
    });
    // 合流链把总量送进消费口
    link.final = { entity: nodes.at(-1), port: 'Output1', pos: nodePos(nodes.at(-1), 'Output1'), flow: total, tail: true };
  }
  for (const g of groups.values()) {
    if (!g.port) continue;
    const li = g.producer.layer;
    const grid = grids[li];
    if (!grid) continue;
    const total = g.consumers.reduce((n, c) => n + c.flow, 0);
    g.source = { entity: blockRef(g.producer, g.port.host), port: g.port.name, pos: g.port.pos, flow: total };
    if (g.consumers.length < 2) {
      g.consumers[0].source = g.source;
      continue;
    }
    const spots = grid.claimRun(g.port.pos, g.consumers.length - 1);
    if (!spots) {
      out.problems.push(`${g.producer.step.item} 的 ${g.item} 分流器没地方摆`);
      g.consumers.forEach((c) => (c.source = g.source));
      continue;
    }
    const nodes = spots.map((p) => nodeAt('splitter', { x: p.x, y: p.y, z: g.port.pos.z }));
    g.nodes = nodes;
    g.consumers.forEach((c, i) => {
      // n 个消费块、n-1 个分流器：前 n-1 个走 Output2，最后一个走末尾的 Output1
      c.source = i < nodes.length
        ? { entity: nodes[i], port: 'Output2', pos: nodePos(nodes[i], 'Output2') }
        : { entity: nodes.at(-1), port: 'Output1', pos: nodePos(nodes.at(-1), 'Output1') };
    });
    for (let i = 0; i < nodes.length - 1; i++) {
      g.nodes[i].next = { entity: nodes[i + 1], port: 'Input1', pos: nodePos(nodes[i + 1], 'Input1'), flow: total };
    }
  }

  // ---- 铺带子：长腿走 A*，节点间的短腿直连
  const legs = [];
  for (const g of groups.values()) {
    if (!g.source) continue;
    if (g.nodes?.length) {
      legs.push({ from: g.source, to: { entity: g.nodes[0], port: 'Input1', pos: nodePos(g.nodes[0], 'Input1') }, flow: g.source.flow, li: g.producer.layer });
      for (let i = 0; i < g.nodes.length - 1; i++) {
        legs.push({ from: { entity: g.nodes[i], port: 'Output1', pos: nodePos(g.nodes[i], 'Output1') }, to: { entity: g.nodes[i + 1], port: 'Input1', pos: nodePos(g.nodes[i + 1], 'Input1') }, flow: g.source.flow, li: g.producer.layer });
      }
    }
  }
  for (const link of links) {
    if (!link.inPort) continue;
    if (link.nodes?.length) {
      for (let i = 0; i < link.nodes.length - 1; i++) {
        legs.push({ from: { entity: link.nodes[i], port: 'Output1', pos: nodePos(link.nodes[i], 'Output1') }, to: { entity: link.nodes[i + 1], port: 'Input1', pos: nodePos(link.nodes[i + 1], 'Input1') }, flow: link.final.flow, li: link.consumer.layer });
      }
      legs.push({
        from: link.final,
        to: { entity: blockRef(link.consumer, link.inPort.host), port: link.inPort.name, pos: link.inPort.pos },
        flow: link.final.flow,
        li: link.consumer.layer,
      });
    }
    for (const p of link.parts) {
      const src = groups.get(`${p.producer.idx}|${link.item}`)?.consumers.find((c) => c.link === link)?.source;
      const target = p.target ?? link.final;
      if (!src || !target) continue;
      legs.push({ from: src, to: target, flow: p.flow, li: link.consumer.layer });
      out.stats.links += 1;
    }
  }

  const beltLinks = [];
  for (const leg of legs) {
    if (!leg.from?.entity || !leg.to?.entity) continue;
    const grid = grids[leg.li];
    const straight = Math.hypot(leg.to.pos.x - leg.from.pos.x, leg.to.pos.y - leg.from.pos.y);
    let pts = null;
    if (grid && straight > 400) pts = route(grid, leg.from.pos, leg.to.pos, { used: used[leg.li] });
    if (!pts) pts = [{ x: leg.from.pos.x, y: leg.from.pos.y }, { x: leg.to.pos.x, y: leg.to.pos.y }];
    beltLinks.push({
      points: withZ(pts, leg.from.pos.z, leg.to.pos.z),
      // 全厂统一 Mk6：低档带子在 250% 时钟下会卡流量
      flow: 1200,
      from: { entity: leg.from.entity, port: leg.from.port },
      to: { entity: leg.to.entity, port: leg.to.port },
    });
  }
  const belt = addBelts(schema, game, { links: beltLinks, serial });
  if (process.argv.includes('--dump')) {
    fs.writeFileSync(
      `tmp/legs-${process.argv[process.argv.indexOf('--name') + 1]}.json`,
      JSON.stringify(
        beltLinks.map((l) => ({
          from: { name: l.from.entity.instanceName, port: l.from.port },
          to: { name: l.to.entity.instanceName, port: l.to.port },
          flow: l.flow,
          points: l.points,
        })),
        null,
        1,
      ),
    );
  }
  out.belts = belt.belts;
  out.problems.push(...belt.problems);
  out.stats.belts = belt.stats.belts;
  out.stats.length = belt.stats.length;

  // ---- 液体：每个消费块的每个液体输入单独拉管（Mk2 一根 600/min，超了就并几根）。
  // 地图液体（水/原油/氮气）没有产出块，管子拉到地基边缘留一个开口，由玩家从外面接。
  const FLUID_CAP = 600;
  const portCache = new Map(entries.map((e) => [e, collectPorts(e)]));
  const fluidAny = new Map(entries.map((e) => [e, [...(portCache.get(e).fluidAny ?? [])]]));
  const take = (e, kind) => {
    // 先拿已经判明进/出的口，再拿没判明的
    const p = portCache.get(e)[kind].pop() ?? fluidAny.get(e).pop() ?? null;
    return p;
  };
  const producersByFluid = new Map();
  const producedOf = new Map();
  for (const e of entries) {
    const share = shareOf(e);
    for (const o of e.step.outputs) {
      if (!FLUIDS.has(o.item)) continue;
      if (!producersByFluid.has(o.item)) producersByFluid.set(o.item, []);
      producersByFluid.get(o.item).push({ entry: e, left: o.rate * share });
      producedOf.set(o.item, (producedOf.get(o.item) ?? 0) + o.rate * share);
    }
  }

  const riserUsed = new Set();
  const holes = [];
  const center = (e) => ({
    x: (e.bounds.minX + e.bounds.maxX) / 2,
    y: (e.bounds.minY + e.bounds.maxY) / 2,
  });
  const edgePoint = (grid, p) => {
    const b = grid.bounds;
    const l = { at: { x: b.minX + 100, y: Math.min(Math.max(p.y, b.minY + 100), b.maxY - 100) }, d: p.x - b.minX };
    const r = { at: { x: b.maxX - 100, y: Math.min(Math.max(p.y, b.minY + 100), b.maxY - 100) }, d: b.maxX - p.x };
    const t = { at: { x: Math.min(Math.max(p.x, b.minX + 100), b.maxX - 100), y: b.maxY - 100 }, d: b.maxY - p.y };
    const bo = { at: { x: Math.min(Math.max(p.x, b.minX + 100), b.maxX - 100), y: b.minY + 100 }, d: p.y - b.minY };
    return [l, r, t, bo].sort((a, c) => a.d - c.d)[0].at;
  };
  /** 竖管落点：经过的每一层都要空着；穿透的那块地砖也不能压到裸机台那圈地基。 */
  const riserAt = (la, lb, a, b) => {
    const lo = Math.min(la, lb);
    const hi = Math.max(la, lb);
    const gs = [];
    for (let i = lo; i <= hi; i++) if (grids[i]) gs.push(grids[i]);
    if (gs.length !== hi - lo + 1) return null;
    const breaksRing = (x, y, li) =>
      rings.some(
        (r) =>
          r.layer === li &&
          x + 400 > r.minX &&
          x - 400 < r.maxX &&
          y + 400 > r.minY &&
          y - 400 < r.maxY,
      );
    const b0 = gs[0].bounds;
    let best = null;
    let bestD = Infinity;
    for (let x = b0.minX + 200; x <= b0.maxX - 200; x += 400) {
      for (let y = b0.minY + 200; y <= b0.maxY - 200; y += 400) {
        if (riserUsed.has(`${x},${y}`)) continue;
        if (!gs.every((g) => g.free(g.ixOf(x), g.iyOf(y)))) continue;
        if (hi > lo && [...Array(hi - lo + 1)].some((_, k) => breaksRing(x, y, lo + k + 1))) continue;
        const d = Math.hypot(x - a.x, y - a.y) + Math.hypot(x - b.x, y - b.y);
        if (d < bestD) {
          bestD = d;
          best = { x, y };
        }
      }
    }
    return best;
  };

  /** 从 a 到 b 的管道折线；跨层走竖管并在地板上开洞，找不到竖管位置返回 null。 */
  const runPipe = (la, lb, a, b) => {
    if (!grids[la] || !grids[lb]) return withZ([a, b], a.z, b.z);
    if (la === lb) {
      const pts = route(grids[la], a, b, { used: used[la] }) ?? [a, b];
      return withZ(pts, a.z, b.z);
    }
    const riser = riserAt(la, lb, a, b);
    if (!riser) return null;
    riserUsed.add(`${riser.x},${riser.y}`);
    const pa = route(grids[la], a, riser, { used: used[la] }) ?? [a, riser];
    const pb = route(grids[lb], riser, b, { used: used[lb] }) ?? [riser, b];
    for (let li = Math.min(la, lb) + 1; li <= Math.max(la, lb); li++) holes.push({ x: riser.x, y: riser.y, layer: li });
    return [
      ...pa.map((p) => ({ ...p, z: a.z })),
      { x: riser.x, y: riser.y, z: b.z },
      ...pb.map((p) => ({ ...p, z: b.z })),
    ];
  };

  // 一根管只能接一个口、中途不能分流，所以"某个生产块的一股产量"必须整根给同一个消费块。
  // 分配顺序：先内部副产（只在不会挤掉地图管时占口），剩下的再由地图边缘补水。
  const MAP_FLUID = new Set(['water', 'crude-oil', 'nitrogen-gas']);
  const fluidLinks = [];
  const demandOf = new Map();
  const edgeLink = (e, i, sink, flow) => {
    const grid = grids[e.layer];
    if (!grid) return false;
    const edge = edgePoint(grid, sink.pos);
    const pts = route(grid, sink.pos, edge, { used: used[e.layer] }) ?? [sink.pos, edge];
    fluidLinks.push({
      points: withZ(pts, sink.pos.z, sink.pos.z),
      flow,
      item: i.item,
      from: null,
      to: { entity: { objects: e.objects, instanceName: sink.host.instanceName }, port: sink.name, pos: sink.pos },
    });
    return true;
  };

  for (const e of entries) {
    const share = shareOf(e);
    for (const i of e.step.inputs) {
      if (!FLUIDS.has(i.item)) continue;
      const want = i.rate * share;
      if (want <= 1e-6) continue;
      demandOf.set(i.item, (demandOf.get(i.item) ?? 0) + want);
      const pool = producersByFluid.get(i.item) ?? [];
      const sinkOf = (sink) => ({ entity: { objects: e.objects, instanceName: sink.host.instanceName }, port: sink.name, pos: sink.pos });
      let spare = portCache.get(e).fluidIn.length + (portCache.get(e).fluidAny ?? []).length;
      let need = want;
      let moved = 0;
      let inline = 0;

      // 1) 内部副产：挑一股能整根吞下的产量；占一个口后剩下的需求还得有口可用
      for (;;) {
        if (need <= 1e-6) break;
        const src = pool
          .filter((p) => !p.dead && p.left > 1e-6)
          .sort(
            (a, b) =>
              b.left - a.left ||
              (a.entry.layer === e.layer ? 0 : 1e7) + Math.hypot(center(a.entry).x - e.bounds.minX, 0) -
                ((b.entry.layer === e.layer ? 0 : 1e7) + Math.hypot(center(b.entry).x - e.bounds.minX, 0)),
          )[0];
        if (!src) break;
        // 地图液体才有"从边缘补水"，所以只有它需要给后面的补水留口；
        // 副产液体（氧化铝溶液、燃料等）全靠内部对接，占满为止。
        if (MAP_FLUID.has(i.item)) {
          const rest = Math.max(0, need - Math.min(src.left, FLUID_CAP));
          if (inline + 1 + Math.ceil(rest / FLUID_CAP) > spare) break;
        }
        const sink = take(e, 'fluidIn');
        if (!sink) break;
        const port = take(src.entry, 'fluidOut');
        if (!port) {
          src.dead = true;
          break;
        }
        const points = runPipe(src.entry.layer, e.layer, port.pos, sink.pos);
        if (!points) {
          out.problems.push(`${i.item} 跨层（第 ${src.entry.layer}→${e.layer} 层）找不到竖管位置`);
          break;
        }
        const flow = Math.min(FLUID_CAP, need, src.left);
        src.left -= flow;
        fluidLinks.push({
          points,
          flow,
          item: i.item,
          from: { entity: { objects: src.entry.objects, instanceName: port.host.instanceName }, port: port.name, pos: port.pos },
          to: sinkOf(sink),
        });
        moved += flow;
        need -= flow;
        inline += 1;
        spare -= 1;
      }

      // 2) 剩下的：地图液体从地基边缘补水，一根管最多 600/min
      while (need > 1e-6) {
        if (!MAP_FLUID.has(i.item)) break; // 内部液体没有"地图"可补，只能少接
        const sink = take(e, 'fluidIn');
        if (!sink) {
          out.problems.push(`${e.step.item} 的 ${i.item} 没有空管口（还差 ${Math.round(need)}/min）`);
          break;
        }
        const flow = Math.min(FLUID_CAP, need);
        if (!edgeLink(e, i, sink, flow)) break;
        out.stats.mapFluids = (out.stats.mapFluids ?? 0) + 1;
        moved += flow;
        need -= flow;
      }
      if (moved + 1 < want) {
        // 需求量超过管口数 × 600 时只能少接，写进提示
        out.problems.push(`${e.step.item} 的 ${i.item} 只接了 ${Math.round(moved)}/${Math.round(want)}/min`);
      }
    }
  }

  // 没被消费掉的副产液体（水最多）：也拉到地基边缘留一个开口，不然生产块会堵死。
  for (const [item, pool] of producersByFluid) {
    for (const p of pool) {
      if (p.dead || p.left <= 1e-6) continue;
      const port = take(p.entry, 'fluidOut');
      if (!port) continue;
      const grid = grids[p.entry.layer];
      if (!grid) continue;
      const edge = edgePoint(grid, port.pos);
      const pts = route(grid, port.pos, edge, { used: used[p.entry.layer] }) ?? [port.pos, edge];
      fluidLinks.push({
        points: withZ(pts, port.pos.z, port.pos.z),
        flow: p.left,
        item,
        from: { entity: { objects: p.entry.objects, instanceName: port.host.instanceName }, port: port.name, pos: port.pos },
        to: null,
      });
      out.problems.push(`副产 ${item} ${Math.round(p.left)}/min（${p.entry.step.item}）留在地基边缘开口，需玩家接走`);
      p.left = 0;
    }
  }
  // CSV 本身不平衡时（产出 < 需求），逐块报"只接了 x/y"很误导，只报一条总量
  for (const [item, want] of demandOf) {
    if (MAP_FLUID.has(item)) continue; // 地图液体从边缘补，谈不上"产出"
    const made = producedOf.get(item) ?? 0;
    if (made + 1 < want) {
      out.problems.push(`液体总量不足：${item} 需求 ${Math.round(want)}/min > 产出 ${Math.round(made)}/min（CSV 配方本身不平衡）`);
    }
  }
  const pipe = addPipes(schema, { links: fluidLinks, serial });
  if (process.argv.includes('--dump')) {
    fs.writeFileSync(
      `tmp/fluid-${process.argv[process.argv.indexOf('--name') + 1]}.json`,
      JSON.stringify(
        fluidLinks.map((l) => ({
          item: l.item,
          flow: Math.round(l.flow),
          from: l.from ? `${l.from.entity.instanceName}.${l.from.port}` : '(开口)',
          to: l.to ? `${l.to.entity.instanceName}.${l.to.port}` : '',
          points: l.points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) })),
        })),
        null,
        1,
      ),
    );
  }
  out.pipes = pipe.pipes;
  out.holes = holes;
  out.stats.pipes = pipe.stats.pipes;
  out.stats.pipeLength = pipe.stats.length;
  out.stats.pipeOpen = pipe.stats.open;
  out.stats.fluidLinks = fluidLinks.length;
  out.problems.push(...pipe.problems);
  return out;
}
