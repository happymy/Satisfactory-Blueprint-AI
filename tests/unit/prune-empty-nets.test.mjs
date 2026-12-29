import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { beltNets, findEmptyNetActors } from '../../src/lib/prune-empty-nets.js';
import { loadTemplate } from '../../src/lib/template-block.js';

const { recipes } = JSON.parse(readFileSync(new URL('../../src/data/game.json', import.meta.url), 'utf8'));
const template = (file, cls) => loadTemplate('blueprints/satble test2', file, cls, new Map()).objects;
const converter = () => template('转化站 A.sbp', 'Build_Converter_C');

test('电脑配方只删制造器第四路 InPut3 的整条物流链，保留其余带网和支架', () => {
  const objects = template('5 制造器 C.sbp', 'Build_ManufacturerMk1_C');
  const spare = beltNets(objects).find(net => net.mports.some(p => /^input3$/i.test(p.name)));
  const expected = new Set(spare.comps.map(c => c.parentEntityName));
  expected.delete(spare.mports[0].host.instanceName);
  assert.equal(expected.size, 4);
  assert.deepEqual(findEmptyNetActors(objects, recipes.computer, 'manufacturer'), expected);
});

test('转化站模糊管口按配方判定：暗物质残渣保留输出管，纯固体配方只删管网', () => {
  const objects = converter();
  const pipes = objects.filter(o => o.transform && o.typePath.includes('Build_Pipeline')).map(o => o.instanceName);
  assert.equal(pipes.length, 3);
  const gas = findEmptyNetActors(objects, recipes['dark-matter-residue'], 'converter');
  assert.ok(pipes.every(name => !gas.has(name)));
  assert.deepEqual(findEmptyNetActors(objects, recipes['aluminum-ficsite-ingot'], 'converter'), new Set(pipes));
});

test('脱离机器的带网和管网即使配方不用也保留', () => {
  const objects = converter();
  for (const o of objects) {
    const peer = o.properties?.mConnectedComponent?.value.pathName;
    if (peer && (o.instanceName.includes('Build_Converter_C') || peer.includes('Build_Converter_C')))
      delete o.properties.mConnectedComponent;
  }
  assert.equal(findEmptyNetActors(objects, recipes['aluminum-ficsite-ingot'], 'converter').size, 0);
});
