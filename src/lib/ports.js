// 分块的对外接口（"这个块从哪儿进料、从哪儿出料"）。
//
// 块是整块搬进来的小蓝图，内部传送带/管道已经接好，只留下几个**空着的连接组件**对外。
// 这里把它们找出来，换算成世界坐标和朝向：
//   · 分流器 Input1 空着      → 固体进口（进料管线从这里喂整个块）
//   · 合流器 Output1 空着     → 固体出口（产品从这里出块）
//   · 传送带 ConveyorAny0/1   → 固体进口/出口（模板把进出口引到块外时的做法）
//   · 管道 PipelineConnection → 液体口（管道双向，用的时候再定进出）
//   · 机器自己的 Input/Output / PipeInput/PipeOutput → 该机器的口（单机模板才用得到）
// 分流器的 Output、合流器的 Input 都是"可以再挂一条支线"的备用口，不能当块的外接口，一律忽略。
import fs from 'node:fs';

const PORTS = JSON.parse(fs.readFileSync(new URL('../data/ports.json', import.meta.url), 'utf8'));
// 十字交汇的端口表只采到 Connection2/3（y=±100），Connection0/1 是同一圈的 x=±100；
// 缺了它们，管道会落在交汇件原点上，看上去就是"管子没接到口"。
for (const [path, table] of Object.entries(PORTS)) {
  if (!/PipelineJunction_Cross/.test(path)) continue;
  table.Connection0 ??= { x: -100, y: 0, z: 0 };
  table.Connection1 ??= { x: 100, y: 0, z: 0 };
}

const FLUID_HINT = /pipe/i;
// 管网件（管道/交汇/泵）自己的口不能按端口表算：交汇是十字，端口表只测得出两个口，
// 位置也不可靠。它们统一走 pipeNetworks()，按"同一张管网"分类。
const PIPE_HOST = /^(Build_Pipeline|Build_PipePump|Build_PipeJunction)/;
const IGNORE = /Inventory|Power|Wire|Holo|Indicator|Text|Mesh/i;

// 管件（泵 / 十字交汇）会被存成 Y-180 甚至带俯仰的四元数，只取 yaw 会把端口位置算反
// （z、w 都是浮点尘埃时 atan2 还会在 0 和 π 之间乱跳）。端口偏移一律走完整四元数。
export const rotQ = (q, v) => {
  const x = q?.x ?? 0;
  const y = q?.y ?? 0;
  const z = q?.z ?? 0;
  const w = q?.w ?? 1;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  return {
    x: (1 - 2 * (yy + zz)) * v.x + 2 * (x * y - w * z) * v.y + 2 * (x * z + w * y) * v.z,
    y: 2 * (x * y + w * z) * v.x + (1 - 2 * (xx + zz)) * v.y + 2 * (y * z - w * x) * v.z,
    z: 2 * (x * z - w * y) * v.x + 2 * (y * z + w * x) * v.y + (1 - 2 * (xx + yy)) * v.z,
  };
};
const snap = (v) => {
  const ax = Math.abs(v.x) >= Math.abs(v.y);
  const len = Math.hypot(v.x, v.y);
  if (len < 1e-6) return null;
  return ax ? { x: Math.sign(v.x), y: 0 } : { x: 0, y: Math.sign(v.y) };
};
const short = (n) => n.slice(n.lastIndexOf('.') + 1);

/** 块内的一个口：{ name, host, pos, facing, kind, dir } */
function port(name, host, localOffset, kind, dir) {
  const t = host.transform.translation;
  const off = rotateVec(host, localOffset);
  const pos = { x: t.x + off.x, y: t.y + off.y, z: t.z + off.z };
  const facing = snap({ x: off.x, y: off.y });
  if (!facing) return null;
  return { name, host, pos, facing, kind, dir };
}
const rotateVec = (host, v) => rotQ(host.transform.rotation, v);
const isFree = (comp) => !comp?.properties?.mConnectedComponent?.value?.pathName;
export const solidDirection = name => /^(Input\d*|ConveyorAny0)$/i.test(name) ? 'in' :
  /^(Output\d*|ConveyorAny1)$/i.test(name) ? 'out' : null;

export function connectionIssues(objects) {
  const byName = new Map(objects.map(o => [o.instanceName, o]));
  const issues = [];
  if (byName.size !== objects.length) issues.push('存在重复对象名');
  for (const o of objects) {
    const target = o.properties?.mConnectedComponent?.value?.pathName;
    if (!target) continue;
    const other = byName.get(target);
    if (other === o || other?.properties?.mConnectedComponent?.value?.pathName !== o.instanceName) {
      issues.push(`连接未互指 ${o.instanceName} → ${target}`);
      continue;
    }
    if (o.instanceName < target && o.typePath?.endsWith('FGFactoryConnectionComponent') &&
        other.typePath?.endsWith('FGFactoryConnectionComponent')) {
      const a=solidDirection(short(o.instanceName)), b=solidDirection(short(target));
      if (!a || !b || a===b) issues.push(`传送带方向错误 ${o.instanceName} ↔ ${target}`);
    }
  }
  return issues;
}

/**
 * 一个分块能对外接的口。返回：
 *   solidIn / solidOut  —— 固体带子口
 *   fluidIn / fluidOut  —— 液体管口（管网已经确定进/出）
 *   fluidAny            —— 查不出进出的管网口（模板里的整张管网混在一起时）
 * 按"离块中心多远"排序，优先取靠边的（走线短）。
 */
export function collectPorts(entry, { branches = false } = {}) {
  const out = { solidIn: [], solidOut: [], fluidIn: [], fluidOut: [], fluidAny: [] };
  const byHead = new Map();
  for (const o of entry.objects) {
    // 组件名是 `<actor 路径>.<组件名>`；actor 路径里本身有 `Persistent_Level:PersistentLevel.` 这一段
    const at = o.instanceName.indexOf('PersistentLevel.') + 'PersistentLevel.'.length;
    const dot = o.instanceName.indexOf('.', at);
    const head = dot < 0 ? o.instanceName : o.instanceName.slice(0, dot);
    if (!byHead.has(head)) byHead.set(head, []);
    byHead.get(head).push(o);
  }
  const center = {
    x: (entry.bounds.minX + entry.bounds.maxX) / 2,
    y: (entry.bounds.minY + entry.bounds.maxY) / 2,
  };
  for (const objects of byHead.values()) {
    const LEVEL = 'PersistentLevel.';
    const host = objects.find((o) => o.instanceName.indexOf('.', o.instanceName.indexOf(LEVEL) + LEVEL.length) < 0);
    if (!host?.transform) continue;
    const cls = short(host.instanceName).replace(/_\d+$/, '');
    if (PIPE_HOST.test(cls)) continue; // 管网件统一在下面处理
    const table = PORTS[host.typePath];
    if (table) {
      for (const [name, off] of Object.entries(table)) {
        if (IGNORE.test(name)) continue;
        const comp = objects.find((o) => short(o.instanceName) === name);
        if (!comp || !isFree(comp)) continue;
        const name0 = name;
        if (FLUID_HINT.test(name0)) continue; // 液体口统一由 pipeNetworks() 按管网分组给出（这里再来一份会重复）
        const dir = solidDirection(name0);
        // 分流器只认 Input1、合流器只认 Output1：其余是块内备用支线，不能当外接口
        if (!branches && /Splitter/.test(cls) && name0 !== 'Input1') continue;
        if (!branches && /Merger/.test(cls) && name0 !== 'Output1') continue;
        if (!dir) continue;
        const p = port(name0, host, off, 'solid', dir);
        if (!p) continue;
        (dir === 'in' ? out.solidIn : out.solidOut).push(p);
      }
      continue;
    }
    // 传送带：口在样条两端
    const pts = host.properties?.mSplineData?.values;
    if (!pts?.length) continue;
    const world = pts.map((v) => {
      const l = v.properties.Location.value;
      const r = rotateVec(host, l);
      const t = host.transform.translation;
      return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
    });
    if (!/ConveyorBelt/.test(cls)) continue;
    const ends = [
      { name: 'ConveyorAny0', at: 0, from: 1, dir: 'in' },
      { name: 'ConveyorAny1', at: world.length - 1, from: world.length - 2, dir: 'out' },
    ];
    for (const e of ends) {
      const comp = objects.find((o) => short(o.instanceName) === e.name);
      if (!comp || !isFree(comp)) continue;
      const facing = snap({ x: world[e.at].x - world[e.from].x, y: world[e.at].y - world[e.from].y });
      if (!facing) continue;
      (e.dir === 'in' ? out.solidIn : out.solidOut).push({
        name: e.name, host, pos: world[e.at], facing, kind: 'solid', dir: e.dir,
      });
    }
  }
  // 管道：按"同一张管网"分组，组里连到机器的哪个管口就决定了这组是进还是出
  for (const net of pipeNetworks(entry, center)) {
    const bucket = net.dir === 'in' ? out.fluidIn : net.dir === 'out' ? out.fluidOut : out.fluidAny;
    for (const p of net.ports) bucket.push({ ...p, dir: net.dir === 'either' ? 'either' : net.dir, index: net.index });
  }
  const far = (p) => Math.hypot(p.pos.x - center.x, p.pos.y - center.y);
  for (const k of Object.keys(out)) out[k].sort((a, b) => far(b) - far(a));
  return out;
}

/** 离块中心的方向（管网件只能给出原点，用它定朝向）。 */
const outward = (center, p) => {
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  return Math.abs(dx) >= Math.abs(dy)
    ? { x: Math.sign(dx) || 1, y: 0 }
    : { x: 0, y: Math.sign(dy) || 1 };
};

/**
 * 一个块里的管网：把管道/交汇/泵的管口按连通关系 + 同一根管子内部相连，分成若干张网。
 * 每张网里如果有机器管口（PipeInputFactory / PipeInputFactory1 / PipeOutputFactory…），
 * 就按它判定这张网是进（index 0/1…）还是出。
 */
export function pipeNets(objects) {
  const comps = objects.filter((o) => /FGPipeConnection/.test(o.typePath ?? ''));
  if (!comps.length) return [];
  const byName = new Map(comps.map((o) => [o.instanceName, o]));
  const hostOf = new Map(objects.filter((o) => o.transform).map((o) => [o.instanceName, o]));
  const hostClass = (name) => {
    const h = hostOf.get(name);
    return h ? short(h.instanceName).replace(/_\d+$/, '') : '';
  };
  const adj = new Map(comps.map((o) => [o.instanceName, []]));
  const link = (a, b) => {
    adj.get(a).push(b);
    adj.get(b).push(a);
  };
  for (const o of comps) {
    const r = o.properties?.mConnectedComponent?.value?.pathName;
    if (r && byName.has(r)) link(o.instanceName, r);
  }
  // 同一根管道 / 同一个交汇 / 同一个泵的多个口是同一张网；机器自己的多个管口不是
  const byHost = new Map();
  for (const o of comps) {
    const cl = hostClass(o.parentEntityName);
    if (!PIPE_HOST.test(cl)) continue;
    if (!byHost.has(o.parentEntityName)) byHost.set(o.parentEntityName, []);
    byHost.get(o.parentEntityName).push(o);
  }
  for (const list of byHost.values()) for (let i = 1; i < list.length; i++) link(list[0].instanceName, list[i].instanceName);

  // 量子编码站的唯一一对口叫 PipeInput1 / PipeOutput1；按同机同侧的次序取物料。
  const side = m => /^PipeOutput/i.test(short(m.instanceName)) ? 'out' : 'in';
  const number = m => Number(short(m.instanceName).match(/\d+$/)?.[0] ?? 0);
  const slots = new Map();
  for (const m of comps.filter(c=>c.typePath.endsWith('FGPipeConnectionFactory'))) {
    const key = `${m.parentEntityName}:${side(m)}`;
    if (!slots.has(key)) slots.set(key,[]);
    slots.get(key).push(m);
  }
  for (const list of slots.values()) list.sort((a,b)=>number(a)-number(b));
  const seen = new Set();
  const nets = [];
  for (const start of comps) {
    if (seen.has(start.instanceName)) continue;
    const group = [];
    const queue = [start.instanceName];
    while (queue.length) {
      const n = queue.pop();
      if (seen.has(n)) continue;
      seen.add(n);
      group.push(byName.get(n));
      for (const m of adj.get(n)) if (!seen.has(m)) queue.push(m);
    }
    // 机器管口决定这一路是进还是出；退出端口名的序号（PipeInputFactory → 0，PipeInputFactory1 → 1）
    const mains = group.filter((o) => (o.typePath ?? '').endsWith('FGPipeConnectionFactory'));
    const dirs = new Set();
    const indices = new Set();
    for (const m of mains) {
      dirs.add(side(m));
      indices.add(slots.get(`${m.parentEntityName}:${side(m)}`).indexOf(m));
    }
    nets.push({ dir: dirs.size === 1 ? [...dirs][0] : 'either', index: Math.max(0,...indices),
      mixed: dirs.size>1 || indices.size>1, comps: group });
  }
  return nets;
}

function pipeNetworks(entry, center) {
  const hostOf = new Map(entry.objects.filter((o) => o.transform).map((o) => [o.instanceName, o]));
  const nets = [];
  for (const net of pipeNets(entry.objects)) {
    const free = net.comps.filter(isFree);
    if (!free.length) continue;
    const ports = free.map((comp) => pipePort(comp, hostOf.get(comp.parentEntityName), center)).filter(Boolean);
    if (ports.length) nets.push({ dir: net.dir, index: net.index, ports });
  }
  return nets;
}

/** 管网件上的一个空管口：管道取样条端点，交汇/泵只能取原点（十字交汇四个口离原点 1 m）。 */
function pipePort(comp, host, center) {
  if (!host?.transform) return null;
  const name = short(comp.instanceName);
  const pts = host.properties?.mSplineData?.values;
  if (pts?.length >= 2 && /^(Pipeline|PipelineConnection)\d+$/.test(name)) {
    const world = pts.map((v) => {
      const r = rotateVec(host, v.properties.Location.value);
      const t = host.transform.translation;
      return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
    });
    const at = /0$/.test(name) ? 0 : world.length - 1;
    const from = at === 0 ? 1 : world.length - 2;
    const facing = snap({ x: world[at].x - world[from].x, y: world[at].y - world[from].y });
    if (facing) return { name, host, pos: world[at], facing, kind: 'fluid', dir: 'either' };
  }
  const t = host.transform.translation;
  // 交汇/泵的口在端口表里（±100），取原点会把管子错开 1 m
  const off = PORTS[host.typePath]?.[name];
  if (off) {
    const r = rotateVec(host, off);
    return {
      name,
      host,
      pos: { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z },
      facing: snap(r),
      kind: 'fluid',
      dir: 'either',
    };
  }
  return {
    name,
    host,
    pos: { x: t.x, y: t.y, z: t.z },
    facing: outward(center, t),
    kind: 'fluid',
    dir: 'either',
  };
}

/** 分/合流器自己的口（做汇流/分流的节点用）。返回 { name, offset, facing, dir } */
export function fittingPorts(buildPath) {
  const table = PORTS[buildPath] ?? {};
  const out = [];
  for (const [name, off] of Object.entries(table)) {
    const facing = snap({ x: off.x, y: off.y });
    if (!facing) continue;
    out.push({ name, offset: off, facing, dir: /^Input/i.test(name) ? 'in' : 'out' });
  }
  return out;
}

export const SPLITTER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
export const MERGER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Merger/Build_ConveyorAttachmentMerger.Build_ConveyorAttachmentMerger_C';
