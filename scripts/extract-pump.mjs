// 从真实蓝图采一个管道泵样本 → src/data/pump.json（副产物液体优先消耗用）。
// 用法: node scripts/extract-pump.mjs "<含水泵的蓝图.sbp>"
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';

const file = process.argv[2];
if (!file) { console.error('用法: node scripts/extract-pump.mjs "<蓝图.sbp>"'); process.exit(1); }
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const bp = Parser.ParseBlueprintFiles(path.basename(file, path.extname(file)),
  toAB(fs.readFileSync(file)), toAB(fs.readFileSync(file.replace(/\.sbp$/i, '.sbpcfg'))), { throwErrors: true });
const pump = bp.objects.find((o) => /Build_PipelinePumpMK?\d/i.test(o.typePath ?? ''));
if (!pump) { console.error('蓝图里没有 PipelinePump'); process.exit(1); }
const head = pump.instanceName;
const sample = { objects: structuredClone(bp.objects.filter((o) => o.instanceName === head || o.instanceName.startsWith(head + '.'))), className: pump.typePath.split('.').pop() };
for (const o of sample.objects) {
  if (o.parentEntityName === head && /ConnectionComponent/.test(o.typePath ?? '')) {
    if (o.properties?.mConnectedComponent) o.properties.mConnectedComponent.value = { levelName: '', pathName: '' };
  }
}
fs.mkdirSync('src/data', { recursive: true });
fs.writeFileSync('src/data/pump.json', JSON.stringify(sample, null, 2));
console.log(`泵样本 ${sample.className}：${sample.objects.length} 对象 → src/data/pump.json`);
