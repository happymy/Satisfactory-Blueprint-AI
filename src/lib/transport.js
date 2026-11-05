// 块间物流：同层固体用传送带接起来。
//
// 每个分块对外只有 1 个固体进口（分流器 Input1）和 1 个固体出口（合流器 Output1），
// 但一个产品往往有多个生产块、多个消费块，所以要补分流/合流节点：
//   · 一个出口喂 n 个消费块 → 串 n-1 个分流器（均分＋堵口溢出，末端只拿自己那份）；
//   · 一个进口吃 k 个生产块 → 串 k-1 个合流器。
//
// 走线规则（改自"自动接但穿模"的版本）：
//   · 障碍改用**机器占地**而不是整块分块：分块内部本来就有过道，整块封死会把竖管/带子逼到墙上。
//   · 每个口先沿端口朝向拉一段引线（3 m）再布线，进出方向对了游戏才不会把分/合流器拧 90°。
//   · 节点（分/合流器）按来料方向旋转，节点之间沿同一条轴串起来。
//   · 同高度压上的两段，后生成的那段在交点处抬 2.5 m 做桥。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { addBelts, rotateXY } from './belt.js';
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

// 分/合流器自己的口（与 ports.json 一致）：节点按 yaw 转，口的位置和朝向跟着转。
const NODE_PORT = {
  merger: { Input1: { x: -100, y: 0 }, Input2: { x: 0, y: 100 }, Output1: { x: 100, y: 0 } },
  splitter: { Input1: { x: -100, y: 0 }, Output1: { x: 100, y: 0 }, Output2: { x: 0, y: 100 } },
};

const DEG = 180 / Math.PI;
const axis = (v) => {
  if (Math.hypot(v.x, v.y) < 1e-6) return { x: 1, y: 0 };
  return Math.abs(v.x) >= Math.abs(v.y) ? { x: Math.sign(v.x), y: 0 } : { x: 0, y: Math.sign(v.y) };
};
const yawOf = (v) => Math.round(Math.atan2(v.y, v.x) * DEG) % 360;
const LEAD = 300; // 端口引线长度
const BRIDGE = 250; // 交叉抬高
const RAMP = 600; // 抬高用的坡长

const dedupe = (pts) =>
  pts.filter(
    (p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y, p.z - pts[i - 1].z) > 25,
  );

const span = (pts) =>
  pts.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - pts[i].x, p.y - pts[i].y, p.z - pts[i].z), 0);

/**
 * 端口正前方被占时 A* 会把起点/终点吸附到引线后面，带子就会原路折返成一层皮。
 * 这时丢掉那一端的引线，让线直接从端口走到吸附点。
 */
const trimLeads = (fromPos, toPos, pts) => {
  const near2 = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
  let out = pts;
  if (out.length > 2 && near2(fromPos, out[1]) <= near2(fromPos, out[0])) out = out.slice(1);
  if (out.length > 2 && near2(toPos, out.at(-2)) <= near2(toPos, out.at(-1))) out = out.slice(0, -1);
  return out;
};

/** 两台机器的水平包围盒（建筑只有 yaw）。 */
const boxOf = (o, machineByPath, grow = 200) => {
  const f = machineByPath.get(o.typePath)?.clearance?.footprint;
  if (!f) return null;
  const t = o.transform.translation;
  const q = o.transform.rotation;
  const yaw = 2 * Math.atan2(q?.z ?? 0, q?.w ?? 1);
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const hx = (f.w * 100) / 2 + grow;
  const hy = (f.d * 100) / 2 + grow;
  const ex = Math.abs(hx * c) + Math.abs(hy * s);
  const ey = Math.abs(hx * s) + Math.abs(hy * c);
  return { minX: t.x - ex, minY: t.y - ey, maxX: t.x + ex, maxY: t.y + ey };
};

/** 两条线段的 2D 交点（参数），端点附近不算。 */
const crossPoint = (a, b, c, d) => {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = d.x - c.x;
  const sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
  const u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  if (t <= 0.02 || t >= 0.98 || u <= 0.02 || u >= 0.98) return null;
  return { t, u };
};

/** 在交点所在段上做梯形桥：先升 2.5 m、跨过交点、再落回来。 */
const applyBridge = (points, marks) => {
  const out = [points[0]];
  for (let i = 0; i < points.length - 1; i++) {
    const A = points[i];
    const B = points[i + 1];
    const L = Math.hypot(B.x - A.x, B.y - A.y);
    const list = [...(marks.get(i) ?? [])].sort((a, b) => a - b);
    if (!list.length || L < 900) {
      out.push(B);
      continue;
    }
    const cuts = new Set();
    for (const s of list) {
      for (const d of [-RAMP - 100, -100, 100, RAMP + 100]) {
        const v = s + d;
        if (v > 25 && v < L - 25) cuts.add(v);
      }
    }
    for (const s of [...cuts].sort((a, b) => a - b)) {
      const t = s / L;
      const raise = Math.max(
        0,
        ...list.map((m) => {
          const d = Math.abs(s - m);
          if (d <= 100) return BRIDGE;
          if (d >= RAMP + 100) return 0;
          return BRIDGE * (1 - (d - 100) / RAMP);
        }),
      );
      out.push({ x: A.x + (B.x - A.x) * t, y: A.y + (B.y - A.y) * t, z: A.z + (B.z - A.z) * t + raise });
    }
    out.push(B);
  }
  return out;
};

/** 后生成的线遇到同高度的已有线就抬桥；抬完再登记成新的障碍。 */
const bridgeRuns = (runs) => {
  const placed = [];
  for (const run of runs) {
    if (!run.points?.length) continue;
    const segs = run.points.slice(1).map((b, i) => ({ a: run.points[i], b, i }));
    const marks = new Map();
    for (const other of placed) {
      for (const s of segs) {
        const ls = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
        if (ls < 700) continue;
        for (const o of other) {
          const lo = Math.hypot(o.b.x - o.a.x, o.b.y - o.a.y);
          if (lo < 700) continue;
          // 高度先粗筛，省掉大部分线段对
          if (Math.abs(s.a.z - o.a.z) > 800) continue;
          const at = crossPoint(s.a, s.b, o.a, o.b);
          if (!at) continue;
          const zs = s.a.z + (s.b.z - s.a.z) * at.t;
          const zo = o.a.z + (o.b.z - o.a.z) * at.u;
          if (Math.abs(zs - zo) > 150) continue;
          const d = at.t * ls;
          if (d < 300 || ls - d < 300) continue;
          if (!marks.has(s.i)) marks.set(s.i, []);
          marks.get(s.i).push(d);
        }
      }
    }
    if (marks.size) run.points = applyBridge(run.points, marks);
    placed.push(run.points.slice(1).map((b, i) => ({ a: run.points[i], b })));
  }
};

/**
 * @param {{entries: object[], layers: object[], layerRect: object[], poles: object[], serial: () => number}} opts
 */
export function addTransport(schema, game, { entries, layers, layerRect, poles = [], rings = [], serial }) {
  const out = {
    belts: [],
    pipes: [],
    nodes: [],
    problems: [],
    stats: { links: 0, belts: 0, splitters: 0, mergers: 0, length: 0 },
  };
  const machineByPath = new Map(Object.values(game.machines).map((m) => [m.buildPath, m]));
  const blockRef = (entry, host) => ({ objects: entry.objects, instanceName: host.instanceName });

  // ---- 每层的栅格：机器占地是障碍，块内过道照样能走
  const floorRect = (r) => ({
    minX: Math.floor(r.minX / 800) * 800,
    minY: Math.floor(r.minY / 800) * 800,
    maxX: Math.ceil(r.maxX / 800) * 800,
    maxY: Math.ceil(r.maxY / 800) * 800,
  });
  const grids = layers.map((layer, li) => {
    const rect = layerRect[li];
    if (!rect) return null;
    const obstacles = entries
      .filter((e) => e.layer === li)
      .flatMap((e) => e.objects.map((o) => (o.transform && o.properties?.mPendingPotential ? boxOf(o, machineByPath) : null)))
      .filter(Boolean);
    return makeGrid({
      bounds: floorRect(rect),
      blocks: obstacles,
      poles: poles
        .filter((p) => Math.abs(p.objects[0].transform.translation.z - layer.base) < 400)
        .map((p) => p.objects[0].transform.translation),
    });
  });
  const used = layers.map(() => new Map());

  // ---- 端口对象：{ entity, port, pos, facing }
  const blockPort = (entry, p) => ({
    entity: blockRef(entry, p.host),
    port: p.name,
    pos: p.pos,
    facing: axis(p.facing ?? { x: 1, y: 0 }),
  });
  const nodePort = (node, name) => {
    const t = node.objects[0].transform.translation;
    const off = NODE_PORT[node.kind][name];
    const r = rotateXY({ x: off.x, y: off.y, z: 0 }, node.yaw);
    return {
      entity: node,
      port: name,
      pos: { x: t.x + r.x, y: t.y + r.y, z: t.z },
      facing: axis(r),
    };
  };
  const leadAt = (p, len = LEAD) => ({
    x: p.pos.x + p.facing.x * len,
    y: p.pos.y + p.facing.y * len,
    z: p.pos.z,
  });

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
  const portCache = new Map(entries.map((e) => [e, collectPorts(e)]));
  for (const e of entries) {
    freeIn.set(e, [...portCache.get(e).solidIn].reverse());
    freeOut.set(e, [...portCache.get(e).solidOut].reverse());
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

  const nodeAt = (kind, pos, yaw) => {
    const e = cloneSample(schema.buildings[kind === 'merger' ? MERGER_PATH : SPLITTER_PATH], {
      serial: serial(),
      position: pos,
      yaw,
    });
    e.kind = kind;
    e.yaw = yaw;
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
    link.final = { ...blockPort(link.consumer, link.inPort), flow: total };
    if (link.parts.length < 2) continue;
    const facing = link.final.facing;
    // 合流器放在消费口外侧，Output1 朝回消费口（yaw 让 +X 转到 -facing）
    const yaw = yawOf({ x: -facing.x, y: -facing.y });
    const spots = grid.claimRun(link.final.pos, link.parts.length - 1, facing);
    if (!spots) {
      out.problems.push(`${link.consumer.step.item} 的 ${link.item} 合流器没地方摆`);
      continue;
    }
    // 远端在前：链从远往近流，最后一台的 Output1 正对消费口
    const nodes = spots.reverse().map((p) => nodeAt('merger', { x: p.x, y: p.y, z: link.final.pos.z }, yaw));
    link.nodes = nodes;
    link.parts.forEach((p, i) => {
      p.target = i === 0 ? nodePort(nodes[0], 'Input1') : nodePort(nodes[i - 1], 'Input2');
    });
    link.final = { ...nodePort(nodes.at(-1), 'Output1'), flow: total, tail: true };
  }
  for (const g of groups.values()) {
    if (!g.port) continue;
    const li = g.producer.layer;
    const grid = grids[li];
    if (!grid) continue;
    const total = g.consumers.reduce((n, c) => n + c.flow, 0);
    g.source = { ...blockPort(g.producer, g.port), flow: total };
    if (g.consumers.length < 2) {
      g.consumers[0].source = g.source;
      continue;
    }
    const facing = g.source.facing;
    // 分流器沿出口朝外排，Input1 朝回出口（yaw 让 -X 转到 -facing）
    const yaw = yawOf(facing);
    const spots = grid.claimRun(g.source.pos, g.consumers.length - 1, facing);
    if (!spots) {
      out.problems.push(`${g.producer.step.item} 的 ${g.item} 分流器没地方摆`);
      g.consumers.forEach((c) => (c.source = g.source));
      continue;
    }
    const nodes = spots.map((p) => nodeAt('splitter', { x: p.x, y: p.y, z: g.source.pos.z }, yaw));
    g.nodes = nodes;
    g.consumers.forEach((c, i) => {
      // n 个消费块、n-1 个分流器：前 n-1 个走 Output2，最后一个走末尾的 Output1
      c.source = i < nodes.length
        ? { ...nodePort(nodes[i], 'Output2') }
        : { ...nodePort(nodes.at(-1), 'Output1') };
    });
    for (let i = 0; i < nodes.length - 1; i++) {
      nodes[i].next = nodePort(nodes[i + 1], 'Input1');
    }
  }

  // 固体多余产量：没有消费块要，带子会堵死上游（这里不混带、不做溢出，只能报出来）
  const surplus = new Map();
  for (const [item, pool] of producers) {
    const left = pool.reduce((n, p) => n + Math.max(0, p.left), 0);
    if (left > 1) surplus.set(item, (surplus.get(item) ?? 0) + left);
  }
  for (const [item, left] of surplus) {
    out.problems.push(`固体 ${item} 多出 ${Math.round(left)}/min 没人要（上游会堵）`);
  }

  // ---- 带子走线：两端沿朝向拉引线，中间走 A*
  const legs = [];
  for (const g of groups.values()) {
    if (!g.source) continue;
    if (g.nodes?.length) {
      legs.push({ from: g.source, to: nodePort(g.nodes[0], 'Input1'), flow: g.source.flow, li: g.producer.layer, item: g.item });
      for (let i = 0; i < g.nodes.length - 1; i++) {
        legs.push({ from: nodePort(g.nodes[i], 'Output1'), to: nodePort(g.nodes[i + 1], 'Input1'), flow: g.source.flow, li: g.producer.layer, item: g.item });
      }
    }
  }
  for (const link of links) {
    if (!link.inPort) continue;
    if (link.nodes?.length) {
      for (let i = 0; i < link.nodes.length - 1; i++) {
        legs.push({ from: nodePort(link.nodes[i], 'Output1'), to: nodePort(link.nodes[i + 1], 'Input1'), flow: link.final.flow, li: link.consumer.layer, item: link.item });
      }
      legs.push({
        from: { ...nodePort(link.nodes.at(-1), 'Output1'), flow: link.final.flow },
        to: { ...blockPort(link.consumer, link.inPort), flow: link.final.flow },
        flow: link.final.flow,
        li: link.consumer.layer,
        item: link.item,
      });
    }
    for (const p of link.parts) {
      const src = groups.get(`${p.producer.idx}|${link.item}`)?.consumers.find((c) => c.link === link)?.source;
      const target = p.target ?? link.final;
      if (!src || !target) continue;
      legs.push({ from: src, to: target, flow: p.flow, li: link.consumer.layer, item: link.item });
      out.stats.links += 1;
    }
  }

  // 一条带子只走一种物料：同一个分/合流器上的所有接口必须是同一种物料。
  const nodeItems = new Map();
  for (const leg of legs) {
    for (const end of [leg.from, leg.to]) {
      const name = end?.entity?.instanceName;
      if (!name || !/ConveyorAttachment(Splitter|Merger)/.test(name)) continue;
      if (!nodeItems.has(name)) nodeItems.set(name, new Set());
      nodeItems.get(name).add(leg.item);
    }
  }
  for (const [name, items] of nodeItems) {
    if (items.size > 1) out.problems.push(`分/合流器 ${name.split('.').pop()} 混了 ${[...items].join('/')}（不许混带）`);
  }

  const buildRun = (from, to, li) => {
    const d = Math.hypot(to.pos.x - from.pos.x, to.pos.y - from.pos.y);
    const l = Math.min(LEAD, Math.max(80, d / 3));
    const a = leadAt(from, l);
    const b = leadAt(to, l);
    const grid = grids[li];
    let mid = null;
    if (grid && d > 500) mid = route(grid, a, b, { used: used[li] });
    if (!mid) mid = [a, b];
    mid = trimLeads(from.pos, to.pos, mid);
    const flat = mid.map((p) => ({ x: p.x, y: p.y, z: from.pos.z }));
    return withZ(dedupe([from.pos, ...flat, to.pos]), from.pos.z, to.pos.z);
  };

  const beltLinks = legs
    .filter((leg) => leg.from?.entity && leg.to?.entity)
    .map((leg) => ({ points: buildRun(leg.from, leg.to, leg.li), flow: 1200, from: leg.from, to: leg.to }))
    .filter((l) => span(l.points) > 50);
  if (process.env.TRACE) console.error('legs', legs.length, 'belts', beltLinks.length, beltLinks.map((l) => Math.round(span(l.points))).sort((a, b) => b - a).slice(0, 8).join(','));
  // ---- 液体：每个消费块的每个液体输入单独拉管（Mk2 一根 600/min，超了就并几根）。
  // 地图液体（水/原油/氮气）没有产出块，管子拉到地基边缘留一个开口，由玩家从外面接。
  const FLUID_CAP = 600;
  const fluidAny = new Map(entries.map((e) => [e, [...(portCache.get(e).fluidAny ?? [])]]));
  const take = (e, kind) => {
    // 先拿已经判明进/出的口，再拿没判明的
    return portCache.get(e)[kind].pop() ?? fluidAny.get(e).pop() ?? null;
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

  /** 从 a 口到 b 口的管道折线；跨层走竖管并在地板上开洞，找不到竖管位置返回 null。 */
  const runPipe = (la, lb, a, b) => {
    if (!grids[la] || !grids[lb]) return dedupe([a.pos, b.pos]);
    const aL = leadAt(a);
    const bL = leadAt(b);
    if (la === lb) {
      const pts = trimLeads(a.pos, b.pos, route(grids[la], aL, bL, { used: used[la] }) ?? [aL, bL]);
      return withZ(dedupe([a.pos, ...pts.map((p) => ({ x: p.x, y: p.y, z: a.pos.z })), b.pos]), a.pos.z, b.pos.z);
    }
    const riser = riserAt(la, lb, a.pos, b.pos);
    if (!riser) return null;
    riserUsed.add(`${riser.x},${riser.y}`);
    const pa = route(grids[la], aL, riser, { used: used[la] }) ?? [aL, riser];
    const pb = route(grids[lb], riser, bL, { used: used[lb] }) ?? [riser, bL];
    for (let li = Math.min(la, lb) + 1; li <= Math.max(la, lb); li++) holes.push({ x: riser.x, y: riser.y, layer: li });
    return dedupe([
      a.pos,
      ...pa.map((p) => ({ x: p.x, y: p.y, z: a.pos.z })),
      { x: riser.x, y: riser.y, z: a.pos.z },
      { x: riser.x, y: riser.y, z: b.pos.z },
      ...pb.map((p) => ({ x: p.x, y: p.y, z: b.pos.z })),
      b.pos,
    ]);
  };

  // 一根管只能接一个口、中途不能分流，所以"某个生产块的一股产量"必须整根给同一个消费块。
  // 分配顺序：先内部副产（只在不会挤掉地图管时占口），剩下的再由地图边缘补水。
  const MAP_FLUID = new Set(['water', 'crude-oil', 'nitrogen-gas']);
  const fluidLinks = [];
  const demandOf = new Map();

  // 对外开口：从消费口拉到地基边缘。points 必须**以 sink 结尾**，否则末端会连到开口那一头。
  const edgeLink = (e, sink, flow, item) => {
    const grid = grids[e.layer];
    if (!grid) return false;
    const to = blockPort(e, sink);
    const edge = edgePoint(grid, to.pos);
    const pts = route(grid, edge, leadAt(to), { used: used[e.layer] }) ?? [edge, leadAt(to)];
    fluidLinks.push({
      points: withZ(dedupe([edge, ...pts.map((p) => ({ x: p.x, y: p.y, z: to.pos.z })), to.pos]), to.pos.z, to.pos.z),
      flow,
      item,
      from: null,
      to,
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
        const from = blockPort(src.entry, port);
        const to = blockPort(e, sink);
        const points = runPipe(src.entry.layer, e.layer, from, to);
        if (!points) {
          out.problems.push(`${i.item} 跨层（第 ${src.entry.layer}→${e.layer} 层）找不到竖管位置`);
          break;
        }
        const flow = Math.min(FLUID_CAP, need, src.left);
        src.left -= flow;
        fluidLinks.push({ points, flow, item: i.item, from, to });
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
        if (!edgeLink(e, sink, flow, i.item)) break;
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
      const from = blockPort(p.entry, port);
      const edge = edgePoint(grid, from.pos);
      const pts = route(grid, leadAt(from), edge, { used: used[p.entry.layer] }) ?? [leadAt(from), edge];
      fluidLinks.push({
        points: withZ(dedupe([from.pos, ...pts.map((p) => ({ x: p.x, y: p.y, z: from.pos.z }))]), from.pos.z, from.pos.z),
        flow: p.left,
        item,
        from,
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

  // ---- 交叉消解：后铺的线在交点处抬桥，再各自生成实体
  bridgeRuns([...beltLinks, ...fluidLinks]);

  const belt = addBelts(schema, game, { links: beltLinks, serial });
  out.belts = belt.belts;
  out.problems.push(...belt.problems);
  out.stats.belts = belt.stats.belts;
  out.stats.length = belt.stats.length;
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

  const pipe = addPipes(schema, { links: fluidLinks, serial });
  out.pipes = pipe.pipes;
  out.holes = holes;
  out.stats.pipes = pipe.stats.pipes;
  out.stats.pipeLength = pipe.stats.length;
  out.stats.pipeOpen = pipe.stats.open;
  out.stats.fluidLinks = fluidLinks.length;
  out.problems.push(...pipe.problems);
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
  return out;
}
