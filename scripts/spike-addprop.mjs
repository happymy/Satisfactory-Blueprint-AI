// M0 打样 5：给"缺字段"的机器补上 mCurrentRecipe + mPendingPotential（节点深拷贝、按样本属性顺序落位）。
// 这是在验证生成器唯一的硬依赖：能否凭空写出带配方/时钟的机器。
// 用法: node scripts/spike-addprop.mjs "<目标.sbp>" "<样本.sbp>" [recipePath] [clock 0~2.5|skip] [输出后缀]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const parse = (p) =>
  Parser.ParseBlueprintFiles(
    path.basename(p, path.extname(p)),
    toArrayBuffer(fs.readFileSync(p)),
    toArrayBuffer(fs.readFileSync(p.replace(/\.sbp$/i, '.sbpcfg'))),
    { throwErrors: true },
  );

const [targetPath, donorPath, recipeArg, clockArg, outSuffix] = process.argv.slice(2);
if (!targetPath || !donorPath) {
  console.error('用法: node scripts/spike-addprop.mjs "<目标.sbp>" "<样本.sbp>" [recipePath] [clock|skip] [输出后缀]');
  process.exit(2);
}
const recipe = recipeArg && recipeArg !== 'skip' ? recipeArg : null;
const clock = clockArg && clockArg !== 'skip' ? Number(clockArg) : null;
if (clock !== null && !Number.isFinite(clock)) throw new Error(`clock 参数非法: ${clockArg}`);

const target = parse(targetPath);
const donor = parse(donorPath);
const donorMachine = donor.objects.find(
  (o) => (!recipe || o.properties?.mCurrentRecipe) && (clock === null || o.properties?.mPendingPotential),
);
if (!donorMachine) throw new Error('样本里找不到需要的属性节点');

// 样本机器的属性顺序 = UE 类里的真实顺序，新增字段按它落位
const order = Object.keys(donorMachine.properties);
const template = (name) => {
  if (!donorMachine.properties[name]) throw new Error(`样本机器没有 ${name}`);
  return structuredClone(donorMachine.properties[name]);
};

const game = JSON.parse(fs.readFileSync('src/data/game.json', 'utf8'));
const machinePaths = new Set(Object.values(game.machines).map((m) => m.buildPath));
const machines = target.objects.filter((o) => machinePaths.has(o.typePath) && o.properties?.mInputInventory);

for (const m of machines) {
  const additions = {};
  if (recipe && !m.properties.mCurrentRecipe) {
    const node = template('mCurrentRecipe');
    node.value.pathName = recipe;
    additions.mCurrentRecipe = node;
  }
  if (clock !== null && !m.properties.mPendingPotential) {
    const node = template('mPendingPotential');
    node.value = clock;
    additions.mPendingPotential = node;
  }
  if (!Object.keys(additions).length) continue;
  // 按样本顺序重建属性表：样本里有的键先排（缺的插进来），样本没有的键保持在后
  const rebuilt = {};
  for (const k of order) {
    if (m.properties[k]) rebuilt[k] = m.properties[k];
    else if (additions[k]) rebuilt[k] = additions[k];
  }
  for (const [k, v] of Object.entries(m.properties)) if (!(k in rebuilt)) rebuilt[k] = v;
  m.properties = rebuilt;
}

const added = { recipe, clock };
console.log(`目标 ${path.basename(targetPath)}：${machines.length} 台机器，补 ${JSON.stringify(added)}`);

let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(target, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);
const outCfg = Buffer.from(summary.configFileBinary);

const back = Parser.ParseBlueprintFiles('x', toArrayBuffer(out), toArrayBuffer(outCfg), { throwErrors: true });
const okRecipe = back.objects.filter((o) => o.properties?.mCurrentRecipe?.value?.pathName === recipe).length;
const okClock = back.objects.filter((o) => o.properties?.mPendingPotential?.value === clock).length;
console.log(`回读: 配方命中 ${okRecipe}，时钟命中 ${okClock}`);

const outDir = path.join('tmp', 'spike');
fs.mkdirSync(outDir, { recursive: true });
const base = path.join(outDir, `${path.basename(targetPath, '.sbp')}${outSuffix ?? ' (补字段)'}`);
fs.writeFileSync(`${base}.sbp`, out);
fs.writeFileSync(`${base}.sbpcfg`, outCfg);
console.log(`已写出 ${base}.sbp / .sbpcfg`);
