// 行内布线：读一张「无布线」底图，只补每行缺的那几根带子/管道。
//
// 规则（实测「学习 蓝图 02」得出）：块内已经把每个块的分流器串成进料干线、合流器串成
// 出料干线，块与块之间只差最后一段。这一段永远落在**同一条 (z, y) 直线上**：
//   +X 方向的空口（分流器/合流器 Output1、管道 Connection1）
//   → 右边最近的、朝 -X 的空口（分流器/合流器 Input1、管道 Connection0）
// y 不同就是另一行/另一条物料干线，z 不同就是另一层，一律不接，
// 所以行内布线天然零交叉、零跨层、零穿模 —— 不需要 A* 绕行。
//
// 用法: node scripts/wire-rows.mjs <底图.sbp> [--out 名字] [--copy 蓝图目录]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { addBelts } from '../src/lib/belt.js';
import { addPipes } from '../src/lib/pipe.js';
import { assemble, write } from '../src/lib/blueprint.js';

const ROOT = new URL('..', import.meta.url);
const loadJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, ROOT), 'utf8'));
const schemaJson = loadJson('src/data/schema.json');
const game = loadJson('src/data/game.json');
const PORTS = loadJson('src/data/ports.json');

const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const short = (n) => n.slice(n.lastIndexOf('.') + 1);
const r100 = (v) => Math.round(v / 100) * 100;

// 十字交汇的 ±X 两个口：ports.json 只收了 ±Y 那两个，实测偏移就是 ±100 cm。
const LOCAL_PORTS = {
  Build_PipelineJunction_Cross_C: {
    Connection0: { x: -100, y: 0, z: 0 },
    Connection1: { x: 100, y: 0, z: 0 },
  },
};

const rotQ = (q, v) => {
  const x = q?.x ?? 0, y = q?.y ?? 0, z = q?.z ?? 0, w = q?.w ?? 1;
  const xx = x * x, yy = y * y, zz = z * z;
  return {
    x: (1 - 2 * (yy + zz)) * v.x + 2 * (x * y - w * z) * v.y + 2 * (x * z + w * y) * v.z,
    y: 2 * (x * y + w * z) * v.x + (1 - 2 * (xx + zz)) * v.y + 2 * (y * z - w * x) * v.z,
    z: 2 * (x * z - w * y) * v.x + 2 * (y * z + w * x) * v.y + (1 - 2 * (xx + yy)) * v.z,
  };
};
const axis = (v) => (Math.abs(v.x) >= Math.abs(v.y) ? { x: Math.sign(v.x), y: 0 } : { x: 0, y: Math.sign(v.y) });

const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith('--'));
if (!src) {
  console.error('用法: node scripts/wire-rows.mjs <底图.sbp> [--out 名字] [--copy 目录]');
  process.exit(1);
}
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? def : args[i + 1];
};
const outName = opt('out', `${path.basename(src, '.sbp')} 行内`);
const copyDir = opt('copy', null);
const MAX_GAP = 5000; // 单根带子/管子上限，也是「别把两条不相干的行接起来」的护栏

const base = Parser.ParseBlueprintFiles(
  path.basename(src, '.sbp'),
  toAB(fs.readFileSync(src)),
  toAB(fs.readFileSync(src.replace(/\.sbp$/i, '.sbpcfg'))),
  { throwErrors: true },
);

// ---- 索引：每个 actor 的组件、最大序号（新实例名从它往上排，避免撞名）
const partsOf = new Map();
let maxSerial = 0;
for (const o of base.objects) {
  const m = o.instanceName.match(/_(\d+)(?:\.|$)/);
  if (m) maxSerial = Math.max(maxSerial, Number(m[1]));
  if (o.parentEntityName) {
    if (!partsOf.has(o.parentEntityName)) partsOf.set(o.parentEntityName, []);
    partsOf.get(o.parentEntityName).push(o);
  }
}
let serialNo = maxSerial + 10;
const serial = () => ++serialNo;
const ref = (host) => ({ objects: partsOf.get(host) ?? [], instanceName: host });

// ---- 机器：只用来给口打「行」的标签（哪层、哪个产品），不参与配对
const machinePath = new Map(
  Object.entries(game.machines).filter(([, m]) => m.buildPath).map(([slug, m]) => [m.buildPath, slug]),
);
const itemOfRecipe = new Map(
  Object.entries(game.recipes).filter(([, r]) => r.path).map(([item, r]) => [r.path, item]),
);
const machines = base.objects
  .filter((o) => o.transform && machinePath.has(o.typePath ?? ''))
  .map((o) => {
    const rp = o.properties?.mCurrentRecipe?.value?.pathName;
    return {
      x: o.transform.translation.x,
      y: o.transform.translation.y,
      z: o.transform.translation.z,
      item: (rp && itemOfRecipe.get(rp)) || 'nuclear',
    };
  });
const layerZs = [...new Set(machines.map((m) => m.z))].sort((a, b) => a - b);
const layerOf = (z) => {
  let k = layerZs[0] ?? 0;
  for (const v of layerZs) if (v <= z + 50) k = v;
  return k;
};
const rowOf = (pos) => {
  const lz = layerOf(pos.z);
  let best = null;
  let bd = 2500;
  for (const m of machines) {
    if (m.z !== lz) continue;
    const d = Math.hypot(m.x - pos.x, m.y - pos.y);
    if (d < bd) {
      bd = d;
      best = m;
    }
  }
  return best ? `${lz}|${best.item}` : `${lz}|?`;
};

// ---- 空口：分流器/合流器沿行的两个口、管道交汇沿行的两个口、带子两端
const free = (comp) => !comp.properties?.mConnectedComponent?.value?.pathName;
const ports = [];
const add = (host, name, pos, facing, kind, role) => {
  if (Math.abs(facing.x) < 0.9) return; // 只在沿 X 的口上做行内干线，±Y 是块内支线
  ports.push({ host: host.instanceName, port: name, pos, facing, kind, role, row: rowOf(pos) });
};
const world = (host, off) => {
  const t = host.transform.translation;
  const r = rotQ(host.transform.rotation, off);
  return { pos: { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z }, dir: axis(r) };
};

const SOLID_AXIS = {
  Build_ConveyorAttachmentSplitter_C: { in: ['Input1'], out: ['Output1'] },
  Build_ConveyorAttachmentMerger_C: { in: ['Input1'], out: ['Output1'] },
};
for (const host of base.objects) {
  if (!host.transform) continue;
  const cls = short(host.instanceName).replace(/_\d+$/, '');
  const comps = partsOf.get(host.instanceName) ?? [];
  const table = { ...(PORTS[host.typePath] ?? {}), ...(LOCAL_PORTS[cls] ?? {}) };

  if (SOLID_AXIS[cls]) {
    for (const [role, names] of Object.entries(SOLID_AXIS[cls])) {
      for (const name of names) {
        const comp = comps.find((c) => short(c.instanceName) === name);
        if (!comp || !free(comp) || !table[name]) continue;
        const { pos, dir } = world(host, table[name]);
        add(host, name, pos, dir, 'solid', role);
      }
    }
    continue;
  }
  if (/^Build_Pipeline/.test(cls) && table.Connection0) {
    for (const comp of comps) {
      const name = short(comp.instanceName);
      if (!table[name] || !free(comp)) continue;
      const { pos, dir } = world(host, table[name]);
      add(host, name, pos, dir, 'fluid', dir.x > 0 ? 'out' : 'in');
    }
    continue;
  }
  if (/^Build_ConveyorBelt/.test(cls)) {
    const pts = host.properties?.mSplineData?.values;
    if (!pts?.length || pts.length < 2) continue;
    const w = pts.map((v) => {
      const r = rotQ(host.transform.rotation, v.properties.Location.value);
      const t = host.transform.translation;
      return { x: t.x + r.x, y: t.y + r.y, z: t.z + r.z };
    });
    const ends = [
      { name: 'ConveyorAny0', at: 0, from: 1, role: 'in' },
      { name: 'ConveyorAny1', at: w.length - 1, from: w.length - 2, role: 'out' },
    ];
    for (const e of ends) {
      const comp = comps.find((c) => short(c.instanceName) === e.name);
      if (!comp || !free(comp)) continue;
      // 带子的"朝外"方向：at 端点减去下一点，入口就是朝外、出口也是朝外
      const d = { x: w[e.at].x - w[e.from].x, y: w[e.at].y - w[e.from].y };
      add(host, e.name, w[e.at], axis(d), 'solid', e.role);
    }
  }
}

// ---- 配对：出 → 最近的、正对着它的一个进（两口必须面对面）。
// 方向不能只看名字：旋转 180° 的分流器/合流器的 Output1 是朝 -X 的，硬按 +X 接会把带子接反。
// 坐标带浮点噪声，所以用容差比较，不按取整分桶。
// 带子只能在同高上走（底图的空口本来就是同高）；管道会在块边界抬/落 2 m，允许这点高差。
const sameLane = (a, b) =>
  a.kind === b.kind &&
  Math.abs(a.pos.y - b.pos.y) < 100 &&
  Math.abs(a.pos.z - b.pos.z) < (a.kind === 'fluid' ? 300 : 60);
// 两口面对面：A 朝着 B，B 也朝着 A
const faces = (a, b) => {
  const dx = b.pos.x - a.pos.x;
  const dy = b.pos.y - a.pos.y;
  const len = Math.hypot(dx, dy) || 1;
  return (a.facing.x * dx + a.facing.y * dy) / len > 0.9 && -(b.facing.x * dx + b.facing.y * dy) / len > 0.9;
};
const outs = ports.filter((p) => p.role === 'out');
const ins = ports.filter((p) => p.role === 'in');
const taken = new Set();
const pairs = [];
for (const a of outs) {
  const b = ins
    .filter((c) => {
      if (taken.has(c) || c.host === a.host || !sameLane(a, c)) return false;
      const d = Math.abs(c.pos.x - a.pos.x);
      return d > 60 && d < MAX_GAP && faces(a, c);
    })
    .sort((p, q) => Math.abs(p.pos.x - a.pos.x) - Math.abs(q.pos.x - a.pos.x))[0];
  if (!b) continue;
  taken.add(b);
  pairs.push({ a, b });
}

// ---- 生成带子 / 管道
const beltLinks = [];
const pipeLinks = [];
for (const { a, b } of pairs) {
  const link = {
    points: [a.pos, b.pos],
    from: { entity: ref(a.host), port: a.port },
    to: { entity: ref(b.host), port: b.port },
  };
  if (a.kind === 'solid') beltLinks.push({ ...link, flow: 1200 }); // 底图整张图都是 Mk6 干线
  else pipeLinks.push({ ...link, item: null });
}
const beltOut = addBelts(schemaJson, game, { links: beltLinks, serial });
const pipeOut = addPipes(schemaJson, { links: pipeLinks, serial });

// ---- 保持底图的尺寸/信息，只把新对象挂上去
const schema = {
  ...schemaJson,
  header: base.header,
  config: base.config,
  compression: base.compressionInfo,
};
const blueprint = assemble(schema, game, [{ objects: base.objects }, ...beltOut.belts, ...pipeOut.pipes], {
  bounds: null,
  size: base.header.designerDimension,
});
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${outName}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);
if (copyDir) {
  fs.mkdirSync(copyDir, { recursive: true });
  fs.copyFileSync(out, path.join(copyDir, `${outName}.sbp`));
  fs.copyFileSync(out.replace(/\.sbp$/, '.sbpcfg'), path.join(copyDir, `${outName}.sbpcfg`));
}

// ---- 自检：回读一遍，确认对象数、引用都没坏，且每条干线最多只剩一头一尾
const back = Parser.ParseBlueprintFiles('verify', toAB(sbp), toAB(cfg), { throwErrors: true });
const backNames = new Set(back.objects.map((o) => o.instanceName));
const dangling = [];
for (const o of back.objects) {
  const ref = o.properties?.mConnectedComponent?.value?.pathName;
  if (ref && !backNames.has(ref)) dangling.push(`${short(o.instanceName)} → ${ref}`);
}
const expect = base.objects.length + beltOut.belts.reduce((n, b) => n + b.objects.length, 0) + pipeOut.pipes.reduce((n, p) => n + p.objects.length, 0);
const used = new Set(pairs.flatMap(({ a, b }) => [a, b]));
const left = ports.filter((p) => !used.has(p));
const laneLeft = new Map();
for (const p of left) {
  const k = `${p.kind}|${Math.round(p.pos.z / 50) * 50}|${Math.round(p.pos.y / 100) * 100}`;
  if (!laneLeft.has(k)) laneLeft.set(k, []);
  laneLeft.get(k).push(p);
}
// 一条干线上不该再有「出 … 进」挨在一起还没接的（同一条直线、距离在范围里）
const openLanes = [];
for (const [k, list] of laneLeft) {
  const s = [...list].sort((a, b) => a.pos.x - b.pos.x);
  for (let i = 0; i < s.length; i++) {
    for (let j = i + 1; j < s.length; j++) {
      const d = s[j].pos.x - s[i].pos.x;
      if (s[i].role === 'out' && s[j].role === 'in' && d > 60 && d < MAX_GAP) {
        openLanes.push(`${k}: 没接 ${Math.round(s[i].pos.x)}${s[i].facing.x > 0 ? '+X' : '-X'} → ${Math.round(s[j].pos.x)}${s[j].facing.x > 0 ? '+X' : '-X'}`);
      }
    }
  }
}
const problems = [
  ...beltOut.problems,
  ...pipeOut.problems,
  ...(back.objects.length !== expect ? [`回读对象数 ${back.objects.length} ≠ 写入 ${expect}`] : []),
  ...dangling.map((d) => `悬空引用 ${d}`),
  ...openLanes.map((d) => `干线没串完 ${d}`),
];

// ---- 报告
const byRow = new Map();
for (const p of left) {
  const k = `${p.row} ${p.kind === 'solid' ? (p.role === 'in' ? '进料口' : '出料口') : '管口'}`;
  if (!byRow.has(k)) byRow.set(k, []);
  byRow.get(k).push(p);
}
console.log(`底图 ${base.objects.length} 对象 → 补 ${pairs.filter((p) => p.a.kind === 'solid').length} 段带子（${Math.round(beltOut.stats.length / 100)} m）、${pairs.filter((p) => p.a.kind === 'fluid').length} 段管道（${Math.round(pipeOut.stats.length / 100)} m）`);
console.log(`空口 ${ports.length} → 接掉 ${used.size} → 剩 ${left.length}，${laneLeft.size} 条干线各留一头一尾`);
if (openLanes.length) {
  console.log('没串完的干线：');
  for (const d of openLanes) console.log(`  ${d}`);
} else {
  console.log('每条干线都只剩 1 进 1 出 ✓');
}
console.log('按 (层|产品 口型) 统计剩余：');
for (const [k, list] of [...byRow].sort()) {
  console.log(`  ${k}: ${list.length} 个  x ${list.map((p) => Math.round(p.pos.x)).join(',')}`);
}
for (const p of problems) console.log('问题:', p);
console.log(problems.length ? `写完 ${out}（有 ${problems.length} 条问题）` : `写成 ${out}，自检通过`);
