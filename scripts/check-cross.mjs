// 跨组/跨层布线专项审计（用户硬规则：布局布线后必须审计，失败不写）。
// 用法: node scripts/check-cross.mjs <cross.sbp> <wired.sbp> <layout.json> <csv> [--all-layers | --edge-ports [--require-supply]] [--machines]
// 检查：新增物流两端组存在且 item 与物料流一致、无悬空引用、非法朝向、管带重叠侵入、
//       跨层垂直段朝向合法、新增对象无 NaN。任一异常退出码 1。
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { buildMaterialFlow } from '../src/lib/material-flow.js';
import { checkLayoutMap, crossPlan } from '../src/lib/routing-ports.js';
import { auditProduct, auditSpace } from '../src/lib/cross-audit.js';
import { auditPower } from '../src/lib/power.js';
import { auditMachines } from '../src/lib/machine-audit.js';
import { PUMP_PATH } from '../src/lib/pipe.js';
import { machineReportHash } from './blueprint-output.mjs';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const [crossArg, wiredArg, layoutArg, csvArg, ...flags] = process.argv.slice(2);
const edge=flags.includes('--edge-ports'), requireSupply=flags.includes('--require-supply');
if (!crossArg || !wiredArg || !layoutArg || !csvArg || (requireSupply && !edge) ||
    flags.some(f=>!['--all-layers','--edge-ports','--machines','--require-supply'].includes(f))) {
  console.error('用法: node scripts/check-cross.mjs <cross.sbp> <wired.sbp> <layout.json> <csv> [--all-layers | --edge-ports [--require-supply]] [--machines]'); process.exit(2);
}
const cfg = (f) => f.replace(/\.sbp$/i, '.sbpcfg');
const sbpBytes=fs.readFileSync(crossArg), cfgBytes=fs.readFileSync(cfg(crossArg));
const cross = Parser.ParseBlueprintFiles('v', toAB(sbpBytes), toAB(cfgBytes), { throwErrors: true });
const wired = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(wiredArg)), toAB(fs.readFileSync(cfg(wiredArg))), { throwErrors: true });
const layout = JSON.parse(fs.readFileSync(layoutArg, 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const allLayers = edge || flags.includes('--all-layers');
const problems = [];
const report = (name, n, bad = 0) => { console.log(`${name}: ${n}`); if (n > bad) problems.push(`${name}=${n}`); };

checkLayoutMap(layout,wired.objects,game);
const model=buildMaterialFlow(fs.readFileSync(csvArg, 'utf8'), game, layout.entries, wired.objects);
const {flow}=model;
if (model.problems.length) { console.error('跨组审计失败:',model.problems.join(' | ')); process.exit(1); }
const {requests,space}=crossPlan(model,layout,wired.objects,game,allLayers,edge,edge && JSON.parse(fs.readFileSync('src/data/schema.json','utf8')));
const bn = new Set(wired.objects.map((o) => o.instanceName));

const added = cross.objects.filter((o) => !bn.has(o.instanceName));
const logistics = added.filter(o=>o.transform && (o.properties?.mSplineData || o.properties?.mTopTransform));
console.log(`新增对象 ${added.length}，物流 ${logistics.length}，预期跨组线 ${requests.filter(r=>!r.edge).length}`);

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

// 3. 核对生成意图清单（gen-cross 写出的 sidecar）：每条跨组线的 item 必须在物料流里
//    producer(fromGroup) → consumer(toGroup) 成立，且无自环、无重复边。比从产物几何反推可靠。
const intentPath = crossArg.replace(/\.sbp$/i, '-links.json');
let wrongItem = 0, selfLoop = 0, dupEdge = 0, checked = 0;
if (!fs.existsSync(intentPath)) {
  console.error('缺少生成意图清单:', intentPath); process.exit(2);
}
const linkBytes = fs.readFileSync(intentPath);
const intent = JSON.parse(linkBytes);
const inletPumps=new Set();
let routes,power;
try {
  const result = auditProduct(requests, intent, wired.objects, cross.objects);
  routes=result.routes;
  console.log(`  核对真实链路 ${result.checked} 条`);
  const checkedSpace=auditSpace(result.routes,space);
  if (edge) {
    const liquids=result.routes.filter(r=>r.want.edge==='in' && r.want.pump);
    for (const {actors} of liquids) for (const o of actors) if (o.typePath===PUMP_PATH) inletPumps.add(o.instanceName);
    console.log(`  首列开放端与标牌：${intent.filter(l=>l.edge==='in').length} 进，${intent.filter(l=>l.edge==='out').length} 出`);
    console.log(`  原料液体 ${liquids.length} 路，首泵 ${liquids.length} 台，接力泵 ${inletPumps.size-liquids.length} 台`);
  }
  const holes=result.routes.reduce((n,r)=>n+r.holes.length,0);
  console.log(`4 实际空间：${checkedSpace} 条，穿孔 ${holes} 个，物流交叉、管带重叠、穿机器及无孔穿板均为 0`);
} catch (error) {
  console.error(`  真实链路审计失败: ${error.message}`);
  problems.push(`3 真实链路审计=${error.message}`);
}
const edgeSeen = new Set();
for (const l of intent) {
  if (l.edge) continue;
  checked++;
  if (l.fromGroup === l.toGroup) { selfLoop++; continue; }
  const ek = l.fromGroup<0 && l.toGroup<0 ? `${l.fromPort}→${l.toPort}` : `${l.item}|g${l.fromGroup}:${l.fromBus}→g${l.toGroup}:${l.toBus}`;
  if (edgeSeen.has(ek)) dupEdge++;
  edgeSeen.add(ek);
  const f = flow.get(l.item);
  const match=(group,bus)=>edge && group<0 || (bus==='out'?f.producers:f.consumers).some(e=>e.group===group);
  const ok = f && match(l.fromGroup,edge?l.fromBus:'out') && match(l.toGroup,edge?l.toBus:'in');
  if (!ok) { wrongItem++; if (wrongItem <= 8) console.log(`  物料流不符: ${l.item} g${l.fromGroup}→g${l.toGroup}`); }
}
console.log(`  核对跨组意图 ${checked} 条`);
report('3 物料流不符', wrongItem); report('3 自环', selfLoop); report('3 重复边', dupEdge);

// 3b. 产物连通性：每条意图清单里的流体线都应能在新增物流里找到对应染色的管（至少抽查数量）
const addedPipes = logistics.filter((l) => /Pipeline/.test(l.typePath ?? '')).length;
const intentFluid = intent.filter((l) => l.fluid).length;
console.log(`  意图液体线 ${intentFluid}，新增管段 ${addedPipes}（段数应≥线数：长线会切段）`);
if (addedPipes < intentFluid) problems.push(`新增管段数<意图液体线数(${addedPipes}<${intentFluid})`);

try {
  power=auditPower(cross.objects,layout.layers,inletPumps,{mainPole:layout.mainPole,machines:layout.machines});
  const {pumps,poles,maxLoad}=power;
  console.log(`5 同层供电：泵 ${pumps}，电杆 ${poles}，最大接线数 ${maxLoad}，最长电线 ${(power.maxLength/100).toFixed(2)} m`);
  if (power.main) console.log(`  红砖总杆 ${power.main}，剩余 ${power.free} 位，可达机器 ${power.reachedMachines} 台、泵 ${power.reachedPumps} 台`);
} catch (error) {
  problems.push(`5 供电审计=${error.message}`);
}

if (problems.length) { console.error('\n跨组审计失败:', problems.join(' | ')); process.exit(1); }
const {feeds,...grid}=power;
const result=auditMachines(cross.objects,layout,model,game,routes.map(r=>r.intent),feeds);
const s=result.summary;
console.log(`6 逐机检查：${s.machines} 台，配方用口 ${s.required}，直接断口 ${s.disconnected}，仅本组 ${s.isolated}，另缺支路 ${s.partial}，备用 ${s.spare}`);
console.log(`  缺来源 ${s.noInput} 台，缺去向 ${s.noOutput} 台，去重 ${s.affected} 台；空库存启动受阻 ${result.supply.coldStartBlocked.length} 台`);
if (edge) console.log(`  制棒上游依赖本级核废料 ${result.supply.nuclearFeedback.length} 项`);
if (edge) console.log(`  上游满产、出口全畅通时，${result.supply.beltShortfalls.length} 个固体入口低于额定需求（不代表持续缺料）`);
if (flags.includes('--machines') || requireSupply) {
  const file=crossArg.replace(/\.sbp$/i,'-machines'), blueprint=path.basename(crossArg,'.sbp');
  const zh=JSON.parse(fs.readFileSync('src/data/item-zh.json','utf8'));
  const labels={spare:'备用',disconnected:'直接断口',isolated:'仅本组',partial:'已接，另缺支路',edge:'首列',connected:'已接'};
  const rows=['图名,层,组,产品,机器,实例,X(m),Y(m),Z(m),配方,时钟(%),方向,端口,物料,每分钟,状态,直接对端,实际来源或去向,未接对侧组,同层电杆,总进线,固体畅通分得/分,分得减需求/分'];
  const cell=v=>`"${String(v??'').replaceAll('"','""')}"`;
  const targets=new Map(result.machines.map(m=>[m.instance,`g${m.group} ${zh[m.item]??m.item}`]));
  for (const m of result.machines) for (const p of m.ports) {
    const ends=p.targets?.map(t=>`${targets.get(t.slice(0,t.lastIndexOf('.')))??'首列'} ${t.split('.').slice(-2).join('.')}`);
    rows.push([blueprint,m.layer,`g${m.group}`,zh[m.item]??m.item,m.slug,m.instance,
      ...['x','y','z'].map(k=>+(m.pos[k]/100).toFixed(3)),m.recipe,+(m.clock*100).toFixed(4),
      p.dir==='in'?'输入':'输出',p.name,zh[p.item]??p.item,p.rate?.toFixed(4),labels[p.status],p.peer,ends?.join('；'),
      p.missingGroups?.map(g=>`g${g}`).join('；'),m.pole,power.main??'按层接电',p.emptyBeltRate?.toFixed(5),
      p.emptyBeltRate===undefined?'':(p.emptyBeltRate-p.rate).toFixed(5)].map(cell).join(','));
  }
  const report={blueprint,power:grid,...result};
  const checksum=machineReportHash(sbpBytes,cfgBytes,linkBytes,report);
  fs.writeFileSync(`${file}.json`,JSON.stringify({...report,checksum},null,1));
  fs.writeFileSync(`${file}.csv`,'\uFEFF'+rows.join('\r\n')+'\r\n');
  console.log(`  逐机清单：${file}.csv / .json`);
}
if (edge && result.supply.problems.length) {
  if (requireSupply) {
    console.error('首列供料检查失败：\n  '+result.supply.problems.join('\n  '));
    process.exit(1);
  }
  console.warn(`首列供料有 ${result.supply.problems.length} 项问题，复制将被拒绝。加 --require-supply 查看详情。`);
}
console.log('\n跨组审计通过 ✓');
