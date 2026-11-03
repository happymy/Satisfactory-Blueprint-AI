// M1 数据层：从本机游戏资源 + FactorioLab 数据集生成 src/data/game.json
// 用法: node scripts/extract.mjs
// 环境变量可覆盖路径: SG_GAME_ROOT / FICSIT_DATA (factoriolab data.json)
import fs from 'node:fs';
import path from 'node:path';

const GAME_ROOT = process.env.SG_GAME_ROOT ?? 'D:/EPICGames/SatisfactoryEarlyAccess';
const FICSIT_DATA =
  process.env.FICSIT_DATA ?? 'C:/Users/GAME/Documents/GitHub/factoriolab/public/data/sfy/data.json';
const OUT = 'src/data/game.json';

const fail = (msg) => {
  console.error(`错误: ${msg}`);
  process.exit(1);
};

// en-US.json 是 UTF-16LE 带 BOM 的数组：[{ NativeClass, Classes: [{ ClassName, mDisplayName, ... }] }]
const readDocs = () => {
  const file = path.join(GAME_ROOT, 'CommunityResources', 'Docs', 'en-US.json');
  if (!fs.existsSync(file)) fail(`找不到 ${file}`);
  return JSON.parse(fs.readFileSync(file).toString('utf16le').replace(/^\uFEFF/, ''));
};

// Manifest 每行 "FactoryGame/Content/.../X.uasset\t时间"，用来还原 UE 对象路径（en-US 只有短类名）
const readManifest = () => {
  const file = path.join(GAME_ROOT, 'Manifest_UFSFiles_Win64.txt');
  if (!fs.existsSync(file)) fail(`找不到 ${file}`);
  const byAsset = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const rel = line.split('\t')[0].trim();
    if (!rel.endsWith('.uasset') || !rel.startsWith('FactoryGame/Content/')) continue;
    const asset = path.basename(rel, '.uasset');
    const pkg = '/Game/' + rel.slice('FactoryGame/Content/'.length, -'.uasset'.length);
    if (!byAsset.has(asset)) byAsset.set(asset, []);
    byAsset.get(asset).push(pkg);
  }
  return byAsset;
};

// ClassName "Recipe_IronPlate_C" → 对象路径 "/Game/.../Recipe_IronPlate.Recipe_IronPlate_C"
// ClassName 不带 _C 时（如 Build_OilRefinery）游戏里的对象名仍是 Build_OilRefinery_C
const objectPath = (manifest, className) => {
  const objectName = className.endsWith('_C') ? className : `${className}_C`;
  const asset = objectName.slice(0, -2);
  const pkgs = manifest.get(asset);
  if (!pkgs) return { error: `manifest 里没有 ${asset}.uasset` };
  if (pkgs.length > 1) return { error: `${asset}.uasset 有多个候选: ${pkgs.join(' , ')}` };
  return { path: `${pkgs[0]}.${objectName}` };
};

const docs = readDocs();
const manifest = readManifest();
const data = JSON.parse(fs.readFileSync(FICSIT_DATA, 'utf8'));

const byNativeClass = new Map();
for (const entry of docs) {
  const native = entry.NativeClass?.match(/\.([A-Za-z0-9_]+)'$/)?.[1] ?? entry.NativeClass;
  for (const c of entry.Classes ?? []) byNativeClass.set(`${native}|${c.ClassName}`, { ...c, native });
}
const classesOf = (native) => [...byNativeClass.values()].filter((c) => c.native === native);

const indexByName = (list, nameKey = 'mDisplayName') => {
  const map = new Map();
  for (const c of list) {
    const n = c[nameKey];
    if (!n) continue;
    if (!map.has(n)) map.set(n, []);
    map.get(n).push(c);
  }
  return map;
};

const problems = [];

// ---- 机器 ----
// mClearanceData 是 en-US.json 里的字符串：(ClearanceBox=(Min=(X=..,Y=..,Z=..),Max=(..)),RelativeTransform=(Translation=(..))|ExcludeForSnapping=True|Type=CT_Soft)
// 布局只需要"占多大地方"：所有盒子的并集（含软净空，略保守，宁大不小）
const parseClearance = (str) => {
  if (!str) return null;
  const box = { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
  const num = (s, k) => Number(s.match(new RegExp(`${k}=(-?[\\d.]+)`))?.[1]);
  const grow = (min, max) => {
    for (const a of ['x', 'y', 'z']) {
      box.min[a] = Math.min(box.min[a], min[a]);
      box.max[a] = Math.max(box.max[a], max[a]);
    }
  };
  for (const chunk of str.split('ClearanceBox=').slice(1)) {
    const mn = chunk.match(/Min=\(([^)]*)\)/)?.[1];
    const mx = chunk.match(/Max=\(([^)]*)\)/)?.[1];
    if (!mn || !mx) continue;
    const min = { x: num(mn, 'X'), y: num(mn, 'Y'), z: num(mn, 'Z') };
    const max = { x: num(mx, 'X'), y: num(mx, 'Y'), z: num(mx, 'Z') };
    // 该盒子自己的 RelativeTransform 在本块的 Min/Max 之后、下个盒子之前
    const rel = chunk.match(/RelativeTransform=\(Translation=\(([^)]*)\)\)/)?.[1];
    if (rel) {
      min.x += num(rel, 'X') || 0;
      min.y += num(rel, 'Y') || 0;
      min.z += num(rel, 'Z') || 0;
      max.x += num(rel, 'X') || 0;
      max.y += num(rel, 'Y') || 0;
      max.z += num(rel, 'Z') || 0;
    }
    grow(min, max);
  }
  if (!Number.isFinite(box.min.x)) return null;
  const m = (v) => Math.round(v / 100 * 100) / 100; // cm → m，保留两位
  return {
    footprint: { w: m(box.max.x - box.min.x), d: m(box.max.y - box.min.y), h: m(box.max.z - box.min.z) },
    min: { x: m(box.min.x), y: m(box.min.y), z: m(box.min.z) },
    max: { x: m(box.max.x), y: m(box.max.y), z: m(box.max.z) },
  };
};

const machines = {};
// 建造配方：mProducedIn 指向建造枪、显示名与建筑同名（蓝图 header 的 recipeReferences 要它）
const buildGunRecipes = indexByName(
  classesOf('FGRecipe').filter((c) => String(c.mProducedIn ?? '').includes('BuildGun')),
);
const machineItems = data.items.filter((i) => i.machine);
const buildables = [...byNativeClass.values()].filter(
  (c) => c.native.startsWith('FGBuildable') && c.ClassName.startsWith('Build_') && c.mDisplayName,
);
const buildableByName = indexByName(buildables);

for (const item of machineItems) {
  const candidates = buildableByName.get(item.name) ?? [];
  if (candidates.length !== 1) {
    problems.push(`机器 ${item.id}（${item.name}）候选 ${candidates.length} 个: ${candidates.map((c) => c.ClassName).join(',') || '无'}`);
    continue;
  }
  const build = objectPath(manifest, candidates[0].ClassName);
  if (build.error) {
    problems.push(`机器 ${item.id}（${candidates[0].ClassName}）: ${build.error}`);
    continue;
  }
  const buildRecipeCandidates = buildGunRecipes.get(item.name) ?? [];
  const buildRecipeClass = buildRecipeCandidates.length === 1 ? buildRecipeCandidates[0] : null;
  const buildRecipe = buildRecipeClass
    ? (buildRecipeClass.FullName?.replace(/^BlueprintGeneratedClass\s+/, '') ??
      objectPath(manifest, buildRecipeClass.ClassName).path)
    : null;
  if (!buildRecipe) problems.push(`机器 ${item.id}（${item.name}）找不到唯一建造配方（候选 ${buildRecipeCandidates.length}）`);
  // 建造材料：蓝图 header.itemCosts 要用（否则游戏里显示/扣的是样本蓝图遗留的材料）
  const buildCost = [];
  if (buildRecipeClass?.mIngredients) {
    for (const m of buildRecipeClass.mIngredients.matchAll(/ItemClass="[^"]*?'([^']+\.[^']+_C)'",Amount=(\d+)/g)) {
      buildCost.push({ item: m[1], count: Number(m[2]) });
    }
  }
  machines[item.id] = {
    name: item.name,
    buildPath: build.path,
    buildRecipe,
    buildCost,
    clearance: parseClearance(candidates[0].mClearanceData),
  };
}
for (const [slug, m] of Object.entries(machines)) {
  if (!m.clearance) problems.push(`机器 ${slug}（${m.name}）没有 mClearanceData，布局无法保证不重叠`);
}

// ---- 传送带 ----
// 等级速度只写在 mDescription（"Transports up to 270 resources per minute."），没有结构化字段
const belts = {};
for (const c of buildables) {
  if (!/^Build_ConveyorBeltMk\d+_C$/.test(c.ClassName)) continue;
  // 数字与 resources 之间是不换行空格（U+00A0），只能用 \s
  const speed = Number(/up to (\d+)\s+resources per minute/.exec(c.mDescription ?? '')?.[1]);
  if (!speed) {
    problems.push(`传送带 ${c.ClassName} 的描述里没有速度`);
    continue;
  }
  const build = objectPath(manifest, c.ClassName);
  if (build.error) {
    problems.push(`传送带 ${c.ClassName}: ${build.error}`);
    continue;
  }
  const recipeClass = (buildGunRecipes.get(c.mDisplayName) ?? [])[0] ?? null;
  const buildCost = [];
  for (const m of (recipeClass?.mIngredients ?? '').matchAll(/ItemClass="[^"]*?'([^']+\.[^']+_C)'",Amount=(\d+)/g)) {
    buildCost.push({ item: m[1], count: Number(m[2]) });
  }
  belts[`mk${c.ClassName.match(/Mk(\d+)/)[1]}`] = {
    name: c.mDisplayName,
    speed,
    buildPath: build.path,
    buildRecipe:
      recipeClass?.FullName?.replace(/^BlueprintGeneratedClass\s+/, '') ??
      (recipeClass ? objectPath(manifest, recipeClass.ClassName).path : null),
    buildCost,
  };
}
if (Object.keys(belts).length !== 6) problems.push(`传送带只抽到 ${Object.keys(belts).length}/6 级`);

// ---- 配方 ----
// 备选配方在游戏里显示名带 "Alternate: " 前缀；游戏里还有 Screws/Non-Fissile 等大小写与复数差异
const allRecipes = classesOf('FGRecipe');
const recipeByName = indexByName(allRecipes);
const recipeByNameLower = indexByName(allRecipes.map((c) => ({ ...c, key: c.mDisplayName?.toLowerCase() })), 'key');
const findCandidates = (name) => {
  const base = name.replace(/\s*\([^)]*\)$/, '');
  const tries = [name, `Alternate: ${name}`, base, `Alternate: ${base}`];
  for (const t of tries) if (recipeByName.get(t)) return recipeByName.get(t);
  for (const t of tries) if (recipeByNameLower.get(t.toLowerCase())) return recipeByNameLower.get(t.toLowerCase());
  // 单复数差异（Screw → Screws）
  for (const t of tries) {
    const plural = name.endsWith('s') ? t : `${t}s`;
    if (recipeByNameLower.get(plural.toLowerCase())) return recipeByNameLower.get(plural.toLowerCase());
  }
  return [];
};

// 采矿/抽水/发电/太空电梯的"配方"由游戏规则生成，没有 UE 食谱资产，只保留速率
const SYNTHETIC_PRODUCERS = new Set([
  'miner-mk1',
  'miner-mk2',
  'miner-mk3',
  'water-extractor',
  'oil-extractor',
  'resource-well-extractor',
  'nuclear-power-plant',
  'space-elevator',
]);
const recipes = {};

for (const r of data.recipes) {
  const base = { name: r.name, time: r.time, in: r.in, out: r.out, producers: r.producers };
  let candidates = findCandidates(r.name);
  if (candidates.length > 1) {
    // 同名不同机器（如 Turbo Rifle Ammo 的 Blender/Manufacturer 两版）用 mProducedIn 消歧
    const wanted = (r.producers ?? []).map((p) => machines[p]?.buildPath).filter(Boolean);
    const narrowed = candidates.filter((c) => wanted.some((p) => (c.mProducedIn ?? '').includes(p.split('/').pop().split('.')[0])));
    if (narrowed.length === 1) candidates = narrowed;
  }
  const synthetic = candidates.length === 0 && (r.producers ?? []).every((p) => SYNTHETIC_PRODUCERS.has(p));
  if (synthetic) {
    recipes[r.id] = { ...base, path: null };
    continue;
  }
  if (candidates.length !== 1) {
    problems.push(`配方 ${r.id}（${r.name}）候选 ${candidates.length} 个: ${candidates.map((c) => c.ClassName).join(',') || '无'}`);
    continue;
  }
  const cls = candidates[0];
  // FGRecipe 在 en-US.json 里带 FullName（"BlueprintGeneratedClass /Game/..."），比重建更权威
  const full = cls.FullName?.replace(/^BlueprintGeneratedClass\s+/, '');
  const p = full ? { path: full } : objectPath(manifest, cls.ClassName);
  if (p.error) {
    problems.push(`配方 ${r.id}（${cls.ClassName}）: ${p.error}`);
    continue;
  }
  recipes[r.id] = { ...base, path: p.path };
}

// 自检：路径形态合法、配方引用的机器都存在（避免产出坏表却静默通过）
for (const [slug, r] of Object.entries(recipes)) {
  if (r.path && !/^\/Game\/.+\.\w+_C$/.test(r.path)) problems.push(`配方 ${slug} 路径形态异常: ${r.path}`);
  for (const p of r.producers ?? []) {
    if (!machines[p] && !SYNTHETIC_PRODUCERS.has(p)) problems.push(`配方 ${slug} 引用了未知机器 ${p}`);
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      version: data.version.Satisfactory,
      machines,
      belts,
      recipes,
    },
    null,
    1,
  ) + '\n',
);

const total = { machines: machineItems.length, recipes: data.recipes.length };
console.log(`机器 ${Object.keys(machines).length}/${total.machines}，配方 ${Object.keys(recipes).length}/${total.recipes} → ${OUT}`);
console.log(`factoriolab 数据版本: ${data.version.Satisfactory}`);
if (problems.length) {
  console.log(`\n未解析 ${problems.length} 条：`);
  for (const p of problems) console.log('  -', p);
  process.exitCode = 1;
}
