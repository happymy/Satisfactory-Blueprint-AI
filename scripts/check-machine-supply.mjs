// node scripts/check-machine-supply.mjs <成品.sbp> <已通过 check-cross --machines 的本地同名.sbp>
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { machineReportHash } from './blueprint-output.mjs';
import { coldStartBlocked, emptyBeltRates, nuclearFeedback, SUPPLY_TOLERANCE } from '../src/lib/machine-audit.js';

const [source,local]=process.argv.slice(2);
assert.ok(source?.endsWith('.sbp') && local?.endsWith('.sbp'),'需要实际蓝图和本地复审蓝图');
assert.equal(path.basename(source),path.basename(local),'需要同名蓝图');
const base=local.slice(0,-4);
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
function read(ext) {
  const bytes=fs.readFileSync(source.slice(0,-4)+ext);
  assert.ok(bytes.equals(fs.readFileSync(base+ext)),`实物与已审计蓝图不一致：${ext}`);
  return bytes;
}
const sbp=read('.sbp'), cfg=read('.sbpcfg'), linkBytes=fs.readFileSync(base+'-links.json');
const {checksum,...report}=json(base+'-machines.json');
assert.ok(report.blueprint===path.basename(base) && Array.isArray(report.supply?.coldStartBlocked) && Array.isArray(report.supply.nuclearFeedback) &&
  Array.isArray(report.supply.beltShortfalls) && !report.summary.manual && checksum===machineReportHash(sbp,cfg,linkBytes,report),
  '逐机清单过期或内容不符，请重新运行 check-cross --machines');
const {objects}=Parser.ParseBlueprintFiles('supply',new Uint8Array(sbp).buffer,new Uint8Array(cfg).buffer,{throwErrors:true});
const {machines,balances,summary}=report;
const links=JSON.parse(linkBytes);
const zh=json('src/data/item-zh.json');
const byName=new Map(objects.map(o=>[o.instanceName,o]));
const owners=new Map(machines.map(m=>[m.instance,m]));
const ports=new Map(machines.flatMap(m=>m.ports.map(p=>[m.instance+'.'+p.name,p])));
const actual=objects.filter(o=>owners.has(o.parentEntityName)&&/FG(PipeConnectionFactory|FactoryConnectionComponent)$/.test(o.typePath));
assert.deepEqual(new Set(actual.map(o=>o.instanceName)),new Set(ports.keys()),'实物与清单端口不一致');
const ends=new Map(links.filter(l=>l.edge).map(l=>[l.openPort,l]));
const peer=c=>c.properties?.mConnectedComponent?.value?.pathName;
const owner=id=>owners.get(byName.get(id).parentEntityName);
const label=m=>`g${m.group} ${zh[m.item]??m.item} #${m.instance.split('_').at(-1)}`;
const openings=new Map();

// 先把互指的器件按进出方向建图，再分别从每个实物口顺流、逆流核对终点。
const out=new Map(), into=new Map();
function edge(a,b) {
  if(!out.has(a)) out.set(a,[]);
  if(!into.has(b)) into.set(b,[]);
  out.get(a).push(b); into.get(b).push(a);
}
const isInput=id=>/\.(Input\d*|ConveyorAny0)$/i.test(id);
const isOutput=id=>/\.(Output\d*|ConveyorAny1)$/i.test(id);
for(const c of objects) {
  const a=c.instanceName,b=peer(c);
  if(!b) continue;
  assert.equal(peer(byName.get(b)),a,`单向引用 ${a}`);
  if(c.typePath.endsWith('FGFactoryConnectionComponent')) {
    if(isOutput(a)) {assert.ok(isInput(b),`固体方向异常 ${a} → ${b}`); edge(a,b);}
  } else if(c.typePath.includes('FGPipeConnection')) edge(a,b);
}
for(const o of objects) {
  if(!o.transform || !/Build_(Conveyor(Belt|Lift|Attachment)|Pipeline)/.test(o.typePath)) continue;
  const cs=o.components.map(c=>c.pathName).filter(id=>/FG(PipeConnection|FactoryConnection)/.test(byName.get(id)?.typePath));
  for(const a of cs) for(const b of cs) if(a!==b) {
    if(o.typePath.includes('PipelinePump') ? a.endsWith('.Connection0')&&b.endsWith('.Connection1') :
      o.typePath.includes('Pipeline') || (isInput(a)&&isOutput(b))) edge(a,b);
  }
}
for(const [id,p] of ports) {
  const c=byName.get(id);
  assert.equal(peer(c)||null,p.peer||null,id);
  if(!p.item) continue;
  const walk=p.dir==='in'?into:out, seen=new Set([id]), found=[],free=[];
  for(const a of seen) {
    if(a!==id && ports.has(a)) {
      const other=ports.get(a);
      if(other.dir!==p.dir && other.item===p.item) found.push(a);
      continue;
    }
    if(ends.has(a)) {
      const l=ends.get(a);
      if(l.item===p.item && l.edge===p.dir) found.push(a);
    } else if(!peer(byName.get(a))) free.push(a.split('.').slice(-2).join('.'));
    for(const b of walk.get(a)??[]) seen.add(b);
  }
  assert.deepEqual(found.sort(),p.targets,`去向不符 ${id}`);
  if(!found.length) openings.set(p,free.join('；'));
}

const {rates,errors,buffers}=emptyBeltRates(byName,ports,ends);
assert.deepEqual(errors,[],'实物固体分流异常');
const shortfalls=[];
for (const [id,p] of ports) {
  const rate=rates.get(id);
  assert.equal(rate,p.emptyBeltRate,`实物分流量不符 ${id}`);
  if (rate===undefined || p.rate-rate<=SUPPLY_TOLERANCE) continue;
  const {group,instance}=owner(id);
  shortfalls.push({group,instance,item:p.item,difference:rate-p.rate});
}
assert.deepEqual(shortfalls,report.supply.beltShortfalls,'逐机清单固体入口分流缺额不符');
assert.deepEqual([...buffers].map(([end,b])=>({end,...b})),report.supply.beltBuffers,'逐机清单带口缓存不符');
const cold=coldStartBlocked(machines).map(m=>m.instance);
assert.deepEqual(cold,report.supply.coldStartBlocked,'逐机清单冷启动结果不符');
const feedback=nuclearFeedback(machines);
assert.deepEqual(feedback,report.supply.nuclearFeedback,'逐机清单制棒依赖不符');
// 假设首列外部供收正常。某路的全部候选对端均受阻时才传播，保留首次原因。
const blocked=new Map();
const issue=p=>['isolated','disconnected'].includes(p.status);
const desc=p=>`${p.dir==='in'?'缺来源':'缺去向'}：${zh[p.item]??p.item}`;
for(const m of machines) if(m.ports.some(issue)) blocked.set(m,m.ports.filter(issue).map(desc).join('；'));
const direct=blocked.size;
assert.equal(direct,summary.affected);
for(;;) {
  const next=new Map();
  for(const m of machines) if(!blocked.has(m)) {
    const cause=m.ports.find(p=>p.targets?.length && p.targets.every(t=>blocked.has(owner(t))));
    if(cause) next.set(m,`${desc(cause)}，关联 ${cause.targets.map(t=>label(owner(t))).join('、')}`);
  }
  if(!next.size) break;
  for(const [m,msg] of next) blocked.set(m,msg);
}
const csv=(suffix,rows)=>fs.writeFileSync(base+suffix+'.csv','\uFEFF'+rows.map(row=>row.map(v=>`"${String(v??'').replaceAll('"','""')}"`).join(',')).join('\r\n')+'\r\n');
const gaps=[['层','机器','X(m)','Y(m)','Z(m)','端口','方向','物料','每分钟','单位','故障','同网空口（仅定位）']];
const all=[['层','机器','X(m)','Y(m)','Z(m)','输入需求/分','输出产量/分','连通性','原因','空库存启动依赖','制棒上游依赖的本级核废料','固体畅通分得/分']];
const net=[['物料','生产组','消费组','厂内生产/分','首列补给/分','理论需求/分','供减需/分','单位','设定供需']];
for(const m of machines) {
  const pos=[m.layer,label(m),...['x','y','z'].map(k=>+(m.pos[k]/100).toFixed(3))];
  const list=ps=>ps.map(p=>`${zh[p.item]??p.item} ${+p.rate.toFixed(4)}`).join('；');
  const required=m.ports.filter(p=>p.item);
  const waste=feedback.filter(f=>f.instance===m.instance).map(f=>zh[f.waste]??f.waste);
  const arrivals=required.filter(p=>p.emptyBeltRate!==undefined).map(p=>`${zh[p.item]??p.item} ${+p.emptyBeltRate.toFixed(5)}`);
  all.push([...pos,...['in','out'].map(dir=>list(required.filter(p=>p.dir===dir))),required.some(issue)?'直接受影响':blocked.has(m)?'连锁风险':'未发现断路（未验产能）',blocked.get(m),cold.includes(m.instance)?'受阻':'可达',waste.join('；'),arrivals.join('；')]);
  for(const p of required.filter(issue)) gaps.push([...pos,p.name,p.dir==='in'?'输入':'输出',zh[p.item]??p.item,+p.rate.toFixed(4),p.fluid?'m³':'件',desc(p),openings.get(p)]);
}
const pending=new Set(links.filter(l=>!l.edge));
for(const b of balances) {
  const groups=bus=>bus==='out'?b.producers:b.consumers;
  const joints=new Set(), branches=[];
  const matches=(g,bus)=>g<0?joints.has(g):groups(bus).includes(g);
  let before;
  do {
    before=joints.size;
    for (const l of pending) if (l.item===b.item && (matches(l.fromGroup,l.fromBus??'out') || matches(l.toGroup,l.toBus??'in'))) {
      for (const g of [l.fromGroup,l.toGroup]) if (g<0) joints.add(g);
    }
  } while (before<joints.size);
  for (const l of pending) if (l.item===b.item && matches(l.fromGroup,l.fromBus??'out') && matches(l.toGroup,l.toBus??'in')) branches.push(l);
  assert.ok(branches.length,`主干没有匹配的实物分支：${b.item}`);
  for(const l of branches) pending.delete(l);
  net.push([zh[b.item]??b.item,...[b.producers,b.consumers].map(gs=>gs.map(g=>'g'+g).join('、')),
    ...[b.production,b.external??0,b.consumption,b.difference].map(v=>+v.toFixed(4)),branches[0].fluid?'m³':'件',Math.abs(b.difference)<=SUPPLY_TOLERANCE?'差值≤0.01':b.difference<0?'不足':'有余量']);
}
assert.equal(pending.size,0,'存在逐机供需未覆盖的实物支路');
assert.equal(gaps.length-1,summary.isolated+summary.disconnected);
csv('-缺口',gaps); csv('-逐机排查',all); csv('-主干供需',net);
console.log(JSON.stringify({base,ports:actual.length,machines:machines.length,gaps:gaps.length-1,direct,indirect:blocked.size-direct,
  networks:net.length-1,short:net.filter(r=>r.at(-1)==='不足').length,beltShortfalls:shortfalls.length,beltBuffers:buffers.size,
  coldStartBlocked:cold.length,nuclearFeedback:feedback.length,problems:report.supply.problems}));
