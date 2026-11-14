// 分行多层大蓝图：一个产品一行，行与行之间横向拼、拼满一层就往上叠一层；
// 分块之间**不连**任何东西（传送带/管道/电线都不接），跨层搬运由玩家自己拉。
//
// 分块直接复用游戏里已有的小蓝图（冶炼器x5、构造器x3、组装器x3…），整块搬进来：
// 改名（实例名全局唯一）+ 平移，块内自带的东西原样保留；模板里没铺地板的块补一层地板。
// 层的规则：碰液体（水/油/酸/溶液…）的工段 + 发电机全部放最底层，其余按依赖关系就近叠上去；
// 层高 = 该层最高机器 + 4 m 余量，按 8 m 取整。
// 长宽：不传 --size 时自动挑一个宽度上限（同一产品的行太长就拆成几条子行，仍在同一层），
// 在「长宽 + 高度」总和最小的那档定稿。高度不限，但不会为了压 1 m 长宽多叠 10 层。
// 模板块整体转 90°，让块内机器沿 X 横排（原始模板是沿 Y 竖排）。
// 没有现成蓝图的机器（核电）按净空盒摆，四周铺一圈地基。
// 用法: node scripts/gen-flat.mjs <CSV路径> [--name flat] [--size 400] [--pad 2.5] [--gap 8] [--flat] [--parts N]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { buildMachine, assemble, write, ensureProperty, applyClock } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';
import { addPower } from '../src/lib/power.js';
import { addSign } from '../src/lib/sign.js';
import { collectPorts, pipeNets } from '../src/lib/ports.js';
import { addTransport } from '../src/lib/transport.js';
import { paintPipe, FLUID_RGB, repairPipeSplines } from '../src/lib/pipe.js';

const SIGN = JSON.parse(fs.readFileSync('src/data/sign.json', 'utf8'));
const PIPE = JSON.parse(fs.readFileSync('src/data/pipe.json', 'utf8'));
const ITEM_ZH = JSON.parse(fs.readFileSync('src/data/item-zh.json', 'utf8'));

const argOf = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};

const csvFile = process.argv[2];
if (!csvFile) {
  console.error('用法: node scripts/gen-flat.mjs <CSV路径> [--name flat] [--size 400] [--flat] [--parts N] [--no-power] [--dir 蓝图目录]');
  process.exit(1);
}
const name = argOf('name', 'flat');
// 骨架模式：只摆机器 + 铺地基，不布任何线；块朝向统一（小蓝图端口朝西、裸机朝南），
// 最南侧多留 2 个地基放多层总线。先让玩家粘贴确认布局，再做总线上的实际布线。
const skeleton = process.argv.includes('--skeleton');
// 只布同层的线（跨层的竖井/升降机先不做）：每行在自己的层里把机器接起来，接不上的落到行接口桩
const sameLayerOnly = process.argv.includes('--same-layer');
// 链序模式：层只按产品生产关系（依赖深度）上下切，不做液体分档；
// 每层多留南北各 16 m 走廊，留给后面布线。
const chainMode = process.argv.includes('--chain');
const gap = Math.round(Number(argOf('gap', '8')) * 100);
// 每块四周留白（m）：两块之间=2×pad，够走一条带子/一根管；行与行之间再多一条 gap。
const pad = Math.round(Number(argOf('pad', '2.5')) * 100);
// 同一行里块与块的额外净距（m）：只有 2×pad 时两台的机器只隔 5 m，
// 侧面端口正对隔壁机器，带子根本出不来（实测一半的链接卡在这里）。
// 4 m 是双排骨架下实测最好的一档：交叉 88→59、并排侵占 567→497（对比 0 m）。
// 骨架模式不布线，同产品的机器紧挨着摆（用户规则：超流量才留间隔）。
const bseg = Math.round(Number(argOf('bseg', skeleton ? '0' : '4')) * 100);
// 背对背双排之间（进料走廊）的净距（m）：万能工厂实测 14 m，里面并排走两条进料总线。
const corridor = Math.round(Number(argOf('corridor', '16')) * 100);
// 目标长宽（m）：一层里的行按这个宽度横拼，拼满换层。不传就取最宽的那一行（最省地）。
const sizeArg = Math.round(Number(argOf('size', '0')) * 100);
const flatMode = process.argv.includes('--flat');
const dir = argOf('dir', 'C:\\Users\\GAME\\AppData\\Local\\FactoryGame\\Saved\\SaveGames\\blueprints\\satble test2');

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));

// 机器类型 → 可复用的现成小蓝图（每块几台由蓝图里实际有几台决定）
const TEMPLATES = {
  smelter: ['1 冶炼器x5.sbp', '1 冶炼器x3.sbp', '1 冶炼器.sbp'],
  foundry: ['2 铸造器x3.sbp', '2 铸造器.sbp'],
  'constructor-id': ['3 构造器x3.sbp', '3 构造器.sbp'],
  assembler: ['4 组装器x3.sbp', '4 组装器.sbp'],
  manufacturer: ['5 制造器.sbp'],
  refinery: ['6 精炼厂 B.sbp'],
  blender: ['7 搅拌器.sbp'],
  packager: ['8 灌装机.sbp'],
  'particle-accelerator': ['粒子加速站 可垂直堆叠 5级传送带.sbp'],
  converter: ['激发态光子物质.sbp'],
};

let serialNo = 100000;
const serial = () => serialNo++;
const PREFIX = 'Persistent_Level:PersistentLevel.';
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
/** 数一遍带组件后缀的引用数量，用来验证改名没有把后缀吃掉。 */
const countSuffixed = (v) => {
  if (!v || typeof v !== 'object') return 0;
  let n = 0;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) {
    const head = v.pathName.slice(PREFIX.length).split('.')[0];
    if (v.pathName.length > PREFIX.length + head.length) n++;
  }
  for (const x of Object.values(v)) n += countSuffixed(x);
  return n;
};

// 块内传送带/升降机/管道一律升到最高档：Mk6 带子 1200/min、Mk6 升降机、Mk2 管道 600/min。
// 现成模板是按它自己的配方流量建的（几乎全是 Mk1 60/min），换成高流量配方块内会堵死。
const upgradedTransport = (cls) => {
  const m = /^Build_(ConveyorBelt|ConveyorLift)Mk(\d)_C$/.exec(cls);
  if (m) {
    const kind = m[1];
    if (Number(m[2]) >= 6) return null; // 已经是最高档
    return {
      cls: `Build_${kind}Mk6_C`,
      typePath: `/Game/FactoryGame/Buildable/Factory/${kind}Mk6/Build_${kind}Mk6.Build_${kind}Mk6_C`,
      recipe: `/Game/FactoryGame/Recipes/Buildings/Recipe_${kind}Mk6.Recipe_${kind}Mk6_C`,
    };
  }
  if (cls === 'Build_PipelinePump_C') {
    return {
      cls: 'Build_PipelinePumpMk2_C',
      typePath: '/Game/FactoryGame/Buildable/Factory/PipePumpMk2/Build_PipelinePumpMK2.Build_PipelinePumpMk2_C',
      recipe: '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelinePumpMK2.Recipe_PipelinePumpMK2_C',
    };
  }
  if (cls === 'Build_Pipeline_C') {
    return {
      cls: 'Build_PipelineMK2_C',
      typePath: '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C',
      recipe: '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelineMK2.Recipe_PipelineMK2_C',
    };
  }
  return null;
};

const csv = parseFactoriolabCsv(fs.readFileSync(csvFile, 'utf8'));
const { steps, problems } = buildSpec(csv, game);
if (problems.length) {
  console.error(`生产计划有问题：\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

const byItem = new Map(steps.map((s) => [s.item, s]));
const depth = new Map();
const depthOf = (item) => {
  if (depth.has(item)) return depth.get(item);
  const s = byItem.get(item);
  if (!s || s.raw) return 0;
  depth.set(item, 0);
  const d = 1 + Math.max(0, ...s.inputs.map((i) => depthOf(i.item)));
  depth.set(item, d);
  return d;
};
// 采矿/抽水要落在矿脉和液面上，不进蓝图
const plan = steps.filter((s) => !s.raw).sort((a, b) => depthOf(a.item) - depthOf(b.item) || a.item.localeCompare(b.item));

const machineClass = (slug) => game.machines[slug].buildPath.split('.').pop();
// typePath → 净空盒，用来算模板的真实占地（机器原点只是中心，实体比它大）
const clearanceOf = new Map();
for (const m of Object.values(game.machines)) {
  if (m.buildPath && m.clearance) clearanceOf.set(m.buildPath, m.clearance);
}
const cache = new Map();
function loadTemplate(file, slug) {
  const key = `${file}|${slug}`;
  if (cache.has(key)) return cache.get(key);
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) throw new Error(`找不到模板蓝图 ${full}`);
  const cfg = full.replace(/\.sbp$/i, '.sbpcfg');
  const bp = Parser.ParseBlueprintFiles(
    path.basename(full, '.sbp'),
    toAB(fs.readFileSync(full)),
    toAB(fs.readFileSync(cfg)),
    { throwErrors: true },
  );
  const cls = machineClass(slug);
  const actors = bp.objects.filter((o) => o.transform);
  const count = actors.filter((o) => (o.typePath ?? '').endsWith(`.${cls}`)).length;
  // 包围盒：带子按样条点算（否则长带子被算短），机器按净空盒算（否则相邻块会压在一起）
  const xs = [];
  const ys = [];
  // 净空盒是机器的局部坐标，必须按机器自身朝向转成世界轴对齐盒：
  // 直接取 max 半径会把长边算到短边上（22×10 的精炼厂被当成 22×22，块间凭空多 12 m）
  const rotXY = (q, x, y) => {
    if (!q) return { x, y };
    const ix = q.w * x - q.z * y;
    const iy = q.w * y + q.z * x;
    const iz = q.x * y - q.y * x;
    const iw = -q.x * x - q.y * y;
    return {
      x: ix * q.w - iw * q.x - iy * q.z + iz * q.y,
      y: iy * q.w - iw * q.y + ix * q.z - iz * q.x,
    };
  };
  for (const o of bp.objects) {
    const t = o.transform?.translation;
    if (!t) continue;
    const pts = o.properties?.mSplineData?.values;
    if (pts?.length) {
      for (const v of pts) {
        const l = v.properties.Location.value;
        xs.push(t.x + l.x);
        ys.push(t.y + l.y);
      }
      continue;
    }
    const c = clearanceOf.get(o.typePath);
    // 地基原点也在中心、边长 800，会探出机器包围盒 400
    const isFloor = (o.typePath ?? '').includes('/Foundation/');
    if (c) {
      for (const cx of [c.min.x * 100, c.max.x * 100]) {
        for (const cy of [c.min.y * 100, c.max.y * 100]) {
          const r = rotXY(o.transform.rotation, cx, cy);
          xs.push(t.x + r.x);
          ys.push(t.y + r.y);
        }
      }
    } else {
      const h = isFloor ? 400 : 100;
      xs.push(t.x - h, t.x + h);
      ys.push(t.y - h, t.y + h);
    }
  }
  const floorObjs = bp.objects.filter((o) => o.transform && (o.typePath ?? '').includes('/Foundation/'));
  const hasFloor = floorObjs.length > 0;
  // 模板自带地基的是在世界里的地基上搭的：最低一层平台顶面比"机器站立平面"高 1 m，
  // 地砖中心也落在 800k 而不是我们的 800k+400。整块按最低平台顶面归零，落位时再挪到格点上。
  const floorZ0 = hasFloor ? Math.min(...floorObjs.map((o) => o.transform.translation.z)) : 0;
  const zShift = hasFloor ? -(floorZ0 + 50) : 0;
  // 最低那层地砖中心：对齐后和层地板同位置，铺地板时要跳过（否则两块砖叠在一起）
  const groundTiles = floorObjs
    .filter((o) => Math.abs(o.transform.translation.z - floorZ0) < 1)
    .map((o) => o.transform.translation);
  // 模板自己的机器可能站在抬高平台上（粒子加速站就是 +7 m），层高必须按"机器顶"算，不能按模板原点
  const topZ = Math.max(
    0,
    ...bp.objects
      .filter((o) => o.transform && (o.typePath ?? '').endsWith(`.${cls}`))
      .map((o) => o.transform.translation.z + zShift + (clearanceOf.get(o.typePath)?.footprint?.h ?? 12) * 100),
  );
  const tpl = {
    file,
    objects: bp.objects,
    count,
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
    hasFloor,
    zShift,
    groundTiles,
    topZ,
  };
  if (!count) throw new Error(`${file} 里没有 ${cls}`);
  cache.set(key, tpl);
  return tpl;
}

// 每种机器按"块内台数"贪心：优先用刚好装得下的最大块；余数比所有模板都小时，
// 余下几台按 schema 单独摆，不搬整块——搬整块会多出吃不满的机器（用户要求移除）。
const blocks = [];
const skipped = [];
const skippedItems = new Set();
const broken = [];
const settings = [];
const capped = []; // 块内总线吃不下大模板的工段（250% 时钟下每台流量更高）
// 写进去的时钟与碎片，回读时逐个核对（250% 少一片碎片，游戏就会把时钟压回 100%）
const expectedClocks = new Map();
const expectedShards = new Map();
// 每工段的机器按摆放顺序领时钟：前 N-1 台 250%，最后一台是吃余数的那台
const clockCursor = new Map();
const clocksFor = (step, n) => {
  const at = clockCursor.get(step.item) ?? 0;
  clockCursor.set(step.item, at + n);
  const all = step.clocks ?? [step.clock];
  return Array.from({ length: n }, (_, i) => all[at + i] ?? step.tailClock ?? step.clock);
};
// 核电站可烧三种燃料棒，蓝图里没有"燃料"字段，只能靠机器燃料仓里放哪根棒来区分。
// 路径来自真实蓝图 / 游戏 Manifest（`一站式核电蓝图.sbp` 里两种、菲克索姆取自 Manifest）。
const NUCLEAR_FUELS = [
  { slug: 'uranium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/NuclearFuelRod/Desc_NuclearFuelRod.Desc_NuclearFuelRod_C' },
  { slug: 'plutonium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/PlutoniumFuelRods/Desc_PlutoniumFuelRod.Desc_PlutoniumFuelRod_C' },
  { slug: 'ficsonium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/FicsoniumFuelRod/Desc_FicsoniumFuelRod.Desc_FicsoniumFuelRod_C' },
];
// 块内一条带子/一根管子要搬多少：块里每台都按 250% 跑，模板块越大块内总线越吃紧。
// Mk6 带子 1200/min、Mk2 管道 600/min；超过就必须换更小的块，否则块内先堵死。
// 13 种流体 slug 都是游戏固定 ID，配方里的键名就是它们。
const FLUIDS = new Set([
  'water',
  'crude-oil',
  'heavy-oil-residue',
  'polymer-resin',
  'fuel',
  'liquid-turbofuel',
  'liquid-biofuel',
  'sulfuric-acid',
  'nitric-acid',
  'alumina-solution',
  'nitrogen-gas',
  'rocket-fuel',
  'dark-matter-residue',
]);
const CAP_SOLID = 1200;
const CAP_FLUID = 600;
const maxMachinesPerBlock = (step) => {
  const rec = game.recipes[step.recipe];
  const sum = step.clocks.reduce((a, c) => a + c, 0);
  const top = Math.max(...step.clocks);
  let n = Infinity;
  for (const [item, perCraft] of [...Object.entries(rec.in), ...Object.entries(rec.out)]) {
    const per = (perCraft * (step.rate / rec.out[step.item]) * top) / sum; // 一台满速时的流量
    if (per > 0) n = Math.min(n, Math.floor((FLUIDS.has(item) ? CAP_FLUID : CAP_SOLID) / per));
  }
  return n;
};

for (const step of plan) {
  const files = TEMPLATES[step.machine];
  let left = step.count;
  // 核电站靠"预装哪种燃料棒"区分烧什么：没有配方字段可写，只能按燃料均分成几块
  if (step.machine === 'nuclear-power-plant') {
    const base = Math.floor(step.count / NUCLEAR_FUELS.length);
    NUCLEAR_FUELS.forEach((fuel, i) => {
      const n = base + (i < step.count % NUCLEAR_FUELS.length ? 1 : 0);
      if (n) blocks.push({ step, plain: true, n, fuel: fuel.path });
    });
    continue;
  }
  if (!files) {
    // 既没有现成蓝图、schema 里也没有样本：这一块做不出来，跳过并报出来
    if (!schema.machines[game.machines[step.machine].buildPath]) {
      skipped.push(`${step.item}（${step.machine} ×${step.count}）`);
      skippedItems.add(step.item);
      continue;
    }
    blocks.push({ step, plain: true, n: step.count });
    continue;
  }
  const cap = maxMachinesPerBlock(step);
  const all = files.map((f) => loadTemplate(f, step.machine));
  const tpls = all.filter((t) => t.count <= cap).sort((a, b) => b.count - a.count);
  if (cap < Math.max(...all.map((t) => t.count))) capped.push(`${step.item} 每块最多 ${cap} 台`);
  while (left > 0) {
    const pick = tpls.find((t) => t.count <= left);
    if (!pick) {
      blocks.push({ step, plain: true, n: left });
      break;
    }
    blocks.push({ step, tpl: pick });
    left -= pick.count;
  }
}

const nuclear = blocks.filter((b) => b.fuel);
if (capped.length) console.log(`块内限流（250% 下每台流量更高，只能用更小的块）：${capped.join('、')}`);
if (nuclear.length) {
  const name = (p) => p.split('/').pop().replace(/^Desc_/, '').split('.')[0];
  console.log(`核电站按燃料分组：${nuclear.map((b) => `${name(b.fuel)}×${b.n}`).join(' ')}（每台燃料仓预装 1 根）`);
}

// 每工段摆出来的台数必须等于计划台数（不允许整块超配留下空转机器）
const placed = new Map();
for (const b of blocks) placed.set(b.step.item, (placed.get(b.step.item) ?? 0) + (b.plain ? b.n : b.tpl.count));
for (const s of plan) {
  if (skippedItems.has(s.item)) continue;
  const n = placed.get(s.item) ?? 0;
  if (n !== s.count) settings.push(`${s.item} 摆出 ${n} 台 ≠ 计划 ${s.count} 台`);
}

// ---- 尺寸 ----
const CAP = Number(argOf('bus', '1200'));
const SEG = 800; // 同一产品超载时隔 1 个地基另起一段
const RING = 800; // 裸机台四周至少留 1 块地基（用户要求：核电站周围必须有一圈）
// 发电机没有可选配方，只写时钟
const NO_RECIPE = new Set(['nuclear-power-plant']);
const clearance = (slug) => {
  const c = clearanceOf.get(game.machines[slug].buildPath);
  return {
    hx: Math.max(Math.abs(c?.min.x ?? 4), Math.abs(c?.max.x ?? 4)) * 100,
    hy: Math.max(Math.abs(c?.min.y ?? 4), Math.abs(c?.max.y ?? 4)) * 100,
    h: (c?.footprint?.h ?? 12) * 100,
  };
};
// 裸机台（没有现成蓝图可搬）：按净空盒排格子，机器之间、机器与块边各留一圈地基
const plainGrid = (b) => {
  const { hx, hy } = clearance(b.step.machine);
  b.cellW = 2 * (hx + RING);
  b.cellD = 2 * (hy + RING);
  b.hx = hx;
  b.hy = hy;
  return { cellW: b.cellW, cellD: b.cellD };
};
// 精炼厂 B 的对外接口在东西两侧、伸出块外 3 m（西进口 x=-300、东出口 x=700）：
// 按 10 m 节距横排时，前一块的出口和后一块的进口正好重合（带子 z=2100、管道 z=2375），
// 玩家/后续布线一根管子一根带子就能直接接起来。所以这块**不转 90°、不加 pad**。
const KEEP_REFINERY = '6 精炼厂 B.sbp';
const REFINERY_PITCH = 1000;
// 模板块整块转 90°（块内机器从沿 Y 竖排变成沿 X 横排），所以长宽互换后再算格子
const sizeOf = (b) => {
  if (b.plain) {
    const g = plainGrid(b);
    b.w = b.n * g.cellW + 2 * pad;
    b.d = g.cellD + 2 * pad;
  } else if (b.tpl.file === KEEP_REFINERY) {
    b.w = REFINERY_PITCH;
    b.d = b.tpl.maxY - b.tpl.minY;
  } else {
    b.w = b.tpl.maxY - b.tpl.minY + 2 * pad;
    b.d = b.tpl.maxX - b.tpl.minX + 2 * pad;
  }
  return { w: b.w, d: b.d };
};

// ---- 行：一个产品一行，块横排；同产品的机器紧挨着摆（不留间隔），
// 只有本段里某样物料累计超过一根带子（1200）/ 一根管子（600）才隔 1 个地基另起一段 ----
function layoutRow(row) {
  const total = row.step.count || 1;
  // 本块要搬的每样物料流量：按本块台数占工段的比例摊
  const flowsOf = (b) => {
    const n = b.plain ? b.n : b.tpl.count;
    const s = n / total;
    return [...row.step.inputs, ...row.step.outputs].map((io) => [io.item, io.rate * s]);
  };
  let x = 0;
  let d = 0;
  let seg = new Map();
  let prev = null;
  for (const b of row.blocks) {
    const flows = flowsOf(b);
    const over = flows.some(([item, rate]) => (seg.get(item) ?? 0) + rate > (FLUIDS.has(item) ? CAP_FLUID : CAP));
    if (seg.size && over) {
      x += SEG;
      seg = new Map();
      prev = null;
    }
    // 同产品的机器贴机器：块自己的 pad 是给地基留的，两块贴上去地基重叠，机器净距就等于 bseg
    // 精炼厂 B 的 b.w 本身就是 10 m 节距（含接口伸出的部分），不能再减 pad / 加 bseg
    const tight = b.tpl?.file === KEEP_REFINERY;
    if (prev && !tight) x -= 2 * pad;
    // 自带地基的块（粒子加速站、激发态光子物质）：机器间距要凑成 8 m 的整数倍，
    // 否则一排里每块的地砖落点差 100/200/300，平台和层地板永远对不齐
    if (b.tpl?.hasFloor) {
      const adv = Math.ceil((b.w + bseg - 2 * pad) / 800) * 800 + 2 * pad - bseg;
      b.w = adv;
    }
    b.rowX = x;
    x += b.w + (tight ? 0 : bseg);
    for (const [item, rate] of flows) seg.set(item, (seg.get(item) ?? 0) + rate);
    d = Math.max(d, b.d);
    prev = b;
  }
  row.w = Math.max(0, x - (row.blocks.at(-1)?.tpl?.file === KEEP_REFINERY ? 0 : bseg));
  row.d = d;
  return row;
}
function sizeRows(list) {
  const rows = [];
  for (const b of list) {
    let row = rows.length ? rows[rows.length - 1] : null;
    if (!row || row.step !== b.step) rows.push((row = { step: b.step, blocks: [] }));
    row.blocks.push(b);
  }
  return rows.map(layoutRow);
}
// 一行比宽度上限还宽就拆成几条子行（同一产品的块仍在同一层，只是折返摆）
function wrapRows(rows, maxW) {
  if (!Number.isFinite(maxW)) return rows;
  const out = [];
  for (const row of rows) {
    let cur = null;
    for (const b of row.blocks) {
      if (!cur || cur.w + b.w > maxW) out.push((cur = layoutRow({ step: row.step, blocks: [b] })));
      else cur.blocks.push(b), layoutRow(cur);
    }
  }
  return out;
}
// 一层里把行横着拼：拼不下就换一条带（shelf）；不限宽就一行一条带（= 老的平面布局）
// 不同产品之间留 1 个地基（gap）当进出料通道
function shelfPack(rows, maxW) {
  const shelves = [];
  for (const row of rows) {
    const s = shelves[shelves.length - 1];
    if (Number.isFinite(maxW) && s && s.w + gap + row.w <= maxW) {
      s.rows.push(row);
      s.w += gap + row.w;
      s.d = Math.max(s.d, row.d);
    } else {
      shelves.push({ rows: [row], w: row.w, d: row.d });
    }
  }
  return {
    shelves,
    w: Math.max(0, ...shelves.map((s) => s.w)),
    d: shelves.reduce((n, s) => n + s.d, 0) + Math.max(0, shelves.length - 1) * gap,
  };
}
const isGenerator = (step) => /Generator/.test(game.machines[step.machine].buildPath);
// 从地图上抽出来的液体：水（抽水机）、原油（油井）、氮气（资源井）。
// 这几样越低越省泵，碰它们的工段必须压在最底层。
const MAP_FLUIDS = new Set(['water', 'crude-oil', 'nitrogen-gas']);
// 0 = 碰地图液体（含发电机，要接水）→ 最底层；1 = 只碰中间液体（燃料、残渣、酸…）→ 紧贴底层，泵少；
// 2 = 纯固体 → 往上叠
// 只看输入：副产出来的水/酸不算"要往上抽"，否则铝屑、非裂变铀会被误丢到最底层。
const tierOf = (step) => {
  const ins = step.inputs.map((x) => x.item);
  if (isGenerator(step) || ins.some((i) => MAP_FLUIDS.has(i))) return 0;
  if (ins.some((i) => FLUIDS.has(i))) return 1;
  return 2;
};
// 液体用量越大的越往下：一根 Mk2 管只走 600/min，抽水量大的工段沉底才省泵（用户要求）
const liquidLoad = (step, onlyMap) =>
  step.inputs.reduce((n, i) => n + (FLUIDS.has(i.item) && (!onlyMap || MAP_FLUIDS.has(i.item)) ? i.rate : 0), 0);
// 层 0/1 是固定的（液体按"离地远近"分两档）：同一档排不下就再叠一层，仍在同一档；
// 纯固体按依赖顺序就近叠：优先塞进"上游所在的层"，塞不下就换一层，都塞不下才新开一层。
function planLayers(rows, limit) {
  // 链序：行本来就按依赖深度排好了，按这个顺序一层层填，
  // 填不下才开下一层 —— 于是每层的产品都严格晚于上一层的产品。
  if (chainMode) {
    const out = [];
    for (const row of rows) {
      const last = out.at(-1);
      if (last) {
        const pack = shelfPack([...last.rows, row], limit);
        if (pack.d <= limit) {
          last.rows.push(row);
          last.pack = pack;
          continue;
        }
      }
      out.push({ rows: [row], pack: shelfPack([row], limit), tier: 2 });
    }
    return out;
  }
  const tiers = [[], [], []];
  for (const r of rows) tiers[tierOf(r.step)].push(r);
  // 用量大的先摆 → 落在最低的那层
  tiers[0].sort((a, b) => liquidLoad(b.step, true) - liquidLoad(a.step, true));
  tiers[1].sort((a, b) => liquidLoad(b.step, false) - liquidLoad(a.step, false));
  const layers = [];
  const layerOf = new Map();
  const put = (row, tier, votes) => {
    const of = layers
      .map((l, i) => i)
      .filter((i) => layers[i].tier === tier);
    // 液体两档严格从最底那层往上填（用量大的先摆，塞不下才升层）；
    // 纯固体反过来：优先塞进上游所在 / 已经更满的层，省层数。
    const order =
      tier < 2 ? of : of.sort((a, b) => (votes?.get(b) ?? 0) - (votes?.get(a) ?? 0) || layers[a].pack.d - layers[b].pack.d);
    for (const i of order) {
      const pack = shelfPack([...layers[i].rows, row], limit);
      if (pack.d <= limit) {
        layers[i].rows.push(row);
        layers[i].pack = pack;
        return i;
      }
    }
    layers.push({ rows: [row], pack: shelfPack([row], limit), tier });
    return layers.length - 1;
  };
  for (const row of tiers[0]) layerOf.set(row.step.item, put(row, 0));
  for (const row of tiers[1]) layerOf.set(row.step.item, put(row, 1));
  for (const row of tiers[2]) {
    const votes = new Map();
    for (const io of row.step.inputs) {
      const l = layerOf.get(io.item);
      if (l !== undefined && layers[l].tier === 2) votes.set(l, (votes.get(l) ?? 0) + 1);
    }
    layerOf.set(row.step.item, put(row, 2, votes));
  }
  return layers;
}
// 层高 = 该层最高机器（或模板里最高的升降机）+ 4 m 余量，向上取整到 8 m
function layerTop(layer) {
  let top = 0;
  for (const row of layer.rows) {
    top = Math.max(top, clearance(row.step.machine).h);
    for (const b of row.blocks) if (b.tpl) top = Math.max(top, b.tpl.topZ);
  }
  return top;
}

function emit(partName, chunk) {
for (const b of chunk) if (b.w === undefined) sizeOf(b);
const rows = sizeRows(chunk);
const widest = Math.max(...rows.map((r) => r.w));
const tallest = Math.max(...rows.map((r) => r.d));
// 一层的宽度上限。传了 --size 就按它；否则逐档试：L 越小越方正，但层数越多。
// 取「max(长,宽) + 总高/2」最小的那档——高度算半价（用户要求：长宽尽量小，高度不限）。
const minLimit = Math.max(...chunk.map((b) => Math.max(b.w, b.d)));
const startL = minLimit;
const candidates = [];
if (flatMode) candidates.push(Infinity);
else if (sizeArg) candidates.push(Math.max(sizeArg, minLimit, tallest));
else for (let L = startL; L <= widest; L += 800) candidates.push(L);
// 最宽的一块本身就比整行宽（单块深 > 宽）：一档都试不出来，直接按行宽
if (!candidates.length) candidates.push(widest);
let pickL = candidates[0];
let best = null;
for (const L of candidates) {
  const ls = flatMode ? [{ rows, pack: shelfPack(rows, Infinity), tier: 0 }] : planLayers(wrapRows(rows, L), L);
  const w = Math.max(...ls.map((l) => l.pack.w));
  const d = Math.max(...ls.map((l) => l.pack.d));
  const h = ls.reduce((n, l) => n + Math.ceil((layerTop(l) + 400) / 800) * 800, 0);
  const score = Math.max(w, d) + h / 2;
  if (!best || score < best.score) best = { score, w, d, h }, (pickL = L);
}
if (sizeArg && sizeArg < minLimit) {
  console.warn(`--size ${sizeArg / 100} m 放不下最宽的一块（${minLimit / 100} m），按 ${minLimit / 100} m 算`);
}
const layers = flatMode
  ? [{ rows, pack: shelfPack(rows, Infinity), tier: 0 }]
  : planLayers(wrapRows(rows, pickL), pickL);

const entries = [];
let zTop = 0;
for (const [li, layer] of layers.entries()) {
  layer.base = zTop;
  layer.top = layerTop(layer);
  layer.h = Math.ceil((layer.top + 400) / 800) * 800;
  zTop += layer.h;
  let y = 0;
  for (const [si, shelf] of layer.pack.shelves.entries()) {
    let x = 0;
    // 背对背双排：奇数带整排转 180°，让它的进料侧（不翻时朝 +Y）翻成朝 -Y，
    // 和上面那条不翻的带夹住中间的 corridor —— 两排进料口都朝走廊，出料口都朝外。
    const flip = skeleton || si % 2 === 1;
    for (const [ri, row] of shelf.rows.entries()) {
      if (ri) x += gap; // 不同产品之间留 1 个地基
      for (const b of row.blocks) {
        // 精炼厂 B 的块尺寸就是净尺寸（b.w = 10 m 节距、b.d = 24 m），不再加 pad
        const tight = b.tpl?.file === KEEP_REFINERY;
        const bx = x + (tight ? 0 : pad) + (b.rowX ?? 0);
        const by = y + (tight ? 0 : pad);
        const base = layer.base;
        let entry;
        if (b.plain) {
          // 没有现成蓝图：按 schema 直接摆机台（同样不接任何东西），四周铺一圈地基
          const objs = [];
          const cs = clocksFor(b.step, b.n);
          const boxes = [];
          for (let i = 0; i < b.n; i++) {
            const cx = bx + pad + b.cellW / 2 + i * b.cellW;
            const cy = by + pad + b.cellD / 2;
            const m = buildMachine(schema, game, {
              slug: b.step.machine,
              recipe: NO_RECIPE.has(b.step.machine) ? null : b.step.recipe,
              clock: cs[i],
              fuel: b.fuel,
              position: { x: cx, y: cy, z: base },
              // 裸机默认进料口朝 -Y；模板经 90° 后进料朝 +Y。统一成「不翻=进料 +Y」，
              // 否则同一排里裸机和模板背对背，走廊一侧一半口朝外。
              yaw: flip ? 0 : 180,
              serial: serial(),
            });
            expectedClocks.set(m.instanceName, cs[i]);
            expectedShards.set(m.instanceName, m.shards);
            boxes.push({ x: cx, y: cy, hx: b.hx, hy: b.hy });
            objs.push(...m.objects);
          }
          entry = { step: b.step, objects: objs, clocks: cs, boxes, layer: li, shelf: si, base, bounds: { minX: bx, minY: by, maxX: bx + b.w, maxY: by + b.d } };
        } else {
          const t = b.tpl;
          // 精炼厂 B 不转 90°：块内机器沿 Y 竖着，块按 10 m 节距沿 X 横排，
          // 相邻块的东出口 (x=700) 与西进口 (x=-300) 正好重合，管道/带子能直接接起来。
          const keep = t.file === KEEP_REFINERY;
          // 整块绕自身中心顺时针转 90°：模板里的机器是沿 Y 竖排的（冶炼器x5 是 11×26），
          // 转完变成沿 X 横排，同产品的机器才能横着摆成一行。带子样条是 actor 的局部坐标，
          // 跟着 transform.rotation 一起转，端点仍然咬在机器口上。
          const cx = (t.minX + t.maxX) / 2;
          const cy = (t.minY + t.maxY) / 2;
          const turn = keep
            ? (p) => ({ x: p.x, y: p.y })
            : (p) => {
                const q = { x: cx - (p.y - cy), y: cy + (p.x - cx) };
                // flip = 再绕块中心转 180°，让这一排的进料口朝向双排中间的走廊
                return flip ? { x: 2 * cx - q.x, y: 2 * cy - q.y } : q;
              };
          const S = Math.SQRT1_2;
          const turnQ = keep
            ? (q) => q
            : (q) => {
                // 世界旋转 = q90 * q（绕 Z 轴 +90°），再归一化
                const x = S * q.x - S * q.y;
                const y = S * q.y + S * q.x;
                const z = S * q.z + S * q.w;
                const w = S * q.w - S * q.z;
                const len = Math.hypot(x, y, z, w) || 1;
                const out = { x: x / len, y: y / len, z: z / len, w: w / len };
                // 再叠 180°：q180 ⊗ q = (−qy, qx, qw, −qz)
                return flip ? { x: -out.y, y: out.x, z: out.w, w: -out.z } : out;
              };
          let dx = keep ? bx - t.minX : flip ? bx - (cx + t.minY - cy) : bx - (cx + cy - t.maxY);
          let dy = keep ? by - t.minY : flip ? by - (cy - t.maxX + cx) : by - (cy + t.minX - cx);
          // 自带地基的模板：整块再挪一下，让它的地砖落到层地板的格点（800k+400）上。
          // 同产品的块宽在 layoutRow 里按 800 取整过，所以一排里每块的偏移量相同，不会互相错开。
          let sx = 0;
          let sy = 0;
          if (t.hasFloor) {
            const p0 = turn(t.groundTiles[0]);
            sx = 400 - ((((p0.x + dx) % 800) + 800) % 800);
            sy = 400 - ((((p0.y + dy) % 800) + 800) % 800);
            dx += sx;
            dy += sy;
          }
          const ownTiles = t.hasFloor
            ? t.groundTiles.map((g) => {
                const p = turn(g);
                return `${Math.round(p.x + dx)},${Math.round(p.y + dy)}`;
              })
            : [];
          const map = new Map();
          const upgrades = new Map();
          // 实例名分两段：实体本身（Build_X_C_123）和它的组件（…InventoryPotential / …Input0）。
          // 组件必须挂在改名后的实体名下，否则引用指不到（游戏里表现为组件丢失）。
          for (const o of t.objects) {
            const rest = o.instanceName.slice(PREFIX.length);
            const base2 = rest.split('.')[0];
            if (base2 !== rest || map.has(base2)) continue; // 组件等父实体改完再拼
            const cls = base2.replace(/_\d+$/, '');
            const up = upgradedTransport(cls);
            const newBase = `${up ? up.cls : cls}_${serial()}`;
            if (up) upgrades.set(`${PREFIX}${newBase}`, up);
            map.set(base2, newBase);
          }
          const newName = (old) => {
            const rest = old.slice(PREFIX.length);
            const dot = rest.indexOf('.');
            const b2 = dot < 0 ? rest : rest.slice(0, dot);
            return PREFIX + (map.get(b2) ?? b2) + (dot < 0 ? '' : rest.slice(dot));
          };
          const rewrite = (v) => {
            if (typeof v === 'string') {
              if (!v.startsWith(PREFIX)) return v;
              // 只换实例名那一段，组件后缀（.PowerConnection / .powerInfo / 端口名）必须留着
              const head = v.slice(PREFIX.length).split('.')[0];
              const renamed = map.get(head);
              return renamed ? PREFIX + renamed + v.slice(PREFIX.length + head.length) : v;
            }
            if (Array.isArray(v)) return v.map(rewrite);
            if (v && typeof v === 'object') {
              for (const k of Object.keys(v)) v[k] = rewrite(v[k]);
              return v;
            }
            return v;
          };
          // 模板存的是旧版背包条目（legacyItemStateActor），按新版序列化会崩；统一转成新版空状态
          const normalizeItemState = (v) => {
            if (!v || typeof v !== 'object') return;
            if (v.itemReference && v.legacyItemStateActor !== undefined) {
              v.itemState = { hasValidStruct: false };
              delete v.legacyItemStateActor;
            }
            for (const x of Object.values(v)) normalizeItemState(x);
          };
          const objs = t.objects.map((o) => {
            const c = structuredClone(o);
            normalizeItemState(c.properties);
            normalizeItemState(c.specialProperties);
            c.instanceName = newName(o.instanceName);
            if (c.parentEntityName) c.parentEntityName = newName(c.parentEntityName);
            rewrite(c);
            // 类名换档：typePath 与建造配方都得改，否则还是按 Mk1 生成
            const up = upgrades.get(c.instanceName);
            if (up) {
              c.typePath = up.typePath;
              const r = c.properties?.mBuiltWithRecipe?.value;
              if (r) r.pathName = up.recipe;
            }
            // 引用后缀（.PowerConnection/.Input0…）必须原样保留：丢了会连到错组件，游戏直接崩
            if (countSuffixed(c) !== countSuffixed(o)) broken.push(`${t.file} 的 ${o.instanceName.split('.').pop()} 引用后缀丢失`);
            if (c.transform) {
              const p = turn(c.transform.translation);
              c.transform.translation.x = p.x + dx;
              c.transform.translation.y = p.y + dy;
              c.transform.translation.z += base + t.zShift;
              if (c.transform.rotation) c.transform.rotation = turnQ(c.transform.rotation);
            }
            return c;
          });
          // 块内机器统一写成本工段的配方与时钟（老模板里根本没存这两项，必须补进去）。
          // 时钟按摆放顺序领：前 N-1 台 250%，吃不满的那台排在最后（块从左到右摆，块内按 x 排）。
          const rec = game.recipes[b.step.recipe];
          const machines = objs
            .filter((o) => o.transform && (o.typePath ?? '').endsWith(`.${machineClass(b.step.machine)}`))
            .sort((a, b2) => a.transform.translation.x - b2.transform.translation.x);
          const cs = clocksFor(b.step, machines.length);
          machines.forEach((o, i) => {
            ensureProperty(schema, o, 'mCurrentRecipe', { levelName: '', pathName: rec.path });
            if (o.properties.mCurrentRecipe.value.pathName !== rec.path) settings.push(`${b.step.item} 配方没写进去`);
            expectedClocks.set(o.instanceName, cs[i]);
            expectedShards.set(o.instanceName, applyClock(schema, objs, o, cs[i]));
          });
          entry = { step: b.step, objects: objs, clocks: cs, layer: li, shelf: si, base, bounds: { minX: bx + sx, minY: by + sy, maxX: bx + b.w + sx, maxY: by + b.d + sy }, tpl: t, ownTiles };
        }
        entries.push(entry);
      }
      x += row.w; // 同一行里块紧挨着；行与行在 shelf 里横向紧贴
    }
    y += shelf.d + (flip ? gap : corridor);
    layer.depth = y - gap;
  }
  layer.width = Math.max(...layer.pack.shelves.map((s) => s.w), 0);
}

// 块内自带的管子按**介质**上色（照化工管道色标，同一种液体/气体全图同色）。
// 管网连到机器的哪个管口就决定了它走什么：输入网对配方的流体输入、输出网对流体输出；
// 同向只有一种流体时 100% 确定，两种以上按端口序号（PipeInputFactory → 0、…1 → 1）对配方顺序。
// 配方对不上的网（模板给固体配方建的备用管网）= 空管，刷中性灰，免得被当成某种介质。
{
  const NEUTRAL = [0.55, 0.55, 0.58];
  const guessed = new Set();
  const pipesOf = (e) => e.objects.filter((o) => /^Build_Pipeline(MK2)?_C$/.test((o.typePath ?? '').split('.').pop() ?? ''));
  let painted = 0;
  let empty = 0;
  for (const e of entries) {
    if (!pipesOf(e).length) continue;
    const fluidIn = e.step.inputs.filter((i) => FLUIDS.has(i.item)).map((i) => i.item);
    const fluidOut = e.step.outputs.filter((i) => FLUIDS.has(i.item)).map((i) => i.item);
    const byName = new Map(e.objects.map((o) => [o.instanceName, o]));
    // 一根管子的两个管口可能分属两张网：先定色（有介质的网优先），再每根只刷一次
    const want = new Map();
    for (const net of pipeNets(e.objects)) {
      let rgb = NEUTRAL;
      if (net.dir !== 'either') {
        const list = net.dir === 'out' ? fluidOut : fluidIn;
        if (list.length) {
          if (list.length > 1) guessed.add(`${e.step.item}（${net.dir} ${list.join('/')}）`);
          rgb = FLUID_RGB[list.length === 1 ? list[0] : list[net.index]] ?? NEUTRAL;
        }
      }
      for (const c of net.comps) {
        const o = byName.get(c.parentEntityName);
        if (!/^Build_Pipeline(MK2)?_C$/.test((o?.typePath ?? '').split('.').pop() ?? '')) continue;
        const prev = want.get(o.instanceName);
        if (!prev || prev === NEUTRAL) want.set(o.instanceName, rgb);
      }
    }
    for (const [nm, rgb] of want) {
      paintPipe(byName.get(nm), rgb);
      painted++;
      if (rgb === NEUTRAL) empty++;
    }
  }
  console.log(`管道上色 ${painted} 根（其中空管 ${empty} 根刷中性灰）`);
  if (guessed.size) console.log(`多流体块按端口序号配色（顺序按配方猜）：${[...guessed].join('、')}`);
}

// 调试：把每块的位置/层/进出料倒出来，供布局与连线分析用
if (process.argv.includes('--dump')) {
  fs.mkdirSync('tmp', { recursive: true });
  fs.writeFileSync(
    `tmp/layout-${partName}.json`,
    JSON.stringify(
      entries.map((e) => ({
        item: e.step.item,
        machine: e.step.machine,
        tpl: e.tpl?.file ?? null,
        layer: e.layer,
        shelf: e.shelf,
        base: e.base,
        bounds: e.bounds,
        clocks: e.clocks,
        inputs: e.step.inputs,
        outputs: e.step.outputs,
        ports: Object.fromEntries(
          Object.entries(collectPorts(e)).map(([k, v]) => [
            k,
            v.map((p) => ({
              name: p.name,
              host: p.host?.instanceName?.split('.').pop(),
              pos: { x: Math.round(p.pos.x), y: Math.round(p.pos.y), z: Math.round(p.pos.z) },
              facing: p.facing,
            })),
          ]),
        ),
      })),
      null,
      1,
    ),
  );
}

const bounds = {
  minX: Math.min(...entries.map((e) => e.bounds.minX)),
  minY: Math.min(...entries.map((e) => e.bounds.minY)),
  maxX: Math.max(...entries.map((e) => e.bounds.maxX)),
  maxY: Math.max(...entries.map((e) => e.bounds.maxY)),
};

// ---- 布线：每条 shelf 外侧立一排 Mk3 电线杆，块内每台机器各拉一根线，杆与杆串成一张网。
// 用户要求"块与块之间不连料"，电是例外：不接电整条线开不起来。杆落在行外侧的
// 8 m 走廊里（最后一条 shelf 外侧多占 3 m），走廊同时留给玩家走管。
const powerOn = !process.argv.includes('--no-power');
const power = (() => {
  const out = { poles: [], wires: [], problems: [], stats: { poles: 0, wires: 0 } };
  if (!powerOn) return out;
  const MACHINE_CLASSES = new Set(Object.values(game.machines).map((m) => m.buildPath.split('.').pop()));
  // 每层单独成网：跨层拉线要 48 m，超过一根 Mk3 的引线长度，中间会插出悬空的杆
  const perLayer = layers.map(() => ({ machines: [], placements: [] }));
  for (const e of entries) {
    // 一个实体 + 它的组件（.PowerConnection / .InventoryPotential…）归成一组
    const byHead = new Map();
    for (const o of e.objects) {
      const head = o.instanceName.slice(PREFIX.length).split('.')[0];
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(o);
    }
    for (const objects of byHead.values()) {
      const ent = objects.find((o) => !o.instanceName.slice(PREFIX.length).includes('.'));
      if (!ent?.transform) continue;
      // 只要带电源接口、而且还没接过线的实体：机器、模板里的泵、模板自带的备用杆都算。
      // 模板内部已经接好线的（冶炼器x5 自带杆和线）跳过，否则一个接口会挂两根线。
      const comps = objects.filter((o) => /\.(PowerInput|PowerConnection)$/.test(o.instanceName));
      if (!comps.length) continue;
      if (comps.some((c) => (c.properties?.mWires?.values ?? []).length)) continue;
      const t = ent.transform.translation;
      const known = MACHINE_CLASSES.has((ent.typePath ?? '').split('.').pop());
      const c = known ? clearance(e.step.machine) : { hx: 100, hy: 100 };
      perLayer[e.layer].machines.push({ objects, slug: e.step.machine });
      perLayer[e.layer].placements.push({
        aabb: { minX: t.x - c.hx, minY: t.y - c.hy, maxX: t.x + c.hx, maxY: t.y + c.hy },
        layer: e.layer,
        row: e.shelf,
        baseZ: e.base,
      });
    }
  }
  for (const { machines, placements } of perLayer) {
    if (!machines.length) continue;
    const p = addPower(schema, { machines, placements, bounds, aisle: 600, serial });
    out.poles.push(...p.poles);
    out.wires.push(...p.wires);
    out.problems.push(...p.problems);
    out.stats.poles += p.stats.poles;
    out.stats.wires += p.stats.wires;
  }
  return out;
})();
if (power.problems.length) {
  console.error(`接线有问题：\n  ${power.problems.slice(0, 10).join('\n  ')}`);
  process.exit(1);
}
// 杆在最外侧那排会伸出内容一圈，蓝图包围盒跟着长出去
if (power.poles.length) {
  const poleMaxY = Math.max(...power.poles.map((p) => p.objects[0].transform.translation.y + 200));
  bounds.maxY = Math.max(bounds.maxY, Math.ceil(poleMaxY / 800) * 800);
}

// ---- 地板：每层铺一整块（走廊、标牌、电线杆、走线都落在地基上）。
// 自带地板的模板块跳过那一片，免得两层地砖叠在同一个位置。
const layerRect = layers.map(() => null);
const merge = (a, b) => (a ? { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) } : { ...b });
for (const e of entries) layerRect[e.layer] = merge(layerRect[e.layer], e.bounds);
// 电线杆站在行末走廊里，最外侧那排会探出内容一圈
const layerOfZ = (z) => layers.findIndex((l) => Math.abs(l.base - z) < 1e-6);
for (const pole of power.poles) {
  const t = pole.objects[0].transform.translation;
  const li = layerOfZ(t.z);
  if (li < 0) continue;
  layerRect[li] = merge(layerRect[li], { minX: t.x - 250, minY: t.y - 250, maxX: t.x + 250, maxY: t.y + 250 });
}
// ---- 骨架模式：最南侧（-Y）多留 2 个地基当多层总线通道（万能工厂规则）
// 同层模式：南北各留 16 m 当布线走廊，线沿走廊一摞架子摞上去（照「学习 蓝图 02」的风格）
if (skeleton || sameLayerOnly || chainMode) for (const r of layerRect) if (r) r.minY -= 1600;
if (sameLayerOnly || chainMode) for (const r of layerRect) if (r) r.maxY += 1600;
// ---- 块间物流：同层固体先布线（走线用走廊空格，节点用分流/合流器）
const transportOn = !process.argv.includes('--no-transport') && !skeleton;
// 裸机台四周那一圈地基是硬要求：竖管不能从那里穿下去
const rings = entries.flatMap((e) =>
  (e.boxes ?? []).map((b) => ({
    layer: e.layer,
    minX: b.x - b.hx - RING,
    minY: b.y - b.hy - RING,
    maxX: b.x + b.hx + RING,
    maxY: b.y + b.hy + RING,
  })),
);
const transport = transportOn
  ? addTransport(schema, game, { entries, layers, layerRect, poles: power.poles, rings, serial, crossLayer: !sameLayerOnly })
  : { belts: [], nodes: [], pipes: [], lifts: [], passthroughs: [], holes: [], problems: [], stats: { links: 0, belts: 0, splitters: 0, mergers: 0, length: 0 } };
if (transport.problems.length) {
  console.warn(`连线提示（${transport.problems.length} 条）：`);
  for (const p of transport.problems.slice(0, process.env.VERBOSE ? Infinity : 12)) console.warn(`  ${p}`);
}

const floorTiles = new Map();
// 模板自带的那层地砖按层记：它们已经对齐到格点上，层地板只要跳过这几格
const ownFloor = layers.map((_, li) => new Set(entries.filter((e) => e.layer === li).flatMap((e) => e.ownTiles ?? [])));
for (const [li, rect] of layerRect.entries()) {
  if (!rect) continue;
  const f = addFloor(schema, { bounds: rect, base: layers[li].base, serial });
  for (const tile of f.tiles) {
    const p = tile.objects[0].transform.translation;
    if (ownFloor[li].has(`${Math.round(p.x)},${Math.round(p.y)}`)) continue;
    // 竖管要穿楼板：把这一块地砖留空当穿孔用
    if ((transport.holes ?? []).some((h) => h.layer === li && Math.abs(p.x - h.x) < 400 && Math.abs(p.y - h.y) < 400)) continue;
    floorTiles.set(`${p.x},${p.y},${p.z}`, tile);
  }
}
// ---- 输入指示牌：每块前面（-Y 边）立一块，写"输入物料 ×用量"
const frontName = (item) => ITEM_ZH[item] ?? game.recipes[item]?.name ?? item;
const signs = entries.map((e) => {
  const share = e.clocks.reduce((a, c) => a + c, 0) / (e.step.clocks.reduce((a, c) => a + c, 0) || 1);
  const lines = e.step.inputs
    .map((i) => `${frontName(i.item)} 每分钟 ${Math.round(i.rate * share)}`)
    .join('\n');
  const b = e.bounds;
  return addSign(SIGN, {
    position: { x: (b.minX + b.maxX) / 2, y: b.minY + 60, z: e.base },
    name: `输入 ${frontName(e.step.item)}`,
    label: lines,
    serial: serial(),
  });
});
// 接口墙：每根对外管线立一块牌，写"输入/输出 物料 流量"
for (const it of transport.interface ?? []) {
  const item = game.recipes[it.item]?.name ?? it.item;
  signs.push(
    addSign(SIGN, {
      position: { x: it.pos.x, y: it.pos.y - 150, z: it.pos.z },
      name: `${it.dir === 'in' ? '输入' : '输出'} ${item}`,
      label: `${Math.round(it.flow)}/分钟`,
      serial: serial(),
    }),
  );
}
const floors = [...floorTiles.values()];
const boundsAll = [
  { minX: bounds.minX, minY: bounds.minY, maxX: bounds.maxX, maxY: bounds.maxY },
  ...floors.map((f) => {
    const p = f.objects[0].transform.translation;
    return { minX: p.x - 400, minY: p.y - 400, maxX: p.x + 400, maxY: p.y + 400 };
  }),
];
const outBounds = boundsAll.reduce((a, b) => merge(a, b));
bounds.minX = outBounds.minX;
bounds.minY = outBounds.minY;
bounds.maxX = outBounds.maxX;
bounds.maxY = outBounds.maxY;
const allEntries = [...entries, ...power.poles, ...power.wires, ...signs, ...floors, ...transport.nodes, ...transport.belts, ...(transport.lifts ?? []), ...(transport.passthroughs ?? []), ...(transport.pipes ?? [])];

const blueprint = assemble(schema, game, allEntries, { bounds, z: Math.ceil(zTop / 800) + 1 });
// 模板自带的管子有超长切线 / 贴脸双节点（渲染成回环或尖角 = 看着断管），统一修一遍
const pipeTangentFixes = repairPipeSplines(blueprint.objects);
const { sbp, cfg } = write(blueprint);
fs.mkdirSync('tmp/gen', { recursive: true });
const out = `tmp/gen/${partName}.sbp`;
fs.writeFileSync(out, sbp);
fs.writeFileSync(out.replace(/\.sbp$/, '.sbpcfg'), cfg);

// ---- 自检 ----
const back = Parser.ParseBlueprintFiles(partName, toAB(sbp), toAB(cfg), { throwErrors: true });
const backNames = new Set(back.objects.map((o) => o.instanceName));
const refs = new Set();
const collect = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith(PREFIX)) refs.add(v.pathName);
  for (const x of Object.values(v)) collect(x);
};
for (const o of back.objects) {
  collect(o.properties);
  collect(o.specialProperties);
}
const dangling = [...refs].filter((r) => !backNames.has(PREFIX + r.slice(PREFIX.length).split('.')[0]));
// 引用必须落在真实存在的组件上（只对上实例名不够：少了 .PowerConnection 之类会崩游戏）
const compNames = new Set(
  back.objects.map((o) => o.instanceName).filter((n) => n.slice(PREFIX.length).includes('.')),
);
const badRefs = [...refs].filter((r) => {
  const head = r.slice(PREFIX.length).split('.')[0];
  // 带组件后缀的引用必须命中真实组件（只对上实例名不够：少了 .PowerConnection 会崩游戏）
  if (r.length === PREFIX.length + head.length) return false;
  return !compNames.has(r);
});
const dup = back.objects.length - backNames.size;
const bad = [];
// 同一层内块不许压占（不同层各占各的高度，投影重叠没关系）
for (let i = 0; i < entries.length; i++) {
  for (let j = i + 1; j < entries.length; j++) {
    const a = entries[i];
    const b = entries[j];
    if (a.base !== b.base) continue;
    // 同产品的块故意贴在一起（地基重叠 2×pad、机器面相贴），不算压占
    if (a.step.item === b.step.item) continue;
    // 贴边不算压占（块宽带小数，边界会差 1e-13 cm）
    const ox = Math.min(a.bounds.maxX, b.bounds.maxX) - Math.max(a.bounds.minX, b.bounds.minX);
    const oy = Math.min(a.bounds.maxY, b.bounds.maxY) - Math.max(a.bounds.minY, b.bounds.minY);
    if (ox > 1 && oy > 1) {
      bad.push(`分块 ${i}（${a.step.item}）与 ${j}（${b.step.item}）在第 ${a.layer} 层压占`);
    }
  }
}
// 同一产品允许折返成几条子行、占相邻的两层（宽度上限压出来的），但必须同属一档（下面的分层检查兜住）
// 时钟与碎片回读核对：250% 少一片碎片，游戏就会把时钟压回 100%
const backMap = new Map(back.objects.map((o) => [o.instanceName, o]));
for (const [nm, want] of expectedClocks) {
  const o = backMap.get(nm);
  if (!o) continue; // 丢失由对象数 / 悬空引用检查兜住
  const got = o.properties.mPendingPotential?.value;
  if (Math.abs((got ?? -1) - want) > 1e-5) settings.push(`${nm.split('.').pop()} 时钟回读 ${got} ≠ ${want}`);
  const inv = backMap.get(o.properties.mInventoryPotential?.value?.pathName);
  const shards = (inv?.properties.mInventoryStacks?.values ?? []).reduce(
    (n, v) => n + (v.properties?.NumItems?.value || 0),
    0,
  );
  if (shards !== expectedShards.get(nm)) settings.push(`${nm.split('.').pop()} 碎片 ${shards} ≠ ${expectedShards.get(nm)}`);
}
// 块内总线：这一块的机器都按本块时钟跑，一条带子/管子要搬的量不许超过 Mk6 / Mk2
for (const e of entries) {
  if (!e.tpl) continue;
  const total = e.step.clocks.reduce((a, c) => a + c, 0);
  const share = e.clocks.reduce((a, c) => a + c, 0) / total;
  for (const io of [...e.step.inputs, ...e.step.outputs]) {
    const flow = io.rate * share;
    const limit = FLUIDS.has(io.item) ? CAP_FLUID : CAP_SOLID;
    if (flow > limit + 1e-6) bad.push(`${e.step.item} 块内 ${io.item} 要 ${flow.toFixed(0)}/min > ${limit}`);
  }
}
// 裸机台必须整台站在地板上，而且四周各留一圈地基（用户要求：核电周围一圈地基）
const tileAt = (x, y, base) => floorTiles.has(`${x},${y},${base - 50}`);
for (const e of entries) {
  for (const box of e.boxes ?? []) {
    for (let gx = Math.floor((box.x - box.hx - RING) / 800); gx * 800 < box.x + box.hx + RING; gx++) {
      for (let gy = Math.floor((box.y - box.hy - RING) / 800); gy * 800 < box.y + box.hy + RING; gy++) {
        if (!tileAt(gx * 800 + 400, gy * 800 + 400, e.base)) {
          bad.push(`${e.step.item} 的机器在 (${Math.round(box.x)} , ${Math.round(box.y)}) 缺地基（要 ${RING / 100} m 一圈）`);
          gx = Infinity;
          break;
        }
      }
    }
  }
}
// 液体分层：碰地图液体的必须在最底层，只碰中间液体的在第二层，纯固体再往上
// 链序模式换成检查链路：上一层的产品深度必须全部 ≤ 下一层，不许倒挂
if (!flatMode) {
  if (chainMode) {
    const maxDepth = (l) => Math.max(...l.rows.map((r) => depthOf(r.step.item)));
    for (let i = 1; i < layers.length; i++) {
      if (maxDepth(layers[i - 1]) > Math.min(...layers[i].rows.map((r) => depthOf(r.step.item)))) {
        bad.push(`第 ${i} 层有产品比第 ${i - 1} 层更靠上游（链路顺序断了）`);
      }
    }
  } else {
    for (const e of entries) {
      if (layers.at(e.layer).tier !== tierOf(e.step)) bad.push(`${e.step.item} 放错层（应在第 ${tierOf(e.step)} 档）`);
    }
  }
}
for (let i = 1; i < layers.length; i++) {
  if (layers[i].base - (layers[i - 1].base + layers[i - 1].top) < 400) {
    bad.push(`第 ${i} 层离第 ${i - 1} 层太近（层高 ${layers[i - 1].h / 100} m）`);
  }
}
if (back.objects.length !== blueprint.objects.length) bad.push(`对象数 ${back.objects.length} ≠ ${blueprint.objects.length}`);
if (dup) bad.push(`实例名重复 ${dup} 个`);
if (dangling.length) bad.push(`悬空引用 ${dangling.length} 个（${dangling.slice(0, 2).join(' , ')}）`);
if (badRefs.length) bad.push(`引用了不存在的组件 ${badRefs.length} 个（${badRefs.slice(0, 2).join(' , ')}）`);
if (broken.length) bad.push(`引用后缀丢失 ${broken.length} 处（${broken.slice(0, 2).join(' , ')}）`);
if (settings.length) bad.push(`配方/时钟/台数不符 ${settings.length} 处（${settings.slice(0, 2).join(' , ')}）`);
// 块内不许留低档带子/管道/泵：高流量工段会卡在 60/min
// 只查块模板自带的（块间物流的升降机按实际流量选级，小流量用 Mk1 是正常的）
const blockNames = new Set(entries.flatMap((e) => e.objects.map((o) => o.instanceName)));
const weak = back.objects.filter((o) => {
  if (!blockNames.has(o.instanceName)) return false;
  const cls = (o.typePath ?? '').split('.').pop();
  return /^Build_ConveyorBeltMk[1-5]_C$/.test(cls) || /^Build_ConveyorLiftMk[1-5]_C$/.test(cls) || cls === 'Build_Pipeline_C' || cls === 'Build_PipelinePump_C';
});
if (weak.length) bad.push(`块内还有 ${weak.length} 个低档带子/升降机/管道/泵`);

const sizeM = (cm) => Math.round(cm / 100);
console.log(
  `${partName}: ${[...new Set(chunk.map((b) => b.step.item))].length} 个产品 / ${chunk.length} 块 / ${layers.length} 层 → ` +
    `${sizeM(bounds.maxX - bounds.minX)}×${sizeM(bounds.maxY - bounds.minY)}×${sizeM(zTop)} m（每层宽上限 ${sizeM(pickL)} m）`,
);
// 每层要吃多少液体：按块在本层拿到的时钟份额算（折返成多行的产品只算一次）
const layerLiquids = layers.map(() => new Map());
for (const e of entries) {
  const total = e.step.clocks.reduce((a, c) => a + c, 0) || 1;
  const share = e.clocks.reduce((a, c) => a + c, 0) / total;
  for (const io of e.step.inputs) {
    if (!FLUIDS.has(io.item)) continue;
    const m = layerLiquids[e.layer];
    m.set(io.item, (m.get(io.item) ?? 0) + io.rate * share);
  }
}
for (const [i, layer] of layers.entries()) {
  const items = layer.rows.map((r) => r.step.item);
  const tier = chainMode
    ? `链路深度 ${Math.min(...layer.rows.map((r) => depthOf(r.step.item)))}–${Math.max(...layer.rows.map((r) => depthOf(r.step.item)))}`
    : (['地图液体+发电机', '中间液体', '纯固体'][layer.tier] ?? '');
  const used = layer.rows.reduce((n, r) => n + r.blocks.reduce((m, b) => m + b.w * b.d, 0), 0);
  const util = layer.width && layer.depth ? Math.round((used / (layer.width * layer.depth)) * 100) : 0;
  const liq = layerLiquids[i];
  const liqTotal = [...liq.values()].reduce((a, b) => a + b, 0);
  // 每行接了几个口：进口/出口各算一次，没接的块单独列出来（同层阶段本来就不全）
  const rowWire = layer.rows.map((r) => {
    const bs = entries.filter((e) => e.layer === i && e.step.item === r.step.item);
    const inN = bs.filter((e) => transport.wiredIn?.has(e.idx)).length;
    const outN = bs.filter((e) => transport.wiredOut?.has(e.idx)).length;
    return `${r.step.item} 进${inN}/${bs.length} 出${outN}/${bs.length}`;
  });
  const liqText = liqTotal
    ? ` / 液体 ${Math.round(liqTotal)}/min（${[...liq].map(([k, v]) => `${k} ${Math.round(v)}`).join(' ')}），Mk2 管 ${Math.ceil(liqTotal / CAP_FLUID)} 根`
    : '';
  console.log(
    `  第 ${i} 层 z=${sizeM(layer.base)}..${sizeM(layer.base + layer.h)} m（层高 ${sizeM(layer.h)}）/ ${tier} / ` +
      `${layer.rows.length} 行 / 占地 ${sizeM(layer.width)}×${sizeM(layer.depth)} m / 块利用率 ${util}% / ${items.join(' ')}${liqText}`,
  );
  console.log(`    行内接线：${rowWire.join(' | ')}`);
}
console.log(
  `模板 ${cache.size} 种 / 对象 ${back.objects.length} / 地板 ${floors.length} 块 / 电线杆 ${power.stats.poles} 根 / 电线 ${power.stats.wires} 根 / ` +
    `传送带 ${transport.stats.belts} 根（${Math.round(transport.stats.length / 100)} m）/ 分流器 ${transport.stats.splitters} / 合流器 ${transport.stats.mergers} / 同层链接 ${transport.stats.links} / ` +
    `管道 ${transport.stats.pipes ?? 0} 根（${Math.round((transport.stats.pipeLength ?? 0) / 100)} m，对外开口 ${transport.stats.pipeOpen ?? 0}）/ 液体链接 ${transport.stats.fluidLinks ?? 0} / ` +
    `升降机 ${(transport.lifts ?? []).length} 台（跨层 ${transport.stats.crossLayer ?? 0} 条）/ 穿楼板 ${(transport.holes ?? []).length} 处 / 管道切线修正 ${pipeTangentFixes} 处`,
);
if (sameLayerOnly) {
  const lanes = Object.entries(transport.stats.lanes ?? {}).map(([k, v]) => `${k}档×${v}`);
  console.log(`只布同层：车道用量 ${lanes.join(' ') || '无'}（跨层固体 ${transport.stats.noRiser ?? 0} 条、跨层液体 ${transport.stats.noRiserFluid ?? 0} 条本阶段不接）`);
}
if (skipped.length) console.warn(`跳过 ${skipped.length} 个工段（没有可用样本）：\n  ${skipped.join('\n  ')}`);
if (bad.length) {
  console.error(`自检失败：\n  ${bad.slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log(`对象 ${back.objects.length} → ${out}`);
console.log('回读自检通过');
}

// 按行的足迹面积切分图（一行不拆开，否则"同产品同一层同一行"就不成立）
function splitRows(rows, n) {
  if (n <= 1) return [rows];
  const foot = (r) => (r.w + gap) * (r.d + gap);
  const target = rows.reduce((sum, r) => sum + foot(r), 0) / n;
  const groups = Array.from({ length: n }, () => []);
  let gi = 0;
  let acc = 0;
  for (const r of rows) {
    while (gi < n - 1 && acc >= target * (gi + 1) && groups[gi].length) gi++;
    groups[gi].push(r);
    acc += foot(r);
  }
  return groups.filter((g) => g.length);
}

for (const b of blocks) sizeOf(b);
const allRows = sizeRows(blocks);
const parts = Number(argOf('parts', '1'));
for (const [i, group] of splitRows(allRows, parts).entries()) {
  emit(parts > 1 ? `${name}-${i + 1}` : name, group.flatMap((r) => r.blocks));
}