// 布局后删除「配方没有对应物料」的物流链：管道/泵/阀门/接头/带子/升降机/分离器/合并器，
// 以及它们之间经连接组件串联的子器件。保留机器、地基、电线杆/电线、支架（用户要求）。
// 策略（用户定）：整张网只要有任一侧有效就全留；只删连到「配方该侧无物料」机器口的独立网。
import { pipeNets } from './ports.js';

const FLUIDS = new Set([
  'water', 'crude-oil', 'heavy-oil-residue', 'polymer-resin', 'fuel',
  'turbofuel', 'liquid-turbofuel', 'liquid-biofuel', 'sulfuric-acid',
  'nitric-acid', 'alumina-solution', 'nitrogen-gas', 'rocket-fuel',
  'ionized-fuel',
]);
// dark-matter-residue / excited-photonic-matter 虽是"残渣/物质"名，但游戏里用带子运输（固体），
// 不能列进 FLUIDS——否则带子网会被判"该侧无固体物料"而错删（转化站输出/量子编码器输入输出）。
// 要删的物流器件（不含支架/机器/地基/电线）
const LOGISTICS = /Build_Pipeline|Build_PipePump|Build_PipeValve|Build_PipelineJunction|Build_PipelineFlowIndicator|Build_ConveyorBelt|Build_ConveyorLift|Build_ConveyorAttachmentSplitter|Build_ConveyorAttachmentMerger/;
// 保留的支架（用户"不动支架"）
const SUPPORT = /Build_PipeSupport|Build_ConveyorPole/;

/**
 * 从一组对象里找出要删除的物流对象 instanceName 集合。
 * @param {object[]} objects 组的所有对象（含组件）
 * @param {object} recipe game.json 配方 {in, out}
 * @returns {Set<string>} 要删除的 actor instanceName
 */
export function findEmptyNetActors(objects, recipe, machine) {
  const del = new Set();
  if (!recipe) return del;
  const hostOf = new Map(objects.filter((o) => o.transform).map((o) => [o.instanceName, o]));
  const actorOf = (comp) => {
    const h = comp.parentEntityName || comp.instanceName.split('.')[0];
    return hostOf.get(h);
  };

  // ---- 液体网：用 pipeNets 判定 ----
  // 与固体同理：管口数字编号不一定等于配方产物数组索引，只要配方这一侧有任意液体就保留。
  const inF = Object.keys(recipe.in || {}).filter((k) => FLUIDS.has(k));
  const outF = Object.keys(recipe.out || {}).filter((k) => FLUIDS.has(k));
  for (const net of pipeNets(objects)) {
    if (net.dir === 'either') continue; // 方向不明的网（支架网）不动
    const hasMachinePort = net.comps.some((c) => (c.typePath || '').endsWith('FGPipeConnectionFactory'));
    if (!hasMachinePort) continue;
    const hasFluid = (net.dir === 'out' ? outF : inF).length > 0;
    if (hasFluid) continue; // 这一侧有液体 → 保留
    // 这一侧配方无液体 → 删这张网的所有物流器件（含经连接的子器件）
    for (const c of net.comps) {
      const actor = actorOf(c);
      if (actor && LOGISTICS.test(actor.typePath || '') && !SUPPORT.test(actor.typePath || '')) del.add(actor.instanceName);
    }
  }

  // ---- 固体网：仿 pipeNets，用 FGFactoryConnectionComponent ----
  // 注意：固体口名(Input0/Output1/Output2/InPut3…)的数字是游戏内部组件编号，不是产物数组索引
  // （Refinery 唯一输出口叫 Output1、Assembler 叫 Output0、Foundry 叫 Output2）。
  // 所以不按口名 index 取产物——只要配方这一侧(in/out)有任意固体物料，该侧所有带子网都保留。
  const inSolids = Object.keys(recipe.in || {}).filter((k) => !FLUIDS.has(k));
  const outSolids = Object.keys(recipe.out || {}).filter((k) => !FLUIDS.has(k));
  // 量子编码器/转化站模板自带「悬空残网」：带子组件的 mConnectedComponent 指向不存在的组件（无机器口），
  // 是模板残留的无用带子。只对这两个机器删，其他模板保持保守（避免误删装饰网导致删数回归）。
  const pruneDangling = machine === 'quantum-encoder' || machine === 'converter';
  for (const net of beltNets(objects)) {
    if (!net.mports.length) {
      if (pruneDangling) {
        // 网内组件全是物流件（无支架/机器）→ 残网，删。
        // 不要求「引用全悬空」：模板自带的残网可能有一两处引用自洽，但整网无机器口即无用。
        const allLogistics = net.comps.every((c) => {
          const a = actorOf(c);
          return a && LOGISTICS.test(a.typePath || '') && !SUPPORT.test(a.typePath || '');
        });
        if (allLogistics) {
          for (const c of net.comps) {
            const actor = actorOf(c);
            if (actor && LOGISTICS.test(actor.typePath || '') && !SUPPORT.test(actor.typePath || '')) del.add(actor.instanceName);
          }
        }
      }
      continue;
    }
    let anyValid = false;
    for (const mp of net.mports) {
      const isOut = /^Output/i.test(mp.name);
      if ((isOut ? outSolids : inSolids).length > 0) { anyValid = true; break; }
    }
    if (anyValid) continue; // 这一侧有固体物料 → 整网保留
    for (const c of net.comps) {
      const actor = actorOf(c);
      if (actor && LOGISTICS.test(actor.typePath || '') && !SUPPORT.test(actor.typePath || '')) del.add(actor.instanceName);
    }
  }
  return del;
}

/** 固体网：按 FGFactoryConnectionComponent 连通分量分组。 */
function beltNets(objects) {
  const comps = objects.filter((o) => /FGFactoryConnectionComponent/.test(o.typePath || ''));
  if (!comps.length) return [];
  const byName = new Map(comps.map((o) => [o.instanceName, o]));
  const hostOf = new Map(objects.filter((o) => o.transform).map((o) => [o.instanceName, o]));
  const adj = new Map(comps.map((o) => [o.instanceName, []]));
  const link = (a, b) => { if (adj.has(a) && adj.has(b)) { adj.get(a).push(b); adj.get(b).push(a); } };
  for (const o of comps) {
    const r = o.properties?.mConnectedComponent?.value?.pathName;
    if (r && byName.has(r)) link(o.instanceName, r);
  }
  // 同一器件多口合并（但机器自己的多个口是不同网，不合并——和 pipeNets 一致）
  const byHost = new Map();
  for (const o of comps) {
    const host = hostOf.get(o.parentEntityName);
    if (!host || !/Build_Conveyor|Build_ConveyorAttachment/.test(host.typePath || '')) continue; // 只合并物流件，不合并机器
    if (!byHost.has(o.parentEntityName)) byHost.set(o.parentEntityName, []);
    byHost.get(o.parentEntityName).push(o.instanceName);
  }
  for (const l of byHost.values()) for (let i = 1; i < l.length; i++) link(l[0], l[i]);
  const seen = new Set(), nets = [];
  for (const s of comps) {
    if (seen.has(s.instanceName)) continue;
    const group = [], q = [s.instanceName];
    while (q.length) {
      const n = q.pop();
      if (seen.has(n)) continue;
      seen.add(n);
      group.push(byName.get(n));
      for (const m of adj.get(n) || []) if (!seen.has(m)) q.push(m);
    }
    const mports = group.filter((c) => {
      const host = hostOf.get(c.parentEntityName);
      return host && /Build_(OilRefinery|Blender|Assembler|Constructor|Smelter|Foundry|Manufacturer|Packager|Converter|GeneratorNuclear|HadronCollider|QuantumEncoder)/.test(host.typePath || '');
    }).map((c) => ({ name: c.instanceName.split('.').pop(), host: hostOf.get(c.parentEntityName) }));
    nets.push({ comps: group, mports });
  }
  return nets;
}
