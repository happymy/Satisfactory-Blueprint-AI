// node scripts/gen-cross.mjs <wired.sbp> --name <布局名> [--csv <文件>] [--all-layers | --edge-ports] [--dir <目录>]
import fs from 'node:fs';
import { runGenerator } from './blueprint-output.mjs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { buildMaterialFlow } from '../src/lib/material-flow.js';
import { checkLayoutMap, crossPlan, portId } from '../src/lib/routing-ports.js';
import { addSign, edgeSign, smallSign } from '../src/lib/sign.js';
import { connectionIssues } from '../src/lib/ports.js';
import { planRoutes } from '../src/lib/layer-assign.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { powerPumps } from '../src/lib/power.js';
import { assemble, write } from '../src/lib/blueprint.js';

const json = f => JSON.parse(fs.readFileSync(f,'utf8'));

if (process.argv[1]?.endsWith('gen-cross.mjs')) runGenerator('cross', ({input,out,layoutPath,csv,all,edge,requireSupply,stage,read}) => {
  stage('跨组布线');
  const ab = f => new Uint8Array(read(f)).buffer;
  const layout = JSON.parse(read(layoutPath).toString('utf8')), game = json('src/data/game.json'), schema = json('src/data/schema.json');
  const {objects} = Parser.ParseBlueprintFiles('v',ab(input),ab(input.replace(/\.sbp$/i,'.sbpcfg')),{throwErrors:true});
  checkLayoutMap(layout,objects,game);
  stage('CSV');
  const model = buildMaterialFlow(read(csv).toString('utf8'),game,layout.entries,objects);
  const {problems} = model;
  if (problems.length) throw new Error(problems.slice(0,5).join('；'));
  stage('跨组布线');
  problems.push(...connectionIssues(objects));
  if (problems.length) throw new Error(problems.slice(0,5).join('；'));
  const {requests,report,space}=crossPlan(model,layout,objects,game,all,edge,schema);
  const routes = planRoutes(requests,layout,game,objects,space);
  const byName = new Map(objects.map(o=>[o.instanceName,o]));
  const endpoint = p => p.open ? null : {entity:{instanceName:p.host.instanceName,objects:[p.host,byName.get(portId(p))]},port:p.name};
  let next = 810000;
  const serial = () => next++;
  const added = [], intent = [], pumps = [], inletPumps = [];
  for (const r of routes) {
    const link = {from:endpoint(r.from),to:endpoint(r.to),points:r.points,passthroughs:r.passthroughs,item:r.item,pump:r.pump,edge:r.edge,flow:1200};
    const options = {links:[link],serial};
    const result = r.fluid ? addPipes(schema,options) : addBelts(schema,game,options);
    if (result.problems.length) throw new Error(`${r.item}: ${result.problems.join('；')}`);
    const entities = r.fluid ? [...result.pipes,...result.pumps] : [...result.belts,...result.lifts];
    added.push(...[...entities,...result.passthroughs].flatMap(e=>e.objects));
    if (r.fluid) (r.edge==='in'?inletPumps:pumps).push(...result.pumps);
    const extra={};
    if (edge && !r.edge) Object.assign(extra,{rate:r.rate,fromBus:r.from.bus,toBus:r.to.bus});
    if (r.edge) {
      const input=r.edge==='in', port=input?r.from:r.to;
      const sign=addSign(smallSign,{...edgeSign(r,port.pos),serial:serial()});
      added.push(...sign.objects);
      const chain=r.fluid?result.pipes:result.belts;
      extra.edge=r.edge;
      extra.rate=r.rate;
      extra.sign=sign.instanceName;
      extra.openPort=`${chain.at(input?0:-1).instanceName}.${r.fluid?'PipelineConnection':'ConveyorAny'}${input?0:1}`;
    }
    const a = r.from.entry, b = r.to.entry;
    intent.push({item:r.item,fluid:r.fluid,fromGroup:a.group,toGroup:b.group,fromItem:a.item,toItem:b.item,...extra,
      sameLayer:a.layer===b.layer,fromLayer:a.layer,toLayer:b.layer,fromPort:r.from.open?extra.openPort:portId(r.from),
      toPort:r.to.open?extra.openPort:portId(r.to),points:r.points,passthroughs:r.passthroughs});
  }
  for (const o of objects) if (o.transform && /Build_PipelinePump/.test(o.typePath)) {
    pumps.push({instanceName:o.instanceName,objects:[o,byName.get(`${o.instanceName}.PowerInput`)]});
  }
  const wires = powerPumps(schema,[...pumps,...inletPumps],objects,layout.layers,serial,new Set(inletPumps.map(p=>p.instanceName)),layout.mainPole);
  added.push(...wires);
  const points = [...objects.filter(o=>o.transform).map(o=>o.transform.translation),...routes.flatMap(r=>r.points)];
  const xs = points.map(p=>p.x), ys = points.map(p=>p.y);
  const bounds = {minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)};
  const z = Math.ceil(Math.max(...layout.layers.map(l=>l.base+l.h))/800)+2;
  stage('写回或复制');
  const blueprint = assemble(schema,game,[{objects:[...objects,...added]}],{bounds,z});
  const {sbp,cfg} = write(blueprint);
  fs.mkdirSync('tmp/gen',{recursive:true});
  fs.writeFileSync(`${out}.sbp`,sbp);
  fs.writeFileSync(`${out}.sbpcfg`,cfg);
  fs.writeFileSync(`${out}-links.json`,JSON.stringify(intent,null,1));
  fs.writeFileSync(`${out}-flow.json`,JSON.stringify(report,null,2));
  const mains = intent.filter(r=>!r.edge), same = mains.filter(r=>r.sameLayer).length;
  console.log(`同层 ${same}，跨层 ${mains.length-same}，管线 ${mains.filter(r=>r.fluid).length}，补接泵电线 ${wires.length}`);
  console.log(`对象 ${objects.length+added.length}`);
  return {blueprint,gameVersion:game.version,checks:[
    ['check-blueprint',`${out}.sbp`],
    ['check-cross',`${out}.sbp`,input,layoutPath,csv,...(edge?['--edge-ports']:all?['--all-layers']:[]),
      ...(requireSupply?['--require-supply']:[])],
  ]};
});
