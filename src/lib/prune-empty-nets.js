// 布局后删除「配方没有对应物料」的物流链：管道/泵/阀门/接头/带子/升降机/分离器/合并器，
// 以及它们之间经连接组件串联的子器件。保留机器、地基、电线杆/电线、支架（用户要求）。
// 策略（用户定）：整张网只要有任一侧有效就全留；只删连到「配方该侧无物料」机器口的独立网。
import { pipeNets } from './ports.js';
import { FLUIDS } from './layout-redo.js'; // 单一数据源：流体分类按 factoriolab 权威 15 项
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
    let dir = net.dir;
    // 口名模糊的机器（如转化站 FGPipeConnectionFactory 无 PipeInput/Output 前缀）会被 pipeNets
    // 默认判成 'in'，但配方液体可能只在输出侧（dark-matter-residue）→ 用"液体只在哪一侧"纠正方向。
    const mains = net.comps.filter((c) => (c.typePath || '').endsWith('FGPipeConnectionFactory'));
    const named = mains.some((c) => /PipeInput|PipeOutput/i.test(c.instanceName.split('.').pop() || ''));
    if (!named && inF.length === 0 && outF.length > 0) dir = 'out';
    else if (!named && outF.length === 0 && inF.length > 0) dir = 'in';
    const hasFluid = (dir === 'out' ? outF : inF).length > 0;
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
  // 模板预置口数固定（制造商 4 入 1 出），具体配方口数不同（computer 3 入 1 出）。
  // 判据：同一侧（入/出）按口名数字排序——游戏里输入按 Input0,1,2,3 顺序使用（ports.json 验证
  // Input0 x=600 / Input1 x=200 / Input2 x=-200 / Input3 x=-600），保留前 N 个（N=配方该侧物料数），
  // 多余的删。注意：这是输入口的**使用顺序**，不是拿口名去索引产物数组（后者是 AGENTS.md 踩坑）。
  const portNum = (name) => { const m = name.match(/(\d+)/); return m ? parseInt(m[1]) : 99; };
  const allBelts = beltNets(objects);
  for (const side of ['in', 'out']) {
    const want = side === 'in' ? inSolids.length : outSolids.length;
    const sameSide = allBelts.filter((net) => net.mports.length &&
      net.mports.every((mp) => (side === 'out') === /^Output/i.test(mp.name)));
    // 同一模板的多台机器可能各有独立物流网，按端口序号去重后再取配方所需的前 N 路。
    const slots = [...new Set(sameSide.flatMap(net => net.mports.map(mp => portNum(mp.name))))].sort((a,b) => a-b);
    const keep = new Set(slots.slice(0,want));
    for (const net of sameSide) {
      if (net.mports.some(mp => keep.has(portNum(mp.name)))) continue;
      for (const c of net.comps) {
        const actor = actorOf(c);
        if (actor && LOGISTICS.test(actor.typePath || '') && !SUPPORT.test(actor.typePath || '')) del.add(actor.instanceName);
      }
    }
  }
  return del;
}

/** 固体网：按 FGFactoryConnectionComponent 连通分量分组。 */
export function beltNets(objects) {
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
