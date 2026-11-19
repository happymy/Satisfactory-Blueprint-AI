// 管道按流的液体染色（2026-11-19 用户需求）。颜色跟随介质，同种液体全图一致。
// 双色（电离燃油白黄相间、火箭燃料红黄相间）用游戏双色样式——待用户提供样本后补。
import { paintPipe } from './pipe.js';

const SWATCH_CUSTOM = '/Game/FactoryGame/Buildable/-Shared/Customization/Swatches/SwatchDesc_Custom.SwatchDesc_Custom_C';
// 用户给的描述 → 标准 RGB（0~1，线性色）
export const FLUID_COLOR = {
  'water':               { name: '天蓝',   rgb: [0.20, 0.65, 0.95] },
  'heavy-oil-residue':   { name: '紫',     rgb: [0.55, 0.25, 0.85] },
  'sulfuric-acid':       { name: '黄',     rgb: [0.95, 0.90, 0.15] },
  'alumina-solution':    { name: '白',     rgb: [0.95, 0.95, 0.95] },
  'nitric-acid':         { name: '淡黄',   rgb: [0.98, 0.95, 0.60] },
  'fuel':                { name: '橘',     rgb: [1.00, 0.55, 0.10] },
  'liquid-biofuel':      { name: '绿',     rgb: [0.20, 0.85, 0.25] },
  'turbofuel':           { name: '红',     rgb: [0.95, 0.15, 0.15] },
  'ionized-fuel':        { name: '白黄相间', rgb: [0.98, 0.98, 0.80], pair: [0.98, 0.98, 0.80, 0.95, 0.85, 0.15] }, // TODO 双色样本
  'rocket-fuel':         { name: '红黄相间', rgb: [0.95, 0.20, 0.10], pair: [0.95, 0.15, 0.10, 0.98, 0.85, 0.10] }, // TODO 双色样本
  'excited-photonic-matter': { name: '青',  rgb: [0.10, 0.90, 0.90] },
  'dark-matter-residue': { name: '粉',     rgb: [0.95, 0.35, 0.70] },
  'crude-oil':           { name: '黑',     rgb: [0.08, 0.08, 0.08] },
  'nitrogen-gas':        { name: '银',     rgb: [0.75, 0.78, 0.82] },
};
// 兼容旧名
FLUID_COLOR['liquid-turbofuel'] = FLUID_COLOR['turbofuel'];

/**
 * 给一组（one entry，已解析成对象）里的所有管道染色。
 * @param {object[]} objects 该组的所有蓝图对象（含机器 actor、管件、管道、组件）
 * @param {object} recipe game.json 的配方 {in:{item:qty}, out:{item:qty}}
 * @returns {number} 染色的管道数
 */
export function paintEntryPipes(objects, recipe) {
  if (!recipe) return 0;
  const inFluids = Object.keys(recipe.in || {}).filter((k) => FLUID_COLOR[k]);
  const outFluids = Object.keys(recipe.out || {}).filter((k) => FLUID_COLOR[k]);
  // 管网判定：管道通过 FGPipeConnectionComponent 的 mConnectedComponent 连成网，
  // 网里若含机器管口 FGPipeConnectionFactory(PipeInput*/PipeOutput*) 则定进/出与口序号。
  // 简化：按组里所有液体口统计——若只有一种进液/一种出液，直接对应；
  // 多液体按 PipeInputFactory 序号对应 inFluids 顺序（待样本验证）。
  const pipes = objects.filter((o) => /^Build_Pipeline(MK2)?_C$/.test((o.typePath || '').split('.').pop() || ''));
  if (!pipes.length) return 0;

  // 找管口序号 → 液体
  const factories = objects.filter((o) => /FGPipeConnectionFactory/.test(o.typePath || ''));
  const portFluid = new Map(); // 端口组件 instanceName → fluid
  const inByIndex = inFluids, outByIndex = outFluids;
  for (const f of factories) {
    const name = (f.instanceName || '').split('.').pop();
    const isOut = /^PipeOutput/i.test(name);
    const digits = name.match(/(\d+)$/);
    const idx = digits ? Number(digits[1]) : 0;
    const fluid = isOut ? outByIndex[idx] : inByIndex[idx];
    if (fluid) portFluid.set(f.instanceName, fluid);
  }

  // 从每个管道出发，沿 mConnectedComponent 连通分量找它属于哪个机器管口
  const comps = new Map(); // compName → set of neighbors
  const compHost = new Map(); // compName → host actor instanceName
  for (const o of objects) {
    if (!/FGPipeConnection/.test(o.typePath || '')) continue;
    const n = o.instanceName;
    compHost.set(n, o.parentEntityName || n.split('.')[0]);
    const r = o.properties?.mConnectedComponent?.value?.pathName;
    if (!comps.has(n)) comps.set(n, new Set());
    if (r) { comps.get(n).add(r); if (!comps.has(r)) comps.set(r, new Set()); comps.get(r).add(n); }
  }
  // 同一个物件（泵/交汇/机器/管道）的多个口属于同一张网，必须合并，
  // 否则 BFS 断在交汇/泵上（管→交汇→泵→机器口 这条链走不通）。
  const byHost = new Map();
  for (const [comp, host] of compHost) {
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(comp);
  }
  for (const list of byHost.values()) {
    for (let i = 1; i < list.length; i++) {
      const a = list[0], b = list[i];
      if (!comps.has(a)) comps.set(a, new Set());
      if (!comps.has(b)) comps.set(b, new Set());
      comps.get(a).add(b);
      comps.get(b).add(a);
    }
  }
  // BFS 每个管道口 → 找到连通的机器管口 → 取液体
  const fluidOfComp = new Map(); // compName → fluid（缓存）
  const resolveFluid = (start, seen = new Set()) => {
    if (seen.has(start)) return null;
    seen.add(start);
    if (portFluid.has(start)) return portFluid.get(start);
    if (fluidOfComp.has(start)) return fluidOfComp.get(start);
    for (const nb of comps.get(start) || []) {
      const f = resolveFluid(nb, seen);
      if (f) { fluidOfComp.set(start, f); return f; }
    }
    return null;
  };
  let painted = 0;
  for (const pipe of pipes) {
    const compNames = [...compHost.keys()].filter((c) => c.startsWith(pipe.instanceName + '.'));
    let fluid = null;
    for (const c of compNames) { fluid = resolveFluid(c); if (fluid) break; }
    if (!fluid || !FLUID_COLOR[fluid]) continue;
    const info = FLUID_COLOR[fluid];
    paintPipe(pipe, info.rgb, info.pair);
    painted++;
  }
  return painted;
}
