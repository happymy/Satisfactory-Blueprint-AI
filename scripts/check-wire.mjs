// 组内布线全维度自检（换机复用 + 防 bug 回归）。
// 用法: node scripts/check-wire.mjs <wired.sbp> <base.sbp> <layout.json> [wired.sbpcfg] [base.sbpcfg]
// 检查：跨产品/跨层/跨运力组、长距离斜段、输入输出混接、设备混接（输入总线只连 splitter、输出只连 merger）、
//       管道染色一致（与 FLUID_COLOR 同步）、悬空引用、非法朝向。任一异常退出码 1。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { FLUID_COLOR } from '../src/lib/paint-fluids.js';
import { pipeNets } from '../src/lib/ports.js';
import { FLUIDS } from '../src/lib/layout-redo.js';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const [wiredArg, baseArg, layoutArg, wiredCfgArg, baseCfgArg] = process.argv.slice(2);
if (!wiredArg || !baseArg || !layoutArg) {
  console.error('用法: node scripts/check-wire.mjs <wired.sbp> <base.sbp> <layout.json> [wired.sbpcfg] [base.sbpcfg]');
  process.exit(2);
}
const cfgOf = (sbp, explicit) => explicit ?? sbp.replace(/\.sbp$/i, '.sbpcfg');
for (const f of [wiredArg, baseArg, layoutArg, cfgOf(wiredArg, wiredCfgArg), cfgOf(baseArg, baseCfgArg)]) {
  if (!fs.existsSync(f)) { console.error('文件不存在:', f); process.exit(2); }
}
const wired = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(wiredArg)), toAB(fs.readFileSync(cfgOf(wiredArg, wiredCfgArg))), { throwErrors: true });
const base = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(baseArg)), toAB(fs.readFileSync(cfgOf(baseArg, baseCfgArg))), { throwErrors: true });
const layout = JSON.parse(fs.readFileSync(layoutArg, 'utf8'));
const bn = new Set(base.objects.map((o) => o.instanceName));
const hostEntry = new Map(); for (const e of layout.entries) for (const n of e.objects) hostEntry.set(n, e);
const hostByInst = new Map(wired.objects.map((o) => [o.instanceName, o]));
const problems = [];
const report = (name, n, bad = 0) => { console.log(`${name}: ${n}`); if (n > bad) problems.push(`${name}=${n}`); };

// 收集新增物流件及其连的块/端口/设备类型/颜色
const logistics = wired.objects.filter((o) => !bn.has(o.instanceName) && /Build_ConveyorBelt|Build_Pipeline/.test(o.typePath ?? '') && !/Support/.test(o.typePath ?? ''));
const nets = [];
for (const lg of logistics) {
  const comps = wired.objects.filter((o) => o.parentEntityName === lg.instanceName && /ConnectionComponent/.test(o.typePath ?? ''));
  const endpoints = [];
  for (const c of comps) {
    const r = c.properties?.mConnectedComponent?.value?.pathName;
    if (!r) continue;
    const host = r.split('.').slice(0, -1).join('.');
    const e = hostEntry.get(host);
    const ho = hostByInst.get(host);
    if (e) endpoints.push({ entry: e, port: r.split('.').pop(),
      dev: /Merger/.test(ho?.typePath ?? '') ? 'merger' : /Splitter/.test(ho?.typePath ?? '') ? 'splitter' : 'other' });
  }
  const col = lg.properties?.mCustomizationData?.value?.properties?.OverrideColorData?.value?.properties?.PrimaryColor?.value;
  nets.push({ kind: /Pipeline/.test(lg.typePath) ? 'pipe' : 'belt', endpoints,
    color: col ? [col.r, col.g, col.b].map((x) => x.toFixed(2)).join(',') : null });
}
console.log(`新增物流 ${logistics.length}（带 ${nets.filter(n=>n.kind==='belt').length} / 管 ${nets.filter(n=>n.kind==='pipe').length}）`);

// 1. 跨产品/跨层/跨运力组
let crossItem = 0, crossLayer = 0, crossRun = 0;
for (const n of nets) if (n.endpoints.length === 2) {
  const [a, b] = n.endpoints.map((x) => x.entry);
  if (a.item !== b.item) crossItem++;
  if (a.layer !== b.layer) crossLayer++;
  if ((a.runGroup ?? 0) !== (b.runGroup ?? 0)) crossRun++;
}
report('1 跨产品', crossItem); report('1 跨层', crossLayer); report('1 跨运力组', crossRun);

// 2. 长距离斜段（铁律：只走 X/Y 正交，>500cm 斜段为错）
let longDiag = 0;
for (const lg of logistics) {
  const pts = lg.properties?.mSplineData?.values?.map((v) => v.properties?.Location?.value).filter(Boolean) ?? [];
  for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i].x - pts[i-1].x) > 1 && Math.abs(pts[i].y - pts[i-1].y) > 1 &&
    Math.hypot(pts[i].x - pts[i-1].x, pts[i].y - pts[i-1].y) > 500) longDiag++;
}
report('2 长距离斜段', longDiag);

// 3. 设备混接：输入总线只连 splitter、输出总线只连 merger（同一链里不能混）
const colorSet = new Set(Object.values(FLUID_COLOR).map((x) => x.rgb.map((v) => v.toFixed(2)).join(',')));
let mixedDev = 0, pipeBadColor = 0;
for (const n of nets) {
  const devs = new Set(n.endpoints.map((x) => x.dev).filter((d) => d !== 'other'));
  if (devs.has('splitter') && devs.has('merger')) mixedDev++;
  if (n.kind === 'pipe' && (!n.color || !colorSet.has(n.color))) pipeBadColor++;
}
report('3 设备混接', mixedDev); report('3 管道颜色异常', pipeBadColor);

// 4. 悬空引用 + 非法朝向
const allNames = new Set(wired.objects.map((o) => o.instanceName));
let dangling = 0, badYaw = 0;
const ref = (v) => { if (!v || typeof v !== 'object') return; if (typeof v.pathName === 'string' && v.pathName.startsWith('Persistent_Level:') && !allNames.has(v.pathName.split('.')[0]) && !allNames.has(v.pathName)) dangling++; for (const x of Object.values(v)) ref(x); };
for (const o of wired.objects) { ref(o.properties); ref(o.specialProperties); }
for (const lg of logistics) { const r = lg.transform?.rotation; if (!r) continue; const yaw = Math.round(Math.atan2(2*(r.w*r.z + r.x*r.y), 1-2*(r.y*r.y + r.z*r.z))*180/Math.PI); const norm = ((yaw % 90)+90)%90; if (norm > 1 && norm < 89) badYaw++; }
report('4 悬空引用', dangling); report('4 非法朝向', badYaw);

// 5. 侵入检查：新增物流（带/管）的模型点是否落在机器主体 AABB 或地基内部（穿建筑）。
//    机器主体 = 非物流/非支架/非地基的 Build_ actor + 其净空盒近似；只检查实体穿越，ports 处合法接触不算。
const blockers = wired.objects.filter((o) => o.transform && /Build_/.test(o.typePath ?? '') &&
  !/Conveyor|Pipeline|Support|Foundation|PowerPole|Sign|Widget/.test(o.typePath ?? ''));
const blockBoxes = blockers.map((o) => {
  const p = o.transform.translation;
  return { name: o.instanceName, minX: p.x - 300, maxX: p.x + 300, minY: p.y - 300, maxY: p.y + 300, minZ: p.z - 100, maxZ: p.z + 2000 };
});
let intrusion = 0;
for (const lg of logistics) {
  // 样条点是相对 actor 的局部坐标，必须加 actor 世界原点才是世界坐标（之前误当世界坐标导致误报）
  const origin = lg.transform?.translation ?? { x: 0, y: 0, z: 0 };
  const pts = (lg.properties?.mSplineData?.values?.map((v) => v.properties?.Location?.value).filter(Boolean) ?? [])
    .map((p) => ({ x: p.x + origin.x, y: p.y + origin.y, z: p.z + origin.z }));
  // 合法接触点 = 该物流件两端连到的机器口位置（样条首尾必连端口，落在机器 AABB 内是正常的）
  const comps = wired.objects.filter((o) => o.parentEntityName === lg.instanceName && /ConnectionComponent/.test(o.typePath ?? ''));
  const contactPorts = comps.map((c) => {
    const r = c.properties?.mConnectedComponent?.value?.pathName;
    if (!r) return null;
    const host = hostByInst.get(r.split('.').slice(0, -1).join('.'));
    return host?.transform?.translation ?? null;
  }).filter(Boolean);
  for (const p of pts) for (const b of blockBoxes) {
    if (p.x > b.minX && p.x < b.maxX && p.y > b.minY && p.y < b.maxY && p.z > b.minZ && p.z < b.maxZ) {
      // 距任一合法接触口 ≤600cm 视为端口附近（合法）；否则真侵入
      const nearPort = contactPorts.some((ct) => Math.hypot(p.x - ct.x, p.y - ct.y, p.z - ct.z) < 600);
      if (!nearPort) { intrusion++; break; }
    }
  }
}
report('5 物流穿机器', intrusion);

// 6. 管道与传送带重叠侵入：同一 xy 且高度差 <300cm 视为重叠（必须错开不同高度）。
//    空间哈希按 200cm 网格加速，避免几百根互比 O(n²)。
const worldPts = (lg) => {
  const origin = lg.transform?.translation ?? { x: 0, y: 0, z: 0 };
  return (lg.properties?.mSplineData?.values?.map((v) => v.properties?.Location?.value).filter(Boolean) ?? [])
    .map((p) => ({ x: p.x + origin.x, y: p.y + origin.y, z: p.z + origin.z }));
};
const pipeCells = new Map();
for (const p of logistics.filter((l) => /Pipeline/.test(l.typePath ?? '')).flatMap(worldPts)) {
  const k = `${Math.floor(p.x / 200)},${Math.floor(p.y / 200)}`;
  if (!pipeCells.has(k)) pipeCells.set(k, []);
  pipeCells.get(k).push(p);
}
let overlap = 0;
for (const bp of logistics.filter((l) => /ConveyorBelt/.test(l.typePath ?? '')).flatMap(worldPts)) {
  const cx = Math.floor(bp.x / 200), cy = Math.floor(bp.y / 200);
  let hit = false;
  for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++) {
    for (const pp of pipeCells.get(`${cx + dx},${cy + dy}`) ?? []) {
      // 高度差 <250cm 才算重叠：管径 ~数十 cm，带口 z≈100/管口 z≈375 差 275cm 是正常分层，不算侵入。
      if (Math.hypot(bp.x - pp.x, bp.y - pp.y) < 200 && Math.abs(bp.z - pp.z) < 250) { hit = true; break; }
    }
  }
  if (hit) overlap++;
}
report('6 管带重叠侵入', overlap);

// 7. lift 端口方向铁律：yaw / topYaw 必须 0/90/180/270（非 90 倍会让 yawFacing 抛错→升降机漏建）。
const newLifts = wired.objects.filter((o) => !bn.has(o.instanceName) && /ConveyorLift/.test(o.typePath ?? '') && o.transform?.rotation);
const yawOf = (q) => Math.round(Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) * 180 / Math.PI);
let badLiftYaw = 0;
for (const l of newLifts) {
  for (const q of [l.transform.rotation, l.properties?.mTopTransform?.value?.properties?.Rotation?.value]) {
    if (!q) continue;
    const n = ((yawOf(q) % 90) + 90) % 90;
    if (n > 1 && n < 89) badLiftYaw++;
  }
}
report('7 lift端口方向非90', badLiftYaw);

// 8. 液体管染色与所接管网物料一致（防"口名数字≠配方液体索引"回退硬配导致串色，如 fuel 两路都染原油）。
//    对每个组的管网按 pipeNets 判方向+物料，给每个管口组件标注正确物料；再核对每条新增管的实际颜色。
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const compFluid = new Map(); // 管口组件 instanceName → 正确物料 slug
for (const e of layout.entries) {
  const objs = e.objects.map((n) => hostByInst.get(n)).filter(Boolean);
  const r = Object.values(game.recipes).find((x) => x.out?.[e.item] !== undefined);
  const inF = Object.keys(r?.in ?? {}).filter((x) => FLUIDS.has(x));
  const outF = Object.keys(r?.out ?? {}).filter((x) => FLUIDS.has(x));
  for (const net of pipeNets(objs)) {
    const mains = net.comps.filter((c) => (c.typePath ?? '').endsWith('FGPipeConnectionFactory'));
    if (!mains.length) continue;
    const named = mains.some((c) => /PipeInput|PipeOutput/i.test(c.instanceName.split('.').pop() ?? ''));
    let dir = net.dir;
    if (!named && inF.length === 0 && outF.length > 0) dir = 'out';
    else if (!named && outF.length === 0 && inF.length > 0) dir = 'in';
    const side = dir === 'out' ? outF : inF;
    const fluid = side[net.index ?? 0]; // 与 gen-wire 一致：取不到就跳过（不回退 side[0]）
    if (!fluid) continue;
    for (const c of net.comps) compFluid.set(c.instanceName, fluid);
  }
}
// 颜色 → 可能的物料集合（同色多物料如 turbofuel/liquid-turbofuel 都算合法）
const colorToFluids = new Map();
for (const [item, v] of Object.entries(FLUID_COLOR)) {
  const k = v.rgb.map((x) => x.toFixed(2)).join(',');
  if (!colorToFluids.has(k)) colorToFluids.set(k, new Set());
  colorToFluids.get(k).add(item);
}
let colorMismatch = 0;
for (const lg of logistics.filter((l) => /Pipeline/.test(l.typePath ?? ''))) {
  const comps = wired.objects.filter((c) => c.parentEntityName === lg.instanceName && /ConnectionComponent/.test(c.typePath ?? ''));
  const expected = new Set(comps.map((c) => {
    const r = c.properties?.mConnectedComponent?.value?.pathName;
    return r ? compFluid.get(r) : null;
  }).filter(Boolean));
  if (!expected.size) continue;
  const col = lg.properties?.mCustomizationData?.value?.properties?.OverrideColorData?.value?.properties?.PrimaryColor?.value;
  const actual = col ? colorToFluids.get([col.r, col.g, col.b].map((x) => x.toFixed(2)).join(',')) : null;
  if (!actual || [...expected].some((f) => !actual.has(f))) {
    colorMismatch++;
    if (colorMismatch <= 5) console.log(`  管 ${lg.instanceName.split('_').pop()} 颜色与物料不符: 应为 ${[...expected].join('/')} 实际 ${col ? [col.r, col.g, col.b].map((x) => x.toFixed(2)).join(',') : '无'}`);
  }
}
report('8 液体管染色错配', colorMismatch);

if (problems.length) { console.error('\n自检失败:', problems.join(' | ')); process.exit(1); }
console.log('\n布线自检通过 ✓');
