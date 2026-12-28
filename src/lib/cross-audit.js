import { connectionIssues, rotQ } from './ports.js';
import { portId } from './routing-ports.js';
import { clash, intersects, portBypasses, portContact, portExit, segment, transportSpans, worldNodes, worldPoint } from './layer-assign.js';
import { splinePath } from './belt.js';
import { v46SplineIssue } from './version-normalize.js';
import { validLiftHeight } from './lift.js';
import { FLUID_RGB, PIPE_MIN_R, PIPE_RADIUS, splineMinRadius } from './pipe.js';

const endpoint = (intent, side) => side === 'from' ? intent.fromPort : intent.toPort;
const near = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z) <= 5;
const X = {x:1,y:0,z:0};
const delta = (a,b) => ({x:b.x-a.x,y:b.y-a.y,z:b.z-a.z});
const length = v => Math.hypot(v.x,v.y,v.z??0);
const aligned = (a,b) => (a.x*b.x+a.y*b.y+(a.z??0)*(b.z??0)) > 0.99999*length(a)*length(b);
const axial = v => Math.max(Math.abs(v.x),Math.abs(v.y),Math.abs(v.z)) > 0.99999*length(v);

function checkGeometry({intent,from,to,want},actors) {
  const {points,item,fluid}=intent;
  const fail = reason=>{ throw new Error(`${item}：${reason}`); };
  if (!points?.length || !near(points[0],from.pos) || !near(points.at(-1),to.pos)) fail('样条端点错位');
  const corners=[from.pos];
  let cursor=from.pos, direction=from.facing, pumps=0;
  for (const o of actors) {
    const t=o.transform;
    if (/ConveyorLift/.test(o.typePath)) {
      const top=o.properties.mTopTransform.value.properties;
      if (!validLiftHeight(top.Translation.value.z)) fail(`升降机高度异常：${top.Translation.value.z} cm`);
      const out=worldPoint(t,top.Translation.value);
      const mouth=rotQ(t.rotation,X);
      if (!near(cursor,t.translation) || Math.hypot(out.x-cursor.x,out.y-cursor.y)>0.1 || Math.abs(out.z-cursor.z)<1)
        fail('升降机接缝错位');
      if (!aligned(direction,{x:-mouth.x,y:-mouth.y,z:-mouth.z}) || o.properties.mIsReversed?.value) fail('升降机入口朝向异常');
      direction=rotQ(t.rotation,rotQ(top.Rotation?.value,X));
      corners.push(t.translation,out);
      cursor=out;
      continue;
    }
    if (/PipelinePump/.test(o.typePath)) {
      if (!near(cursor,t.translation)) fail('泵接缝错位');
      if (direction.z<=0 || !aligned(direction,rotQ(t.rotation,X))) fail('泵朝向异常');
      pumps++;
      continue;
    }
    const issue=v46SplineIssue(o);
    if (issue) fail(`${issue}：${o.instanceName}`);
    const nodes=worldNodes(o);
    if (nodes.length<2 || !near(cursor,nodes[0].p)) fail('样条端点或接缝错位');
    if (!aligned(direction,nodes[0].leave)) fail('接缝切线或端口朝向不符');
    if (fluid) {
      const rgb=o.properties.mCustomizationData?.value.properties.OverrideColorData?.value.properties.PrimaryColor?.value;
      if (FLUID_RGB[item]?.some((v,i)=>!(Math.abs(rgb?.['rgb'[i]]-v)<0.001))) fail('管道物料染色不符');
      if (splineMinRadius(nodes)<PIPE_MIN_R) fail('管道半径不足');
    }
    for (const n of nodes) {
      if (!axial(n.leave) || !aligned(n.arrive,n.leave) || (!fluid && Math.abs(n.leave.z)>0.01)) fail('样条切线不连续或非正交');
    }
    for (let i=1;i<nodes.length;i++) {
      const a=nodes[i-1], b=nodes[i], d=delta(a.p,b.p);
      if (aligned(a.leave,b.arrive)) {
        if (!aligned(d,a.leave) || Math.max(length(a.leave),length(b.arrive))>1.501*length(d)) fail('直段切线异常');
      } else {
        const r=length(d)/Math.SQRT2, k=r/length(a.leave);
        const turn={x:a.p.x+k*a.leave.x,y:a.p.y+k*a.leave.y,z:a.p.z+k*a.leave.z};
        if (!aligned(delta(turn,b.p),b.arrive) || Math.abs(length(delta(turn,b.p))-r)>0.1 ||
            (fluid && Math.abs(r-PIPE_RADIUS)>0.1)) fail('弯头切线或半径异常');
        corners.push(turn);
      }
    }
    cursor=nodes.at(-1).p;
    direction=nodes.at(-1).arrive;
  }
  if (!near(cursor,to.pos)) fail('样条端点错位');
  if (!aligned(direction,{x:-to.facing.x,y:-to.facing.y,z:0})) fail('目标口朝向不符');
  if (pumps!==Number(!!want.pump)) fail('副产泵数量不符');
  corners.push(cursor);
  if (points.length!==corners.length || points.some((v,i)=>!near(v,corners[i]))) fail('实际路径与清单不符');
  return corners;
}

export function auditProduct(requests, intents, wired, finished) {
  const base = new Set(wired.map(o=>o.instanceName));
  const byName = new Map(finished.map(o=>[o.instanceName,o]));
  const ports = new Set(intents.flatMap(i=>[i.fromPort,i.toPort]));
  for (const old of wired) {
    const name = old.instanceName, current = byName.get(name);
    if (!current) throw new Error(`原对象缺失：${name}`);
    const target = old.properties?.mConnectedComponent?.value.pathName;
    if ((target || !ports.has(name)) && target !== current.properties?.mConnectedComponent?.value.pathName)
      throw new Error(`组内端口连接改变：${name}`);
    if (old.typePath !== current.typePath || old.parentEntityName !== current.parentEntityName ||
        JSON.stringify(old.transform) !== JSON.stringify(current.transform) ||
        JSON.stringify(old.specialProperties) !== JSON.stringify(current.specialProperties))
      throw new Error(`原对象改变：${name}`);
    const {mConnectedComponent, mWires, ...rest} = old.properties ?? {};
    const {mConnectedComponent: next, mWires: wires, ...props} = current.properties ?? {};
    if (JSON.stringify(rest) !== JSON.stringify(props) ||
        mWires?.values?.some(w=>!wires?.values?.some(v=>v.pathName===w.pathName)))
      throw new Error(`原对象属性改变：${name}`);
  }
  return auditRoutes(requests,intents,finished.filter(o=>base.has(o.instanceName)),finished.filter(o=>!base.has(o.instanceName)));
}

export function auditRoutes(requests, intents, objects, added) {
  if (intents.length !== requests.length) throw new Error(`链路数量缺失：${intents.length}/${requests.length}`);
  const all = [...objects, ...added];
  const byName = new Map(all.map(o => [o.instanceName,o]));
  const unused = new Set(added.filter(o=>o.transform && !/Build_PowerLine/.test(o.typePath)));
  const matched = [];
  const usedRequests = new Set();
  const usedPorts = new Set();
  for (const intent of intents) {
    const want = requests.find(r=>!usedRequests.has(r) && r.item===intent.item &&
      r.from.some(p=>portId(p)===intent.fromPort) && r.to.some(p=>portId(p)===intent.toPort));
    const pick = side => want?.[side].find(p=>p.entry.group===intent[`${side}Group`] && portId(p)===endpoint(intent,side));
    const from = pick('from'), to = pick('to');
    if (!from || !to || intent.fluid!==want.fluid || intent.fromGroup===intent.toGroup ||
        usedPorts.has(intent.fromPort) || usedPorts.has(intent.toPort) ||
        (intent.fromLayer!=null && intent.fromLayer!==from.entry.layer) ||
        (intent.toLayer!=null && intent.toLayer!==to.entry.layer) ||
        (intent.sameLayer!=null && intent.sameLayer!==(from.entry.layer===to.entry.layer)) ||
        (intent.fromItem!=null && intent.fromItem!==from.entry.item) || (intent.toItem!=null && intent.toItem!==to.entry.item))
      throw new Error(`端口或物料不符：${intent.item}`);
    usedRequests.add(want);
    usedPorts.add(intent.fromPort); usedPorts.add(intent.toPort);
    matched.push({intent,want,from,to});
  }
  const issues = connectionIssues(all);
  if (issues.length) throw new Error(`链路断开或互指错误：${issues[0]}`);
  const routes=[];
  for (const route of matched) {
    const {intent}=route, actors=[];
    const next = name=>byName.get(name)?.properties?.mConnectedComponent?.value.pathName;
    let current = next(intent.fromPort);
    while (current && current!==intent.toPort) {
      const actor=byName.get(byName.get(current)?.parentEntityName);
      if (!unused.delete(actor)) break;
      const type=actor.typePath;
      const prefix=intent.fluid ? (/Build_PipelinePump/.test(type) ? 'Connection' :
        /Build_Pipeline(?:MK2)?_C/.test(type) ? 'PipelineConnection' : null) :
        /Build_Conveyor(Belt|Lift)Mk\d+_C/.test(type) ? 'ConveyorAny' : null;
      if (!prefix || current!==`${actor.instanceName}.${prefix}0`) break;
      actors.push(actor);
      current=next(`${actor.instanceName}.${prefix}1`);
    }
    if (!actors.length || current!==intent.toPort) throw new Error(`实际链路断开或方向不符：${intent.item}`);
    const points=checkGeometry(route,actors);
    routes.push({...route,actors,points});
  }
  if (unused.size) throw new Error(`清单外物流：${unused.values().next().value.instanceName}`);
  return {checked:intents.length,routes};
}

// 只认与本机竖管位置推导出的整根端带完全相符的样条，清单不能自行声明豁免。
function terminalBox(port,actor,space,reverse) {
  if (!/Build_ConveyorBelt/.test(actor?.typePath)) return;
  for (const {box,points} of portBypasses(port,space)) {
    const actual=worldNodes(actor), expected=splinePath(reverse ? points.reverse() : points);
    if (actual.length===expected.length && actual.every((n,i)=>['p','arrive','leave'].every(k=>
      length(delta(n[k],expected[i][k]))<0.1))) return box;
  }
}

export function auditSpace(routes,space) {
  const previous=[];
  for (const {intent,from,to,actors,points} of routes) {
    const fail=reason=>{throw new Error(`${intent.item}：${reason}`);};
    const legs=points.slice(1).map((p,i)=>segment(points[i],p));
    for (let i=2;i<legs.length;i++) for (let j=0;j<i-1;j++) {
      if (intersects(legs[i],legs[j],0.01)) fail('路径折返或自身交叉');
    }
    const pieces=actors.flatMap(transportSpans);
    if (!pieces.length) fail('缺少物流几何');
    const first=actors[0], last=actors.at(-1);
    const startBox=terminalBox(from,first,space,false), endBox=terminalBox(to,last,space,true);
    for (const [i,s] of pieces.entries()) {
      for (let j=0;j<i-1;j++) {
        if (intersects(s,pieces[j],0.01)) fail('实际样条自身交叉');
      }
      const ends=[];
      if (s.maxZ-s.minZ<0.01) {
        if (i===0 && from) ends.push(from);
        if (i===pieces.length-1 && to) ends.push(to);
      }
      const box=space.boxes.find(b=>intersects(s,b,50) && !ends.some(p=>portExit(p,b)) &&
        !(s.actor===first.instanceName && b===startBox) && !(s.actor===last.instanceName && b===endBox));
      if (box) fail(`侵入${box.instance ? '机器 '+box.instance : '楼板'}：${s.actor}`);
      const old=space.occupied.find(b=>clash(s,b) && !ends.some(p=>portContact(p,b,space)));
      if (old) fail(`侵入已有物流：${s.actor} / ${old.actor}`);
      const other=previous.find(b=>clash(s,b));
      if (other) fail(`与 ${other.item} 交叉或间距不足：${s.actor} / ${other.actor}`);
      s.item=intent.item;
    }
    previous.push(...pieces);
  }
  return routes.length;
}
