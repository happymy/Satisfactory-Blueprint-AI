// M3 打样：一行 9 台铁棒 → 一行 9 台螺丝，中间一条宽走廊，9 根带子各占一条车道。
// 目的只有一个：在游戏里验证带子能连上机器、物料能流过去。分流/合流和通用走线后面再做。
import fs from 'node:fs';
import { buildMachine, assemble, write, verify } from '../src/lib/blueprint.js';
import { addBelts, manhattan, machinePorts } from '../src/lib/belt.js';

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
