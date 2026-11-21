// 组内布线全维度自检（换机复用 + 防 bug 回归）。
// 用法: node scripts/check-wire.mjs <wired.sbp> <base.sbp> <layout.json> [wired.sbpcfg] [base.sbpcfg]
// 检查：跨产品/跨层/跨运力组、长距离斜段、输入输出混接、设备混接（输入总线只连 splitter、输出只连 merger）、
//       管道染色一致（与 FLUID_COLOR 同步）、悬空引用、非法朝向。任一异常退出码 1。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { FLUID_COLOR } from '../src/lib/paint-fluids.js';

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

if (problems.length) { console.error('\n自检失败:', problems.join(' | ')); process.exit(1); }
console.log('\n布线自检通过 ✓');
