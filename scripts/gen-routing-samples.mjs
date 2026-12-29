import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { assemble, buildMachine, verify, write } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addPower, auditPower, powerPumps } from '../src/lib/power.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes, PIPE_MIN_R, splineMinRadius } from '../src/lib/pipe.js';
import { collectPorts } from '../src/lib/ports.js';
import { portId } from '../src/lib/routing-ports.js';
import { planRoutes, routeSpace, worldNodes } from '../src/lib/layer-assign.js';
import { auditRoutes, auditSpace } from '../src/lib/cross-audit.js';
import { v46SplineIssue } from '../src/lib/version-normalize.js';
import { publish, outputName } from './blueprint-output.mjs';

const schema=JSON.parse(fs.readFileSync('src/data/schema.json','utf8'));
const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
const prefix=outputName(process.argv[2] ?? 'routing-sample');
let id=0;
const serial=()=>++id;
const check=issues=>{ if (issues.length) throw new Error(issues.join('；')); };

function waterRoute(from,to,h) {
  const hole={x:from.pos.x,y:1200,z:h-50};
  return {
    points:[from.pos,{...hole,z:from.pos.z},hole,{...hole,z:to.pos.z},to.pos],
    passthroughs:[{position:hole,floorZ:hole.z,yaw:0}],
  };
}

function sample(kind) {
  const path=`tmp/gen/${prefix}-${kind}`;
  fs.rmSync(`${path}-meta.json`,{force:true});
  const bend=kind==='bend', fluid=kind!=='solid';
  const h=bend ? 1600 : fluid ? 2400 : 5200;
  const layers=(bend ? [0] : [0,h]).map(base=>({base,h}));
  const upperShift=kind==='water' ? 1600 : 0;
  const bounds=bend ? {minX:0,maxX:1600,minY:0,maxY:1600} : {minX:0,maxX:1600,minY:-800,maxY:2400+upperShift};
  const extras=layers.flatMap(({base})=>addFloor(schema,{bounds,base,serial}).tiles);
  const machines=[], layout={layers,machines:[]};
  let request,intent;
  if (bend) {
    const points=[{x:200,y:400,z:200},{x:1200,y:400,z:200},{x:1200,y:400,z:1200}];
    const result=addPipes(schema,{serial,links:[{item:'water',points}]});
    check(result.problems);
    extras.push(...result.pipes);
  } else {
    const recipes=fluid ? [['packager','unpackage-water'],['packager','packaged-water']]
      : [['smelter','iron-ingot'],['constructor-id','iron-plate']];
    const [from,to]=recipes.map(([slug,recipe],layer)=>{
      const position={x:400,y:400+layer*upperShift,z:layers[layer].base};
      const m=buildMachine(schema,game,{slug,recipe,clock:1,position,serial:serial()});
      machines.push(m);
      layout.machines.push({slug,layer,instance:m.instanceName});
      const ports=collectPorts({objects:m.objects,bounds});
      const [port]=ports[(fluid?'fluid':'solid')+(layer?'In':'Out')];
      return {...port,entry:{group:layer,layer,objects:m.objects.map(o=>o.instanceName)}};
    });
    const base=machines.concat(extras).flatMap(e=>e.objects);
    const placements=routeSpace(layout,game,base).boxes.slice(0,2).map((aabb,layer)=>({aabb,layer,baseZ:layers[layer].base,row:0}));
    const power=addPower(schema,{machines,placements,bounds,game,aisle:2400,serial});
    check(power.problems);
    extras.push(...power.poles,...power.wires);
    // 下层回收空罐，副产水送到上层重新灌装。
    const item=fluid?'water':'iron-ingot';
    request={item,fluid,pump:fluid,from:[from],to:[to]};
    const {points,passthroughs}=fluid ? waterRoute(from,to,h)
      : planRoutes([request],layout,game,[...base,...power.poles.flatMap(e=>e.objects)])[0];
    if (passthroughs.length!==1) throw new Error(`${item} 小样未经过一处穿孔`);
    intent={item,fluid,fromGroup:0,toGroup:1,fromPort:portId(from),toPort:portId(to),points,passthroughs};
    const link={item,points,passthroughs,flow:1200,pump:fluid,from:{entity:machines[0],port:from.name},to:{entity:machines[1],port:to.name}};
    const options={serial,links:[link]};
    const result=fluid ? addPipes(schema,options) : addBelts(schema,game,options);
    check(result.problems);
    extras.push(...result.passthroughs);
    if (fluid) {
      const wires=powerPumps(schema,result.pumps,power.poles.flatMap(e=>e.objects),layers,serial);
      extras.push(...result.pipes,...result.pumps,{objects:wires});
    } else extras.push(...result.belts,...result.lifts);
  }
  const {sbp,cfg}=write(assemble(schema,game,[...machines,...extras],{z:Math.ceil(h*layers.length/800)+1}));
  check(verify(schema,game,sbp,cfg,machines,extras));
  const blueprint=Parser.ParseBlueprintFiles(kind,sbp.buffer,cfg.buffer,{throwErrors:true});
  const {objects}=blueprint;
  auditPower(objects,layers);
  if (bend) {
    const pipe=objects.find(o=>o.properties?.mSplineData);
    const nodes=worldNodes(pipe);
    if (v46SplineIssue(pipe) || nodes.length!==4 || splineMinRadius(nodes)<PIPE_MIN_R) throw new Error('弯管回读异常');
  } else {
    const names=new Set(machines.flatMap(m=>m.objects.map(o=>o.instanceName)));
    const base=objects.filter(o=>names.has(o.instanceName)||/\/Foundation\/|Build_Power/.test(o.typePath));
    const added=objects.filter(o=>!base.includes(o));
    const {routes}=auditRoutes([request],[intent],base,added);
    auditSpace(routes,routeSpace(layout,game,base));
  }
  fs.mkdirSync('tmp/gen',{recursive:true});
  fs.writeFileSync(`${path}.sbp`,sbp);
  fs.writeFileSync(`${path}.sbpcfg`,cfg);
  const audits=['verify','auditPower',...(bend?['v46SplineIssue','splineMinRadius']:['auditRoutes','auditSpace'])];
  publish(path,{kind:'sample',parameters:{prefix,kind},blueprint,gameVersion:game.version,audits,
    checks:[['check-blueprint',`${path}.sbp`]]});
}

for (const kind of ['bend','solid','water']) sample(kind);
