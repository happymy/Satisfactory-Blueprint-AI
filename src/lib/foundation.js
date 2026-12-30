// 地基地板：给整块布局铺一层 8×8 m 的地板，机器才有地面参照、电线杆才有落点。
//
// 板厚 1 m，原点在板中心 → 顶面 = 原点 z + 50 cm。机器站在顶面上（z=0），
// 所以地板原点落在 z=-50。这是从真实蓝图反推的：52 台生产机器里 32 台正好
// 比脚下那块地板高 50 cm，其余是跨层摆放。
import { cloneSample } from './blueprint.js';

export const FOUNDATION_PATH =
  '/Game/FactoryGame/Buildable/Building/Foundation/Build_Foundation_8x1_01.Build_Foundation_8x1_01_C';
export const TILE = 800; // 8 m，一块地基的边长
const TOP_OFFSET = 50; // 顶面相对原点的偏移

export function isRedTile(o) {
  if (!o.transform || !/Build_Foundation_8x1_/.test(o.typePath)) return false;
  const rgb=o.properties?.mCustomizationData?.value.properties.OverrideColorData?.value.properties.PrimaryColor?.value;
  return rgb?.r===1 && rgb.g===0 && rgb.b===0;
}

/**
 * 一层地板。base = 该层机器站立的 z（第 0 层是 0，往上每层加层高）。
 * @param {{bounds: {minX:number,minY:number,maxX:number,maxY:number}, base?: number, serial: () => number}} opts
 */
export function addFloor(schema, { bounds, base = 0, serial }) {
  const sample = schema.buildings?.[FOUNDATION_PATH];
  if (!sample) throw new Error('schema 里没有地基样本，先跑 npm run extract');

  const tiles = [];
  // 地砖中心在 800k+400，所以起点先向下取整到网格
  const startX = Math.floor(bounds.minX / TILE) * TILE;
  const startY = Math.floor(bounds.minY / TILE) * TILE;
  const endX = Math.ceil(bounds.maxX / TILE) * TILE;
  const endY = Math.ceil(bounds.maxY / TILE) * TILE;

  for (let x = startX; x < endX; x += TILE) {
    for (let y = startY; y < endY; y += TILE) {
      const entity = {
        ...cloneSample(sample, { serial: serial(), position: { x: x + TILE / 2, y: y + TILE / 2, z: base - TOP_OFFSET } }),
        kind: 'foundation',
      };
      tiles.push(entity);
    }
  }

  return {
    tiles,
    stats: { tiles: tiles.length, columns: (endX - startX) / TILE, rows: (endY - startY) / TILE },
    bounds: { minX: startX, minY: startY, maxX: endX, maxY: endY },
  };
}
