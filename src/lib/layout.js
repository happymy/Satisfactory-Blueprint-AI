// 机器布局：按配方块排成行，行间留走廊，网格用 cm。
//
// 极简版（够用优先）：每台机器按 clearance 的 AABB 占地，行内横向排列，
// 行宽上限到了就换行，行与行之间留一条走廊（将来走带/管）。不做旋转、不做堆叠。
// 水平方向按 AABB 左边界对齐，所以不同宽度的机器混排也不会重叠。

const M = 100; // m → cm
const GRID = 100; // 所有落点都吸到 1 m 网格（游戏里建筑就按 1 m 吸附，真实蓝图也有 y=900 这种落点）
const snapUp = (v) => Math.ceil(v / GRID - 1e-9) * GRID;

/**
 * @param {{slug: string, clock: number, recipe: string}[]} entries 每台一份（同一工段复制 count 份）
 * @param {{machines: object}} game
 * @param {{rowWidth?: number, aisle?: number, gap?: number, originX?: number, layer?: number, baseZ?: number}} opts 单位 cm
 * @returns {{placements: {entry: object, position: {x: number, y: number, z: number}, aabb: object}[], bounds: {minX, minY, maxX, maxY}}}
 */
export function layout(
  entries,
  game,
  { rowWidth = 6000, aisle = 600, gap = 200, breakOn = null, originX = 0, originY = 0, layer = 0, baseZ = 0 } = {},
) {
  const placements = [];
  const rows = [];
  const aisleAt = typeof aisle === 'function' ? aisle : () => aisle;
  let cursorX = originX;
  let cursorY = originY;
  let rowDepth = 0;
  let maxX = originX;
  let row = 0;
  let group = null;

  const newRow = () => {
    cursorX = originX;
    cursorY = snapUp(cursorY + rowDepth + aisleAt(row));
    rowDepth = 0;
    row += 1;
  };

  for (const entry of entries) {
    const c = game.machines[entry.slug]?.clearance;
    if (!c) throw new Error(`${entry.slug} 没有净空数据，无法排布`);
    // clearance 是相对机器原点的盒子；占地按并集算
    const min = { x: c.min.x * M, y: c.min.y * M, z: c.min.z * M };
    const max = { x: c.max.x * M, y: c.max.y * M, z: c.max.z * M };
    const w = max.x - min.x;
    const d = max.y - min.y;

    // 换物品就换行：一个物品一排，物流才好在排与排之间走
    if (breakOn && group !== null && entry[breakOn] !== group && cursorX > originX) newRow();
    group = entry[breakOn] ?? group;

    if (cursorX > originX && cursorX + w > originX + rowWidth) newRow();

    // 让 AABB 的左下角正好落在游标上
    const position = { x: cursorX - min.x, y: cursorY - min.y, z: baseZ };
    const aabb = {
      minX: cursorX,
      minY: cursorY,
      maxX: cursorX + w,
      maxY: cursorY + d,
      minZ: baseZ + min.z,
      maxZ: baseZ + max.z,
    };
    placements.push({ entry, position, aabb, row, layer, baseZ });
    rows[row] ??= { row, minY: Infinity, maxY: -Infinity };
    rows[row].minY = Math.min(rows[row].minY, aabb.minY);
    rows[row].maxY = Math.max(rows[row].maxY, aabb.maxY);

    cursorX = snapUp(cursorX + w + gap);
    rowDepth = Math.max(rowDepth, d);
    maxX = Math.max(maxX, aabb.maxX);
  }

  return {
    placements,
    rows,
    bounds: { minX: originX, minY: originY, maxX, maxY: cursorY + rowDepth },
  };
}

/** 两两检查 AABB 是否重叠（同一网格上的机器不允许挤在一起）。 */
export function findOverlaps(placements) {
  const bad = [];
  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      const a = placements[i].aabb;
      const b = placements[j].aabb;
      const overlap =
        a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY && a.minZ < b.maxZ && b.minZ < a.maxZ;
      if (overlap) bad.push([placements[i].entry, placements[j].entry]);
    }
  }
  return bad;
}
