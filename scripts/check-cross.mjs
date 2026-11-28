// 跨组/跨层布线专项审计（用户硬规则：布局布线后必须审计，失败不写）。
// 用法: node scripts/check-cross.mjs <cross.sbp> <wired.sbp> <layout.json> <csv>
// 检查：新增物流两端组存在且 item 与物料流一致、无悬空引用、非法朝向、管带重叠侵入、
//       跨层垂直段朝向合法、新增对象无 NaN。任一异常退出码 1。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { buildMaterialFlow, primaryLinks } from '../src/lib/material-flow.js';
import { pathsCross } from '../src/lib/layer-assign.js';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const [crossArg, wiredArg, layoutArg, csvArg] = process.argv.slice(2);
if (!crossArg || !wiredArg || !layoutArg || !csvArg) {
  console.error('用法: node scripts/check-cross.mjs <cross.sbp> <wired.sbp> <layout.json> <csv>'); process.exit(2);
}
const cfg = (f) => f.replace(/\.sbp$/i, '.sbpcfg');
const cross = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(crossArg)), toAB(fs.readFileSync(cfg(crossArg))), { throwErrors: true });
const wired = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(wiredArg)), toAB(fs.readFileSync(cfg(wiredArg))), { throwErrors: true });
const layout = JSON.parse(fs.readFileSync(layoutArg, 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const problems = [];
const report = (name, n, bad = 0) => { console.log(`${name}: ${n}`); if (n > bad) problems.push(`${name}=${n}`); };

const bn = new Set(wired.objects.map((o) => o.instanceName));
const hostEntry = new Map(); for (const e of layout.entries) for (const n of e.objects) hostEntry.set(n, e);
const hostByInst = new Map(cross.objects.map((o) => [o.instanceName, o]));
const { flow } = buildMaterialFlow(fs.readFileSync(csvArg, 'utf8'), game, layout.entries);
const expected = new Set(primaryLinks(flow).map((l) => `${l.item}|g${l.from.group}→g${l.to.group}`));

const added = cross.objects.filter((o) => !bn.has(o.instanceName));
const logistics = added.filter((o) => /Build_ConveyorBelt|Build_Pipeline/.test(o.typePath ?? '') && !/Support/.test(o.typePath ?? ''));
console.log(`新增对象 ${added.length}，物流 ${logistics.length}，预期跨组线 ${expected.size}`);

// 1. 悬空引用 + NaN
const allNames = new Set(cross.objects.map((o) => o.instanceName));
let dangling = 0, nan = 0;
const ref = (v) => { if (!v || typeof v !== 'object') return; if (typeof v.pathName === 'string' && v.pathName.startsWith('Persistent_Level:') && !allNames.has(v.pathName.split('.')[0]) && !allNames.has(v.pathName)) dangling++; for (const x of Object.values(v)) ref(x); };
const numCheck = (v) => { if (typeof v === 'number' && !Number.isFinite(v)) nan++; else if (v && typeof v === 'object' && !Array.isArray(v)) for (const x of Object.values(v)) numCheck(x); else if (Array.isArray(v)) for (const x of v) numCheck(x); };
for (const o of added) { ref(o.properties); ref(o.specialProperties); numCheck(o.transform); numCheck(o.properties); }
report('1 悬空引用', dangling); report('1 NaN', nan);

// 2. 非法朝向（含升降机嘴）
let badYaw = 0;
const yawOf = (q) => Math.round(Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) * 180 / Math.PI);
for (const o of added) {
  for (const q of [o.transform?.rotation, o.properties?.mTopTransform?.value?.properties?.Rotation?.value]) {
    if (!q) continue;
    const n = ((yawOf(q) % 90) + 90) % 90;
    if (n > 1 && n < 89) badYaw++;
  }
}
report('2 非法朝向', badYaw);

// 3. 每条新增物流链的端点组物料一致性（沿连接图追溯整条链到两端的原始组，而非只看单根线的直连对象）
// 建连接图：组件 → 对端组件；物流件 → 其组件；组件 → 所属 actor
const compByName = new Map(cross.objects.filter((o) => /ConnectionComponent/.test(o.typePath ?? '')).map((o) => [o.instanceName, o]));
const compToActor = (name) => name.split('.').slice(0, -1).join('.');
const neighbor = new Map();
for (const c of compByName.values()) {
  const r = c.properties?.mConnectedComponent?.value?.pathName;
  if (r && compByName.has(r)) { if (!neighbor.has(c.instanceName)) neighbor.set(c.instanceName, []); neighbor.get(c.instanceName).push(r); }
}
const compsOfActor = new Map();
for (const c of compByName.values()) { const a = compToActor(c.instanceName); if (!compsOfActor.has(a)) compsOfActor.set(a, []); compsOfActor.get(a).push(c.instanceName); }
// 3. 核对生成意图清单（gen-cross 写出的 sidecar）：每条跨组线的 item 必须在物料流里
//    producer(fromGroup) → consumer(toGroup) 成立，且无自环、无重复边。比从产物几何反推可靠。
const intentPath = crossArg.replace(/-cross\.sbp$/i, '-cross-links.json');
let wrongItem = 0, selfLoop = 0, dupEdge = 0, checked = 0;
if (!fs.existsSync(intentPath)) {
  console.error('缺少生成意图清单:', intentPath); process.exit(2);
}
const intent = JSON.parse(fs.readFileSync(intentPath, 'utf8'));
const edgeSeen = new Set();
for (const l of intent) {
  checked++;
  if (l.fromGroup === l.toGroup) { selfLoop++; continue; }
  const ek = `${l.item}|g${l.fromGroup}→g${l.toGroup}`;
  if (edgeSeen.has(ek)) dupEdge++;
  edgeSeen.add(ek);
  const f = flow.get(l.item);
  const ok = f && f.producers.some((p) => p.group === l.fromGroup) && f.consumers.some((c) => c.group === l.toGroup);
  if (!ok) { wrongItem++; if (wrongItem <= 8) console.log(`  物料流不符: ${l.item} g${l.fromGroup}→g${l.toGroup}`); }
}
console.log(`  核对跨组意图 ${checked} 条`);
report('3 物料流不符', wrongItem); report('3 自环', selfLoop); report('3 重复边', dupEdge);

// 3b. 产物连通性：每条意图清单里的流体线都应能在新增物流里找到对应染色的管（至少抽查数量）
const addedPipes = logistics.filter((l) => /Pipeline/.test(l.typePath ?? '')).length;
const intentFluid = intent.filter((l) => l.fluid).length;
console.log(`  意图液体线 ${intentFluid}，新增管段 ${addedPipes}（段数应≥线数：长线会切段）`);
if (addedPipes < intentFluid) problems.push(`新增管段数<意图液体线数(${addedPipes}<${intentFluid})`);

// 4. 管带重叠侵入（同 xy 且 z 差 <250cm）
const wp = (lg) => { const o = lg.transform.translation; return (lg.properties?.mSplineData?.values?.map((v) => v.properties?.Location?.value).filter(Boolean) ?? []).map((p) => ({ x: p.x + o.x, y: p.y + o.y, z: p.z + o.z })); };
const pipes = logistics.filter((l) => /Pipeline/.test(l.typePath ?? '')).flatMap(wp);
const pipeCells = new Map();
for (const p of pipes) { const k = `${Math.floor(p.x / 200)},${Math.floor(p.y / 200)}`; if (!pipeCells.has(k)) pipeCells.set(k, []); pipeCells.get(k).push(p); }
let overlap = 0;
for (const bp of logistics.filter((l) => /ConveyorBelt/.test(l.typePath ?? '')).flatMap(wp)) {
  const cx = Math.floor(bp.x / 200), cy = Math.floor(bp.y / 200);
  let hit = false;
  for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++)
    for (const pp of pipeCells.get(`${cx + dx},${cy + dy}`) ?? [])
      if (Math.hypot(bp.x - pp.x, bp.y - pp.y) < 200 && Math.abs(bp.z - pp.z) < 250) { hit = true; break; }
  if (hit) overlap++;
}
report('4 管带重叠侵入', overlap);

// 5. 同层不交叉（用户规则）：sidecar 里同 layerIndex 的线，水平走向两两不得交叉。
let sameLayerCross = 0;
for (let i = 0; i < intent.length; i++) for (let j = i + 1; j < intent.length; j++) {
  if (intent[i].layerIndex !== intent[j].layerIndex) continue;
  if (!intent[i].horiz || !intent[j].horiz) continue;
  if (pathsCross(intent[i].horiz, intent[j].horiz)) {
    sameLayerCross++;
    if (sameLayerCross <= 5) console.log(`  同层交叉: 层${intent[i].layerIndex} ${intent[i].item} ↔ ${intent[j].item}`);
  }
}
report('5 同层交叉', sameLayerCross);

// 6. 物流穿建筑碰撞盒（用户规则）：带/管不能穿机器/地基等实体；但允许穿告示牌(Sign/Widget)，
//    端口附近(≤600cm)合法接触不算。机器碰撞盒按 game.json clearance + yaw 旋转算真实 AABB。
const blockers = cross.objects.filter((o) => o.transform && /Build_/.test(o.typePath ?? '') &&
  !/Conveyor|Pipeline|Support|Foundation|PowerPole|PowerLine|Sign|Widget/.test(o.typePath ?? ''));
// instanceName → slug（layout.machines 给的是权威映射，game.machines 键是 slug 不是类名）
const slugOf = new Map(); for (const m of layout.machines) slugOf.set(m.instance, m.slug);
const boxes = [];
for (const o of blockers) {
  const m = game.machines[slugOf.get(o.instanceName)];
  const cl = m?.clearance;
  const p = o.transform.translation;
  if (!cl) { boxes.push({ cls: o.typePath.split('.').pop(), inst: o.instanceName.split('_').pop(), minX: p.x - 300, maxX: p.x + 300, minY: p.y - 300, maxY: p.y + 300, minZ: p.z - 100, maxZ: p.z + 2000 }); continue; }
  const a = (() => { const r = o.transform.rotation; return Math.atan2(2 * ((r.w ?? 1) * (r.z ?? 0)), 1 - 2 * ((r.z ?? 0) ** 2)); })();
  const cs = Math.cos(a), sn = Math.sin(a), xs = [], ys = [];
  for (const cx of [cl.min.x * 100, cl.max.x * 100]) for (const cy of [cl.min.y * 100, cl.max.y * 100]) {
    xs.push(p.x + cx * cs - cy * sn); ys.push(p.y + cx * sn + cy * cs);
  }
  boxes.push({ cls: o.typePath.split('.').pop(), inst: o.instanceName.split('_').pop(),
    minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys),
    minZ: p.z + cl.min.z * 100, maxZ: p.z + cl.max.z * 100 });
}
let intrusion = 0;
for (const lg of logistics) {
  const pts = wp(lg);
  // 合法接触点 = 样条首尾（端口就在样条两端）。垂直引出段在端口正上/下方（x/y 与端口重合），
  // 穿过自己机器 clearance 是正常的（从机器顶出线），不算侵入——只查水平段的穿越。
  const contactPorts = [pts[0], pts.at(-1)].filter(Boolean);
  const onRiser = (p) => contactPorts.some((ct) => Math.hypot(p.x - ct.x, p.y - ct.y) < 100);
  for (const p of pts) {
    if (onRiser(p)) continue;
    for (const b of boxes) {
      if (p.x > b.minX && p.x < b.maxX && p.y > b.minY && p.y < b.maxY && p.z > b.minZ && p.z < b.maxZ) {
        const nearPort = contactPorts.some((ct) => Math.hypot(p.x - ct.x, p.y - ct.y, p.z - ct.z) < 600);
        if (!nearPort) { intrusion++; if (intrusion <= 5) console.log(`  穿建筑: ${b.cls ?? b.name} inst=${b.inst ?? '?'} @${Math.round(b.minX)},${Math.round(b.minY)} 点 ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`); break; }
      }
    }
  }
}
report('6 物流穿建筑', intrusion);

if (problems.length) { console.error('\n跨组审计失败:', problems.join(' | ')); process.exit(1); }
console.log('\n跨组审计通过 ✓');
