import test from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { collectPorts } from '../../src/lib/ports.js';
import { blockPorts, crossRequests, portId } from '../../src/lib/routing-ports.js';
import { loadTemplate, placeTemplate } from '../../src/lib/template-block.js';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const { buildPath, clearance } = game.machines.refinery;
const tpl = loadTemplate('blueprints/重写模板', '精炼厂C.sbp', 'Build_OilRefinery_C', new Map([[buildPath, clearance]]));

function refineries() {
  let id = 0;
  const objects = [], entries = [];
  function place(item, recipe, layer) {
    const group = entries.length, x = group * 2400;
    const block = placeTemplate(tpl, {
      position: { x, y: 0, z: layer * 5600 }, yaw: 180 - tpl.origYaw, serial: () => ++id,
      schema, game, step: { item, recipe, machine: 'refinery' },
    });
    const bounds = { minX: x, maxX: x + tpl.w, minY: tpl.firstPos.y - tpl.maxY, maxY: tpl.firstPos.y - tpl.minY };
    const entry = { item, slug: 'refinery', group, layer, bounds, objects: block.objects.map(o => o.instanceName) };
    objects.push(...block.objects);
    entries.push(entry);
    return entry;
  }
  const solution = place('alumina-solution', 'alumina-solution', 0);
  const scrap = place('aluminum-scrap', 'aluminum-scrap', 0);
  const iron = place('iron-ingot', 'iron-ingot-pure', 1);
  const flow = new Map([
    ['alumina-solution', { producers: [solution], consumers: [scrap], fluid: true }],
    ['water', { producers: [scrap], consumers: [iron], fluid: true }],
  ]);
  const byName = new Map(objects.map(o => [o.instanceName, o]));
  const free = entry => collectPorts({ bounds: entry.bounds, objects: entry.objects.map(n => byName.get(n)) });
  const requests = allLayers => crossRequests(flow, entries, objects, game, allLayers);
  return { solution, scrap, iron, byName, free, requests };
}

test('同一总线保留所有备用口：出口从东到西，入口从西到东', () => {
  const { solution, scrap, free, requests } = refineries();
  const outlets = free(solution).fluidOut;
  const inlets = free(scrap).fluidIn;
  for (const ports of [outlets, inlets]) {
    ports.sort((a, b) => a.pos.x - b.pos.x);
    assert.ok(ports.length >= 2 && ports[0].pos.x < ports.at(-1).pos.x);
  }
  // 让两端都先枚举到次选口，避免模板的对象顺序碰巧符合要求。
  for (const [entry, first] of [[solution, outlets[0]], [scrap, inlets.at(-1)]]) {
    const id = portId(first);
    entry.objects = [id, ...entry.objects.filter(name => name !== id)];
  }
  const [request] = requests(false);
  assert.deepEqual(request.from.map(portId), outlets.reverse().map(portId));
  assert.deepEqual(request.to.map(portId), inlets.map(portId));
});

test('同层只保留氧化铝溶液，全层还包含通往上层的副产水', () => {
  const { solution, scrap, iron, requests } = refineries();
  const endpoints = ({ item, from, to }) => [item, from[0].entry.group, to[0].entry.group];
  const local = ['alumina-solution', solution.group, scrap.group];
  assert.deepEqual(requests(false).map(endpoints), [local]);
  assert.deepEqual(requests(true).map(endpoints), [local, ['water', scrap.group, iron.group]]);
});

test('断开精炼厂进液连接后，孤立管网和机器裸口均不能作为入口', () => {
  const { scrap, byName, free, requests } = refineries();
  const [inlet] = free(scrap).fluidIn;
  const machine = scrap.objects.map(n => byName.get(n)).find(o => o.typePath === buildPath);
  const input = byName.get(`${machine.instanceName}.PipeInputFactory`);
  const peer = byName.get(input.properties.mConnectedComponent.value.pathName);
  assert.equal(peer.properties.mConnectedComponent.value.pathName, input.instanceName);
  delete input.properties.mConnectedComponent;
  delete peer.properties.mConnectedComponent;

  const { fluidAny, fluidIn } = free(scrap);
  assert.ok(fluidAny.some(p => portId(p) === portId(inlet)));
  assert.ok(fluidIn.some(p => portId(p) === input.instanceName));
  const ports = blockPorts(scrap, byName, game);
  assert.deepEqual(ports.filter(p => p.fluid && p.bus === 'in').map(portId), []);
  assert.deepEqual(requests(false)[0].to, []);
});
