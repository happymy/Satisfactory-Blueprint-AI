// 布局后删除「配方没有对应物料」的物流链：管道/泵/阀门/接头/带子/升降机/分离器/合并器，
// 以及它们之间经连接组件串联的子器件。保留机器、地基、电线杆/电线、支架（用户要求）。
// 策略（用户定）：整张网只要有任一侧有效就全留；只删连到「配方该侧无物料」机器口的独立网。
import { pipeNets } from './ports.js';

const FLUIDS = new Set([
  'water', 'crude-oil', 'heavy-oil-residue', 'polymer-resin', 'fuel',
  'turbofuel', 'liquid-turbofuel', 'liquid-biofuel', 'sulfuric-acid',
  'nitric-acid', 'alumina-solution', 'nitrogen-gas', 'rocket-fuel',
  'dark-matter-residue', 'ionized-fuel', 'excited-photonic-matter',
]);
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
export function findEmptyNetActors(objects, recipe) {
  const del = new Set();
  if (!recipe) return del;
  const hostOf = new Map(objects.filter((o) => o.transform).map((o) => [o.instanceName, o]));
  const actorOf = (comp) => {
    const h = comp.parentEntityName || comp.instanceName.split('.')[0];
    return hostOf.get(h);
  };

  // ---- 液体网：用 pipeNets 判定 ----
  const inF = Object.keys(recipe.in || {}).filter((k) => FLUIDS.has(k));
  const outF = Object.keys(recipe.out || {}).filter((k) => FLUIDS.has(k));
  for (const net of pipeNets(objects)) {
    const list = net.dir === 'out' ? outF : inF;
    const fluid = net.dir === 'either' ? null : list[net.index];
    const hasMachinePort = net.comps.some((c) => (c.typePath || '').endsWith('FGPipeConnectionFactory'));
    if (!hasMachinePort || fluid) continue; // 无机器口(支架网) 或 有液体 → 保留
    // 这一侧配方无液体 → 删这张网的所有物流器件（含经连接的子器件）
    for (const c of net.comps) {
      const actor = actorOf(c);
      if (actor && LOGISTICS.test(actor.typePath || '') && !SUPPORT.test(actor.typePath || '')) del.add(actor.instanceName);
    }
  }

  // ---- 固体网：仿 pipeNets，用 FGFactoryConnectionComponent ----
  for (const net of beltNets(objects)) {
    // 机器口 → 该口物料是否存在
    let anyValid = false;
    const hasMachinePort = net.mports.length > 0;
    for (const mp of net.mports) {
      const isOut = /^Output/i.test(mp.name);
      const digits = mp.name.match(/(\d+)$/);
      const idx = digits ? Number(digits[1]) : 0;
      const solids = Object.keys(isOut ? (recipe.out || {}) : (recipe.in || {})).filter((k) => !FLUIDS.has(k));
      if (solids[idx]) { anyValid = true; break; }
    }
    if (!hasMachinePort || anyValid) continue;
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
      return host && /Build_(OilRefinery|Blender|Assembler|Constructor|Smelter|Foundry|Manufacturer|Packager|Converter|GeneratorNuclear|HadronCollider)/.test(host.typePath || '');
    }).map((c) => ({ name: c.instanceName.split('.').pop(), host: hostOf.get(c.parentEntityName) }));
    nets.push({ comps: group, mports });
  }
  return nets;
}
