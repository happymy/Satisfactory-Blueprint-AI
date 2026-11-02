// M0 打样：读真实 .sbp → 原样写回 → 逐字节比对。
// 用法: node scripts/spike-read-write.mjs "<蓝图.sbp 路径>"
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');

const toArrayBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

function sameBytes(a, b) {
  if (a.length !== b.length) return -1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -2;
}

const sbpPath = process.argv[2];
if (!sbpPath) {
  console.error('用法: node scripts/spike-read-write.mjs "<蓝本.sbp>"');
  process.exit(2);
}
const cfgPath = sbpPath.replace(/\.sbp$/i, '.sbpcfg');
const name = path.basename(sbpPath, path.extname(sbpPath));

const mainBuf = fs.readFileSync(sbpPath);
const cfgBuf = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath) : null;

const bp = Parser.ParseBlueprintFiles(name, toArrayBuffer(mainBuf), cfgBuf ? toArrayBuffer(cfgBuf) : undefined, {
  throwErrors: true,
});

console.log('--- 顶层字段 ---');
console.log(Object.keys(bp).join(', '));
console.log('--- header ---');
const h = bp.header ?? bp.satisfactory ?? {};
console.log(JSON.stringify({ headerVersion: h.headerVersion, saveVersion: h.saveVersion, buildVersion: h.buildVersion, dimensions: h.designerDimension, cost: h.itemCosts?.length, recipes: h.recipeReferences?.length }, null, 1));
console.log('--- cfg ---');
console.log(cfgBuf ? `sbpcfg ${cfgBuf.length} bytes` : '无 sbpcfg');

const objects = Array.isArray(bp.objects) ? bp.objects : Object.values(bp.levels ?? {}).flatMap((l) => l.objects ?? []);
console.log(`--- 实体 ${objects.length} 个 ---`);
const byType = {};
for (const o of objects) byType[o.typePath] = (byType[o.typePath] ?? 0) + 1;
for (const [t, n] of Object.entries(byType).sort((a, b) => b[1] - a[1])) console.log(String(n).padStart(4), t);

let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(bp, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);

const diff = sameBytes(mainBuf, out);
console.log('--- 回写比对 ---');
console.log(`原文件 ${mainBuf.length} B / 回写 ${out.length} B`);
console.log(diff === -2 ? '结果: 完全一致' : diff === -1 ? '结果: 长度不同' : `结果: 首个差异字节偏移 ${diff}`);

const outCfg = summary?.configFileBinary;
if (cfgBuf && outCfg) {
  const cfgDiff = sameBytes(cfgBuf, Buffer.from(outCfg));
  console.log(cfgDiff === -2 ? 'sbpcfg: 完全一致' : cfgDiff === -1 ? 'sbpcfg: 长度不同' : `sbpcfg: 首个差异偏移 ${cfgDiff}`);
}

const outDir = path.join('tmp', 'spike');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${name}.sbp`), out);
if (outCfg) fs.writeFileSync(path.join(outDir, `${name}.sbpcfg`), Buffer.from(outCfg));
console.log(`已写出 tmp/spike/${name}.sbp`);
