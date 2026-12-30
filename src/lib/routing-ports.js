import { collectPorts, fittingPorts, pipeNets, MERGER_PATH, SPLITTER_PATH } from './ports.js';
import { beltNets } from './prune-empty-nets.js';
import { splinePath } from './belt.js';
import { FLUIDS, GASES } from './layout-redo.js';
import { primaryLinks } from './material-flow.js';
import { nwSeKey, routeSpace, worldNodes, worldPoint } from './layer-assign.js';
import { isRedTile, TILE } from './foundation.js';
import { distributeBelts, junctions } from './belt-distribution.js';

export const portId = p => `${p.host.instanceName}.${p.name}`;
export const busKey = e => [e.item, e.runGroup ?? 0, e.layer, e.slug === 'particle-accelerator' ? e.row : ''].join('|');
const lineKey = (entry,bus,material) => `${busKey(entry)}:${bus}:${material}`;

function recipesByPath(game) {
  const recipes = new Map();
  for (const recipe of Object.values(game.recipes)) {
    if (!recipe.path) continue;
    if (!recipes.has(recipe.path)) recipes.set(recipe.path,[]);
    recipes.get(recipe.path).push(recipe);
  }
  return recipes;
}

export function checkLayoutMap({entries,machines,layers},objects,game) {
  const owner = new Map(), groups = new Set();
  const byName = new Map(objects.map(o=>[o.instanceName,o]));
  for (const e of entries) {
    if (!Number.isInteger(e.group) || groups.has(e.group)) throw new Error(`布局块编号无效或重复：${e.group}`);
    groups.add(e.group);
    for (const name of e.objects) {
      if (!byName.has(name) || owner.has(name)) throw new Error(`布局对象缺失或重复归属：${name}`);
      owner.set(name,e);
    }
  }
  const records = new Map(machines.map(m=>[m.instance,m]));
  const types = new Set(Object.values(game.machines).map(m=>m.buildPath));
  const recipes = recipesByPath(game);
  if (!entries.length || records.size!==machines.length) throw new Error('布局为空或机器记录重复');
  for (const o of objects) {
    const name=o.instanceName, e=owner.get(name);
    if (owner.has(o.parentEntityName) && owner.get(o.parentEntityName)!==e)
      throw new Error(`布局组件归属不符：${name}`);
    if (e && o.transform && !['x','y','z'].every(k=>Number.isFinite(o.transform.translation?.[k])))
      throw new Error(`布局对象坐标无效：${name}`);
    if (!o.transform || !types.has(o.typePath)) continue;
    const m=records.get(name), layer=layers[e?.layer];
    // 旧版没有 machines[].group，可按唯一对象名还原；显式组号必须吻合。
    if (!e || !m || !layer || (m.group!==undefined && m.group!==e.group) || m.item!==e.item ||
        m.slug!==e.slug || m.layer!==e.layer || game.machines[e.slug]?.buildPath!==o.typePath ||
        o.transform.translation.z<layer.base || o.transform.translation.z>=layer.base+layer.h)
      throw new Error(`布局机器归属不符：${name}`);
    const recipePath = o.properties?.mCurrentRecipe?.value?.pathName;
    const matches = recipePath
      ? recipes.get(recipePath)?.some(r=>r.producers.includes(e.slug) && r.out[e.item]>0)
      : e.slug==='nuclear-power-plant';
    if (!matches) throw new Error(`布局产品 ${e.item} 与 ${name} 实际配方不符，请用 --dump 重新生成配套布局`);
    groups.delete(e.group);
    records.delete(name);
  }
  if (records.size || groups.size) throw new Error('布局存在缺失机器或空块');
  return owner;
}

// 每条组内总线必须恰好对应一张实物网。互指正确仍可能漏掉整段，或把两种物料串在一起。
export function wiredPorts(entries, objects, game) {
  const byName = new Map(objects.map(o => [o.instanceName,o]));
  const network = new Map(), byBus = new Map(), byNet = new Map(), fluids = new Map();
  for (const net of [...beltNets(objects), ...pipeNets(objects)]) {
    for (const c of net.comps) network.set(c,net);
  }
  function check(entry, net, bus, fluid, material) {
    const key = lineKey(entry,bus,material);
    const actual = network.get(net.comps[0]);
    if (byBus.has(key) && byBus.get(key) !== actual) throw new Error(`${key} 组内总线未连通（g${entry.group}）`);
    if (byNet.has(actual) && byNet.get(actual) !== key) throw new Error(`${key} 与 ${byNet.get(actual)} 混接`);
    byBus.set(key,actual);
    byNet.set(actual,key);
    if (fluid) for (const c of net.comps) fluids.set(c.instanceName,material);
  }
  const recipes = recipesByPath(game);
  const ports = entries.filter(e => e.slug !== 'nuclear-power-plant').flatMap(e => portsFor(e,byName,recipes,check));
  return {ports,fluids};
}

function crossLinks(flow, allLayers, skipped) {
  return primaryLinks(flow,{skipped}).filter(l => {
    if ([l.from,l.to].some(e => e.slug === 'nuclear-power-plant')) skipped?.set(l.item,'核电裸机');
    else if (!allLayers && !l.sameLayer) skipped?.set(l.item,'跨层未启用');
    else return true;
    return false;
  });
}

export function flowReport({flow,byItem,clocks}, game, allLayers) {
  const skipped = new Map(), materials = {};
  const links = crossLinks(flow,allLayers,skipped);
  function summarize(entries, item, side) {
    const buses = new Map();
    for (const e of entries) {
      const key = busKey(e);
      if (!buses.has(key)) buses.set(key, {item:e.item,layer:e.layer,runGroup:e.runGroup ?? 0,groups:[],rate:0});
      const bus = buses.get(key), recipe = game.recipes[e.recipe ?? byItem.get(e.item).recipe];
      bus.groups.push(e.group);
      if (side === 'out') bus.byproduct = e.item !== item;
      else if (e.recycle?.item===item) bus.recycleFrom=e.recycle.from;
      if (!clocks.has(e)) bus.rate = null;
      else if (bus.rate !== null) bus.rate += clocks.get(e) * 60 * recipe[side][item] / recipe.time;
    }
    return [...buses.values()];
  }
  for (const [item,f] of flow) {
    materials[item] = {fluid:f.fluid,raw:!!f.raw,producers:summarize(f.producers,item,'out'),
      consumers:summarize(f.consumers,item,'in'),skip:skipped.get(item)};
  }
  for (const l of links) materials[l.item].request = {fromGroup:l.from.group,toGroup:l.to.group,pump:l.byproduct};
  return {allLayers,materials};
}

export function crossRequests(flow, entries, objects, game, allLayers, ports=wiredPorts(entries,objects,game).ports) {
  const select = (entry,bus,link) => ports.filter(p => busKey(p.entry) === busKey(entry) &&
    p.material === link.item && p.bus === bus && p.fluid === link.fluid && (p.fluid || p.dir === bus))
    .sort((a,b) => bus === 'out' ? b.pos.x-a.pos.x : a.pos.x-b.pos.x);
  return crossLinks(flow,allLayers)
    .sort((a,b) => {
      const [ay,ax] = nwSeKey(a.from), [by,bx] = nwSeKey(b.from);
      return ay-by || ax-bx;
    }).map(l => ({item:l.item,fluid:l.fluid,pump:l.byproduct,
      from:select(l.from,'out',l),to:select(l.to,'in',l)}));
}

// 机口间距只有 4 m，向两侧错开，让每个接头都能直通两根升降机，中间留冷却水竖井。
export function nuclearBranch(machine,bus) {
  const input=bus==='in', name=input?'Input0':'Output0', port=input?'Output3':'Input3';
  const path=input?SPLITTER_PATH:MERGER_PATH;
  const origin=fittingPorts(machine.typePath).find(p=>p.name===name).offset;
  const side={...origin,x:Math.sign(origin.x)*900,y:3100};
  const world=p=>worldPoint(machine.transform,p);
  const points=[origin,{...origin,y:2500},{...side,y:2500},{...side,y:side.y-100}].map(world);
  return {name,port,path,position:world(side),points:input?points.reverse():points};
}

function nuclearPorts(entry,byName,recipe,building) {
  const objects=entry.objects.map(n=>byName.get(n));
  const free=collectPorts({...entry,objects},{branches:true});
  const result=[];
  for (const p of free.fluidIn) if (p.host.typePath===building && fittingPorts(building).some(c=>c.name===p.name))
    result.push({...p,entry,bus:'in',fluid:true,material:Object.keys(recipe.in).filter(k=>FLUIDS.has(k))[p.index]});
  const peer=c=>byName.get(c?.properties?.mConnectedComponent?.value?.pathName);
  for (const m of objects.filter(o=>o.typePath===building)) {
    for (const bus of ['in','out']) {
      const material=Object.keys(recipe[bus]).find(k=>!FLUIDS.has(k));
      if (!material) continue;
      const {name,path,port,position,points}=nuclearBranch(m,bus);
      const input=bus==='in', end=peer(byName.get(`${m.instanceName}.${name}`));
      const belt=byName.get(end?.parentEntityName);
      const joint=peer(byName.get(`${belt?.instanceName}.ConveyorAny${input?0:1}`));
      const fitting=byName.get(joint?.parentEntityName);
      const valid=(host,slot)=>{
        const id=`${host.instanceName}.${slot}`, c=byName.get(id);
        return objects.includes(c) && c?.parentEntityName===host.instanceName && c.typePath==='/Script/FactoryGame.FGFactoryConnectionComponent' &&
          host.components.some(r=>r.pathName===id && r.levelName==='Persistent_Level') && peer(peer(c))===c;
      };
      if (!objects.includes(belt) || !/Build_ConveyorBeltMk6_C$/.test(belt.typePath) || !objects.includes(fitting) || fitting.typePath!==path ||
          joint.instanceName!==`${fitting.instanceName}.${port}` || !valid(m,name) || !valid(fitting,port) ||
          !valid(belt,'ConveyorAny0') || !valid(belt,'ConveyorAny1')) throw new Error(`核电 ${name} 缺少有效短带或端口，请重建布局`);
      const nodes=worldNodes(belt), expected=splinePath(points);
      const jointPoint=worldPoint(fitting.transform,fittingPorts(path).find(p=>p.name===port).offset);
      const differs=(a,b)=>['x','y','z'].some(k=>!(Math.abs(a[k]-b[k])<0.01));
      if (differs(fitting.transform.translation,position) || differs(jointPoint,points.at(input?0:-1)) ||
          nodes.length!==expected.length || nodes.some((n,i)=>['p','arrive','leave'].some(k=>differs(n[k],expected[i][k]))))
        throw new Error(`核电 ${name} 短带位置或朝向错误`);
      for(const p of [...free.solidIn,...free.solidOut]) if(p.host===fitting) result.push({...p,entry,bus,fluid:false,material});
    }
  }
  return result;
}

export function crossPlan(model,layout,objects,game,all,edge,schema) {
  const {entries}=layout;
  const {ports}=wiredPorts(entries,objects,game);
  const requests=edge?[]:crossRequests(model.flow,entries,objects,game,all,ports);
  const report=flowReport(model,game,all);
  let space=routeSpace(layout,game,objects);
  if (edge) {
    const byName=new Map(objects.map(o=>[o.instanceName,o]));
    for (const entry of entries.filter(e=>e.slug==='nuclear-power-plant')) {
      const recipe=game.recipes[model.byGroup.get(entry.group).recipe];
      ports.push(...nuclearPorts(entry,byName,recipe,game.machines[entry.slug].buildPath));
    }
    const registered=ports.filter(p=>{
      const name=portId(p), component=byName.get(name);
      const type=!p.fluid?'FGFactoryConnectionComponent':p.entry.slug==='nuclear-power-plant'?'FGPipeConnectionFactory':'FGPipeConnectionComponent';
      return component?.typePath===`/Script/FactoryGame.${type}` && component.parentEntityName===p.host.instanceName &&
        p.host.components?.some(c=>c.pathName===name && c.levelName==='Persistent_Level');
    });
    const add=junctions(schema,layout,space,objects);
    requests.push(...edgeRequests(report.materials,registered,layout,objects,space,add));
    space=routeSpace(layout,game,objects);
    for (const floor of space.floors.values()) floor.reservedWest=floor.minX+TILE;
    report.edgePorts=true;
  }
  return {requests,report,space};
}

// 固体总线只有一个正向口。先接入合流器的备用入口，分配后再从分流器空口送出余量。
function beltBranches(sources,sinks,connect) {
  const feeds=[...sources], needs=[...sinks];
  while (feeds.length && needs.length) {
    feeds.sort((a,b)=>b.left-a.left);
    const merge=feeds.find(b=>b.bus==='out' && !b.merged && feeds.some(a=>a!==b && b.left+a.left<=1200.0001));
    if (merge) {
      const feed=feeds.find(a=>a.merged && merge.left+a.left<=1200.0001) ?? feeds.find(a=>a!==merge && merge.left+a.left<=1200.0001);
      feeds.splice(feeds.indexOf(feed),1);
      connect(feed,merge,feed.left);
      merge.merged=true;
      merge.left+=feed.left;
      continue;
    }
    const a=feeds.shift();
    let index=needs.findIndex(b=>Math.abs(b.left-a.left)<0.0001);
    if (index<0) index=needs.findIndex(b=>b.left<=a.left+0.0001);
    if (index<0 && feeds.length) throw new Error(`${a.item} 无法在单带 1200/min 内合流`);
    const [b]=needs.splice(Math.max(0,index),1);
    connect(a,b,a.left);
    b.left=a.left-b.left;
    if (b.left>0.0001 && needs.length) feeds.push(b);
  }
}

function pipeBranches(sources,sinks,raw,connect) {
  const dedicated=(raw && sources[0].item==='water') || sinks.some(b=>b.recycleFrom);
  // 结晶机必须先拿到转化站的气，才能启动会产出副产气的镄燃料棒工段。
  if (sources[0].item==='dark-matter-residue') {
    sources.sort((a,b)=>Number(a.byproduct)-Number(b.byproduct));
    sinks.sort((a,b)=>Number(b.product==='dark-matter-crystal')-Number(a.product==='dark-matter-crystal'));
  }
  // 十字管件只剩相对的两口能同时引出。第三路到达前先在产端合流。
  if (!dedicated && !raw && sources.every(a=>!a.byproduct)) {
    while (sources.length>2 && sources[0].left+sources[1].left<sinks[0].left-0.0001) {
      const a=sources.shift(), b=sources[0];
      connect(a,b,a.left);
      b.left+=a.left;
    }
  }
  const distance=(a,b)=>Math.min(...a.ports.flatMap(p=>b.ports.map(q=>Math.hypot(p.pos.x-q.pos.x,p.pos.y-q.pos.y))));
  for (const a of sources) {
    let from=a;
    while (a.left>0.0001) {
      const choices=sinks.filter(b=>b.left>0.0001 && b!==from && !b.groups.some(g=>from.groups.includes(g)) &&
        (!dedicated || b.recycleFrom===(a.byproduct?a.product:undefined)));
      if (dedicated) choices.sort((b,c)=>Number(c.product===a.product)-Number(b.product===a.product));
      else if (raw) choices.sort((b,c)=>Number(b.ports.length<2)-Number(c.ports.length<2) ||
        Number(b.left<b.rate)-Number(c.left<c.rate) ||
        Number(b.left<a.left)-Number(c.left<a.left) || distance(a,b)-distance(a,c) ||
        Math.abs(b.left-a.left)-Math.abs(c.left-a.left));
      const b=choices[0];
      if (!b) break;
      const rate=Math.min(a.left,b.left);
      const relay=!dedicated && a.left>rate+0.0001 && b.ports.length>=2 && (from!==a ||
        sinks.filter(c=>c.left>0.0001).length>2 || sinks.some(c=>c.left>0 && c.groups.some(g=>a.groups.includes(g))));
      connect(from,b,relay?a.left:rate);
      a.left-=rate;
      b.left-=rate;
      if (relay) from=b;
    }
  }
}

function edgeRequests(materials,ports,{entries,layers},objects,space,add) {
  const pending=[], branches=[];
  const bare=new Set(entries.filter(e=>e.slug==='nuclear-power-plant').map(e=>e.group));
  for (const [item,material] of Object.entries(materials)) {
    const {raw,fluid,consumers,producers}=material;
    const buses=(list,bus)=>list.map(b=>({
      ...b,product:b.item,item,bus,left:b.rate,ports:ports.filter(p=>b.groups.includes(p.entry.group) && p.bus===bus && p.material===item && p.fluid===fluid),
    }));
    const sources=buses(producers,'out'), sinks=buses(consumers,'in');
    const select=(b,dir)=>b.ports.filter(p=>fluid || p.dir===dir).sort((a,b)=>
      Math.abs(b.facing.x)-Math.abs(a.facing.x) || (dir==='out'?b.pos.x-a.pos.x:a.pos.x-b.pos.x));
    const connect=(a,b,rate)=>{
      if (!(rate>0 && rate<=(fluid?600:1200)+0.0001)) throw new Error(`${item} 支路超运力：${rate}/min`);
      const from=select(a,'out'), to=select(b,'in');
      if (!from.length || !to.length) throw new Error(`${item} g${a.groups[0]}→g${b.groups[0]} 缺少匹配的自由端口`);
      const pump=fluid && !GASES.has(item);
      branches.push({item,fluid,from,to,pump,rate});
      (material.branches??=[]).push({fromGroup:a.groups[0],toGroup:b.groups[0],fromBus:a.bus,toBus:b.bus,pump,rate});
    };
    delete material.request;
    if (sources.length && sinks.length) {
      delete material.skip;
      if (fluid) pipeBranches(sources,sinks,raw,connect);
      else if (!distributeBelts(sources,sinks,connect,add,bare)) beltBranches(sources,sinks,connect);
    }
    const fuel=!fluid && !sources.length && sinks.length && sinks.every(b=>bare.has(b.groups[0]));
    if (consumers.length && !raw && !fuel) continue;
    delete material.skip;
    const ends=consumers.length ? (raw && item==='water' ? [...sinks,...sources] : sinks) : sources;
    for (const b of ends) {
      const edge=b.bus;
      const {groups,layer,left:rate}=b;
      if (rate<=0.0001 && b.rate>rate) continue;
      if (edge==='out' && b.left<b.rate) throw new Error(`${item} g${groups[0]} 回水不能同时接专机和首列出口`);
      if (b.recycleFrom) throw new Error(`${item} g${groups[0]} 专用回收管缺 ${rate}/min，禁止外供补入`);
      const cap=fluid?600:1200;
      if (!(rate>0 && rate<=cap+0.0001)) throw new Error(`${item} g${groups[0]} 首列流量 ${rate} 不符合运力 ${cap}/min`);
      const inner=select(b,edge).sort((a,b)=>a.pos.x-b.pos.x);
      if (!inner.length) throw new Error(`${item} g${groups[0]} 首列缺少匹配的自由端口`);
      pending.push({item,fluid,edge,rate,layer,inner});
    }
  }
  const red=new Set(objects.filter(isRedTile).map(o=>o.transform.translation));
  const slots=layers.map(({base},i)=>{
    const floor=[...space.floors.values()].find(f=>f.maxZ===base && f.maxZ-f.minZ===100);
    if (!floor) throw new Error(`第 ${i} 层首列缺少地砖`);
    const x=floor.minX+TILE/2;
    const column=floor.tiles.filter(t=>t.x===x).sort((a,b)=>a.y-b.y);
    if (!red.has(column[0]) || column[0].y!==floor.minY+TILE/2 || floor.tiles.filter(t=>red.has(t)).length!==1)
      throw new Error(`第 ${i} 层首列左上角红砖异常`);
    floor.reservedWest=floor.minX+TILE;
    return column.slice(1).filter(t=>!space.poles.some(p=>p.z===base && p.x===x && p.y===t.y));
  });
  pending.sort((a,b)=>a.layer-b.layer || a.inner[0].pos.y-b.inner[0].pos.y);
  const requests=pending.map(({item,fluid,edge,rate,layer,inner})=>{
    const tile=slots[layer].shift();
    if (!tile) throw new Error(`${item} 第 ${layer} 层首列可用地砖不足`);
    // 虚拟对端朝厂内，实际带管的自由端朝外，生成时不写虚拟实体。
    const pos={x:tile.x-TILE/2+100,y:tile.y,z:layers[layer].base+(fluid?200:100)};
    const open=[{open:true,entry:{layer,item,group:null,objects:[]},pos,facing:{x:1,y:0,z:0}}];
    const pump=fluid && !GASES.has(item);
    return {item,fluid,edge,rate,pump,from:edge==='in'?open:inner,to:edge==='in'?inner:open};
  });
  // 砖位按行分配，接线按列从左到右，避免远列长管先封住近列竖轴。
  branches.sort((a,b)=>a.from[0].pos.y-b.from[0].pos.y || a.from[0].pos.x-b.from[0].pos.x);
  return [...branches,...requests.sort((a,b)=>a.from[0].pos.x-b.from[0].pos.x || a.to[0].pos.x-b.to[0].pos.x)]
    .sort((a,b)=>Number(b.fluid)-Number(a.fluid));
}

// 每块单独追踪，避免跨块串联后把不同机器的自由口误当成同一端。
export function blockPorts(entry, byName, game, checkNet) {
  return portsFor(entry,byName,recipesByPath(game),checkNet);
}

function portsFor(entry, byName, recipes, checkNet) {
  const objects = entry.objects.map(n => byName.get(n)).filter(Boolean);
  // 未落位模板可只传 turner.turn 的二维投影；正式布局必须有完整的三维坐标。
  const planar = !entry.slug && objects.every(o=>!o.transform || o.transform.translation.z===undefined);
  const geometry = planar ? objects.map(o=>o.transform ? {
    ...o, transform:{...o.transform,translation:{...o.transform.translation,z:0}},
  } : o) : objects;
  const paths = new Set(objects.map(o=>o.properties?.mCurrentRecipe?.value?.pathName).filter(Boolean));
  const [path] = paths;
  const recipe = recipes.get(path)?.find(r=>!entry.slug || r.producers.includes(entry.slug));
  if (paths.size>1 || (path && !recipe)) throw new Error(`g${entry.group} 机器配方不一致或无法识别`);
  const free = collectPorts({ bounds: entry.bounds, objects:geometry }, { branches: true });
  const ports = new Map(Object.values(free).flat().map(p => [portId(p), p]));
  const result = [];
  function add(net, bus, fluid, index) {
    const material = Object.keys(recipe?.[bus] ?? {}).filter(item => FLUIDS.has(item) === fluid)[index];
    if (!material && recipe) return;
    checkNet?.(entry,net,bus,fluid,material ?? entry.item);
    for (const c of net.comps) {
      const p = ports.get(c.instanceName);
      if (!p || !/Build_(ConveyorAttachment|ConveyorBelt|Pipeline)/.test(p.host.typePath)) continue;
      if (/Merger/.test(p.host.typePath) && bus==='in' || /Splitter/.test(p.host.typePath) && bus==='out') continue;
      if (!p.facing || (!p.facing.x && !p.facing.y)) continue;
      result.push({ ...p, entry, bus, fluid, material: material ?? entry.item, netId:net.comps[0].instanceName });
    }
  }
  const belts = beltNets(objects);
  const ordinal = m => Number(m.name.match(/\d+$/)?.[0] ?? 0);
  const slots = {in:[],out:[]};
  for (const m of belts.flatMap(n=>n.mports)) slots[/^Output/i.test(m.name)?'out':'in'].push(ordinal(m));
  for (const bus of ['in','out']) slots[bus]=[...new Set(slots[bus])].sort((a,b)=>a-b);
  for (const net of belts) {
    const m = net.mports[0];
    if (!m && recipe) continue;
    if (net.mports.some(p=>ordinal(p)!==ordinal(m) || /^Output/i.test(p.name)!==/^Output/i.test(m.name)))
      throw new Error(`g${entry.group} 固体机器口混接：${net.mports.map(p=>p.name).join('、')}`);
    const bus = m ? (/^Output/i.test(m.name) ? 'out' : 'in') :
      (net.comps.some(c => /Merger/.test(c.parentEntityName)) ? 'out' : 'in');
    add(net, bus, false, m ? slots[bus].indexOf(ordinal(m)) : 0);
  }
  for (const net of pipeNets(objects)) {
    const mains = net.comps.filter(c => c.typePath.endsWith('FGPipeConnectionFactory'));
    if (net.mixed) throw new Error(`g${entry.group} 管道机器口混接：${mains.map(c=>c.instanceName).join('、')}`);
    if (!mains.length || net.dir === 'either') continue;
    const ambiguous = mains.every(c => !/\.Pipe(Input|Output)/i.test(c.instanceName));
    const outOnly = ambiguous && !Object.keys(recipe?.in ?? {}).some(k => FLUIDS.has(k));
    add(net, outOnly ? 'out' : net.dir, true, net.index);
  }
  return result;
}

// collectPorts 的 facing 已吸附到主轴；直连还要核对真实口面，样条口看端部切线。
function facesX({host,name,pos,facing}) {
  if (!facing.x) return false;
  if (host.properties?.mSplineData) {
    const nodes = worldNodes(host), start = name.endsWith('0');
    const t = start ? nodes[0].leave : nodes.at(-1).arrive;
    return t.x * (start ? -1 : 1) * facing.x > 0 && Math.hypot(t.y,t.z) <= 0.01;
  }
  const o = host.transform.translation;
  return (pos.x-o.x)*facing.x > 0 && Math.hypot(pos.y-o.y,pos.z-o.z) <= 0.01;
}

export function adjacentLinks(entries, byName, game) {
  const groups = new Map(), links = [], used = new Set();
  const recipes = recipesByPath(game);
  for (const entry of entries) {
    if (entry.slug === 'nuclear-power-plant') continue;
    for (const p of portsFor(entry,byName,recipes)) {
      const key = lineKey(entry,p.bus,p.material);
      if (!groups.has(key)) groups.set(key,new Map());
      const nets = groups.get(key);
      if (!nets.has(p.netId)) nets.set(p.netId,[]);
      nets.get(p.netId).push(p);
    }
  }
  const end = port => ({ port, entry: port.entry, group: port.entry.group, item: port.entry.item });
  for (const nets of groups.values()) {
    const blocks = [...nets.values()].map(ports=>({
      west:Math.min(...ports.map(p=>p.pos.x)), ports:ports.filter(facesX),
    })).sort((a,b)=>a.west-b.west);
    for (let i = 1; i < blocks.length; i++) {
      const left = blocks[i-1].ports, right = blocks[i].ports;
      let best;
      for (const a of left) for (const b of right) {
        if (a.facing.x !== 1 || b.facing.x !== -1 || a.fluid !== b.fluid || (!a.fluid && a.dir === b.dir)) continue;
        if (used.has(portId(a)) || used.has(portId(b))) continue;
        const dist = b.pos.x-a.pos.x;
        if (!(a.fluid ? dist >= 60-0.01 : dist > 25) ||
            !(Math.abs(a.pos.y-b.pos.y)<=0.01 && Math.abs(a.pos.z-b.pos.z)<=0.01)) continue;
        if (!best || dist < best.dist) best = {a,b,dist};
      }
      if (best) {
        const {a,b} = best;
        used.add(portId(a)); used.add(portId(b));
        const [from,to] = a.fluid || a.dir === 'out' ? [a,b] : [b,a];
        links.push({ from: end(from), to: end(to), bus: a.bus, item: a.entry.item,
          kind: a.fluid ? 'fluid' : 'solid', fluid: a.fluid ? a.material : null });
      }
    }
  }
  return links;
}
