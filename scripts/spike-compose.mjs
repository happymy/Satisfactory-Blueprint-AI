// M0 打样 3：从真实蓝图里复制一台机器（actor + 全部组件），改配方/时钟/位置后写回。
// 这一条验证的是生成器最核心的操作：凭空造出带完整组件图的新实体。
// 用法: node scripts/spike-compose.mjs "<含机器的蓝图.sbp>" [recipePath]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const sbpPath = process.argv[2];
if (!sbpPath) {
  console.error('用法: node scripts/spike-compose.mjs "<蓝本.sbp>" [recipePath]');
  process.exit(2);
}
const recipePath = process.argv[3] ?? '/Game/FactoryGame/Recipes/Constructor/Recipe_IronPlate.Recipe_IronPlate_C';
const cfgPath = sbpPath.replace(/\.sbp$/i, '.sbpcfg');
const name = path.basename(sbpPath, path.extname(sbpPath));

const bp = Parser.ParseBlueprintFiles(
  name,
  toArrayBuffer(fs.readFileSync(sbpPath)),
  toArrayBuffer(fs.readFileSync(cfgPath)),
  { throwErrors: true },
);

const source = bp.objects.find((o) => o.typePath.includes('Build_SmelterMk1'));
if (!source) throw new Error('样本里找不到 SmelterMk1，换一个样本');
// 只克隆"已经配好配方"的机器，并且只改已有属性的值——绝不在克隆体上凭空新增字段
if (!source.properties.mCurrentRecipe) throw new Error('源机器没有 mCurrentRecipe，请换一个已配置配方的样本');

const maxId = Math.max(
  ...bp.objects.map((o) => Number(o.instanceName.match(/_(\d+)$/)?.[1] ?? 0)),
  0,
);
const newName = source.instanceName.replace(/_\d+$/, `_${maxId + 1}`);
const isMine = (o) => o.instanceName === source.instanceName || o.instanceName.startsWith(`${source.instanceName}.`);
const sourceBlock = bp.objects.filter(isMine);

// 深拷贝 + 把内部引用（父 actor 前缀）改到新名字
const renameRefs = (v) => {
  if (typeof v === 'string') return v.split(source.instanceName).join(newName);
  if (Array.isArray(v)) return v.map(renameRefs);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renameRefs(x)]));
  return v;
};
const clones = renameRefs(structuredClone(sourceBlock));

const actor = clones[0];
actor.transform.translation.x += 1600; // 往 +X 挪 4 格地基
// 新实体不接线：清掉所有对外连接引用
for (const o of clones) delete o.properties?.mConnectedComponent;
// 克隆体已带 mCurrentRecipe / mPendingPotential，这里只改值
actor.properties.mCurrentRecipe.value.pathName = recipePath;
if (actor.properties.mPendingPotential) actor.properties.mPendingPotential.value = 0.5;

// 插在源实体之后，保持 actor 先于组件的顺序
const insertAt = bp.objects.indexOf(sourceBlock[sourceBlock.length - 1]) + 1;
bp.objects.splice(insertAt, 0, ...clones);

console.log(`复制 ${source.instanceName} → ${newName}`);
console.log(
  `组件 ${clones.length - 1} 个，位置 x+1600，配方 ${recipePath.split('/').pop()}，时钟 ${actor.properties.mPendingPotential ? '50%' : '（源机器无此字段，未改）'}`,
);

let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(bp, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);
const outCfg = Buffer.from(summary.configFileBinary);

// 写完立刻回读，确认新实体与引用都能重新解析
const check = Parser.ParseBlueprintFiles(name, toArrayBuffer(out), toArrayBuffer(outCfg), { throwErrors: true });
const back = check.objects.filter((o) => o.instanceName === newName || o.instanceName.startsWith(`${newName}.`));
console.log(`回读: 共 ${check.objects.length} 个对象，新实体 ${back.length} 个，配方 ${back[0]?.properties?.mCurrentRecipe?.value?.pathName ?? '无'}`);

const outDir = path.join('tmp', 'spike');
fs.mkdirSync(outDir, { recursive: true });
const outBase = path.join(outDir, `${name} (复制机器)`);
fs.writeFileSync(`${outBase}.sbp`, out);
fs.writeFileSync(`${outBase}.sbpcfg`, outCfg);
console.log(`已写出 ${outBase}.sbp / .sbpcfg`);
