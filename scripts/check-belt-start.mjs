// node scripts/check-belt-start.mjs <已复审成品.sbp> <测试存档.sav> <厂内固体物料 ID...>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { rotQ, solidDirection } from '../src/lib/ports.js';
import { machineReportHash } from './blueprint-output.mjs';

const [file,save,...items]=process.argv.slice(2);
assert.ok(file?.endsWith('.sbp') && save?.endsWith('.sav') && items.length,
  '用法：node scripts/check-belt-start.mjs <已复审成品.sbp> <测试存档.sav> <厂内固体物料 ID...>');
const read=ext=>fs.readFileSync(file.slice(0,-4)+ext);
const {checksum,...report}=JSON.parse(read('-machines.json'));
assert.equal(machineReportHash(read('.sbp'),read('.sbpcfg'),read('-links.json'),report),checksum,'逐机清单过期，请先复审');
const {blueprint,machines}=report;
const game=JSON.parse(fs.readFileSync(new URL('../src/data/game.json',import.meta.url)));
const {levels}=Parser.ParseSave('check',new Uint8Array(fs.readFileSync(save)).buffer,{throwErrors:true});
const objects=Object.values(levels).flatMap(l=>l.objects??[]);
const byName=new Map(objects.map(o=>[o.instanceName,o]));
const proxies=objects.filter(o=>o.properties?.mBlueprintName?.value?.value===blueprint);
assert.equal(proxies.length,1,`存档中需要恰好一份 ${blueprint}`);
const [proxy]=proxies;
const actors=objects.filter(o=>o.properties?.mBlueprintProxy?.value?.pathName===proxy.instanceName &&
  (o.properties.mCurrentRecipe || o.typePath.endsWith('Build_GeneratorNuclear_C')));
assert.equal(actors.length,machines.length,'已放置的机器数量与蓝图不符');

// 放置后实例名、原点都变了。按旋转后的机器坐标均值求平移，不依赖地板或外接带。
const axes=['x','y','z'], positions=machines.map(m=>rotQ(proxy.transform.rotation,m.pos));
const offset=axes.map(k=>(actors.reduce((n,a)=>n+a.transform.translation[k],0)-positions.reduce((n,p)=>n+p[k],0))/machines.length);
const ports=new Map(), matched=new Set();
for (const [i,m] of machines.entries()) {
  const hits=actors.filter(a=>a.typePath===game.machines[m.slug].buildPath &&
    axes.every((k,j)=>Math.abs(a.transform.translation[k]-positions[i][k]-offset[j])<0.2));
  assert.equal(hits.length,1,`g${m.group} 无法唯一匹配机型和位置`);
  const [actor]=hits, props=actor.properties;
  assert.ok(!matched.has(actor),'重复匹配机器');
  matched.add(actor);
  if (m.slug!=='nuclear-power-plant') assert.equal(props.mCurrentRecipe.value.pathName,game.recipes[m.recipe].path,`g${m.group} 配方改变`);
  assert.ok(Math.abs((props.mPendingPotential?.value??1)-m.clock)<1e-5,`g${m.group} 设定时钟改变`);
  for (const p of m.ports) if (p.item && !p.fluid) ports.set(`${actor.instanceName}.${p.name}`,{m,p,props});
}
const peer=id=>byName.get(id)?.properties?.mConnectedComponent?.value?.pathName;
const dir=id=>solidDirection(id.split('.').at(-1));
function counts(ref) {
  const slots=byName.get(ref?.value?.pathName)?.properties?.mInventoryStacks?.values;
  assert.ok(Array.isArray(slots) && slots.length,'缺少库存槽，无法判断是否空仓');
  const values=slots.map(v=>v?.properties?.NumItems?.value);
  assert.ok(values.every(n=>Number.isInteger(n) && n>=0),'库存数量缺失或无效');
  return values;
}
const fmt=n=>+n.toFixed(5);
console.log(`${blueprint}：匹配 ${matched.size} 台。空带估算假设上游满产、出口畅通；库存为存档原值。`);
for (const item of items) {
  const endpoints=[...ports].filter(([,v])=>v.p.item===item);
  const inputs=endpoints.filter(([,v])=>v.p.dir==='in');
  assert.ok(inputs.length && endpoints.every(([,v])=>v.p.status==='connected'),`${item} 仅支持厂内连通的固体线路`);
  for (const [,{m,p,props}] of endpoints) if (p.dir==='out' && m.slug!=='nuclear-power-plant') {
    console.log(`${item} 来源 g${m.group} ${p.name} 输出槽 [${counts(props.mOutputInventory)}]`);
  }
  const chains=new Set(), buffers=new Set();
  let total=0;
  for (const [start,{m,p,props}] of inputs) {
    const pending=[[start,1]], seen=new Set(), sources=[], divisors=new Set();
    let rate=0;
    for (const [id,d] of pending) {
      const exit=peer(id);
      assert.ok(exit && peer(exit)===id && dir(exit)==='out',`${item} g${m.group} 断线或方向异常`);
      assert.ok(!seen.has(exit),`${item} 有回路或分流后重新合流，不适用串联估算`);
      seen.add(exit);
      const source=ports.get(exit);
      if (source) {
        assert.equal(source.p.item,item,'来源物料不符');
        sources.push(`${source.m.instance}.${source.p.name}`);
        divisors.add(d);
        rate+=source.p.rate/d;
        continue;
      }
      const a=byName.get(byName.get(exit).parentEntityName);
      assert.match(a.typePath,/Build_Conveyor(Belt|Lift|Attachment(Splitter|Merger)_C$)/,'仅支持普通分合流器、带和升降机');
      if (a.typePath.includes('Build_ConveyorAttachment')) {
        assert.ok(a.properties.mBufferInventory,`${item} 分合流器缺少缓存`);
        buffers.add(a.properties.mBufferInventory);
      } else {
        const chain=a.properties.mConveyorChainActor?.value?.pathName;
        assert.ok(Array.isArray(byName.get(chain)?.specialProperties?.items),`${item} 输送链物品清单缺失`);
        chains.add(chain);
      }
      const links=a.components.map(c=>c.pathName).filter(peer);
      const n=links.filter(k=>dir(k)==='out').length;
      assert.ok(n===1 || (n>1 && a.typePath.endsWith('Build_ConveyorAttachmentSplitter_C')),'异常出口数');
      for (const k of links) if (dir(k)==='in') pending.push([k,d*n]);
    }
    assert.deepEqual(sources.sort(),p.targets,`${item} g${m.group} 存档与蓝图来源不符`);
    total+=rate;
    const inventory=counts(props.mInputInventory??props.mFuelInventory);
    const time=props.mLastProductivityMeasurementDuration?.value;
    const work=time?`${fmt(props.mLastProductivityMeasurementProduceDuration?.value??0)}/${fmt(time)}s`:'无完整记录';
    console.log(`${item} → g${m.group} ${m.item} ${p.name} 份额 ${[...divisors].map(n=>`1/${n}`).join('、')} 空带 ${fmt(rate)}/分 需求 ${fmt(p.rate)}/分 输入槽 [${inventory}] 进度 ${fmt(props.mCurrentManufacturingProgress?.value??0)} 上次工作 ${work}`);
  }
  const supply=endpoints.reduce((n,[,{p}])=>n+(p.dir==='out'?p.rate:0),0);
  assert.ok(Math.abs(supply-total)<1e-5,`${item} 分配量与产量不符，请检查空接短带和额外分支`);
  const transit=[...chains].reduce((n,id)=>n+byName.get(id).specialProperties.items.length,0);
  const held=[...buffers].flatMap(counts).reduce((n,v)=>n+v,0);
  console.log(`${item}：合计 ${fmt(total)}/分，${chains.size} 条输送链在途 ${transit} 件，分合流器缓存 ${held} 件`);
}
