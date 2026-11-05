// 平面大蓝图：一个产品一个分块，分块之间**不连**任何东西（传送带/管道/电线都不接）。
//
// 分块直接复用游戏里已有的小蓝图（冶炼器x5、构造器x3、组装器x3…），整块搬进来：
// 改名（实例名全局唯一）+ 平移，块内自带的东西原样保留；模板里没铺地板的块补一层地板。
// 块的顺序 = 配方依赖顺序（上游在前）。布局按产品分行：一个产品一行，行内块横排、块间不留间隔；
// 本段累计产出超过带子/管道上限（默认 1200/min）时才隔 1 个地基另起一段，但仍在同一行。
// 模板块整体转 90°，让块内机器沿 X 横排（原始模板是沿 Y 竖排）。
// 用法: node scripts/gen-flat.mjs <CSV路径> [--name flat] [--gap 12] [--bus 1200] [--parts N] [--dir 蓝图目录]
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';
import { parseFactoriolabCsv } from '../src/lib/csv.js';
import { buildSpec } from '../src/lib/spec.js';
import { buildMachine, assemble, write, ensureProperty } from '../src/lib/blueprint.js';
import { addFloor } from '../src/lib/foundation.js';

const argOf = (name, fallback = null) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};

const csvFile = process.argv[2];
if (!csvFile) {
  console.error('用法: node scripts/gen-flat.mjs <CSV路径> [--name flat] [--width 400] [--gap 12] [--dir 蓝图目录]');
  process.exit(1);
}
const name = argOf('name', 'flat');
const gap = Math.round(Number(argOf('gap', '12')) * 100);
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
  refinery: ['6 精炼厂 x3.sbp', '6 精炼厂.sbp'],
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
    const hx = c ? Math.max(Math.abs(c.min.x), Math.abs(c.max.x)) * 100 : isFloor ? 400 : 100;
    const hy = c ? Math.max(Math.abs(c.min.y), Math.abs(c.max.y)) * 100 : isFloor ? 400 : 100;
    xs.push(t.x - hx, t.x + hx);
    ys.push(t.y - hy, t.y + hy);
  }
  const hasFloor = bp.objects.some((o) => (o.typePath ?? '').includes('/Foundation/'));
  const tpl = {
    file,
    objects: bp.objects,
    count,
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
    hasFloor,
    maxZ: Math.max(...bp.objects.filter((o) => o.transform).map((o) => o.transform.translation.z)),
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
// 核电站可烧三种燃料棒，蓝图里没有"燃料"字段，只能靠机器燃料仓里放哪根棒来区分。
// 路径来自真实蓝图 / 游戏 Manifest（`一站式核电蓝图.sbp` 里两种、菲克索姆取自 Manifest）。
const NUCLEAR_FUELS = [
  { slug: 'uranium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/NuclearFuelRod/Desc_NuclearFuelRod.Desc_NuclearFuelRod_C' },
  { slug: 'plutonium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/PlutoniumFuelRods/Desc_PlutoniumFuelRod.Desc_PlutoniumFuelRod_C' },
  { slug: 'ficsonium-fuel-rod', path: '/Game/FactoryGame/Resource/Parts/FicsoniumFuelRod/Desc_FicsoniumFuelRod.Desc_FicsoniumFuelRod_C' },
];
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
  const tpls = files.map((f) => loadTemplate(f, step.machine)).sort((a, b) => b.count - a.count);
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

// ---- 摆放：按依赖顺序一行一行排 ----
const pad = 300; // 块四周预留（带子样条可能略微探出包围盒）
// 发电机没有可选配方，只写时钟
const NO_RECIPE = new Set(['nuclear-power-plant']);
// 裸机台（没有现成蓝图可搬）：按机器净空盒排格子，核电 36×42 m 这种大件也不会互相压住
const plainGrid = (b) => {
  const clr = clearanceOf.get(game.machines[b.step.machine].buildPath);
  const step = Math.round(Math.max(clr?.footprint?.w ?? 3, clr?.footprint?.d ?? 3) * 100) + 400;
  // 同产品排一行：裸机台也横排（核电 17 台一行），不再按方阵堆叠
  return { cols: b.n, step, w: b.n * step, d: step };
};
// 模板块整块转 90°（块内机器从沿 Y 竖排变成沿 X 横排），所以长宽互换后再算格子
const sizeOf = (b) =>
  b.plain
    ? plainGrid(b)
    : { w: b.tpl.maxY - b.tpl.minY + 2 * pad, d: b.tpl.maxX - b.tpl.minX + 2 * pad };

// 按足迹面积把分块切成 N 组（保持依赖顺序，尽量均分）
function splitGroups(list, n) {
  if (n <= 1) return [list];
  const foot = (b) => {
    const s = sizeOf(b);
    return (s.w + gap) * (s.d + gap);
  };
  const target = list.reduce((n2, b) => n2 + foot(b), 0) / n;
  const groups = Array.from({ length: n }, () => []);
  let gi = 0;
  let acc = 0;
  for (const b of list) {
    while (gi < n - 1 && acc >= target * (gi + 1) && groups[gi].length) gi++;
    groups[gi].push(b);
    acc += foot(b);
  }
  return groups.filter((g) => g.length);
}

function emit(partName, chunk) {
const entries = [];
// 一个产品一行：同工段的块在同一行紧挨着横排（无间隔）；
// 只有本段累计产出超过带子/管道承载上限时才隔 1 个地基（800）另起一段——仍在同一行。
const CAP = Number(argOf('bus', '1200'));
const SEG = 800;
let cursorX = 0;
let cursorY = 0;
let rowDepth = 0;
let segRate = 0;
let prevItem = null;
for (const b of chunk) {
  const { w, d } = sizeOf(b);
  const n = b.plain ? b.n : b.tpl.count;
  const perMachine = b.step.count ? b.step.rate / b.step.count : 0;
  if (b.step.item !== prevItem) {
    // 换产品 → 换行
    if (prevItem !== null) cursorY += rowDepth + gap;
    cursorX = 0;
    rowDepth = 0;
    segRate = 0;
    prevItem = b.step.item;
  } else if (segRate > 0 && segRate + n * perMachine > CAP) {
    // 同一产品但这一段吃不下 → 隔 2 个地基继续，不换行
    cursorX += SEG;
    segRate = 0;
  }
  const bx = cursorX + pad;
  const by = cursorY + pad;
  if (b.plain) {
    // 没有现成蓝图：按 schema 直接摆机台（同样不接任何东西）
    const g = plainGrid(b);
    const objs = [];
    for (let i = 0; i < b.n; i++) {
      const m = buildMachine(schema, game, {
        slug: b.step.machine,
        recipe: NO_RECIPE.has(b.step.machine) ? null : b.step.recipe,
        clock: b.step.clock,
        fuel: b.fuel,
        position: { x: bx + (i % g.cols) * g.step, y: by + Math.floor(i / g.cols) * g.step, z: 0 },
        serial: serial(),
      });
      objs.push(...m.objects);
    }
    entries.push({ step: b.step, objects: objs, bounds: { minX: bx, minY: by, maxX: bx + w, maxY: by + d } });
  } else {
    const t = b.tpl;
    // 整块绕自身中心顺时针转 90°：模板里的机器是沿 Y 竖排的（冶炼器x5 是 11×26），
    // 转完变成沿 X 横排，同产品的机器才能横着摆成一行。带子样条是 actor 的局部坐标，
    // 跟着 transform.rotation 一起转，端点仍然咬在机器口上。
    const cx = (t.minX + t.maxX) / 2;
    const cy = (t.minY + t.maxY) / 2;
    const turn = (p) => ({ x: cx - (p.y - cy), y: cy + (p.x - cx) });
    const S = Math.SQRT1_2;
    const turnQ = (q) => {
      // 世界旋转 = q90 * q（绕 Z 轴 +90°），再归一化
      const x = S * q.x - S * q.y;
      const y = S * q.y + S * q.x;
      const z = S * q.z + S * q.w;
      const w = S * q.w - S * q.z;
      const len = Math.hypot(x, y, z, w) || 1;
      return { x: x / len, y: y / len, z: z / len, w: w / len };
    };
    const dx = bx - (cx + cy - t.maxY);
    const dy = by - (cy + t.minX - cx);
    const map = new Map();
    const upgrades = new Map();
    for (const o of t.objects) {
      const old = o.instanceName;
      const cls = old.slice(old.lastIndexOf('.') + 1).replace(/_\d+$/, '');
      const up = upgradedTransport(cls);
      if (up) upgrades.set(old, up);
      map.set(old, `${PREFIX}${up ? up.cls : cls}_${serial()}`);
    }
    const rewrite = (v) => {
      if (typeof v === 'string') {
        if (!v.startsWith(PREFIX)) return v;
        // 只换实例名那一段，组件后缀（.PowerConnection / .powerInfo / 端口名）必须留着
        const head = v.slice(PREFIX.length).split('.')[0];
        const renamed = map.get(PREFIX + head);
        return renamed ? renamed + v.slice(PREFIX.length + head.length) : v;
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
      c.instanceName = map.get(o.instanceName);
      if (c.parentEntityName) c.parentEntityName = map.get(c.parentEntityName) ?? c.parentEntityName;
      rewrite(c);
      // 类名换档：typePath 与建造配方都得改，否则还是按 Mk1 生成
      const up = upgrades.get(o.instanceName);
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
        if (c.transform.rotation) c.transform.rotation = turnQ(c.transform.rotation);
      }
      return c;
    });
    // 块内机器统一写成本工段的配方与时钟（老模板里根本没存这两项，必须补进去）
    const rec = game.recipes[b.step.recipe];
    for (const o of objs) {
      if (!o.transform || !(o.typePath ?? '').endsWith(`.${machineClass(b.step.machine)}`)) continue;
      ensureProperty(schema, o, 'mCurrentRecipe', { levelName: '', pathName: rec.path });
      ensureProperty(schema, o, 'mPendingPotential', b.step.clock);
      if (o.properties.mCurrentRecipe.value.pathName !== rec.path) settings.push(`${b.step.item} 配方没写进去`);
      if (o.properties.mPendingPotential.value !== b.step.clock) settings.push(`${b.step.item} 时钟没写进去`);
    }
    entries.push({ step: b.step, objects: objs, bounds: { minX: bx, minY: by, maxX: bx + w, maxY: by + d }, tpl: t });
  }
  cursorX += w;   // 同产品的块紧挨着：中间不留间隔
  segRate += n * perMachine;
  rowDepth = Math.max(rowDepth, d);
}

const bounds = {
  minX: Math.min(...entries.map((e) => e.bounds.minX)),
  minY: Math.min(...entries.map((e) => e.bounds.minY)),
  maxX: Math.max(...entries.map((e) => e.bounds.maxX)),
  maxY: Math.max(...entries.map((e) => e.bounds.maxY)),
};

// 模板自己没铺地板的块补一层（有地板的块保持原样，免得盖两层）
const floors = [];
for (const e of entries) {
  if (e.tpl?.hasFloor) continue;
  floors.push(addFloor(schema, { bounds: e.bounds, base: 0, serial }));
}
const allEntries = [...entries, ...floors.flatMap((f) => f.tiles)];

const maxZ = Math.max(0, ...entries.flatMap((e) => e.objects.filter((o) => o.transform).map((o) => o.transform.translation.z)));
const blueprint = assemble(schema, game, allEntries, { bounds, z: Math.ceil(maxZ / 800) + 1 });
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
const compNames = new Set();
for (const o of back.objects) for (const c of o.components ?? []) compNames.add(c.pathName);
const badRefs = [...refs].filter((r) => {
  const head = r.slice(PREFIX.length).split('.')[0];
  // 带组件后缀的引用必须命中真实组件（只对上实例名不够：少了 .PowerConnection 会崩游戏）
  if (r.length === PREFIX.length + head.length) return false;
  return !compNames.has(r);
});
const dup = back.objects.length - backNames.size;
const bad = [];
// 块之间不许压占（摆放按包围盒排，这里验证一遍）
for (let i = 0; i < entries.length; i++) {
  for (let j = i + 1; j < entries.length; j++) {
    const a = entries[i].bounds;
    const b = entries[j].bounds;
    if (a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY) {
      bad.push(`分块 ${i}（${entries[i].step.item}）与 ${j}（${entries[j].step.item}）压占`);
    }
  }
}
// 同一产品的机器必须落在同一行
const rowOf = new Map();
for (const e of entries) {
  const y = e.bounds.minY;
  const prev = rowOf.get(e.step.item);
  if (prev !== undefined && prev !== y) bad.push(`${e.step.item} 的机器没排在同一行`);
  rowOf.set(e.step.item, y);
}
if (back.objects.length !== blueprint.objects.length) bad.push(`对象数 ${back.objects.length} ≠ ${blueprint.objects.length}`);
if (dup) bad.push(`实例名重复 ${dup} 个`);
if (dangling.length) bad.push(`悬空引用 ${dangling.length} 个（${dangling.slice(0, 2).join(' , ')}）`);
if (badRefs.length) bad.push(`引用了不存在的组件 ${badRefs.length} 个（${badRefs.slice(0, 2).join(' , ')}）`);
if (broken.length) bad.push(`引用后缀丢失 ${broken.length} 处（${broken.slice(0, 2).join(' , ')}）`);
if (settings.length) bad.push(`配方/时钟/台数不符 ${settings.length} 处（${settings.slice(0, 2).join(' , ')}）`);
// 块内不许留低档带子/管道/泵：高流量工段会卡在 60/min
const weak = back.objects.filter((o) => {
  const cls = (o.typePath ?? '').split('.').pop();
  return /^Build_ConveyorBeltMk[1-5]_C$/.test(cls) || /^Build_ConveyorLiftMk[1-5]_C$/.test(cls) || cls === 'Build_Pipeline_C' || cls === 'Build_PipelinePump_C';
});
if (weak.length) bad.push(`块内还有 ${weak.length} 个低档带子/升降机/管道/泵`);

console.log(`${partName}: ${rowOf.size} 行（每产品一行） / ${chunk.length} 块 → ${Math.round((bounds.maxX - bounds.minX + 2 * gap) / 100)}×${Math.round((bounds.maxY - bounds.minY + 2 * gap) / 100)} m`);
console.log(`  工段: ${[...new Set(chunk.map((b) => b.step.item))].join(' ')}`);
console.log(`模板 ${cache.size} 种 / 对象 ${back.objects.length} / 地板 ${floors.reduce((n, f) => n + f.tiles.length, 0)} 块`);
if (skipped.length) console.warn(`跳过 ${skipped.length} 个工段（没有可用样本）：\n  ${skipped.join('\n  ')}`);
if (bad.length) {
  console.error(`自检失败：\n  ${bad.join('\n  ')}`);
  process.exit(1);
}
console.log(`对象 ${back.objects.length} → ${out}`);
console.log('回读自检通过');
}

const parts = Number(argOf('parts', '1'));
for (const [i, chunk] of splitGroups(blocks, parts).entries()) {
  emit(parts > 1 ? `${name}-${i + 1}` : name, chunk);
}
