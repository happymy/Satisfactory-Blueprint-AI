// 从真实蓝图里采一个"管道 actor"样本 → src/data/pipe.json（生成器接线用）。
//
// 只保留：管道实体 + 两个 PipelineConnection 组件 + 建造配方。
// 样条点、连接关系由 pipe.js 重建（首点落在 actor 原点、末点在 +X 方向 400 cm）。
// 用法: node scripts/extract-pipe.mjs "<蓝图.sbp>"
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';

const file = process.argv[2];
if (!file) {
  console.error('用法: node scripts/extract-pipe.mjs "<蓝图.sbp>"');
  process.exit(1);
}
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const bp = Parser.ParseBlueprintFiles(
  path.basename(file, path.extname(file)),
  toAB(fs.readFileSync(file)),
  toAB(fs.readFileSync(file.replace(/\.sbp$/i, '.sbpcfg'))),
  { throwErrors: true },
);
const cls = (o) => (o.typePath ?? '').split('.').pop();
const pipe = bp.objects.find((o) => cls(o) === 'Build_Pipeline_C' && (o.properties?.mSplineData?.values ?? []).length >= 2);
if (!pipe) {
  console.error('蓝图里没有 2 点以上的 Build_Pipeline_C');
  process.exit(1);
}
const head = pipe.instanceName;
const objects = bp.objects.filter((o) => o.instanceName === head || o.instanceName.startsWith(`${head}.`));
// 只留会随几何改变的部分：连接组件、样条、建造配方
const sample = { objects: structuredClone(objects), className: 'Build_Pipeline_C' };
for (const o of sample.objects) {
  delete o.properties?.mCustomizationData;
  const n = o.instanceName.slice(head.length);
  if (!n) continue;
  if (!/PipelineConnection\d$/.test(n)) {
    // 除连接组件外的组件都不要（保留结构最小化）
    o.__drop = true;
  }
  if (o.properties?.mConnectedComponent) o.properties.mConnectedComponent.value = { levelName: '', pathName: '' };
}
sample.objects = sample.objects.filter((o) => !o.__drop).map((o) => {
  const c = { ...o };
  delete c.__drop;
  return c;
});
// actor 归零：位置/旋转清空，样条点重建成一条沿 +X 的 4 m 直管
const actor = sample.objects[0];
actor.transform = { rotation: { x: 0, y: 0, z: 0, w: 1 }, translation: { x: 0, y: 0, z: 0 }, scale3d: { x: 1, y: 1, z: 1 } };
const pts = actor.properties.mSplineData.values;
const tpl = structuredClone(pts[0]);
const mk = (x) => {
  const p = structuredClone(tpl);
  p.properties.Location.value = { x, y: 0, z: 0 };
  p.properties.ArriveTangent.value = { x: 200, y: 0, z: 0 };
  p.properties.LeaveTangent.value = { x: 200, y: 0, z: 0 };
  return p;
};
actor.properties.mSplineData.values = [mk(0), mk(400)];
if (actor.properties.mSnappedPassthroughs) {
  actor.properties.mSnappedPassthroughs.values = [
    { levelName: '', pathName: '' },
    { levelName: '', pathName: '' },
  ];
}
fs.writeFileSync('src/data/pipe.json', JSON.stringify({ ...sample, source: path.basename(file) }, null, 1));
console.log(`已写入 src/data/pipe.json（${sample.objects.length} 个对象：实体 + 连接组件）`);
