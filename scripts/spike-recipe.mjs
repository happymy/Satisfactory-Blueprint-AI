// M0 对照实验：验证"蓝图粘贴后是否恢复配方"以及"改写配方属性是否生效"。
// 用法: node scripts/spike-recipe.mjs "<蓝本.sbp>" control|set [recipePath] [outSuffix]
//   control = 原样解析后写回（若粘贴后配方丢失，说明游戏不恢复，而不是我们写错）
//   set     = 给第一台带配方的机器换配方 + 时钟 25%
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const [sbpPath, mode, recipePath, outSuffix] = process.argv.slice(2);
if (!sbpPath || !['control', 'set', 'set-all'].includes(mode)) {
  console.error('用法: node scripts/spike-recipe.mjs "<蓝本.sbp>" control|set|set-all [recipePath] [输出后缀]');
  process.exit(2);
}
const cfgPath = sbpPath.replace(/\.sbp$/i, '.sbpcfg');
const name = path.basename(sbpPath, path.extname(sbpPath));

const bp = Parser.ParseBlueprintFiles(
  name,
  toArrayBuffer(fs.readFileSync(sbpPath)),
  toArrayBuffer(fs.readFileSync(cfgPath)),
  { throwErrors: true },
);

if (mode !== 'control') {
  const target = mode === 'set-all'
    ? bp.objects.filter((o) => o.properties?.mCurrentRecipe)
    : [bp.objects.find((o) => o.properties?.mCurrentRecipe)].filter(Boolean);
  if (!target.length) throw new Error('该蓝本里没有带配方的机器');
  for (const m of target) {
    m.properties.mCurrentRecipe.value.pathName =
      recipePath ?? '/Game/FactoryGame/Recipes/Constructor/Recipe_IronPlate.Recipe_IronPlate_C';
    // 只改已有属性，不新增字段，避免把"改值"和"加字段"两件事混在一起
    if (m.properties.mPendingPotential) m.properties.mPendingPotential.value = 0.25;
    console.log(`改配方 ${m.instanceName.split('.').pop()} → ${m.properties.mCurrentRecipe.value.pathName.split('/').pop()}`);
  }
}

let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(bp, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);
const outCfg = Buffer.from(summary.configFileBinary);

const src = fs.readFileSync(sbpPath);
const srcCfg = fs.readFileSync(cfgPath);
const same = src.length === out.length && src.equals(out);
console.log(`.sbp ${src.length} B → ${out.length} B，${same ? '字节一致' : '有改动'}；.sbpcfg ${srcCfg.equals(outCfg) ? '一致' : '有改动'}`);

const outDir = path.join('tmp', 'spike');
fs.mkdirSync(outDir, { recursive: true });
const base = path.join(outDir, `${name}${outSuffix ?? ` (${mode})`}`);
fs.writeFileSync(`${base}.sbp`, out);
fs.writeFileSync(`${base}.sbpcfg`, outCfg);
console.log(`已写出 ${base}.sbp / .sbpcfg`);
