import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { addBelts, connect } from '../src/lib/belt.js';
import { findGroupLinks } from '../scripts/gen-wire.mjs';
import * as ports from '../src/lib/ports.js';
import { addPipes, pipePath, splineMinRadius } from '../src/lib/pipe.js';
import { assignLayers, segCross } from '../src/lib/layer-assign.js';
import * as routing from '../src/lib/layer-assign.js';
import { buildMaterialFlow, primaryLinks } from '../src/lib/material-flow.js';
import { blockPorts, crossRequests } from '../src/lib/routing-ports.js';
import { loadTemplate, turner } from '../src/lib/template-block.js';
import { findEmptyNetActors } from '../src/lib/prune-empty-nets.js';
import * as power from '../src/lib/power.js';
import { cloneSample } from '../src/lib/blueprint.js';
import { buildPump } from '../src/lib/pipe.js';
import { buildLift } from '../src/lib/lift.js';
import * as lifts from '../src/lib/lift.js';
import * as cross from '../src/lib/cross-audit.js';
import { v46SplineIssue } from '../src/lib/version-normalize.js';

const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const entity = (name) => ({ instanceName: name, objects: [{ instanceName: `${name}.p` }] });
const p = (x, y, z = 0) => ({x, y, z});

const ironCsv = `export
Item,Items,Recipe,Machine
iron-ore,30,iron-ore,miner-mk3
iron-ingot,65,iron-ingot-pure,refinery`;
const ironBlock = {item:'iron-ingot',slug:'refinery',group:0,objects:['machine']};

test('CSV 工段与布局双向核对，原矿免建，同一工段允许拆块', () => {
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const check = entries => buildMaterialFlow(ironCsv,game,entries).problems;
  assert.deepEqual(check([ironBlock,{...ironBlock,group:1}]),[]);
  assert.ok(check([ironBlock,{item:'iron-plate',group:2}]).some(s=>s.includes('iron-plate')));
  assert.ok(check([]).some(s=>s.includes('iron-ingot')));
  assert.ok(check([{...ironBlock,slug:'smelter'}]).some(s=>s.includes('smelter')));
});

test('同产品同机型也要核对每块机器的实际配方，缺失和不符都拒绝', () => {
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const machine = recipe => ({instanceName:'machine',typePath:game.machines.refinery.buildPath,properties:{mCurrentRecipe:{value:{pathName:game.recipes[recipe].path}}}});
  const check = objects => buildMaterialFlow(ironCsv,game,[ironBlock],objects).problems;
  assert.deepEqual(check([machine('iron-ingot-pure')]),[]);
  assert.ok(check([machine('copper-ingot-pure')]).some(s=>s.includes('iron-ingot')));
  assert.ok(check([]).some(s=>s.includes('iron-ingot')));
});

test('模板先列管道时仍能找到机器，且逐台核对同块配方', () => {
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const pipe = {instanceName:'pipe',typePath:'Build_PipelineMK2_C',transform:{}};
  const machine = (instanceName,recipe) => ({instanceName,typePath:game.machines.refinery.buildPath,transform:{},
    properties:{mCurrentRecipe:{value:{pathName:game.recipes[recipe].path}}}});
  const first = machine('first','iron-ingot-pure');
  first.properties.mPendingPotential={value:2.5};
  const second = machine('second','iron-ingot-pure');
  const csv = ironCsv.replace(',65,',',227.5,');
  const check = objects => buildMaterialFlow(csv,game,[{...ironBlock,objects:objects.map(o=>o.instanceName)}],objects).problems;
  assert.deepEqual(check([pipe,first,second]),[]);
  assert.ok(check([first,machine('second','copper-ingot-pure')]).some(s=>s.includes('iron-ingot')));
  assert.ok(check([pipe]).length);
});

test('无配方裸机工段不因缺少 mCurrentRecipe 被误判', () => {
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const csv = 'export\nItem,Items,Recipe,Machine\nuranium-waste,10,uranium-waste,nuclear-power-plant';
  const entry = {item:'uranium-waste',slug:'nuclear-power-plant',objects:['nuclear']};
  const check = objects => buildMaterialFlow(csv,game,[entry],objects).problems.some(s=>s.startsWith('uranium-waste:'));
  assert.equal(check([{instanceName:'nuclear',typePath:game.machines[entry.slug].buildPath,transform:{}}]),false);
  assert.equal(check([{instanceName:'nuclear',typePath:game.machines.refinery.buildPath,transform:{}}]),true);
  assert.equal(check([]),true);
});

test('成品用已接通的备用口回读，拒绝丢失原件和改动组内互指', () => {
  const [a,b,c,d] = ['a','b','c','d'].map(entity);
  connect(schema,c,'p',d,'p');
  const original = [a,b,c,d].flatMap(e=>e.objects);
  const wired = structuredClone(original);
  const from = {host:a,name:'p',pos:p(0,0),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to = {host:b,name:'p',pos:p(600,0),facing:p(-1,0),entry:{group:2,layer:0,objects:[]}};
  const req = {item:'water',fluid:true,from:[{...from,name:'blocked'},from],to:[to]};
  const points = [from.pos,to.pos];
  const intent = {item:'water',fluid:true,fromPort:'a.p',toPort:'b.p',fromGroup:1,toGroup:2,points};
  const {pipes} = addPipes(schema,{serial:()=>1,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,item:'water'}]});
  const finished = [...original,...pipes[0].objects];
  const audit = (objects=finished,link=intent)=>cross.auditProduct([req],[link],wired,objects);
  assert.equal(audit().checked,1);
  assert.throws(()=>audit(finished,{...intent,fluid:false}),/物料/);
  assert.throws(()=>audit(finished,{...intent,fromPort:'missing.p'}),/端口/);
  assert.throws(()=>audit(finished,{...intent,fromGroup:2}),/端口|自环/);
  assert.throws(()=>audit(finished.filter(o=>o.instanceName!=='c.p')),/缺失/);
  for (const e of [c,d]) delete e.objects[0].properties.mConnectedComponent;
  assert.throws(()=>audit(),/组内/);
});

test('下行升降机出口相对主体旋转，合成后朝实际出带方向', () => {
  const lift=buildLift(schema,{level:6,bottom:p(0,0,4000),top:p(0,0),serial:1,yaw:180,topYaw:90});
  const actor=lift.objects[0];
  const local=ports.rotQ(actor.properties.mTopTransform.value.properties.Rotation.value,p(1,0));
  assert.ok(ports.rotQ(actor.transform.rotation,local).y>0.999);
});

test('普通升降机上下行只允许 4～48 米整米高度，非法段不留半条链', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  for (const sign of [1,-1]) {
    const lift=h=>buildLift(schema,{level:6,bottom:p(0,0),top:p(0,0,sign*h),serial:1});
    for (const h of [400,4800]) assert.equal(lift(h).ports.out.pos.z,sign*h);
    for (const h of [0,300,450,4900,12100]) assert.throws(()=>lift(h),/高度/);
    const a=entity('start'), b=entity('end');
    const points=[p(0,0),p(600,0),p(600,0,sign*4900),p(1200,0,sign*4900)];
    const result=addBelts(schema,game,{serial:()=>1,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,flow:1200}]});
    assert.match(result.problems.join(''),/高度/);
    assert.deepEqual([...result.belts,...result.lifts],[]);
    assert.equal(a.objects[0].properties,undefined);
  }
});

test('成品实际链路必须到达目标，拒绝假清单和管段错位', () => {
  let n=0;
  const a=entity('a'),b=entity('b');
  const from={host:a,name:'p',pos:p(0,0),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to={host:b,name:'p',pos:p(600,600),facing:p(0,-1),entry:{group:2,layer:0,objects:[]}};
  const req={item:'water',from:[from],to:[to],fluid:true,pump:false};
  const points=[from.pos,p(600,0),to.pos];
  const intent={item:'water',fluid:true,fromPort:'a.p',toPort:'b.p',fromGroup:1,toGroup:2,fromLayer:0,toLayer:0,sameLayer:true,points};
  const {pipes}=addPipes(schema,{serial:()=>++n,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,item:'water'}]});
  const added=pipes.flatMap(e=>e.objects), objects=[...a.objects,...b.objects];
  const audit = list=>cross.auditRoutes([req],list,objects,added,{boxes:[],lanes:[[600]]});
  assert.throws(()=>audit([]),/缺|数量/);
  assert.throws(()=>audit([{...intent,toPort:'wrong'}]),/端口/);
  assert.equal(audit([intent]).checked,1);
  const {mSplineData,mSnappedPassthroughs}=added[0].properties;
  const size=mSplineData.structTag.binarySize;
  mSplineData.structTag.binarySize=588;
  assert.throws(()=>audit([intent]),/样条字节/);
  mSplineData.structTag.binarySize=size;
  mSnappedPassthroughs.values.push({levelName:'',pathName:''});
  assert.throws(()=>audit([intent]),/穿孔槽/);
  mSnappedPassthroughs.values.pop();
  mSnappedPassthroughs.values[0].levelName='Persistent_Level';
  assert.throws(()=>audit([intent]),/穿孔槽/);
  mSnappedPassthroughs.values[0].levelName='';
  const bend = added[0].properties.mSplineData.values[1].properties.LeaveTangent;
  const good = bend.value;
  bend.value=p(20,0);
  assert.throws(()=>audit([intent]),/切线|半径/);
  bend.value=good;
  assert.throws(()=>audit([{...intent,points:[from.pos,p(0,600),to.pos]}]),/走向|路径/);
  added[0].transform.translation.x+=50;
  assert.throws(()=>audit([intent]),/错位/);
  added[0].transform.translation.x-=50;
  delete a.objects[0].properties.mConnectedComponent;
  assert.throws(()=>audit([intent]),/断开|互指/);
});

test('默认生成和审计采用 test-p 小弯，清单无法放宽跨度或切线', () => {
  const a=entity('a'), b=entity('b');
  const from={host:a,name:'p',pos:p(0,0),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to={host:b,name:'p',pos:p(600,800,1800),facing:p(0,-1),entry:{group:2,layer:1,objects:[]}};
  const points=[from.pos,p(600,0),p(600,0,1800),to.pos];
  const sampleBend={horizontal:300,vertical:300,tangent:495,minRadius:0};
  const req={item:'water',fluid:true,from:[from],to:[to]};
  const intent={item:'water',fluid:true,fromPort:'a.p',toPort:'b.p',fromGroup:1,toGroup:2,points,sampleBend};
  const {pipes}=addPipes(schema,{serial:()=>1,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,item:'water'}]});
  const added=pipes[0].objects;
  const audit=()=>cross.auditRoutes([req],[intent],[...a.objects,...b.objects],added);
  const [,h1,v1,v2,h2]=added[0].properties.mSplineData.values.map(n=>n.properties);
  assert.equal(audit().checked,1);
  assert.deepEqual([h1.Location.value.x,v1.Location.value.z,v2.Location.value.z,h2.Location.value.y].map(v=>+v.toFixed(6)),
    [501.581904,99.987483,1700.012517,98.418096]);
  h1.Location.value.x-=0.15;
  assert.throws(audit,/跨度|半径/);
  h1.Location.value.x+=0.15;
  h1.LeaveTangent.value.x=164;
  assert.throws(audit,/切线|半径/);
  h1.LeaveTangent.value.x=v1.ArriveTangent.value.z=495;
  h1.Location.value.x=v1.Location.value.z=300;
  assert.throws(audit,/跨度|半径/);
});

test('经过泵切成多段的管道仍必须实际到达目标', () => {
  let n = 0;
  const a = entity('pipe-a'), b = entity('pipe-b');
  const from = {host:a,name:'p',pos:p(0,0),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to = {host:b,name:'p',pos:p(600,800,1800),facing:p(0,-1),entry:{group:2,layer:0,objects:[]}};
  const points = [from.pos,p(600,0),p(600,0,1800),to.pos];
  const req = {item:'water',from:[from],to:[to],fluid:true,pump:true};
  const intent = {item:'water',fluid:true,fromPort:'pipe-a.p',toPort:'pipe-b.p',fromGroup:1,toGroup:2,points};
  const result = addPipes(schema,{serial:()=>++n,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,item:'water',pump:true}]});
  assert.equal(result.problems.length,0);
  assert.equal(result.pumps.length,1);
  assert.ok(result.pipes.length > 1);
  const audit=()=>cross.auditRoutes([req],[intent],[...a.objects,...b.objects],result.pipes.flatMap(e=>e.objects).concat(result.pumps.flatMap(e=>e.objects)));
  assert.equal(audit().checked,1);
  result.pumps[0].objects[0].transform.translation.z+=100;
  assert.throws(audit,/接缝|错位/);
});

test('传送带经过升降机后仍必须实际到达目标', () => {
  let n = 0;
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const a = entity('belt-a'), b = entity('belt-b');
  const from = {host:a,name:'p',pos:p(0,0,400),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to = {host:b,name:'p',pos:p(600,800,4400),facing:p(0,-1),entry:{group:2,layer:1,objects:[]}};
  const points = [from.pos,p(600,0,400),p(600,0,4400),to.pos];
  const req = {item:'iron-ore',from:[from],to:[to],fluid:false,pump:false};
  const intent = {item:'iron-ore',fluid:false,fromPort:'belt-a.p',toPort:'belt-b.p',fromGroup:1,toGroup:2,points};
  const result = addBelts(schema,game,{serial:()=>++n,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,flow:1200}]});
  assert.equal(result.problems.length,0);
  assert.equal(result.lifts.length,1);
  assert.ok(result.belts.length > 1);
  const audit=()=>cross.auditRoutes([req],[intent],[...a.objects,...b.objects],result.belts.flatMap(e=>e.objects).concat(result.lifts.flatMap(e=>e.objects)));
  assert.equal(audit().checked,1);
  const top=result.lifts[0].objects[0].properties.mTopTransform.value.properties;
  for (const h of [300,4550,4900]) {
    top.Translation.value.z=h;
    assert.throws(audit,/升降机高度/);
  }
  top.Translation.value.z=4000;
  top.Translation.value.z-=100;
  assert.throws(audit,/接缝|错位/);
  top.Translation.value.z+=100;
  top.Rotation.value={x:0,y:0,z:0,w:1};
  assert.throws(audit,/朝向|切线/);
});

test('两条链不能借用彼此的物流样条端点', () => {
  let n = 0;
  const [a,b,c,d] = ['chain-a','chain-b','chain-c','chain-d'].map(entity);
  const endpoints = [
    ['chain-a',a,'chain-b',b,p(0,0),p(600,0),1,2],
    ['chain-c',c,'chain-d',d,p(0,2000),p(600,2000),3,4],
  ].map(([an,fromHost,bn,toHost,start,end,fromGroup,toGroup]) => {
    const from = {host:fromHost,name:'p',pos:start,facing:p(1,0),entry:{group:fromGroup,layer:0,objects:[]}};
    const to = {host:toHost,name:'p',pos:end,facing:p(-1,0),entry:{group:toGroup,layer:0,objects:[]}};
    return {from,to,points:[start,end],item:'iron',fromGroup,toGroup,
      intent:{item:'iron',fluid:false,fromPort:`${an}.p`,toPort:`${bn}.p`,fromGroup,toGroup}};
  });
  const result = addBelts(schema,JSON.parse(fs.readFileSync('src/data/game.json','utf8')),{serial:()=>++n,links:endpoints.map(({from,to,points}) => ({from:{entity:from.host,port:from.name},to:{entity:to.host,port:to.name},points,flow:1200}))});
  const requests = endpoints.map(({from,to,item}) => ({item,from:[from],to:[to],fluid:false,pump:false}));
  const intents = endpoints.map((x,i) => ({...x.intent,points:endpoints[1-i].points}));
  assert.throws(() => cross.auditRoutes(requests,intents,[a.objects,b.objects,c.objects,d.objects].flat(),result.belts.flatMap(e=>e.objects)),/样条端点/);
});

test('伪造物料、错误物流器件和缺线必须被审计拒绝', () => {
  let n = 0;
  const a = entity('bad-a'), b = entity('bad-b');
  const from = {host:a,name:'p',pos:p(0,0),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to = {host:b,name:'p',pos:p(600,0),facing:p(-1,0),entry:{group:2,layer:0,objects:[]}};
  const points = [from.pos,to.pos];
  const req = {item:'iron',from:[from],to:[to],fluid:false,pump:false};
  const intent = {item:'iron',fluid:false,fromPort:'bad-a.p',toPort:'bad-b.p',fromGroup:1,toGroup:2,points};
  const result = addBelts(schema,JSON.parse(fs.readFileSync('src/data/game.json','utf8')),{serial:()=>++n,links:[{from:{entity:a,port:'p'},to:{entity:b,port:'p'},points,flow:1200}]});
  const objects = [...a.objects,...b.objects];
  const added = result.belts.flatMap(e=>e.objects);
  assert.throws(() => cross.auditRoutes([{...req,item:'fake-item'}],[intent],objects,added),/端口或物料/);
  assert.throws(() => cross.auditRoutes([req],[intent],objects,[]),/断开/);
  added.find(o=>/Build_ConveyorBelt/.test(o.typePath ?? '')).typePath = '/Game/Fake/Build_Fake.Build_Fake_C';
  assert.throws(() => cross.auditRoutes([req],[intent],objects,added),/断开/);
});

test('副产泵就近接同层电杆，双向登记电线，缺杆时报错', () => {
  const pump=buildPump(schema,{position:p(0,0,1000),serial:1,item:'water'});
  const pole=cloneSample(schema.buildings[power.POLE_PATH],{position:p(1000,0),serial:2});
  const comp=pole.objects.find(o=>o.instanceName.endsWith('.PowerConnection'));
  comp.properties.mWires.values=[];
  const layers=[{base:0,h:4000}];
  assert.throws(()=>power.powerPumps(schema,[pump],[],layers,()=>3),/电杆/);
  const [wire]=power.powerPumps(schema,[pump],pole.objects,layers,()=>3);
  for(const c of [comp,pump.objects.find(o=>o.instanceName.endsWith('.PowerInput'))])
    assert.equal(c.properties.mWires.values[0].pathName,wire.instanceName);
  const audit=()=>power.auditPower([...pump.objects,...pole.objects,wire],layers);
  assert.equal(audit().pumps,1);
  const old=wire.specialProperties.target.pathName;
  wire.specialProperties.target.pathName='missing';
  assert.throws(audit,/电线|供电/);
  wire.specialProperties.target.pathName=old;
  const input=pump.objects.find(o=>o.instanceName.endsWith('.PowerInput'));
  input.parentEntityName=pole.instanceName;
  assert.throws(audit,/电线|供电/);
  input.parentEntityName=pump.instanceName;
  comp.properties.mWires.values=[];
  assert.throws(audit,/电线|登记/);
});

test('同层两根孤立电杆不能冒充已联网', () => {
  const poles=[0,1].map(serial=>cloneSample(schema.buildings[power.POLE_PATH],{position:p(500*serial,0),serial}));
  for(const pole of poles) pole.objects.find(o=>o.instanceName.endsWith('.PowerConnection')).properties.mWires.values=[];
  assert.throws(()=>power.auditPower(poles.flatMap(e=>e.objects),[{base:0,h:4000}]),/连通/);
});

function encoderTemplate() {
  const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const tpl = loadTemplate('blueprints/satble test2','量子编码站 A.sbp','Build_QuantumEncoder_C',new Map());
  const host = tpl.objects.find(o=>o.typePath.endsWith('.Build_QuantumEncoder_C'));
  host.properties.mCurrentRecipe={value:{pathName:game.recipes['ficsonium-fuel-rod'].path}};
  const entry={layer:0,objects:tpl.objects.map(o=>o.instanceName),bounds:tpl};
  const ps=blockPorts(entry,new Map(tpl.objects.map(o=>[o.instanceName,o])),game);
  const layout={layers:[{base:0,h:5600}],machines:[{instance:host.instanceName,slug:'quantum-encoder',layer:0}]};
  return {game,objects:tpl.objects,layout,ps};
}

test('量子编码站从 Input1 起算，镄和另外两种固体各有独立入口', () => {
  const {ps}=encoderTemplate();
  assert.deepEqual(ps.filter(p=>p.bus==='in'&&p.dir==='in'&&!p.fluid).map(p=>p.material).sort(),
    ['electromagnetic-control-rod','ficsite-trigon','ficsonium']);
  assert.deepEqual([...new Set(ps.filter(p=>p.fluid).map(p=>p.material))].sort(),
    ['dark-matter-residue','excited-photonic-matter']);
});

function checkMixedInputs(game,objects,from,to) {
  const audit=()=>crossRequests(new Map(),[from.entry],objects,game,true);
  assert.deepEqual(audit(),[]);
  connect(schema,{...from.host,objects},from.name,{...to.host,objects},to.name);
  assert.deepEqual(ports.connectionIssues(objects),[]);
  assert.throws(audit,/混接/);
}

test('同一量子编码站的镄与电磁控制棒共用一条带时，即使互指正确也拒绝', () => {
  const {game,objects,ps}=encoderTemplate();
  checkMixedInputs(game,objects,ps.find(p=>p.material==='ficsonium'&&p.dir==='out'),
    ps.find(p=>p.material==='electromagnetic-control-rod'&&p.dir==='in'));
});

test('同一搅拌器的水与重油渣共用一张管网时，即使互指正确也拒绝', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const tpl=loadTemplate('blueprints/satble test2','7 搅拌器 C.sbp','Build_Blender_C',new Map());
  tpl.objects.find(o=>o.typePath.endsWith('.Build_Blender_C')).properties.mCurrentRecipe={value:{pathName:game.recipes['fuel-diluted'].path}};
  const byName=new Map(tpl.objects.map(o=>[o.instanceName,o]));
  const ps=blockPorts({layer:0,objects:[...byName.keys()],bounds:tpl},byName,game);
  checkMixedInputs(game,tpl.objects,ps.find(p=>p.material==='water'),ps.find(p=>p.material==='heavy-oil-residue'));
});

test('量子编码站三个入口同时布线：绕过模板竖管，升降机全在机外，成品不碰组内带', () => {
  const {game,objects,layout,ps}=encoderTemplate();
  let id=0;
  const build=points=>addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200}]});
  const bus=build([p(100,-2480,700),p(-1900,-2480,700)]);
  objects.push(...bus.belts[0].objects);
  const requests=['ficsonium','electromagnetic-control-rod','ficsite-trigon'].map((item,i)=>({
    item,fluid:false,from:[{entry:{layer:0,objects:[]},pos:p(4000+i*1000,-4500,100),facing:p(1,0)}],
    to:ps.filter(t=>t.bus==='in' && t.dir==='in' && t.material===item),
  }));
  const space=routing.routeSpace(layout,game,objects);
  const routes=routing.planRoutes(requests,layout,game,objects).map(({from,to,points},i)=>{
    const {belts,lifts,problems}=build(points);
    assert.deepEqual(problems,[]);
    assert.equal(lifts.length,2);
    for (const lift of lifts) {
      const [axis]=routing.transportSpans(lift.objects[0]);
      assert.ok(!routing.intersects(axis,space.boxes[0],50));
    }
    const actors=[belts[0],lifts[0],...belts.slice(1,-1),lifts[1],belts.at(-1)].map(e=>e.objects[0]);
    return {intent:requests[i],from,to,points,actors};
  });
  assert.equal(cross.auditSpace(routes,space),3);
  const bent=routes[2];
  const other={...space.boxes[0],instance:'neighbor'};
  assert.throws(()=>cross.auditSpace([bent],{...space,boxes:[...space.boxes,other]}),/机器/);
  const shifted=bent.points.map(q=>({...q}));
  // 只平移中间的 Y 向直段，保留两端接缝和正交方向。
  shifted.at(-3).x-=200;
  shifted.at(-2).x-=200;
  const bad=build(shifted.slice(-4)).belts[0].objects[0];
  assert.throws(()=>cross.auditSpace([{...bent,points:shifted,actors:[...bent.actors.slice(0,-1),bad]}],space),/侵入机器/);
});

test('端口升降机只选可达的最高航道，没有合法高度时指出物料', () => {
  const layout={layers:[{base:0,h:5600}],machines:[]};
  const from={entry:{layer:0,objects:[]},pos:p(0,0,100),facing:p(1,0)};
  const to={entry:from.entry,pos:p(2000,0,100),facing:p(-1,0)};
  const plan=()=>routing.planRoutes([{item:'iron',fluid:false,from:[from],to:[to]}],layout,{},[]);
  assert.equal(plan()[0].points[2].z,4900);
  from.pos.z=125;
  assert.throws(plan,/iron.*高度/);
  layout.layers[0].h=900;
  from.pos.z=200;
  assert.throws(plan,/iron.*高度/);
});

test('跨层高井按整米错轴接续，上下行均通过实际端口、接缝与空间审计', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  for (const h of [400,4800,4900,5200,6400,10500,12100]) for (const sign of [1,-1]) {
    const layout={layers:[0,h].map(base=>({base,h:1600})),machines:[]};
    const end=(name,layer,x,dx)=>({host:entity(name),name:'p',entry:{group:layer,layer,objects:[]},pos:p(x,0,h*layer+100),facing:p(dx,0)});
    const from=end('a',sign>0?0:1,0,1), to=end('b',1-from.entry.layer,2400,-1);
    const req={item:'iron',fluid:false,from:[from],to:[to]};
    const [{points}]=routing.planRoutes([req],layout,game,[]);
    let id=0;
    const {belts,lifts,problems}=addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'}}]});
    assert.deepEqual(problems,[]);
    assert.equal(lifts.length,2+Math.ceil(h/4800));
    const heights=lifts.slice(1,-1).map(l=>l.ports.out.pos.z-l.ports.inp.pos.z);
    assert.ok(heights.every(d=>d*sign>=400&&d*sign<=4800&&d%100===0));
    assert.equal(heights.reduce((a,b)=>a+b),sign*h);
    const intent={item:'iron',fluid:false,fromPort:'a.p',toPort:'b.p',fromGroup:from.entry.group,toGroup:to.entry.group,points};
    const {routes}=cross.auditRoutes([req],[intent],[...from.host.objects,...to.host.objects],[...belts,...lifts].flatMap(e=>e.objects));
    assert.equal(cross.auditSpace(routes,routing.routeSpace(layout,game,[])),1);
    for (let i=2;i<lifts.length-1;i++) {
      const a=lifts[i-1].ports.out.pos,b=lifts[i].ports.inp.pos;
      assert.equal(Math.hypot(a.x-b.x,a.y-b.y),600);
      assert.equal(a.z,b.z);
    }
  }
});

test('同向水口相隔 450 cm 时可直接用两根短引线和实测弯头', () => {
  const end=y=>({entry:{layer:0,objects:[]},pos:p(0,y,100),facing:p(1,0)});
  const request={item:'water',fluid:true,from:[end(0)],to:[end(450)]};
  const [{points}]=routing.planRoutes([request],{layers:[{base:0,h:4000}],machines:[]},{},[]);
  assert.deepEqual([points[1].x,points.at(-2).x],[200,200]);
  assert.ok(Math.abs(splineMinRadius(pipePath(points))-96.029)<0.001);
});

test('既有分流器和合流器挡住首选出口，规划改用备用口，审计拒绝原路线', () => {
  const end=(x,y,dx)=>({entry:{layer:0,objects:[]},pos:p(x,y,100),facing:p(dx,0)});
  const first=end(0,0,1),other=end(0,800,1),to=end(2000,0,-1);
  const req={item:'iron',from:[first,other],to:[to],fluid:false};
  const layout={layers:[{base:0,h:4000}],machines:[]};
  const lift=buildLift(schema,{level:6,bottom:p(200,0,100),top:p(200,0,900),serial:1});
  for (const typePath of [ports.SPLITTER_PATH,ports.MERGER_PATH]) {
    const objects=[{instanceName:'obstacle',typePath,transform:{translation:p(200,0,100)}}];
    const [route]=routing.planRoutes([req],layout,{},objects);
    assert.equal(route.from,other);
    const bad={intent:req,actors:[lift.objects[0]],points:[lift.ports.inp.pos,lift.ports.out.pos]};
    assert.throws(()=>cross.auditSpace([bad],routing.routeSpace(layout,{},objects)),/附件|机器/);
  }
});

test('清单和实物同时改写仍拦截非法中继长度和绕行，普通航道不受限', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  for (const [d,detour] of [[600,false],[100,false],[1000,false],[600,true]]) {
    const end=(name,x,layer,dx)=>({host:entity(name),name:'p',entry:{group:layer,layer,objects:[]},pos:p(x,0,layer*6400),facing:p(dx,0)});
    const a=end('a',0,0,1),b=end('b',4000,1,-1);
    const points=[a.pos,p(400,0),p(400,0,800),p(1400,0,800),p(1400,0,4000),p(1400+d,0,4000),
      p(1400+d,0,7200),p(3600,0,7200),p(3600,0,6400),b.pos];
    if (detour) points.splice(5,0,p(1400,400,4000),p(2000,400,4000));
    const request={item:'iron',fluid:false,from:[a],to:[b]};
    const intent={item:'iron',fluid:false,fromPort:'a.p',toPort:'b.p',fromGroup:0,toGroup:1,points};
    let id=0;
    const {belts,lifts}=addBelts(schema,game,{serial:()=>++id,links:[{from:{entity:a.host,port:'p'},to:{entity:b.host,port:'p'},points,flow:1200}]});
    const audit=()=>cross.auditRoutes([request],[intent],[...a.host.objects,...b.host.objects],[...belts,...lifts].flatMap(e=>e.objects));
    if (d===600 && !detour) assert.equal(audit().checked,1);
    else assert.throws(audit,/中继/);
  }
});

test('v46 点数和声明字节未变时仍拒绝缺失或不可写的样条属性', () => {
  const {pipes}=addPipes(schema,{serial:()=>1,links:[{points:[p(0,0),p(800,0)],item:'water'}]});
  for (const key of ['ArriveTangent','LeaveTangent','Location']) {
    const actor=structuredClone(pipes[0].objects[0]);
    const fields=actor.properties.mSplineData.values.at(-1).properties;
    const saved=fields[key];
    delete fields[key];
    assert.match(v46SplineIssue(actor)??'',/样条/);
    fields[key]={...saved,value:p(0,0,NaN)};
    assert.match(v46SplineIssue(actor)??'',/样条/);
    fields[key]={...saved,type:'FloatProperty'};
    assert.match(v46SplineIssue(actor)??'',/样条/);
  }
});

test('穿板审计只放行实物双向登记且对准真实砖的升降机，不能靠清单豁免', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const end=(name,x,z,layer,dx)=>({host:entity(name),name:'p',entry:{layer,group:layer,objects:[]},pos:p(x,0,z),facing:p(dx,0)});
  const a=end('a',0,1000,0,1),b=end('b',2400,5000,1,-1),position=p(1200,0,2950);
  const request={item:'iron',fluid:false,from:[a],to:[b]};
  const points=[a.pos,p(1200,0,1000),position,p(1200,0,5000),b.pos];
  const intent={item:'iron',fluid:false,fromPort:'a.p',toPort:'b.p',fromGroup:0,toGroup:1,points,passthroughs:[{position,floorZ:2950,yaw:0}]};
  const slab={typePath:'Build_Foundation_8x1_01_C',transform:{translation:position}};
  const space=routing.routeSpace({layers:[],machines:[]},{},[slab]);
  let id=0;
  const belt=(start,stop)=>addBelts(schema,game,{serial:()=>++id,links:[{points:[start,stop],flow:1200}]}).belts[0];
  const lo=buildLift(schema,{level:6,serial:3,bottom:points[1],top:position,snaps:1,yaw:180,topYaw:0});
  const hi=buildLift(schema,{level:6,serial:4,bottom:position,top:points[3],snaps:1,yaw:180,topYaw:0});
  const hole=lifts.attachPassthrough(schema,{position,serial:5,ascending:true,before:lo,after:hi});
  const first=belt(points[0],points[1]),last=belt(points[3],points[4]);
  const chain=[a.host,first,lo,hi,last,b.host];
  for (let i=1;i<chain.length;i++) connect(schema,chain[i-1],i===1?'p':'ConveyorAny1',chain[i],i===5?'p':'ConveyorAny0');
  const audit=(holes=[hole])=>cross.auditRoutes([request],[intent],[...a.host.objects,...b.host.objects],
    [...chain.slice(1,-1),...holes].flatMap(e=>e.objects)).routes;
  assert.equal(cross.auditSpace(audit(),space),1);
  assert.throws(()=>audit([]),/穿孔/);
  assert.throws(()=>cross.auditSpace(audit(),routing.routeSpace({layers:[],machines:[]},{},[])),/穿孔/);
  const transform=hole.objects[0].transform, upright=transform.rotation;
  transform.rotation={x:Math.SQRT1_2,y:0,z:0,w:Math.SQRT1_2};
  assert.throws(()=>audit(),/穿孔/);
  transform.rotation=upright;
  hole.objects[0].transform.translation.x+=100;
  assert.throws(()=>audit(),/穿孔/);
  hole.objects[0].transform.translation.x-=100;
  hole.objects[0].properties.mTopSnappedConnection.value.pathName='missing';
  assert.throws(()=>audit(),/穿孔/);
});

test('双层、三层和超高井按实际砖面登记，反向时穿孔与中继顺序随物流反转', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const cases=[
    {bases:[0,4000]}, {bases:[0,4000,8000]}, {bases:[0,5600,11200]},
    {bases:[0,4000,8800],betweenCount:1},
    {bases:[0,4000,9600],betweenCount:2,offsetY:800},
    {bases:[0,4000,13600],betweenCount:3},
    {bases:[0,4000,13600],betweenCount:3,offset:400},
  ];
  for (const {bases,betweenCount,offset=0,offsetY=0} of cases) for (const up of [true,false]) {
    const layout={layers:bases.map(base=>({base,h:1600})),machines:[]};
    const floors=bases.flatMap(z=>[400,1200,2000,2800].map(x=>({typePath:'Build_Foundation_8x1_01_C',
      transform:{translation:z===bases[2] ? p(x+offset,400+offsetY,z-50) : p(x,400,z-50)}})));
    const pole={typePath:'Build_PowerPoleMk3_C',transform:{translation:p(1200,400,bases[1])}};
    const end=(name,x,layer,dx)=>({host:entity(name),name:'p',entry:{layer,group:layer,objects:[]},pos:p(x,0,bases[layer]+100),facing:p(dx,0)});
    const a=end('a',0,0,1), b=end('b',3200,bases.length-1,-1);
    const [from,to]=up?[a,b]:[b,a];
    const req={item:'iron',fluid:false,from:[from],to:[to]};
    const [route]=routing.planRoutes([req],layout,game,[...floors,pole]);
    const zs=bases.slice(1).map(z=>z-50);
    assert.deepEqual(route.passthroughs?.map(h=>h.floorZ),up?zs:zs.reverse());
    if (offsetY) {
      const [first,last]=route.passthroughs.map(h=>h.position);
      assert.equal(last.x,first.x);
      assert.equal(last.y-first.y,up?600:-600);
    }
    const link={...route,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'},flow:1200};
    let id=0;
    const {belts,lifts,passthroughs,problems}=addBelts(schema,game,{serial:()=>++id,links:[link]});
    assert.deepEqual(problems,[]);
    assert.equal(passthroughs.length,bases.length-1);
    const intent={item:'iron',fluid:false,fromGroup:from.entry.group,toGroup:to.entry.group,fromPort:from.host.instanceName+'.p',toPort:to.host.instanceName+'.p',points:route.points,passthroughs:route.passthroughs};
    const audit=()=>cross.auditRoutes([req],[intent],[...a.host.objects,...b.host.objects],[...belts,...lifts,...passthroughs].flatMap(e=>e.objects));
    const {routes}=audit();
    assert.equal(cross.auditSpace(routes,routing.routeSpace(layout,game,[...floors,pole])),1);
    assert.ok(lifts.every(l=>Math.abs(l.ports.out.pos.z-l.ports.inp.pos.z)<=4800));
    if (betweenCount) assert.equal(lifts.length,4+betweenCount);
    if (bases[1]===5600) assert.ok(belts.some(b=>b.length===600 && b.objects[0].transform.translation.z>5600));
    const saved=passthroughs[0].objects[0].properties.mBottomSnappedConnection.value.pathName;
    assert.ok(saved.endsWith(up?'.ConveyorAny1':'.ConveyorAny0'));
    const slot=lifts.find(l=>l.objects[0].properties.mSnappedPassthroughs).objects[0].properties.mSnappedPassthroughs.values[1];
    slot.pathName=''; slot.levelName='';
    assert.throws(audit,/穿孔/);
  }
});

test('多层水管穿孔各退 25 cm，接力泵避开孔位，错误孔位或接缝必须失败', () => {
  const layout={layers:[0,2400,4800].map(base=>({base,h:2400})),machines:[]};
  const floors=layout.layers.map(({base})=>({typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(1600,800,base-50)}}));
  for (const up of [true,false]) {
    const end=(name,x,layer,dx)=>({host:entity(name),name:'p',entry:{layer,group:layer,objects:[]},pos:p(x,0,2400*layer+100),facing:p(dx,0)});
    const a=end('a',0,0,1), b=end('b',3200,2,-1);
    const [from,to]=up?[a,b]:[b,a];
    const req={item:'water',fluid:true,pump:up,from:[from],to:[to]};
    const [route]=routing.planRoutes([req],layout,{},floors);
    assert.deepEqual(route.passthroughs?.map(h=>h.floorZ),up?[2350,4750]:[4750,2350]);
    const link={...route,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'}};
    let id=0;
    const {pipes,pumps,passthroughs,problems}=addPipes(schema,{serial:()=>++id,links:[link]});
    assert.deepEqual(problems,[]);
    assert.equal(passthroughs.length,2);
    assert.deepEqual(pumps.map(e=>e.objects[0].transform.translation.z),up?[500,4350]:[]);
    const intent={item:'water',fluid:true,fromGroup:from.entry.group,toGroup:to.entry.group,fromPort:from.host.instanceName+'.p',toPort:to.host.instanceName+'.p',points:route.points,passthroughs:route.passthroughs};
    const audit=()=>cross.auditRoutes([req],[intent],[...a.host.objects,...b.host.objects],[...pipes,...pumps,...passthroughs].flatMap(e=>e.objects));
    assert.equal(cross.auditSpace(audit().routes,routing.routeSpace(layout,{},floors)),1);
    const middle=pipes.map(e=>e.objects[0]).filter(o=>routing.worldNodes(o).every(n=>n.p.z>=2375 && n.p.z<=4725));
    const ends=middle.flatMap(o=>routing.worldNodes(o).map(n=>n.p.z));
    assert.deepEqual(ends,up?[2375,4350,4350,4725]:[4725,2375]);
    middle[0].properties.mSplineData.values[0].properties.Location.value.z=0;
    assert.throws(audit,/穿孔|接缝/);
  }
});

test('超高井上下行经一次或两次错轴仍对准唯一砖位，一侧受阻时换向', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  for (const [h,relays] of [[6400,1],[12000,2]]) for (const up of [true,false]) {
    const layout={layers:[0,h].map(base=>({base,h:1600})),machines:[]};
    const floors=layout.layers.map(({base})=>({typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(1600,800,base-50)}}));
    const end=(x,layer,dx)=>({host:entity('m'+layer),name:'p',entry:{layer,group:layer,objects:[]},pos:p(x,0,h*layer+100),facing:p(dx,0)});
    const obstacle={instanceName:'block',typePath:ports.SPLITTER_PATH,transform:{translation:p(1600+(up?-600:600)*relays,800,2000)}};
    for (const objects of [floors,[...floors,obstacle]]) {
      const a=end(0,0,1),b=end(3200,1,-1),[from,to]=up?[a,b]:[b,a];
      const req={item:'iron',fluid:false,from:[from],to:[to]};
      const [route]=routing.planRoutes([req],layout,game,objects);
      assert.deepEqual(route.passthroughs.map(o=>o.position),[p(1600,800,h-50)]);
      const link={...route,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'},flow:1200};
      let id=0;
      const {belts,lifts,passthroughs,problems}=addBelts(schema,game,{serial:()=>++id,links:[link]});
      assert.deepEqual(problems,[]);
      assert.equal(lifts.length,4+relays);
      const intent={...route,fromGroup:from.entry.group,toGroup:to.entry.group,fromPort:from.host.instanceName+'.p',toPort:to.host.instanceName+'.p'};
      const {routes}=cross.auditRoutes([req],[intent],[...a.host.objects,...b.host.objects],[...belts,...lifts,...passthroughs].flatMap(e=>e.objects));
      assert.equal(cross.auditSpace(routes,routing.routeSpace(layout,game,objects)),1);
    }
  }
});

test('唯一砖心被电杆或旧孔占用时，升降机和管道换到砖内空位，回读拒绝重叠', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const layout={layers:[0,2400].map(base=>({base,h:2400})),machines:[]};
  const floors=layout.layers.map(({base})=>({typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(1200,1200,base-50)}}));
  const end=(x,layer,dx)=>({host:entity('m'+layer),name:'p',entry:{layer,group:layer,objects:[]},pos:p(x,0,2400*layer+100),facing:p(dx,0)});
  for (const fluid of [false,true]) {
    const build=objects=>{
      const from=end(0,0,1),to=end(3200,1,-1);
      const req={item:fluid?'water':'iron',fluid,from:[from],to:[to]};
      const [route]=routing.planRoutes([req],layout,game,objects);
      const link={...route,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'},flow:1200};
      let id=0;
      const options={serial:()=>++id,links:[link]};
      const result=fluid?addPipes(schema,options):addBelts(schema,game,options);
      assert.deepEqual(result.problems,[]);
      const added=fluid?result.pipes:[...result.belts,...result.lifts];
      const intent={...route,fromGroup:0,toGroup:1,fromPort:'m0.p',toPort:'m1.p'};
      return cross.auditRoutes([req],[intent],[...from.host.objects,...to.host.objects],
        [...added,...result.passthroughs].flatMap(e=>e.objects)).routes;
    };
    const centered=build(floors);
    assert.deepEqual(centered[0].holes[0].position,p(1200,1200,2350));
    for (const typePath of [lifts.PASSTHROUGH_PATH,lifts.PIPE_HOLE_PATH,'Build_PowerPoleMk3_C']) {
      const objects=[...floors,{typePath,instanceName:'occupied',transform:{translation:p(1200,1200,typePath.includes('Pole')?2400:2350)}}];
      const space=routing.routeSpace(layout,game,objects);
      assert.throws(()=>cross.auditSpace(centered,space),/已有物流|穿孔/);
      const routes=build(objects);
      assert.equal(routes[0].holes.length,1);
      const {x,y}=routes[0].holes[0].position;
      assert.ok(Math.hypot(x-1200,y-1200)>=200 && Math.max(Math.abs(x-1200),Math.abs(y-1200))<=300);
      assert.equal(cross.auditSpace(routes,space),1);
    }
  }
});

test('两块对齐的单砖相距 56 m 时可在砖内错轴 6 m，上下行都不绕外围', () => {
  const layout={layers:[0,4000,9600].map(base=>({base,h:1600})),machines:[]};
  const floors=layout.layers.map(({base})=>({typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(1200,1200,base-50)}}));
  const end=(x,layer,dx)=>({entry:{layer,objects:[]},pos:p(x,0,layout.layers[layer].base+100),facing:p(dx,0)});
  const a=end(0,0,1), b=end(3200,2,-1);
  for (const [from,to] of [[a,b],[b,a]]) {
    const [route]=routing.planRoutes([{item:'iron',fluid:false,from:[from],to:[to]}],layout,{},floors);
    assert.equal(route.passthroughs.length,2);
    const [lo,hi]=route.passthroughs.map(h=>h.position).sort((a,b)=>a.x-b.x);
    assert.deepEqual([lo.x,hi.x],[900,1500]);
    assert.equal(lo.y,hi.y);
  }
});

test('跨两层无共用砖位时走外围竖井；中间层更宽也不能穿板，反向下行同样有效', () => {
  const layout = {layers:[0,4000,8000].map(base=>({base,h:4000})),machines:[]};
  const slabs = [0,4000,8000].map((z,i)=>({typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(i===1?800:0,0,z-50)}}));
  const end = (layer,x,dx) => ({entry:{layer,objects:[]},pos:p(x,0,4000*layer+200),facing:p(dx,0)});
  const a=end(0,0,1), b=end(2,300,-1);
  for(const [from,to] of [[a,b],[b,a]]) {
    const [route] = routing.planRoutes([{item:'iron',from:[from],to:[to]}],layout,{},slabs);
    assert.deepEqual(route.points[0],from.pos);
    assert.deepEqual(route.points.at(-1),to.pos);
    const legs=route.points.slice(1).map((q,i)=>routing.segment(route.points[i],q));
    const crossing=legs.filter(s=>s.minZ<=4000&&s.maxZ>=4000);
    assert.ok(crossing.length>0);
    assert.ok(crossing.every(s=>s.maxX < -400 || s.minX > 1200 || s.minY>400 || s.maxY < -400));
    assert.ok(legs.every(s=>s.maxZ-s.minZ<=4800));
  }
});

test('多层无共用孔或旧孔封满楼板时，绕外围不随航道组合反复扫描整层砖', () => {
  const layers=[0,4000,8000].map(base=>({base,h:4000}));
  const port=(layer,x,dx)=>({entry:{layer,objects:[]},pos:p(x,0,layers[layer].base+100),facing:p(dx,0)});
  for (const mode of ['错层','满板','空位']) {
    let reads=0;
    const objects=[];
    const add=(typePath,x,y,z)=>objects.push({typePath,instanceName:`o${objects.length}`,
      transform:{translation:{get x(){reads++;return x;},y,z}}});
    for (let i=0;i<16;i++) {
      const x=400+i%4*800,y=1200+Math.floor(i/4)*800;
      add('Build_Foundation_8x1_01_C',x,y,3950);
      add('Build_Foundation_8x1_01_C',x+(mode==='错层'?3200:0),y,7950);
      if (mode!=='错层') for (const dx of [-200,0,200]) for (const dy of [-200,0,200]) {
        if (mode==='空位' && i===15 && !dx && !dy) continue;
        add(lifts.PASSTHROUGH_PATH,x+dx,y+dy,3950);
      }
    }
    const [route]=routing.planRoutes([{item:'iron',fluid:false,from:[port(0,0,1)],to:[port(2,3200,-1)]}],{layers,machines:[]},{},objects);
    assert.deepEqual(route.passthroughs.map(h=>h.position),mode==='空位'?[p(2800,3600,3950),p(2800,3600,7950)]:[]);
    assert.ok(reads<20000,`${mode}：16 块砖被读取 ${reads} 次`);
  }
});

test('跨层缺口和高度不足必须指出物料，禁止少连', () => {
  const entry={layer:0,objects:[]}, a={entry,pos:p(0,0,100),facing:p(1,0)};
  const layout={layers:[{base:0,h:600}],machines:[]};
  assert.throws(()=>routing.planRoutes([{item:'coal',from:[],to:[a]}],layout,{},[]),/coal/);
  assert.throws(()=>routing.planRoutes([{item:'water',from:[a],to:[a],fluid:true}],layout,{},[]),/water/);
});

test('端口先沿朝向水平引出再连接竖直航道', () => {
  const layout={layers:[{base:0,h:4000}],machines:[]};
  const source={instanceName:'source'}, target={instanceName:'target'};
  const from={host:source,name:'out',pos:p(0,0,400),facing:p(1,0),entry:{group:1,layer:0,objects:[]}};
  const to={host:target,name:'in',pos:p(2000,800,400),facing:p(-1,0),entry:{group:2,layer:0,objects:[]}};
  const [route]=routing.planRoutes([{item:'iron',from:[from],to:[to]}],layout,{},[]);
  const fromLead=route.points[1], toLead=route.points.at(-2);
  assert.ok(fromLead.x>from.pos.x);
  assert.equal(fromLead.y,from.pos.y);
  assert.equal(fromLead.z,from.pos.z);
  assert.ok(toLead.x<to.pos.x);
  assert.equal(toLead.y,to.pos.y);
  assert.equal(toLead.z,to.pos.z);
});

test('铝渣目标口在机顶上方 50 cm，水平引出可贴边，竖井必须离开机器', () => {
  const layout={layers:[{base:0,h:4000}],machines:[{instance:'smelter',slug:'smelter',layer:0}]};
  const game={machines:{smelter:{clearance:{min:p(-2,-2),max:p(2,2,8.5)}}}};
  const objects=[{instanceName:'smelter',transform:{translation:p(0,0)}}];
  const from={host:{instanceName:'out'},entry:{layer:0,objects:[]},pos:p(-3000,1200,900),facing:p(1,0)};
  const to={host:{instanceName:'in'},entry:{layer:0,objects:['smelter']},pos:p(40,0,900),facing:p(1,0)};
  const plan=()=>routing.planRoutes([{item:'aluminum-scrap',from:[from],to:[to]}],layout,game,objects);
  for(const z of [900,800,700]) {
    to.pos.z=z;
    const q=plan()[0].points.at(-2);
    assert.ok(q.x>250 && q.z===z && q.y===0);
  }
  layout.machines.push({instance:'neighbor',slug:'smelter',layer:0});
  objects.push({instanceName:'neighbor',transform:{translation:p(430,0)}});
  assert.throws(plan,/aluminum-scrap: to 无安全引出空间/);
});

test('管口离开机器要给圆角切点留足空间，前方被封堵则拒绝生成', () => {
  const layout={layers:[{base:0,h:4000}],machines:[{instance:'m',slug:'refinery',layer:0}]};
  const game={machines:{refinery:{clearance:{min:p(-2,-2),max:p(2,2,8)}}}};
  const objects=[{instanceName:'m',transform:{translation:p(0,0)}}];
  const from={entry:{layer:0,objects:['m']},pos:p(0,0,400),facing:p(-1,0)};
  const to={entry:{layer:0,objects:[]},pos:p(-3000,1000,400),facing:p(1,0)};
  const plan=()=>routing.planRoutes([{item:'water',fluid:true,from:[from],to:[to]}],layout,game,objects);
  assert.ok(pipePath(plan()[0].points)[1].p.x < -250);
  layout.machines.push({instance:'block',slug:'refinery',layer:0});
  objects.push({instanceName:'block',transform:{translation:p(-620,0)}});
  assert.throws(plan,/water: from 无安全引出空间/);
});

test('水平线与竖轴在高度范围内相穿才冲突，楼板拦截整段', () => {
  const shaft = routing.segment(p(500,0,-100),p(500,0,500));
  assert.ok(routing.intersects(shaft,routing.segment(p(0,0),p(1000,0))));
  assert.ok(!routing.intersects(shaft,routing.segment(p(0,0,900),p(1000,0,900))));
  assert.ok(routing.intersects(shaft,{minX:100,maxX:900,minY:-400,maxY:400,minZ:100,maxZ:200}));
});

test('非裂变铀出口与斜管按三维净距判定，近处和正上方仍拦截', () => {
  const belt=routing.segment(p(1100,16300,100),p(200,16300,100));
  const pipe=(y,z)=>({...routing.segment(p(795,y,z),p(796,y-18,z-10)),fluid:true});
  assert.equal(routing.clash(belt,pipe(16146,356)),false);
  assert.equal(routing.clash(belt,pipe(16146,300)),true);
  assert.equal(routing.clash(belt,pipe(16300,350)),true);
});

test('接入既有管道时，弯头切点也要和原管末端保持净距', () => {
  const layout={layers:[{base:0,h:4000}],machines:[]};
  let id=0;
  const pipe=points=>addPipes(schema,{serial:()=>++id,links:[{item:'water',points}]}).pipes.map(e=>e.objects[0]);
  const old=pipe([p(5105,6500,775),p(4405,6500,775)]);
  const entry={layer:0,objects:[]};
  const from={entry,pos:p(5500,4200,775),facing:p(1,0)};
  const to={entry,host:old[0],pos:p(4405,6500,775),facing:p(-1,0)};
  const intent={item:'water',fluid:true,from:[from],to:[to]};
  const [{points}]=routing.planRoutes([intent],layout,{},old);
  const route={intent,from,to,actors:pipe(points),points};
  assert.equal(cross.auditSpace([route],routing.routeSpace(layout,{},old)),1);
});

test('已有旋转管道横穿首选竖井时延长引线；已有升降机挡住直线时水平绕出', () => {
  const layout={layers:[{base:0,h:4000}],machines:[]};
  const from={entry:{layer:0,objects:[]},pos:p(0,0,100),facing:p(1,0)};
  const to={entry:{layer:0,objects:[]},pos:p(3000,1600,100),facing:p(-1,0)};
  const plan=objects=>routing.planRoutes([{item:'iron',from:[from],to:[to],fluid:false}],layout,{},objects)[0].points;
  const {pipes}=addPipes(schema,{serial:()=>1,links:[{points:[p(200,-1000,600),p(2200,-1000,600)],item:'water'}]});
  const pipe=pipes[0].objects[0];
  pipe.transform.rotation={x:0,y:0,z:Math.SQRT1_2,w:Math.SQRT1_2};
  assert.ok(plan([pipe])[1].x>=400);
  const lift=buildLift(schema,{level:6,bottom:p(600,0,1700),top:p(600,0,100),serial:2});
  const points=plan([pipe,...lift.objects]);
  assert.ok(points[1].x>0 && points[1].y===0 && points[1].x<=400);
  assert.ok(Math.abs(points[2].y)>=200 && points[2].z===100);
});

test('直角折线离升降机恰好两米，但圆角会侵入时换另一侧绕行', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const layout={layers:[{base:0,h:900}],machines:[]};
  const from={entry:{layer:0,objects:[]},pos:p(0,0,100),facing:p(1,0)};
  const to={entry:from.entry,pos:p(2200,1600,100),facing:p(-1,0)};
  const intent={item:'heavy-modular-frame',fluid:false,from:[from],to:[to]};
  const old=buildLift(schema,{level:6,bottom:p(1800,200,100),top:p(1800,200,500),serial:5}).objects;
  const [{points}]=routing.planRoutes([intent],layout,game,old);
  let id=10;
  const {belts,lifts}=addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200}]});
  const actors=[belts[0],lifts[0],belts[1],lifts[1],belts[2]].map(e=>e.objects[0]);
  assert.equal(cross.auditSpace([{intent,from,to,points,actors}],routing.routeSpace(layout,game,old)),1);
});

test('相邻航道的两条带均须按圆角预留净距', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const layout={layers:[{base:0,h:900}],machines:[]};
  const end=(x,y,dx)=>({entry:{layer:0,objects:[]},pos:p(x,y,100),facing:p(dx,0)});
  const requests=[
    {item:'outer',fluid:false,from:[end(0,0,1)],to:[end(2200,1600,-1)]},
    {item:'inner',fluid:false,from:[end(400,200,1)],to:[end(2000,400,-1)]},
  ];
  let id=0;
  const routes=routing.planRoutes(requests,layout,game,[]).map(({from,to,points},i)=>{
    const {belts,lifts}=addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200}]});
    const actors=[belts[0],lifts[0],belts[1],lifts[1],belts[2]].map(e=>e.objects[0]);
    return {intent:requests[i],from,to,points,actors};
  });
  assert.equal(cross.auditSpace(routes,routing.routeSpace(layout,game,[])),2);
});

test('竖管转入水平航道时按上方弯头避开已有管道', () => {
  const layout={layers:[{base:0,h:1300}],machines:[]};
  const entry={layer:0,objects:[]};
  const from={entry,pos:p(0,0,100),facing:p(1,0)};
  const to={entry,pos:p(2600,1600,100),facing:p(-1,0)};
  const intent={item:'water',fluid:true,from:[from],to:[to]};
  let id=0;
  const build=points=>addPipes(schema,{serial:()=>++id,links:[{points,item:'water'}]}).pipes.map(e=>e.objects[0]);
  const old=build([p(500,-300,700),p(500,0,700)]);
  const [{points}]=routing.planRoutes([intent],layout,{},old);
  assert.equal(cross.auditSpace([{intent,from,to,points,actors:build(points)}],routing.routeSpace(layout,{},old)),1);
});

test('散热器两端均被错开的带子阻挡时，单层航道能连续转三次弯绕出', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const layout={layers:[{base:0,h:900}],machines:[]};
  const end=(x,y,dy)=>({entry:{layer:0,objects:[]},pos:p(x,y,100),facing:p(0,dy)});
  const from=end(0,-200,1), to=end(2000,2200,-1);
  const intent={item:'heat-sink',fluid:false,from:[from],to:[to]};
  let id=0;
  const build=points=>addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200}]});
  const old=[[600,-300,600,200],[-300,600,200,600],[1000,1800,1000,2300],[1800,1400,2300,1400]]
    .map(([x,y,u,v])=>build([p(x,y,500),p(u,v,500)]).belts[0].objects[0]);
  const [{points}]=routing.planRoutes([intent],layout,game,old);
  const {belts,lifts,problems}=build(points);
  assert.deepEqual(problems,[]);
  const actors=[belts[0],lifts[0],belts[1],lifts[1],belts[2]].map(e=>e.objects[0]);
  assert.equal(cross.auditSpace([{intent,from,to,points,actors}],routing.routeSpace(layout,game,old)),1);
});

test('真实交叉主干相隔 300 cm 时拒绝，400 cm 时通过，端口引线不套用航道高度', () => {
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  const space=routing.routeSpace({layers:[{base:0,h:2400}],machines:[]},game,[]);
  let id=0;
  const route=(item,z,dx,dy)=>{
    const end=(d,group)=>({host:entity(item+group),name:'p',entry:{group,layer:0,objects:[]},pos:p(dx*d,dy*d,100),facing:p(-dx*Math.sign(d),-dy*Math.sign(d))});
    const from=end(-2000,0),to=end(2000,1);
    const points=[from.pos,p(-1600*dx,-1600*dy,100),p(-1600*dx,-1600*dy,z),p(1600*dx,1600*dy,z),p(1600*dx,1600*dy,100),to.pos];
    const {belts,lifts}=addBelts(schema,game,{serial:()=>++id,links:[{points,flow:1200,from:{entity:from.host,port:'p'},to:{entity:to.host,port:'p'}}]});
    const req={item,fluid:false,from:[from],to:[to]};
    const intent={item,fluid:false,fromGroup:0,toGroup:1,fromPort:item+'0.p',toPort:item+'1.p',points};
    return cross.auditRoutes([req],[intent],[...from.host.objects,...to.host.objects],[...belts,...lifts].flatMap(e=>e.objects)).routes[0];
  };
  const x=route('iron',900,1,0);
  assert.equal(cross.auditSpace([x,route('coal',1300,0,1)],space),2);
  assert.throws(()=>cross.auditSpace([x,route('coal',1200,0,1)],space),/航道/);
});

test('真实成品审计检查长段中间、旧物流和楼板，不依赖清单航道字段', () => {
  const belt=(a,b,serial)=>addBelts(schema,JSON.parse(fs.readFileSync('src/data/game.json','utf8')),
    {serial:()=>serial,links:[{points:[a,b],flow:1200}]}).belts[0].objects[0];
  const a=belt(p(-2000,0,800),p(2000,0,800),1);
  const b=belt(p(0,-2000,800),p(0,2000,800),2);
  const route=(o,item)=>({intent:{item,fluid:false},actors:[o],points:routing.worldNodes(o).map(n=>n.p)});
  const check=(routes,objects=[])=>cross.auditSpace(routes,routing.routeSpace({layers:[],machines:[]},{},objects));
  assert.throws(()=>check([route(a,'a'),route(b,'b')]),/侵入|交叉/);
  assert.throws(()=>check([route(a,'a')],[b]),/已有物流/);
  b.transform.translation.z=1200;
  check([route(a,'a'),route(b,'b')]);
  const lift=buildLift(schema,{level:6,bottom:p(0,0,1800),top:p(0,0,200),serial:3}).objects[0];
  assert.throws(()=>check([route(a,'a')],[lift]),/已有物流/);
  const slab={typePath:'Build_Foundation_8x1_01_C',transform:{translation:p(0,0,950)}};
  assert.throws(()=>check([{intent:{item:'lift'},actors:[lift],points:[p(0,0,1800),p(0,0,200)]}],[slab]),/楼板/);
});

test('真实成品审计以实际弯管而非虚拟折点判断机器侵入，只有本机水平出线允许穿盒', () => {
  const from={entry:{objects:['machine']},pos:p(0,0,400)};
  const box={instance:'machine',minX:-200,maxX:200,minY:-200,maxY:200,minZ:0,maxZ:800};
  const check=x=>{
    const points=[from.pos,p(x,0,400),p(x,0,1800),p(x,1000,1800)];
    const {pipes,problems}=addPipes(schema,{serial:()=>1,links:[{points,item:'water'}]});
    assert.deepEqual(problems,[]);
    cross.auditSpace([{intent:{item:'water',fluid:true},from,actors:pipes.map(e=>e.objects[0]),points}],{boxes:[box],occupied:[]});
  };
  assert.throws(()=>check(300),/机器|建筑/);
  check(400);
  from.entry.objects=[];
  assert.throws(()=>check(400),/机器|建筑/);
});

test('管道折线未相交时，末段仍可能穿过自己的首个圆弧', () => {
  const points=[p(-1000,0),p(0,0),p(0,1000),p(-1000,1000),p(-1000,25),p(-10,25)];
  const {pipes}=addPipes(schema,{serial:()=>1,links:[{points,item:'water'}]});
  const route={intent:{item:'water',fluid:true},actors:pipes.map(e=>e.objects[0]),points};
  assert.throws(()=>cross.auditSpace([route],{boxes:[],occupied:[]}),/交叉|折返/);
});

test('真实成品审计不接受同一条带折返穿过自己的长段', () => {
  const points=[p(0,0,500),p(3000,0,500),p(3000,1000,500),p(1500,1000,500),p(1500,-1000,500)];
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  let serial=0;
  const {belts}=addBelts(schema,game,{serial:()=>++serial,links:[{points,flow:1200}]});
  const route={intent:{item:'iron',fluid:false},actors:belts.map(e=>e.objects[0]),points};
  assert.throws(()=>cross.auditSpace([route],{boxes:[],occupied:[]}),/交叉|折返/);
});

test('只有副产液体触发优先泵，主产液体和五种气体不加泵', () => {
  const gases=['nitrogen-gas','excited-photonic-matter','dark-matter-residue','rocket-fuel','ionized-fuel'];
  const flow = new Map(['fuel','water',...gases].map(item=>[item,{
    fluid:true, producers:[{item:'fuel',group:1}], consumers:[{item:'plastic',group:2}],
  }]));
  assert.deepEqual(primaryLinks(flow).filter(l=>l.byproduct).map(l=>l.item),['water']);
});

test('组内旧请求误带加泵标记时，气体管仍保持直通', () => {
  const points=[p(0,0),p(600,0),p(600,0,1800),p(600,800,1800)];
  let id=0;
  const {pipes,pumps,problems}=addPipes(schema,{serial:()=>++id,links:[{item:'rocket-fuel',pump:true,points}]});
  assert.deepEqual(problems,[]);
  assert.equal(pumps.length,0);
  assert.equal(pipes.length,1);
});

for (const edge of ['in','out',undefined]) test(`${edge??'厂内'} 液管在首根上升管低处起泵，按高差接力并避开上弯`, () => {
  let id=0;
  for (const [rise,heights] of [[800,[400]],[4900,[400]],[5000,[400,4600]],
    [5800,[400,4900]],[10000,[400,4900,9400]]]) {
    const z=9800, top=z+rise;
    const points=[p(0,0,z),p(200,0,z),p(200,300,z),p(200,300,top),p(12800,300,top),p(12800,300,z),p(13400,300,z)];
    const link={item:'crude-oil',edge,pump:true,points};
    const {pumps,pipes,problems}=addPipes(schema,{serial:()=>++id,links:[link]});
    assert.deepEqual(problems,[]);
    assert.deepEqual(pumps.map(e=>e.objects[0].transform.translation),heights.map(h=>p(200,300,z+h)));
    assert.ok(pumps.every(e=>e.objects[0].typePath.endsWith('.Build_PipelinePumpMk2_C')));
    assert.deepEqual(ports.connectionIssues([...pipes,...pumps].flatMap(e=>e.objects)),[]);
    for (const pipe of pipes) checkPipeData(pipe);
  }
});

test('首列泵预留整段泵体和两端弯头，空间不够时跳到下一条航道', () => {
  const end=(x,dx)=>({entry:{layer:0,objects:[]},pos:p(x,0,200),facing:p(dx,0)});
  const req={item:'water',fluid:true,pump:true,edge:'in',from:[end(0,1)],to:[end(3000,-1)]};
  const [{points}]=routing.planRoutes([req],{layers:[{base:0,h:1700}],machines:[]},{},[]);
  assert.equal(points[2].z,1300);
  assert.throws(()=>routing.planRoutes([req],{layers:[{base:0,h:1300}],machines:[]},{},[]),/航道/);
});

test('厂内首泵正向引线超出 60 m 时改走同总线有电的备用口',()=>{
  const layout={layers:[{base:0,h:1700}],machines:[]};
  const end=(x,dx)=>({entry:{layer:0,objects:[]},pos:p(x,0,200),facing:p(dx,0)});
  const spare=end(4000,1);
  const req={item:'water',fluid:true,pump:true,from:[end(6000,1),spare],to:[end(8000,-1)]};
  const pole=cloneSample(schema.buildings[power.POLE_PATH],{position:p(0,0),serial:1});
  const [route]=routing.planRoutes([req],layout,{},pole.objects);
  assert.equal(route.from,spare);
});

test('首列泵可接同层远杆，超过 90 m、换层或冒充普通泵均拒绝', () => {
  const pump=buildPump(schema,{position:p(0,0,600),serial:1,item:'water'});
  const pole=cloneSample(schema.buildings[power.POLE_PATH],{position:p(8500,0),serial:2});
  pole.objects.find(o=>o.instanceName.endsWith('.PowerConnection')).properties.mWires.values=[];
  const layers=[{base:0,h:6400},{base:6400,h:6400}], inlets=new Set([pump.instanceName]);
  const wire=ids=>power.powerPumps(schema,[pump],pole.objects,layers,()=>3,ids);
  assert.throws(()=>wire(),/电杆/);
  const objects=[...pump.objects,...pole.objects,...wire(inlets)];
  const audit=()=>power.auditPower(objects,layers,inlets);
  assert.equal(audit().pumps,1);
  assert.throws(()=>power.auditPower(objects,layers),/供电/);
  const pos=pole.objects[0].transform.translation;
  pos.x=9000;
  assert.throws(audit,/供电/);
  pos.x=1000; pos.z=6400;
  assert.throws(audit,/供电/);
});

test('副产泵两侧各需 4 m，低航道不足时改走更高一档', () => {
  const layout={layers:[{base:0,h:1700}],machines:[]};
  const end=(x,dx)=>({entry:{layer:0,objects:[]},pos:p(x,0,200),facing:p(dx,0)});
  const req={item:'water',fluid:true,pump:true,from:[end(0,1)],to:[end(3000,-1)]};
  const [{points}]=routing.planRoutes([req],layout,{},[]);
  let id=0;
  const result=addPipes(schema,{serial:()=>++id,links:[{points,item:'water',pump:true}]});
  assert.deepEqual(result.problems,[]);
  assert.equal(result.pumps.length,1);
  assert.equal(points[2].z,1300);
});

test('上升直段插泵后保留两侧弯头，泵沿竖直轴朝上', () => {
  let n=0;
  const {pipes,pumps}=addPipes(schema,{serial:()=>++n,links:[{points:[p(0,0),p(600,0),p(600,0,1800),p(600,800,1800)],pump:true,item:'water'}]});
  assert.equal(pumps.length,1);
  assert.ok(ports.rotQ(pumps[0].objects[0].transform.rotation,p(1,0)).z>0.99);
  assert.equal(pipes.length,2);
  assert.ok(pipes.every(e=>e.objects[0].properties.mSplineData.values.length===4));
  for (const pipe of pipes) checkPipeData(pipe);
  assert.deepEqual(ports.connectionIssues([...pipes,...pumps].flatMap(e=>e.objects)),[]);
});

test('共线但分离的线段不冲突，航道不足时禁止压到相同高度', () => {
  assert.equal(segCross(p(0,0),p(800,0),p(1600,0),p(2400,0)),false);
  assert.throws(() => assignLayers([1,2,3].map(() => ({horiz:[p(0,0),p(800,0)]})), {base:3500,maxZ:4000,gap:400}), /高度/);
});

test('水平、上行、下行及反向弯头均采用 test-p 的跨度与切线', () => {
  for (const end of [p(800,800),p(800,0,800),p(800,0,-800)]) {
    for (const points of [[p(0,0),p(800,0),end],[end,p(800,0),p(0,0)]]) {
      const nodes = pipePath(points);
      const radius = splineMinRadius(nodes);
      assert.ok(Math.abs(radius-96.02889)<0.001, String(radius));
      const size=v=>Math.hypot(v.x,v.y,v.z);
      const inset=({p:q})=>Math.hypot(q.x-800,q.y,q.z);
      const [a,b]=nodes.slice(1,3);
      const [h,v]=points[0].z ? [b,a] : [a,b];
      assert.ok(Math.abs(inset(h)-98.418096)<0.001 && Math.abs(inset(v)-99.987483)<0.001);
      for(const t of [a.leave,b.arrive]) assert.ok(Math.abs(size(t)-163.835037)<0.001);
      assert.deepEqual(nodes.at(-1).p, points.at(-1));
    }
  }
});

test('两弯共享段需要两个圆角和 60 cm 直段，禁止缩弯或原地折返', () => {
  const path=d=>pipePath([p(0,0),p(800,0),p(800,d),p(1600,d)]);
  assert.throws(()=>path(259),/半径/);
  assert.equal(path(260).length,6);
  assert.throws(() => pipePath([p(0,0),p(159,0),p(159,800)]), /半径/);
  assert.equal(pipePath([p(0,0),p(160,0),p(160,0,160)]).length,4);
  let n=0;
  const pump=h=>addPipes(schema,{serial:()=>++n,links:[{item:'water',pump:true,
    points:[p(0,0),p(200,0),p(200,0,h),p(200,200,h)]}]});
  assert.match(pump(799).problems[0],/泵/);
  assert.equal(pump(800).pumps.length,1);
  assert.throws(() => pipePath([p(0,0),p(800,0),p(0,0)]), /折返/);
});

test('下行穿孔按流向登记端口，中间升降机同时保留首尾两个槽', () => {
  const lift=(z,dz,serial,snaps)=>buildLift(schema,{level:6,serial,bottom:p(0,0,z),top:p(0,0,z+dz),snaps});
  const a=lift(8000,-1050,1,1),b=lift(6950,-4000,2,2),c=lift(2950,-950,3,1);
  const hole=(before,after,serial)=>lifts.attachPassthrough(schema,{position:before.ports.out.pos,serial,before,after,ascending:false});
  const first=hole(a,b,4),second=hole(b,c,5);
  assert.deepEqual(b.objects[0].properties.mSnappedPassthroughs.values.map(v=>v.pathName),[first.instanceName,second.instanceName]);
  assert.equal(first.objects[0].properties.mTopSnappedConnection.value.pathName,`${a.instanceName}.ConveyorAny1`);
  assert.equal(first.objects[0].properties.mBottomSnappedConnection.value.pathName,`${b.instanceName}.ConveyorAny0`);
});

function checkPipeData(pipe) {
  const {mSplineData,mSnappedPassthroughs}=pipe.objects[0].properties;
  assert.deepEqual(mSnappedPassthroughs.values,[{levelName:'',pathName:''},{levelName:'',pathName:''}]);
  assert.equal(mSplineData.structTag.binarySize,294*mSplineData.values.length);
}

test('长管靠近切段上限时，水平转竖直和竖直转水平仍为完整圆角', () => {
  let n=0;
  const result=addPipes(schema,{serial:()=>++n,links:[{points:[p(0,0),p(4980,0),p(4980,0,5200),p(4980,800,5200)],item:'water'}]});
  assert.ok(result.pipes.length>=3);
  for (const pipe of result.pipes) checkPipeData(pipe);
  const pieces=result.pipes.map(e=>e.objects[0].properties.mSplineData.values);
  const bends=pieces.flatMap(xs=>xs.slice(1).filter((x,i)=>{
    const a=xs[i].properties.LeaveTangent.value,b=x.properties.ArriveTangent.value;
    return Math.abs(a.x*b.x+a.y*b.y+a.z*b.z)<0.01;
  }));
  assert.equal(bends.length,2);
  for(const [i,xs] of pieces.entries())if(i){
    const a=pieces[i-1].at(-1).properties.ArriveTangent.value,b=xs[0].properties.LeaveTangent.value;
    assert.ok(a.x*b.x+a.y*b.y+a.z*b.z>0);
  }
});

test('连接不可覆盖旧对端，也不可只写一侧', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(entity);
  connect(schema, a, 'p', b, 'p');
  assert.throws(() => connect(schema, c, 'p', b, 'p'), /已占用/);
  assert.throws(() => connect(schema, c, 'p', a, 'missing'), /缺少/);
  assert.equal(c.objects[0].properties, undefined);
  assert.deepEqual(ports.connectionIssues([...a.objects, ...b.objects]), []);
  assert.equal(ports.connectionIssues(a.objects).length, 1);
  b.objects[0].properties.mConnectedComponent.value.pathName = 'c.p';
  assert.equal(ports.connectionIssues([...a.objects, ...b.objects, ...c.objects]).length, 2);
});

function smelterTriple() {
  const tpl=loadTemplate('blueprints/satble test2','1 冶炼器x3.sbp','Build_SmelterMk1_C',new Map());
  const t=turner(tpl,90);
  for(const o of tpl.objects) if(o.transform) {
    o.transform.translation=t.turn(o.transform.translation);
    o.transform.rotation=t.rotateQ(o.transform.rotation);
  }
  return tpl.objects;
}

test('三联冶炼器同编号的三个入口都用料，不能删除后两台的物流', () => {
  const recipe={in:{'aluminum-scrap':1},out:{'aluminum-ingot':1}};
  assert.equal(findEmptyNetActors(smelterTriple(),recipe,'smelter').size,0);
});

test('三联冶炼器模板的三张独立网应在块内各串两条输入带和输出带', () => {
  const objects=new Map(smelterTriple().map(o=>[o.instanceName,o]));
  const entry={item:'aluminum-ingot',group:0,layer:0,objects:[...objects.keys()],bounds:{minX:0,maxX:1600,minY:0,maxY:2000}};
  const links=findGroupLinks([entry],null,objects);
  assert.deepEqual(links.map(l=>l.bus).sort(),['in','in','out','out']);
  for(const {from,to} of links) assert.ok(Math.abs(Math.abs(from.port.pos.x-to.port.pos.x)-400)<0.01);
});

function threeSplitters() {
  const objects = new Map();
  const entries = [0, 1, 2].map(group => {
    const instanceName = `Persistent_Level:PersistentLevel.Build_ConveyorAttachmentSplitter_C_${group}`;
    const host = {instanceName, typePath: ports.SPLITTER_PATH, transform: {
      translation: {x: group * 800, y: 0, z: 100}, rotation: {x: 0, y: 0, z: 1, w: 0},
    }, _children: ['Input1', 'Output1'].map(n => ({instanceName: `${instanceName}.${n}`, parentEntityName: instanceName, typePath: 'FGFactoryConnectionComponent'}))};
    const names = [host, ...host._children].map(o => { objects.set(o.instanceName, o); return o.instanceName; });
    return {group, item: 'screw', layer: 0, objects: names, bounds: {minX: group * 800, maxX: group * 800 + 400, minY: 0, maxY: 200}};
  });
  return {entries,objects};
}

test('三个相邻分流器必须从输出向输入串联，中间块不复用端口', () => {
  const {entries,objects} = threeSplitters();
  const links = findGroupLinks(entries, null, objects);
  assert.deepEqual(links.map(l => [l.from.group, l.from.port.name, l.to.group, l.to.port.name]), [
    [1, 'Output1', 0, 'Input1'], [2, 'Output1', 1, 'Input1'],
  ]);
});

test('跨组前按实物检查总线：整段漏接、跨运力组混接均不能靠互指校验蒙混过关', () => {
  const {entries,objects} = threeSplitters();
  const audit = () => crossRequests(new Map(),entries,[...objects.values()],{recipes:{}},true);
  const hosts = entries.map(e=>objects.get(e.objects[0]));
  const link = i => connect(schema,{...hosts[i],objects:hosts[i]._children},'Output1',
    {...hosts[i-1],objects:hosts[i-1]._children},'Input1');
  link(1);
  assert.deepEqual(ports.connectionIssues([...objects.values()]),[]);
  assert.throws(audit,/screw.*未连通/);
  entries[2].runGroup=1;
  assert.deepEqual(audit(),[]);
  link(2);
  assert.throws(audit,/screw.*混接/);
  entries[2].runGroup=0;
  assert.deepEqual(audit(),[]);
});
