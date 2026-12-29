import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { findGroupLinks } from '../../scripts/gen-wire.mjs';
import { write } from '../../src/lib/blueprint.js';
import { connect, splinePath } from '../../src/lib/belt.js';
import { SPLITTER_PATH } from '../../src/lib/ports.js';
import { worldNodes } from '../../src/lib/layer-assign.js';
import { setV46Spline } from '../../src/lib/version-normalize.js';

const schema = JSON.parse(fs.readFileSync('src/data/schema.json','utf8'));
const point = (x,y=0,z=100) => ({x,y,z});

function splitters(right, alternative, rotation) {
  const objects = new Map();
  const entries = [0,1].map(group => ({group, layer:0, item:'screw', objects:[],
    bounds:{minX:0,maxX:1000,minY:0,maxY:200}}));
  function add(group,translation) {
    const instanceName = `Persistent_Level:PersistentLevel.Build_ConveyorAttachmentSplitter_C_${objects.size}`;
    const host = {instanceName,typePath:SPLITTER_PATH,transform:{translation,rotation:group ? rotation : undefined}};
    const components = ['Input1','Output1','Output2'].map(name => ({instanceName:`${instanceName}.${name}`,
      parentEntityName:instanceName,typePath:'FGFactoryConnectionComponent'}));
    for (const o of [host,...components]) {
      objects.set(o.instanceName,o);
      entries[group].objects.push(o.instanceName);
    }
    return {instanceName, objects:components};
  }
  const left = add(0,point(0));
  if (alternative) connect(schema,left,'Output2',add(0,alternative),'Input1');
  add(1,right);
  return findGroupLinks(entries,null,objects);
}

test('同网较近的候选错高时选较远的同轴口', () => {
  const [link] = splitters(point(1000),point(500,0,200));
  assert.deepEqual(link.from.port.pos,point(100));
  assert.deepEqual(link.to.port.pos,point(900));
});

for (const [reason,pos] of [['反向',point(120)],['错高',point(800,0,150)],['错轴',point(800,40)],['退化',point(220)]]) {
  test(`组内直连拒绝${reason}的候选口`, () => assert.equal(splitters(pos).length,0));
}

test('分流器旋转 30 度，即使口心同轴也不能横向接入', () => {
  const rotation = {x:0,y:0,z:Math.sin(Math.PI/12),w:Math.cos(Math.PI/12)};
  assert.equal(splitters(point(800,50),null,rotation).length,0);
});

test('精炼厂带管与粒子长带：以写回后的几何和真实连接为准', async t => {
  fs.mkdirSync('tmp',{recursive:true});
  const dir = fs.mkdtempSync('tmp/wire-test-'), name = dir.slice(4), base = `tmp/gen/${name}`;
  const layout = `tmp/${name}-layout.json`, csv = `${dir}/plan.csv`;
  const run = (script,...args) => spawnSync(process.execPath,[`scripts/${script}.mjs`,...args],{encoding:'utf8'});
  try {
    fs.writeFileSync(csv,'export\nItem,Items,Recipe,Machine\nalumina-solution,320,alumina-solution,refinery\nnuclear-pasta,1.5,nuclear-pasta,particle-accelerator');
    const group = run('gen-group',csv,'--name',name,'--dump');
    assert.equal(group.status,0,group.stdout+group.stderr);
    const built = run('gen-wire',`${base}.sbp`,'--name',name);
    assert.equal(built.status,0,built.stdout+built.stderr);
    const read = (stem,ext) => new Uint8Array(fs.readFileSync(`${stem}.${ext}`)).buffer;
    const parse = stem => Parser.ParseBlueprintFiles('test',read(stem,'sbp'),read(stem,'sbpcfg'),{throwErrors:true});
    const original = new Set(parse(base).objects.map(o=>o.instanceName));
    async function reject(title,change,reason) {
      await t.test(title,()=>{
        const bp = parse(`${base}-wired`);
        const added = bp.objects.filter(o=>o.transform && !original.has(o.instanceName));
        const belt = added.find(o=>/ConveyorBelt/.test(o.typePath));
        const pipe = added.find(o=>/Pipeline/.test(o.typePath));
        const machine = bp.objects.find(o=>o.typePath.endsWith('.Build_OilRefinery_C'));
        const byName = new Map(bp.objects.map(o=>[o.instanceName,o]));
        const ref = o=>o.properties.mConnectedComponent.value;
        const peer = (o,i)=>byName.get(ref(byName.get(`${o.instanceName}.ConveyorAny${i}`)).pathName);
        const tails = added.filter(o=>/ConveyorBelt/.test(o.typePath) && !original.has(peer(o,0).parentEntityName));
        change({bp,belt,pipe,machine,byName,peer,ref,tails,replace:points=>setV46Spline(belt,splinePath(points))});
        const {sbp,cfg} = write(bp);
        fs.writeFileSync(`${dir}/bad.sbp`,sbp);
        fs.writeFileSync(`${dir}/bad.sbpcfg`,cfg);
        const result = run('check-wire',`${dir}/bad.sbp`,`${base}.sbp`,layout);
        assert.equal(result.status,1,result.stdout+result.stderr);
        assert.match(result.stderr,reason);
      });
    }
    await reject('首尾不动，插入短斜段',({belt,replace})=>{
      const [a,b] = worldNodes(belt).map(n=>n.p);
      const dx = (b.x-a.x)/4;
      replace([a,point(a.x+dx,a.y+40,a.z),point(b.x-dx,b.y,b.z),b]);
    },/斜段|非正交/);
    await reject('端点互指不变，整带抬高',({belt})=>{ belt.transform.translation.z+=75; },/错位|高度/);
    await reject('首尾不动，切线反转',({belt})=>{
      belt.properties.mSplineData.values[0].properties.LeaveTangent.value.x*=-1;
    },/切线|反向/);
    await reject('带子两端在机器外，中段穿过净空盒边缘',({machine,replace})=>{
      const {x,y,z} = machine.transform.translation;
      replace([point(x-2000,y+850,z+200),point(x+2000,y+850,z+200)]);
    },/穿机器/);
    await reject('管带在中段相交，端点相距超过 200 cm',({pipe,replace})=>{
      const [p,q] = worldNodes(pipe).map(n=>n.p), x=(p.x+q.x)/2;
      replace([point(x,p.y-1600,p.z),point(x,p.y+1600,p.z)]);
    },/管带重叠/);
    await reject('删除整带后用两端直接互指伪造连通',({bp,belt,peer,ref})=>{
      const [a,b] = [peer(belt,0),peer(belt,1)];
      ref(a).pathName=b.instanceName;
      ref(b).pathName=a.instanceName;
      bp.objects=bp.objects.filter(o=>o!==belt && o.parentEntityName!==belt.instanceName);
    },/漏|直连|未连通|连接改变/);
    await reject('粒子长带只缩短第二段，模板两端仍对齐',({tails})=>{
      const [tail] = tails;
      const [a,b] = worldNodes(tail).map(n=>n.p);
      a.x+=Math.sign(b.x-a.x)*100;
      setV46Spline(tail,splinePath([a,b]));
    },/接缝|错位/);
    await reject('粒子长带互换后半段，保持互指也必须追到正确模板口',({tails,peer,byName,ref})=>{
      const [a,b] = tails.map(o=>peer(o,0));
      const [x,y] = [a,b].map(o=>byName.get(ref(o).pathName));
      for (const [outlet,inlet] of [[a,y],[b,x]]) {
        ref(outlet).pathName=inlet.instanceName;
        ref(inlet).pathName=outlet.instanceName;
      }
    },/相邻|配对/);
    await reject('只移动模板端口，保留互指和新增带',({belt,peer,byName})=>{
      byName.get(peer(belt,0).parentEntityName).transform.translation.y+=40;
    },/模板|端口错位/);
    await reject('组内带管两端仍互指，但实体组件清单漏掉出口',({pipe})=>{
      pipe.components=pipe.components.filter(c=>!c.pathName.endsWith('.PipelineConnection1'));
    },/组件|登记/);
    await reject('组内传送带出口类名相同但组件路径错误',({belt,byName})=>{
      byName.get(`${belt.instanceName}.ConveyorAny1`).typePath='/Script/Other.FGFactoryConnectionComponent';
    },/组件类型/);
    await reject('模板机器丢失组件登记，组件对象和互指仍在',({machine})=>{
      machine.components.pop();
    },/模板|组件/);
    await reject('同产物改为不产硅石的配方，不能继续接硅石总线',({machine})=>{
      const game = JSON.parse(fs.readFileSync('src/data/game.json','utf8'));
      machine.properties.mCurrentRecipe.value.pathName=game.recipes['alumina-solution-sloppy'].path;
    },/配方|物料/);
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
    fs.rmSync(layout,{force:true});
    for (const stem of [base,`${base}-wired`]) for (const ext of ['.sbp','.sbpcfg','-meta.json'])
      fs.rmSync(stem+ext,{force:true});
  }
});
