// 构建期：从真实蓝图里抽出"每类机器 = 实体 + 组件 + 属性 schema"，产出 src/data/schema.json。
// 生成器运行时不依赖模板蓝图，只依赖这份 schema（ZZ3 证明手写属性节点没用，ZZ7 证明深拷贝节点可用）。
// 用法: node scripts/extract-schema.mjs "<蓝图目录>"   （默认 %LOCALAPPDATA% 下的蓝图目录）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser, SaveCustomVersion } = createRequire(import.meta.url)(
  '@etothepii/satisfactory-file-parser',
);
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

// 解析器对存档版本有两处硬开关：43 起库存槽从 legacyItemStateActor 换成 itemState，
// 53 起属性标签换成"完整类型名"格式。蓝图头版本必须与所取样本落在同一侧，否则写回时同一字段的节点形态对不上。
const MIN_V = SaveCustomVersion.RefactoredInventoryItemState;
const MAX_V = SaveCustomVersion.SerializeDataPackageVersionAndCustomVersions - 1;

const dir =
  process.argv[2] ??
  path.join(process.env.LOCALAPPDATA, 'FactoryGame', 'Saved', 'SaveGames', 'blueprints');
const sav = process.argv[3]; // 可选：存档，用来取"能量碎片"这种只在存档里出现过的真实节点
const OUT = 'src/data/schema.json';
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));

// 电线杆只抽 Mk3（连接数最多，一根杆能带 8 台以上机器）；Mk1 作为回退。
// 地基地板 8x1（8×8 m、1 m 厚，原点在板中心，所以顶面 = z + 50）。
const POLE_PATHS = [
  '/Game/FactoryGame/Buildable/Factory/PowerPoleMk3/Build_PowerPoleMk3.Build_PowerPoleMk3_C',
  '/Game/FactoryGame/Buildable/Factory/PowerPoleMk1/Build_PowerPoleMk1.Build_PowerPoleMk1_C',
];
const FOUNDATION_PATH =
  '/Game/FactoryGame/Buildable/Building/Foundation/Build_Foundation_8x1_01.Build_Foundation_8x1_01_C';
const WIRE_PATH =
  '/Game/FactoryGame/Buildable/Factory/PowerLine/Build_PowerLine.Build_PowerLine_C';
// 传送带 6 级：样条点与两端连接组件都由生成器重建，样本只提供实体/组件骨架
const BELT_PATHS = Object.values(game.belts).map((b) => b.buildPath);
// 分流/合流器：1 进 3 出 / 3 进 1 出，主干分料用
const SPLITTER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
const MERGER_PATH =
  '/Game/FactoryGame/Buildable/Factory/CA_Merger/Build_ConveyorAttachmentMerger.Build_ConveyorAttachmentMerger_C';

// 垂直传送带升降机：分层蓝图里跨层搬运（两端 ConveyorAny0=进 / ConveyorAny1=出，高度由 mTopTransform 决定）
export const liftPath = (n) =>
  `/Game/FactoryGame/Buildable/Factory/ConveyorLiftMk${n}/Build_ConveyorLiftMk${n}.Build_ConveyorLiftMk${n}_C`;
const LIFT_PATHS = [1, 2, 3, 4, 5, 6].map(liftPath);
// 地板孔：升降机穿层用，盖在地板砖上（真实蓝图的砖还在，孔自己挖洞），上下两段升降机从它的两个口接上
const PASSTHROUGH_PATH =
  '/Game/FactoryGame/Buildable/Factory/FoundationPassthrough/Build_FoundationPassthrough_Lift.Build_FoundationPassthrough_Lift_C';

const wanted = new Set([
  ...Object.values(game.machines).map((m) => m.buildPath),
  ...POLE_PATHS,
  ...BELT_PATHS,
  ...LIFT_PATHS,
  SPLITTER_PATH,
  MERGER_PATH,
  FOUNDATION_PATH,
  PASSTHROUGH_PATH,
  WIRE_PATH,
]);
// 采集点（采矿机/抽水机这类靠地形的机器不做布局，有样本就收，没有不报错）
const byClass = new Map();
const fileTemplates = new Map(); // 文件名 → 该蓝图的 header/config/compression，供最终选 header 用

const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

const files = walk(dir).filter((f) => f.endsWith('.sbp'));
if (!files.length) {
  console.error(`错误: ${dir} 下没有 .sbp`);
  process.exit(1);
}

// 生成器自己写出的蓝图不能当样本（否则 schema 会把自己的取舍当成"实测"）：实例流水号要么是
// 我们编的小整数（扁平图，100000 起接着往下排），要么是 1e8 + 100k（分层图）；
// 真实存档的对象号是约 2.1e9 的随机 uint32，不会全是 100 的倍数。
const isGenerated = (bp) => {
  const roots = bp.objects.filter((o) => o.type === 'SaveEntity');
  if (roots.length < 4) return false;
  return roots.every((o) => {
    const n = Number(o.instanceName?.match(/_(\d+)$/)?.[1]);
    if (!Number.isInteger(n)) return false;
    return n < 1e7 || (n >= 1e8 && n < 1e9 && n % 100 === 0);
  });
};

for (const file of files) {
  const cfg = file.replace(/\.sbp$/i, '.sbpcfg');
  if (!fs.existsSync(cfg)) continue;
  let bp;
  try {
    bp = Parser.ParseBlueprintFiles(
      path.basename(file, '.sbp'),
      toArrayBuffer(fs.readFileSync(file)),
      toArrayBuffer(fs.readFileSync(cfg)),
      { throwErrors: true },
    );
  } catch {
    continue; // 旧版本/损坏的蓝图跳过；schema 只需要一份合格样本
  }
  if (isGenerated(bp)) continue;
  // 同一份蓝图里的机器共用一份 header/config/compression 模板
  if (!fileTemplates.has(path.basename(file))) {
    fileTemplates.set(path.basename(file), {
      version: bp.header.saveVersion,
      header: bp.header,
      config: bp.config,
      compression: bp.compressionInfo,
      objects: bp.objects.length,
    });
  }

  const actors = bp.objects.filter((o) => o.type === 'SaveEntity' && wanted.has(o.typePath));
  for (const actor of actors) {
    const score =
      (actor.properties?.mCurrentRecipe ? 2 : 0) + (actor.properties?.mPendingPotential ? 1 : 0);
    const own = bp.objects.filter((o) => o.parentEntityName === actor.instanceName);
    if (!byClass.has(actor.typePath)) byClass.set(actor.typePath, []);
    byClass
      .get(actor.typePath)
      .push({ score, source: path.basename(file), version: bp.header.saveVersion, actor, components: own });
  }
}

// 只保留能被解析器写回的目标版本（≤ MAX_V）。低于 MIN_V 的旧样本（库存槽是 legacy 形态）
// 不再一概丢弃：转换字段形态后如果能写回，就当作该机器唯一的样本收下（核电只有 v42 样本）。
const incompatible = new Map(); // cls → 有样本但版本超标的版本号集合
for (const [cls, list] of byClass) {
  const ok = list.filter((c) => c.version <= MAX_V);
  if (ok.length) byClass.set(cls, ok);
  else {
    incompatible.set(cls, [...new Set(list.map((c) => c.version))].sort((a, b) => a - b));
    byClass.delete(cls);
  }
}
const coverage = new Map();
for (const [cls, list] of byClass) {
  for (const c of list) coverage.set(c.source, (coverage.get(c.source) ?? new Set()).add(cls));
}
// header 模板取"最大"的合规蓝图：真实工厂动辄数千对象，我们自己生成的测试蓝图很小，
// 按对象数取最大值天然避开"用自己生成的文件当模板"的循环依赖
const headerSource = [...fileTemplates]
  .filter(([, t]) => t.version >= MIN_V && t.version <= MAX_V)
  .sort((a, b) => b[1].objects - a[1].objects)[0]?.[0];
if (!headerSource) {
  console.error(`错误: 没有存档版本 ${MIN_V}–${MAX_V} 的样本蓝图，无法确定 header 模板`);
  process.exit(1);
}
const tpl = fileTemplates.get(headerSource);
const headerTemplate = tpl.header;
const configTemplate = tpl.config;
const compressionTemplate = tpl.compression;
console.log(
  `header 模板 ← ${headerSource}（存档版本 ${tpl.version}，${tpl.objects} 对象，可为 ${coverage.get(headerSource)?.size ?? 0} 类机器提供样本）`,
);
// 库存槽节点的两种历史形态：蓝图文件的 saveVersion 可能与样本蓝图不一致，
// 写入时按目标版本挑字段，所以两种都补齐（否则会以 undefined 崩在 ObjectReference.write）
const normalizeStacks = (v) => {
  if (!v || typeof v !== 'object') return;
  if (v.itemReference && typeof v.itemReference.pathName === 'string') {
    v.itemReference.levelName ??= '';
    v.legacyItemStateActor ??= { levelName: '', pathName: '' };
  }
  for (const x of Object.values(v)) normalizeStacks(x);
};

const machines = {};
const problems = [];
const missing = [];

// 样本必须"能原样写回去"才可用：有些蓝图里的对象带了本解析器写不出的属性
const pickSample = (cls, strip) => {
  const candidates = (byClass.get(cls) ?? []).sort(
    // 优先与 header 模板同存档版本（跨版本蓝图里同名字段的节点形态不同，写回会崩），再按配方/时钟齐全省略
    (a, b) => (b.version === headerTemplate.saveVersion ? 1 : 0) - (a.version === headerTemplate.saveVersion ? 1 : 0) || b.score - a.score,
  );
  for (const c of candidates) {
    const objects = [strip(structuredClone(c.actor)), ...c.components.map((x) => strip(structuredClone(x)))];
    try {
      Parser.WriteBlueprintFiles(
        {
          header: structuredClone(headerTemplate),
          config: structuredClone(configTemplate),
          compressionInfo: structuredClone(compressionTemplate),
          objects,
        },
        () => {},
        () => {},
      );
      return { ...c, objects };
    } catch {
      // 换下一个候选
    }
  }
  return null;
};

// 清掉指向外部/样本残留的东西（涂装、库存、接线），生成时由各自的模块重建
const stripBase = (obj) => {
  const p = obj.properties ?? {};
  delete p.mConnectedComponent;
  delete p.mSnappedPassthroughs;
  // 样本可能带自定义涂装（mCustomizationData.SwatchDesc）→ 删掉，全部用默认色
  delete p.mCustomizationData;
  // 颜色槽从样本带过来五花八门（25/9/5…），统一成默认槽
  if (p.mColorSlot?.value) p.mColorSlot.value.value = 25;
  // 样本里的残留物品（尤其超频机器的能量碎片）必须清空，否则新机器一放下就带库存
  if (p.mInventoryStacks?.values) p.mInventoryStacks.values = [];
  // 接线是样本蓝图里那几根线的引用，不清理会悬空
  if (p.mWires?.values) p.mWires.values = [];
  return obj;
};

for (const [slug, m] of Object.entries(game.machines)) {
  const strip = (obj) => {
    stripBase(obj);
    // 建造来源配方决定拆除返还，必须写成本机器的建造配方而不是样本机器留下的那个
    if (obj.properties?.mBuiltWithRecipe?.value) obj.properties.mBuiltWithRecipe.value.pathName = m.buildRecipe;
    return obj;
  };
  const chosen = pickSample(m.buildPath, strip);
  if (!chosen) {
    const bad = incompatible.get(m.buildPath);
    missing.push(bad ? `${slug}（只有存档版本 ${bad.join('/')} 的样本，与模板不兼容）` : slug);
    continue;
  }
  machines[m.buildPath] = {
    name: m.name,
    buildRecipe: m.buildRecipe,
    objects: chosen.objects,
    source: chosen.source,
  };
  normalizeStacks(machines[m.buildPath].objects);
}

// 电线杆、地基地板、传送带：连接数、引线长度、地板尺寸、带子骨架都由建筑本身决定，实体结构必须照抄样本
const buildings = {};
const BELT_RECIPES = new Map(Object.values(game.belts).map((b) => [b.buildPath, b.buildRecipe]));
for (const p of [...POLE_PATHS, ...BELT_PATHS, ...LIFT_PATHS, SPLITTER_PATH, MERGER_PATH, FOUNDATION_PATH, PASSTHROUGH_PATH]) {
  const beltRecipe = BELT_RECIPES.get(p);
  const strip = (obj) => {
    stripBase(obj);
    // 样条点由生成器按走线重建
    if (obj.properties?.mSplineData?.values) obj.properties.mSplineData.values = [];
    if (beltRecipe && obj.properties?.mBuiltWithRecipe?.value) {
      obj.properties.mBuiltWithRecipe.value.pathName = beltRecipe;
    }
    return obj;
  };
  const chosen = pickSample(p, strip);
  if (!chosen) {
    if (!BELT_PATHS.includes(p)) missing.push(`${p.split('/').pop().split('.')[0]}（没有可写回的样本）`);
    continue;
  }
  buildings[p] = {
    name: p.split('/').pop().split('.')[0].replace(/^Build_/, ''),
    buildRecipe: chosen.actor.properties?.mBuiltWithRecipe?.value?.pathName ?? null,
    objects: chosen.objects,
    source: chosen.source,
  };
  normalizeStacks(buildings[p].objects);
}
// 传送带样条点与"连接组件引用"节点模板：stripBase 会删掉 mConnectedComponent，
// 生成器按这两份模板重建带子两端的连接关系
let splinePoint = null;
let connectionRef = null;
for (const p of BELT_PATHS) {
  for (const c of byClass.get(p) ?? []) {
    splinePoint ??= structuredClone(c.actor.properties?.mSplineData?.values?.[0] ?? null);
    const comp = c.components.find((x) => x.properties?.mConnectedComponent);
    connectionRef ??= structuredClone(comp?.properties.mConnectedComponent ?? null);
    if (splinePoint && connectionRef) break;
  }
  if (splinePoint && connectionRef) break;
}
if (!splinePoint || !connectionRef) missing.push('传送带样条点/连接引用模板');

// 没有样本的传送带等级：各级带子的实体骨架完全相同，只差 typePath 与建造配方，用 Mk3 克隆
const beltSkeletonSource = BELT_PATHS.find((p) => buildings[p]);
for (const p of BELT_PATHS) {
  if (buildings[p]) continue;
  const recipe = BELT_RECIPES.get(p);
  const objects = structuredClone(buildings[beltSkeletonSource].objects);
  objects[0].typePath = p;
  if (objects[0].properties?.mBuiltWithRecipe?.value) {
    objects[0].properties.mBuiltWithRecipe.value.pathName = recipe;
  }
  buildings[p] = {
    name: p.split('/').pop().split('.')[0].replace(/^Build_/, ''),
    buildRecipe: recipe,
    objects,
    source: `${buildings[beltSkeletonSource].source}（骨架克隆）`,
  };
}

// 升降机同理：各级只差 typePath 与建造配方，缺的等级用已有骨架克隆（高度上限是游戏数据，不在文件里）
const liftSkeletonSource = LIFT_PATHS.find((p) => buildings[p]);
if (liftSkeletonSource) {
  for (const p of LIFT_PATHS) {
    if (buildings[p]) continue;
    const n = Number(p.match(/Mk(\d+)/)?.[1]);
    const recipe = `/Game/FactoryGame/Recipes/Buildings/Recipe_ConveyorLiftMk${n}.Recipe_ConveyorLiftMk${n}_C`;
    const objects = structuredClone(buildings[liftSkeletonSource].objects);
    objects[0].typePath = p;
    if (objects[0].properties?.mBuiltWithRecipe?.value) {
      objects[0].properties.mBuiltWithRecipe.value.pathName = recipe;
    }
    buildings[p] = {
      name: `ConveyorLiftMk${n}`,
      buildRecipe: recipe,
      objects,
      source: `${buildings[liftSkeletonSource].source}（骨架克隆）`,
    };
  }
}

// 升降机穿地板时要在自己的 mSnappedPassthroughs 里登记地板孔（真实样本固定两个槽：下端、上端）。
// stripBase 会把这个字段删掉（样本里的引用是悬空路径），所以单独留一份空槽模板。
let liftSnap = null;
for (const p of LIFT_PATHS) {
  for (const c of byClass.get(p) ?? []) {
    const node = c.actor.properties?.mSnappedPassthroughs;
    if (!node?.values) continue;
    liftSnap = structuredClone(node);
    liftSnap.values = [
      { levelName: '', pathName: '' },
      { levelName: '', pathName: '' },
    ];
    break;
  }
  if (liftSnap) break;
}
if (!liftSnap) missing.push('升降机地板孔登记节点 mSnappedPassthroughs');

const wireSample = pickSample(WIRE_PATH, stripBase);
let wire = null;
if (wireSample) {
  wire = {
    buildRecipe: wireSample.actor.properties?.mBuiltWithRecipe?.value?.pathName ?? null,
    object: wireSample.objects[0],
    source: wireSample.source,
  };
} else {
  missing.push('电线 Build_PowerLine（没有可写回的样本）');
}

// 能量碎片（超频）的库存节点：只在存档里存在真实样本，节点必须照抄，不能手写
let shardStack = null;
if (sav && fs.existsSync(sav)) {
  const buf = fs.readFileSync(sav);
  const save = Parser.ParseSave(
    path.basename(sav, '.sav'),
    toArrayBuffer(buf),
    { throwErrors: true },
  );
  for (const level of Object.values(save.levels ?? {})) {
    for (const obj of level.objects ?? []) {
      for (const v of obj.properties?.mInventoryStacks?.values ?? []) {
        if (v.properties?.Item?.value?.itemReference?.pathName?.includes('Desc_CrystalShard')) {
          shardStack = structuredClone(v);
          // 蓝图文件的存档版本比存档旧，写入走的是 legacyItemStateActor 分支；两个字段都补上
          shardStack.properties.Item.value.legacyItemStateActor = { levelName: '', pathName: '' };
          normalizeStacks(shardStack);
          break;
        }
      }
      if (shardStack) break;
    }
    if (shardStack) break;
  }
  if (!shardStack) console.log(`警告: ${sav} 里没有找到带能量碎片的库存节点`);
}

// 生成器用的"字段模板"：样本机器没有 mCurrentRecipe/mPendingPotential 时补写用（ZZ7 证明按类内顺序插入有效）
let nodeTemplates = null;
for (const m of Object.values(machines)) {
  const actor = m.objects[0];
  if (actor.properties?.mCurrentRecipe && actor.properties?.mPendingPotential) {
    nodeTemplates = {
      mCurrentRecipe: structuredClone(actor.properties.mCurrentRecipe),
      mPendingPotential: structuredClone(actor.properties.mPendingPotential),
      after: 'mOutputInventory', // 真实文件里这两个字段都排在 mOutputInventory 之后
    };
    break;
  }
}

// 接线字段模板：样本机器如果本来没接电就不会有这个节点，接线时按它补写
let wireRef = null;
for (const m of Object.values(machines)) {
  const comp = m.objects.find((o) => o.properties?.mWires);
  if (comp) {
    wireRef = structuredClone(comp.properties.mWires);
    wireRef.values = [];
    break;
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      header: headerTemplate,
      config: configTemplate,
      compression: compressionTemplate,
      shardStack,
      nodeTemplates,
      wireRef,
      splinePoint,
      connectionRef,
      liftSnap,
      machines,
      buildings,
      wire,
    },
    null,
    1,
  ) + '\n',
);

console.log(`机器 schema ${Object.keys(machines).length}/${Object.keys(game.machines).length} → ${OUT}`);
for (const [buildPath, s] of Object.entries(machines)) {
  console.log(
    `  ${s.name.padEnd(20)} 组件 ${s.objects.length - 1} 个  （样本 ${s.source}）`,
  );
}
console.log(
  `建筑 schema ${Object.keys(buildings).length} 类（${Object.values(buildings).map((b) => b.name).join(' / ')}），电线 ${wire ? `样本 ${wire.source}` : '缺失'} → ${OUT}`,
);
if (missing.length) {
  console.log(`\n没有样本的机器（布局里用到会直接报错）: ${missing.join(', ')}`);
}
if (problems.length) {
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = 1;
}
