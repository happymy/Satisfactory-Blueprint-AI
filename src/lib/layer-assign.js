// 跨组布线的高度层分配：冲突图贪心着色（VLSI/PCB routing 的标准做法）。
// 每条跨组线先算水平走向（L 形折线），两条线水平交叉 → 冲突 → 分到不同高度层；
// 不交叉的线共享同一层，层间隔 4 米。这样避免同层内交叉/重叠侵入。

const EPS = 1;
const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/** 两线段是否交叉（严格相交 + 共线重叠；端点轻触不算，避免共享端口被误判） */
export function segCross(a, b, c, d) {
  const c1 = cross(a, b, c), c2 = cross(a, b, d), c3 = cross(c, d, a), c4 = cross(c, d, b);
  if (c1 * c2 < 0 && c3 * c4 < 0) return true; // 严格相交
  // 共线重叠：两线段平行（叉积≈0）且在垂直于线段的方向上也重合 → 投影区间重叠长度 > EPS
  if (Math.abs(c1) < EPS && Math.abs(c2) < EPS && Math.abs(c3) < EPS && Math.abs(c4) < EPS) {
    const xr = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const yr = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    return Math.hypot(xr, yr) > EPS;
  }
  return false;
}

/** 一条 link 的水平走向：从 from 到 to 的 L 形（先 X 后 Y）。只取 x/y，不含 z。 */
export function horizontalPath(from, to) {
  const a = { x: from.pos.x, y: from.pos.y }, b = { x: to.pos.x, y: to.pos.y };
  return [a, { x: b.x, y: a.y }, b];
}

/** 两条水平路径是否交叉 */
export function pathsCross(p1, p2) {
  for (let i = 1; i < p1.length; i++) for (let j = 1; j < p2.length; j++)
    if (segCross(p1[i - 1], p1[i], p2[j - 1], p2[j])) return true;
  return false;
}

/**
 * 贪心层分配：按给定顺序（用户定：西北→东南）逐条处理，
 * 每条线分到第一个与已分配线都不交叉的层；没有就开新层。
 * @param {{horiz: {x:number,y:number}[]}[]} items
 * @param {{gap?:number, base?:number}} opts gap=层间隔(cm)，base=第0层基准z
 * @returns {{assigned: object[], layerCount: number}}
 */
export function assignLayers(items, { gap = 400, base = 0, maxZ = Infinity } = {}) {
  const layers = [];
  const assigned = [];
  // 可用层数受楼层高度限制：层距不够时压缩 gap（保证不侵入上层）
  const usable = Math.max(1, Math.floor((maxZ - base) / gap));
  const actualGap = Math.min(gap, (maxZ - base) / Math.max(1, usable));
  for (const item of items) {
    let li = layers.findIndex((layer) => layer.every((other) => !pathsCross(item.horiz, other)));
    if (li < 0) { li = layers.length; layers.push([]); }
    layers[li].push(item.horiz);
    assigned.push({ ...item, layerIndex: li, cruiseZ: Math.min(base + li * actualGap, maxZ) });
  }
  return { assigned, layerCount: layers.length };
}

/** 西北→东南排序键：先 y（北→南），再 x（西→东） */
export const nwSeKey = (e) => [e.bounds?.minY ?? 0, e.bounds?.minX ?? 0];
