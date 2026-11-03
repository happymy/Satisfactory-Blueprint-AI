// 物流节点：合流用**链**（合流不分流，不存在末端吃不满的问题），分流用**树**
// （`splitTree`：分流器均分，一条主干串多台机器会让末端长期吃不满）。
//
// 几何约定（全部落在这上面就保证横平竖直）：
//   · 节点原点 = 端口高度，z = 100（机器原点在地面，端口 z=100）；
//   · 合流器 yaw 0：Input1 朝 -x（接链条）、Input3 朝 -y（接下方机器输出）、Output1 朝 +x；
//   · 分流器 yaw 90：Input1 朝 -y（从北边进）、Output1 朝 +y、Output2 朝 -x、Output3 朝 +x。
// 机器输出朝 +y、输入朝 -y，所以：合流链贴在自己这排的上方，分流树贴在下游那排的上方。
import { splitTree, treeStats } from './splitter.js';

const LEAD = 400;
const UNIT = {
  east: { x: 1, y: 0 },
  west: { x: -1, y: 0 },
  north: { x: 0, y: -1 },
  south: { x: 0, y: 1 },
};

export function dirOf(facing) {
  const len = Math.hypot(facing.x, facing.y);
  if (len < 1e-6) return null;
  const ux = facing.x / len;
  const uy = facing.y / len;
  return Object.keys(UNIT).find((k) => Math.abs(UNIT[k].x - ux) < 1e-6 && Math.abs(UNIT[k].y - uy) < 1e-6) ?? null;
}

/** 节点端口（世界坐标）：ports 是**已按 yaw 旋转**的端口表。 */
export function makeNode({ kind, x, y, z = 100, ports }) {
  return {
    kind,
    x,
    y,
    z,
    ports: ports.map((p) => ({ name: p.name, offset: p.offset, dir: dirOf(p.facing) })),
  };
}

export function nodePort(node, dir) {
  const p = node.ports.find((q) => q.dir === dir);
  if (!p) throw new Error(`${node.kind}@(${node.x},${node.y}) 没有 ${dir} 方向的端口`);
  return {
    name: p.name,
    pos: { x: node.x + p.offset.x, y: node.y + p.offset.y, z: node.z + p.offset.z },
    dir,
    node,
  };
}

const leadOf = (port, len = LEAD) => {
  const u = UNIT[port?.dir];
  if (!u) throw new Error(`端口朝向无效：${JSON.stringify(port)}`);
  return {
    x: port.pos.x + u.x * len,
    y: port.pos.y + u.y * len,
    z: port.pos.z,
  };
};

const dedupe = (points) =>
  points.filter(
    (p, i) => i === 0 || Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y, p.z - points[i - 1].z) > 1e-6,
  );

/**
 * 两端高度不同（机器口 z=100、总线 z=100+200×层）时保留原来的落脚点：落差只出现在"接到机器那一段"，
 * 总线所在的平面不被拉成斜线（否则会从别的总线的车道上斜穿过去）。
 * 先按 XY 合并重复点：机器口与节点口常常正对着，XY 上只有一个点，合并后就是一条直斜坡。
 */
function rampZ(points) {
  const xy = [];
  for (const p of points) {
    const last = xy.at(-1);
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < 1e-6) {
      if (p === points.at(-1)) last.z = p.z; // 终点的高度必须留住
      continue;
    }
    xy.push({ ...p });
  }
  const zEnd = points.at(-1).z;
  xy.at(-1).z = zEnd;
  return xy;
}

/** 两个端口正对着、且在同一条轴线上时，直接一根斜带（有高度差就是一条直斜坡）。 */
function facingStraight(fromPort, toPort) {
  const uf = UNIT[fromPort.dir];
  const ut = UNIT[toPort.dir];
  if (!uf || !ut || uf.x * ut.x + uf.y * ut.y > -0.999) return false;
  const alongX = Math.abs(uf.x) > 0.5;
  const sameAxis = alongX
    ? Math.abs(fromPort.pos.y - toPort.pos.y) < 1e-6
    : Math.abs(fromPort.pos.x - toPort.pos.x) < 1e-6;
  const ahead = alongX
    ? (toPort.pos.x - fromPort.pos.x) * uf.x > 0
    : (toPort.pos.y - fromPort.pos.y) * uf.y > 0;
  return sameAxis && ahead;
}

/** 端口 → 引导点 → 一个水平拐点 → 引导点 → 端口（两个 90° 拐，所有段都轴对齐）。 */
function edgePoints(fromPort, toPort, viaX = null) {
  if (facingStraight(fromPort, toPort)) return rampZ([fromPort.pos, toPort.pos]);
  const span = Math.hypot(toPort.pos.x - fromPort.pos.x, toPort.pos.y - fromPort.pos.y);
  // 引导点不能越过要拐的那条线，也不能甩到端口背后：否则带子会折回来压在自己身上。
  // 两端太近时引导点会互相越过，按跨度一半截断。
  const reach = (port, other) => {
    const u = UNIT[port.dir];
    const d = (other.pos.x - port.pos.x) * u.x + (other.pos.y - port.pos.y) * u.y;
    return Math.max(0, Math.min(LEAD, span / 2, d));
  };
  // 整段走线留在**节点**那一档高度（总线平面），落差只出现在接机器口的那一小段（400）：
  // 否则整条尾巴会一路斜降到机器高度，正好压在别的总线上。
  const plane = fromPort.node ? fromPort.pos.z : toPort.node ? toPort.pos.z : fromPort.pos.z;
  const a = { ...leadOf(fromPort, reach(fromPort, toPort)), z: plane };
  const b = { ...leadOf(toPort, reach(toPort, fromPort)), z: plane };
  const bend = viaX === null ? { x: b.x, y: a.y, z: plane } : { x: viaX, y: a.y, z: plane };
  return rampZ(dedupe([fromPort.pos, a, bend, b, toPort.pos]));
}

/**
 * 合流链：n 个上游端口 → 1 个输出。
 * merger_0 放在第二个上游的正上方（西口接链条、南口接机器）；之后每个上游各接一台合流器。
 * @param {{port: object, flow: number}[]} producers 上游输出口（朝北）
 * @param {object[]} mergerPorts 已旋转的合流器端口表（yaw 0）
 * @returns {{nodes: object[], edges: object[], out: object, y: number}}
 */
export function mergeChain(producers, mergerPorts, { y, z = 100, avoid = [] } = {}) {
  const list = [...producers].sort((a, b) => a.port.pos.x - b.port.pos.x);
  const nodes = [];
  const edges = [];
  const chainY = y ?? Math.max(...list.map((p) => p.port.pos.y)) + 600;

  if (list.length === 1) return { nodes, edges, out: list[0].port, y: chainY };

  for (let i = 1; i < list.length; i++) {
    // 同一个物品可能分布在多层多排，两台上游的 x 可能完全一样 → 节点会叠在一起，往东挪开
    let x = list[i].port.pos.x;
    while ([...avoid, ...nodes].some((n) => Math.abs(n.x - x) < 400 && Math.abs(n.y - chainY) < 400)) x += 400;
    const node = makeNode({ kind: 'merger', x, y: chainY, z, ports: mergerPorts });
    nodes.push(node);
    avoid.push(node);
    const west = nodePort(node, 'west');
    const prev = i === 1 ? list[0].port : nodePort(nodes[i - 2], 'east');
    // 链条：第一个上游要先上到链条高度再往东（它不在合流器正上方），之后一路直线
    const points =
      i === 1
        ? rampZ(dedupe([prev.pos, { x: prev.pos.x, y: west.pos.y, z: west.pos.z }, leadOf(west), west.pos]))
        : edgePoints(prev, west);
    edges.push({
      from: prev,
      to: west,
      points,
      flow: list.slice(0, i + 1).reduce((n, p) => n + p.flow, 0),
    });
    // 本台上游 → 朝 -y 的那个口（正上方，纯竖直）
    edges.push({
      from: list[i].port,
      to: nodePort(node, 'north'),
      points: edgePoints(list[i].port, nodePort(node, 'north')),
      flow: list[i].flow,
    });
  }
  return { nodes, edges, out: nodePort(nodes.at(-1), 'east'), y: chainY };
}

/**
 * 主干：合流链的出口 → 侧向竖井 → 分流树的根部（朝北的入口）。
 * 竖井在布局外面，所以纵向穿行不会碰到任何机器。
 * laneY：横向车道的高度。上游只有一台机器时出口就在机器身上，必须先走到本排的合并车道再拐弯，
 * 否则会在本排机器的深度里横穿。
 */
export function trunkPath(from, to, corridorX, laneY = null, z = null) {
  const a = leadOf(from);
  const lane = laneY ?? a.y;
  // 整条主干留在**总线**那一档高度（z；不传就用起点），只在最后接入口的那一段下/上到端口高度：
  // 否则接到机器口时会把整条横带拉到机器所在的高度，跟同层别的总线撞在一起。
  // 上游只有一台机器时 mergeChain 直接把机器口当出口（z=100），所以高度不能从起点取。
  const az = z ?? a.z;
  const b = { ...leadOf(to), z: az };
  return rampZ(
    dedupe([
      from.pos,
      { ...a, z: az },
      { x: a.x, y: lane, z: az },
      { x: corridorX, y: lane, z: az },
      { x: corridorX, y: b.y, z: az },
      { x: b.x, y: b.y, z: az },
      b,
      to.pos,
    ]),
  );
}

/**
 * 分流树：root 在上（输入朝北），叶子是下游机器的输入口（也朝北），每层 1000。
 * 父节点 x 取"中间那个孩子"的 x（二叉取中点），这样中间的边走直线、两侧各走一个 90°。
 */
export function splitFan(leaves, splitterPorts, { rootX, leafY: leafYAt = null, levelGap = 1000, z = 100, avoid = [] } = {}) {
  const tree = splitTree(leaves);
  const stats = treeStats(tree);
  if (!tree) return { nodes: [], edges: [], root: null, depth: 0, rootY: 0 };

  // 叶子 y（同一排机器，理论上相等；不等就取最小，差的地方多拐一下）
  const leafY = leafYAt ?? Math.min(...leaves.map((l) => l.port.pos.y));
  const rootY = leafY - stats.depth * levelGap - LEAD;
  const nodes = [];
  const edges = [];

  const place = (node, level) => {
    if (node.leaf) {
      return { leaf: node.leaf, x: node.leaf.port.pos.x, y: leafY, level: null };
    }
    const kids = node.children.map((c) => place(c, level + 1));
    // 三叉取中间那个孩子 → 中间一条纯竖直；二叉取中点 → 左右各一个直角
    let x = kids.length === 2 ? (kids[0].x + kids[1].x) / 2 : kids[1].x;
    const y = rootY + level * levelGap;
    // 同一走廊里有别的总线时（不同树同层），两个节点会落在同一高度挨得太近 → 往东挪
    while (avoid.some((n) => Math.abs(n.x - x) < 400 && Math.abs(n.y - y) < 400)) x += 400;
    const self = makeNode({ kind: 'splitter', x, y, z, ports: splitterPorts });
    nodes.push(self);
    avoid.push(self);
    // 每个出口只能用一次：先按孩子方位选，占了就退到垂直/反向的空口（出口只有 3 个，孩子最多 3 个）
    const free = new Set(['south', 'west', 'east']);
    for (const k of kids.sort((a, b) => a.x - b.x)) {
      const dx = k.x - x;
      // 孩子几乎在正下方（横向偏移不到一层间距）就走 south 口：否则带子先甩出去再折回来
      const want = Math.abs(dx) < levelGap ? 'south' : dx < 0 ? 'west' : 'east';
      const perp = want === 'south' ? (dx < 0 ? 'west' : 'east') : 'south';
      const other = want === 'south' ? (dx < 0 ? 'east' : 'west') : want === 'west' ? 'east' : 'west';
      const dir = [want, perp, other].find((d) => free.has(d));
      free.delete(dir);
      const to = k.leaf ? k.leaf.port : nodePort(k.node, 'north');
      const from = nodePort(self, dir);
      edges.push({
        from,
        to,
        points: edgePoints(from, to),
        flow: k.leaf ? k.leaf.flow : k.flow,
      });
    }
    return { node: self, x, y: self.y, level, flow: kids.reduce((n, k) => n + (k.leaf ? k.leaf.flow : k.flow), 0) };
  };

  const out = place(tree, 0);
  // 只有一台下游：不用分流器，主干直接接机器口
  if (out.leaf) return { nodes: [], edges: [], root: out.leaf.port, depth: 0, rootY };
  // 根节点的输入朝北，由主干从侧向通道送进来
  return { nodes, edges, root: nodePort(out.node, 'north'), depth: stats.depth, rootY };
}
