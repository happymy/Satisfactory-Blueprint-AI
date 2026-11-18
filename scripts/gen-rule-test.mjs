// 规则打样：两张测试蓝图，放进游戏目录肉眼验证两个还没实测的假设。
//   1. 朝向图：制造器 yaw=0、精炼厂 yaw=180，输入口朝南、输出口朝北。
//      每台机器输入口从南面引一段带子进来、输出口往北面引一段带子出去，
//      游戏里看带子是否正好贴在机器的南/北面（端口位置由 ports.json 按 yaw 旋转得到）。
//   2. 版本图：把 v60「精炼厂C」的实体/组件塞进 v46 旧头写出，验证「v60 节点混旧头会崩」。
// 用法: node scripts/gen-rule-test.mjs
// 输出: tmp/gen/规则测试-朝向.sbp / 规则测试-v60入旧头.sbp，并拷进游戏蓝图目录。
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { buildMachine, assemble, write } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addBelts } from '../src/lib/belt.js';
import { makeNormalizer } from '../src/lib/version-normalize.js';

const GAME_DIR = 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2';
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

let serialNo = 700000;
const serial = () => serialNo++;

// ---------- 图 1：朝向 ----------
// 机器放在 40 m 网格点上，南面进料带、北面出料带。ports.json 是未旋转偏移，
// buildMachine(cloneSample) 用 yaw 把它转成世界坐标——带子端点就用旋转后的端口世界坐标。
const PORT = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const rotZ = (q, v) => {
  const x = q?.x ?? 0, y = q?.y ?? 0, z = q?.z ?? 0, w = q?.w ?? 1;
  const xx = x*x, yy = y*y, zz = z*z;
  return {
    x: (1-2*(yy+zz))*v.x + 2*(x*y - w*z)*v.y + 2*(x*z + w*y)*v.z,
    y: 2*(x*y + w*z)*v.x + (1-2*(xx+zz))*v.y + 2*(y*z - w*x)*v.z,
    z: 2*(x*z - w*y)*v.x + 2*(y*z + w*x)*v.y + (1-2*(xx+yy))*v.z,
  };
};
const quatYaw = (deg) => { const h = deg*Math.PI/360; return { x:0, y:0, z:Math.sin(h), w:Math.cos(h) }; };
// 端口世界坐标 = 机器原点 + rotZ(机器 yaw, ports.json 偏移)
const portWorld = (pos, yaw, off) => {
  const r = rotZ(quatYaw(yaw), off);
  return { x: pos.x + r.x, y: pos.y + r.y, z: pos.z + r.z };
};

const ORIENT = [
  { slug: 'manufacturer', recipe: 'computer', yaw: 0, at: { x: -2000, y: 0, z: 0 } },
  { slug: 'refinery', recipe: 'plastic', yaw: 180, at: { x: 4000, y: 0, z: 0 } },
];
const orientEntries = [];
const orientMachines = [];
const beltLinks = [];
const problems = [];

for (const cfg of ORIENT) {
  const m = buildMachine(schema, game, { slug: cfg.slug, recipe: cfg.recipe, yaw: cfg.yaw, position: cfg.at, clock: 1, serial: serial() });
  orientMachines.push(m);
  orientEntries.push(m);
  const buildPath = game.machines[cfg.slug].buildPath;
  const table = PORT[buildPath] ?? {};
  // 端口组件名以 schema 样本里的实际 FGFactoryConnectionComponent 为准，
  // 不用 ports.json 全表（那里有 InPut3/Input3 同坐标重复条目，会连出不存在的组件）
  const compNames = m.objects.filter((o) => /FGFactoryConnectionComponent/.test(o.typePath ?? '')).map((o) => o.instanceName.split('.').pop());

  for (const name of compNames) {
    if (/pipe|power|hyper|wire|inventory/i.test(name)) continue; // 液体/电另算，这里只看固体带子口
    const off = table[name];
    if (!off) { problems.push(`${cfg.slug} 端口 ${name} 在 ports.json 里没有偏移`); continue; }
    const isOut = /^out/i.test(name);
    const wp = portWorld(cfg.at, cfg.yaw, off);
    // 输入口：从南面（y 更小）引一段带子到端口；输出口：从端口往北面（y 更大）引一段
    const sign = isOut ? 1 : -1;
    const far = { x: wp.x, y: wp.y + sign * 600, z: wp.z };
    const pts = isOut ? [wp, far] : [far, wp];
    beltLinks.push(isOut
      ? { item: 'iron-plate', flow: 60, points: pts, from: { entity: m, port: name } }
      : { item: 'iron-plate', flow: 60, points: pts, to: { entity: m, port: name } });

    // 自检：输入口必须在机器原点南边（y 更小），输出口在北边（y 更大）
    const south = wp.y < cfg.at.y - 1;
    const north = wp.y > cfg.at.y + 1;
    if (isOut && !north) problems.push(`${cfg.slug} 输出口 ${name} 不在北面 (y=${wp.y}, 机器 y=${cfg.at.y})`);
    if (!isOut && !south) problems.push(`${cfg.slug} 输入口 ${name} 不在南面 (y=${wp.y}, 机器 y=${cfg.at.y})`);
  }
}

const floor = addFloor(schema, { bounds: { minX: -4000, minY: -2400, maxX: 8000, maxY: 2400 }, base: 0, serial });
const belt = addBelts(schema, game, { links: beltLinks, serial });
problems.push(...belt.problems);

const orientBp = assemble(schema, game, [...floor.tiles, ...orientEntries, ...belt.belts], {
  bounds: { minX: -4000, minY: -2400, maxX: 8000, maxY: 2400 }, z: 8,
});
const { sbp: oSbp, cfg: oCfg } = write(orientBp);

// 回读校验：端口带子连上、对象数、悬空引用
const backO = Parser.ParseBlueprintFiles('orient', toAB(oSbp), toAB(oCfg), { throwErrors: true });
const namesO = new Set(backO.objects.map((o) => o.instanceName));
const backByNameO = new Map(backO.objects.map((o) => [o.instanceName, o]));
const PREFIX = 'Persistent_Level:PersistentLevel.';
for (const m of orientMachines) {
  const actor = backO.objects.find((o) => o.instanceName === m.instanceName);
  if (!actor) { problems.push(`朝向图 ${m.slug} 回读丢失`); continue; }
  const q = actor.transform.rotation;
  const yaw = Math.round(Math.atan2(2*(q.w*q.z + q.x*q.y), 1-2*(q.y*q.y + q.z*q.z)) * 180 / Math.PI);
  const want = ORIENT.find((c) => c.slug === m.slug).yaw === 180 ? 180 : 0;
  if (Math.abs(yaw - want) > 1) problems.push(`${m.slug} 回读 yaw=${yaw}，期望 ${want}`);
  // 机器的每个固体端口组件都应有一根带子登记在 mConnectedComponent（确认带子真接上了）
  const compNames = m.objects.filter((o) => /FGFactoryConnectionComponent/.test(o.typePath ?? '')).map((o) => o.instanceName.split('.').pop()).filter((n) => !/pipe|power|hyper|wire|inventory/i.test(n));
  let linked = 0;
  for (const name of compNames) {
    const comp = backByNameO.get(`${m.instanceName}.${name}`);
    if (comp?.properties?.mConnectedComponent?.value?.pathName) linked++;
  }
  if (linked < compNames.length) problems.push(`${m.slug} 只有 ${linked}/${compNames.length} 个端口接上带子（其余 mConnectedComponent 空）`);
}
const refsO = new Set();
const collect = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) refsO.add(v.pathName);
  for (const x of Object.values(v)) collect(x);
};
for (const o of backO.objects) { collect(o.properties); collect(o.specialProperties); }
const dangO = [...refsO].filter((r) => !namesO.has(PREFIX + r.slice(PREFIX.length).split('.')[0]));
if (dangO.length) problems.push(`朝向图悬空引用 ${dangO.length}: ${dangO.slice(0,2).join(' , ')}`);

// ---------- 落盘图 1 ----------
fs.mkdirSync('tmp/gen', { recursive: true });
const out1 = 'tmp/gen/规则测试-朝向.sbp';
fs.writeFileSync(out1, oSbp); fs.writeFileSync(out1.replace(/\.sbp$/, '.sbpcfg'), oCfg);
fs.copyFileSync(out1, path.join(GAME_DIR, '规则测试-朝向.sbp'));
fs.copyFileSync(out1.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, '规则测试-朝向.sbpcfg'));

// ---------- 图 2：v60 节点规范化后塞进 v46 旧头 ----------
// 解析器能读 v60，但 v60 的库存/样条/腿偏移属性结构与 v46 不同，直接写回会崩。
// 用 makeNormalizer 把这三处转成 v46 形态后整块搬进 v46 头——这就是"版本兼容"的落地。
const tplPath = 'blueprints/重写模板/精炼厂C.sbp';
const tplBuf = fs.readFileSync(tplPath);
const tplCfg = fs.readFileSync(tplPath.replace(/\.sbp$/, '.sbpcfg'));
const v60 = Parser.ParseBlueprintFiles('v60src', toAB(tplBuf), toAB(tplCfg), { throwErrors: true });
const v46src = Parser.ParseBlueprintFiles(
  'v46src',
  toAB(fs.readFileSync('blueprints/satble test2/1-4阶段黑盒超市.sbp')),
  toAB(fs.readFileSync('blueprints/satble test2/1-4阶段黑盒超市.sbpcfg')),
  { throwErrors: true },
);
const normalize = makeNormalizer(schema, v46src.objects);
const v60objs = JSON.parse(JSON.stringify(v60.objects)).map(normalize);
const mixed = {
  header: structuredClone(schema.header),       // v46
  config: structuredClone(schema.config),
  compressionInfo: structuredClone(schema.compression),
  objects: v60objs,                              // 规范化后的 v60 节点
};
let versionMsg;
try {
  const { sbp: mSbp, cfg: mCfg } = write(mixed);
  const backM = Parser.ParseBlueprintFiles('mixed', toAB(mSbp), toAB(mCfg), { throwErrors: true });
  if (backM.objects.length !== v60objs.length) problems.push(`版本图对象数不符: 写 ${v60objs.length}, 读 ${backM.objects.length}`);
  const out2 = 'tmp/gen/规则测试-v60入旧头.sbp';
  fs.writeFileSync(out2, mSbp); fs.writeFileSync(out2.replace(/\.sbp$/, '.sbpcfg'), mCfg);
  fs.copyFileSync(out2, path.join(GAME_DIR, '规则测试-v60入旧头.sbp'));
  fs.copyFileSync(out2.replace(/\.sbp$/, '.sbpcfg'), path.join(GAME_DIR, '规则测试-v60入旧头.sbpcfg'));
  versionMsg = `v60 规范化后 + v46 头：写回/回读成功，对象 ${backM.objects.length} / ${mSbp.length} B —— 仍需进游戏确认加载`;
} catch (e) {
  versionMsg = `v60 规范化后 + v46 头：写回失败（${e.message.split('\n')[0]}）`;
}

console.log('朝向图: 制造器 yaw=0 + 精炼厂 yaw=180，输入口带子从南进、输出口带子从北出');
for (const m of orientMachines) console.log(`  ${m.slug} @ ${JSON.stringify(ORIENT.find((c)=>c.slug===m.slug).at)} yaw=${ORIENT.find((c)=>c.slug===m.slug).yaw}  带子 ${belt.belts.length} 根`);
console.log(`  对象 ${backO.objects.length} / 尺寸 ${JSON.stringify(orientBp.header.designerDimension)}`);
console.log('版本图: v60「精炼厂C」节点规范化后 + v46 旧头（saveVersion 60 → 46）');
console.log(`  ${versionMsg}`);
console.log(`两张图已放入游戏目录: ${GAME_DIR}`);
console.log(`\n${problems.length ? '问题 ' + problems.length + ':\n  ' + problems.join('\n  ') : '自检通过（解析器层面）'}`);
