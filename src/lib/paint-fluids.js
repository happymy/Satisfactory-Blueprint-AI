// 管道按流的液体染色（2026-11-19 用户需求）。颜色跟随介质，同种液体全图一致。
// 判定方式复用 ports.js 的 pipeNets()：每张管网按它连到的机器管口定 dir(in/out)/index，
// 再按配方的 in/out 第 index 个液体取色。配方这一侧没有液体（如纯固体输出）→ 整张网不染。
import { paintPipe } from './pipe.js';
import { pipeNets } from './ports.js';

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
  'ionized-fuel':        { name: '白黄相间', rgb: [0.98, 0.98, 0.80], pair: [0.98, 0.98, 0.80, 0.95, 0.85, 0.15] },
  'rocket-fuel':         { name: '红黄相间', rgb: [0.95, 0.20, 0.10], pair: [0.95, 0.15, 0.10, 0.98, 0.85, 0.10] },
  'excited-photonic-matter': { name: '青',  rgb: [0.10, 0.90, 0.90] },
  'dark-matter-residue': { name: '粉',     rgb: [0.95, 0.35, 0.70] },
  'crude-oil':           { name: '黑',     rgb: [0.08, 0.08, 0.08] },
  'nitrogen-gas':        { name: '银',     rgb: [0.75, 0.78, 0.82] },
};
FLUID_COLOR['liquid-turbofuel'] = FLUID_COLOR['turbofuel'];

/**
 * 给一组里的所有管道染色。
 * 每张管网用 pipeNets 判定 dir/index：连到 PipeInputFactory 的是进液网、PipeOutputFactory 是出液网。
 * 液体 = 配方 in/out 里 FLUID_COLOR 的第 index 个；该侧没有液体就不染（保持默认色）。
 * 同一张网里的管（含经接头/泵串联的）染同一种色。
 * @returns 染色管道数
 */
export function paintEntryPipes(objects, recipe) {
  if (!recipe) return 0;
  const inFluids = Object.keys(recipe.in || {}).filter((k) => FLUID_COLOR[k]);
  const outFluids = Object.keys(recipe.out || {}).filter((k) => FLUID_COLOR[k]);
  const pipes = objects.filter((o) => /^Build_Pipeline(MK2)?_C$/.test((o.typePath || '').split('.').pop() || ''));
  if (!pipes.length) return 0;

  // 管道组件 → 管道 actor
  const pipeCompHost = new Map();
  for (const p of pipes) for (const c of objects)
    if (c.instanceName?.startsWith(p.instanceName + '.') && /FGPipeConnection/.test(c.typePath || ''))
      pipeCompHost.set(c.instanceName, p.instanceName);

  // 用 pipeNets 的网判定（它已做连通合并 + 按机器管口定 dir/index）
  const nets = pipeNets(objects);
  let painted = 0;
  for (const net of nets) {
    const list = net.dir === 'out' ? outFluids : inFluids;
    const fluid = net.dir === 'either' ? null : list[net.index];
    if (!fluid || !FLUID_COLOR[fluid]) continue; // 这一侧配方没有液体 → 整张网不染
    const info = FLUID_COLOR[fluid];
    // 这张网里的管道：组件在 net.comps 里的
    const netComps = new Set(net.comps.map((c) => c.instanceName));
    const done = new Set();
    for (const [comp, actor] of pipeCompHost) {
      if (!netComps.has(comp) || done.has(actor)) continue;
      const pipe = pipes.find((p) => p.instanceName === actor);
      if (!pipe) continue;
      paintPipe(pipe, info.rgb, info.pair);
      done.add(actor);
      painted++;
    }
  }
  return painted;
}
