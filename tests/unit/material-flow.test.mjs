import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { parseFactoriolabCsv } from '../../src/lib/csv.js';
import { buildMaterialFlow, primaryLinks } from '../../src/lib/material-flow.js';
import { buildSpec } from '../../src/lib/spec.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const game = JSON.parse(read('../../src/data/game.json'));
const rows = read('../../doc/factoriolab_list.csv').split(/\r?\n/);
const csvFor = (...items) => rows.filter((row, i) => i < 2 || items.includes(row.split(',', 1)[0])).join('\n');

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
  const { flow } = materialFlow([
    { item: 'iron-ingot', group: 0, layer: 0 },
    { item: 'iron-rod', group: 0, layer: 0 },
    { item: 'iron-plate', group: 1, layer: 0 },
  ]);
  assert.deepEqual(primaryLinks(flow), []);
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
