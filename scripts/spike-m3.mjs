// M3 打样两张：
//   1) 9 台铁棒 → 9 台螺丝，两排 x 完全对齐，9 根**纯竖直**带子（不拐弯，走廊收窄到 8 m）；
//   2) 1 进 3 出的分流器，居中对称：中间一根纯竖直，两侧镜像 L 形。
// 目的：验证带子能接上端口、物料能流、拐角有圆弧、分流器朝向正、三路均分。
import fs from 'node:fs';
import { buildMachine, assemble, write, verify, cloneSample } from '../src/lib/blueprint.js';
import {
  addBelts,
  findBeltCrossings,
  machinePorts,
  portPath,
  rotatePort,
} from '../src/lib/belt.js';

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const ports = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));

const SPEC = { slug: 'constructor-id', recipe: 'iron-rod' };
const NEXT = { slug: 'constructor-id', recipe: 'screw' };
const COUNT = 9;
const PITCH = 1200; // 机器宽 800（净空 ±400）+ 400 间距，全部落在 400 网格上

const machineOf = (slug) => game.machines[slug];
const c = machineOf(SPEC.slug).clearance;
const halfW = -c.min.x * 100; // 400
const frontY = -c.min.y * 100; // 500：机器原点 → 净空前缘

let serial = 200000000;
/** 一排机器：AABB 左下角落在 (i*PITCH, y)，所以机器原点要减掉净空前缘。 */
const row = (spec, originY) =>
  Array.from({ length: COUNT }, (_, i) =>
    buildMachine(schema, game, {
      slug: spec.slug,
      recipe: spec.recipe,
      clock: 1,
      position: { x: i * PITCH - halfW, y: originY, z: 0 },
      serial: (serial += 100),
    }),
  );

// 下游那排的输入口要留出 800 的走廊净空：输出口 y=800，输入口 y=2000
const up = row(SPEC, frontY);
const down = row(NEXT, frontY + 1800);

const out = machinePorts(ports, machineOf(SPEC.slug).buildPath).find((p) => p.dir === 'out');
const inp = machinePorts(ports, machineOf(NEXT.slug).buildPath).find((p) => p.dir === 'in');

const worldOf = (entity, port) => {
  const t = entity.objects[0].transform.translation;
  return { x: t.x + port.offset.x, y: t.y + port.offset.y, z: t.z + port.offset.z };
};
const connectLink = (fromEnt, fromPort, toEnt, toPort, via, flow) => ({
  points: portPath(worldOf(fromEnt, fromPort), fromPort, worldOf(toEnt, toPort), toPort, via),
  flow,
  from: { entity: fromEnt, port: fromPort.name },
  to: { entity: toEnt, port: toPort.name },
});

const links = up.map((a, i) => connectLink(a, out, down[i], inp, [], 60));

const belts = addBelts(schema, game, { links, serial: () => (serial += 100) });
if (belts.problems.length) {
  console.error(belts.problems.join('\n'));
  process.exit(1);
}

const bounds = {
  minX: -halfW,
  maxX: COUNT * PITCH - halfW,
  minY: frontY - 500,
  maxY: frontY + 2800,
};
const blueprint = assemble(schema, game, [...up, ...down, ...belts.belts], { bounds });
const { sbp, cfg } = write(blueprint);
const problems = verify(schema, game, sbp, cfg, [...up, ...down], belts.belts);
fs.mkdirSync('tmp/gen', { recursive: true });
fs.writeFileSync('tmp/gen/m3-chain.sbp', sbp);
fs.writeFileSync('tmp/gen/m3-chain.sbpcfg', cfg);
console.log(`机器 ${up.length + down.length} 台 / 带子 ${belts.stats.belts} 根 / 对象 ${blueprint.objects.length} 个`);
console.log(`链路 ${links.length} 条（纯竖直，长 ${(1200 / 100).toFixed(0)} m）`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('回读自检通过');

// ---- 第二张：1 进 3 出的分流器，左右镜像对称 ----
// 分流器原点在它的**端口高度**：机器原点在地面、端口 z=100，所以分流器 z=100。
// yaw 90° 后端口朝世界轴：Input1 → -y（朝喂料机）、Output1 → +y（朝中间那台）、
// Output2 → -x、Output3 → +x（左右各一台）。
const SPLITTER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
const splitterSample = schema.buildings?.[SPLITTER_PATH];
if (!splitterSample) throw new Error('schema 里没有分流器样本');
const YAW = 90;
const SPLIT_Y = 800;
const splitter = {
  ...cloneSample(splitterSample, {
    serial: (serial += 100),
    position: { x: 0, y: SPLIT_Y, z: 100 },
    yaw: YAW,
  }),
  kind: 'splitter',
};
const sp = machinePorts(ports, SPLITTER_PATH).map((p) => rotatePort(p, YAW));
const spPort = (name) => sp.find((p) => p.name === name);

const feed = buildMachine(schema, game, {
  slug: SPEC.slug,
  recipe: SPEC.recipe,
  clock: 1,
  position: { x: 0, y: 0, z: 0 },
  serial: (serial += 100),
});
const EAT_Y = 1700;
const eaters = [-1600, 0, 1600].map((x) =>
  buildMachine(schema, game, {
    slug: NEXT.slug,
    recipe: NEXT.recipe,
    clock: 1,
    position: { x, y: EAT_Y, z: 0 },
    serial: (serial += 100),
  }),
);
// 侧边两条走在 y = 分流器出口所在的 800 这条线上，只拐一个直角
const splitLinks = [
  connectLink(feed, out, splitter, spPort('Input1'), [], 60),
  connectLink(splitter, spPort('Output1'), eaters[1], inp, [], 20),
  connectLink(splitter, spPort('Output2'), eaters[0], inp, [{ x: -1600, y: SPLIT_Y, z: 100 }], 20),
  connectLink(splitter, spPort('Output3'), eaters[2], inp, [{ x: 1600, y: SPLIT_Y, z: 100 }], 20),
];

const splitBelts = addBelts(schema, game, { links: splitLinks, serial: () => (serial += 100) });
const splitMachines = [feed, ...eaters];
const crossings = findBeltCrossings(splitBelts.belts, splitMachines, game);
if (splitBelts.problems.length || crossings.length) {
  console.error([...splitBelts.problems, ...crossings.slice(0, 5)].join('\n'));
  process.exit(1);
}
const splitBlue = assemble(schema, game, [...splitMachines, splitter, ...splitBelts.belts], {
  bounds: { minX: -2400, maxX: 2400, minY: -600, maxY: 2400 },
});
const splitOut = write(splitBlue);
fs.writeFileSync('tmp/gen/m3-splitter.sbp', splitOut.sbp);
fs.writeFileSync('tmp/gen/m3-splitter.sbpcfg', splitOut.cfg);
const splitProblems = verify(schema, game, splitOut.sbp, splitOut.cfg, splitMachines, [
  splitter,
  ...splitBelts.belts,
]);
if (splitProblems.length) {
  console.error(splitProblems.join('\n'));
  process.exit(1);
}
console.log(`分流器打样：机器 ${splitMachines.length} 台 / 带子 ${splitBelts.stats.belts} 根 → tmp/gen/m3-splitter.sbp`);
console.log('回读自检通过');
