// M3 打样：一行 9 台铁棒 → 一行 9 台螺丝，中间一条宽走廊，9 根带子各占一条车道。
// 目的只有一个：在游戏里验证带子能连上机器、物料能流过去。分流/合流和通用走线后面再做。
import fs from 'node:fs';
import { buildMachine, assemble, write, verify, cloneSample } from '../src/lib/blueprint.js';
import { addBelts, findBeltCrossings, manhattan, machinePorts } from '../src/lib/belt.js';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const ports = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));

const SPEC = { slug: 'constructor-id', recipe: 'iron-rod', out: 'iron-rod' };
const NEXT = { slug: 'constructor-id', recipe: 'screw', out: 'screw' };
const COUNT = 9;
const GAP = 200; // 机器之间的横向间距
const LANE = 200; // 每条带子占的走廊宽度

const machineOf = (slug) => game.machines[slug];
const c = machineOf(SPEC.slug).clearance;
const w = Math.round((c.max.x - c.min.x) * 100);
const d = Math.round((c.max.y - c.min.y) * 100);

const y0 = -c.min.y * 100;
const y1 = y0 + d + COUNT * LANE + 600;

let serial = 200000000;
const row = (spec, y) =>
  Array.from({ length: COUNT }, (_, i) =>
    buildMachine(schema, game, {
      slug: spec.slug,
      recipe: spec.recipe,
      clock: 1,
      position: { x: i * (w + GAP) - c.min.x * 100, y, z: 0 },
      serial: (serial += 100),
    }),
  );

const up = row(SPEC, y0);
const down = row(NEXT, y1);

const out = machinePorts(ports, machineOf(SPEC.slug).buildPath).filter((p) => p.dir === 'out')[0];
const inp = machinePorts(ports, machineOf(NEXT.slug).buildPath).filter((p) => p.dir === 'in')[0];

const links = up.map((a, i) => {
  const b = down[i];
  const laneY = y0 + d + LANE * (i + 0.5) + 300;
  return {
    points: manhattan(
      { x: a.objects[0].transform.translation.x + out.offset.x, y: a.objects[0].transform.translation.y + out.offset.y, z: out.offset.z },
      { x: b.objects[0].transform.translation.x + inp.offset.x, y: b.objects[0].transform.translation.y + inp.offset.y, z: inp.offset.z },
      laneY,
    ),
    flow: 60,
    from: { entity: a, port: out.name },
    to: { entity: b, port: inp.name },
  };
});

const belts = addBelts(schema, game, { links, serial: () => (serial += 100) });
if (belts.problems.length) {
  console.error(belts.problems.join('\n'));
  process.exit(1);
}

const bounds = { minX: 0, maxX: COUNT * (w + GAP), minY: y0 - d, maxY: y1 + d };
const blueprint = assemble(schema, game, [...up, ...down, ...belts.belts], { bounds });
const { sbp, cfg } = write(blueprint);
const problems = verify(schema, game, sbp, cfg, [...up, ...down], belts.belts);
fs.mkdirSync('tmp/gen', { recursive: true });
fs.writeFileSync('tmp/gen/m3-chain.sbp', sbp);
fs.writeFileSync('tmp/gen/m3-chain.sbpcfg', cfg);
console.log(`机器 ${up.length + down.length} 台 / 带子 ${belts.stats.belts} 根 / 对象 ${blueprint.objects.length} 个`);
console.log(`链路 ${links.length} 条，走廊 y=${(y0 + d + 300).toFixed(0)}–${(y1).toFixed(0)}`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('回读自检通过');

// ---- 第二张：1 进 3 出的分流器，验证均分与落位 ----
// 分流器原点在它的**端口高度**：真实蓝图里地基顶面 500 时分流器 z=600，和机器端口 z=100 齐平。
// 所以地板顶面 = 0 时，分流器 z=100（机器原点在地面，端口 z=100）。
const SPLITTER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
const splitterSample = schema.buildings?.[SPLITTER_PATH];
if (!splitterSample) throw new Error('schema 里没有分流器样本');
const splitter = {
  ...cloneSample(splitterSample, { serial: (serial += 100), position: { x: 0, y: 900, z: 100 } }),
  kind: 'splitter',
};
const feed = buildMachine(schema, game, { slug: SPEC.slug, recipe: SPEC.recipe, clock: 1, position: { x: 0, y: 0, z: 0 }, serial: (serial += 100) });
const eaters = [-1600, 0, 1600].map((x) =>
  buildMachine(schema, game, { slug: NEXT.slug, recipe: NEXT.recipe, clock: 1, position: { x, y: 1500, z: 0 }, serial: (serial += 100) }),
);
const at = (e, p) => {
  const t = e.objects[0].transform.translation;
  return { x: t.x + p.x, y: t.y + p.y, z: t.z + p.z };
};
const sp = ports[SPLITTER_PATH];
const splitLinks = [
  {
    // 送料：铁棒输出口 → 分流器输入口（一口进）
    points: manhattan(at(feed, out.offset), at(splitter, sp.Input1), 600),
    flow: 60,
    from: { entity: feed, port: out.name },
    to: { entity: splitter, port: 'Input1' },
  },
  // 三个出口各接一台螺丝机（Output1 朝 +x，Output2 朝 +y，Output3 朝 -y）
  { points: manhattan(at(splitter, sp.Output1), at(eaters[2], inp.offset), 1200), from: { entity: splitter, port: 'Output1' }, to: { entity: eaters[2], port: inp.name } },
  { points: manhattan(at(splitter, sp.Output2), at(eaters[1], inp.offset), 1250), from: { entity: splitter, port: 'Output2' }, to: { entity: eaters[1], port: inp.name } },
  { points: manhattan(at(splitter, sp.Output3), at(eaters[0], inp.offset), 700), from: { entity: splitter, port: 'Output3' }, to: { entity: eaters[0], port: inp.name } },
].map((l) => ({ ...l, flow: l.flow ?? 20 }));

const splitBelts = addBelts(schema, game, { links: splitLinks, serial: () => (serial += 100) });
const splitMachines = [feed, ...eaters];
const crossings = findBeltCrossings(splitBelts.belts, splitMachines, game);
if (splitBelts.problems.length || crossings.length) {
  console.error([...splitBelts.problems, ...crossings.slice(0, 5)].join('\n'));
  process.exit(1);
}
const splitBlue = assemble(schema, game, [...splitMachines, splitter, ...splitBelts.belts], {
  bounds: { minX: -2600, maxX: 2600, minY: -1000, maxY: 2600 },
});
const splitOut = write(splitBlue);
fs.writeFileSync('tmp/gen/m3-splitter.sbp', splitOut.sbp);
fs.writeFileSync('tmp/gen/m3-splitter.sbpcfg', splitOut.cfg);
const splitProblems = verify(schema, game, splitOut.sbp, splitOut.cfg, splitMachines, [splitter, ...splitBelts.belts]);
if (splitProblems.length) {
  console.error(splitProblems.join('\n'));
  process.exit(1);
}
console.log(`分流器打样：机器 ${splitMachines.length} 台 / 带子 ${splitBelts.stats.belts} 根 → tmp/gen/m3-splitter.sbp`);
console.log('回读自检通过');
