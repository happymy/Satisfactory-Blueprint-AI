import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { parseFactoriolabCsv } from '../../src/lib/csv.js';
import { buildMaterialFlow, primaryLinks } from '../../src/lib/material-flow.js';
import { buildSpec } from '../../src/lib/spec.js';
import { supplyReport } from '../../src/lib/machine-audit.js';
import * as routing from '../../src/lib/routing-ports.js';
import * as beltDistribution from '../../src/lib/belt-distribution.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const game = JSON.parse(read('../../src/data/game.json'));
const rows = read('../../doc/factoriolab_list.csv').split(/\r?\n/);
const csvFor = (...items) => rows.filter((row, i) => i < 2 || items.includes(row.split(',', 1)[0])).join('\n');
const ironPlan = `export\nItem,Items,Recipe,Machine\niron-ingot,90,iron-ingot,smelter`;
const splitIron = `export
Item,Items,Recipe,Machine,Outputs,Machines
iron-ingot,95,iron-ingot,smelter,iron-ingot:6/19,1
,,iron-ingot-pure,refinery,iron-ingot:13/19,1`;

test('两种配方分摊同一产品，总量和时钟按工段分别核对', () => {
  const entries=['iron-ingot','iron-ingot-pure'].map((recipe,group)=>({recipe,item:'iron-ingot',group,runGroup:group,objects:[`m${group}`]}));
  const objects=entries.map(({recipe,group})=>({instanceName:`m${group}`,typePath:game.machines[group?'refinery':'smelter'].buildPath,
    properties:{mCurrentRecipe:{value:{pathName:game.recipes[recipe].path}}}}));
  const model=buildMaterialFlow(splitIron,game,entries,objects);
  assert.deepEqual(model.problems,[]);
  assert.deepEqual(model.specs.map(s=>[s.rate,s.machine,s.calculatorCount]),[[30,'smelter',1],[65,'refinery',1]]);
  const {materials}=routing.flowReport(model,game,true);
  assert.deepEqual(materials['iron-ingot'].producers.map(p=>p.rate),[30,65]);
  assert.equal(materials.water.consumers[0].rate,20);
  delete entries[1].recipe;
  assert.match(buildMaterialFlow(splitIron,game,entries,objects).problems.join(),/配方/);
});

test('拒绝非法份额、超额分摊、重复配方和无主行的补充配方',()=>{
  for (const share of ['-1','0','1/0','x','1.1','0.5'])
    assert.match(buildSpec(parseFactoriolabCsv(splitIron.replace('6/19',share)),game).problems.join(),/份额/);
  for (const csv of [splitIron.replace('iron-ingot-pure','iron-ingot'),splitIron.replace('iron-ingot:13','water:13')])
    assert.match(buildSpec(parseFactoriolabCsv(csv),game).problems.join(),/补充配方/);
});

test('有实体配方的无输入转化站应建机，原水只认外供份额',()=>{
  const {steps}=buildSpec(parseFactoriolabCsv(csvFor('excited-photonic-matter','water')),game);
  assert.deepEqual(steps.map(s=>[s.raw,s.rate]),[[false,150],[true,11909.5]]);
});

test('同一产品出现多个主行时不能用最后一行覆盖计划', () => {
  const csv = parseFactoriolabCsv(ironPlan+'\niron-ingot,30,iron-ingot-pure,refinery');
  assert.match(buildSpec(csv,game).problems.join(), /iron-ingot.*重复/);
});

test('缺失、非正或非有限的原料声明不能通过供需核对', () => {
  for (const rate of ['', '0', '-1', '1/0']) {
    const csv = parseFactoriolabCsv(`${ironPlan}\niron-ore,${rate},iron-ore,miner-mk3`);
    assert.match(buildSpec(csv,game).problems.join(), /iron-ore.*产量/);
  }
});

test('同配方要核对跨块台数和时钟分布，换序有效、总量相同不能掩盖错频', () => {
  const check = (values, csv=ironPlan) => {
    const objects = values.map((value,i)=>({instanceName:`m${i}`,typePath:game.machines.smelter.buildPath,
      properties:{mCurrentRecipe:{value:{pathName:game.recipes['iron-ingot'].path}},mPendingPotential:{value}}}));
    const entries = objects.map(({instanceName},group)=>({group,item:'iron-ingot',objects:[instanceName]}));
    return buildMaterialFlow(csv,game,entries,objects).problems.join();
  };
  assert.equal(check([0.50000001,2.5]),'');
  assert.match(check([0.5,2.5],ironPlan.replace(',90,',',95,')), /iron-ingot.*时钟/);
  assert.match(check([1.5,1.5]), /iron-ingot.*时钟/);
  assert.match(check([NaN,2.5]), /iron-ingot.*时钟/);
  assert.match(check([2.5]), /iron-ingot.*台数/);
});

test('空 Item 的补充配方与普通副产行分开记录，保留主行 Outputs 份额', () => {
  const csv=parseFactoriolabCsv(read('../../demo/factoriolab_list 核电优化配方.csv'));
  assert.deepEqual(csv.supplements?.map(s=>[s.item,s.recipe]),[
    ['rubber','rubber-residual'],['alumina-solution','alumina-solution-sloppy'],
  ]);
  assert.deepEqual(csv.byproducts.map(b=>b.item).sort(),['polymer-resin','silica']);
  assert.equal(csv.steps.find(s=>s.item==='rubber').outputShare,305950/395911);
  assert.equal(csv.skipped.length,0);
});

test('未接副产水不能抵扣原料，旧核电手接不能豁免，备用口不计', () => {
  const ports=[{item:'water',dir:'in',rate:120,status:'edge'},{item:'water',dir:'in',rate:60,status:'edge'},
    {item:'water',dir:'out',rate:80,status:'isolated'},{item:'uranium-fuel-rod',dir:'in',rate:1,status:'manual'},
    {status:'spare'}];
  const result=supplyReport([{group:1,ports}],[],new Map([['water',{raw:true,rate:110}]]));
  assert.deepEqual(result.raw,[{item:'water',declared:110,demand:180,difference:-70}]);
  assert.match(result.problems.join(), /缺来源.*uranium-fuel-rod/);
  assert.match(result.problems.join(), /缺去向.*water/);
  assert.match(result.problems.join(), /首列原料不足.*water.*70/);
});

test('副产水与外供混管、回水消纳不足，即使总供给足也拒绝',()=>{
  const water={item:'water',production:60,consumption:180,external:120,edgeDemand:180,difference:0};
  const check=b=>supplyReport([], [b],new Map([['water',{raw:true,rate:120}]])).problems.join();
  assert.match(check(water),/副产水.*外供/);
  assert.match(check({...water,external:0,consumption:50,difference:10}),/副产水.*消纳/);
});

for (const [file,expected] of [
  ['demo/factoriolab_list 核电优化配方.csv', [
    ['alumina-solution','water','aluminum-scrap',364.50909],
    ['concrete-wet','water','non-fissile-uranium',102.49516],
    ['alumina-solution-sloppy','water','non-fissile-uranium',159.32303],
  ]],
  ['doc/factoriolab_list.csv', [
    ['alumina-solution','water','aluminum-scrap',329.75],
    ['alumina-solution','water','non-fissile-uranium',90],
    ['encased-uranium-cell','sulfuric-acid','encased-uranium-cell',30],
  ]],
]) test(`回收专机按配方实际流量拆分，不增加总产能：${file}`,()=>{
  const {steps}=buildSpec(parseFactoriolabCsv(read('../../'+file)),game);
  for (const s of steps.filter(s=>['iron-ingot-pure','copper-ingot-pure','sulfuric-acid'].includes(s.recipe)))
    assert.equal(s.recycle,undefined,s.recipe);
  for (const [recipe,item,from,rate] of expected) {
    const s=steps.find(s=>s.recipe===recipe), r=game.recipes[recipe];
    const total=cs=>cs.reduce((a,b)=>a+b,0)*60/r.time;
    const dedicated=s.clocks.filter((_,i)=>s.recycle?.[i]?.item===item && s.recycle[i].from===from);
    assert.ok(Math.abs(total(dedicated)*r.in[item]-rate)<0.0001,`${recipe} ← ${from}`);
    if (item==='water') assert.ok(s.recycle.some(source=>!source),`${recipe} 缺外供机`);
    assert.ok(Math.abs(total(s.clocks)*r.out[s.item]-s.rate)<0.0001,recipe);
    assert.ok(s.clocks.every(c=>c>=0.01 && c<=2.5));
  }
});

test('不同 CSV：电池副产水按配方量回收，调换行序不变，不足 1% 时钟的外供机不得被吞掉',()=>{
  const rows=['battery,20,battery,blender','concrete,80,concrete-wet,refinery','water,70,water,water-extractor'];
  const plan=lines=>buildSpec(parseFactoriolabCsv('export\nItem,Items,Recipe,Machine\n'+lines.join('\n')),game).steps.find(s=>s.item==='concrete');
  for(const lines of [rows,rows.slice().reverse()]) {
    const s=plan(lines);
    assert.deepEqual(s.recycle,[null,{item:'water',from:'battery'}]);
    assert.deepEqual(s.clocks,[Math.fround(0.7),Math.fround(0.3)]);
  }
  assert.equal(plan([rows[0],'concrete,24.4,concrete-wet,refinery',rows[2]]).recycle,undefined);
});

test('小流量 CSV：按各配方的 1% 时钟下限分摊回水，外供量够用时不误排到首列',()=>{
  const plan=iron=>buildSpec(parseFactoriolabCsv(`export
Item,Items,Recipe,Machine
battery,20,battery,blender
concrete,16,concrete-wet,refinery
iron-ingot,${iron},iron-ingot-pure,refinery
water,1.3,water,water-extractor`),game).steps.filter(s=>s.inputs.some(p=>p.item==='water'));
  // 30 回水分给耗水 20 和 11.3 的两种机器，最低外供分别为 1 和 0.2。
  const sinks=plan(36.725);
  let external=0, recovered=0;
  for (const s of sinks) {
    assert.deepEqual(s.recycle,[null,{item:'water',from:'battery'}]);
    assert.ok(s.clocks.every(c=>c>=0.01));
    const base=s.item==='concrete'?100:20;
    external+=base*s.clocks[0];
    recovered+=base*s.clocks[1];
  }
  assert.ok(Math.abs(external-1.3)<0.0001 && Math.abs(recovered-30)<0.0001);
  assert.deepEqual(plan(36.4).map(s=>s.clocks[0]),[0.01,0.01],'恰好剩 1.2 时两台外供机都必须保留');
  assert.ok(plan(36.075).every(s=>!s.recycle),'仅余 1.1 时须整路引出');
});

test('回水专机独占整个配方时即使总产耗相等也要拦截，其他配方外供无效',()=>{
  const water=status=>({item:'water',dir:'in',status,rate:10,targets:['s.out']});
  const ms=[{instance:'s',ports:[]},{recipe:'a',group:7,ports:[water('connected')]},{recipe:'b',ports:[water('edge')]}];
  const check=()=>supplyReport(ms,[],new Map([['water',{raw:true,rate:10}]])).problems.join();
  assert.match(check(),/a.*外供/);
  ms[2].recipe='a';
  assert.equal(check(),'');
});

test('燃料总量够但分配不均时按站拒绝，其他机器只记录空带缺额',()=>{
  const stations=[0.75,0.25].map((emptyBeltRate,group)=>({instance:`n${group}`,group,slug:'nuclear-power-plant',item:'waste',
    ports:[{item:'rod',dir:'in',rate:0.5,status:'connected',targets:['r.out'],emptyBeltRate}]}));
  const producer={instance:'r',ports:[{item:'rod',dir:'out',rate:1,status:'connected'}]};
  const check=()=>supplyReport([producer,...stations],[],new Map());
  const result=check();
  assert.equal(result.factory[0].difference,0);
  assert.deepEqual(result.beltShortfalls,[{group:1,instance:'n1',item:'rod',difference:-0.25}]);
  assert.equal(result.problems.filter(p=>p.includes('核电燃料分流偏差')).length,2);
  for (const s of stations) s.slug='assembler';
  assert.deepEqual(check().problems,[]);
  assert.deepEqual(check().beltShortfalls,result.beltShortfalls);
});

test('多带先独供等量总线，再拆分不超过单带运力的剩余',()=>{
  const source=(id,rate)=>({id,groups:[id],rate,bus:'out'});
  const sink=(id,rate)=>({id,groups:[id],rate,bus:'in'});
  const sources=[source('s750',750),source('s1050',1050),source('s1072',1072)];
  const sinks=[sink('d750',750),sink('d1050',1050),sink('d678',678),sink('d369',369),sink('d25',25)];
  const links=[], added=[];
  const add=(entry,split=true)=>{
    const node={id:`${split?'split':'merge'}-${added.length}`,groups:[-added.length-1],rate:0,bus:split?'in':'out'};
    added.push(node);
    return node;
  };
  const connect=(from,to,rate)=>links.push([from.id,to.id,rate]);

  assert.equal(beltDistribution.distributeBelts(sources,sinks,connect,add,new Set()),true);
  assert.deepEqual(links.filter(([,to,rate])=>rate===750 || rate===1050),[
    ['s750','d750',750],['s1050','d1050',1050],
  ]);
  assert.equal(links.filter(([,to])=>['d678','d369','d25'].includes(to)).reduce((sum,[,,rate])=>sum+rate,0),1072);
});

for (const [label,production,consumption,expected] of [
  ['全部配对时不合并独供带',[500,400,400],[400,500,400],[[0,1,500],[1,0,400],[2,2,400]]],
  ['只剩一个消费端时只合并余量',[750,700,500],[750,1200],[[0,0,750],[1,2,700],[2,1,1200]]],
  ['剩余超载时不提前接线',[750,800,500],[750,900,400],null],
  ['剩余产耗不等时不提前接线',[750,800],[750,600,100],null],
]) test(`多带分配：${label}`,()=>{
  const bus=(rate,id)=>({id,groups:[id],rate,left:rate});
  const sources=production.map(bus), sinks=consumption.map(bus), links=[];
  const done=beltDistribution.distributeBelts(sources,sinks,(a,b,rate)=>links.push([a.id,b.id,rate]),assert.fail,new Set());
  assert.equal(done,expected!==null);
  assert.deepEqual(links,expected??[]);
  if (!done) assert.deepEqual([sources,sinks],[production.map(bus),consumption.map(bus)]);
});

test('同类核电未产废料时，不能由少量独立供料掩盖并联的制棒上游受阻',()=>{
  const input=(item,...targets)=>({dir:'in',item,status:targets.length?'connected':'edge',targets:targets.map(t=>t+'.out'),rate:1});
  const machines=[
    {instance:'n1',slug:'nuclear-power-plant',item:'uranium-waste',ports:[input('rod','r')]},
    {instance:'n2',slug:'nuclear-power-plant',item:'uranium-waste',ports:[input('rod','r')]},
    {instance:'r',item:'rod',ports:[input('component','part')]},
    {instance:'part',item:'component',ports:[input('metal','a','b')]},
    {instance:'a',item:'metal',ports:[input('water')]},
    {instance:'b',item:'metal',group:9,ports:[input('water','recovery')]},
    {instance:'recovery',item:'recovery',ports:[input('uranium-waste','n1','n2')]},
    {instance:'tail',item:'end',ports:[input('water','recovery')]},
  ];
  const report=()=>supplyReport(machines,[],new Map());
  const slow=report();
  assert.deepEqual(slow.coldStartBlocked,[]);
  assert.match(slow.problems.join(),/uranium-waste.*g9.*metal/);
  assert.deepEqual(slow.nuclearFeedback.map(m=>m.instance),['b']);
  machines[5].ports=[input('water')];
  assert.deepEqual(report().nuclearFeedback,[]);
});

test('空管启动：只有铝渣和回水专机互供会卡住，接入独立溶液来源后可启动',()=>{
  const source={instance:'a',group:1,ports:[{dir:'in',item:'water',status:'connected',targets:['b.out'],rate:60}]};
  const sink={instance:'b',group:2,ports:[{dir:'in',item:'alumina-solution',status:'connected',targets:['a.out'],rate:40}]};
  const check=()=>supplyReport([source,sink,{instance:'c',ports:[]}],[],new Map()).problems.join();
  assert.match(check(),/冷启动/);
  sink.ports[0].targets.push('c.out');
  assert.doesNotMatch(check(),/冷启动/);
});

test('主干不足与全厂不足独立核算，未接产量也计入全厂，恰差 0.01 不拒绝', () => {
  const ports=[{item:'iron-ingot',dir:'out',rate:30,status:'connected'},
    {item:'iron-ingot',dir:'out',rate:15,status:'isolated'},
    {item:'iron-ingot',dir:'in',rate:45.01,status:'partial'}];
  const check=()=>supplyReport([{group:1,ports}],
    [{item:'iron-ingot',production:30,consumption:45.01,difference:-15.01}],new Map());
  const result=check();
  assert.equal(result.factory[0].production,45);
  assert.match(result.problems.join(),/主干供给不足.*iron-ingot.*15.01/);
  assert.doesNotMatch(result.problems.join(),/全厂供给不足/);
  ports[1].rate=10;
  assert.match(check().problems.join(),/全厂供给不足.*iron-ingot.*5.01/);
});

function materialFlow(entries, ...raw) {
  const csv = csvFor(...entries.map(e => e.item), ...raw);
  const result = buildMaterialFlow(csv, game, entries);
  assert.deepEqual(result.problems, []);
  return result;
}

test('buildSpec 恰好 250% 不增机，超出整机容量的余量只分给末台', () => {
  const csv = parseFactoriolabCsv(csvFor('alclad-aluminum-sheet', 'alumina-solution'));
  const { steps, problems } = buildSpec(csv, game);
  assert.deepEqual(problems, []);
  assert.deepEqual(steps.map(s => [s.item, s.count, s.clock, s.clocks, s.tailClock]), [
    ['alclad-aluminum-sheet', 1, 2.5, [2.5], 2.5],
    ['alumina-solution', 3, 2.5, [2.5, 2.5, Math.fround(59.5/120)], Math.fround(59.5/120)],
  ]);
});

test('原矿只登记消费组，终端铁锭只登记生产组，两者都不连线', () => {
  const ingot = { item: 'iron-ingot', group: 0, layer: 0 };
  const { flow, byItem } = materialFlow([ingot], 'iron-ore');
  assert.equal(byItem.get('iron-ore').raw, true);
  assert.equal(byItem.get('iron-ingot').raw, false);
  assert.deepEqual(flow.get('iron-ore'), { producers: [], consumers: [ingot], fluid: false, raw: true });
  assert.deepEqual(flow.get('iron-ingot'), { producers: [ingot], consumers: [], fluid: false });
  assert.deepEqual(primaryLinks(flow), []);
});

test('按布局顺序只连首产首消，不按组号、CSV 顺序或同层优先', () => {
  const from = { item: 'iron-ingot', group: 9, layer: 1 };
  const other = { item: 'iron-ingot', group: 1, layer: 0 };
  const to = { item: 'iron-rod', group: 8, layer: 0 };
  const plate = { item: 'iron-plate', group: 2, layer: 1 };
  const { flow } = materialFlow([from, to, other, plate]);
  assert.deepEqual(flow.get('iron-ingot'), { producers: [from, other], consumers: [to, plate], fluid: false });
  assert.deepEqual(primaryLinks(flow), [
    { item: 'iron-ingot', from, to, fluid: false, byproduct: false, sameLayer: false },
  ]);
});

test('首产首消同组时跳过，不改连后续消费组', () => {
  const model = materialFlow([
    { item: 'iron-ingot', group: 0, layer: 0 },
    { item: 'iron-rod', group: 0, layer: 0 },
    { item: 'iron-plate', group: 1, layer: 0 },
  ]);
  assert.deepEqual(primaryLinks(model.flow), []);
  assert.equal(routing.flowReport(model,game,true).materials['iron-ingot'].skip,'同组');
});

test('铝渣副产水默认回流，禁用副产或声明原水时只保留主产溶液', () => {
  const solution = { item: 'alumina-solution', group: 0, layer: 0 };
  const scrap = { item: 'aluminum-scrap', group: 1, layer: 0 };
  const entries = [solution, scrap];
  const { flow } = materialFlow(entries);
  const main = { item: solution.item, from: solution, to: scrap, fluid: true, byproduct: false, sameLayer: true };
  const water = { item: 'water', from: scrap, to: solution, fluid: true, byproduct: true, sameLayer: true };
  assert.deepEqual(new Set(primaryLinks(flow)), new Set([main, water]));
  assert.deepEqual(primaryLinks(flow, { includeByproducts: false }), [main]);
  const raw = materialFlow(entries, 'water').flow;
  assert.equal(raw.get('water').raw, true);
  assert.deepEqual(primaryLinks(raw), [main]);
});

test('流量报告按回读时钟核算副产水，区分跨层跳过、加泵请求和原水', () => {
  const entries = ['alumina-solution','aluminum-scrap'].map((item, group) => ({
    item, group, layer:group, slug:'refinery', objects:[`m${group}`],
  }));
  const objects = entries.map(({item,group}) => ({instanceName:`m${group}`, typePath:game.machines.refinery.buildPath,
    properties:{mCurrentRecipe:{value:{pathName:game.recipes[item].path}}, mPendingPotential:{value:group ? 0.5 : 1}},
  }));
  const report = (all, raw='') => {
    const csv = `export\nItem,Items,Recipe,Machine\nalumina-solution,120,alumina-solution,refinery\naluminum-scrap,180,aluminum-scrap,refinery${raw}`;
    const model = buildMaterialFlow(csv,game,entries,objects);
    assert.deepEqual(model.problems,[]);
    return routing.flowReport(model,game,all).materials;
  };
  const local = report(false);
  assert.equal(local.water.skip,'跨层未启用');
  assert.equal(local.water.producers[0].rate,60);
  assert.equal(local.water.producers[0].byproduct,true);
  assert.equal(local.water.consumers[0].rate,180);
  assert.deepEqual(report(true).water.request,{fromGroup:1,toGroup:0,pump:true});
  assert.equal(report(true,'\nwater,120,water,water-extractor').water.skip,'原料');
});

test('报告标明核电裸机不接主干', () => {
  const csv='export\nItem,Items,Recipe,Machine\nuranium-fuel-rod,1,uranium-fuel-rod,manufacturer\nuranium-waste,25,uranium-waste,nuclear-power-plant';
  const model=buildMaterialFlow(csv,game,[{item:'uranium-fuel-rod',group:1},{item:'uranium-waste',group:2,slug:'nuclear-power-plant'}]);
  assert.deepEqual(model.problems,[]);
  assert.equal(routing.flowReport(model,game,true).materials['uranium-fuel-rod'].skip,'核电裸机');
});

test('原料声明缺少物品名时阻止跨组把水改成副产回流', () => {
  const entries=['alumina-solution','aluminum-scrap'].map((item,group)=>({item,group,layer:0}));
  const csv='export\nItem,Items,Recipe,Machine\nalumina-solution,120,alumina-solution,refinery\naluminum-scrap,180,aluminum-scrap,refinery\n,120,water,water-extractor';
  const result=buildMaterialFlow(csv,game,entries);
  assert.ok(result.problems.some(s=>s.includes('未解析')));
});

for (const [source, item, target, fluid] of [
  ['ficsonium-fuel-rod', 'dark-matter-residue', 'dark-matter-crystal', true],
  ['alumina-solution', 'silica', 'aluminum-ingot', false],
]) {
  test(`配方副产 ${item} 不标记加泵，关闭副产后不连线`, () => {
    const from = { item: source, group: 0, layer: 1 };
    const to = { item: target, group: 1, layer: 1 };
    const { flow } = materialFlow([from, to]);
    const link = { item, from, to, fluid, byproduct: false, sameLayer: true };
    assert.deepEqual(primaryLinks(flow), [link]);
    assert.deepEqual(primaryLinks(flow, { includeByproducts: true }), [link]);
    assert.deepEqual(primaryLinks(flow, { includeByproducts: false }), []);
  });
}
