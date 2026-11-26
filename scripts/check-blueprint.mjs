// 蓝图全维度自检：解析 .sbp，检查 NaN/悬空引用/砖对齐/牌/电线杆/时钟/自带砖机器重叠。
// 用法: node scripts/check-blueprint.mjs <蓝图.sbp> [蓝图.sbpcfg]
//   .sbpcfg 省略时按同目录同名推导。任一检查项非零即退出码 1（可用于 CI/流水线门禁）。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const [sbpArg, cfgArg] = process.argv.slice(2);
if (!sbpArg) { console.error('用法: node scripts/check-blueprint.mjs <蓝图.sbp> [蓝图.sbpcfg]'); process.exit(2); }
const cfgPath = cfgArg ?? sbpArg.replace(/\.sbp$/i, '.sbpcfg');
if (!fs.existsSync(sbpArg) || !fs.existsSync(cfgPath)) { console.error('蓝图或 cfg 不存在'); process.exit(2); }

let bp;
try {
  bp = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(sbpArg)), toAB(fs.readFileSync(cfgPath)), { throwErrors: true });
} catch (e) { console.error('解析失败:', e.message); process.exit(2); }
const objs = bp.objects;
const problems = [];
const report = (name, n) => { console.log(`${name}: ${n}`); if (n) problems.push(`${name}=${n}`); };

console.log('文件', sbpArg, '| 对象', objs.length, '| header', JSON.stringify(bp.header.designerDimension));

// 1. NaN 坐标
let nan = 0;
for (const o of objs) if (o.transform) for (const v of Object.values(o.transform.translation)) if (!Number.isFinite(v)) nan++;
report('1 NaN坐标', nan);

// 2. 悬空引用
const names = new Set(objs.map((o) => o.instanceName));
let dangling = 0;
const checkRef = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith('Persistent_Level:')) {
    if (!names.has(v.pathName.split('.')[0]) && !names.has(v.pathName)) dangling++;
  }
  for (const x of Object.values(v)) checkRef(x);
};
for (const o of objs) { checkRef(o.properties); checkRef(o.specialProperties); }
report('2 悬空引用', dangling);

// 3. 砖 y mod800 对齐（生成地基格点 800k+400）
const tiles = objs.filter((o) => (o.typePath ?? '').includes('/Foundation/') && o.transform);
const mods = new Map();
for (const t of tiles) { const m = ((Math.round(t.transform.translation.y) % 800) + 800) % 800; mods.set(m, (mods.get(m) ?? 0) + 1); }
const modStr = [...mods.entries()].sort((a, b) => a[0] - b[0]).map(([m, n]) => `${m}:${n}`).join(' ');
console.log('3 砖y mod800', modStr);
if ([...mods.keys()].some((m) => m !== 400)) problems.push(`砖mod800=${modStr}`);

// 4. 大提示牌：空文本/换行/重叠
const signs = objs.filter((o) => (o.typePath ?? '').includes('StandaloneWidgetSign_Huge'));
const txt = (o) => o.properties?.mPrefabTextElementSaveData?.values?.find((v) => v.properties?.ElementName?.value === 'Name')?.properties?.Text?.value;
let signOverlap = 0;
for (let i = 0; i < signs.length; i++) for (let j = i + 1; j < signs.length; j++) {
  const a = signs[i].transform.translation, c = signs[j].transform.translation;
  if (Math.abs(a.x - c.x) < 1599 && Math.abs(a.z - c.z) < 799 && Math.abs(a.y - c.y) < 1) signOverlap++;
}
console.log('4 牌数量:', signs.length);
report('4 牌空文本', signs.filter((o) => !txt(o)).length);
report('4 牌含换行', signs.filter((o) => txt(o) && /[\r\n]/.test(txt(o))).length);
report('4 牌重叠', signOverlap);

// 5. 电线杆悬空（杆原点 z = 砖 z + 50）
const poles = objs.filter((o) => (o.typePath ?? '').includes('Build_PowerPole'));
const tileKeys = new Set(tiles.map((x) => { const p = x.transform.translation; return `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`; }));
report('5 电线杆悬空', poles.filter((p) => { const q = p.transform.translation; return !tileKeys.has(`${Math.round(q.x)},${Math.round(q.y)},${Math.round(q.z - 50)}`); }).length);

// 6. 机器缺时钟（核电无配方，不算）
const mach = objs.filter((o) => o.properties?.mCurrentRecipe && (o.typePath ?? '').includes('Build_'));
console.log('6 带配方机器:', mach.length);
report('6 缺时钟', mach.filter((o) => o.properties?.mPendingPotential === undefined).length);

// 7. 特殊机器（量子编码器/转化站/粒子加速器）X 方向重叠。
//    2026-11-26 起用 A 版模板（无自带砖），判据改为 game.json 净空盒宽（cm），而非旧模板砖宽。
for (const [label, re, w] of [
  ['量子编码器', /Build_QuantumEncoder_C/, 2200],
  ['转化站', /Build_Converter_C/, 1600],
  ['粒子加速器', /Build_HadronCollider_C/, 5200],
]) {
  const ms = objs.filter((o) => o.transform && re.test(o.typePath ?? '') && (o.typePath ?? '').includes('Build_'));
  const rows = new Map();
  for (const m of ms) { const y = Math.round(m.transform.translation.y); if (!rows.has(y)) rows.set(y, []); rows.get(y).push(Math.round(m.transform.translation.x)); }
  let overlap = 0;
  for (const xs of rows.values()) { xs.sort((a, b) => a - b); for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] < w) overlap++; }
  if (ms.length) report(`7 ${label}重叠`, overlap);
}

if (problems.length) { console.error(`\n自检失败 ${problems.length} 项:`, problems.join(' | ')); process.exit(1); }
console.log('\n自检通过 ✓');
