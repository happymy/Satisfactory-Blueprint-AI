// 步骤2：组内机器布线。从布局蓝图 + 机器归属映射，按组把相邻机器的输出→输入直线串接。
// 只布组内、同层；不跨组、不跨层。直线最短距离。
// 用法: node scripts/gen-wire.mjs <布局蓝图.sbp> <机器映射.json> [--name group-wired]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const { assemble, write } = await import('../src/lib/blueprint.js');
const { addBelts } = await import('../src/lib/belt.js');
const { addPipes } = await import('../src/lib/pipe.js');
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const argOf = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

const layoutSbp = process.argv[2] ?? 'demo/核电优化配方-仅布局.sbp';
const mapFile = process.argv[3] ?? 'tmp/group-nuke-layout.json';
const name = argOf('name', '核电优化配方-组内布线');
const GAME_DIR = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const PORTS = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const FLUIDS = new Set(['water','crude-oil','heavy-oil-residue','polymer-resin','fuel','liquid-turbofuel','liquid-biofuel','sulfuric-acid','nitric-acid','alumina-solution','nitrogen-gas','rocket-fuel','dark-matter-residue']);

const bp = Parser.ParseBlueprintFiles('wire', ab(fs.readFileSync(layoutSbp)), ab(fs.readFileSync(layoutSbp.replace(/\.sbp$/, '.sbpcfg'))), { throwErrors: true });
const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
const machines = map.machines ?? [];

// 端口偏移按 yaw 旋转（完整角度）
const rot = (v, yaw) => {
  const h = (yaw * Math.PI) / 180;
  return { x: v.x * Math.cos(h) - v.y * Math.sin(h), y: v.x * Math.sin(h) + v.y * Math.cos(h), z: v.z };
};
// 从蓝图里按 instanceName 找机器 entity（机器实体 + 其端口组件）
const byInst = new Map();
for (const o of bp.objects) {
  // 机器实体 = 有 transform 且带生产属性（配方/时钟）的对象；组件实例名是「实体名.组件名」
  if (o.transform && (o.properties?.mPendingPotential || o.properties?.mCurrentRecipe)) {
    const comps = bp.objects.filter((x) => x.instanceName.startsWith(o.instanceName + '.'));
    byInst.set(o.instanceName, { instanceName: o.instanceName, objects: [o, ...comps] });
  }
}
// 挑端口：固体用 Output*/Input*，液体用 PipeOutput*/PipeInput*
const pickPort = (table, kind) => {
  const names = Object.keys(table ?? {});
  if (kind === 'solidOut') return names.find((n) => /^out/i.test(n) && !/pipe/i.test(n));
  if (kind === 'solidIn') return names.find((n) => /^in/i.test(n) && !/pipe/i.test(n));
  if (kind === 'fluidOut') return names.find((n) => /pipe.*out/i.test(n));
  if (kind === 'fluidIn') return names.find((n) => /pipe.*in/i.test(n));
  return null;
};

const beltLinks = [];
const pipeLinks = [];
const skip = [];
let wired = 0, groups = 0;

// 按 (item, layer) 分组，再按 x 排序；相邻间距过大的视为不同组（超运力拆出的多组）
const buckets = new Map();
for (const m of machines) {
  const key = `${m.item}|${m.layer}`;
  if (!buckets.has(key)) buckets.set(key, []);
  buckets.get(key).push(m);
}
for (const [key, arr] of buckets) {
  arr.sort((a, b) => a.pos.x - b.pos.x);
  // 按 x 间距切成多个子组：间距 > 3000cm 视为不同组（组内紧贴，组间至少 1 地基+pad）
  let sub = [arr[0]];
  const flush = () => {
    if (sub.length < 2) { sub = []; return; }
    groups++;
    for (let i = 1; i < sub.length; i++) connectPair(sub[i - 1], sub[i], key);
    sub = [];
  };
  for (let i = 1; i < arr.length; i++) {
    if (arr[i].pos.x - arr[i - 1].pos.x > 3000) { flush(); sub = [arr[i]]; }
    else sub.push(arr[i]);
  }
  flush();
}

function connectPair(a, b, key) {
  const path = game.machines[a.slug]?.buildPath;
  const table = PORTS[path];
  if (!table) { skip.push(`${a.slug}: 无端口表`); return; }
  const entA = byInst.get(a.instance), entB = byInst.get(b.instance);
  if (!entA || !entB) { skip.push(`${a.instance} 找不到 entity`); return; }
  // 固体：a 输出 → b 输入
  const so = pickPort(table, 'solidOut'), si = pickPort(table, 'solidIn');
  if (so && si && entA.objects.some((o) => o.instanceName.endsWith('.' + so)) && entB.objects.some((o) => o.instanceName.endsWith('.' + si))) {
    const pa = { x: a.pos.x + rot(table[so], a.yaw).x, y: a.pos.y + rot(table[so], a.yaw).y, z: a.pos.z + rot(table[so], a.yaw).z };
    const pb = { x: b.pos.x + rot(table[si], b.yaw).x, y: b.pos.y + rot(table[si], b.yaw).y, z: b.pos.z + rot(table[si], b.yaw).z };
    beltLinks.push({ points: [pa, pb], flow: 1200, from: { entity: entA, port: so }, to: { entity: entB, port: si } });
    wired++;
  }
  // 液体：a 液体输出 → b 液体输入
  const fo = pickPort(table, 'fluidOut'), fi = pickPort(table, 'fluidIn');
  if (fo && fi && entA.objects.some((o) => o.instanceName.endsWith('.' + fo)) && entB.objects.some((o) => o.instanceName.endsWith('.' + fi))) {
    const pa = { x: a.pos.x + rot(table[fo], a.yaw).x, y: a.pos.y + rot(table[fo], a.yaw).y, z: a.pos.z + rot(table[fo], a.yaw).z };
    const pb = { x: b.pos.x + rot(table[fi], b.yaw).x, y: b.pos.y + rot(table[fi], b.yaw).y, z: b.pos.z + rot(table[fi], b.yaw).z };
    pipeLinks.push({ item: 'water', points: [pa, pb], from: { entity: entA, port: fo }, to: { entity: entB, port: fi } });
    wired++;
  }
}

let serialNo = 800000;
const serial = () => serialNo++;
const belt = addBelts(schema, game, { links: beltLinks, serial });
const pipe = addPipes(schema, { links: pipeLinks, serial });
const problems = [...belt.problems, ...pipe.problems, ...skip];

// 在布局蓝图对象之上，追加带子/管道
const allObjects = [...bp.objects, ...belt.belts.flatMap((e) => e.objects), ...belt.lifts.flatMap((e) => e.objects), ...pipe.pipes.flatMap((e) => e.objects)];
const header = structuredClone(bp.header);
const blueprint = {
  header,
  config: structuredClone(bp.config),
  compressionInfo: structuredClone(bp.compressionInfo ?? schema.compression),
  objects: allObjects,
};
const { sbp, cfg } = write(blueprint);

fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${name}.sbp`;
fs.writeFileSync(out, sbp); fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
fs.mkdirSync(GAME_DIR, { recursive: true });
fs.copyFileSync(out, path.join(GAME_DIR, `${name}.sbp`));
fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, `${name}.sbpcfg`));

console.log(`${name}: ${groups} 组, ${wired} 条组内连线 (带 ${belt.belts.length} / 管 ${pipe.pipes.length})`);
console.log(`对象 ${bp.objects.length} → ${allObjects.length}`);
if (problems.length) console.warn(`提示 ${problems.length}:`, problems.slice(0, 10));
console.log(`已放入游戏目录: ${GAME_DIR}\\${name}.sbp`);
