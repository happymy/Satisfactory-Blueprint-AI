import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { planRoutes, routeSpace } from '../../src/lib/layer-assign.js';
import { auditProduct, auditRoutes, auditSpace } from '../../src/lib/cross-audit.js';
import { addBelts, connect } from '../../src/lib/belt.js';
import { beltNets } from '../../src/lib/prune-empty-nets.js';
import { addPipes } from '../../src/lib/pipe.js';
import { buildLift } from '../../src/lib/lift.js';
import { connectionIssues } from '../../src/lib/ports.js';

const schema=JSON.parse(fs.readFileSync('src/data/schema.json','utf8'));
const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
const layout=h=>({layers:[{base:0,h}],machines:[]});
const p=(x,y,z=100)=>({x,y,z});
const port=(group,x,y,dx,dy=0,z=100)=>({
  host:{instanceName:`g${group}`,objects:[{instanceName:`g${group}.p`}]},name:'p',
  entry:{group,layer:0,objects:[]},pos:p(x,y,z),facing:p(dx,dy,0),
});

function check(requests,plans,map,old=[]) {
  let id=100;
  const serial=()=>++id, objects=[], added=[], intents=[];
  for (const {item,fluid,pump,from,to,points} of plans) {
    const end=t=>({entity:t.host,port:t.name});
    const opts={serial,links:[{from:end(from),to:end(to),item,pump,flow:1200,points}]};
    const result=fluid ? addPipes(schema,opts) : addBelts(schema,game,opts);
    assert.deepEqual(result.problems,[]);
    objects.push(...from.host.objects,...to.host.objects);
    added.push(...(fluid ? [...result.pipes,...result.pumps] : [...result.belts,...result.lifts]).flatMap(e=>e.objects));
    intents.push({item,fluid,fromGroup:from.entry.group,toGroup:to.entry.group,
      fromPort:from.host.objects[0].instanceName,toPort:to.host.objects[0].instanceName,points});
  }
  const audit=()=>{
    const {routes}=auditRoutes(requests,intents,objects,added);
    assert.equal(auditSpace(routes,routeSpace(map,game,old)),requests.length);
  };
  audit();
  return {objects,added,audit};
}

test('独立分合流器相向且同轴时用地面直带，遇到旧物流仍须绕开',()=>{
  const map=layout(1700);
  for (const blocked of [false,true]) {
    const req={item:'iron',fluid:false,from:[port(-1,100,0,1)],to:[port(-2,1500,0,-1)]};
    const old=blocked?[buildLift(schema,{level:6,bottom:p(800,0),top:p(800,0,500),serial:1}).objects[0]]:[];
    const plans=planRoutes([req],map,game,old);
    check([req],plans,map,old);
    if (blocked) assert.ok(plans[0].points.some(pt=>pt.z>500));
    else assert.deepEqual(plans[0].points,[p(100,0),p(1500,0)]);
  }
});

test('独立接头之间的地面直带必须避开电杆，回读也拒绝穿杆',()=>{
  const map=layout(1700),from=port(-1,100,0,1),to=port(-2,1500,0,-1);
  const req={item:'iron',fluid:false,from:[from],to:[to]};
  const old=[{typePath:'Build_PowerPoleMk3_C',transform:{translation:p(800,0,0)}}];
  const plans=planRoutes([req],map,game,old);
  assert.ok(plans[0].points.some(pt=>pt.z>100));
  check([req],structuredClone(plans),map,old);
  assert.throws(()=>check([req],[{...req,from,to,points:[from.pos,to.pos]}],map,old),/电杆/);
});

test('最东输出挡住唯一输入时释放预占，改用同一总线的备用输出',()=>{
  const first=port(1,0,0,1), next=port(2,-800,800,1), to=port(3,200,-200,0,1);
  const req={item:'iron',fluid:false,from:[first,next],to:[to]};
  const plans=planRoutes([req],layout(1300),game,[]);
  assert.equal(plans[0].from,next);
  assert.equal(plans[0].to,to);
  check([req],plans,layout(1300));
  assert.throws(()=>planRoutes([{...req,from:[first]}],layout(1300),game,[]),/iron.*引出/);
});

test('先布的分支须改用备用口，给后续唯一输入留出引线',()=>{
  const spare=port(2,-1600,0,0,1), input=port(4,100,-100,1);
  const requests=[
    {item:'iron',fluid:false,from:[port(1,0,0,0,1),spare],to:[port(3,-1600,2400,0,-1)]},
    {item:'iron',fluid:false,from:[port(5,2400,-100,-1)],to:[input]},
  ];
  const plans=planRoutes(requests,layout(1300),game,[]);
  assert.equal(plans[0].from,spare);
  assert.equal(plans[1].to,input);
  check(requests,plans,layout(1300));
});

test('单层航道两端只能沿反向开口离开竖轴时，能绕过两排障碍',()=>{
  const req={item:'iron',fluid:false,from:[port(1,-200,0,1)],to:[port(2,2600,0,-1)]};
  const old=[];
  for(const [x,dir] of [[0,1],[2400,-1]]) {
    for(const [dx,dy,z] of [[200*dir,0,100],[200,0,500],[-200,0,500],[0,200,100],[0,-200,100],[0,-200*dir,500]]) {
      old.push(buildLift(schema,{level:6,bottom:p(x+dx,dy,z),top:p(x+dx,dy,z+400),serial:old.length+1}).objects[0]);
    }
  }
  const plans=planRoutes([req],layout(1300),game,old);
  check([req],plans,layout(1300),old);
});

test('单层唯一航道两端的首选竖轴各被四面包围，必须同时延长两端引线',()=>{
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,2400,0,-1)]};
  let id=0;
  const old=[200,2200].flatMap(x=>[[200,0],[-200,0],[0,200],[0,-200]].map(([dx,dy])=>
    buildLift(schema,{level:6,bottom:p(x+dx,dy,500),top:p(x+dx,dy,900),serial:++id}).objects[0]));
  const plans=planRoutes([req],layout(900),game,old);
  const {points}=plans[0];
  assert.deepEqual([points[1].x,points.at(-2).x],[600,1800]);
  check([req],plans,layout(900),old);
});

test('跨层唯一航道两端首选竖轴同时受阻，必须同时延长两端引线',()=>{
  const map={layers:[0,2400].map(base=>({base,h:900})),machines:[]};
  const to=port(2,2400,0,-1,0,2500);
  to.entry.layer=1;
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to:[to]};
  let id=0;
  const old=[200,2200].flatMap((x,i)=>{
    const lift=(x,y,z)=>buildLift(schema,{level:6,bottom:p(x,y,z+2400*i),top:p(x,y,z+400+2400*i),serial:++id}).objects[0];
    const dir=i?-1:1;
    return [lift(x-200,0,500),lift(x+200,0,500),lift(x,200,100),lift(x,-200,100),
      lift(x+400*dir,200,100),lift(x+400*dir,-200,100),lift(x+600*dir,0,100)];
  });
  const plans=planRoutes([req],map,game,old);
  const axes=plans[0].points.filter((v,i,pts)=>i && v.z!==pts[i-1].z);
  assert.ok(axes[0].x>200 && axes.at(-1).x<2200);
  check([req],plans,map,old);
});

test('跨层单端延长引线仍能找到双端组合预算外的安全出口',()=>{
  const map={layers:[0,2400].map(base=>({base,h:900})),machines:[]};
  const old=[];
  const block=(x,y,z)=>old.push(buildLift(schema,{level:6,bottom:p(x,y,z),top:p(x,y,z+400),serial:old.length+1}).objects[0]);
  block(400,0,100);
  for (const y of [-200,200]) block(200,y,100);
  const to=[0,1200].map((y,i)=>{
    const input=port(i+2,0,y,1,0,2500);
    input.entry.layer=1;
    for (let x=0;x<=3600;x+=400) block(x,y,2900);
    for (let x=200;x<3600;x+=400) for (const dy of [-200,200]) block(x,y+dy,2500);
    return input;
  });
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to};
  const plans=planRoutes([req],map,game,old);
  assert.ok(plans[0].points.at(-2).x>=3800);
  check([req],plans,map,old);
});

for (const blocked of [0,8]) test(`单端重试优先延长最西输入的引线，尾部有 ${blocked} 个受阻口`,()=>{
  const req={item:'iron',fluid:false,from:[port(1,3200,0,-1)],to:[port(2,0,0,1),port(3,100,1200,1)]};
  const old=[[0,0],[400,0],[800,0],[200,200],[200,-200],[600,200],[600,-200]].map(([x,y],i)=>
    buildLift(schema,{level:6,bottom:p(x,y,500),top:p(x,y,900),serial:i+1}).objects[0]);
  for (let i=0;i<blocked;i++) {
    const y=2400+i*1200;
    req.to.push(port(i+4,200,y,1));
    old.push(buildLift(schema,{level:6,bottom:p(400,y),top:p(400,y,500),serial:old.length+1}).objects[0]);
  }
  const plans=planRoutes([req],layout(900),game,old);
  assert.equal(plans[0].to,req.to[0]);
  assert.equal(plans[0].points.at(-2).x,1000);
  check([req],plans,layout(900),old);
});

for (const spare of [9,1]) test(`两端都要换口时，第 ${spare+1} 个口可延长引线，其余受阻口不占用搜索名额`,()=>{
  const old=[];
  let id=0;
  function ports(x,dx) {
    const block=(x,y,z)=>old.push(buildLift(schema,{level:6,bottom:p(x,y,z),top:p(x,y,z+400),serial:++id}).objects[0]);
    return Array.from({length:10},(_,i)=>{
      const y=i*1200, q=x+200*dx;
      if (i!==0 && i!==spare) block(q,y,100);
      else {
        block(x,y,500);
        const z=i===0 ? 100 : 500;
        block(q+200*dx,y,z);
        block(q,y-200,z);
        block(q,y+200,z);
      }
      return port(++id,x,y,dx);
    });
  }
  const req={item:'iron',fluid:false,from:ports(0,1),to:ports(2400,-1)};
  const plans=planRoutes([req],layout(900),game,old);
  assert.equal(plans[0].from,req.from[spare]);
  assert.equal(plans[0].to,req.to[spare]);
  assert.deepEqual([plans[0].points[1].x,plans[0].points.at(-2).x],[600,1800]);
  check([req],plans,layout(900),old);
});

test('低处管道的预占不封死上方传送带，正交主干按实际高度错开',()=>{
  const requests=[
    {item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]},
    {item:'water',fluid:true,from:[port(3,1800,-200,0,1)],to:[port(4,1800,2000,0,-1)]},
  ];
  const plans=planRoutes(requests,layout(1300),game,[]);
  assert.deepEqual(plans.map(r=>[r.item,r.points[2].z,r.points.length]),[['iron',900,6],['water',500,6]]);
  check(requests,plans,layout(1300));
});

test('低航道被围，高航道可走但新增竖轴会穿过先布的带子，管道须换轴',()=>{
  const requests=[
    {item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]},
    {item:'water',fluid:true,from:[port(3,1800,-200,0,1)],to:[port(4,1800,2000,0,-1)]},
  ];
  let id=0;
  const old=[[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dy])=>{
    const points=[200,300].map(d=>p(1800+dx*d,dy*d,500));
    return addPipes(schema,{serial:()=>++id,links:[{item:'water',points}]}).pipes[0].objects[0];
  });
  old.push(buildLift(schema,{level:6,bottom:p(200,0,1300),top:p(200,0,1700),serial:++id}).objects[0]);
  const plans=planRoutes(requests,layout(1700),game,old);
  assert.equal(plans[0].points[2].z,900);
  assert.ok(plans[1].points[1].y>0);
  assert.equal(plans[1].points[2].z,500);
  check(requests,plans,layout(1700),old);
});

test('同层带子首尾升降机高度合法，中间绕道侵占非航道高度时回读拒绝',()=>{
  const from=port(1,0,0,1), to=port(2,3200,0,-1);
  const req={item:'iron',fluid:false,from:[from],to:[to]};
  const points=[from.pos,p(200,0),p(200,0,1300),p(1000,0,1300),p(1000,0,800),
    p(2200,0,800),p(2200,0,1300),p(3000,0,1300),p(3000,0),to.pos];
  assert.throws(()=>check([req],[{...req,from,to,points}],layout(1700)),/iron.*航道/);
});

for (const fluid of [false,true]) test(`长${fluid?'管':'带'}切段后，直段偏离航道但未超接缝容差也须拒绝`,()=>{
  const req={item:fluid?'water':'iron',fluid,from:[port(1,0,0,1)],to:[port(2,20400,0,-1)]};
  const map=layout(1300);
  const {added,audit}=check([req],planRoutes([req],map,game,[]),map);
  const mid=added.find(o=>o.properties?.mSplineData && o.transform.translation.x>5000 && o.transform.translation.x<15000);
  mid.transform.translation.z+=4;
  assert.throws(audit,/航道/);
});

for (const fluid of [false,true]) for (const layer of [0,1]) test(`跨层长${fluid?'管':'带'}第 ${layer} 层切件偏移 4 cm 时拒绝`,()=>{
  const map={layers:[0,2400].map(base=>({base,h:900})),machines:[]};
  const from=port(1,0,0,1), to=port(2,40800,0,-1,0,2500);
  to.entry.layer=1;
  const req={item:fluid?'water':'iron',fluid,from:[from],to:[to]};
  const points=[from.pos,p(200,0),p(200,0,500),p(20400,0,500),p(20400,0,2900),p(40600,0,2900),p(40600,0,2500),to.pos];
  const {added,audit}=check([req],[{...req,from,to,points}],map);
  const mid=added.find(o=>o.properties?.mSplineData && Math.abs(o.transform.translation.x-(10200+20400*layer))<5000);
  assert.ok(mid);
  mid.transform.translation.z+=4;
  assert.throws(audit,/航道/);
});

test('两端只能从不同航道进出时，在同层用合法升降机换道',()=>{
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]};
  const map=layout(1300),space=routeSpace(map,game,[]);
  // 两侧竖轴各有三面贴墙；左侧只能向右走低档，右侧只能向左走高档。
  for (const [x,dir,z] of [[200,1,900],[3400,-1,500]]) {
    for (const [dx,dy,lo,hi] of [[-200*dir,0,500,900],[0,200,100,900],[0,-200,100,900],
      [200*dir,0,100,100],[200*dir,0,z,z]]) {
      space.occupied.push({minX:x+dx,maxX:x+dx,minY:dy,maxY:dy,minZ:lo,maxZ:hi});
    }
  }
  const plans=planRoutes([req],map,game,[],space);
  assert.deepEqual([...new Set(plans[0].points.map(t=>t.z))],[100,500,900]);
  check([req],plans,map);
});

test('换道时避开横贯中间高度的长带，不能只看升降机两端',()=>{
  const map=layout(1700),space=routeSpace(map,game,[]);
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]};
  const wall=(x,y,z,endX=x,endZ=z)=>space.occupied.push({minX:x,maxX:endX,minY:y,maxY:y,minZ:z,maxZ:endZ});
  wall(200,0,900,3200);
  wall(3200,0,500);
  for (const [x,dir] of [[200,1],[3400,-1]]) {
    wall(x-200*dir,0,500,x-200*dir,1300);
    for (const y of [-200,200]) wall(x,y,100,x,1300);
    wall(x+200*dir,0,100);
  }
  const plans=planRoutes([req],map,game,[],space);
  check([req],plans,map);
  assert.ok(plans[0].points.some(t=>Math.abs(t.y)>=200));
});

for (const fluid of [false,true]) test(`不同物料的${fluid?'管道':'传送带'}交换出口归属，端口仍互指也须拒绝`,()=>{
  const requests=(fluid?['water','fuel']:['iron','coal']).map((item,i)=>({
    item,fluid,from:[port(2*i,0,i*2500,1)],to:[port(2*i+1,3600,i*2500,-1)],
  }));
  const map=layout(1300);
  const {objects,added,audit}=check(requests,planRoutes(requests,map,game,[]),map);
  const outlets=requests.map((_,i)=>{
    const actor=added.find(o=>o.properties?.mSplineData && o.transform.translation.y===i*2500);
    return added.find(c=>c.parentEntityName===actor.instanceName && c.instanceName.endsWith('1'));
  });
  const [a,b]=outlets;
  [a.parentEntityName,b.parentEntityName]=[b.parentEntityName,a.parentEntityName];
  assert.deepEqual(connectionIssues([...objects,...added]),[]);
  assert.throws(audit,/混接|归属/);
});

for (const [kind,fluid,prefix] of [
  ['ConveyorBelt',false,'ConveyorAny'],['ConveyorLift',false,'ConveyorAny'],
  ['PipelineMK2',true,'PipelineConnection'],['PipelinePump',true,'Connection'],
]) test(`${kind} 两端互指但物流组件类型错误时拒绝`,()=>{
  const req={item:fluid?'water':'iron',fluid,pump:kind==='PipelinePump',from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]};
  const map=layout(1300);
  const {added,audit}=check([req],planRoutes([req],map,game,[]),map);
  const actor=added.find(o=>o.transform && o.typePath.includes(`Build_${kind}`));
  for (const end of [0,1]) {
    const component=added.find(o=>o.instanceName===`${actor.instanceName}.${prefix}${end}`);
    const original=component.typePath;
    component.typePath=fluid?'/Script/FactoryGame.FGFactoryConnectionComponent':'/Script/FactoryGame.FGPipeConnectionComponent';
    assert.throws(audit,/组件类型/);
    component.typePath=original;
  }
});

test('物流组件的父对象正确，但实体未登记该出口时拒绝',()=>{
  const req={item:'iron',fluid:false,from:[port(1,0,0,1)],to:[port(2,3600,0,-1)]};
  const map=layout(1300);
  const {added,audit}=check([req],planRoutes([req],map,game,[]),map);
  const actor=added.find(o=>o.properties?.mSplineData);
  actor.components=actor.components.filter(c=>!c.pathName.endsWith('.ConveyorAny1'));
  assert.throws(audit,/归属|登记/);
});

test('两条主干各自贯通，额外互指的物流口将铁和煤串成一网时拒绝',()=>{
  const requests=['iron','coal'].map((item,i)=>({
    item,fluid:false,from:[port(2*i,0,i*2500,1)],to:[port(2*i+1,3600,i*2500,-1)],
  }));
  const map=layout(1300);
  const {objects,added,audit}=check(requests,planRoutes(requests,map,game,[]),map);
  assert.equal(beltNets(added).length,2);
  const [a,b]=['Output1','Input1'].map((name,i)=>{
    const actor=added.find(o=>o.properties?.mSplineData && o.transform.translation.y===i*2500);
    const extra=structuredClone(added.find(c=>c.parentEntityName===actor.instanceName));
    extra.instanceName=`${actor.instanceName}.${name}`;
    delete extra.properties.mConnectedComponent;
    actor.components.push({...actor.components[0],pathName:extra.instanceName});
    added.push(extra);
    return {instanceName:actor.instanceName,objects:[actor,extra]};
  });
  connect(schema,a,'Output1',b,'Input1');
  assert.deepEqual(connectionIssues([...objects,...added]),[]);
  assert.equal(beltNets(added).length,1);
  assert.throws(audit,/混接|清单外物流/);
});

test('跨组成品不能删掉原有组内物流的组件登记',()=>{
  const wired=buildLift(schema,{level:6,bottom:p(0,0),top:p(0,0,500),serial:1}).objects;
  const finished=structuredClone(wired);
  finished[0].components.pop();
  assert.throws(()=>auditProduct([],[],wired,finished),/原对象改变|组件/);
});
