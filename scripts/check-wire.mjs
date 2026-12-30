// 从布局重新确定相邻口，再逐段核对写回的组内带管。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { FLUID_COLOR } from '../src/lib/paint-fluids.js';
import { connectionIssues } from '../src/lib/ports.js';
import { auditPower } from '../src/lib/power.js';
import { adjacentLinks, checkLayoutMap, portId, wiredPorts } from '../src/lib/routing-ports.js';
import { intersects, portExit, routeSpace, segment, worldNodes } from '../src/lib/layer-assign.js';
import { v46SplineIssue } from '../src/lib/version-normalize.js';
import { validLiftHeight } from '../src/lib/lift.js';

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
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const original = new Map(base.objects.map(o=>[o.instanceName,o]));
const byName = new Map(wired.objects.map(o=>[o.instanceName,o]));
const added = wired.objects.filter(o=>!original.has(o.instanceName));
const unused = new Set(added);
const problems = connectionIssues(wired.objects).slice(0,5);
const report = (name,n) => { console.log(`${name}: ${n}`); if (n) problems.push(`${name}=${n}`); };
const peer = o => o?.properties?.mConnectedComponent?.value?.pathName;
const eps = 0.01;
const near = (p,q) => Math.hypot(p.x-q.x,p.y-q.y,p.z-q.z)<=eps;
const badYaw = q => !q || !(Math.abs(Math.hypot(q.x,q.y,q.z,q.w)-1)<1e-5 &&
  Math.hypot(q.x,q.y)<1e-5 && Math.abs(Math.sin(4*Math.atan2(q.z,q.w)))<1e-5);

let links, boxes, owner;
try {
  if (original.size!==base.objects.length) throw new Error('布局对象名重复');
  owner = checkLayoutMap(layout,base.objects,game);
  checkLayoutMap(layout,wired.objects,game);
  if (layout.mainPole) auditPower(wired.objects,layout.layers,undefined,{...layout,pendingPumps:true});
  links = adjacentLinks(layout.entries,original,game);
  // 只需机器净空，避免重复采样整套模板物流。
  boxes = routeSpace(layout,game,layout.machines.map(m=>byName.get(m.instance))).boxes;
} catch (error) {
  console.error('布局核对失败:',error.message);
  process.exit(1);
}

const planned = new Set(links.flatMap(l=>[portId(l.from.port),portId(l.to.port)]));
for (const [name,old] of original) {
  const now = byName.get(name);
  if (!now) { problems.push(`模板对象缺失：${name}`); continue; }
  if (peer(old)!==peer(now) && (peer(old) || !planned.has(name))) problems.push(`模板端口连接改变：${name}`);
  const {mConnectedComponent:before,...prev} = old.properties ?? {};
  const {mConnectedComponent:after,...next} = now.properties ?? {};
  if (old.typePath!==now.typePath || old.parentEntityName!==now.parentEntityName ||
      JSON.stringify(old.components)!==JSON.stringify(now.components) ||
      JSON.stringify(old.transform)!==JSON.stringify(now.transform) ||
      JSON.stringify(old.specialProperties)!==JSON.stringify(now.specialProperties) ||
      JSON.stringify(prev)!==JSON.stringify(next)) problems.push(`模板对象、配方或属性改变：${name}`);
}

let dangling = 0;
function checkRefs(v) {
  if (!v || typeof v!=='object') return;
  if (typeof v.pathName==='string' && v.pathName.startsWith('Persistent_Level:') && !byName.has(v.pathName)) dangling++;
  for (const x of Object.values(v)) checkRefs(x);
}
for (const o of wired.objects) { checkRefs(o.properties); checkRefs(o.specialProperties); }

const spans = [];
let intrusion = 0, overlap = 0, diag = 0, badColor = 0, colorMismatch = 0;
let crossItem = 0, crossLayer = 0, crossRun = 0, mixedDev = 0, belts = 0, pipes = 0;
const rgbKey = rgb => rgb.map(x=>x.toFixed(2)).join(',');
const colors = new Set(Object.values(FLUID_COLOR).map(c=>rgbKey(c.rgb)));

function checkPiece(actor,from,to,cursor) {
  const issue = v46SplineIssue(actor);
  if (issue) { problems.push(`${issue}：${actor.instanceName}`); return cursor; }
  const nodes = worldNodes(actor), a = nodes[0], b = nodes.at(-1);
  const dx = b.p.x-a.p.x, sign = from.facing.x;
  const along = p => (p.x-from.pos.x)*sign>=-eps && (to.pos.x-p.x)*sign>=-eps &&
    Math.abs(p.y-from.pos.y)<=eps && Math.abs(p.z-from.pos.z)<=eps;
  const straight = nodes.length===2 && Math.abs(b.p.y-a.p.y)<=eps && Math.abs(b.p.z-a.p.z)<=eps;
  if (!straight) diag++;
  if (!near(cursor,a.p)) problems.push(`端口或接缝错位：${actor.instanceName}`);
  if (!(sign*dx>25 && (!from.fluid || sign*dx>=60-eps) && sign*dx<=5000+eps && sign===-to.facing.x))
    problems.push(`直段反向或长度异常：${actor.instanceName}`);
  if (!nodes.every(n=>[n.arrive,n.leave].every(t=>t.x*sign>0 && Math.abs(t.y)<=eps && Math.abs(t.z)<=eps)) ||
      Math.abs(a.leave.x-dx/2)>eps || Math.abs(b.arrive.x-dx/2)>eps)
    problems.push(`样条切线反向或异常：${actor.instanceName}`);
  const onPath = straight && along(a.p) && along(b.p) && sign*dx>0;
  if (!onPath) problems.push(`偏离相邻端口或高度错位：${actor.instanceName}`);
  for (let i=1;i<nodes.length;i++) {
    const span = segment(nodes[i-1].p,nodes[i].p);
    spans.push({...span,fluid:from.fluid});
    if (boxes.some(box=>intersects(span,box) && !(onPath && (portExit(from,box) || portExit(to,box))))) intrusion++;
  }
  return b.p;
}

// 从模板自由口沿 0→1 走到另一端。每个实物和两个组件只能消费一次，包括长带的中间段。
for (const {from:{port:from},to:{port:to},fluid} of links) {
  const target = portId(to), prefix = from.fluid ? 'PipelineConnection' : 'ConveyorAny';
  const type = from.fluid ? /Build_Pipeline(?:MK2)?_C$/ : /Build_ConveyorBeltMk\d+_C$/;
  const component = from.fluid ? '/Script/FactoryGame.FGPipeConnectionComponent' : '/Script/FactoryGame.FGFactoryConnectionComponent';
  let current = peer(byName.get(portId(from))), cursor = from.pos, count = 0;
  while (current && current!==target) {
    const input = byName.get(current), actor = byName.get(input?.parentEntityName);
    if (!actor?.transform || !type.test(actor.typePath) || current!==`${actor.instanceName}.${prefix}0`) break;
    const output = byName.get(`${actor.instanceName}.${prefix}1`);
    if (output?.parentEntityName!==actor.instanceName ||
        !unused.delete(actor) || !unused.delete(input) || !unused.delete(output)) break;
    if (input.typePath!==component || output.typePath!==component)
      problems.push(`物流组件类型不符：${actor.instanceName}`);
    if (actor.components?.length!==2 || ![input,output].every(port=>actor.components.some(c=>
        c.pathName===port.instanceName && c.levelName==='Persistent_Level')))
      problems.push(`物流端口组件登记不符：${actor.instanceName}`);
    count++;
    cursor = checkPiece(actor,from,to,cursor);
    if (from.fluid) {
      pipes++;
      const c = actor.properties?.mCustomizationData?.value?.properties?.OverrideColorData?.value?.properties?.PrimaryColor?.value;
      if (!c || !colors.has(rgbKey([c.r,c.g,c.b]))) badColor++;
      if (!FLUID_COLOR[fluid]?.rgb.every((v,i)=>Math.abs(c?.['rgb'[i]]-v)<0.001)) colorMismatch++;
    } else belts++;
    current = peer(output);
  }
  if (!count || current!==target) problems.push(`相邻配对漏连、直连或方向错误：${portId(from)} → ${target}`);
  if (!near(cursor,to.pos)) problems.push(`目标端口错位：${target}`);
  const actual = owner.get(current);
  if (actual) {
    if (actual.item!==from.entry.item) crossItem++;
    if (actual.layer!==from.entry.layer) crossLayer++;
    if ((actual.runGroup??0)!==(from.entry.runGroup??0)) crossRun++;
  }
  const dev = byName.get(byName.get(current)?.parentEntityName)?.typePath;
  if (from.bus==='in' ? /Merger/.test(dev) : /Splitter/.test(dev)) mixedDev++;
}
if (unused.size) problems.push(`存在未配对的新增物流或组件：${unused.values().next().value.instanceName}`);

// 正交直段在 XY 平面上的最近距离；保留原来的 200 cm 水平、250 cm 高度判据。
spans.sort((a,b)=>a.minX-b.minX);
for (let i=0;i<spans.length;i++) {
  const a = spans[i];
  for (let j=i+1;j<spans.length && spans[j].minX<a.maxX+200;j++) {
    const b = spans[j];
    if (a.fluid===b.fluid || a.minZ-b.maxZ>=250 || b.minZ-a.maxZ>=250) continue;
    const dx = Math.max(0,b.minX-a.maxX), dy = Math.max(0,b.minY-a.maxY,a.minY-b.maxY);
    if (dx*dx+dy*dy<200*200) overlap++;
  }
}
try {
  const {fluids} = wiredPorts(layout.entries,wired.objects,game);
  for (const {from,to,fluid} of links) if (fluid &&
      (fluids.get(portId(from.port))!==fluid || fluids.get(portId(to.port))!==fluid)) colorMismatch++;
} catch (error) {
  problems.push(`组内总线自检失败：${error.message}`);
}

const lifts = added.filter(o=>o.transform && /ConveyorLift/.test(o.typePath));
console.log(`新增物流 ${belts+pipes}（带 ${belts} / 管 ${pipes}），相邻连接 ${links.length}`);
report('1 跨产品',crossItem); report('1 跨层',crossLayer); report('1 跨运力组',crossRun);
report('2 斜段或非两点直线',diag);
report('3 设备混接',mixedDev); report('3 管道颜色异常',badColor);
report('4 悬空引用',dangling); report('4 非法朝向',added.filter(o=>o.transform && badYaw(o.transform.rotation)).length);
report('5 物流穿机器',intrusion);
report('6 管带重叠侵入',overlap);
report('7 lift端口方向非90',lifts.filter(l=>badYaw(l.transform.rotation) || badYaw(l.properties?.mTopTransform?.value?.properties?.Rotation?.value)).length);
report('7 升降机高度异常',lifts.filter(l=>!validLiftHeight(l.properties?.mTopTransform?.value?.properties?.Translation?.value?.z)).length);
report('8 液体管染色错配',colorMismatch);
if (problems.length) { console.error('\n自检失败:', problems.slice(0,12).join(' | ')); process.exit(1); }
console.log('\n布线自检通过 ✓');
