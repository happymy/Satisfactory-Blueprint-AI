import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { beltNets } from '../src/lib/prune-empty-nets.js';
import { pipeNets } from '../src/lib/ports.js';
import { assemble, write } from '../src/lib/blueprint.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes, splineMinRadius } from '../src/lib/pipe.js';
import { worldNodes } from '../src/lib/layer-assign.js';
import { machineReportHash, publish } from '../scripts/blueprint-output.mjs';

const fingerprint = file => ({name:path.basename(file),sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex')});
const pair = base => ['.sbp','.sbpcfg'].map(ext=>fingerprint(base+ext));
function metadata(base,stage) {
  const text=fs.readFileSync(`${base}-meta.json`,'utf8');
  assert.ok(!text.includes(JSON.stringify(process.cwd()).slice(1,-1)));
  const record=JSON.parse(text);
  assert.equal(record.stage,stage);
  assert.equal(record.gameVersion,'1.2');
  assert.equal(record.gameVerified,false);
  const read=ext=>new Uint8Array(fs.readFileSync(`${base}.${ext}`)).buffer;
  const bp=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
  assert.equal(record.objectCount,bp.objects.length);
  assert.deepEqual(record.blueprint,{saveVersion:bp.header.saveVersion,buildVersion:bp.header.buildVersion});
  assert.deepEqual(record.outputs.slice(0,2),pair(base));
  return record;
}

test('v46 弯管和弯带回读：样条字节数随点数变化，穿孔槽只对应两端', () => {
  const read=ext=>new Uint8Array(fs.readFileSync(`blueprints/satble test2/6 精炼厂 x3 L4 G2.${ext}`)).buffer;
  const real=Parser.ParseBlueprintFiles('sample',read('sbp'),read('sbpcfg'),{throwErrors:true});
  const ref=real.objects.find(o=>o.properties?.mSnappedPassthroughs && o.properties.mSplineData?.values.length===5);
  assert.equal(ref.properties.mSplineData.structTag.binarySize,1470);
  const schema=JSON.parse(fs.readFileSync('src/data/schema.json','utf8'));
  const game=JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
  let n=0;
  const serial=()=>++n;
  const points=[{x:0,y:0,z:0},{x:800,y:0,z:0},{x:800,y:800,z:0}];
  const {belts}=addBelts(schema,game,{serial,links:[{points,flow:1200}]});
  const {pipes}=addPipes(schema,{serial,links:[{points:[...points,{x:800,y:800,z:800}],item:'water'}]});
  const {sbp,cfg}=write(assemble(schema,game,[...belts,...pipes]));
  const back=Parser.ParseBlueprintFiles('test',sbp.buffer,cfg.buffer,{throwErrors:true});
  const [belt,pipe]=back.objects.filter(o=>o.properties?.mSplineData).map(o=>o.properties);
  assert.equal(back.header.saveVersion,real.header.saveVersion);
  assert.deepEqual([belt,pipe].map(o=>o.mSplineData.values.length),[4,6]);
  assert.deepEqual([belt,pipe].map(o=>o.mSplineData.structTag.binarySize),[1176,1764]);
  assert.deepEqual(pipe.mSnappedPassthroughs.values,ref.properties.mSnappedPassthroughs.values);
});

function withRoutingSamples(args, check) {
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/sample-test-'), name=dir.slice(4);
  const base=`tmp/gen/${name}`;
  const read=(kind,ext)=>new Uint8Array(fs.readFileSync(`${base}-${kind}.${ext}`)).buffer;
  const load=kind=>Parser.ParseBlueprintFiles(kind,read(kind,'sbp'),read(kind,'sbpcfg'),{throwErrors:true}).objects;
  try {
    const run=spawnSync(process.execPath,['scripts/gen-routing-samples.mjs',name,...args],{encoding:'utf8'});
    assert.equal(run.status,0,run.stdout+run.stderr);
    check(load,base);
  } finally {
    for (const kind of ['bend','solid','water']) for (const ext of ['.sbp','.sbpcfg','-meta.json']) fs.rmSync(`${base}-${kind}${ext}`,{force:true});
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

test('三张游戏验证小样回读：水平转竖直、两层铁锭中继与带泵直通水管', () => {
  withRoutingSamples([], (load,base)=>{
    const bend=load('bend').filter(o=>o.properties?.mSplineData);
    assert.equal(bend.length,1);
    const elbow=worldNodes(bend[0]);
    assert.deepEqual(elbow.map(n=>n.p),[
      {x:200,y:400,z:200},{x:1101.581904,y:400,z:200},{x:1200,y:400,z:299.987483},{x:1200,y:400,z:1200},
    ]);
    assert.ok(elbow[0].leave.x>0 && elbow.at(-1).arrive.z>0);
    const solid=load('solid'),water=load('water');
    for (const objects of [solid,water]) {
      assert.equal(objects.filter(o=>o.properties?.mCurrentRecipe).length,2);
      assert.equal(new Set(objects.filter(o=>o.typePath.includes('/Foundation/')).map(o=>o.transform.translation.z)).size,2);
    }
    for (const [objects,kind] of [[solid,'Lift'],[water,'Pipe']]) {
      const holes=objects.filter(o=>o.typePath.endsWith(`.Build_FoundationPassthrough_${kind}_C`));
      assert.equal(holes.length,1);
      const hole=holes[0];
      assert.equal(hole.transform.translation.z,kind==='Lift'?5150:2350);
      for (const key of ['mBottomSnappedConnection','mTopSnappedConnection']) {
        const port=objects.find(o=>o.instanceName===hole.properties[key].value.pathName);
        const actor=objects.find(o=>o.instanceName===port.parentEntityName);
        assert.equal(actor.properties.mSnappedPassthroughs.values[Number(port.instanceName.at(-1))].pathName,hole.instanceName);
      }
    }
    for (const pipe of [...bend,...water.filter(o=>o.properties?.mSplineData)]) {
      const path=worldNodes(pipe);
      if (path.length>2) assert.ok(Math.abs(splineMinRadius(path)-96.029)<0.001);
    }
    const pumps=water.filter(o=>o.transform&&/Build_PipelinePump/.test(o.typePath));
    assert.equal(pumps.length,1);
    const hole=water.find(o=>o.typePath.endsWith('.Build_FoundationPassthrough_Pipe_C')).transform.translation;
    const pump=pumps[0].transform.translation;
    assert.ok(pump.x===hole.x && pump.y===hole.y && pump.z<hole.z);
    const pipes=water.filter(o=>o.properties?.mSplineData).map(worldNodes).sort((a,b)=>a[0].p.z-b[0].p.z);
    assert.deepEqual(pipes.map(nodes=>nodes.length),[4,2,4]);
    const nodes=pipes.flat();
    assert.ok(nodes.every(({p})=>p.x===hole.x));
    assert.ok(nodes.every(({p},i)=>!i || (p.y>=nodes[i-1].p.y && p.z>=nodes[i-1].p.z)));
    assert.ok(water.some(o=>o.instanceName.endsWith('.PowerInput') && o.properties?.mWires?.values.length===1));
    for (const kind of ['bend','solid','water']) {
      const record=metadata(`${base}-${kind}`,'sample');
      assert.equal(record.parameters.kind,kind);
      assert.ok(record.audits.includes('check-blueprint'));
      assert.ok(record.audits.includes(kind==='bend'?'splineMinRadius':'auditSpace'));
    }
  });
});

test('test-p 并排保留原管并复现实测上弯，跨层水管只换两个弯头', () => {
  withRoutingSamples(['--test-p'], (load,base)=>{
    const pipes=objects=>objects.filter(o=>o.properties?.mSplineData).map(worldNodes).sort((a,b)=>a[0].p.y-b[0].p.y || a[0].p.z-b[0].p.z);
    const bend=load('bend'), pair=pipes(bend);
    assert.deepEqual(pair.map(n=>n.length),[4,6]);
    const [control,hand]=pair;
    const close=(actual,expected)=>assert.ok(Math.abs(actual-expected)<0.001,`${actual} ≠ ${expected}`);
    const read=ext=>new Uint8Array(fs.readFileSync(`blueprints/satble test2/test-p.${ext}`)).buffer;
    const sample=Parser.ParseBlueprintFiles('test-p',read('sbp'),read('sbpcfg'),{throwErrors:true});
    const [manual]=pipes(sample.objects).filter(nodes=>nodes.length===7);
    const [, ,a,b]=manual;
    close(hand[2].p.x-hand[3].p.x,a.p.x-b.p.x);
    close(hand[3].p.z-hand[2].p.z,b.p.z-a.p.z);
    close(hand[2].leave.x,a.leave.x);
    close(hand[3].arrive.z,b.arrive.z);
    const coords=nodes=>nodes.map(({p})=>[p.x,p.y,p.z].map(v=>+v.toFixed(3)));
    assert.deepEqual(coords(control),[[200,400,200],[900,400,200],[1200,400,500],[1200,400,1200]]);
    close(splineMinRadius(control),296.523);
    assert.deepEqual(coords(hand),[[900,1200,175],[800,1200,175],[278.418,1200,175],
      [180,1200,274.987],[180,1200,1050],[180,1200,1150]]);
    close(hand[2].leave.x,-163.835);
    close(hand[3].arrive.z,163.835);
    close(hand[1].leave.x,-260.779);
    close(hand[4].arrive.z,387.500);
    assert.equal(bend.filter(o=>o.properties?.mConnectedComponent?.value.pathName).length,0);
    const water=load('water'),runs=pipes(water);
    assert.deepEqual(runs.map(n=>n.length),[4,2,4]);
    const [lower,straight,upper]=runs;
    assert.deepEqual(coords(lower),[[400,750,375],[400,1101.582,375],[400,1200,474.987],[400,1200,775]]);
    assert.deepEqual(coords(straight),[[400,1200,775],[400,1200,2325]]);
    assert.deepEqual(coords(upper),[[400,1200,2375],[400,1200,2675.013],[400,1298.418,2775],[400,1620,2775]]);
    for (const nodes of [hand,lower,upper]) close(splineMinRadius(nodes),96.029);
    const pump=water.find(o=>o.transform && /Build_PipelinePump/.test(o.typePath));
    assert.deepEqual(pump.transform.translation,{x:400,y:1200,z:775});
    assert.equal(water.find(o=>o.instanceName===`${pump.instanceName}.PowerInput`).properties.mWires.values.length,1);
    const hole=water.find(o=>o.typePath.endsWith('.Build_FoundationPassthrough_Pipe_C'));
    assert.deepEqual(hole.transform.translation,{x:400,y:1200,z:2350});
    for (const kind of ['bend','water']) {
      const record=metadata(`${base}-${kind}`,'sample');
      assert.equal(record.parameters.testP,true);
      assert.ok(record.audits.includes('auditSpace'));
    }
  });
});

const csv = `export
Item,Items,Recipe,Machine
aluminum-ingot,600,aluminum-ingot-pure,smelter
uranium-waste,25,uranium-waste,nuclear-power-plant
plutonium-waste,5,plutonium-waste,nuclear-power-plant`;

test('生成命令区分参数、前置输入、CSV、模板、布局和写回失败', async t => {
  fs.mkdirSync('tmp/gen',{recursive:true});
  const dir=fs.mkdtempSync('tmp/errors-'), name=dir.slice(4), file=`${dir}/input.csv`, out=`tmp/gen/${name}.sbp`;
  const cases=[
    ['缺参数值',2,'gen-group',file,'--dir'],
    ['无效宽度',2,'gen-group',file,'--size','0'],
    ['缺布局',2,'gen-wire',out],
    ['跨组缺 CSV 参数值',2,'gen-cross',out,'--csv'],
    ['CSV 格式',3,'gen-group',file],
    ['CSV 配方',3,'gen-group',file],
    ['CSV 产量',3,'gen-group',file],
    ['无可用模板',4,'gen-group',file,'--tpl-dir',dir],
    ['只有原料无法布局',5,'gen-group',file],
    ['无法写出蓝图',8,'gen-group',file],
  ];
  const inputs={'CSV 格式':'bad','CSV 配方':csv.replace('aluminum-ingot-pure','missing'),
    'CSV 产量':csv.replace(',600,',',bad,'),'只有原料无法布局':'export\nItem,Items,Recipe,Machine\nwater,120,water,water-extractor'};
  try {
    for (const [label,code,script,input,...args] of cases) await t.test(label,()=>{
      fs.rmSync(out,{force:true});
      fs.rmSync(`${out}cfg`,{force:true});
      fs.writeFileSync(file,inputs[label] ?? csv);
      if (code===8) fs.mkdirSync(out);
      const result=spawnSync(process.execPath,[`scripts/${script}.mjs`,input,'--name',name,...args],{encoding:'utf8'});
      assert.equal(result.status,code,result.stderr);
      assert.match(result.stderr,/失败/);
      assert.equal(fs.existsSync(`${out}cfg`),false);
    });
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
    fs.rmSync(out,{recursive:true,force:true});
    fs.rmSync(`${out}cfg`,{force:true});
  }
});

test('同名布局漏传 --dump 时保留原文件，组内布线拒绝旧产品映射并可恢复',()=>{
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/redump-'), name=dir.slice(4), file=`${dir}/input.csv`;
  const base=`tmp/gen/${name}`, map=`tmp/${name}-layout.json`, dest=`${dir}/export`;
  const files=[`${base}.sbp`,`${base}.sbpcfg`,map,`${base}-meta.json`];
  const wire=(...args)=>spawnSync(process.execPath,['scripts/gen-wire.mjs',`${base}.sbp`,'--name',name,...args],{encoding:'utf8'});
  const generate=(item,...args)=>{
    fs.writeFileSync(file,`export\nItem,Items,Recipe,Machine\n${item},30,${item},smelter`);
    return spawnSync(process.execPath,['scripts/gen-group.mjs',file,'--name',name,...args],{encoding:'utf8'});
  };
  try {
    const first=generate('iron-ingot','--dump');
    assert.equal(first.status,0,first.stderr);
    const iron=fs.readFileSync(map);
    assert.equal(JSON.parse(iron).entries[0].item,'iron-ingot');
    const previous=files.map(fingerprint);
    const retry=generate('copper-ingot','--dir',dest);
    assert.equal(retry.status,2,retry.stderr);
    assert.match(retry.stderr,/--dump/);
    assert.equal(fs.existsSync(dest),false);
    assert.deepEqual(files.map(fingerprint),previous);
    const updated=generate('copper-ingot','--dump');
    assert.equal(updated.status,0,updated.stderr);
    const copper=fs.readFileSync(map);
    assert.equal(JSON.parse(copper).entries[0].item,'copper-ingot');
    const group=metadata(base,'group');
    assert.deepEqual(group.outputs.at(-1),fingerprint(map));

    fs.writeFileSync(map,iron);
    const stale=wire('--dir',dest);
    assert.equal(stale.status,6,stale.stdout+stale.stderr);
    assert.match(stale.stderr,/iron-ingot/);
    assert.equal(fs.existsSync(`${base}-wired-meta.json`),false);
    assert.equal(fs.existsSync(dest),false);

    fs.writeFileSync(map,copper);
    const valid=wire();
    assert.equal(valid.status,0,valid.stderr);
    assert.deepEqual(metadata(`${base}-wired`,'wire').inputs,group.outputs);
  } finally {
    for (const f of files) fs.rmSync(f,{force:true});
    for (const ext of ['.sbp','.sbpcfg','-meta.json']) fs.rmSync(`${base}-wired${ext}`,{force:true});
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('蓝图对已复制后临时目录清理失败只告警，保留成功记录', t=>{
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/cleanup-'), out=`${dir}/plan`, dest=`${dir}/export`;
  const rm=fs.rmSync;
  try {
    fs.writeFileSync(`${out}.sbp`,'a');
    fs.writeFileSync(`${out}.sbpcfg`,'b');
    const warn=t.mock.method(console,'warn',()=>{});
    t.mock.method(fs,'rmSync',(file,options)=>{
      if (path.basename(file).startsWith('.blueprint-')) throw new Error('busy');
      return rm(file,options);
    });
    publish(out,{kind:'wire',checks:[],blueprint:{header:{},objects:[]}},dest);
    assert.deepEqual(pair(`${dest}/plan`),pair(out));
    assert.ok(fs.existsSync(`${out}-meta.json`));
    assert.match(warn.mock.calls[0].arguments[0],/busy/);
  } finally { rm(dir,{recursive:true,force:true}); }
});

test('复制目标与实际使用的模板重名时不允许覆盖',()=>{
  fs.mkdirSync('tmp',{recursive:true});
  const name='1 冶炼器', base=`tmp/gen/${name}`;
  const outputs=['.sbp','.sbpcfg','-meta.json'].map(ext=>base+ext);
  assert.ok(outputs.every(file=>!fs.existsSync(file)),'已有同名产物，保留原文件');
  const dir=fs.mkdtempSync('tmp/template-'), file=`${dir}/test.csv`;
  try {
    fs.writeFileSync(file,'export\nItem,Items,Recipe,Machine\niron-ingot,30,iron-ingot,smelter');
    for (const ext of ['.sbp','.sbpcfg']) fs.copyFileSync(`blueprints/satble test2/${name}${ext}`,`${dir}/${name}${ext}`);
    const expected=pair(`${dir}/${name}`);
    const result=spawnSync(process.execPath,['scripts/gen-group.mjs',file,'--name',name,'--dir',dir,'--tpl-dir',dir],{encoding:'utf8'});
    assert.equal(result.status,2,result.stderr);
    assert.deepEqual(pair(`${dir}/${name}`),expected);
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
    for (const file of outputs) fs.rmSync(file,{force:true});
  }
});

function removeRun(dir,name) {
  fs.rmSync(dir,{recursive:true,force:true});
  fs.rmSync(`tmp/${name}-layout.json`,{force:true});
  for (const suffix of ['','-wired','-cross','-all-cross','-edge-cross']) {
    for (const ext of ['.sbp','.sbpcfg','-links.json','-flow.json','-meta.json','-machines.json','-machines.csv','-缺口.csv','-逐机排查.csv','-主干供需.csv']) fs.rmSync(`tmp/gen/${name}${suffix}${ext}`,{force:true});
  }
}

function generateSameLayer(t,rows,header='Item,Items,Recipe,Machine',size=120) {
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/same-layer-'), name=dir.slice(4), file=`${dir}/plan.csv`;
  t.after(()=>removeRun(dir,name));
  const base=`tmp/gen/${name}`;
  const run=(step,input,...args)=>{
    const r=spawnSync(process.execPath,[`scripts/gen-${step}.mjs`,input,'--name',name,...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stdout+r.stderr);
    return r.stdout;
  };
  fs.writeFileSync(file,`export\n${header}\n${rows.join('\n')}`);
  run('group',file,'--dump','--size',String(size));
  run('wire',`${base}.sbp`);
  run('cross',`${base}-wired.sbp`,'--csv',file);
  const {materials}=JSON.parse(fs.readFileSync(`${base}-cross-flow.json`));
  const {machines}=JSON.parse(fs.readFileSync(`tmp/${name}-layout.json`));
  const lines=JSON.parse(fs.readFileSync(`${base}-cross-links.json`));
  const read=stage=>{
    const bytes=ext=>new Uint8Array(fs.readFileSync(`${base}-${stage}.${ext}`)).buffer;
    return Parser.ParseBlueprintFiles('test',bytes('sbp'),bytes('sbpcfg'),{throwErrors:true}).objects;
  };
  const members=bus=>machines.filter(m=>bus.groups.includes(m.group)).map(m=>m.instance).sort();
  const inspect=(edge=false)=>{
    const out=`${base}-${edge?'edge-':''}cross`;
    const result=spawnSync(process.execPath,['scripts/check-cross.mjs',`${out}.sbp`,`${base}-wired.sbp`,
      `tmp/${name}-layout.json`,file,'--machines',...(edge?['--edge-ports']:[])],{encoding:'utf8'});
    assert.equal(result.status,0,result.stdout+result.stderr);
    assert.ok(fs.existsSync(`${out}-machines.json`),'缺少逐机审计结果');
    const report=JSON.parse(fs.readFileSync(`${out}-machines.json`));
    assert.equal(report.machines.length,machines.length);
    assert.ok(report.power.main && report.power.free>=1,'应能从红砖总杆接入');
    assert.equal(report.power.reachedMachines,machines.length);
    assert.equal(report.power.reachedPumps,report.power.pumps);
    assert.ok(report.machines.every(m=>m.pole && m.pos && m.instance));
    assert.ok(fs.readFileSync(`${out}-machines.csv`,'utf8').startsWith('\uFEFF图名,'));
    return report;
  };
  return {materials,members,lines,wired:read('wired'),cross:read('cross'),base,name,file,dir,run,inspect,read};
}

const ironLine=['iron-ingot,30,iron-ingot,smelter','iron-rod,30,iron-rod,constructor-id','iron-ore,30,iron-ore,miner-mk3'];
test('首列重油同时供燃料和石油焦，两台精炼厂的进液口都能追到上游',t=>{
  const {run,base,file,dir,inspect,lines}=generateSameLayer(t,[
    'heavy-oil-residue,80,heavy-oil-residue,refinery','fuel,40,fuel-residual,refinery',
    'petroleum-coke,60,petroleum-coke,refinery','crude-oil,60,crude-oil,oil-extractor',
  ]);
  const oil='heavy-oil-residue';
  assert.equal(lines.filter(l=>l.item===oil).length,1);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {machines,supply}=inspect(true);
  assert.deepEqual(supply.problems,[]);
  const out=`${base}-edge-cross`;
  const branches=JSON.parse(fs.readFileSync(`${out}-flow.json`)).materials[oil].branches;
  assert.equal(branches.filter(b=>b.pump).length,2);
  const bytes=ext=>new Uint8Array(fs.readFileSync(`${out}.${ext}`)).buffer;
  const {objects}=Parser.ParseBlueprintFiles('test',bytes('sbp'),bytes('sbpcfg'),{throwErrors:true});
  for (const link of JSON.parse(fs.readFileSync(`${out}-links.json`)).filter(l=>l.item===oil)) {
    const top=link.points.find(p=>p.z>link.points[0].z);
    const pump=objects.find(o=>o.typePath.endsWith('.Build_PipelinePumpMk2_C') &&
      Math.hypot(o.transform.translation.x-top.x,o.transform.translation.y-top.y,o.transform.translation.z-link.points[0].z-400)<0.1);
    assert.ok(pump,`重油支路 g${link.toGroup} 首泵`);
    assert.equal(objects.find(o=>o.instanceName===`${pump.instanceName}.PowerInput`).properties.mWires.values.length,1);
  }
  const upstream=machines.find(m=>m.item===oil).instance;
  for (const [item,rate] of [['fuel',60],['petroleum-coke',20]]) {
    const input=machines.find(m=>m.item===item).ports.find(p=>p.dir==='in' && p.item===oil);
    assert.equal(input.rate,rate);
    assert.ok(input.targets.some(id=>id.startsWith(upstream+'.')),item);
  }
});

test('无输入转化站仍有有效大牌，激发光子物质只引出成品',t=>{
  const {run,base,file,dir}=generateSameLayer(t,['excited-photonic-matter,150,excited-photonic-matter,converter']);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.deepEqual(links.map(l=>[l.item,l.edge,l.rate]),[['excited-photonic-matter','out',150]]);
});

test('首列双配方铁锭分别供料，合流再分给棒和板，逐机复审按网计量',t=>{
  const {run,base,file,dir,name,inspect}=generateSameLayer(t,[
    'iron-ingot,95,iron-ingot,smelter,iron-ingot:6/19',',,iron-ingot-pure,refinery,iron-ingot:13/19',
    'iron-rod,35,iron-rod,constructor-id','iron-plate,40,iron-plate,constructor-id',
    'iron-ore,65,iron-ore,miner-mk3','water,20,water,water-extractor',
  ],'Item,Items,Recipe,Machine,Outputs');
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {balances,summary,supply}=inspect(true);
  assert.equal(summary.affected,0);
  assert.deepEqual(supply.problems,[]);
  assert.equal(balances.length,1);
  assert.equal(balances[0].production,95);
  assert.ok(Math.abs(balances[0].difference)<0.001);
  const r=spawnSync(process.execPath,['scripts/check-machine-supply.mjs',`${dir}/${name}-edge-cross.sbp`,`${base}-edge-cross.sbp`],{encoding:'utf8'});
  assert.equal(r.status,0,r.stdout+r.stderr);
});

test('超单带的多对多产耗能再次合流，各段均不超带宽',t=>{
  const {run,base,file,dir,name,inspect}=generateSameLayer(t,[
    'iron-ingot,2475,iron-ingot,smelter','iron-ore,2475,iron-ore,miner-mk3',
    'iron-rod,750,iron-rod,constructor-id','iron-plate,1150,iron-plate,constructor-id',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {supply,summary}=inspect(true);
  assert.deepEqual(supply.problems,[]);
  assert.equal(summary.affected,0);
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.ok(links.every(l=>l.rate>0 && l.rate<=1200));
  const r=spawnSync(process.execPath,['scripts/check-machine-supply.mjs',`${dir}/${name}-edge-cross.sbp`,`${base}-edge-cross.sbp`],{encoding:'utf8'});
  assert.equal(r.status,0,r.stdout+r.stderr);
  const result=JSON.parse(r.stdout);
  assert.equal(result.short,0);
  assert.ok(supply.beltShortfalls.length>0);
  assert.equal(result.beltShortfalls,supply.beltShortfalls.length);
  assert.equal(result.beltBuffers,supply.beltBuffers.length);
});

test('三条铜锭带按整机对齐消费组，避免两路余量争用唯一的合流口',t=>{
  const {run,base,file,dir,inspect}=generateSameLayer(t,[
    'copper-ingot,2700,copper-ingot,smelter','copper-ore,2700,copper-ore,miner-mk3',
    'copper-powder,300,copper-powder,constructor-id','copper-sheet,450,copper-sheet,constructor-id',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {supply,summary}=inspect(true);
  assert.deepEqual(supply.problems,[]);
  assert.equal(summary.affected,0);
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.deepEqual(links.filter(l=>l.item==='copper-ingot').map(l=>l.rate).sort((a,b)=>a-b),[750,900,1050]);
});

test('首列单机拆分：铝渣回水与外供物理隔离，少报原水仍拒绝复制',t=>{
  const {run,base,file,dir,name,inspect}=generateSameLayer(t,[
    'alumina-solution,120,alumina-solution,refinery','aluminum-scrap,180,aluminum-scrap,refinery',
    'bauxite,120,bauxite,miner-mk3','coal,60,coal,miner-mk3','water,180,water,water-extractor,water:2/3',
  ],'Item,Items,Recipe,Machine,Outputs');
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {supply,balances,machines}=inspect(true);
  const inputs=machines.filter(m=>m.item==='alumina-solution').map(m=>m.ports.find(p=>p.item==='water'));
  assert.deepEqual(inputs.map(p=>[p.status,Math.round(p.rate)]).sort(),[['connected',60],['edge',120]]);
  assert.equal(balances.find(b=>b.item==='water').external,0);
  assert.ok(Math.abs(supply.raw.find(b=>b.item==='water').demand-120)<0.001);
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.ok(Math.abs(links.find(l=>l.edge && l.item==='water').rate-120)<0.001);
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('water:2/3','water:1/2'));
  const r=spawnSync(process.execPath,['scripts/gen-cross.mjs',`${base}-wired.sbp`,'--name',name,'--csv',file,'--edge-ports','--dir',dir],{encoding:'utf8'});
  assert.equal(r.status,9,r.stdout+r.stderr);
  assert.match(r.stderr,/首列原料不足.*water.*30/);
});
for (const [reason,rows,issue] of [
  ['单台油焦机缺重油',['petroleum-coke,120,petroleum-coke,refinery'],/缺来源.*heavy-oil-residue/],
  ['已接主干不足',['iron-ingot,15,iron-ingot,smelter',...ironLine.slice(1)],/主干供给不足.*iron-ingot.*15/],
  ['首列原料不足',[...ironLine.slice(0,2),'iron-ore,20,iron-ore,miner-mk3'],/首列原料不足.*iron-ore.*10/],
]) test(`首列复制拒绝${reason}，保留旧目标和本地清单`,t=>{
  const {base,name,file,dir}=generateSameLayer(t,rows);
  const dest=`${dir}/${name}-edge-cross`, out=`${base}-edge-cross`;
  for(const ext of ['.sbp','.sbpcfg']) fs.writeFileSync(dest+ext,'previous'+ext);
  const before=pair(dest);
  const r=spawnSync(process.execPath,['scripts/gen-cross.mjs',`${base}-wired.sbp`,'--name',name,'--csv',file,'--edge-ports','--dir',dir],{encoding:'utf8'});
  assert.equal(r.status,9,r.stdout+r.stderr);
  assert.match(r.stderr,issue);
  assert.deepEqual(pair(dest),before);
  assert.equal(fs.existsSync(`${out}-meta.json`),false);
  assert.ok(fs.readFileSync(`${out}-machines.csv`,'utf8').startsWith('\uFEFF图名,'));
  const report=JSON.parse(fs.readFileSync(`${out}-machines.json`));
  assert.match(report.supply.problems.join(),issue);
  if(reason==='已接主干不足') {
    assert.equal(report.summary.affected,0);
    assert.match(r.stderr,/全厂供给不足.*iron-ingot.*15/);
  }
});

test('首列复制完整产线并复审，成品、线路或逐机数据变化后拒绝沿用旧清单',t=>{
  const {base,name,file,dir,run,inspect}=generateSameLayer(t,ironLine);
  const out=`${base}-edge-cross`, dest=`${dir}/${name}-edge-cross`;
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  assert.deepEqual(pair(dest),pair(out));
  assert.deepEqual(inspect(true).supply.problems,[]);
  const check=(source=dest)=>spawnSync(process.execPath,['scripts/check-machine-supply.mjs',`${source}.sbp`,`${out}.sbp`],{encoding:'utf8'});
  const ok=check();
  assert.equal(ok.status,0,ok.stdout+ok.stderr);
  const old=fingerprint(`${out}-逐机排查.csv`);
  const previousReport=fs.readFileSync(out+'-machines.json');
  for (const field of ['coldStartBlocked','beltBuffers','beltShortfalls']) {
    const {checksum,...legacy}=JSON.parse(previousReport);
    if (field==='coldStartBlocked') delete legacy.supply[field];
    else legacy.supply[field].push({item:'iron-ingot'});
    const digest=machineReportHash(...['.sbp','.sbpcfg','-links.json'].map(ext=>fs.readFileSync(out+ext)),legacy);
    fs.writeFileSync(out+'-machines.json',JSON.stringify({...legacy,checksum:digest}));
    const outdated=check();
    assert.equal(outdated.status,1,field+outdated.stdout+outdated.stderr);
    assert.match(outdated.stderr,/逐机清单/);
    assert.deepEqual(fingerprint(`${out}-逐机排查.csv`),old);
  }
  fs.writeFileSync(out+'-machines.json',previousReport);
  for (const [ext,change] of [
    ['-machines.json',data=>{data.machines[0].ports.find(p=>p.item).rate++;}],
    ['-links.json',data=>{data.find(l=>l.edge).rate++;}],
    ['.sbpcfg'],['.sbp'],
  ]) {
    const previous=fs.readFileSync(out+ext);
    if (change) {
      const data=JSON.parse(previous);
      change(data);
      fs.writeFileSync(out+ext,JSON.stringify(data));
    } else fs.appendFileSync(out+ext,'x');
    const bad=check(out);
    assert.equal(bad.status,1,ext+bad.stdout+bad.stderr);
    assert.match(bad.stderr,/逐机清单/);
    assert.deepEqual(fingerprint(`${out}-逐机排查.csv`),old);
    fs.writeFileSync(out+ext,previous);
  }
});

test('首列复制不能把本地排查文件写到输入或目标上',t=>{
  const {base,name,file,dir}=generateSameLayer(t,ironLine);
  const csv=`${base}-edge-cross-machines.csv`;
  fs.copyFileSync(file,csv);
  const before=fingerprint(csv);
  for (const [input,target] of [[csv,dir],[file,'tmp/gen']]) {
    const r=spawnSync(process.execPath,['scripts/gen-cross.mjs',`${base}-wired.sbp`,'--name',name,'--csv',input,'--edge-ports','--dir',target],{encoding:'utf8'});
    assert.equal(r.status,2,r.stdout+r.stderr);
    assert.deepEqual(fingerprint(csv),before);
  }
});

test('首列接线独立生成：同一原料分组、末端产品和副产物均有真实开放端和朝左小牌',t=>{
  const {base,name,file,dir,run,inspect}=generateSameLayer(t,[
    'alumina-solution,630,alumina-solution,refinery',
    'water,945,water,water-extractor',
    'bauxite,630,bauxite,miner-mk3',
  ]);
  const old=pair(`${base}-cross`), wired=`${base}-wired`, out=`${base}-edge-cross`;
  const log=run('cross',`${wired}.sbp`,'--csv',file,'--edge-ports');
  const inspected=inspect(true);
  assert.equal(inspected.summary.edge,12);
  for (const m of inspected.machines) {
    assert.equal(m.ports.find(p=>p.item==='silica').name,'Output1');
    assert.equal(m.ports.find(p=>p.item==='bauxite').name,'Input0');
  }
  assert.deepEqual(pair(`${base}-cross`),old);
  const meta=metadata(out,'cross');
  assert.ok(meta.experimental && meta.parameters.allLayers && meta.parameters.edgePorts);
  const links=JSON.parse(fs.readFileSync(`${out}-links.json`));
  assert.deepEqual(links.map(l=>`${l.edge}:${l.item}:${+l.rate.toFixed(3)}`).sort(),[
    'in:bauxite:300','in:bauxite:330','in:water:450','in:water:495',
    'out:alumina-solution:300','out:alumina-solution:330','out:silica:125','out:silica:137.5',
  ]);
  const load=path=>{
    const bytes=ext=>new Uint8Array(fs.readFileSync(`${path}.${ext}`)).buffer;
    return Parser.ParseBlueprintFiles('test',bytes('sbp'),bytes('sbpcfg'),{throwErrors:true});
  };
  const {objects}=load(out), byName=new Map(objects.map(o=>[o.instanceName,o]));
  const original=new Set(load(wired).objects.map(o=>o.instanceName));
  const pumps=objects.filter(o=>o.transform && /Build_PipelinePump/.test(o.typePath) && !original.has(o.instanceName));
  assert.equal(pumps.length,4);
  for (const inlet of links.filter(l=>l.fluid)) {
    const net=pipeNets(objects).find(n=>n.comps.some(c=>c.instanceName===inlet.openPort));
    const matches=pumps.filter(o=>net.comps.some(c=>c.parentEntityName===o.instanceName));
    assert.equal(matches.length,1);
    assert.equal(matches[0].transform.translation.z,inlet.points[0].z+400);
    assert.equal(byName.get(`${matches[0].instanceName}.PowerInput`).properties.mWires.values.length,1);
  }
  const red=objects.find(o=>o.typePath.includes('Build_Foundation_8x') &&
    o.properties.mCustomizationData?.value.properties.OverrideColorData?.value.properties.PrimaryColor.value.r===1).transform.translation;
  const tiles=objects.filter(o=>o.typePath.includes('Build_Foundation_8x')).map(o=>o.transform.translation);
  const slots=new Set(), labels=[];
  const text=o=>o.properties.mPrefabTextElementSaveData.values.find(s=>s.properties.ElementName.value==='Name').properties.Text;
  for (const l of links) {
    const input=l.edge==='in', port=byName.get(input?l.fromPort:l.toPort);
    assert.ok(port && !port.properties?.mConnectedComponent?.value.pathName);
    assert.ok(port.instanceName.endsWith(input?'0':'1'));
    const nodes=worldNodes(byName.get(port.parentEntityName));
    const {p,leave}=input?nodes[0]:nodes.at(-1);
    assert.ok((input?leave.x:-leave.x)>0 && Math.hypot(leave.y,leave.z)<0.01);
    const tile=tiles.find(v=>v.x===red.x && v.z===red.z && Math.abs(p.x-v.x)<400 && Math.abs(p.y-v.y)<400);
    assert.ok(tile && tile.y>red.y && !slots.has(tile.y));
    slots.add(tile.y);
    const sign=byName.get(l.sign);
    assert.match(sign.typePath,/StandaloneWidgetSign_SmallVeryWide/);
    assert.equal(sign.transform.translation.y,p.y);
    assert.ok(Math.abs(sign.transform.rotation.w*sign.transform.rotation.z-0.5)<0.001);
    labels.push(text(sign).value);
  }
  assert.ok(slots.has(red.y+800));
  assert.deepEqual(labels.sort(),['进 铝土矿 300/min','进 铝土矿 330/min','进 水 450/min','进 水 495/min',
    '出 氧化铝溶液 300/min','出 氧化铝溶液 330/min','出 二氧化硅 125/min','出 二氧化硅 137.5/min'].sort());
  const save=bp=>{
    const {sbp,cfg}=write(bp);
    fs.writeFileSync(`${dir}/bad-cross.sbp`,sbp);
    fs.writeFileSync(`${dir}/bad-cross.sbpcfg`,cfg);
  };
  const bad=`${dir}/bad-cross.sbp`, layout=`tmp/${name}-layout.json`;
  const reject=(change,pattern)=>{
    const bp=load(out), list=structuredClone(links);
    change(bp.objects,list);
    save(bp);
    fs.writeFileSync(`${dir}/bad-cross-links.json`,JSON.stringify(list));
    const result=spawnSync(process.execPath,['scripts/check-cross.mjs',bad,`${wired}.sbp`,layout,file,'--edge-ports'],{encoding:'utf8'});
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.match(result.stderr,pattern);
  };
  const first=links.find(l=>l.edge==='in');
  reject(os=>{os.find(o=>o.instanceName===pumps[0].instanceName).transform.translation.z+=2;},/泵/);
  reject(os=>{
    const port=os.find(o=>o.instanceName===`${pumps[0].instanceName}.Connection1`);
    const downstream=os.find(o=>o.instanceName===port.properties.mConnectedComponent.value.pathName);
    const pipe=os.find(o=>o.instanceName===downstream.parentEntityName);
    pipe.properties.mSplineData.values[0].properties.Location.value.z+=2;
  },/泵/);
  reject(os=>{os.find(o=>o.instanceName===pumps[0].instanceName).typePath='/Script/Wrong.Build_PipelinePumpMk2_C';},/泵/);
  reject(os=>{text(os.find(o=>o.instanceName===first.sign)).value='错牌';},/标牌/);
  reject(os=>{os.find(o=>o.instanceName===first.sign).transform.rotation.z*=-1;},/标牌/);
  reject(os=>{
    const c=os.find(o=>o.instanceName===first.fromPort);
    c.properties.mConnectedComponent=structuredClone(os.find(o=>o.properties?.mConnectedComponent).properties.mConnectedComponent);
  },/互指|占用/);
  reject(os=>os.splice(os.findIndex(o=>o.instanceName===first.fromPort),1),/开放端|组件/);
  reject((os,list)=>list.pop(),/数量|组内端口连接改变/);
  reject((os,list)=>{list[0].rate++;},/流量|物料/);
  // 布局阶段暂不接泵，成品不能沿用这个例外。
  const originalLayout=fs.readFileSync(layout);
  fs.writeFileSync(layout,JSON.stringify({...JSON.parse(originalLayout),pendingPumps:true}));
  reject(os=>{
    const input=os.find(o=>o.instanceName===`${pumps[0].instanceName}.PowerInput`);
    const id=input.properties.mWires.values[0].pathName;
    os.splice(os.findIndex(o=>o.instanceName===id),1);
    for (const o of os) if (o.properties?.mWires)
      o.properties.mWires.values=o.properties.mWires.values.filter(r=>r.pathName!==id);
  },/泵供电/);
  fs.writeFileSync(layout,originalLayout);
  const noRegistration=load(wired);
  const inner=links.find(l=>l.item==='bauxite').toPort;
  const owner=noRegistration.objects.find(o=>o.components?.some(c=>c.pathName===inner));
  owner.components=owner.components.filter(c=>c.pathName!==inner);
  save(noRegistration);
  const unregistered=spawnSync(process.execPath,['scripts/gen-cross.mjs',bad,'--name',name,'--csv',file,'--edge-ports'],{encoding:'utf8'});
  assert.equal(unregistered.status,7,unregistered.stdout+unregistered.stderr);
  assert.match(unregistered.stderr,/bauxite.*端口/);
  const noTiles=load(wired);
  noTiles.objects=noTiles.objects.filter(o=>!o.typePath.includes('Build_Foundation_8x') ||
    o.transform.translation.x!==red.x || o.transform.translation.y===red.y);
  save(noTiles);
  const result=spawnSync(process.execPath,['scripts/gen-cross.mjs',bad,'--name',name,'--csv',file,'--edge-ports'],{encoding:'utf8'});
  assert.equal(result.status,7,result.stdout+result.stderr);
  assert.match(result.stderr,/首列.*砖/);
  assert.match(log,/同层 0，跨层 0/);
});

test('首列同一台搅拌器的水入口和硝酸出口有泵，氮气入口无泵',async t=>{
  const {base,file,run,wired,name,inspect}=generateSameLayer(t,[
    'nitric-acid,30,nitric-acid,blender',
    'water,30,water,water-extractor',
    'nitrogen-gas,120,nitrogen-gas,resource-well-extractor',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports');
  const load=ext=>new Uint8Array(fs.readFileSync(`${base}-edge-cross.${ext}`)).buffer;
  const {objects}=Parser.ParseBlueprintFiles('test',load('sbp'),load('sbpcfg'),{throwErrors:true});
  const nets=pipeNets(objects), original=new Set(wired.map(o=>o.instanceName));
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  const counts={};
  for (const {openPort,item} of links) {
    const net=nets.find(n=>n.comps.some(c=>c.instanceName===openPort));
    counts[item]=net.comps.filter(c=>!original.has(c.instanceName) && c.parentEntityName.includes('PipelinePump') &&
      c.instanceName.endsWith('.Connection0')).length;
  }
  assert.deepEqual(counts,{water:1,'nitrogen-gas':0,'nitric-acid':1});
  const {machines:[machine]}=inspect(true);
  assert.equal(machine.ports.filter(p=>p.status==='spare').length,2);
  for (const link of links) assert.deepEqual(machine.ports.find(p=>p.item===link.item).targets,[link.openPort]);
  const {auditMachines}=await import('../src/lib/machine-audit.js');
  const {buildMaterialFlow}=await import('../src/lib/material-flow.js');
  const game=JSON.parse(fs.readFileSync('src/data/game.json')),layout=JSON.parse(fs.readFileSync(`tmp/${name}-layout.json`));
  const model=buildMaterialFlow(fs.readFileSync(file,'utf8'),game,layout.entries,wired);
  const water=nets.find(n=>n.comps.some(c=>c.instanceName===links.find(l=>l.item==='water').openPort));
  const ends=water.comps.filter(o=>!original.has(o.instanceName) && /PipelinePump.*\.Connection[01]$/.test(o.instanceName));
  assert.equal(ends.length,2);
  const [a,b]=ends.map(o=>o.properties.mConnectedComponent.value);
  const [c,d]=[a,b].map(r=>objects.find(o=>o.instanceName===r.pathName).properties.mConnectedComponent.value);
  [a.pathName,b.pathName]=[b.pathName,a.pathName];
  [c.pathName,d.pathName]=[d.pathName,c.pathName];
  const reversed=auditMachines(objects,layout,model,game,links);
  assert.equal(reversed.machines[0].ports.find(p=>p.item==='water').status,'isolated');
  const inlet=objects.find(o=>o.instanceName===`${machine.instance}.PipeInputFactory`);
  const remote=objects.find(o=>o.instanceName===inlet.properties.mConnectedComponent.value.pathName);
  for (const o of [inlet,remote]) delete o.properties.mConnectedComponent;
  const broken=auditMachines(objects,layout,model,game,links);
  assert.equal(broken.machines[0].ports.find(p=>p.item==='nitrogen-gas').status,'disconnected');
});

test('首列接线保留无下游的副产水出口，即使 CSV 也声明了原料水',t=>{
  const {base,file,run}=generateSameLayer(t,[
    'aluminum-scrap,360,aluminum-scrap,refinery',
    'water,120,water,water-extractor',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports');
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.deepEqual(links.filter(l=>l.item==='water').map(l=>[l.edge,l.rate]),[['out',120]]);
});

test('只有自循环耗水端时副产水单独引出，按全部进水核算首列供料',t=>{
  const {base,file,run,inspect}=generateSameLayer(t,[
    'aluminum-scrap,300,aluminum-scrap-instant,blender','water,10,water,water-extractor',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports');
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  assert.deepEqual(links.filter(l=>l.item==='water').map(l=>[l.edge,l.rate]).sort(),[['in',60],['out',50]]);
  assert.match(inspect(true).supply.problems.join(),/首列原料不足.*water.*50/);
});

test('首列铁锭按 2:1 分给铁棒和铁板，回读实际分流与重新合流，不采用厂内清单流量',async t=>{
  const {base,file,run,dir,name,wired,inspect}=generateSameLayer(t,[
    'iron-ingot,45,iron-ingot,smelter','iron-ore,45,iron-ore,miner-mk3',
    'iron-rod,30,iron-rod,constructor-id','iron-plate,10,iron-plate,constructor-id',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {machines}=inspect(true);
  const arrivals=ms=>Object.fromEntries(ms.map(m=>[m.item,m.ports.find(p=>p.dir==='in').emptyBeltRate]));
  const expected={'iron-ingot':45,'iron-rod':30,'iron-plate':15};
  assert.deepEqual(arrivals(machines),expected);
  const {auditMachines}=await import('../src/lib/machine-audit.js');
  const {buildMaterialFlow}=await import('../src/lib/material-flow.js');
  const game=JSON.parse(fs.readFileSync('src/data/game.json')),layout=JSON.parse(fs.readFileSync(`tmp/${name}-layout.json`));
  const model=buildMaterialFlow(fs.readFileSync(file,'utf8'),game,layout.entries,wired);
  const load=ext=>new Uint8Array(fs.readFileSync(`${base}-edge-cross.${ext}`)).buffer;
  const {objects}=Parser.ParseBlueprintFiles('test',load('sbp'),load('sbpcfg'),{throwErrors:true});
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  for (const l of links) if (!l.edge) l.rate=1;
  assert.deepEqual(arrivals(auditMachines(objects,layout,model,game,links).machines),expected);
  const split=objects.find(o=>o.transform && /AttachmentSplitter_C$/.test(o.typePath) &&
    o.components.filter(c=>/\.Output/.test(c.pathName) && objects.find(v=>v.instanceName===c.pathName).properties.mConnectedComponent).length===3);
  const exit=objects.find(o=>o.instanceName===split.instanceName+'.Output2');
  delete objects.find(o=>o.instanceName===exit.properties.mConnectedComponent.value.pathName).properties.mConnectedComponent;
  delete exit.properties.mConnectedComponent;
  assert.match(auditMachines(objects,layout,model,game,links).supply.problems.join(),/分流/);
  const check=spawnSync(process.execPath,['scripts/check-machine-supply.mjs',`${dir}/${name}-edge-cross.sbp`,`${base}-edge-cross.sbp`],{encoding:'utf8'});
  assert.equal(check.status,0,check.stdout+check.stderr);
});

for (const size of [24,120]) test(`快慢定子机的两种输入都按 2:1 分料，组内成品的原有接线保留（宽 ${size}）`,t=>{
  const {base,file,run,dir,inspect,wired,read}=generateSameLayer(t,[
    'stator,18.75,stator,assembler','steel-pipe,56.25,steel-pipe,constructor-id','wire,150,wire,constructor-id',
    'steel-ingot,84.375,steel-ingot,foundry','copper-ingot,75,copper-ingot,smelter',
    'iron-ore,84.375,iron-ore,miner-mk3','coal,84.375,coal,miner-mk3','copper-ore,75,copper-ore,miner-mk3',
  ],undefined,size);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {machines}=inspect(true);
  const stators=machines.filter(m=>m.item==='stator').sort((a,b)=>b.clock-a.clock);
  for (const [item,rates] of [['steel-pipe',[37.5,18.75]],['wire',[100,50]]])
    assert.deepEqual(stators.map(m=>m.ports.find(p=>p.item===item).emptyBeltRate),rates);
  const byName=new Map(read('edge-cross').map(o=>[o.instanceName,o]));
  for (const o of wired) if (o.properties?.mConnectedComponent)
    assert.deepEqual(byName.get(o.instanceName)?.properties.mConnectedComponent,o.properties.mConnectedComponent);
});

for (const [file,count] of [['demo/factoriolab_list 核电优化配方.csv',7],['doc/factoriolab_list.csv',18]]) {
  test(`全图严格复审：${count} 台核电的燃料、废料与两路副产水均有独立去向`,t=>{
    fs.mkdirSync('tmp',{recursive:true});
    const dir=fs.mkdtempSync('tmp/recycle-'), name=dir.slice(4), base=`tmp/gen/${name}`;
    t.after(()=>removeRun(dir,name));
    for (const [step,input,...args] of [['group',file,'--dump'],['wire',`${base}.sbp`],
      ['cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir]]) {
      const r=spawnSync(process.execPath,[`scripts/gen-${step}.mjs`,input,'--name',name,...args],{encoding:'utf8'});
      assert.equal(r.status,0,r.stdout+r.stderr);
    }
    const {machines,supply,balances}=JSON.parse(fs.readFileSync(`${base}-edge-cross-machines.json`));
    assert.deepEqual(supply.problems,[]);
    assert.deepEqual(supply.coldStartBlocked,[]);
    assert.deepEqual(supply.nuclearFeedback,[]);
    const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
    const inlets=new Map(links.filter(l=>l.edge==='in').map(l=>[l.openPort,l]));
    const waterRate=supply.raw.find(b=>b.item==='water');
    assert.ok(Math.abs(waterRate.demand-(count===7?5509.08204:11909.5))<0.0001);
    if (count===7) for (const [item,ore,rate] of [['iron-ingot','iron-ore',963.07071],['copper-ingot','copper-ore',587.16364]]) {
      const group=machines.filter(m=>m.item===item);
      let ready=0;
      for (const m of group) {
        for (const name of [ore,'water']) {
          const p=m.ports.find(p=>p.item===name && p.dir==='in');
          assert.equal(p.status,'edge',`g${m.group} ${name}`);
          assert.deepEqual(p.targets.map(t=>inlets.get(t)?.item),[name]);
        }
        ready+=m.ports.find(p=>p.item===item && p.dir==='out').rate;
      }
      assert.ok(Math.abs(ready-rate)<0.0001,item);
    }
    if (count===18) {
      const feed=machines.find(m=>m.item==='dark-matter-crystal').ports.find(p=>p.item==='dark-matter-residue');
      assert.ok(feed.targets.some(id=>machines.some(m=>m.item==='dark-matter-residue' && id.startsWith(m.instance+'.'))));
    }
    const plants=machines.filter(m=>m.slug==='nuclear-power-plant');
    assert.equal(plants.length,count);
    const input=(m,item)=>m.ports.find(p=>p.dir==='in' && p.item===item);
    const fuel=m=>m.ports.find(p=>p.name==='Input0');
    for (const m of plants) assert.ok(Math.abs(fuel(m).emptyBeltRate-fuel(m).rate)<0.0001,
      `g${m.group} ${fuel(m).item} ${fuel(m).emptyBeltRate}/${fuel(m).rate}`);
    const rods=machines.filter(m=>m.item==='uranium-fuel-rod').sort((a,b)=>b.clock-a.clock);
    const served=rods.map(m=>plants.filter(t=>fuel(t).targets.some(id=>id.startsWith(m.instance+'.'))).length);
    assert.deepEqual(served,count===7?[3,3,1]:[2,2,2,2,2,2]);
    if (count===7) {
      for (const [i,m] of rods.entries()) {
        const control=input(m,'electromagnetic-control-rod');
        assert.equal(control.targets.length,1);
        const producer=machines.find(t=>control.targets[0].startsWith(t.instance+'.'));
        assert.ok(Math.abs(producer.clock-(i===2?5/22:2.5))<0.0001);
        assert.ok(Math.abs(control.emptyBeltRate-(i===2?10/11:5))<0.0001);
        for (const item of ['encased-uranium-cell','rotor','crystal-oscillator']) {
          const p=input(m,item);
          assert.ok(p.emptyBeltRate>=0.8*p.rate,`g${m.group} ${item} ${p.emptyBeltRate}/${p.rate}`);
        }
      }
      for (const [product,item,min] of [['ai-limiter','plastic',63],['electromagnetic-control-rod','ai-limiter',9],
        ['radio-control-unit','crystal-oscillator',2.5]]) {
        const m=machines.filter(m=>m.item===product).sort((a,b)=>b.clock-a.clock)[0];
        const p=input(m,item);
        assert.ok(p.emptyBeltRate>=min,`${item} → ${product} ${p.emptyBeltRate}/${p.rate}`);
      }
    }
    for (const m of plants) for (const slot of ['Input0','Output0']) {
      const p=m.ports.find(p=>p.name===slot);
      assert.equal(p.status,'connected');
      assert.ok(p.targets.length && p.targets.every(id=>machines.some(other=>id.startsWith(other.instance+'.'))));
    }
    const water=balances.filter(b=>b.item==='water');
    assert.equal(water.length,2);
    for (const b of water) {
      assert.equal(b.external,0);
      assert.ok(Math.abs(b.difference)<0.01);
      const products=groups=>new Set(machines.filter(m=>groups.includes(m.group)).map(m=>m.item));
      const from=products(b.producers);
      assert.equal(from.size,1);
      assert.ok(from.has('aluminum-scrap') || from.has('non-fissile-uranium'));
      const recipes=machines.filter(m=>b.consumers.includes(m.group)).map(m=>m.recipe);
      assert.deepEqual(new Set(recipes),new Set(from.has('non-fissile-uranium') && count===7 ?
        ['concrete-wet','alumina-solution-sloppy'] : ['alumina-solution']));
    }
  });
}

test('多台核电串联供棒、合并废料，每台均能沿实物带追到厂内两端',t=>{
  const {base,file,run,inspect}=generateSameLayer(t,[
    'uranium-fuel-rod,1,uranium-fuel-rod,manufacturer','uranium-waste,50,uranium-waste,nuclear-power-plant',
    'plutonium-pellet,60,plutonium-pellet,particle-accelerator','water,1200,water,water-extractor',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports');
  const {machines}=inspect(true);
  const plants=machines.filter(m=>m.slug==='nuclear-power-plant');
  assert.equal(plants.length,2);
  for (const m of plants) for (const [slot,item] of [['Input0','uranium-fuel-rod'],['Output0','plutonium-pellet']]) {
    const p=m.ports.find(p=>p.name===slot);
    assert.equal(p.status,'connected');
    assert.ok(p.targets.some(id=>id.startsWith(machines.find(machine=>machine.item===item).instance+'.')));
  }
});

test('首列核电逐台接冷却水，无厂内燃料和下游时明确引出燃料入口、废料出口',async t=>{
  const {base,name,file,run,dir,inspect}=generateSameLayer(t,[
    'uranium-waste,62.5,uranium-waste,nuclear-power-plant',
    'water,1500,water,water-extractor',
  ]);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  assert.deepEqual(pair(`${dir}/${name}-edge-cross`),pair(`${base}-edge-cross`));
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`));
  const water=links.filter(l=>l.item==='water');
  assert.deepEqual(water.map(l=>l.rate).sort(),[300,600,600]);
  assert.ok(water.every(l=>l.edge==='in' && l.toPort.endsWith('.FGPipeConnectionFactory')));
  assert.deepEqual(links.filter(l=>l.item==='uranium-fuel-rod' && l.edge==='in').map(l=>l.rate).sort(),[0.25,0.5,0.5]);
  assert.deepEqual(links.filter(l=>l.item==='uranium-waste' && l.edge==='out').map(l=>l.rate).sort(),[12.5,25,25]);
  const {machines,summary}=inspect(true);
  assert.equal(summary.manual,0);
  assert.equal(summary.disconnected,0);
  for (const {ports,group} of machines) {
    for(const p of ports.filter(p=>p.item)) {
      assert.equal(p.status,'edge');
      const link=links.find(l=>l.item===p.item && (p.dir==='in'?l.toGroup:l.fromGroup)===group);
      assert.deepEqual(p.targets,[link.openPort]);
    }
  }
  assert.deepEqual(machines.map(m=>m.ports.find(p=>p.item==='water').rate).sort(),[300,600,600]);
  const load=ext=>new Uint8Array(fs.readFileSync(`${base}-edge-cross.${ext}`)).buffer;
  const {objects}=Parser.ParseBlueprintFiles('test',load('sbp'),load('sbpcfg'),{throwErrors:true});
  for (const l of water) {
    const net=pipeNets(objects).find(n=>n.comps.some(c=>c.instanceName===l.openPort));
    assert.ok(net.comps.some(c=>c.instanceName===l.toPort));
    assert.ok(net.comps.some(c=>c.parentEntityName.includes('Build_PipelinePumpMk2')));
  }
  const read=ext=>new Uint8Array(fs.readFileSync(`${base}-wired.${ext}`)).buffer;
  const wired=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
  const {auditMachines}=await import('../src/lib/machine-audit.js');
  const {buildMaterialFlow}=await import('../src/lib/material-flow.js');
  const game=JSON.parse(fs.readFileSync('src/data/game.json')),layout=JSON.parse(fs.readFileSync(`tmp/${name}-layout.json`));
  const model=buildMaterialFlow(fs.readFileSync(file,'utf8'),game,layout.entries,wired.objects);
  for (const name of ['Input0','Output0']) delete objects.find(o=>o.instanceName===machines[0].instance+'.'+name).properties.mConnectedComponent;
  const broken=auditMachines(objects,layout,model,game,links);
  assert.match(broken.supply.problems.join(),/缺来源.*uranium-fuel-rod/);
  assert.match(broken.supply.problems.join(),/缺去向.*uranium-waste/);
  const port=wired.objects.find(o=>o.instanceName===water[0].toPort);
  const host=wired.objects.find(o=>o.instanceName===port.parentEntityName);
  const reject=()=>{
    const {sbp,cfg}=write(wired);
    fs.writeFileSync(`${dir}/broken.sbp`,sbp);
    fs.writeFileSync(`${dir}/broken.sbpcfg`,cfg);
    const result=spawnSync(process.execPath,['scripts/gen-cross.mjs',`${dir}/broken.sbp`,'--name',name,'--csv',file,'--edge-ports'],{encoding:'utf8'});
    assert.equal(result.status,7,result.stdout+result.stderr);
    assert.match(result.stderr,/water.*端口/);
  };
  const type=port.typePath;
  port.typePath='/Script/Wrong.FGPipeConnectionFactory';
  reject();
  port.typePath=type;
  host.components=host.components.filter(c=>c.pathName!==port.instanceName);
  reject();
});

const pipeMachines=net=>net.comps.filter(c=>c.typePath.endsWith('FGPipeConnectionFactory')).map(c=>c.parentEntityName).sort();

test('三路氧化铝溶液先合流再送双铝渣组，空管能启动且回水独立',t=>{
  const {run,base,name,file,dir,inspect}=generateSameLayer(t,[
    'alumina-solution,659.5,alumina-solution,refinery','aluminum-scrap,989.25,aluminum-scrap,refinery',
    'water,659.5,water,water-extractor','bauxite,659.5,bauxite,miner-mk3','coal,329.75,coal,miner-mk3',
  ],undefined,64);
  run('cross',`${base}-wired.sbp`,'--csv',file,'--edge-ports','--dir',dir);
  const {balances,supply}=inspect(true);
  assert.deepEqual(supply.problems,[]);
  const water=balances.filter(b=>b.item==='water');
  assert.equal(water.length,1);
  assert.equal(water[0].external,0);
  assert.ok(Math.abs(water[0].consumption-329.75)<0.0001);
  const links=JSON.parse(fs.readFileSync(`${base}-edge-cross-links.json`)).filter(l=>l.item==='alumina-solution');
  assert.ok(links.some(l=>l.fromBus==='out' && l.toBus==='out'));
  const r=spawnSync(process.execPath,['scripts/check-machine-supply.mjs',`${dir}/${name}-edge-cross.sbp`,`${base}-edge-cross.sbp`],{encoding:'utf8'});
  assert.equal(r.status,0,r.stdout+r.stderr);
});

test('按进水运力和铜锭带宽拆组后，组内网络隔离，同层溶液主干只接首组', t => {
  const {materials,members,lines,wired,cross,inspect}=generateSameLayer(t,[
    'alumina-solution,630,alumina-solution,refinery',
    'aluminum-scrap,1050,aluminum-scrap-electrode,refinery',
    'copper-powder,325,copper-powder,constructor-id',
    'water,945,water,water-extractor',
  ]);
  const water=materials.water.consumers;
  const copper=materials['copper-ingot'].consumers;
  assert.deepEqual(copper.map(b=>b.rate),[750,1200]);
  assert.deepEqual(water.map(b=>+b.rate.toFixed(3)),[577.5,367.5]);
  const inputs=pipeNets(wired).filter(n=>n.dir==='in' && n.index===0).map(pipeMachines);
  const belts=beltNets(wired).filter(n=>n.mports.some(p=>/^Input/i.test(p.name)))
    .map(n=>n.mports.map(p=>p.host.instanceName).sort());
  for (const [buses,nets] of [[water,inputs],[copper,belts]]) for (const bus of buses) {
    const expected=members(bus);
    assert.deepEqual(nets.filter(net=>net.includes(expected[0])),[expected]);
  }
  assert.equal(lines.length,1);
  const [line]=lines;
  assert.equal(line.item,'alumina-solution');
  assert.equal(line.sameLayer,true);
  const {producers,consumers}=materials[line.item];
  assert.ok(producers[0].groups.includes(line.fromGroup));
  assert.ok(consumers[0].groups.includes(line.toGroup));
  const connected=pipeNets(cross).filter(n=>n.dir==='either').map(pipeMachines).filter(net=>net.length);
  assert.deepEqual(connected,[[...members(producers[0]),...members(consumers[0])].sort()]);
  const {machines,balances}=inspect();
  const ports=bus=>machines.filter(m=>bus.groups.includes(m.group)).map(m=>m.ports.find(p=>p.item===line.item));
  assert.deepEqual(ports(producers[0])[0].missingGroups,consumers[1].groups);
  assert.deepEqual(ports(consumers[0])[0].missingGroups,producers[1].groups);
  for (const bus of [producers[1],consumers[1]]) assert.ok(ports(bus).every(p=>p.status==='isolated' && p.peer));
  const balance=balances.find(b=>b.item===line.item);
  assert.equal(+balance.production.toFixed(3),385);
  assert.equal(balance.consumption,450);
});

test('同层副产硫酸送往非裂变铀，回收工段不自连，新增泵已接电', t => {
  const {materials,members,lines,wired,cross}=generateSameLayer(t,[
    'non-fissile-uranium,300,non-fissile-uranium,blender',
    'nitric-acid,90,nitric-acid,blender',
    'encased-uranium-cell,300,encased-uranium-cell,blender',
    'sulfuric-acid,570,sulfuric-acid,refinery',
    'water,600,water,water-extractor',
  ]);
  const acid=lines.find(l=>l.item==='sulfuric-acid');
  assert.ok(acid,materials['sulfuric-acid'].skip);
  assert.equal(acid.fromItem,'encased-uranium-cell');
  assert.equal(acid.toItem,'non-fissile-uranium');
  const {producers,consumers,request}=materials['sulfuric-acid'];
  assert.equal(request.pump,true);
  const existing=new Set(wired.map(o=>o.instanceName));
  const pumps=cross.filter(o=>o.transform && /Build_PipelinePump/.test(o.typePath) && !existing.has(o.instanceName));
  assert.equal(pumps.length,1);
  const net=pipeNets(cross).find(n=>n.comps.some(c=>c.parentEntityName===pumps[0].instanceName));
  assert.deepEqual(pipeMachines(net),[...members(producers[0]),...members(consumers[0])].sort());
  for (const port of [acid.fromPort,acid.toPort]) assert.ok(net.comps.some(c=>c.instanceName===port));
  const power=cross.find(o=>o.instanceName===`${pumps[0].instanceName}.PowerInput`);
  assert.equal(power.properties.mWires.values.length,1);
});

test('真实布局：五联接三联冶炼器，铀和钚共用核电机型', async t => {
  fs.mkdirSync('tmp',{recursive:true});
  const dir=fs.mkdtempSync('tmp/routing-test-'), name=dir.slice(4);
  const input=`${dir}/plan.csv`, base=`tmp/gen/${name}`;
  const run = (script,...args) => spawnSync(process.execPath,[`scripts/${script}.mjs`,...args],{
    encoding:'utf8',env:{...process.env,LOCALAPPDATA:dir},
  });
  try {
    fs.writeFileSync(input,csv);
    const layout=run('gen-group',path.resolve(input),'--name',name,'--dump','--tpl-dir',path.resolve('blueprints/satble test2'),'--dir',path.resolve(dir));
    assert.equal(layout.status,0,layout.stdout+layout.stderr);
    const wire=run('gen-wire',`${base}.sbp`,'--name',name,'--dir',dir);
    assert.equal(wire.status,0,wire.stdout+wire.stderr);
    const dump=JSON.parse(fs.readFileSync(`tmp/${name}-layout.json`,'utf8'));
    await t.test('按原始字节记录 CSV、实际选用的模板对及组内前置文件，复制目录不带报告',()=>{
      const group=metadata(base,'group'), wire=metadata(`${base}-wired`,'wire');
      assert.deepEqual(group.inputs,[fingerprint(input)]);
      assert.equal(group.parameters.size,120);
      assert.equal(group.parameters.dump,true);
      assert.equal(group.parameters.tplDir,'blueprints/satble test2');
      const templates=['1-4阶段黑盒超市','1 冶炼器x5','1 冶炼器x3'];
      assert.deepEqual(group.templates,templates.flatMap(file=>pair(`blueprints/satble test2/${file}`)));
      assert.deepEqual(group.audits,['verify','auditPower','check-blueprint','check-layout','audit-redo']);
      const map=fingerprint(`tmp/${name}-layout.json`);
      assert.deepEqual(group.outputs,[...pair(base),map]);
      assert.deepEqual(wire.inputs,[...pair(base),map]);
      assert.deepEqual(wire.audits,['check-wire']);
      assert.equal(fs.existsSync(`${dir}/${name}-meta.json`),false);
      assert.equal(fs.existsSync(`${dir}/${name}-wired-meta.json`),false);
    });
    await t.test('每台机器都能按导出的组号找到所属布局块',()=>{
      assert.ok(dump.machines.length>0);
      for (const m of dump.machines) assert.ok(dump.entries[m.group]?.objects.includes(m.instance),m.instance);
    });
    const checkWire=data=>{
      const path=`${dir}/check-layout.json`;
      fs.writeFileSync(path,JSON.stringify(data));
      return run('check-wire',`${base}-wired.sbp`,`${base}.sbp`,path);
    };
    await t.test('空布局不能让真实机器绕过组内审计',()=>{
      const result=checkWire({...dump,entries:[],machines:[]});
      assert.equal(result.status,1,result.stdout+result.stderr);
      assert.match(result.stderr,/布局/);
    });
    await t.test('漏掉一个核电块或重复归属一台机器也要拒绝',()=>{
      const entries=dump.entries.filter(e=>e.slug!=='nuclear-power-plant');
      assert.equal(checkWire({...dump,entries}).status,1);
      const copy=structuredClone(dump);
      copy.entries[1].objects.push(copy.machines[0].instance);
      assert.equal(checkWire(copy).status,1);
    });
    await t.test('旧布局可由对象还原归属，显式组号错误和缺机器记录要拒绝',()=>{
      const machines=dump.machines.map(({group,...m})=>m);
      assert.equal(checkWire({...dump,machines}).status,0);
      machines[0].group=999;
      assert.equal(checkWire({...dump,machines}).status,1);
      assert.equal(checkWire({...dump,machines:machines.slice(1)}).status,1);
    });
    await t.test('复核脚下缺砖的布局必须返回失败状态',()=>{
      const read=ext=>new Uint8Array(fs.readFileSync(`${dir}/${name}.${ext}`)).buffer;
      const bp=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      bp.objects=bp.objects.filter(o=>!o.typePath.includes('/Foundation/'));
      const {sbp,cfg}=write(bp);
      fs.writeFileSync(`${dir}/bare.sbp`,sbp);
      fs.writeFileSync(`${dir}/bare.sbpcfg`,cfg);
      const result=run('check-layout',`${dir}/bare.sbp`);
      assert.match(result.stdout,/缺地板 [1-9]/);
      assert.equal(result.status,1);
    });
    await t.test('g194：删空网和组内写回后八台机器各有一条共享进料、出料总线',()=>{
      const read=ext=>new Uint8Array(fs.readFileSync(`${dir}/${name}-wired.${ext}`)).buffer;
      const {objects}=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      const buses=beltNets(objects).filter(n=>n.mports.some(m=>m.host.typePath.endsWith('.Build_SmelterMk1_C')));
      assert.deepEqual(buses.map(n=>n.mports.map(m=>m.name)).sort(),[Array(8).fill('Input0'),Array(8).fill('Output2')]);
    });
    await t.test('新增组内带的样条长度被篡改时拒绝通过',()=>{
      const read=ext=>new Uint8Array(fs.readFileSync(`${base}-wired.${ext}`)).buffer;
      const bp=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      const belt=bp.objects.find(o=>o.instanceName.endsWith('Build_ConveyorBeltMk6_C_800000'));
      belt.properties.mSplineData.structTag.binarySize=294;
      const {sbp,cfg}=write(bp);
      fs.writeFileSync(`${dir}/bad-size.sbp`,sbp);
      fs.writeFileSync(`${dir}/bad-size.sbpcfg`,cfg);
      const result=run('check-wire',`${dir}/bad-size.sbp`,`${base}.sbp`,`tmp/${name}-layout.json`);
      assert.equal(result.status,1);
      assert.match(result.stderr,/样条字节/);
    });
    function reversed(file, target, select) {
      const read=ext=>new Uint8Array(fs.readFileSync(`${file}.${ext}`)).buffer;
      const bp=Parser.ParseBlueprintFiles('test',read('sbp'),read('sbpcfg'),{throwErrors:true});
      const byName=new Map(bp.objects.map(o=>[o.instanceName,o]));
      const belt=bp.objects.find(o=>select(o,byName));
      const ends=[0,1].map(i=>byName.get(`${belt.instanceName}.ConveyorAny${i}`));
      const ref=o=>o.properties.mConnectedComponent.value;
      const peers=ends.map(o=>byName.get(ref(o).pathName)).reverse();
      ends.forEach((o,i)=>{
        ref(o).pathName=peers[i].instanceName;
        ref(peers[i]).pathName=o.instanceName;
      });
      const {sbp,cfg}=write(bp);
      fs.writeFileSync(`${dir}/${target}.sbp`,sbp);
      fs.writeFileSync(`${dir}/${target}.sbpcfg`,cfg);
    }
    await t.test('交换组内带两端且保持互指，组内审计和跨组生成均应拒绝反接',()=>{
      reversed(`${base}-wired`,'reverse',o=>o.instanceName.endsWith('Build_ConveyorBeltMk6_C_800000'));
      const checked=run('check-wire',`${dir}/reverse.sbp`,`${base}.sbp`,`tmp/${name}-layout.json`);
      assert.equal(checked.status,1,checked.stdout+checked.stderr);
      assert.match(checked.stderr,/方向|反接/);
      const generated=run('gen-cross',`${dir}/reverse.sbp`,'--name',name,'--csv',input,'--dir',dir);
      assert.equal(generated.status,7,generated.stderr);
      assert.match(generated.stderr,/方向|反接/);
      assert.equal(fs.existsSync(`${dir}/${name}-cross.sbp`),false);
    });
    await t.test('跨组默认只写临时产物，错误配方不得投放到指定目录',()=>{
      const args=[`${base}-wired.sbp`,'--name',name,'--csv'];
      const result=run('gen-cross',...args,input);
      assert.equal(result.status,0,result.stdout+result.stderr);
      assert.ok(fs.existsSync(`${base}-cross-links.json`));
      const report=JSON.parse(fs.readFileSync(`${base}-cross-flow.json`,'utf8'));
      assert.equal(report.allLayers,false);
      const aluminum=report.materials['aluminum-ingot'];
      assert.equal(aluminum.skip,'无消费组');
      assert.equal(aluminum.producers.length,1);
      assert.equal(aluminum.producers[0].groups.length,2);
      assert.equal(aluminum.producers[0].rate,600);
      assert.equal(report.materials['aluminum-scrap'].consumers[0].rate,1200);
      assert.ok(!JSON.stringify(report).includes('Persistent_Level:'));
      const all=run('gen-cross',...args,input,'--all-layers');
      assert.equal(all.status,0,all.stderr);
      assert.equal(JSON.parse(fs.readFileSync(`${base}-all-cross-flow.json`)).allLayers,true);
      assert.deepEqual(JSON.parse(fs.readFileSync(`${base}-cross-flow.json`)),report);
      for (const allLayers of [false,true]) {
        const out=`${base}${allLayers?'-all':''}-cross`;
        const record=metadata(out,'cross');
        assert.equal(record.parameters.allLayers,allLayers);
        assert.equal(record.experimental,true);
        assert.deepEqual(record.inputs,[...pair(`${base}-wired`),fingerprint(`tmp/${name}-layout.json`),fingerprint(input)]);
        assert.deepEqual(record.outputs,[...pair(out),fingerprint(`${out}-links.json`),fingerprint(`${out}-flow.json`)]);
        assert.deepEqual(record.audits,['check-blueprint','check-cross']);
      }
      assert.equal(fs.existsSync(`${dir}/FactoryGame`),false);
      const failed=run('gen-cross',...args,'doc/factoriolab_list.csv','--dir',dir);
      assert.equal(failed.status,3,failed.stderr);
      assert.equal(fs.existsSync(`${base}-cross-meta.json`),false);
      assert.equal(fs.existsSync(`${base}-all-cross-meta.json`),true);
      assert.equal(fs.existsSync(`${dir}/${name}-cross.sbp`),false);
      assert.equal(fs.existsSync(`${dir}/${name}-cross.sbpcfg`),false);
    });
    await t.test('复制第二个文件受阻时保留原有蓝图',()=>{
      const dest=`${dir}/blocked`, target=`${dest}/${name}-cross`;
      fs.mkdirSync(`${target}.sbpcfg`,{recursive:true});
      fs.writeFileSync(`${target}.sbp`,'previous');
      const result=run('gen-cross',`${base}-wired.sbp`,'--name',name,'--csv',input,'--dir',dest);
      assert.equal(result.status,8,result.stderr);
      assert.equal(fs.readFileSync(`${target}.sbp`,'utf8'),'previous');
      assert.equal(fs.existsSync(`${base}-cross-meta.json`),false);
    });
    await t.test('复制目标与输入布局重名时不得覆盖源文件',()=>{
      const dest=`${dir}/same`, source=`${dest}/${name}-wired`;
      fs.mkdirSync(dest);
      for (const ext of ['.sbp','.sbpcfg']) fs.copyFileSync(base+ext,source+ext);
      const result=run('gen-wire',`${source}.sbp`,'--name',name,'--dir',dest);
      assert.equal(result.status,2,result.stderr);
      assert.deepEqual(pair(source).map(f=>f.sha256),pair(base).map(f=>f.sha256));
    });
    await t.test('组内布局归属错误返回 6，不向目标目录写入',()=>{
      const path=`tmp/${name}-layout.json`;
      const copy=structuredClone(dump);
      copy.entries[1].group=copy.entries[0].group;
      fs.writeFileSync(path,JSON.stringify(copy));
      try {
        const result=run('gen-wire',`${base}.sbp`,'--name',name,'--dir',`${dir}/failed`);
        assert.equal(result.status,6,result.stderr);
        assert.equal(fs.existsSync(`${dir}/failed`),false);
      } finally { fs.writeFileSync(path,JSON.stringify(dump,null,1)); }
    });
    await t.test('布局已有反接时组内写回审计返回 9，并注明失败脚本且不复制',()=>{
      fs.writeFileSync(`${base}-wired-meta.json`,'{"previous":true}');
      reversed(base,'invalid',(o,byName)=>o.transform && /Build_ConveyorBelt/.test(o.typePath) &&
        [0,1].every(i=>byName.get(`${o.instanceName}.ConveyorAny${i}`)?.properties.mConnectedComponent?.value.pathName));
      const result=run('gen-wire',`${dir}/invalid.sbp`,'--name',name,'--dir',`${dir}/failed`);
      assert.equal(result.status,9,result.stderr);
      assert.match(result.stderr,/check-wire/);
      assert.equal(fs.existsSync(`${base}-wired-meta.json`),false);
      assert.equal(fs.existsSync(`${dir}/failed`),false);
    });
    await t.test('没有记录的旧布局文件对仍能生成组内蓝图，元数据写入受阻时不复制',()=>{
      const old=`${dir}/${name}.sbp`, meta=`${base}-wired-meta.json`;
      const result=run('gen-wire',old,'--name',name);
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(metadata(`${base}-wired`,'wire').inputs.slice(0,2),pair(`${dir}/${name}`));
      fs.rmSync(meta);
      fs.mkdirSync(meta);
      try {
        const blocked=run('gen-wire',old,'--name',name,'--dir',`${dir}/failed`);
        assert.equal(blocked.status,8,blocked.stderr);
        assert.equal(fs.existsSync(`${dir}/failed`),false);
      } finally { fs.rmSync(meta,{recursive:true}); }
    });
    await t.test('同机型的两种核废料按总台数核对',()=>{
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.equal(result.status,0,result.stderr);
      assert.match(result.stdout,/全部核对通过/);
    });
    await t.test('核电台数相同但尾机时钟不符时也必须失败',()=>{
      fs.writeFileSync(input,csv.replace('plutonium-waste,5,','plutonium-waste,4,'));
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.equal(result.status,1);
      assert.match(result.stdout,/nuclear-power-plant: 期望/);
    });
    await t.test('缺少核电机组时审计返回失败状态',()=>{
      fs.writeFileSync(input,csv.replace('plutonium-waste,5,','plutonium-waste,10,'));
      const result=run('audit-redo',input,`${base}.sbp`);
      assert.match(result.stdout,/核电站数不符/);
      assert.equal(result.status,1);
    });
  } finally {
    removeRun(dir,name);
  }
});
