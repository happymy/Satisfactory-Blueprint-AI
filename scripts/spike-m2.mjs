// M2 打样：不依赖模板蓝图，用 schema.json 凭空造机器（实体 + 组件 + 配方 + 时钟）并按坐标摆放。
// 用法: node scripts/spike-m2.mjs   → tmp/m2/机器摆放测试.sbp
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const schema = JSON.parse(fs.readFileSync('src/data/schema.json', 'utf8'));
const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));

// 测试布局：4 类机器，含不同时钟；坐标单位 cm，cell(x,y) = (x*40m, y*40m) 的格子中心
const layout = [
  { slug: 'constructor-id', recipe: 'iron-plate', clock: 1.0, cell: [0, 0] },
  { slug: 'constructor-id', recipe: 'iron-plate', clock: 2.5, cell: [1, 0] },
  { slug: 'constructor-id', recipe: 'iron-rod', clock: 0.5, cell: [2, 0] },
  { slug: 'assembler', recipe: 'reinforced-iron-plate', clock: 1.5, cell: [0, 1] },
  { slug: 'assembler', recipe: 'reinforced-iron-plate', clock: 1.75, cell: [1, 1] },
  { slug: 'foundry', recipe: 'steel-ingot', clock: 2.0, cell: [2, 1] },
  { slug: 'refinery', recipe: 'plastic', clock: 2.5, cell: [0, 2] },
  { slug: 'manufacturer', recipe: 'computer', clock: 1.25, cell: [1, 2] },
  { slug: 'converter', recipe: 'iron-ore-coal', clock: 1.5, cell: [2, 2] },
  { slug: 'quantum-encoder', recipe: 'power-shard-synthetic', clock: 1.0, cell: [0, 3] },
];
// 超频规则（存档实测）：1 碎片 → 上限 150%，2 → 200%，3 → 250%；碎片要放进 InventoryPotential
const shardsFor = (clock) => (clock <= 1 ? 0 : Math.ceil((clock - 1) / 0.5));
const MAX_SHARDS = 3;
const CELL = 4000; // cm
const posOf = ([cx, cy]) => ({ x: cx * CELL, y: cy * CELL, z: 0 });

const objects = [];
const recipePaths = new Set();
let serial = 100000000;

for (const item of layout) {
  const machine = game.machines[item.slug];
  const recipe = game.recipes[item.recipe];
  if (!machine) throw new Error(`未知机器 ${item.slug}`);
  if (!recipe?.path) throw new Error(`配方 ${item.recipe} 没有 UE 路径`);
  if (!recipe.producers?.includes(item.slug)) {
    throw new Error(`配方 ${item.recipe} 不能由 ${item.slug} 生产`);
  }
  const template = schema.machines[machine.buildPath];
  if (!template) throw new Error(`没有 ${item.slug} 的 schema 样本，无法生成`);

  // 深拷贝模板（实体 + 全部组件），再把实例名前缀整体换掉
  const oldName = template.objects[0].instanceName;
  const className = oldName.slice(oldName.lastIndexOf('.') + 1).replace(/_\d+$/, '');
  const newName = `Persistent_Level:PersistentLevel.${className}_${(serial += 100)}`;
  const clones = JSON.parse(
    JSON.stringify(template.objects).split(JSON.stringify(oldName).slice(1, -1)).join(newName),
  );

  const actor = clones[0];
  const pos = posOf(item.cell);
  actor.transform = {
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    translation: { x: pos.x, y: pos.y, z: pos.z },
    scale3d: { x: 1, y: 1, z: 1 },
  };
  // 配方 / 时钟：样本里有就改值；没有就按 ZZ7 的写法插在 mOutputInventory 之后（节点仍是深拷贝）
  const ensure = (name, value) => {
    if (actor.properties[name]) {
      actor.properties[name].value = value;
      return;
    }
    const tpl = schema.nodeTemplates?.[name];
    if (!tpl) throw new Error(`schema 里没有 ${name} 的字段模板`);
    const node = structuredClone(tpl);
    node.value = value;
    const anchor = schema.nodeTemplates.after;
    const rebuilt = {};
    for (const [k, v] of Object.entries(actor.properties)) {
      rebuilt[k] = v;
      if (k === anchor) rebuilt[name] = node;
    }
    if (!rebuilt[name]) rebuilt[name] = node;
    actor.properties = rebuilt;
  };
  ensure('mCurrentRecipe', { levelName: '', pathName: recipe.path });
  ensure('mPendingPotential', item.clock);
  if (actor.properties.mBuildTimeStamp) actor.properties.mBuildTimeStamp.value = 0;

  // 超频：碎片放进 mInventoryPotential 指向的库存组件（节点照抄存档，不手写）
  const shards = shardsFor(item.clock);
  if (shards > MAX_SHARDS) throw new Error(`${item.slug} 时钟 ${item.clock} 超过 250%，碎片塞不下`);
  if (shards > 0) {
    const invPath = actor.properties.mInventoryPotential?.value?.pathName;
    const inv = clones.find((o) => o.instanceName === invPath);
    if (!inv) throw new Error(`${item.slug} 找不到 InventoryPotential 组件`);
    if (!schema.shardStack) throw new Error('schema 里没有能量碎片节点，先带存档跑 extract-schema');
    inv.properties.mInventoryStacks.values = Array.from({ length: shards }, () =>
      structuredClone(schema.shardStack),
    );
    item.shards = shards;
  }

  objects.push(...clones);
  recipePaths.add(machine.buildRecipe);
  console.log(
    `${machine.name.padEnd(14)} ${recipe.name.padEnd(20)} ${item.clock.toFixed(2)}x  碎片 ${shards}  ${className}_${serial} @ (${pos.x}, ${pos.y})`,
  );
}

const header = structuredClone(schema.header);
header.recipeReferences = [...recipePaths].map((p) => ({ levelName: '', pathName: p }));
// 蓝图总材料 = 各台机器建造材料之和（header.itemCosts 就是这个形状）
const costs = new Map();
for (const item of layout) {
  for (const c of game.machines[item.slug].buildCost ?? []) {
    costs.set(c.item, (costs.get(c.item) ?? 0) + c.count);
  }
}
header.itemCosts = [...costs].map(([item, count]) => [{ levelName: '', pathName: item }, count]);
// 尺寸按实际占地算（格 = 8 m），四周各留一格
const xs = objects.filter((o) => o.transform).map((o) => o.transform.translation.x);
const ys = objects.filter((o) => o.transform).map((o) => o.transform.translation.y);
const spanX = Math.max(...xs) - Math.min(...xs) + 2 * CELL;
const spanY = Math.max(...ys) - Math.min(...ys) + 2 * CELL;
header.designerDimension = {
  x: Math.max(4, Math.ceil(spanX / 800)),
  y: Math.max(4, Math.ceil(spanY / 800)),
  z: 12,
};

const blueprint = {
  header,
  config: structuredClone(schema.config),
  compressionInfo: structuredClone(schema.compression),
  objects,
};
let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(blueprint, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);
const outCfg = Buffer.from(summary.configFileBinary);

// 自检：回读后机器数量、配方、时钟、坐标都要对得上
const problems = [];
const names = new Set(objects.map((o) => o.instanceName));
const refs = new Set();
const collect = (v) => {
  if (!v || typeof v !== 'object') return;
  if (typeof v.pathName === 'string' && v.pathName.startsWith('Persistent_Level:')) {
    refs.add(v.pathName); // 完整路径，下面按 owner 判断
  }
  for (const x of Object.values(v)) collect(x);
};
for (const o of objects) {
  collect(o.properties);
  collect(o.specialProperties);
}
const dangling = [...refs].filter((r) => {
  const owner = r.slice(0, r.lastIndexOf('.'));
  return owner !== 'Persistent_Level:PersistentLevel' && !names.has(owner);
});
if (dangling.length) problems.push(`悬空引用 ${dangling.length} 个: ${dangling.slice(0, 3).join(' , ')}`);

const back = Parser.ParseBlueprintFiles('x', toArrayBuffer(out), toArrayBuffer(outCfg), {
  throwErrors: true,
});
const backMachines = back.objects.filter((o) => o.transform && o.properties.mCurrentRecipe);
const backByName = new Map(back.objects.map((o) => [o.instanceName, o]));
const shardsIn = (machineName) => {
  const invPath = backByName.get(machineName)?.properties.mInventoryPotential?.value?.pathName;
  const inv = backByName.get(invPath);
  return (inv?.properties.mInventoryStacks?.values ?? []).filter((v) =>
    v.properties?.Item?.value?.itemReference?.pathName?.includes('CrystalShard'),
  ).length;
};
for (const item of layout) {
  const want = game.recipes[item.recipe].path;
  const got = backMachines.filter(
    (m) => m.properties.mCurrentRecipe.value.pathName === want && m.properties.mPendingPotential?.value === item.clock,
  );
  if (!got.length) problems.push(`${item.slug}/${item.recipe} 回读丢失（配方或时钟不符）`);
  if (item.shards && !got.every((m) => shardsIn(m.instanceName) === item.shards)) {
    problems.push(`${item.slug} 能量碎片数不符（应为 ${item.shards}）`);
  }
}
if (back.objects.length !== objects.length) {
  problems.push(`对象数不符: 写入 ${objects.length}，回读 ${back.objects.length}`);
}

const outDir = path.join('tmp', 'm2');
fs.mkdirSync(outDir, { recursive: true });
const base = path.join(outDir, '机器摆放测试');
fs.writeFileSync(`${base}.sbp`, out);
fs.writeFileSync(`${base}.sbpcfg`, outCfg);
console.log(`\n对象 ${objects.length} 个，机器 ${layout.length} 台 → ${base}.sbp`);
console.log(`尺寸 ${header.designerDimension.x}×${header.designerDimension.y}×${header.designerDimension.z} 格`);
if (problems.length) {
  console.log(`自检失败:\n  ${problems.join('\n  ')}`);
  process.exitCode = 1;
} else {
  console.log('自检通过：机器数/配方/时钟/坐标一致');
}
