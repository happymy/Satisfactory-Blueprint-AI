// 步骤2：组内机器布线。模板自带带子/管道已把机器端口整理好，
// 因此连的是「块对外暴露的自由端口」(collectPorts)，不是机器裸端口。
// 同组相邻块：上一块 out 自由口 → 下一块 in 自由口，直线最短距离。只布组内、同层。
// 用法: node scripts/gen-wire.mjs <布局蓝图.sbp> <布局映射.json> [--name group-wired]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const { assemble, write } = await import('../src/lib/blueprint.js');
const { addBelts } = await import('../src/lib/belt.js');
const { addPipes } = await import('../src/lib/pipe.js');
const { collectPorts } = await import('../src/lib/ports.js');
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const argOf = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

const layoutSbp = process.argv[2] ?? 'demo/核电优化配方-仅布局.sbp';
const mapFile = process.argv[3] ?? 'tmp/group-nuke-layout.json';
const name = argOf('name', '核电优化配方-组内布线');
const GAME_DIR = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));

const bp = Parser.ParseBlueprintFiles('wire', ab(fs.readFileSync(layoutSbp)), ab(fs.readFileSync(layoutSbp.replace(/\.sbp$/, '.sbpcfg'))), { throwErrors: true });
const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
const entriesMeta = map.entries ?? [];

// 蓝图对象按 instanceName 索引
const objByInst = new Map(bp.objects.map((o) => [o.instanceName, o]));
// 构造 entry：{objects, bounds}（供 collectPorts）
const entries = entriesMeta.map((e) => ({
  ...e,
  objects: e.objects.map((n) => objByInst.get(n)).filter(Boolean),
}));

// 把 collectPorts 的 port 转成 addBelts/from 需要的 {entity, port}
// entity 用「整组对象」构造（端口组件都在其中），instanceName = port.host 的 instanceName
const asEndpoint = (entry, p) => ({
  entity: { objects: entry.objects, instanceName: p.host.instanceName },
  port: p.name,
  pos: p.pos,
});

const beltLinks = [];
const pipeLinks = [];
const skip = [];
let wired = 0, pairs = 0;

// 按 (item, layer) 分组，按 X 排序，切成子组（间距>3000 视为不同组）
const buckets = new Map();
for (const e of entries) {
  const key = `${e.item}|${e.layer}`;
  if (!buckets.has(key)) buckets.set(key, []);
  buckets.get(key).push(e);
}
for (const [, arr] of buckets) {
  arr.sort((a, b) => a.bounds.minX - b.bounds.minX);
  let sub = [arr[0]];
  const flush = () => {
    if (sub.length >= 2) for (let i = 1; i < sub.length; i++) connectPair(sub[i - 1], sub[i]);
    sub = [];
  };
  for (let i = 1; i < arr.length; i++) {
    if (arr[i].bounds.minX - arr[i - 1].bounds.maxX > 2000) { flush(); sub = [arr[i]]; }
    else sub.push(arr[i]);
  }
  flush();
}

function connectPair(a, b) {
  pairs++;
  const pa = collectPorts(a), pb = collectPorts(b);
  // 同配方机器并联：输入连输入、输出连输出（形成进料总线 / 出料总线），不是输入接输出。
  // 上一块(a) → 下一块(b)，各取一个同类自由口。
  // 固体 in→in
  if (pa.solidIn.length && pb.solidIn.length) {
    const o = pa.solidIn[0], i = pb.solidIn[0];
    beltLinks.push({ points: [o.pos, i.pos], flow: 1200, from: asEndpoint(a, o), to: asEndpoint(b, i) });
    wired++;
  }
  // 固体 out→out
  if (pa.solidOut.length && pb.solidOut.length) {
    const o = pa.solidOut[0], i = pb.solidOut[0];
    beltLinks.push({ points: [o.pos, i.pos], flow: 1200, from: asEndpoint(a, o), to: asEndpoint(b, i) });
    wired++;
  }
  // 液体 in→in / out→out
  if (pa.fluidIn.length && pb.fluidIn.length) {
    const o = pa.fluidIn[0], i = pb.fluidIn[0];
    pipeLinks.push({ item: 'water', points: [o.pos, i.pos], from: asEndpoint(a, o), to: asEndpoint(b, i) });
    wired++;
  }
  if (pa.fluidOut.length && pb.fluidOut.length) {
    const o = pa.fluidOut[0], i = pb.fluidOut[0];
    pipeLinks.push({ item: 'water', points: [o.pos, i.pos], from: asEndpoint(a, o), to: asEndpoint(b, i) });
    wired++;
  }
  if (!pa.solidIn.length && !pa.fluidIn.length) skip.push(`组 ${a.group}(${a.item}) 无对外 in 自由口`);
  if (!pb.solidOut.length && !pb.fluidOut.length) skip.push(`组 ${b.group}(${b.item}) 无对外 out 自由口`);
}

let serialNo = 800000;
const serial = () => serialNo++;
const belt = addBelts(schema, game, { links: beltLinks, serial });
const pipe = addPipes(schema, { links: pipeLinks, serial });
const problems = [...belt.problems, ...pipe.problems, ...skip];

// 在布局蓝图对象之上追加带子/管道
const allObjects = [...bp.objects, ...belt.belts.flatMap((e) => e.objects), ...belt.lifts.flatMap((e) => e.objects), ...pipe.pipes.flatMap((e) => e.objects)];
const blueprint = { header: structuredClone(bp.header), config: structuredClone(bp.config), compressionInfo: structuredClone(bp.compressionInfo ?? schema.compression), objects: allObjects };
const { sbp, cfg } = write(blueprint);

fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp); fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
fs.mkdirSync(GAME_DIR, { recursive: true });
fs.copyFileSync(out, path.join(GAME_DIR, `${name}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, `${name}.sbpcfg`));

console.log(`${name}: ${pairs} 对相邻块, ${wired} 条组内连线 (带 ${belt.belts.length} / 管 ${pipe.pipes.length})`);
console.log(`对象 ${bp.objects.length} → ${allObjects.length}`);
if (skip.length) console.log(`无自由端口提示 ${skip.length}:`, skip.slice(0, 8));
if (belt.problems.length || pipe.problems.length) console.log('布线问题:', [...belt.problems, ...pipe.problems].slice(0, 8));
console.log(`已放入游戏目录: ${GAME_DIR}\\${name}.sbp`);
