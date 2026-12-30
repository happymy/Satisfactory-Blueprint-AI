// 新布局引擎（对应 doc/布局布线规则-重写.md）。
//
// 与旧 gen-flat 的区别：
//   · 机器全部裸机（buildMachine 深拷贝 schema 样本），朝向统一（输入一边、输出对边）。
//   · 不整块搬现成小蓝图、不转 90°——现成模板的带子/管道走向不作依据。
//   · 液体/气体工段优先级最高：有液体输出或吃中间液体的工段放最底层、同种相邻（决策 4/7）。
//     只从地图取液体且无输出的工段（核电站）不强制沉底。
//   · 其余按生产关系（依赖深度）就近往上叠，尽量填满每层。
//   · 同排机器下对齐（净空盒一侧边界对齐），四周留走线空间。
//
// 本模块只算"摆位"（纯函数），不碰实体构造/布线/写出，便于单测与复查。

const M = 100; // m → cm

// 流体/气体物品 slug（权威来源：factoriolab data.json 里 types 含 fluid 且 category 为 resources/components 的 15 项）。
// 注意：polymer-resin 是固体、liquid-turbofuel 在 game.json 里叫 turbofuel；
// dark-matter-residue / excited-photonic-matter 是气体，必须算流体（管道运，不是带子）。
// 改这里要同步 pipe.js 的 FLUID_RGB。
// 游戏 CommunityResources/Docs/en-US.json 中 mForm=RF_GAS 的管道物料不需要扬程。
export const GASES = new Set([
  'nitrogen-gas', 'excited-photonic-matter', 'dark-matter-residue', 'rocket-fuel', 'ionized-fuel',
]);
export const FLUIDS = new Set([
  'water', 'crude-oil', 'fuel', 'heavy-oil-residue',
  'liquid-biofuel', 'alumina-solution', 'sulfuric-acid', 'nitric-acid',
  'dissolved-silica', 'turbofuel', ...GASES,
]);
// 地图直接抽取的三种液体（抽水机/油井/资源井）
export const MAP_FLUIDS = new Set(['water', 'crude-oil', 'nitrogen-gas']);

/** 工段碰的流体（输入 ∪ 输出），用于"同种相邻"聚类。 */
export function fluidsOf(step) {
  const s = new Set();
  for (const io of [...step.inputs, ...step.outputs]) if (FLUIDS.has(io.item)) s.add(io.item);
  return [...s].sort();
}
export const touchesFluid = (step) => fluidsOf(step).length > 0;
/** 有液体/气体输出：要把产物泵给下游，泵程要短 → 必须最底层。 */
export const hasFluidOutput = (step) => step.outputs.some((o) => FLUIDS.has(o.item));
/** 吃的是中间液体（非地图液体）：本身靠管网输送，也要沉底。 */
export const eatsIntermediateFluid = (step) => step.inputs.some((i) => FLUIDS.has(i.item) && !MAP_FLUIDS.has(i.item));
/**
 * 是否必须最底层（2026-11-18 用户更正）：
 *   有液体输出，或吃中间液体 → 沉底；
 *   只从地图取液体、无液体输出（如核电站吃 water 出乏燃料）→ 不必沉底，可放别的层。
 */
export const mustBottom = (step) => hasFluidOutput(step) || eatsIntermediateFluid(step);

/**
 * 布局。每个 group 展开成 count 台机器，每台一个 entry。
 * @param {{step: object, count: number, clocks: number[], yaw?: number}[]} groups 每组=一个产品的一段产能
 * @param {{machines: object}} game
 * @param {{size?: number, pad?: number, gap?: number, aisle?: number, inner?: number}} opts 单位 cm
 *   size=每层宽度上限；pad=组四周留白；gap=组间距；aisle=行间走廊；inner=同组机器间距
 * @returns {{entries: object[], layers: object[], bounds: object, problems: string[]}}
 */
export function layoutRedo(groups, game, opts = {}) {
  const size = opts.size ?? 16000;
  const pad = opts.pad ?? 200; // 2 m
  const gap = opts.gap ?? 800; // 1 格地基
  const aisle = opts.aisle ?? 800; // 行间走廊
  const inner = opts.inner ?? 100; // 同组机器紧挨（净空盒之间 1 m）
  const problems = [];

  const cellOf = (step) => {
    const c = game.machines[step.machine]?.clearance;
    if (!c) { problems.push(`${step.item}: 没有净空数据`); return null; }
    return {
      w: (c.max.x - c.min.x) * M, d: (c.max.y - c.min.y) * M, h: (c.max.z - c.min.z) * M,
      minX: c.min.x * M, minY: c.min.y * M, minZ: c.min.z * M,
    };
  };

  // 展开：每个 group → count 个"机器单元"，每台带自己的 clock；同组单元先用同一个 group 引用（同种相邻/同排）
  const units = [];
  for (const [gi, g] of groups.entries()) {
    const cell = cellOf(g.step);
    if (!cell) continue;
    const n = Math.max(1, g.count ?? g.clocks?.length ?? 1);
    for (let i = 0; i < n; i++) {
      units.push({
        step: g.step, cell, clock: g.clocks?.[i] ?? g.clocks?.[0] ?? 1,
        yaw: g.yaw ?? 0, groupIndex: gi,
      });
    }
  }
  // 分档：必须沉底的在档 0；其余按依赖往上叠
  const bottom = units.filter((u) => mustBottom(u.step));
  const top = units.filter((u) => !mustBottom(u.step));
  // 同种液体相邻：按流体签名排序，同签名连续；同签名内按液体用量降序
  const sig = (u) => fluidsOf(u.step).join(',');
  const load = (u) => (u.step.inputs ?? []).filter((i) => FLUIDS.has(i.item)).reduce((n, i) => n + i.rate, 0);
  const sigCache = new Map();
  for (const u of bottom) if (!sigCache.has(u.groupIndex)) sigCache.set(u.groupIndex, sig(u));
  bottom.sort((a, b) => {
    const sa = sigCache.get(a.groupIndex), sb = sigCache.get(b.groupIndex);
    if (sa !== sb) return sa.localeCompare(sb);
    return load(b) - load(a);
  });

  // 把 units 按 groupIndex 聚成"组块"：同组机器整块摆在一排、横向紧挨，绝不被换行拆散。
  const groupBlocks = (list) => {
    const m = new Map();
    for (const u of list) {
      if (!m.has(u.groupIndex)) m.set(u.groupIndex, { gidx: u.groupIndex, units: [], w: 0, d: 0 });
      const b = m.get(u.groupIndex);
      if (b.units.length) b.w += inner;
      b.units.push(u);
      b.w += u.cell.w + 2 * pad;
      b.d = Math.max(b.d, u.cell.d + 2 * pad);
    }
    return [...m.values()]; // Map 保持插入顺序 = 依赖序；bottom 已按流体签名重排，这里按重排后的首次出现顺序
  };
  // 按"排"摆放：一排放若干完整组块，宽度到 size 换行。下对齐=排内南边界对齐。
  // 每个 unit 带 dx（排内 x 偏移），落坐标直接用，保证和 packing 宽度一致。
  const packRows = (list) => {
    const rows = [];
    let cur = [], w = 0, d = 0;
    const emit = () => {
      const units = [];
      let dx = 0;
      for (const b of cur) {
        if (units.length) dx += gap;
        for (const u of b.units) { units.push({ ...u, dx }); dx += u.cell.w + 2 * pad + inner; }
      }
      rows.push({ units, w, d });
    };
    for (const b of groupBlocks(list)) {
      const need = (cur.length ? gap : 0) + b.w;
      if (cur.length && w + need > size) { emit(); cur = []; w = 0; d = 0; }
      if (cur.length) w += gap;
      cur.push(b);
      w += b.w;
      d = Math.max(d, b.d);
    }
    if (cur.length) emit();
    return rows;
  };

  // 分"层"：液体档先塞满一层才开新层；其余按依赖顺序优先往上叠现有层。
  const layers = [];
  const place = (rows, tier, preferTop) => {
    for (const row of rows) {
      let target = null;
      if (preferTop && layers.length) target = layers[layers.length - 1];
      else for (let i = layers.length - 1; i >= 0; i--) if (layers[i].tier === tier) { target = layers[i]; break; }
      const nextDepth = (target?.depth ?? 0) + row.d + (target ? aisle : 0);
      if (!target || nextDepth > size) {
        const nl = { tier, rows: [], depth: 0, base: 0, h: 0 };
        nl.rows.push(row); nl.depth = row.d; layers.push(nl);
      } else { target.rows.push(row); target.depth = nextDepth; }
    }
  };
  place(packRows(bottom), 0, false);
  place(packRows(top), 1, true);

  // 落坐标：排沿 +Y 叠（南→北），排内单元沿 +X 排（西→东），下对齐南边界。
  const entries = [];
  let zTop = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const layer of layers) {
    layer.base = zTop;
    let maxH = 0;
    let y = 0;
    for (const row of layer.rows) {
      const south = y;
      for (const u of row.units) {
        const bx = u.dx + pad - u.cell.minX;
        const by = south + pad - u.cell.minY;
        const bounds = { minX: u.dx + pad, minY: south + pad, maxX: u.dx + pad + u.cell.w, maxY: south + pad + u.cell.d };
        entries.push({
          step: u.step, clock: u.clock, yaw: u.yaw, groupIndex: u.groupIndex,
          layer: layers.indexOf(layer), row: layer.rows.indexOf(row),
          position: { x: bx, y: by, z: zTop }, bounds, base: zTop,
        });
        maxH = Math.max(maxH, u.cell.h);
      }
      y += row.d + aisle;
    }
    layer.h = Math.ceil((maxH + 400) / 800) * 800;
    zTop += layer.h;
    for (const row of layer.rows) { minX = Math.min(minX, 0); maxX = Math.max(maxX, row.w); }
    minY = Math.min(minY, 0);
    maxY = Math.max(maxY, y - aisle);
  }
  if (!entries.length) problems.push('布局结果为空');
  return {
    entries, layers,
    bounds: { minX: Number.isFinite(minX) ? minX : 0, minY: Number.isFinite(minY) ? minY : 0, maxX: Number.isFinite(maxX) ? maxX : 800, maxY: Number.isFinite(maxY) ? maxY : 800 },
    problems,
  };
}
