import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { buildMachine } from '../../src/lib/blueprint.js';
import { routeSpace } from '../../src/lib/layer-assign.js';
import { addPower, auditPower, linkFloors, powerPumps } from '../../src/lib/power.js';
import { addFloor } from '../../src/lib/foundation.js';
import { buildPump, paintPipe } from '../../src/lib/pipe.js';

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
  const placements = slots.map(({ layer, row, pumps }, i) => ({ layer, row, pumps, baseZ: layers[layer].base, aabb: boxes[i] }));
  const bounds = { minX: 0, maxX: 1600, minY: -800, maxY: 4000 };
  const result = addPower(schema, { machines, placements, bounds, game, serial });
  assert.deepEqual(result.problems, []);
  return { ...result, machines, boxes, serial, layout };
}

test('吸附后的原砖心落入旋转 90° 的冶炼器，电杆移到净空外的砖心', () => {
  const { poles, boxes: [box] } = supply([{ layer: 0, row: 0 }]);
  const inside = (x, y) => x > box.minX && x < box.maxX && y > box.minY && y < box.maxY;
  assert.ok(inside(1200, 400));
  const { x, y } = poles[0].objects[0].transform.translation;
  assert.equal(inside(x, y), false);
  assert.ok(Number.isInteger((x - 400) / 800) && Number.isInteger((y - 400) / 800));
});

test('同排五台机器各带一台模板泵时，提前分杆保留泵和杆间接线位',()=>{
  const {poles}=supply(Array(5).fill({layer:0,row:0,pumps:1}));
  assert.equal(poles.length,2);
  assert.notDeepEqual(poles[0].objects[0].transform.translation,poles[1].objects[0].transform.translation);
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

function grid() {
  const result=supply([{layer:0,row:0},{layer:1,row:0}]);
  const {machines,poles,wires,layout,serial}=result;
  const tiles=[], positions=[];
  for (const {base} of layers) {
    const floor=addFloor(schema,{bounds:{minX:-1600,minY:-800,maxX:3200,maxY:3200},base,serial});
    const tile=floor.tiles[0].objects[0];
    paintPipe(tile,[1,0,0]);
    positions.push({...tile.transform.translation,z:base});
    tiles.push(...floor.tiles);
  }
  layout.mainPole=linkFloors(schema,result,positions,serial);
  const objects=[...tiles,...machines,...poles,...wires].flatMap(e=>e.objects);
  const main=objects.find(o=>o.instanceName===layout.mainPole);
  const audit=()=>auditPower(objects,layers,undefined,layout);
  function cut(wire) {
    objects.splice(objects.indexOf(wire),1);
    for (const {properties} of objects) if (properties?.mWires)
      properties.mWires.values=properties.mWires.values.filter(r=>r.pathName!==wire.instanceName);
  }
  return {main,objects,wires,layout,audit,cut,serial};
}

test('总杆对准底层左上红砖，与上层落地杆直连；删去跨层线及两端登记也能发现断网',()=>{
  const {main,audit,wires,cut}=grid();
  assert.deepEqual(main.transform.translation,{x:-1200,y:-400,z:0});
  const result=audit();
  assert.equal(result.reachedMachines,2);
  assert.equal(result.free,8);
  const cross=wires.map(w=>w.objects[0]).find(w=>w.properties.mCachedLength.value===3200);
  cut(cross);
  assert.throws(audit,/跨层|未连通|不可达/);
});

test('总杆偏离实物红砖或杆间距离超过 100 m 均拒绝',()=>{
  const {main,audit,objects,layout}=grid();
  main.transform.translation.x+=100;
  assert.throws(audit,/红砖/);
  main.transform.translation.x-=100;
  const load=objects.find(o=>o.instanceName===layout.machines[0].instance);
  load.transform.translation.x+=12000;
  assert.throws(audit,/线长|100 m/);
});

test('删除机器引线及两端登记后，仍能定位未接电的机器',()=>{
  const {audit,wires,cut,layout}=grid();
  const name=layout.machines[0].instance;
  cut(wires.find(w=>w.objects[0].specialProperties.target.pathName.startsWith(name+'.')).objects[0]);
  assert.throws(audit,e=>e.message.includes(name));
});

test('泵在总杆还剩一个外接位时改接同层其他杆，回读拒绝占满总杆',()=>{
  const {main,objects,layout,audit,serial}=grid();
  const add=(count,reserve)=>{
    const pumps=Array.from({length:count},()=>buildPump(schema,{position:{x:-1200,y:-400,z:600},serial:serial()}));
    const wires=powerPumps(schema,pumps,objects,layers,serial,undefined,reserve);
    objects.push(...pumps.flatMap(p=>p.objects),...wires);
  };
  add(8,layout.mainPole);
  assert.equal(audit().free,1);
  assert.equal(audit().reachedPumps,8);
  add(1,undefined);
  assert.equal(objects.find(o=>o.instanceName===`${main.instanceName}.PowerConnection`).properties.mWires.values.length,10);
  assert.throws(audit,/外接/);
});

test('同层近杆被占满时，改接有备选的泵，给只能接近杆的泵留位',()=>{
  const {main,objects,layout,audit,serial}=grid();
  const near=objects.find(o=>o!==main && o.typePath===main.typePath && o.transform.translation.z===0);
  const pos=near.transform.translation;
  const pumps=Array.from({length:9},(_,i)=>buildPump(schema,{
    position:{x:pos.x+(i===8?5500:0),y:pos.y,z:600},serial:serial(),
  }));
  const wires=powerPumps(schema,pumps,objects,layers,serial,undefined,layout.mainPole);
  objects.push(...pumps.flatMap(p=>p.objects),...wires);
  const {feeds,free,reachedPumps}=audit();
  assert.equal(feeds.get(pumps[8].instanceName),near.instanceName);
  assert.equal(reachedPumps,9);
  assert.equal(free,7);
});
