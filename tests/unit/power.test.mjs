import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { buildMachine } from '../../src/lib/blueprint.js';
import { routeSpace } from '../../src/lib/layer-assign.js';
import { addPower, auditPower } from '../../src/lib/power.js';

const data = name => JSON.parse(readFileSync(new URL(`../../src/data/${name}.json`, import.meta.url), 'utf8'));
const game = data('game'), schema = data('schema');
const layers = [{ base: 0, h: 3200 }, { base: 3200, h: 3200 }];

function supply(slots) {
  let id = 0;
  const serial = () => ++id;
  const machines = slots.map(({ layer, row }) => buildMachine(schema, game, {
    slug: 'smelter', recipe: 'iron-ingot', clock: 1, yaw: 90, serial: serial(),
    position: { x: 800, y: 200 + row * 2400, z: layers[layer].base },
  }));
  const layout = { layers, machines: machines.map((m, i) => ({ instance: m.instanceName, slug: m.slug, layer: slots[i].layer })) };
  const { boxes } = routeSpace(layout, game, machines.flatMap(m => m.objects));
  const placements = slots.map(({ layer, row }, i) => ({ layer, row, baseZ: layers[layer].base, aabb: boxes[i] }));
  const bounds = { minX: 0, maxX: 1600, minY: -800, maxY: 4000 };
  const result = addPower(schema, { machines, placements, bounds, game, serial });
  assert.deepEqual(result.problems, []);
  return { ...result, machines, boxes };
}

test('吸附后的原砖心落入旋转 90° 的冶炼器，电杆移到净空外的砖心', () => {
  const { poles, boxes: [box] } = supply([{ layer: 0, row: 0 }]);
  const inside = (x, y) => x > box.minX && x < box.maxX && y > box.minY && y < box.maxY;
  assert.ok(inside(1200, 400));
  const { x, y } = poles[0].objects[0].transform.translation;
  assert.equal(inside(x, y), false);
  assert.ok(Number.isInteger((x - 400) / 800) && Number.isInteger((y - 400) / 800));
});

test('同层两行电杆互联，上层同排独立供电，每台机器只接本层一根引线', () => {
  const { machines, poles, wires } = supply([{ layer: 0, row: 0 }, { layer: 0, row: 1 }, { layer: 1, row: 0 }]);
  const objects = [...machines, ...poles, ...wires].flatMap(e => e.objects);
  assert.equal(auditPower(objects, layers).poles, 3);
  assert.equal(wires.length, 4);
  const heights = new Map([...machines, ...poles].map(e => [`${e.instanceName}.PowerConnection`, e.objects[0].transform.translation.z]));
  for (const { objects: [wire] } of wires) {
    const { source, target } = wire.specialProperties;
    assert.equal(heights.get(source.pathName), heights.get(target.pathName));
  }
  for (const m of machines)
    assert.equal(m.objects.find(o => o.instanceName.endsWith('.PowerConnection')).properties.mWires.values.length, 1);
});
