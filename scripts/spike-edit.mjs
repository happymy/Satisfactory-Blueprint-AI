// M0 打样 2：改尺寸 + 整体平移 → 写出，供游戏内加载验证。
// 用法: node scripts/spike-edit.mjs "<蓝图.sbp 路径>" [x,y,z] [dx,dy,dz]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');

const toArrayBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const parseVec = (s, d) => {
  if (!s) return d;
  const [x, y, z] = s.split(',').map(Number);
  if ([x, y, z].some((v) => !Number.isFinite(v))) throw new Error(`向量格式错误: ${s}`);
  return { x, y, z };
};

const sbpPath = process.argv[2];
if (!sbpPath) {
  console.error('用法: node scripts/spike-edit.mjs "<蓝本.sbp>" [dimX,dimY,dimZ] [dX,dY,dZ]');
  process.exit(2);
}
const dim = parseVec(process.argv[3], { x: 20, y: 20, z: 40 });
const delta = parseVec(process.argv[4], { x: 1600, y: 1600, z: 0 });

const cfgPath = sbpPath.replace(/\.sbp$/i, '.sbpcfg');
const name = path.basename(sbpPath, path.extname(sbpPath));

const bp = Parser.ParseBlueprintFiles(
  name,
  toArrayBuffer(fs.readFileSync(sbpPath)),
  toArrayBuffer(fs.readFileSync(cfgPath)),
  { throwErrors: true },
);

const before = bp.header.designerDimension;
bp.header.designerDimension = dim;

let moved = 0;
for (const o of bp.objects) {
  if (!o.transform?.translation) continue;
  o.transform.translation.x += delta.x;
  o.transform.translation.y += delta.y;
  o.transform.translation.z += delta.z;
  moved++;
}

console.log(`尺寸: ${JSON.stringify(before)} → ${JSON.stringify(bp.header.designerDimension)}`);
console.log(`平移: ${JSON.stringify(delta)}，影响 ${moved} 个带 transform 的对象`);

let headerOut;
const chunks = [];
const summary = Parser.WriteBlueprintFiles(bp, (hd) => (headerOut = hd), (c) => chunks.push(c));
const out = Buffer.concat([Buffer.from(headerOut), ...chunks.map((c) => Buffer.from(c))]);
const outCfg = Buffer.from(summary.configFileBinary);
const mainBuf = fs.readFileSync(sbpPath);
const cfgBuf = fs.readFileSync(cfgPath);

const changed = (a, b) => {
  if (a.length !== b.length) return '长度不同';
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return `${n} 字节不同`;
};

console.log(`.sbp: ${mainBuf.length} B → ${out.length} B（${changed(mainBuf, out)}）`);
console.log(`.sbpcfg: ${cfgBuf.length} B → ${outCfg.length} B（${changed(cfgBuf, outCfg)}）`);

const outDir = path.join('tmp', 'spike');
fs.mkdirSync(outDir, { recursive: true });
const outBase = path.join(outDir, `${name} (改尺寸)`);
fs.writeFileSync(`${outBase}.sbp`, out);
fs.writeFileSync(`${outBase}.sbpcfg`, outCfg);
console.log(`已写出 ${outBase}.sbp / .sbpcfg`);
console.log('验证方式: 两者一起拷入 %LOCALAPPDATA%\\FactoryGame\\Saved\\SaveGames\\blueprints\\<新目录>\\ 再进游戏蓝图页看尺寸与位置。');
