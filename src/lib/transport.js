// 块间物流：同层用传送带 / 管道接起来，跨层走竖井（升降机 / 竖管）。
//
// 每个分块对外只有 1 个固体进口（分流器 Input1）和 1 个固体出口（合流器 Output1），
// 但一个产品往往有多个生产块、多个消费块，所以要补分流/合流节点：
//   · 一个出口喂 n 个消费块 → 串 n-1 个分流器；
//   · 一个进口吃 k 个生产块 → 串 k-1 个合流器。
// 一条带子只走一种物料（不许混带，混了就要处理溢出的问题）。
//
// 走线（2026-11 重写）：
//   · 一层一个 1 m 栅格，机器占地 / 电线杆 / 分合流器 / 竖井都是硬障碍；
//     已经布好的线不是硬障碍，而是按"占用/历史争用"算代价，多轮全拆重布收敛（协商拥塞）。
//   · 三个高度档 = 多层板的走线层：1 = 沿 X、2 = 沿 Y，各占一个**绝对巡航平面**
//     （层底 + 80 的整数倍）。每条直段按自己的方向挑平面，换向时在新段开头爬/降，
//     所以垂直相交的两条线在高度上必然差 80 cm。
//     参考蓝图 tempz1 的带子层间距就是 0.6~0.8 m，跨层靠升降机，不靠长坡。
//   · 端口可以穿"自己这一块"的机器出线（模板零间隙密排，端口整排埋在自家块里；
//     参考蓝图同样如此），别人的块仍然是硬墙。
//   · 两端沿端口朝向先走一段直线再转弯（游戏按端口方向重算走向，斜插会把分/合流器拧 90°）。
//   · 所有对外接口（进水 / 进油 / 进氮气 / 副产出口）统一排在最底层 -Y 边的接口墙上，
//     一条管线一个口，按物料分组排队，方便从外面接。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { addBelts, rotateXY } from './belt.js';
import { addPipes } from './pipe.js';
import { buildLift, MOUTH, pickLiftLevel, placePassthrough, setLiftPassthroughs } from './lift.js';
import { collectPorts, MERGER_PATH, SPLITTER_PATH } from './ports.js';
import { connected, compress, makeGrid, negotiate, withZ } from './route.js';

const FLUIDS = new Set([
  'water', 'crude-oil', 'heavy-oil-residue', 'polymer-resin', 'fuel', 'liquid-turbofuel',
  'liquid-biofuel', 'sulfuric-acid', 'nitric-acid', 'alumina-solution', 'nitrogen-gas',
  'rocket-fuel', 'dark-matter-residue', 'liquid-dark-matter-residue', 'dissolved-silica',
  'excited-photonic-matter',
]);

// 走线高度档（cm，相对端口高度）。这是 PCB 的"走线层"：
//   1 = 沿 X 的主干     2 = 沿 Y 的主干     （0 = 端口平面，只作为"抬不上去"时的退路）
// 档间只差 80 cm：8 m 宽的带子抬 80 cm 只要 1.6 m 平段（26.5°，游戏上限 35°），
// 实测参考蓝图 tempz1 的带子层间距就是 0.6~0.8 m。80 > 审计的 60 cm 判据，交叉不会被算成碰撞。
const BANDS = [0, 80, 160]; // 三档（值是档高，栅格每档一张；档 0 的栅格留着当"整层地形"用）
const RAMP = 160; // 抬一档所需的水平长度（80/160 = 26.5°）
const NEGOTIATE_ROUNDS = 25;
const IFACE_STEP = 200; // 接口墙上相邻两个口间距

const shareOf = (e) => {
  const total = e.step.clocks.reduce((a, c) => a + c, 0) || 1;
  return e.clocks.reduce((a, c) => a + c, 0) / total;
};

// 分/合流器自己的口（与 ports.json 一致）：节点按 yaw 转，口的位置和朝向跟着转。
const NODE_PORT = {
  merger: { Input1: { x: -100, y: 0 }, Input2: { x: 0, y: 100 }, Input3: { x: 0, y: -100 }, Output1: { x: 100, y: 0 } },
  splitter: { Input1: { x: -100, y: 0 }, Output1: { x: 100, y: 0 }, Output2: { x: 0, y: 100 }, Output3: { x: 0, y: -100 } },
};

const DEG = 180 / Math.PI;
const axis = (v) => {
  if (Math.hypot(v.x, v.y) < 1e-6) return { x: 1, y: 0 };
  return Math.abs(v.x) >= Math.abs(v.y) ? { x: Math.sign(v.x), y: 0 } : { x: 0, y: Math.sign(v.y) };
};
const yawOf = (v) => Math.round(Math.atan2(v.y, v.x) * DEG) % 360;

const dedupe = (pts) =>
  pts.filter(
    (p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y, p.z - pts[i - 1].z) > 25,
  );

const span = (pts) =>
  pts.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - pts[i].x, p.y - pts[i].y, p.z - pts[i].z), 0);

/**
 * 一台机器的水平包围盒（建筑只有 yaw）。
 *
 * 用 clearance 的 min/max 而不是 footprint 的 w/d：clearance 盒相对机器原点是不对称的
 * （例：抽水机 y 从 -500 到 +1300），按 w/d 居中摆会把盒子整体挪位，
 * 一半的机器会凭空多出/少掉 1~4 m 的走廊。
 * grow 是给带子留的净距：块与块之间只有 2×pad（默认 5 m），grow 取 200 时
 * 隔壁机器的盒子已经把整条缝吃掉，端口前 3~6 m 全是障碍、出不去；
 * 取 100 才留得下 1~2 格走廊（贴机走线，和参考蓝图一致）。
 */
const boxOf = (o, machineByPath, grow = 100) => {
  const m = machineByPath.get(o.typePath);
  const c = m?.clearance;
  if (!c) return null;
  const f = c.footprint;
  const lo = c.min && c.max ? { x: c.min.x * 100, y: c.min.y * 100 } : { x: (-f.w * 100) / 2, y: (-f.d * 100) / 2 };
  const hi = c.min && c.max ? { x: c.max.x * 100, y: c.max.y * 100 } : { x: (f.w * 100) / 2, y: (f.d * 100) / 2 };
  const t = o.transform.translation;
  const q = o.transform.rotation;
  const yaw = 2 * Math.atan2(q?.z ?? 0, q?.w ?? 1);
  const cs = Math.cos(yaw);
  const sn = Math.sin(yaw);
  const xs = [];
  const ys = [];
  for (const [px, py] of [[lo.x, lo.y], [hi.x, lo.y], [hi.x, hi.y], [lo.x, hi.y]]) {
    xs.push(t.x + px * cs - py * sn);
    ys.push(t.y + px * sn + py * cs);
  }
  return { minX: Math.min(...xs) - grow, minY: Math.min(...ys) - grow, maxX: Math.max(...xs) + grow, maxY: Math.max(...ys) + grow };
};

/**
 * 2D 折线 → 3D：**每条直段按自己的方向挑走线平面**（沿 X 一档、沿 Y 另一档，差 80 cm）。
 * 换向时在"新段开头"爬/降，坡在直线上，拐角处是平的（游戏不能边爬坡边转弯）。
 * 这样两条垂直相交的线在交点处天然差 80 cm，不用担心一条 L 形链接里夹着长 Y 段；
 * 同向的重叠交给协商拥塞，靠左右让位解决。
 */
const SLOPE = 0.7; // 35° 上限 → 每米最多爬起来 0.7 m
const profilePath = (pts, z0, z1, planeX, planeY) => {
  const P = compress(pts);
  if (!planeX || P.length < 2) return withZ(P, z0, z1);
  const segs = P.slice(1).map((b, i) => ({
    a: P[i],
    b,
    len: Math.hypot(b.x - P[i].x, b.y - P[i].y),
    top: Math.abs(b.x - P[i].x) >= Math.abs(b.y - P[i].y) ? planeX : planeY,
  }));
  const at = (s, f, z) => ({ x: s.a.x + (s.b.x - s.a.x) * f, y: s.a.y + (s.b.y - s.a.y) * f, z });
  const out = [{ x: P[0].x, y: P[0].y, z: z0 }];
  let z = z0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const last = i === segs.length - 1;
    const climb = s.len > 0 ? Math.min(s.len, Math.ceil(Math.abs(s.top - z) / SLOPE)) : 0;
    if (climb > 0) out.push(at(s, climb / s.len, s.top));
    z = s.top;
    const drop = Math.ceil(Math.abs(z1 - z) / SLOPE);
    if (!last) out.push(at(s, 1, z));
    else if (climb + drop <= s.len) {
      out.push(at(s, 1 - drop / s.len, z1));
      out.push(at(s, 1, z1));
    } else {
      // shortcut: 最后一段放不下"爬到平面再落回端口"，整段直接斜到端口（坡度可能超 35°，极少见）
      if (climb > 0) out.pop();
      out.push(at(s, 1, z1));
    }
  }
  return out;
};

/**
 * @param {{entries: object[], layers: object[], layerRect: object[], poles: object[], serial: () => number}} opts
 */
export function addTransport(schema, game, { entries, layers, layerRect, poles = [], rings = [], serial }) {
  const out = {
    belts: [],
    pipes: [],
    nodes: [],
    lifts: [],
    passthroughs: [],
    holes: [],
    interface: [],
    problems: [],
    stats: { links: 0, belts: 0, splitters: 0, mergers: 0, length: 0, bands: {} },
  };
  const machineByPath = new Map(Object.values(game.machines).map((m) => [m.buildPath, m]));
  // 块号要早于栅格和端口定下来：栅格用它区分"自己块的机器（能穿）"和"别人的机器（不能穿）"
  entries.forEach((e, i) => {
    e.idx = i;
  });
  const blockRef = (entry, host) => ({ objects: entry.objects, instanceName: host.instanceName });

  // ---- 每层的高程：机器占地是硬障碍，每个高度层一张独立的栅格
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
      .flatMap((e) =>
        e.objects.map((o) => (o.transform && o.properties?.mPendingPotential ? { ...boxOf(o, machineByPath), own: e.idx } : null)),
      )
      .filter(Boolean);
    const polePts = poles
      .filter((p) => Math.abs(p.objects[0].transform.translation.z - layer.base) < 400)
      .map((p) => p.objects[0].transform.translation);
    const bands = BANDS.map(() => makeGrid({ bounds: floorRect(rect), blocks: obstacles, poles: polePts }));
    if (process.env.TRACE_GRID) {
      const b = bands[0];
      let freeCells = 0;
      for (const v of b.blocked) if (!v) freeCells++;
      console.error(`grid L${li} ${b.nx}x${b.ny} 障碍 ${obstacles.length} 空闲 ${((100 * freeCells) / b.blocked.length).toFixed(1)}%`);
      fs.writeFileSync(`tmp/grid-${li}.json`, JSON.stringify({ nx: b.nx, ny: b.ny, minX: b.bounds.minX, minY: b.bounds.minY, obstacles, blocked: Array.from(b.blocked).join('') }));
    }
    return { bands, base: bands[0] };
  });

  // ---- 端口对象：{ entity, port, pos, facing }
  const blockPort = (entry, p) => ({
    entity: blockRef(entry, p.host),
    port: p.name,
    pos: p.pos,
    facing: axis(p.facing ?? { x: 1, y: 0 }),
    block: entry.step.item,
    own: entry.idx, // 机器格的块号：走线可以穿过自己这一块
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
      block: '节点',
    };
  };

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

  // ---- 固体链接：消费块先吃同层产量，不够再从别的层拉（跨层走竖井里的升降机）
  const links = [];
  const layerGap = (p, e) => Math.abs(p.entry.layer - e.layer);
  for (const e of entries) {
    const share = shareOf(e);
    for (const i of e.step.inputs) {
      if (FLUIDS.has(i.item)) continue;
      const pool = (producers.get(i.item) ?? []).filter((p) => p.left > 1e-6);
      const src = [
        ...pool.filter((p) => p.entry.layer === e.layer),
        ...pool.filter((p) => p.entry.layer !== e.layer).sort((a, b) => layerGap(a, e) - layerGap(b, e)),
      ];
      if (!src.length) continue; // 地图资源，没有生产块
      let need = i.rate * share;
      const parts = [];
      for (const p of src) {
        if (need <= 1e-6) break;
        const take = Math.min(p.left, need);
        p.left -= take;
        need -= take;
        parts.push({ producer: p.entry, flow: take });
      }
      if (need > 1e-6) out.problems.push(`${e.step.item} 的 ${i.item} 缺 ${Math.round(need)}/min（产量不够）`);
      if (parts.length) links.push({ consumer: e, item: i.item, parts });
    }
  }

  // ---- 端口分配：每个链接一个进口，每个 (生产块,物料) 一个出口
  // 先挑“口外 3 m 内没有机器”的那一个：模板里同一块的机器常常挤在别人的口前面，
  // 挑中这种口，带子/管子在端口就出不去（实测 97/128 条失败死在这里）。
  const mouthOpen = (e, p) => {
    const g = grids[e.layer]?.base;
    // 选口只看 3~6 m：优先用“真在外面”的口，只有全都不行时才靠 16 m 的长引出（会多走十几米）
    return g ? !!g.freeAhead(p.pos, p.facing, { maxCells: 6 }) : true;
  };
  const pick = (e, list) => {
    if (!list?.length) return null;
    for (let i = list.length - 1; i >= 0; i--) if (mouthOpen(e, list[i])) return list.splice(i, 1)[0];
    return list.pop();
  };
  const freeIn = new Map();
  const freeOut = new Map();
  const portCache = new Map(entries.map((e) => [e, collectPorts(e)]));
  for (const e of entries) {
    freeIn.set(e, [...portCache.get(e).solidIn].reverse());
    freeOut.set(e, [...portCache.get(e).solidOut].reverse());
  }
  const groups = new Map(); // `${producer.idx}|${item}` -> { producer, item, consumers: [{ link, flow }] }
  if (process.env.PORT_SCAN) {
    const hist = {};
    let n = 0;
    for (const e of entries) {
      const g = grids[e.layer]?.base;
      if (!g) continue;
      for (const p of [...portCache.get(e).solidIn, ...portCache.get(e).solidOut]) {
        n++;
        let d = 0;
        for (let k = 1; k <= 30; k++) {
          if (g.free(g.ixOf(p.pos.x) + p.facing.x * k, g.iyOf(p.pos.y) + p.facing.y * k)) { d = k; break; }
        }
        const key = d ? `${d}` : '≥30';
        hist[key] = (hist[key] ?? 0) + 1;
      }
    }
    console.error(`端口出线距离（m，从端口沿法线到第一个空格）${n} 个口的直方图：`, JSON.stringify(hist));
    if (process.env.PORT_SCAN === 'exit') process.exit(0);
  }
  for (const link of links) {
    link.inPort = pick(link.consumer, freeIn.get(link.consumer));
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
    g.port = pick(g.producer, freeOut.get(g.producer));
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

  // ---- 节点：消费侧合流链、生产侧分流链（先摆节点，它们也是走线的障碍）
  for (const link of links) {
    if (!link.inPort) continue;
    const li = link.consumer.layer;
    const grid = grids[li]?.base;
    if (!grid) continue;
    const total = link.parts.reduce((n, p) => n + p.flow, 0);
    link.final = { ...blockPort(link.consumer, link.inPort), flow: total };
    if (link.parts.length < 2) continue;
    const facing = link.final.facing;
    // 合流器放在消费口外侧，Output1 朝回消费口（yaw 让 +X 转到 -facing）
    const yaw = yawOf({ x: -facing.x, y: -facing.y });
    // 一台合流器有三个进口：≤3 路就一台搞定，不再排链（链要在机器缝里找位置，容易挤成死结）
    if (link.parts.length <= 3) {
      const sp = grid.nodeSpot(link.final.pos, facing, link.parts.length);
      let node = null;
      let runs = null;
      if (sp) {
        node = nodeAt('merger', { x: sp.x, y: sp.y, z: link.final.pos.z }, yawOf(sp.back));
        runs = sp.runs;
      } else {
        const c = grid.claim(link.final.pos, 6);
        if (c) node = nodeAt('merger', { x: c.x, y: c.y, z: link.final.pos.z }, yaw);
      }
      if (!node) {
        out.problems.push(`${link.consumer.step.item} 的 ${link.item} 合流器没地方摆`);
        continue;
      }
      link.nodes = [node];
      // 三个进口按"能直走多远"排序：通得远的口先分给生产块（堵死的口派了链接也白搭）
      const ins = ['Input1', 'Input2', 'Input3'].map((n) => {
        const p = nodePort(node, n);
        return { p, run: runs ? runs[`${p.facing.x},${p.facing.y}`] ?? 0 : 0 };
      });
      if (runs) ins.sort((a, b) => b.run - a.run);
      link.parts.forEach((p, i) => {
        p.target = { ...ins[i].p };
      });
      link.final = { ...nodePort(node, 'Output1'), flow: total, tail: true };
      continue;
    }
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
    const grid = grids[li]?.base;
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
    // 一台分流器有三个出口：≤3 家就一台搞定
    if (g.consumers.length <= 3) {
      const sp = grid.nodeSpot(g.source.pos, facing, g.consumers.length);
      let node = null;
      let runs = null;
      if (sp) {
        node = nodeAt('splitter', { x: sp.x, y: sp.y, z: g.source.pos.z }, yawOf({ x: -sp.back.x, y: -sp.back.y }));
        runs = sp.runs;
      } else {
        const c = grid.claim(g.source.pos, 6);
        if (c) node = nodeAt('splitter', { x: c.x, y: c.y, z: g.source.pos.z }, yaw);
      }
      if (!node) {
        out.problems.push(`${g.producer.step.item} 的 ${g.item} 分流器没地方摆`);
        g.consumers.forEach((c) => (c.source = g.source));
        continue;
      }
      g.nodes = [node];
      // 三个出口按"能直走多远"排序：通得远的口先分给消费块，避免把链接派给堵死的口
      const outs = ['Output1', 'Output2', 'Output3'].map((n) => {
        const p = nodePort(node, n);
        return { p, run: runs ? runs[`${p.facing.x},${p.facing.y}`] ?? 0 : 0 };
      });
      if (runs) outs.sort((a, b) => b.run - a.run);
      g.consumers.forEach((c, i) => {
        c.source = { ...outs[i].p };
      });
      continue;
    }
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

  // ---- 走线登记：同层的直接路由，跨层的先找竖井
  const routes = []; // { kind, from, to, la, lb, flow, item }
  const crossParts = [];
  for (const g of groups.values()) {
    if (!g.source) continue;
    if (g.nodes?.length) {
      routes.push({ kind: 'belt', from: g.source, to: nodePort(g.nodes[0], 'Input1'), flow: g.source.flow, la: g.producer.layer, lb: g.producer.layer, item: g.item, tag: `${g.producer.step.item} 分流` });
      for (let i = 0; i < g.nodes.length - 1; i++) {
        routes.push({ kind: 'belt', from: nodePort(g.nodes[i], 'Output1'), to: nodePort(g.nodes[i + 1], 'Input1'), flow: g.source.flow, la: g.producer.layer, lb: g.producer.layer, item: g.item, tag: `${g.producer.step.item} 分流链` });
      }
    }
  }
  for (const link of links) {
    if (!link.inPort) continue;
    if (link.nodes?.length) {
      for (let i = 0; i < link.nodes.length - 1; i++) {
        routes.push({ kind: 'belt', from: nodePort(link.nodes[i], 'Output1'), to: nodePort(link.nodes[i + 1], 'Input1'), flow: link.final.flow, la: link.consumer.layer, lb: link.consumer.layer, item: link.item, tag: `${link.consumer.step.item} 合流链` });
      }
      routes.push({
        kind: 'belt',
        from: { ...nodePort(link.nodes.at(-1), 'Output1'), flow: link.final.flow },
        to: { ...blockPort(link.consumer, link.inPort), flow: link.final.flow },
        flow: link.final.flow,
        la: link.consumer.layer,
        lb: link.consumer.layer,
        item: link.item,
        tag: `${link.consumer.step.item} 合流->块`,
      });
    }
    for (const p of link.parts) {
      const src = groups.get(`${p.producer.idx}|${link.item}`)?.consumers.find((c) => c.link === link)?.source;
      const target = p.target ?? link.final;
      if (!src || !target) continue;
      const r = { kind: 'belt', from: src, to: target, flow: p.flow, item: link.item, la: p.producer.layer, lb: link.consumer.layer, tag: `${p.producer.step.item}->${link.consumer.step.item}` };
      if (r.la === r.lb) routes.push(r);
      else crossParts.push(r);
      out.stats.links += 1;
    }
  }

  // 一条带子只走一种物料：同一个分/合流器上的所有接口必须是同一种物料。
  const nodeItems = new Map();
  for (const leg of routes) {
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

  // ---- 竖井落点：经过的每一层的每个高度层都要空着
  const breaksRing = (x, y, li) =>
    rings.some(
      (r) =>
        r.layer === li &&
        x + 400 > r.minX &&
        x - 400 < r.maxX &&
        y + 400 > r.minY &&
        y - 400 < r.maxY,
    );
  const riserAt = (la, lb, a, b, { used = null, extra = null } = {}) => {
    const lo = Math.min(la, lb);
    const hi = Math.max(la, lb);
    const gs = [];
    for (let i = lo; i <= hi; i++) if (grids[i]) gs.push(grids[i]);
    if (gs.length !== hi - lo + 1) return null;
    const b0 = gs[0].base.bounds;
    let best = null;
    let bestD = Infinity;
    for (let x = b0.minX + 200; x <= b0.maxX - 200; x += 400) {
      for (let y = b0.minY + 200; y <= b0.maxY - 200; y += 400) {
        if (used?.has(`${x},${y}`)) continue;
        if (!gs.every((g) => g.bands.every((bg) => bg.free(bg.ixOf(x), bg.iyOf(y))))) continue;
        if (hi > lo && [...Array(hi - lo + 1)].some((_, k) => breaksRing(x, y, lo + k + 1))) continue;
        const tag = extra ? extra(x, y) : true;
        if (!tag) continue;
        const d = Math.hypot(x - a.x, y - a.y) + Math.hypot(x - b.x, y - b.y);
        if (d < bestD) {
          bestD = d;
          best = { x, y, tag };
        }
      }
    }
    return best;
  };
  const blockRiser = (x, y, la, lb) => {
    for (let i = Math.min(la, lb); i <= Math.max(la, lb); i++) {
      const g = grids[i];
      if (!g) continue;
      for (const bg of g.bands) bg.block(bg.ixOf(x), bg.iyOf(y), true, 4);
    }
  };

  // ---- 跨层固体：竖井里串一串升降机，每穿一层地板切一段、在孔里对接。
  const liftUsed = new Set();
  const lifts = [];
  const passthroughs = [];
  const holes = [];
  const buildShaft = (part) => {
    const { la, lb } = part;
    if (!grids[la] || !grids[lb] || la === lb) return false;
    const spot = riserAt(la, lb, part.from.pos, part.to.pos, {
      used: liftUsed,
      // 竖井两端的"嘴"（升降机端口在井外 3 m）：朝生产块那一侧的嘴都得是空格，
      // 而且嘴再往外 1~3 m 也要空——带子从嘴里出来要在那儿起步，只留 3 m 一格的话
      // 后面就是机器，布线会在起点被判"端口外被堵住"（实测 50 条链接死在这）。
      extra: (x, y) => {
        const f = axis({ x: part.from.pos.x - x, y: part.from.pos.y - y });
        const clear = (g) => {
          const ix = g.ixOf(x);
          const iy = g.iyOf(y);
          for (let d = 3; d <= 6; d++) if (!g.free(ix + f.x * d, iy + f.y * d)) return false;
          return true;
        };
        if (!clear(grids[la].base) || !clear(grids[lb].base)) return null;
        return f;
      },
    });
    if (!spot) return false;
    liftUsed.add(`${spot.x},${spot.y}`);
    blockRiser(spot.x, spot.y, la, lb);
    const F = spot.tag;
    const yaw = yawOf(F);
    const level = pickLiftLevel(game, part.flow);
    const zA = part.from.pos.z;
    const zB = part.to.pos.z;
    const down = zB < zA;
    if (Math.abs(zB - zA) < 200) return false;
    const stops = down
      ? [zA, ...layers.map((l) => l.base - 50).filter((z) => z < zA && z > zB), zB].sort((p, q) => q - p)
      : [zA, ...layers.map((l) => l.base - 50).filter((z) => z > zA && z < zB), zB].sort((p, q) => p - q);
    if (new Set(stops).size < 2) return false;
    const segs = stops.slice(1).map((top, i) =>
      buildLift(schema, {
        level,
        bottom: { x: spot.x, y: spot.y, z: stops[i] },
        top: { x: spot.x, y: spot.y, z: top },
        serial: serial(),
        reversed: down,
        yaw,
      }),
    );
    const at = new Map();
    for (let i = 1; i < stops.length - 1; i++) {
      // 地板孔的两个槽接"物理上在地板下/上"的那一段：下行时 segs[i] 在孔下方，
      // 它的原点是高端（ConveyorAny0 = 进口）；上行时 segs[i-1] 在孔下方，顶端（ConveyorAny1 = 出口）在孔里。
      // 真实样本 `3 构造器.sbp`（mIsReversed、top dz 为负）证实：下行时高端仍是 ConveyorAny0。
      const below = down ? segs[i] : segs[i - 1];
      const above = down ? segs[i - 1] : segs[i];
      const hole = placePassthrough(schema, {
        position: { x: spot.x, y: spot.y, z: stops[i] },
        serial: serial(),
        below: { entity: below, port: down ? 'ConveyorAny0' : 'ConveyorAny1' },
        above: { entity: above, port: down ? 'ConveyorAny1' : 'ConveyorAny0' },
      });
      passthroughs.push(hole);
      at.set(i, hole);
    }
    segs.forEach((seg, j) => setLiftPassthroughs(schema, seg, { under: at.get(j), over: at.get(j + 1) }));
    for (const z of stops.slice(1, -1)) {
      const li = layers.findIndex((l) => l.base - 50 === z);
      if (li > 0) holes.push({ x: spot.x, y: spot.y, layer: li });
    }
    lifts.push(...segs);
    // 下行：上端的 ConveyorAny1 是进、下端的 ConveyorAny0 是出
    const first = segs[0];
    const last = segs.at(-1);
    const mouthAt = (seg, name) => ({
      entity: seg,
      port: name,
      pos: (name === 'ConveyorAny0' ? seg.ports.inp : seg.ports.out).pos,
      facing: F,
    });
    // 每段的 origin 都在高端（上段是 zA，下段是上一层地板）：两种方向都是 ConveyorAny0 进、ConveyorAny1 出
    const headPort = 'ConveyorAny0';
    const tailPort = 'ConveyorAny1';
    routes.push({ kind: 'belt', from: part.from, to: mouthAt(first, headPort), flow: part.flow, la, lb: la, item: part.item });
    routes.push({ kind: 'belt', from: mouthAt(last, tailPort), to: part.to, flow: part.flow, la: lb, lb, item: part.item });
    out.stats.crossLayer = (out.stats.crossLayer ?? 0) + 1;
    return true;
  };
  // 跨层的先建竖井（它要占位置），再和同层的线一起排
  for (const part of crossParts) {
    if (!buildShaft(part)) out.problems.push(`${part.item} 第 ${part.la}→${part.lb} 层没找到竖井位置，没接`);
  }

  // ---- 接口墙：地图液体从最底层 -Y 边一个口一个口接进来（副产出口也排在这里）
  const MAP_FLUID = new Set(['water', 'crude-oil', 'nitrogen-gas']);
  const fluidLinks = [];
  const demandOf = new Map();
  const producersByFluid = new Map();
  const producedOf = new Map();
  const fluidAny = new Map(entries.map((e) => [e, [...(portCache.get(e).fluidAny ?? [])]]));
  const take = (e, kind) => {
    // 先拿已经判明进/出的口，再拿没判明的；同类里有多个就挑口外没挡住的
    return pick(e, portCache.get(e)[kind]) ?? pick(e, fluidAny.get(e));
  };
  for (const e of entries) {
    const share = shareOf(e);
    for (const o of e.step.outputs) {
      if (!FLUIDS.has(o.item)) continue;
      if (!producersByFluid.has(o.item)) producersByFluid.set(o.item, []);
      producersByFluid.get(o.item).push({ entry: e, left: o.rate * share });
      producedOf.set(o.item, (producedOf.get(o.item) ?? 0) + o.rate * share);
    }
  }

  const FLUID_CAP = 600;
  const center = (e) => ({
    x: (e.bounds.minX + e.bounds.maxX) / 2,
    y: (e.bounds.minY + e.bounds.maxY) / 2,
  });
  // 对外接口先登记，最后统一排队分口（同一个物料挨在一起）
  const edgeDemands = [];
  const edgeLink = (e, sink, flow, item, kind = 'in') => {
    const to = blockPort(e, sink);
    edgeDemands.push({ entry: e, to, flow, item, kind });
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
        const flow = Math.min(FLUID_CAP, need, src.left);
        src.left -= flow;
        fluidLinks.push({ from, to, la: src.entry.layer, lb: e.layer, flow, item: i.item });
        moved += flow;
        need -= flow;
        inline += 1;
        spare -= 1;
      }

      // 2) 剩下的：地图液体从接口墙补水，一根管最多 600/min
      while (need > 1e-6) {
        if (!MAP_FLUID.has(i.item)) break;
        const sink = take(e, 'fluidIn');
        if (!sink) {
          out.problems.push(`${e.step.item} 的 ${i.item} 没有空管口（还差 ${Math.round(need)}/min）`);
          break;
        }
        const flow = Math.min(FLUID_CAP, need);
        edgeLink(e, sink, flow, i.item, 'in');
        moved += flow;
        need -= flow;
      }
      if (moved + 1 < want) {
        out.problems.push(`${e.step.item} 的 ${i.item} 只接了 ${Math.round(moved)}/${Math.round(want)}/min`);
      }
    }
  }

  // 没被消费掉的副产液体：也接到接口墙，不然生产块会堵死
  for (const [item, pool] of producersByFluid) {
    for (const p of pool) {
      if (p.dead || p.left <= 1e-6) continue;
      const port = take(p.entry, 'fluidOut');
      if (!port) continue;
      const from = blockPort(p.entry, port);
      edgeDemands.push({ entry: p.entry, from, to: null, flow: p.left, item, kind: 'out' });
      out.problems.push(`副产 ${item} ${Math.round(p.left)}/min（${p.entry.step.item}）接到接口墙，需玩家接走`);
      p.left = 0;
    }
  }
  // CSV 本身不平衡时（产出 < 需求），逐块报"只接了 x/y"很误导，只报一条总量
  for (const [item, want] of demandOf) {
    if (MAP_FLUID.has(item)) continue;
    const made = producedOf.get(item) ?? 0;
    if (made + 1 < want) {
      out.problems.push(`液体总量不足：${item} 需求 ${Math.round(want)}/min > 产出 ${Math.round(made)}/min（CSV 配方本身不平衡）`);
    }
  }

  // 接口墙排口：同一个物料一组，组内流量大的靠前
  const ifaceRect = layerRect[0] ? floorRect(layerRect[0]) : null;
  const ifaceZ = layers[0]?.base ?? 0;
  edgeDemands.sort((a, b) => a.item.localeCompare(b.item) || b.flow - a.flow);
  if (ifaceRect) {
    const rows = Math.max(1, Math.ceil(edgeDemands.length / Math.floor((ifaceRect.maxX - ifaceRect.minX - 800) / IFACE_STEP)));
    edgeDemands.forEach((d, i) => {
      const perRow = Math.floor((ifaceRect.maxX - ifaceRect.minX - 800) / IFACE_STEP);
      const col = i % perRow;
      const row = Math.floor(i / perRow);
      d.slot = {
        x: ifaceRect.minX + 400 + col * IFACE_STEP,
        y: ifaceRect.minY + 400 + row * IFACE_STEP,
        z: ifaceZ,
      };
      void rows;
      out.interface.push({ item: d.item, flow: Math.round(d.flow), dir: d.kind, pos: d.slot });
    });
    for (const d of edgeDemands) {
      if (!d.slot) continue;
      // 管口抬离地板 1.2 m：贴地跑会跟地板砖撞在一起（审计判 z 落在地板砖厚度内 = 穿地板）
      const from = { entity: null, port: null, pos: { x: d.slot.x, y: d.slot.y, z: d.slot.z + 120 }, facing: { x: 0, y: 1 } };
      if (d.to) {
        fluidLinks.push({ from, to: d.to, la: 0, lb: d.entry.layer, flow: d.flow, item: d.item, wall: true });
      } else {
        fluidLinks.push({ from: d.from, to: from, la: d.entry.layer, lb: 0, flow: d.flow, item: d.item, wall: true });
      }
    }
  }

  // ---- 统一布线：按「层 × 高度档」分组做协商拥塞，再把二维折线拉成 3D。
  //
  // 高度档 = PCB 的走线层：0 = 端口平面（短跳、管口引出），1 = 沿 X 主干，2 = 沿 Y 主干。
  // 方向分工之后 X 线与 Y 线差着两档高度，平面交叉在高度上就错开了；
  // 同一档里剩下的争用交给 usage/hist 多轮拆布（先布的不再先得）。
  const plan = [];
  for (const f of fluidLinks) plan.push({ kind: 'pipe', ...f });
  for (const r of routes) plan.push({ kind: 'belt', ...r });
  const riserUsed = new Set();

  // 每条链接拆成 1~2 段「同层腿」；跨层管先定竖井，竖井两头各一段
  const jobs = [];
  for (const r of plan) {
    if (r.la === r.lb) {
      jobs.push({ r, legs: [{ li: r.la, from: r.from, to: r.to }] });
      continue;
    }
    if (r.kind !== 'pipe') continue; // 跨层带子已经在 buildShaft 里建成竖井
    const spot = riserAt(r.la, r.lb, r.from.pos, r.to.pos, { used: riserUsed });
    if (!spot) {
      out.problems.push(`${r.item} 第 ${r.la}→${r.lb} 层没找到竖井位置，没接`);
      continue;
    }
    riserUsed.add(`${spot.x},${spot.y}`);
    blockRiser(spot.x, spot.y, r.la, r.lb);
    const fa = axis({ x: r.from.pos.x - spot.x, y: r.from.pos.y - spot.y });
    const fb = axis({ x: r.to.pos.x - spot.x, y: r.to.pos.y - spot.y });
    jobs.push({
      r,
      legs: [
        { li: r.la, from: r.from, to: { pos: { x: spot.x, y: spot.y, z: r.from.pos.z }, facing: fa } },
        { li: r.lb, from: { pos: { x: spot.x, y: spot.y, z: r.to.pos.z }, facing: fb }, to: r.to },
      ],
    });
    for (let li = Math.min(r.la, r.lb) + 1; li <= Math.max(r.la, r.lb); li++) {
      if (layers[li]?.base != null) holes.push({ x: spot.x, y: spot.y, layer: li });
    }
    out.stats.risers = (out.stats.risers ?? 0) + 1;
  }

  const straightOf = (a, b) => Math.hypot(b.pos.x - a.pos.x, b.pos.y - a.pos.y);
  const pathLen = (pts) =>
    pts ? pts.slice(1).reduce((n, p, i) => n + Math.hypot(p.x - pts[i].x, p.y - pts[i].y), 0) : 0;
  // 每一层先算一个"最高端口"，巡航平面从它往上一档一档排：
  //   plane(li, band) = 层底 + ceil((最高端口-层底)/80)*80 + band*80
  // 同一层同一档的线全落在同一平面上，两条线只要 XY 相交就一定差 80 cm（审计判据 60 cm）。
  // 之前按 max(z0,z1)+band 算，两端口高度差 20 cm 就能让不同档撞到同一个 z。
  const planeTop = new Map();
  for (const j of jobs) {
    for (const leg of j.legs) {
      const base = layers[leg.li]?.base ?? 0;
      const z = Math.max(leg.from.pos.z, leg.to.pos.z) - base;
      planeTop.set(leg.li, Math.max(planeTop.get(leg.li) ?? 0, z));
    }
  }
  const planeOf = (li, band) => {
    if (!band) return 0;
    const base = layers[li]?.base ?? 0;
    const off = Math.ceil((planeTop.get(li) ?? 0) / 80) * 80;
    return base + off + band * 80;
  };
  // 方向分工：沿 X 的走 band 1，沿 Y 的走 band 2，两者差 80 cm。
  // 档位只看方向：沿 X 走 1 档、沿 Y 走 2 档。抬不抬得起来要等路径出来再看长度
  // （端口直线距离 5 m、路却绕了 20 m 的链接很多，按距离判会把它按在端口平面上一路平推，跟别的线打架）。
  const bandOf = (a, b) => {
    const dx = Math.abs(b.pos.x - a.pos.x);
    const dy = Math.abs(b.pos.y - a.pos.y);
    return dx >= dy ? 1 : 2;
  };
  const byGrid = new Map();
  for (const j of jobs) {
    for (const leg of j.legs) {
      leg.band = bandOf(leg.from, leg.to);
      leg.lead = straightOf(leg.from, leg.to) < 500 ? 1 : 3;
      const key = `${leg.li}|${leg.band}`;
      if (!byGrid.has(key)) byGrid.set(key, []);
      byGrid.get(key).push(leg);
    }
  }
  for (const [key, legs] of byGrid) {
    const [li, band] = key.split('|').map(Number);
    const grid = grids[li]?.bands[band];
    if (!grid) continue;
    legs.sort((a, b) => straightOf(a.from, a.to) - straightOf(b.from, b.to));
    const res = negotiate(
      grid,
      legs.map((l) => ({
        from: l.from,
        to: l.to,
        lead: l.lead,
        own: [l.from.own ?? -1, l.to.own ?? -1],
      })),
      { rounds: NEGOTIATE_ROUNDS },
    );
    legs.forEach((l, i) => (l.pts = res.paths[i]));
    out.stats.overlap = (out.stats.overlap ?? 0) + res.over;
    if (process.env.ROUTE_DEBUG) {
      const failed = res.paths.filter((p) => !p).length;
      console.error(`  L${li} band${band}：${legs.length} 条，残重叠 ${res.over}，没路径 ${failed}，栅格 ${grid.nx}x${grid.ny}`);
    }
  }

  let why = '';
  const beltLinks = [];
  const pipeLinks = [];
  for (const j of jobs) {
    const r = j.r;
    let bad = null;
    const parts = [];
    for (const leg of j.legs) {
      const grid = grids[leg.li]?.bands[leg.band];
      if (!leg.pts) {
        if (!grid) {
          bad = '这一层没有栅格';
          break;
        }
        const own = [leg.from.own ?? -1, leg.to.own ?? -1];
        const s = grid.freeAhead(leg.from.pos, leg.from.facing, { lead: leg.lead, own });
        const whyS = grid.aheadFail.why;
        const t = grid.freeAhead(leg.to.pos, leg.to.facing, { lead: leg.lead, own });
        const whyT = grid.aheadFail.why;
        if (!s) bad = `出口外被堵住（${whyS}）`;
        else if (!t) bad = `入口外被堵住（${whyT}）`;
        else if (process.env.REACH_DEBUG) {
          const c = connected(grid, s, t);
          bad = `栅格上绕不过去（连通域 ${c.size}/${grid.nx * grid.ny} 格，可达 ${c.reach}）`;
        } else bad = '栅格上绕不过去';
        break;
      }
      // 抬到走线平面的条件：这条路够长，放得下"爬上去 + 落回来"两个坡
      const px = planeOf(leg.li, 1);
      const py = planeOf(leg.li, 2);
      const dzMax = Math.max(Math.abs(py - leg.from.pos.z), Math.abs(py - leg.to.pos.z));
      const rampNeed = Math.max(RAMP, Math.ceil(dzMax / SLOPE));
      const up = pathLen(leg.pts) >= 2 * rampNeed + 200;
      const z = profilePath(leg.pts, leg.from.pos.z, leg.to.pos.z, up ? px : 0, up ? py : 0);
      if (!z) {
        bad = '路太短放不下坡';
        break;
      }
      parts.push(z);
      out.stats.bands[leg.band] = (out.stats.bands[leg.band] ?? 0) + 1;
    }
    if (bad) {
      out.problems.push(`${r.tag ?? r.item}：${r.item} 从第 ${r.la} 层到第 ${r.lb} 层没布通（${r.kind === 'belt' ? '带子' : '管子'}：${bad}；到 ${r.to.block ?? ''} ${r.to.port ?? '-'}）${process.env.PORT_DEBUG ? ` [from (${Math.round(r.from.pos.x)},${Math.round(r.from.pos.y)},${Math.round(r.from.pos.z)}) facing ${r.from.facing?.x},${r.from.facing?.y} host ${r.from.entity?.instanceName?.split('.').pop()} | to (${Math.round(r.to.pos.x)},${Math.round(r.to.pos.y)},${Math.round(r.to.pos.z)}) facing ${r.to.facing?.x},${r.to.facing?.y} host ${r.to.entity?.instanceName?.split('.').pop()}]` : ''}`);
      why = bad;
      continue;
    }
    const pts = parts.length === 1 ? parts[0] : dedupe(parts.flat());
    if (span(pts) <= 50) continue;
    if (r.kind === 'belt') beltLinks.push({ points: pts, flow: r.flow, from: r.from, to: r.to });
    else pipeLinks.push({ points: pts, flow: r.flow, item: r.item, from: r.from?.entity ? r.from : null, to: r.to?.entity ? r.to : null });
  }

  const belt = addBelts(schema, game, { links: beltLinks, serial });
  out.belts = belt.belts;
  out.lifts = lifts;
  out.passthroughs = passthroughs;
  out.problems.push(...belt.problems);
  out.stats.belts = belt.stats.belts;
  out.stats.length = belt.stats.length;

  const pipe = addPipes(schema, { links: pipeLinks, serial });
  out.pipes = pipe.pipes;
  out.holes = holes;
  out.stats.pipes = pipe.stats.pipes;
  out.stats.pipeLength = pipe.stats.length;
  out.stats.pipeOpen = pipe.stats.open;
  out.stats.fluidLinks = pipeLinks.length;
  out.problems.push(...pipe.problems);

  if (process.argv.includes('--dump')) {
    const name = process.argv[process.argv.indexOf('--name') + 1];
    fs.writeFileSync(
      `tmp/legs-${name}.json`,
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
    fs.writeFileSync(
      `tmp/fluid-${name}.json`,
      JSON.stringify(
        pipeLinks.map((l) => ({
          item: l.item,
          flow: Math.round(l.flow),
          from: l.from ? `${l.from.entity.instanceName}.${l.from.port}` : '(接口墙)',
          to: l.to ? `${l.to.entity.instanceName}.${l.to.port}` : '(接口墙)',
          points: l.points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) })),
        })),
        null,
        1,
      ),
    );
  }

  return out;
}
