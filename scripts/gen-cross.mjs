// node scripts/gen-cross.mjs <wired.sbp> --name <布局名> [--csv <文件>] [--all-layers] [--dir <目录>]
import fs from 'node:fs';
import { auditAndCopy, outputName } from './blueprint-output.mjs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { buildMaterialFlow } from '../src/lib/material-flow.js';
import { checkLayoutMap, crossRequests, flowReport, portId } from '../src/lib/routing-ports.js';
import { connectionIssues } from '../src/lib/ports.js';
import { planRoutes } from '../src/lib/layer-assign.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { powerPumps } from '../src/lib/power.js';
import { assemble, write } from '../src/lib/blueprint.js';

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i+1] : fallback;
};
const ab = f => new Uint8Array(fs.readFileSync(f)).buffer;
const json = f => JSON.parse(fs.readFileSync(f,'utf8'));

function generate() {
  const input = process.argv[2];
  if (!input || !/\.sbp$/i.test(input)) throw new Error('需要组内蓝图 <wired.sbp> --name <布局名> [--csv <文件>] [--all-layers]');
  const name = outputName(argOf('name','wired'));
  const all = process.argv.includes('--all-layers');
  const stem = `${name}${all ? '-all' : ''}-cross`;
  const out = `tmp/gen/${stem}`;
  const layoutPath = `tmp/${name}-layout.json`;
  const csv = argOf('csv','demo/factoriolab_list 核电优化配方.csv');
  const layout = json(layoutPath), game = json('src/data/game.json'), schema = json('src/data/schema.json');
  const {objects} = Parser.ParseBlueprintFiles('v',ab(input),ab(input.replace(/\.sbp$/i,'.sbpcfg')),{throwErrors:true});
  checkLayoutMap(layout,objects,game);
  const model = buildMaterialFlow(fs.readFileSync(csv,'utf8'),game,layout.entries,objects);
  const {flow,problems} = model;
  problems.push(...connectionIssues(objects));
  if (problems.length) throw new Error(problems.slice(0,5).join('；'));
  const requests = crossRequests(flow,layout.entries,objects,game,all);
  const routes = planRoutes(requests,layout,game,objects);
  const byName = new Map(objects.map(o=>[o.instanceName,o]));
  const endpoint = p => ({entity:{instanceName:p.host.instanceName,objects:[p.host,byName.get(portId(p))]},port:p.name});
  let next = 810000;
  const serial = () => next++;
  const added = [], intent = [], pumps = [];
  for (const r of routes) {
    const link = {from:endpoint(r.from),to:endpoint(r.to),points:r.points,passthroughs:r.passthroughs,item:r.item,pump:r.pump,flow:1200};
    const options = {links:[link],serial};
    const result = r.fluid ? addPipes(schema,options) : addBelts(schema,game,options);
    if (result.problems.length) throw new Error(`${r.item}: ${result.problems.join('；')}`);
    const entities = r.fluid ? [...result.pipes,...result.pumps] : [...result.belts,...result.lifts];
    added.push(...[...entities,...result.passthroughs].flatMap(e=>e.objects));
    if (r.fluid) pumps.push(...result.pumps);
    const a = r.from.entry, b = r.to.entry;
    intent.push({item:r.item,fluid:r.fluid,fromGroup:a.group,toGroup:b.group,fromItem:a.item,toItem:b.item,
      sameLayer:a.layer===b.layer,fromLayer:a.layer,toLayer:b.layer,fromPort:portId(r.from),toPort:portId(r.to),points:r.points,passthroughs:r.passthroughs});
  }
  for (const o of objects) if (o.transform && /Build_PipelinePump/.test(o.typePath)) {
    pumps.push({instanceName:o.instanceName,objects:[o,byName.get(`${o.instanceName}.PowerInput`)]});
  }
  const wires = powerPumps(schema,pumps,objects,layout.layers,serial);
  added.push(...wires);
  const points = [...objects.filter(o=>o.transform).map(o=>o.transform.translation),...routes.flatMap(r=>r.points)];
  const xs = points.map(p=>p.x), ys = points.map(p=>p.y);
  const bounds = {minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)};
  const z = Math.ceil(Math.max(...layout.layers.map(l=>l.base+l.h))/800)+2;
  const {sbp,cfg} = write(assemble(schema,game,[{objects:[...objects,...added]}],{bounds,z}));
  fs.mkdirSync('tmp/gen',{recursive:true});
  fs.writeFileSync(`${out}.sbp`,sbp);
  fs.writeFileSync(`${out}.sbpcfg`,cfg);
  fs.writeFileSync(`${out}-links.json`,JSON.stringify(intent,null,1));
  fs.writeFileSync(`${out}-flow.json`,JSON.stringify(flowReport(model,game,all),null,2));
  const same = intent.filter(r=>r.sameLayer).length;
  console.log(`同层 ${same}，跨层 ${routes.length-same}，管线 ${intent.filter(r=>r.fluid).length}，补接泵电线 ${wires.length}`);
  auditAndCopy(`${out}.sbp`, [
    ['check-blueprint',`${out}.sbp`],
    ['check-cross',`${out}.sbp`,input,layoutPath,csv,...(all?['--all-layers']:[])],
  ], argOf('dir'));
  console.log(`已写出 ${out}.sbp（${objects.length+added.length} 对象）`);
}

if (process.argv[1]?.endsWith('gen-cross.mjs')) {
  try { generate(); }
  catch (error) { console.error(`跨组生成失败，未复制到游戏目录：${error.message}`); process.exitCode=2; }
}
