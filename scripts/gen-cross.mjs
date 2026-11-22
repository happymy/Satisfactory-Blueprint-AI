// 跨组/跨层布线：读组内布线后的蓝图 + CSV + layout，按物料流把 producer 组输出接到 consumer 组输入。
// 用法: node scripts/gen-cross.mjs <wired蓝图.sbp> --name <名字> [--csv <路径>]
// 规则（2026-11-22）：每种物料主产→主消各一条总线；带高航道/管低航道错位；
//   不做穿孔、垂直段直接穿地基；副产物输出接消费组、上升段加泵；写出后必须过 check-cross 审计。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { collectPorts } from '../src/lib/ports.js';
import { collectPassthroughPorts } from './gen-wire.mjs';

const PORTS = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const rotX = (q, off) => {
  const { x: iw, y: ix, z: iy, w: iz } = q;
  return (ix * ix + iw * iw - iy * iy - iz * iz) * off.x + 2 * (ix * iy + iw * iz) * off.y + 2 * (ix * iz - iw * iy) * off.z;
};
// 收集组内所有分合流器的自由口（不只 Input1/Output1）：
//   in  = merger 的空 Input 口（往组里送料的入口）、splitter 的空 Input1（若没被组内占）
//   out = splitter 的空 Output 口（从组里取料）、merger 的空 Output1（输出总线端头）
function freeSplitMergePorts(entry, byName) {
  const out = { in: [], out: [] };
  for (const n of entry.objects) {
    const o = byName.get(n);
    if (!o || !/ConveyorAttachment(Merger|Splitter)/.test(o.typePath ?? '')) continue;
    const table = PORTS[o.typePath];
    if (!table) continue;
    const isMerger = /Merger/.test(o.typePath);
    const comps = (o._children ?? []).filter((c) => /ConnectionComponent/.test(c.typePath ?? ''));
    for (const [pname, off] of Object.entries(table)) {
      const c = comps.find((cc) => cc.instanceName.endsWith('.' + pname));
      if (!c || c.properties?.mConnectedComponent?.value?.pathName) continue; // 只要自由口
      const dx = rotX(o.transform.rotation, off);
      const dirX = Math.sign(dx);
      const p = {
        name: pname, host: o, dirX,
        pos: { x: o.transform.translation.x + dx, y: o.transform.translation.y, z: o.transform.translation.z },
        facing: { x: dirX, y: 0 }, kind: 'solid',
      };
      if (isMerger && /^In/i.test(pname)) out.in.push(p);        // merger 空输入 = 入料口
      else if (!isMerger && /^Out/i.test(pname)) out.out.push(p); // splitter 空输出 = 出料口
      else if (isMerger && /^Output/i.test(pname)) out.out.push(p); // merger Output1 空 = 输出总线端
      else if (!isMerger && /^Input/i.test(pname)) out.in.push(p); // splitter Input1 空 = 输入总线端
    }
  }
  return out;
}
import { buildMaterialFlow, primaryLinks } from '../src/lib/material-flow.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { assemble, write } from '../src/lib/blueprint.js';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const argOf = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };

if (process.argv[1]?.endsWith('gen-cross.mjs')) {
  const sbpArg = process.argv[2];
  const name = argOf('name', 'wired');
  if (!sbpArg) { console.error('用法: node scripts/gen-cross.mjs <wired蓝图.sbp> --name <名字> [--csv <路径>]'); process.exit(2); }
  const cfgArg = sbpArg.replace(/\.sbp$/i, '.sbpcfg');
  const layoutPath = `tmp/${name}-layout.json`;
  const csvPath = argOf('csv', 'C:\\Users\\GAME\\Downloads\\factoriolab_list 核电优化配方.csv');
  for (const f of [sbpArg, cfgArg, layoutPath, csvPath]) if (!fs.existsSync(f)) { console.error('文件不存在:', f); process.exit(2); }

  const bp = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(sbpArg)), toAB(fs.readFileSync(cfgArg)), { throwErrors: true });
  const allObjects = bp.objects;
  const byName = new Map(allObjects.map((o) => [o.instanceName, o]));
  for (const o of allObjects) if (!o._children) o._children = [];
  for (const o of allObjects) if (o.parentEntityName && byName.has(o.parentEntityName)) byName.get(o.parentEntityName)._children.push(o);

  const layout = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
  const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
  const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));

  const { flow, problems: flowProblems } = buildMaterialFlow(fs.readFileSync(csvPath, 'utf8'), game, layout.entries);
  if (flowProblems.length) { console.error('物料流问题:', flowProblems.slice(0, 5)); process.exit(2); }
  const crossLinks = primaryLinks(flow);
  console.log(`物料 ${flow.size} 种，跨组连接候选 ${crossLinks.length} 条`);

  // 每层的基准高度（地基/机器顶）：用于带高航道、管低航道、跨层垂直段
  const layerBase = (layer) => layout.layers[layer]?.base ?? 0;
  const layerTop = (layer) => (layout.layers[layer]?.base ?? 0) + (layout.layers[layer]?.h ?? 16000);

  // 找一个组对外的自由端口（组内布线后剩下的 splitter 输入 / merger 输出 / 管口）
  const freePortOf = (entry, dir, fluid) => {
    const objs = entry.objects.map((n) => byName.get(n)).filter(Boolean);
    const p = collectPorts({ bounds: entry.bounds, objects: objs });
    const key = fluid ? (dir === 'out' ? 'fluidOut' : 'fluidIn') : (dir === 'out' ? 'solidOut' : 'solidIn');
    let arr = [...(p[key] ?? [])];
    if (!fluid) {
      // 用所有分合流器自由口（splitter 空 Output / merger 空 Input），不只 Input1/Output1
      const sm = freeSplitMergePorts(entry, byName);
      arr = arr.concat(sm[dir === 'out' ? 'out' : 'in'] ?? []);
      // 多层块（穿孔升降机）collectPorts 收不到固体口，再合并穿孔口
      const passth = collectPassthroughPorts(entry, byName);
      arr = arr.concat(passth[dir === 'out' ? 'solidOut' : 'solidIn'] ?? []);
    }
    if (!arr.length) return null;
    // 取最靠组中心 y 的口（总线端头），避免边缘备用口
    const cy = (entry.bounds.minY + entry.bounds.maxY) / 2;
    return arr.slice().sort((a, b) => Math.abs(a.pos.y - cy) - Math.abs(b.pos.y - cy))[0];
  };

  // 正交折线（复用 gen-wire 的策略：两点直线 / L 形，带高航道管低航道）
  const pathOf = (from, to, fluid, z) => {
    const a = from.pos, b = to.pos;
    if (Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1) {
      // 同 x/y：跨层只有 z 不同，垂直段直接穿
      return [{ ...a }, { ...b }];
    }
    // 先抬到航道高度，水平走，再落到目标（带高/管低由 z 决定）
    const za = z.from, zb = z.to;
    return [
      { ...a },
      { x: a.x, y: a.y, z: za },
      { x: b.x, y: a.y, z: za },
      { x: b.x, y: b.y, z: za },
      { x: b.x, y: b.y, z: zb },
      { ...b },
    ];
  };

  let serialNo = 810000;
  const serial = () => serialNo++;
  const beltLinks = [], pipeLinks = [], skipped = [];
  for (const cl of crossLinks) {
    const outPort = freePortOf(cl.from, 'out', cl.fluid);
    const inPort = freePortOf(cl.to, 'in', cl.fluid);
    if (!outPort || !inPort) { skipped.push(`${cl.item}: 缺自由口(out=${!!outPort},in=${!!inPort})`); continue; }
    // 高度分层：带子走高处航道（入口高出口低）、管道低处航道（入口低出口高）
    const cruise = cl.fluid
      ? { from: Math.min(outPort.pos.z, inPort.pos.z), to: Math.min(outPort.pos.z, inPort.pos.z) + 400 }
      : { from: Math.max(layerTop(cl.from.layer), layerTop(cl.to.layer)) + 500,
          to: Math.max(layerTop(cl.from.layer), layerTop(cl.to.layer)) + 100 };
    const common = {
      from: { entity: { instanceName: outPort.host.instanceName, objects: allObjects.filter((o) => o.instanceName === outPort.host.instanceName || o.instanceName.startsWith(outPort.host.instanceName + '.')) }, port: outPort.name },
      to: { entity: { instanceName: inPort.host.instanceName, objects: allObjects.filter((o) => o.instanceName === inPort.host.instanceName || o.instanceName.startsWith(inPort.host.instanceName + '.')) }, port: inPort.name },
      points: pathOf(outPort, inPort, cl.fluid, cruise),
    };
    if (cl.fluid) pipeLinks.push({ ...common, item: cl.item, pump: cl.byproduct === true, pumpItem: cl.item });
    else beltLinks.push({ ...common, flow: 1200 });
  }
  console.log(`生成跨组连接: 带 ${beltLinks.length} / 管 ${pipeLinks.length}，跳过 ${skipped.length}`);
  if (skipped.length) console.log('跳过:', skipped.slice(0, 8).join(' | '));

  // 写出生成意图 sidecar：审计直接核对"产物里的跨组链路是否都在这份清单内"，比从几何反推可靠。
  const intent = crossLinks.filter((cl) => !(skipped.some((s) => s.startsWith(cl.item + ':'))))
    .map((cl) => ({ item: cl.item, fluid: cl.fluid, fromGroup: cl.from.group, toGroup: cl.to.group,
      fromItem: cl.from.item, toItem: cl.to.item, sameLayer: cl.sameLayer }));
  fs.writeFileSync(`tmp/gen/${name}-cross-links.json`, JSON.stringify(intent, null, 1));

  const beltResult = beltLinks.length ? addBelts(schema, game, { links: beltLinks, serial }) : { belts: [], lifts: [], problems: [] };
  const pipeResult = pipeLinks.length ? addPipes(schema, { links: pipeLinks, serial }) : { pipes: [], pumps: [], problems: [] };
  if (beltResult.problems.length || pipeResult.problems.length) {
    console.error('生成问题:', [...beltResult.problems, ...pipeResult.problems].slice(0, 10)); process.exit(2);
  }
  console.log(`新增: 带 ${beltResult.belts.length} / 管 ${pipeResult.pipes.length} / 升降 ${beltResult.lifts.length} / 泵 ${(pipeResult.pumps ?? []).length}`);

  // 组装：wired 蓝图原有对象 + 新跨组带/管/升降/泵
  const newObjs = [...beltResult.belts.flatMap((e) => e.objects), ...beltResult.lifts.flatMap((e) => e.objects),
    ...pipeResult.pipes.flatMap((e) => e.objects), ...(pipeResult.pumps ?? []).flatMap((e) => e.objects)];
  const allEntries = [
    ...allObjects.map((o) => ({ objects: [o] })),
    ...beltResult.belts.map((e) => ({ objects: e.objects })),
    ...beltResult.lifts.map((e) => ({ objects: e.objects })),
    ...pipeResult.pipes.map((e) => ({ objects: e.objects })),
    ...(pipeResult.pumps ?? []).map((e) => ({ objects: e.objects })),
  ];
  const bounds = {
    minX: Math.min(...layout.entries.map((e) => e.bounds.minX)),
    minY: Math.min(...layout.entries.map((e) => e.bounds.minY)),
    maxX: Math.max(...layout.entries.map((e) => e.bounds.maxX)),
    maxY: Math.max(...layout.entries.map((e) => e.bounds.maxY)),
  };
  const blueprint = assemble(schema, game, allEntries, { bounds, z: Math.ceil((Math.max(...layout.layers.map((l) => l.base + l.h)) || 16000) / 800) + 2 });
  const { sbp, cfg } = write(blueprint);
  const out = `tmp/gen/${name}-cross.sbp`;
  fs.mkdirSync('tmp/gen', { recursive: true });
  fs.writeFileSync(out, sbp);
  fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);

  // 强制审计：check-blueprint（结构）+ check-cross（跨组物料/悬空/重叠/穿机器/朝向）
  const { spawnSync } = await import('node:child_process');
  const checker = (script, args) => spawnSync(process.execPath,
    [new URL(`./${script}`, import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'), ...args], { stdio: 'inherit' });
  const c1 = checker('check-blueprint.mjs', [out]);
  const c2 = checker('check-cross.mjs', [out, sbpArg, layoutPath, csvPath]);
  if (c1.status !== 0 || c2.status !== 0) { console.error('审计失败，未复制到游戏目录'); process.exit(2); }
  const gameDir = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');
  if (gameDir) {
    fs.copyFileSync(out, `${gameDir}\\${name}-cross.sbp`);
    fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), `${gameDir}\\${name}-cross.sbpcfg`);
  }
  console.log(`已写出 ${out}（${allObjects.length + newObjs.length} 对象）`);
}
