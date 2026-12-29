import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { write } from '../../src/lib/blueprint.js';
import { makeNormalizer } from '../../src/lib/version-normalize.js';

const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));

function readBlueprint(path) {
  const read = ext => new Uint8Array(fs.readFileSync(`blueprints/${path}.${ext}`)).buffer;
  return Parser.ParseBlueprintFiles(path, read('sbp'), read('sbpcfg'), { throwErrors: true });
}

function roundTrip(source) {
  const sample = readBlueprint('satble test2/6 精炼厂 x3 L4 G2');
  assert.equal(source.header.saveVersion, 60);
  assert.equal(sample.header.saveVersion, 46);
  const normalize = makeNormalizer(schema, sample.objects);
  const objects = structuredClone(source.objects).map(normalize);
  const { sbp, cfg } = write({ ...sample, objects });
  const back = Parser.ParseBlueprintFiles('normalized', sbp.buffer, cfg.buffer, { throwErrors: true });
  assert.equal(back.header.saveVersion, 46);
  assert.equal(back.objects.length, source.objects.length);
  return new Map(back.objects.map(o => [o.instanceName, o.properties]));
}

test('精炼厂 C 从 v60 写回 v46：换空库存、移除旧限定和腿偏移、保留全部样条数据', () => {
  const source = readBlueprint('重写模板/精炼厂C');
  const removed = ['mCachedFeetOffset', 'mArbitrarySlotSizes', 'mAllowedItemDescriptors'];
  for (const key of [...removed, 'mInventoryStacks', 'mSplineData']) {
    assert.ok(source.objects.some(o => o.properties?.[key]?.values.length > 0), `模板缺少 ${key}`);
  }
  const empty = Object.values(schema.machines).flatMap(m => m.objects)
    .find(o => o.instanceName.endsWith('.InputInventory')).properties.mInventoryStacks;
  assert.deepEqual(empty.values, []);
  const back = roundTrip(source);
  for (const { instanceName, properties } of source.objects) {
    assert.ok(back.has(instanceName), instanceName);
    const after = back.get(instanceName);
    for (const key of removed) assert.equal(after?.[key], undefined, `${instanceName}.${key}`);
    if (properties?.mInventoryStacks) {
      assert.deepEqual(after.mInventoryStacks.values, empty.values);
      assert.deepEqual(after.mInventoryStacks.propertyTagType, empty.propertyTagType);
      assert.equal(after.mInventoryStacks.structTag.subtype, empty.structTag.subtype);
    }
    if (!properties?.mSplineData) continue;
    const points = properties.mSplineData.values;
    const spline = after.mSplineData;
    assert.equal(spline.structTag.subtype, 'SplinePointData');
    assert.equal(spline.structTag.binarySize, points.length * 294);
    assert.equal(spline.values.length, points.length);
    for (const [i, point] of points.entries()) {
      for (const key of ['Location', 'ArriveTangent', 'LeaveTangent']) {
        assert.deepEqual(spline.values[i].properties[key].value, point.properties[key].value, `${instanceName}[${i}].${key}`);
      }
    }
  }
});

test('v60 样条缺少单侧切线时，v46 回读仅将缺失侧补零', () => {
  const source = readBlueprint('重写模板/精炼厂C');
  const actor = source.objects.find(o => o.properties?.mSplineData);
  const [a, b] = actor.properties.mSplineData.values;
  delete a.properties.ArriveTangent;
  delete b.properties.LeaveTangent;
  const [first, second] = roundTrip(source).get(actor.instanceName).mSplineData.values;
  const zero = { x: 0, y: 0, z: 0 };
  assert.deepEqual(first.properties.ArriveTangent.value, zero);
  assert.deepEqual(first.properties.LeaveTangent.value, a.properties.LeaveTangent.value);
  assert.deepEqual(second.properties.ArriveTangent.value, b.properties.ArriveTangent.value);
  assert.deepEqual(second.properties.LeaveTangent.value, zero);
});
