import { connectionIssues, rotQ } from './ports.js';
import { portId } from './routing-ports.js';
import { clash, fitsHole, hitsPole, intersects, markJoints, portBypasses, portContact, portExit, segment, transportSpans, worldNodes, worldPoint } from './layer-assign.js';
import { splinePath } from './belt.js';
import { v46SplineIssue } from './version-normalize.js';
import { LIFT_RELAY, PASSTHROUGH_PATH, PIPE_HOLE_PATH, PIPE_HOLE_OFFSET, validLiftHeight, yawFacing } from './lift.js';
import { FLUID_RGB, PUMP_HEAD, PIPE_MIN_R, PUMP_PATH, pipeBend, pumpStations, splineMinRadius } from './pipe.js';
import { edgeSign, smallSign } from './sign.js';

const endpoint = (intent, side) => side === 'from' ? intent.fromPort : intent.toPort;
const near = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z) <= 5;
const X = {x:1,y:0,z:0};
const Z = {x:0,y:0,z:1};
const delta = (a,b) => ({x:b.x-a.x,y:b.y-a.y,z:b.z-a.z});
const length = v => Math.hypot(v.x,v.y,v.z??0);
const aligned = (a,b) => (a.x*b.x+a.y*b.y+(a.z??0)*(b.z??0)) > 0.99999*length(a)*length(b);
const axial = v => Math.max(Math.abs(v.x),Math.abs(v.y),Math.abs(v.z)) > 0.99999*length(v);

function checkHoles(intent,actors,byName,unused) {
  const holes=[];
  const {fluid}=intent;
  const fail=()=>{throw new Error(`${intent.item}：穿孔槽、位置或双向引用异常`);};
  for (const [i,a] of actors.entries()) {
    const slots=a.properties.mSnappedPassthroughs?.values;
    if (!slots && !a.properties.mSnappedPassthroughs) continue;
    if (!Array.isArray(slots) || slots.length!==2) fail();
    for (const [j,s] of slots.entries()) {
      if (s?.pathName==='' && s.levelName==='') continue;
      const peer=actors[i+(j?1:-1)];
      if (!s?.pathName || s.levelName!=='Persistent_Level' || peer?.properties.mSnappedPassthroughs?.values?.[1-j]?.pathName!==s.pathName) fail();
      if (!j) continue;
      const hole=byName.get(s.pathName), spec=intent.passthroughs?.[holes.length];
      if (!unused.delete(hole) || hole.typePath!==(fluid?PIPE_HOLE_PATH:PASSTHROUGH_PATH) || !spec?.position ||
          hole.properties.mSnappedBuildingThickness?.value!==100 || ![0,90,180,270].includes(spec.yaw) ||
          !aligned(rotQ(hole.transform.rotation,X),yawFacing(spec.yaw)) || !aligned(rotQ(hole.transform.rotation,Z),Z)) fail();
      const position=hole.transform.translation;
      if (spec.floorZ!==position.z || !(length(delta(position,spec.position))<0.1)) fail();
      let ascending;
      if (fluid) {
        if (v46SplineIssue(a,true) || v46SplineIssue(peer,true)) fail();
        const end=worldNodes(a).at(-1), start=worldNodes(peer)[0];
        const sign=Math.sign(end.arrive.z);
        const side=d=>({...position,z:position.z+d*PIPE_HOLE_OFFSET});
        if (!sign || !aligned(end.arrive,{x:0,y:0,z:sign}) || !aligned(start.leave,end.arrive) ||
            length(delta(end.p,side(-sign)))>0.1 || length(delta(start.p,side(sign)))>0.1) fail();
        ascending=sign>0;
      } else {
        const dz=o=>o.properties.mTopTransform?.value.properties.Translation.value.z;
        if (!(dz(a)*dz(peer)>0) || length(delta(position,worldPoint(a.transform,{x:0,y:0,z:dz(a)})))>0.1 ||
            length(delta(position,peer.transform.translation))>0.1) fail();
        ascending=dz(a)>0;
      }
      const prefix=fluid?'PipelineConnection':'ConveyorAny';
      const refs=[`${a.instanceName}.${prefix}1`,`${peer.instanceName}.${prefix}0`];
      if (!ascending) refs.reverse();
      for (const [k,key] of ['mBottomSnappedConnection','mTopSnappedConnection'].entries()) {
        const ref=hole.properties[key]?.value;
        if (ref?.pathName!==refs[k] || ref.levelName!=='Persistent_Level') fail();
      }
      holes.push({position,before:a.instanceName,after:peer.instanceName});
    }
  }
  if (holes.length!==(intent.passthroughs?.length??0)) fail();
  return holes;
}

function checkGeometry({intent,from,to,want},actors,holes) {
  const {points,item,fluid}=intent;
  const fail = reason=>{ throw new Error(`${item}：${reason}`); };
  if (!points?.length || !near(points[0],from.pos) || !near(points.at(-1),to.pos)) fail('样条端点错位');
  const corners=[from.pos], pumps=[];
  let cursor=from.pos, direction=from.facing;
  for (const [j,o] of actors.entries()) {
    const t=o.transform;
    if (/ConveyorLift/.test(o.typePath)) {
      const top=o.properties.mTopTransform.value.properties;
      const slots=o.properties.mSnappedPassthroughs?.values;
      if (!validLiftHeight(top.Translation.value.z,slots?.filter(s=>s.pathName).length)) fail(`升降机高度异常：${top.Translation.value.z} cm`);
      const out=worldPoint(t,top.Translation.value);
      const mouth=rotQ(t.rotation,X);
      if (!near(cursor,t.translation) || Math.hypot(out.x-cursor.x,out.y-cursor.y)>0.1 || Math.abs(out.z-cursor.z)<1)
        fail('升降机接缝错位');
      if (!aligned(direction,{x:-mouth.x,y:-mouth.y,z:-mouth.z}) || o.properties.mIsReversed?.value) fail('升降机入口朝向异常');
      direction=rotQ(t.rotation,rotQ(top.Rotation?.value,X));
      if (!slots?.[0].pathName) corners.push(t.translation);
      corners.push(out);
      cursor=out;
      continue;
    }
    if (/PipelinePump/.test(o.typePath)) {
      if (o.typePath!==PUMP_PATH) fail('泵型号不符');
      if (!(length(delta(cursor,t.translation))<=0.1)) fail('泵入口接缝错位');
      if (direction.z<=0 || !aligned(direction,rotQ(t.rotation,X))) fail('泵朝向异常');
      pumps.push(t.translation);
      cursor=t.translation;
      continue;
    }
    const issue=v46SplineIssue(o,true);
    if (issue) fail(`${issue}：${o.instanceName}`);
    const nodes=worldNodes(o);
    if (actors[j-1]?.typePath===PUMP_PATH && !(length(delta(cursor,nodes[0].p))<=0.1)) fail('泵出口接缝错位');
    const hole=holes.find(h=>h.after===o.instanceName);
    if (hole) {
      corners.push(hole.position);
      cursor=nodes[0].p;
    }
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
      } else if (fluid) {
        const {before,after,tangent}=pipeBend(a.leave);
        const axis=['x','y','z'].find(k=>Math.abs(a.leave[k])>0.99999*length(a.leave));
        const turn={...a.p,[axis]:b.p[axis]};
        if (Math.abs(length(delta(a.p,turn))-before)>0.01 || Math.abs(length(delta(turn,b.p))-after)>0.01)
          fail('实测弯头跨度异常');
        if (!aligned(delta(a.p,turn),a.leave) || !aligned(delta(turn,b.p),b.arrive) ||
            Math.abs(length(a.leave)-tangent)>0.01 || Math.abs(length(b.arrive)-tangent)>0.01) fail('实测弯头切线异常');
        corners.push(turn);
      } else {
        const r=length(d)/Math.SQRT2, k=r/length(a.leave);
        const turn={x:a.p.x+k*a.leave.x,y:a.p.y+k*a.leave.y,z:a.p.z+k*a.leave.z};
        if (!aligned(delta(turn,b.p),b.arrive) || Math.abs(length(delta(turn,b.p))-r)>0.1) fail('弯头切线或半径异常');
        corners.push(turn);
      }
    }
    cursor=nodes.at(-1).p;
    direction=nodes.at(-1).arrive;
  }
  if (!near(cursor,to.pos)) fail('样条端点错位');
  if (!aligned(direction,{x:-to.facing.x,y:-to.facing.y,z:0})) fail('目标口朝向不符');
  corners.push(cursor);
  const stations=want.pump ? pumpStations(corners) : [];
  if (pumps.length!==stations.length) fail('泵数量不符');
  for (const [k,{i,z}] of stations.entries()) {
    const p=pumps[k];
    if (length(delta(p,{...corners[i],z}))>0.1 || (k && p.z-pumps[k-1].z>PUMP_HEAD+0.1) ||
        corners.slice(i,stations[k+1]?.i).some(c=>c.z-p.z>PUMP_HEAD+0.1)) fail('泵位置或扬程不符');
  }
  if (!fluid && from.entry.layer!==to.entry.layer) {
    const shaft=actors.filter(o=>/Build_ConveyorLift/.test(o.typePath)).slice(1,-1);
    for (let i=1;i<shaft.length;i++) {
      const prev=shaft[i-1], next=shaft[i];
      if (prev.properties.mSnappedPassthroughs?.values[1].pathName) continue;
      const a=worldPoint(prev.transform,prev.properties.mTopTransform.value.properties.Translation.value);
      const b=next.transform.translation;
      const j=actors.indexOf(prev)+1, belt=actors[j];
      if (actors[j+1]!==next || belt.properties.mSplineData?.values.length!==2) fail('跨层中继必须为单根直带');
      const [start,end]=worldNodes(belt);
      if (length(delta(start.p,a))>0.1 || length(delta(end.p,b))>0.1 || Math.abs(a.z-b.z)>0.1 ||
          Math.min(Math.abs(b.x-a.x),Math.abs(b.y-a.y))>0.1 || Math.abs(length(delta(a,b))-LIFT_RELAY)>0.1)
        fail(`跨层中继必须水平错轴 ${LIFT_RELAY} cm`);
    }
  }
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
        JSON.stringify(old.components) !== JSON.stringify(current.components) ||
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

function checkEdge({want,intent,from,to},byName,unused) {
  const input=want.edge==='in', pos=(input?from:to).pos;
  const name=input?intent.fromPort:intent.toPort;
  const port=byName.get(name), host=byName.get(port?.parentEntityName);
  const suffix=`${want.fluid?'PipelineConnection':'ConveyorAny'}${input?0:1}`;
  if (!port || !unused.has(host) || !host.properties?.mSplineData || name!==`${host.instanceName}.${suffix}` ||
      intent.openPort!==name || port.properties?.mConnectedComponent?.value.pathName)
    throw new Error(`${want.item}：开放端缺失、已占用或方向不符`);
  const node=worldNodes(host).at(input?0:-1);
  if (!node || !(length(delta(node.p,pos))<0.1) || !aligned(input?node.leave:node.arrive,{x:input?1:-1,y:0,z:0}))
    throw new Error(`${want.item}：首列开放端砖位或朝向不符`);
  if (intent.rate!==want.rate) throw new Error(`${want.item}：首列流量不符`);
  const sign=byName.get(intent.sign), expected=edgeSign(want,pos);
  const t=sign?.transform, slots=sign?.properties?.mPrefabTextElementSaveData?.values;
  if (!unused.delete(sign) || sign.typePath!==smallSign.sample.typePath || !t || !(length(delta(t.translation,expected.position))<0.1) ||
      !aligned(rotQ(t.rotation,{x:0,y:1,z:0}),{x:-1,y:0,z:0}) || !aligned(rotQ(t.rotation,Z),Z) ||
      !['x','y','z'].every(k=>t.scale3d?.[k]===1) ||
      slots?.find(s=>s.properties.ElementName.value==='Name')?.properties.Text.value!==expected.name)
    throw new Error(`${want.item}：首列标牌缺失、错位、朝向或文字不符`);
}

export function auditRoutes(requests, intents, objects, added) {
  if (intents.length !== requests.length) throw new Error(`链路数量缺失：${intents.length}/${requests.length}`);
  const all = [...objects, ...added];
  const byName = new Map(all.map(o => [o.instanceName,o]));
  // 额外的互指端口也能串联两张网，所有新增物流连接都必须被主干追踪到。
  const unused = new Set(added.filter(o=>o.properties?.mConnectedComponent?.value?.pathName ||
    (o.transform && !/Build_PowerLine/.test(o.typePath))));
  const matched = [];
  const usedRequests = new Set();
  const usedPorts = new Set();
  for (const intent of intents) {
    const matches=side=>p=>p.entry.group===intent[`${side}Group`] && (p.open || portId(p)===endpoint(intent,side));
    const want = requests.find(r=>!usedRequests.has(r) && r.item===intent.item && r.edge===intent.edge &&
      r.from.some(matches('from')) && r.to.some(matches('to')));
    const pick = side => want?.[side].find(matches(side));
    const from = pick('from'), to = pick('to');
    if (want && !want.edge && want.rate!==undefined && (intent.rate!==want.rate ||
        intent.fromBus!==from.bus || intent.toBus!==to.bus)) throw new Error(`${intent.item}：分支流量或总线方向不符`);
    if (!from || !to || intent.fluid!==want.fluid || intent.fromGroup===intent.toGroup ||
        usedPorts.has(intent.fromPort) || usedPorts.has(intent.toPort) ||
        (intent.fromLayer!=null && intent.fromLayer!==from.entry.layer) ||
        (intent.toLayer!=null && intent.toLayer!==to.entry.layer) ||
        (intent.sameLayer!=null && intent.sameLayer!==(from.entry.layer===to.entry.layer)) ||
        (intent.fromItem!=null && intent.fromItem!==from.entry.item) || (intent.toItem!=null && intent.toItem!==to.entry.item))
      throw new Error(`端口或物料不符：${intent.item}`);
    usedRequests.add(want);
    usedPorts.add(intent.fromPort); usedPorts.add(intent.toPort);
    const route={intent,want,from,to};
    if (want.edge) checkEdge(route,byName,unused);
    matched.push(route);
  }
  const issues = connectionIssues(all);
  if (issues.length) throw new Error(`链路断开或互指错误：${issues[0]}`);
  const routes=[];
  for (const route of matched) {
    const {intent}=route, actors=[];
    const componentType=intent.fluid ? '/Script/FactoryGame.FGPipeConnectionComponent' : '/Script/FactoryGame.FGFactoryConnectionComponent';
    const next = name=>byName.get(name)?.properties?.mConnectedComponent?.value.pathName;
    let current = route.from.open ? intent.fromPort : next(intent.fromPort);
    while (current && current!==intent.toPort) {
      const actor=byName.get(current.slice(0,current.lastIndexOf('.')));
      if (!unused.delete(actor)) break;
      const type=actor.typePath;
      const prefix=intent.fluid ? (/Build_PipelinePump/.test(type) ? 'Connection' :
        /Build_Pipeline(?:MK2)?_C/.test(type) ? 'PipelineConnection' : null) :
        /Build_Conveyor(Belt|Lift)Mk\d+_C/.test(type) ? 'ConveyorAny' : null;
      if (!prefix || current!==`${actor.instanceName}.${prefix}0`) break;
      const outlet=`${actor.instanceName}.${prefix}1`;
      for (const name of [current,outlet]) {
        const component=byName.get(name);
        if (component?.parentEntityName!==actor.instanceName ||
            !actor.components?.some(c=>c.pathName===name && c.levelName==='Persistent_Level'))
          throw new Error(`${intent.item}：物流组件归属不符：${name}`);
        if (component.typePath!==componentType) throw new Error(`${intent.item}：物流组件类型不符：${name}`);
        unused.delete(component);
      }
      actors.push(actor);
      current=route.to.open && outlet===intent.toPort ? outlet : next(outlet);
    }
    if (!actors.length || current!==intent.toPort) throw new Error(`实际链路断开或方向不符：${intent.item}`);
    const holes=checkHoles(intent,actors,byName,unused);
    const points=checkGeometry(route,actors,holes);
    routes.push({...route,actors,points,holes});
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
  for (const {intent,from,to,actors,points,holes=[]} of routes) {
    const fail=reason=>{throw new Error(`${intent.item}：${reason}`);};
    for (const h of holes) if (!fitsHole(space,h.position,intent.fluid)) fail('穿孔未对准可用地基');
    const legs=points.slice(1).map((p,i)=>segment(points[i],p));
    const pieces=actors.flatMap(transportSpans);
    if (!pieces.length) fail('缺少物流几何');
    if (!intent.fluid && from?.entry.group<0 && to?.entry.group<0 && points.length===2 && pieces.some(s=>hitsPole(s,space)))
      fail('地面直带穿过电杆');
    // 孔把一根直通竖管分成多段；两端弯头和所有孔同轴时，没有水平主干占用航道。
    const changesHeight=s=>s.maxZ-s.minZ>0.1;
    const axes=legs.filter(changesHeight);
    const directPipe=intent.fluid && holes.length>0 && points.slice(1,-1).every(p=>
      Math.hypot(p.x-holes[0].position.x,p.y-holes[0].position.y)<0.1);
    if (space.lanes?.length && from && to && axes.length>=2 && !directPipe) {
      const checkLane=(layer,height)=>{
        if (!space.lanes[layer]?.some(z=>Math.abs(z-height)<0.1))
          fail(`第 ${layer} 层主干高度 ${height} cm 不在合法航道上`);
      };
      checkLane(from.entry.layer,axes[0].maxZ);
      checkLane(to.entry.layer,axes.at(-1).maxZ);
      // 连续变高的样条（含弯头、泵和穿孔）属于同一根竖轴。井内短带由 checkGeometry 逐根验证。
      const runs=[];
      for (let i=0;i<pieces.length;i++) if (changesHeight(pieces[i])) {
        if (runs.at(-1)?.end===i) runs.at(-1).end++;
        else runs.push({start:i,end:i+1});
      }
      const cross=from.entry.layer!==to.entry.layer;
      if (cross && (runs.length<3 || (intent.fluid && runs.length!==3))) fail('跨层航道竖轴异常');
      for (let j=1;j<runs.length;j++) {
        if (cross && j!==1 && j!==runs.length-1) continue;
        const layer=cross && j>1 ? to.entry.layer : from.entry.layer;
        for (let i=runs[j-1].end;i<runs[j].start;i++) checkLane(layer,pieces[i].maxZ);
      }
    }
    for (let i=2;i<legs.length;i++) for (let j=0;j<i-1;j++) {
      if (intersects(legs[i],legs[j],0.01)) fail('路径折返或自身交叉');
    }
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
        !(b.tiles && holes.some(h=>(h.before===s.actor || h.after===s.actor) &&
          b===space.floors.get(h.position.z) && s.minZ<s.maxZ &&
          Math.max(Math.abs(s.minX-h.position.x),Math.abs(s.maxX-h.position.x),
            Math.abs(s.minY-h.position.y),Math.abs(s.maxY-h.position.y))<0.1)) &&
        !(s.actor===first.instanceName && b===startBox) && !(s.actor===last.instanceName && b===endBox));
      if (box) fail(`侵入${box.instance ? '机器 '+box.instance : '楼板'}：${s.actor}`);
      const old=space.occupied.find(b=>clash(s,b) && !ends.some(p=>portContact(p,b,space)));
      if (old) fail(`侵入已有物流：${s.actor} / ${old.actor}`);
      markJoints(s,ends);
      const other=previous.find(b=>clash(s,b));
      if (other) fail(`与 ${other.item} 交叉或间距不足：${s.actor} / ${other.actor}`);
      s.item=intent.item;
    }
    previous.push(...pieces);
  }
  return routes.length;
}
