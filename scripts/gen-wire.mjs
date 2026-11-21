// 组内布线：同产品、同运力组、同排且净空盒紧贴的相邻机器之间生成正交带/管连接。
// 用法: node scripts/gen-wire.mjs <布局蓝图.sbp> --name <名字>
// 输入布局蓝图 + tmp/<名字>-layout.json（由 gen-group --dump 生成）。
import fs from 'node:fs';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { collectPorts } from '../src/lib/ports.js';
import { FLUIDS } from '../src/lib/layout-redo.js';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { assemble, write } from '../src/lib/blueprint.js';

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const argOf = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const PORTS = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const GAME = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
// 局部端口偏移按机器 rotation 旋转后的 x 分量（判断朝东/朝西）
const rotX = (q, off) => {
  const { x: iw, y: ix, z: iy, w: iz } = q;
  return (ix * ix + iw * iw - iy * iy - iz * iz) * off.x + 2 * (ix * iy + iw * iz) * off.y + 2 * (ix * iz - iw * iy) * off.z;
};
/**
 * 一个块所有自由的东西向 solid 口（带设备类型、世界方向、位置）。
 * 多机块的输入/输出链在块内从东到西串联，块两端各有口——必须按邻居方向选，不能用块的汇总单口。
 */
function allBlockPorts(e, byName) {
  const out = [];
  for (const n of e.objects) {
    const o = byName.get(n);
    if (!o || !/ConveyorAttachment(Merger|Splitter)/.test(o.typePath ?? '')) continue;
    const table = PORTS[o.typePath];
    if (!table) continue;
    const dev = /Merger/.test(o.typePath) ? 'merger' : 'splitter';
    const comps = (o._children || []).filter((c) => /ConnectionComponent/.test(c.typePath ?? ''));
    for (const [pname, off] of Object.entries(table)) {
      const c = comps.find((cc) => cc.instanceName.endsWith('.' + pname));
      if (!c || c.properties?.mConnectedComponent?.value?.pathName) continue; // 只要自由口
      const dx = rotX(o.transform.rotation, off);
      const dirX = Math.sign(dx);
      if (dirX === 0) continue;
      out.push({ name: pname, comp: c.instanceName, dev, dirX, x: o.transform.translation.x + dx,
        y: o.transform.translation.y, z: o.transform.translation.z, host: o,
        pos: { x: o.transform.translation.x + dx, y: o.transform.translation.y, z: o.transform.translation.z } });
    }
  }
  return out;
}
// 把 actor + 它的组件组成 entity（addBelts/addPipes 的 connect 需要 actor.objects 找端口组件）
const makeEntity = (actor, allObjects) => ({
  instanceName: actor.instanceName,
  objects: allObjects.filter((o) => o.instanceName === actor.instanceName || o.instanceName.startsWith(actor.instanceName + '.')),
});

/**
 * 识别同组相邻块并配对端口。
 * @param {object[]} entries layout.json 的 entries（含 item/slug/layer/runGroup/row/bounds/machineMinX/MaxX/objects）
 * @param {Map<number, object>|null} portsByGroup 测试用：group→{solidIn,solidOut,fluidIn,fluidOut}；实际传 null 从蓝图算
 * @param {Map<string,object>} objByName 蓝图对象 by instanceName（portsByGroup 为 null 时用）
 * @returns {object[]} links: {from:{entry,port,group,item,runGroup,row,slug}, to:{...}, kind:'solid'|'fluid', item}
 */
export function findGroupLinks(entries, portsByGroup = null, objByName = null) {
  const links = [];
  // 实际模式：用 allBlockPorts（按设备类型 + 东西方向配对）。测试模式：portsByGroup（fake 端口）
  const useBlockPorts = !portsByGroup && objByName;
  const bucket = new Map();
  for (const e of entries) {
    if (e.slug === 'nuclear-power-plant') continue; // 核电不布线（无配方、端口语义不清）
    // 同组 = 同产品 + 同运力组 + 同层。不再按 row / gap 拆——那些造成"漏连"。
    // 模板小蓝图已把机器的输入/输出口引到块边界（splitter.Input1 / merger.Output1），
    // 这些就是总线接入点：同组各块的输入口串成一条输入总线、输出口串成一条输出总线。
    const k = `${e.item}|${e.runGroup ?? 0}|${e.layer}`;
    if (!bucket.has(k)) bucket.set(k, []);
    bucket.get(k).push(e);
  }
  const portsOf = (e) => {
    if (portsByGroup?.has(e.group)) return portsByGroup.get(e.group);
    if (!objByName) return null;
    const objs = e.objects.map((n) => objByName.get(n)).filter(Boolean);
    return collectPorts({ bounds: e.bounds, objects: objs });
  };
  for (const arr of bucket.values()) {
    // 按块内设备（端口）的实际 x 排序，不用 bbox minX——
    // manufacturer 等设备在块东侧、bbox 重叠，用 bbox 会把相邻块顺序排错导致漏连。
    const centerX = (e) => {
      const ps = useBlockPorts ? allBlockPorts(e, objByName) : [];
      if (ps.length) return ps.reduce((s, p) => s + p.x, 0) / ps.length;
      return (e.bounds.minX + e.bounds.maxX) / 2;
    };
    arr.sort((a, b) => centerX(a) - centerX(b));
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i - 1], b = arr[i];
      // 同运力组内所有块都串（包括有间隔的）——gap 筛选会造成漏连。
      // 分组边界已由 (item, runGroup, layer) 确定，不跨产品/运力组/层就不会串物品。
      if (useBlockPorts) {
        // 关键：每个 splitter 对应一种输入物料、每个 merger 对应一种输出（含副产物）。
        // 多输入/多输出配方有多个 splitter/merger，必须按设备 x 顺序一一对应配对——
        // 否则第 k 种物料的线会和第 j 种混在一起（混带）。
        const pa = allBlockPorts(a, objByName), pb = allBlockPorts(b, objByName);
        for (const dev of ['splitter', 'merger']) {
          // 按设备实例分组（每个设备取朝东/朝西各一个口）
          const devPorts = (ports) => {
            const m = new Map(); // host.instanceName → {hostX, east, west}
            for (const p of ports.filter((x) => x.dev === dev)) {
              const host = p.host.instanceName;
              if (!m.has(host)) m.set(host, { hostX: p.host.transform.translation.x, east: null, west: null });
              const d = m.get(host);
              if (p.dirX > 0 && (!d.east || p.x > d.east.x)) d.east = p;
              if (p.dirX < 0 && (!d.west || p.x < d.west.x)) d.west = p;
            }
            return [...m.values()].sort((x, y) => x.hostX - y.hostX); // 按设备 x 排 = 物料序号
          };
          const da = devPorts(pa), db = devPorts(pb);
          // 西块(a)取最东端设备、东块(b)取最西端设备（相邻边界最近），从边界往内逐对扩展。
          // 不能简单用 da[k]↔db[k]——多机块设备数不等时（如铝锭 g58 5个 / g59 1个）
          // 会把 g58 最西端设备连到 g59，穿过整机；用户看到"第二台和倒数第二台连接"。
          // 同模板设备顺序一致，从边界往内配对仍保持"同序号=同物料"不混带。
          const n = Math.min(da.length, db.length);
          // 西块取东端 n 个、东块取西端 n 个，两边都按 x 升序、同索引配对（平行不交叉）。
          // 之前用 da[L-1-k]↔db[k] 会让最后一对从最西连到最东，形成交叉线（燃料棒 2入1出全错）。
          for (let k = 0; k < n; k++) {
            const dA = da[da.length - n + k]; // 西块东端第 k 个（升序）
            const dB = db[k];                 // 东块西端第 k 个（升序）
            const eastPort = dA.east ?? dA.west;
            const westPort = dB.west ?? dB.east;
            if (!eastPort || !westPort) continue;
            links.push({
              from: { entry: a, port: eastPort, group: a.group, item: a.item, runGroup: a.runGroup, row: a.row, slug: a.slug },
              to: { entry: b, port: westPort, group: b.group, item: b.item, runGroup: b.runGroup, row: b.row, slug: b.slug },
              kind: 'solid', bus: dev === 'merger' ? 'out' : 'in', item: a.item,
            });
          }
        }
        // 液体总线：按端口 index 分组（index 对应配方 in/out 里第几个液体物料）——
        // 同 index 的口才能配对，否则氮气(idx1)会连到水(idx0)造成混带。
        // 每种液体一条独立线，染色用该 index 的物料名。
        const fa = collectPorts({ bounds: a.bounds, objects: a.objects.map((n) => objByName.get(n)).filter(Boolean) });
        const fb = collectPorts({ bounds: b.bounds, objects: b.objects.map((n) => objByName.get(n)).filter(Boolean) });
        for (const [key, bus] of [['fluidIn', 'in'], ['fluidOut', 'out']]) {
          const idxMap = new Map(); // index → 物料 slug
          const recipe = Object.values(GAME.recipes).find((r) => r.out[a.item] !== undefined);
          const fluidsSide = Object.keys(bus === 'in' ? (recipe?.in ?? {}) : (recipe?.out ?? {})).filter((x) => FLUIDS.has(x));
          for (const p of fa[key] || []) if (p.index !== undefined) idxMap.set(p.index, fluidsSide[p.index]);
          for (const [idx, fluid] of idxMap) {
            if (!fluid) continue;
            const ea = (fa[key] || []).filter((p) => p.index === idx && (p.facing?.x ?? 0) > 0).sort((x, y) => y.pos.x - x.pos.x)[0];
            const wb = (fb[key] || []).filter((p) => p.index === idx && (p.facing?.x ?? 0) < 0).sort((x, y) => x.pos.x - y.pos.x)[0];
            if (!ea || !wb) continue;
            links.push({
              from: { entry: a, port: ea, group: a.group, item: a.item, runGroup: a.runGroup, row: a.row, slug: a.slug },
              to: { entry: b, port: wb, group: b.group, item: b.item, runGroup: b.runGroup, row: b.row, slug: b.slug },
              kind: 'fluid', bus, item: a.item, fluid,
            });
          }
        }
        continue;
      }
      const pa = portsOf(a), pb = portsOf(b);
      if (!pa || !pb) continue;
      // 输入、输出是两条独立总线，各自内部串联：A.in → B.in、A.out → B.out。
      // 优先选东西向（facing.x≠0）的口——南北向口连起来会穿模/错位；
      // 若某块没有东西向口（如 refinery 裸口 Input0 朝南），回退到任意口，避免漏连。
      for (const [key, kind, bus] of [['solidIn', 'solid', 'in'], ['solidOut', 'solid', 'out'], ['fluidIn', 'fluid', 'in'], ['fluidOut', 'fluid', 'out']]) {
        const ewA = (pa[key] || []).filter((p) => (p.facing?.x ?? 0) !== 0);
        const ewB = (pb[key] || []).filter((p) => (p.facing?.x ?? 0) !== 0);
        const portsA = ewA.length ? ewA : (pa[key] || []);
        const portsB = ewB.length ? ewB : (pb[key] || []);
        if (!portsA.length || !portsB.length) continue;
        // 找最近的口：块按 x 排序，a 在左、b 在右 → 从 a 取 x 最大（最靠右）的口、b 取 x 最小（最靠左）的口，
        // 这样总线沿 +X 方向串联，连接距离最短。
        const xCmp = (p) => p.pos.x;
        const fromPort = [...portsA].sort((x, y) => xCmp(y) - xCmp(x))[0];
        const toPort = [...portsB].sort((x, y) => xCmp(x) - xCmp(y))[0];
        links.push({
          from: { entry: a, port: fromPort, group: a.group, item: a.item, runGroup: a.runGroup, row: a.row, slug: a.slug },
          to: { entry: b, port: toPort, group: b.group, item: b.item, runGroup: b.runGroup, row: b.row, slug: b.slug },
          kind, bus, item: a.item,
        });
      }
    }
  }
  return links;
}

/** 去掉连续重复点；只消除"同向共线"的中间点（折返点必须保留，否则背对背端口方向会丢）。 */
const cleanPath = (pts) => {
  const out = [];
  for (const p of pts) {
    if (!out.length || Math.hypot(p.x - out.at(-1).x, p.y - out.at(-1).y) > 1) out.push({ ...p });
  }
  for (let i = 1; i < out.length - 1; i++) {
    const a = out[i - 1], b = out[i], c = out[i + 1];
    const horiz = Math.abs(a.y - b.y) < 1 && Math.abs(b.y - c.y) < 1;
    const vert = Math.abs(a.x - b.x) < 1 && Math.abs(b.x - c.x) < 1;
    // b 在 a、c 之间（同向）才消去；折返（b 在 a、c 之外）保留
    const betweenHoriz = horiz && (b.x - a.x) * (c.x - b.x) > 0;
    const betweenVert = vert && (b.y - a.y) * (c.y - b.y) > 0;
    if (betweenHoriz || betweenVert) { out.splice(i, 1); i--; }
  }
  return out;
};
/** 线段是否穿过障碍 AABB（同 z 平面，只看 x/y）。 */
const segHitsBox = (a, b, box) => {
  if (Math.abs(a.y - b.y) < 1) {
    return a.y > box.minY && a.y < box.maxY && Math.min(a.x, b.x) < box.maxX && Math.max(a.x, b.x) > box.minX;
  }
  if (Math.abs(a.x - b.x) < 1) {
    return a.x > box.minX && a.x < box.maxX && Math.min(a.y, b.y) < box.maxY && Math.max(a.y, b.y) > box.minY;
  }
  return true; // 斜段（不应出现）
};
/**
 * 正交折线路径：从 from 端口沿其 facing 出 lead，到 to 端口沿其 facing 反向进，
 * 中间用 L 形（先 X 后 Y / 先 Y 后 X）连接，按不穿障碍 + 不逆行端口朝向选最优。
 * 背对背端口会自然形成绕行（首段沿 from.facing、末段沿 to.facing 反向）。
 */
export function orthogonalPath(from, to, obstacles = [], lead = 400) {
  const f = from.facing ?? { x: 1, y: 0 }, tf = to.facing ?? { x: -1, y: 0 };
  // 端口 facing 指向块外：出线点在 from.pos+facing*lead，进线点在 to.pos+facing*lead（两侧都在 facing 方向）。
  const s = { x: from.pos.x + f.x * lead, y: from.pos.y + f.y * lead, z: from.pos.z };
  const t = { x: to.pos.x + tf.x * lead, y: to.pos.y + tf.y * lead, z: to.pos.z };
  // 港口线（强制）：模板对外口在南侧，带子必须"先垂直出块→沿块外港口线水平→垂直进块"。
  // 绝对不能在块内 y=600 水平横穿整个块宽——那会穿过块内的分离器/合并器/机器。
  // 有 laneY 时只用这一种形状（垂直穿越块各一次），其他 L/Z 候选不参与竞争。
  if (from.laneY !== undefined && to.laneY !== undefined) {
    const lane = Math.min(from.laneY, to.laneY);
    const pts = cleanPath([
      { ...from.pos },
      { x: from.pos.x, y: lane, z: from.pos.z },
      { x: to.pos.x, y: lane, z: from.pos.z },
      { ...to.pos },
    ]);
    return pts;
  }
  const candidates = [
    [s, { x: t.x, y: s.y, z: s.z }, t], // 先 X 后 Y
    [s, { x: s.x, y: t.y, z: s.z }, t], // 先 Y 后 X
  ];
  // 绕障候选：在障碍外侧找水平/垂直车道，走 L/Z 形。
  for (const box of obstacles) {
    // y 车道（绕过障碍上下）：从 s 先走到障碍 x 外再转 y，避免竖段穿障
    for (const ly of [box.minY - 400, box.maxY + 400]) {
      const xout = s.x < box.minX ? box.minX - 200 : box.maxX + 200;
      candidates.push([s, { x: xout, y: s.y, z: s.z }, { x: xout, y: ly, z: s.z }, { x: t.x, y: ly, z: s.z }, t]);
    }
    // x 车道（绕过障碍左右）
    for (const lx of [box.minX - 400, box.maxX + 400]) {
      candidates.push([s, { x: lx, y: s.y, z: s.z }, { x: lx, y: t.y, z: s.z }, t]);
    }
  }
  let best = null, bestCost = Infinity;
  for (const pts of candidates) {
    const full = cleanPath([{ ...from.pos }, ...pts, { ...to.pos }]);
    let hits = 0, len = 0;
    for (let i = 1; i < full.length; i++) {
      for (const box of obstacles) if (segHitsBox(full[i - 1], full[i], box)) hits++;
      len += Math.hypot(full[i].x - full[i - 1].x, full[i].y - full[i - 1].y);
    }
    const cost = hits * 100000 + len;
    if (cost < bestCost) { bestCost = cost; best = full; }
  }
  return best;
}

// 障碍：机器净空盒 + 所有分合流器（splitter/merger）的实际占地。
// 模板里 merger.Output1 在块内，带子从它出发若不绕开其他分合流器就会穿模。
const obstaclesOf = (entries, allObjects) => {
  const boxes = entries.map((e) => ({
    minX: e.bounds.minX + (e.machineMinX ?? 0),
    maxX: e.bounds.minX + (e.machineMaxX ?? e.bounds.maxX - e.bounds.minX),
    minY: e.bounds.minY, maxY: e.bounds.maxY,
  }));
  for (const o of allObjects) {
    if (!o.transform || !/ConveyorAttachment(Splitter|Merger)/.test(o.typePath ?? '')) continue;
    const p = o.transform.translation;
    boxes.push({ minX: p.x - 250, maxX: p.x + 250, minY: p.y - 250, maxY: p.y + 250, entity: o.instanceName });
  }
  return boxes;
};

if (process.argv[1]?.endsWith('gen-wire.mjs')) {
  const sbpArg = process.argv[2];
  const name = argOf('name', 'wired');
  if (!sbpArg) { console.error('用法: node scripts/gen-wire.mjs <布局蓝图.sbp> --name <名字>'); process.exit(2); }
  const cfgArg = sbpArg.replace(/\.sbp$/i, '.sbpcfg');
  const layoutPath = `tmp/${name}-layout.json`;
  if (!fs.existsSync(layoutPath)) { console.error(`缺少 ${layoutPath}，请先跑 gen-group --name ${name} --dump`); process.exit(2); }
  const bp = Parser.ParseBlueprintFiles('v', toAB(fs.readFileSync(sbpArg)), toAB(fs.readFileSync(cfgArg)), { throwErrors: true });
  const layout = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
  const allObjects = bp.objects;
  const byName = new Map(allObjects.map((o) => [o.instanceName, o]));
  // 建每个 actor 的组件列表（allBlockPorts 用）
  for (const o of allObjects) {
    if (!o._children) o._children = [];
  }
  for (const o of allObjects) {
    if (o.parentEntityName && byName.has(o.parentEntityName)) byName.get(o.parentEntityName)._children.push(o);
  }
  // 排除自带多层地基的小蓝图（粒子加速器/量子编码器/转化站等）——用户暂未想好这些的布线方式。
  // 判定：entry 的地基对象有 >1 个不同 z 档。
  const multiBase = new Set();
  for (const e of layout.entries) {
    const zs = new Set(e.objects.map((n) => byName.get(n)).filter((o) => o && /\/Foundation\//.test(o.typePath ?? '') && o.transform)
      .map((o) => Math.round(o.transform.translation.z)));
    if (zs.size > 1) multiBase.add(e.group);
  }
  const entries = layout.entries.filter((e) => !multiBase.has(e.group));
  console.log(`排除多层地基块 ${multiBase.size} 个，参与布线 ${entries.length} 块`);

  // 同组识别：用块内所有自由东西向口（按设备类型 + 方向配对），不用 collectPorts 的汇总单口
  const links = findGroupLinks(entries, null, byName);
  const allObstacles = obstaclesOf(entries, allObjects);
  console.log(`同组连接: ${links.length} 条（固体 ${links.filter((l) => l.kind === 'solid').length} / 液体 ${links.filter((l) => l.kind === 'fluid').length}）`);

  const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
  const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
  // 从 game.json 配方取该产品的流体名（用于管道染色，让用户在游戏里能识别液体）
  const fluidOf = (item) => {
    for (const r of Object.values(game.recipes)) {
      const fluids = [...Object.keys(r.in), ...Object.keys(r.out)].filter((k) => FLUIDS.has(k));
      if ((r.out[item] !== undefined || r.in[item] !== undefined) && fluids.length) return fluids[0];
    }
    return null;
  };
  let serialNo = 800000;
  const serial = () => serialNo++;
  const beltLinks = [], pipeLinks = [], problems = [];
  for (const link of links) {
    const fromEnt = makeEntity(link.from.port.host, allObjects);
    const toEnt = makeEntity(link.to.port.host, allObjects);
    // 老办法：相邻块端口两点直线连接（最短），只有 x/y 都不同时才用正交折线（先 X 后 Y）。
    const a = link.from.port.pos, b = link.to.port.pos;
    const points = (Math.abs(a.x - b.x) > 1 && Math.abs(a.y - b.y) > 1)
      ? orthogonalPath(link.from.port, link.to.port, []) // 非同线才正交折线
      : [{ ...a }, { ...b }];
    if (!points || points.length < 2) { problems.push(`连接 ${link.from.group}→${link.to.group} 无路径`); continue; }
    const common = { from: { entity: fromEnt, port: link.from.port.name }, to: { entity: toEnt, port: link.to.port.name }, points };
    if (link.kind === 'solid') beltLinks.push({ ...common, flow: 1200 });
    else pipeLinks.push({ ...common, item: link.fluid ?? fluidOf(link.item) ?? link.item });
  }
  const beltResult = beltLinks.length ? addBelts(schema, game, { links: beltLinks, serial }) : { belts: [], lifts: [], problems: [], stats: {} };
  const pipeResult = pipeLinks.length ? addPipes(schema, { links: pipeLinks, serial }) : { pipes: [], problems: [], stats: {} };
  problems.push(...beltResult.problems, ...pipeResult.problems);
  console.log(`新增: 带 ${beltResult.belts.length} / 管 ${pipeResult.pipes.length} / 升降 ${beltResult.lifts.length}`);
  if (problems.length) { console.error('布线问题:', problems.slice(0, 10)); }

  // 组装：布局原有对象 + 新增带/管/升降机。布局对象保持原样（不改 mCurrentRecipe 等）。
  const newObjs = [...beltResult.belts.flatMap((e) => e.objects), ...beltResult.lifts.flatMap((e) => e.objects), ...pipeResult.pipes.flatMap((e) => e.objects)];
  const allEntries = [
    ...allObjects.map((o) => ({ objects: [o] })),
    ...beltResult.belts.map((e) => ({ objects: e.objects })),
    ...beltResult.lifts.map((e) => ({ objects: e.objects })),
    ...pipeResult.pipes.map((e) => ({ objects: e.objects })),
  ];
  const bounds = layout.layers.length ? {
    minX: Math.min(...entries.map((e) => e.bounds.minX)),
    minY: Math.min(...entries.map((e) => e.bounds.minY)),
    maxX: Math.max(...entries.map((e) => e.bounds.maxX)),
    maxY: Math.max(...entries.map((e) => e.bounds.maxY)),
  } : null;
  const blueprint = assemble(schema, game, allEntries, { bounds, z: Math.ceil((Math.max(...layout.layers.map((l) => l.base + l.h)) || 16000) / 800) + 1 });
  const { sbp, cfg } = write(blueprint);
  const out = `tmp/gen/${name}-wired.sbp`;
  fs.mkdirSync('tmp/gen', { recursive: true });
  fs.writeFileSync(out, sbp);
  fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
  // 加固：写出后立即跑全维度布线自检（跨组/斜段/混接/染色/悬空/朝向），失败则不复制到游戏目录。
  // 复用 scripts/check-wire.mjs，避免自检逻辑两处维护。
  const { spawnSync } = await import('node:child_process');
  const check = spawnSync(process.execPath, [
    new URL('./check-wire.mjs', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'),
    out, sbpArg, layoutPath,
  ], { stdio: 'inherit' });
  if (check.status !== 0) { console.error('布线自检失败，未复制到游戏目录'); process.exit(2); }
  const gameDir = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');
  if (gameDir) {
    fs.copyFileSync(out, `${gameDir}\\${name}-wired.sbp`);
    fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), `${gameDir}\\${name}-wired.sbpcfg`);
  }
  console.log(`已写出 ${out}（${allObjects.length + newObjs.length} 对象）`);
}
