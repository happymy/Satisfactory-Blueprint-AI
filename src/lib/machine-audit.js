import { FLUIDS } from './layout-redo.js';
import { fittingPorts, solidDirection } from './ports.js';

const short = name => name.slice(name.lastIndexOf('.')+1);
const peer = c => c?.properties?.mConnectedComponent?.value?.pathName;
const ordinal = name => Number(name.match(/\d+$/)?.[0] ?? 0);

function machinePorts(actor,recipe,clock,byName) {
  const names=new Map();
  // 保留缺失组件的槽位；模板实际登记的 InPut3 与表中的 Input3 是同一个口。
  for (const {name} of fittingPorts(actor.typePath)) names.set(name.toLowerCase(),name);
  for (const {pathName} of actor.components) {
    const name=short(pathName);
    if (solidDirection(name) || /pipe/i.test(name)) names.set(name.toLowerCase(),name);
  }
  const ports=[];
  for (const fluid of [false,true]) for (const dir of ['in','out']) {
    const materials=Object.keys(recipe[dir]).filter(item=>FLUIDS.has(item)===fluid);
    const slots=[...names.values()].filter(name=>{
      if (!fluid) return solidDirection(name)===dir;
      if (!/pipe/i.test(name)) return false;
      const output=/pipeoutput/i.test(name) || (!/pipeinput/i.test(name) && !Object.keys(recipe.in).some(i=>FLUIDS.has(i)));
      return output===(dir==='out');
    }).sort((a,b)=>ordinal(a)-ordinal(b));
    for (let i=0;i<Math.max(slots.length,materials.length);i++) {
      const name=slots[i], item=materials[i], id=`${actor.instanceName}.${name}`;
      const c=byName.get(id), type=fluid?'FGPipeConnectionFactory':'FGFactoryConnectionComponent';
      const valid=c?.parentEntityName===actor.instanceName && c.typePath===`/Script/FactoryGame.${type}` &&
        actor.components.some(r=>r.pathName===id);
      const port={name:name??null,dir,fluid,peer:valid?peer(c)??null:null};
      if (item) Object.assign(port,{item,rate:recipe[dir][item]*60*clock/recipe.time});
      else port.status='spare';
      ports.push(port);
    }
  }
  return ports;
}

// 从机器口沿互指连接向外走；输入逆向追源，输出顺向找去处。机器内部不能穿透。
function trace(start,port,byName,terminals,open) {
  const pending=new Set([start]), targets=new Set();
  for (const id of pending) {
    const edge=open.get(id);
    if (edge?.item===port.item && edge.edge===port.dir) targets.add(id);
    const next=peer(byName.get(id)), c=byName.get(next);
    if (!c || peer(c)!==id) continue;
    const end=terminals.get(next);
    if (end) {
      if (end.item===port.item && end.dir!==port.dir && end.peer===id) targets.add(next);
      continue;
    }
    const host=byName.get(c.parentEntityName);
    if (!host?.components?.some(r=>r.pathName===next)) continue;
    const type=host.typePath;
    if (port.fluid ? !/Build_Pipeline/.test(type) : !/Build_Conveyor(Belt|Lift|Attachment)/.test(type)) continue;
    const direction=name=>!port.fluid ? solidDirection(short(name)) : /PipelinePump/.test(type) ?
      (name.endsWith('.Connection0')?'in':'out') : 'both';
    if (direction(next)===port.dir) continue;
    for (const {pathName} of host.components) {
      const exit=byName.get(pathName);
      if (exit?.parentEntityName!==host.instanceName || exit.typePath!==c.typePath || pathName===next) continue;
      if (direction(pathName)==='both' || direction(pathName)===port.dir) pending.add(pathName);
    }
  }
  return [...targets].sort();
}

export const SUPPLY_TOLERANCE = 0.01 + 1e-9;

// 空库存、空管起步：每路输入至少有一个已启动的来源，不能只看环上的额定产量。
export function coldStartBlocked(machines) {
  const ready=new Set(), pending=new Set(machines);
  let before;
  do {
    before=pending.size;
    for (const m of pending) if (m.ports.every(p=>!p.item || p.dir!=='in' || p.status==='edge' ||
      p.targets?.some(id=>ready.has(id.slice(0,id.lastIndexOf('.')))))) {
      pending.delete(m);
      ready.add(m.instance);
    }
  } while (pending.size<before);
  return [...pending];
}

// 同燃料的电站一起停供废料。逐台检查制棒上游，防止并联时一台可启动掩盖其余机器断供。
export function nuclearFeedback(machines) {
  const plants=machines.filter(m=>m.slug==='nuclear-power-plant');
  const byName=new Map(machines.map(m=>[m.instance,m])), risks=[];
  for (const waste of new Set(plants.map(m=>m.item))) {
    const off=new Set(plants.filter(m=>m.item===waste));
    const upstream=new Set(off);
    for (const m of upstream) for (const p of m.ports) {
      if (p.dir!=='in' || !p.item || p.item==='water') continue;
      for (const id of p.targets) {
        const producer=byName.get(id.slice(0,id.lastIndexOf('.')));
        if (producer) upstream.add(producer);
      }
    }
    for (const m of coldStartBlocked(machines.filter(m=>!off.has(m)))) {
      if (upstream.has(m)) risks.push({waste,instance:m.instance,group:m.group,item:m.item});
    }
  }
  return risks;
}

export function supplyReport(machines,balances,byItem) {
  const totals=new Map(), demand=new Map(), internal=new Set(), problems=new Set();
  for (const m of machines) for (const {item,dir,status,rate} of m.ports) {
    if (!item) continue;
    if (!totals.has(item)) totals.set(item,{item,production:0,consumption:0});
    totals.get(item)[dir==='in'?'consumption':'production']+=rate;
    if (status==='isolated' || status==='disconnected' || status==='manual')
      problems.add(`${dir==='in'?'缺来源':'缺去向'}：${item}`);
    if (dir!=='in') continue;
    if (status==='edge') demand.set(item,(demand.get(item)??0)+rate);
    else if (!byItem.get(item)?.raw) internal.add(item);
  }
  const check=(label,item,difference)=>{
    if (difference < -SUPPLY_TOLERANCE) problems.add(`${label}：${item} 缺 ${+(-difference).toFixed(4)}/min`);
  };
  for (const b of balances) {
    check('主干供给不足',b.item,b.difference);
    if (b.item==='water' && b.production>0) {
      const groups=b.producers?.map(g=>`g${g}`).join('、')??'';
      if (b.external>0) problems.add(`副产水 ${groups} 与外供混管`);
      if (b.production-b.consumption>SUPPLY_TOLERANCE) problems.add(`副产水 ${groups} 消纳不足：${+(b.production-b.consumption).toFixed(4)}/min`);
    }
    if (b.external) demand.set(b.item,(demand.get(b.item)??0)-b.edgeDemand+Math.max(0,b.consumption-b.production));
  }
  const factory=[...totals.values()];
  for (const b of factory) {
    b.difference=b.production-b.consumption;
    if (internal.has(b.item)) check('全厂供给不足',b.item,b.difference);
  }
  const raw=[];
  for (const [item,rate] of demand) {
    const declared=byItem.get(item)?.rate??null, difference=declared===null?null:declared-rate;
    raw.push({item,declared,demand:rate,difference});
    check('首列原料不足',item,difference);
  }
  const blocked=coldStartBlocked(machines);
  if (blocked.length) problems.add(`无法冷启动：${[...new Set(blocked.map(m=>`g${m.group}`))].join('、')}`);
  if (byItem.get('water')?.raw) {
    const external=new Set(), recycled=new Set();
    for (const m of machines) for (const p of m.ports) if (p.item==='water' && p.dir==='in') {
      if (p.status==='edge') external.add(m.recipe);
      if (p.status==='connected') recycled.add(m.recipe);
    }
    for (const recipe of recycled) if (!external.has(recipe)) problems.add(`${recipe} 仅靠回水，缺少独立外供机`);
  }
  const feedback=nuclearFeedback(machines);
  for (const {waste,group,item} of feedback) problems.add(`尚无 ${waste} 时，制棒上游 g${group} ${item} 无法启动`);
  return {factory,raw,coldStartBlocked:blocked.map(m=>m.instance),nuclearFeedback:feedback,problems:[...problems]};
}

export function auditMachines(objects,layout,model,game,links,feeds) {
  const byName=new Map(objects.map(o=>[o.instanceName,o]));
  const open=new Map(links.filter(l=>l.edge).map(l=>[l.openPort,l]));
  const terminals=new Map(), machines=[], owners=new Map();
  for (const {instance,item,slug,layer,group} of layout.machines) {
    const actor=byName.get(instance), block=group??layout.entries.find(e=>e.objects.includes(instance)).group;
    const step=model.byGroup.get(block);
    const recipe=game.recipes[step.recipe], clock=actor.properties.mPendingPotential?.value??1;
    const ports=machinePorts(actor,recipe,clock,byName);
    const m={instance,item,slug,layer,group:block,
      pos:actor.transform.translation,recipe:step.recipe,clock,pole:feeds?.get(instance),ports};
    machines.push(m);
    for (const p of ports) if (p.item) {
      const id=`${instance}.${p.name??p.item}`;
      terminals.set(id,p);
      owners.set(id,m);
    }
  }
  const missing=new Map(), balances=[], counted=new Set();
  for (const [id,p] of terminals) {
    p.targets=p.peer?trace(id,p,byName,terminals,open):[];
    if (p.targets.length) p.status=p.targets.some(t=>open.has(t))?'edge':'connected';
    else {
      p.status=p.peer?'isolated':'disconnected';
      const key=`${p.item}:${p.dir}`;
      if (!missing.has(key)) missing.set(key,new Set());
      missing.get(key).add(owners.get(id).group);
    }
  }
  // 共用一条总线的多台机器只统计一次产耗；外接端没有可核实的外部流量。
  for (const [id,p] of terminals) if (p.status==='connected') {
    const gaps=missing.get(`${p.item}:${p.dir==='in'?'out':'in'}`);
    if (gaps) {
      p.status='partial';
      p.missingGroups=[...gaps];
    }
    if (counted.has(id)) continue;
    const net=new Set([id]), producers=new Set(), consumers=new Set();
    let production=0, consumption=0, edgeDemand=0;
    const inlets=new Set();
    for (const name of net) {
      counted.add(name);
      const q=terminals.get(name);
      if (q.dir==='out') {production+=q.rate; producers.add(owners.get(name).group);}
      else {
        consumption+=q.rate;
        consumers.add(owners.get(name).group);
        if (q.status==='edge') edgeDemand+=q.rate;
      }
      for (const target of q.targets) {
        if (terminals.has(target)) net.add(target);
        else if (open.get(target)?.edge==='in') inlets.add(target);
      }
    }
    const external=[...inlets].reduce((n,id)=>n+open.get(id).rate,0);
    balances.push({item:p.item,producers:[...producers],consumers:[...consumers],production,consumption,
      external,edgeDemand,difference:production+external-consumption});
  }
  const summary={machines:machines.length,required:terminals.size,spare:0,manual:0,disconnected:0,isolated:0,partial:0,edge:0,connected:0};
  for (const m of machines) for (const p of m.ports) summary[p.status]++;
  const affected=dir=>machines.filter(m=>m.ports.some(p=>(!dir || p.dir===dir) && ['isolated','disconnected'].includes(p.status))).length;
  Object.assign(summary,{affected:affected(),noInput:affected('in'),noOutput:affected('out')});
  return {summary,balances,machines,supply:supplyReport(machines,balances,model.byItem)};
}
