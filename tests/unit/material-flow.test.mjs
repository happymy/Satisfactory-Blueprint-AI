import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { parseFactoriolabCsv } from '../../src/lib/csv.js';
import { buildMaterialFlow, primaryLinks } from '../../src/lib/material-flow.js';
import { buildSpec } from '../../src/lib/spec.js';
import * as routing from '../../src/lib/routing-ports.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const game = JSON.parse(read('../../src/data/game.json'));
const rows = read('../../doc/factoriolab_list.csv').split(/\r?\n/);
const csvFor = (...items) => rows.filter((row, i) => i < 2 || items.includes(row.split(',', 1)[0])).join('\n');
const ironPlan = `export\nItem,Items,Recipe,Machine\niron-ingot,90,iron-ingot,smelter`;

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
    ['alumina-solution', 3, 2.5, [2.5, 2.5, 0.4958], 0.4958],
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
