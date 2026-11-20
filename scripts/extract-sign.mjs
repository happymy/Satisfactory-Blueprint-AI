// 从一张真实蓝图里采一个标牌样本（生成器把文字写进 Name 槽）
//
// 用法: node scripts/extract-sign.mjs "<蓝图.sbp>" [类名] [输出文件]
// 默认采 4×1 小牌 → src/data/sign.json；Huge 牌用类名 Build_StandaloneWidgetSign_Huge_C + 输出 src/data/sign-huge.json
// 默认用 4×1 的立式标牌 Build_StandaloneWidgetSign_SmallVeryWide_C：
// 一行放得下"物品 ×用量"，脚下有立柱，直接立在地板上。
import fs from 'node:fs';
import path from 'node:path';
import { Parser } from '@etothepii/satisfactory-file-parser';

const file = process.argv[2];
const want = process.argv[3] ?? 'Build_StandaloneWidgetSign_SmallVeryWide_C';
const outFile = process.argv[4] ?? 'src/data/sign.json';
if (!file) {
  console.error('用法: node scripts/extract-sign.mjs "<蓝图.sbp>" [类名] [输出文件]');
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
const sign = bp.objects.find((o) => cls(o) === want && o.transform);
if (!sign) {
  console.error(`蓝图里没有 ${want}`);
  process.exit(1);
}
// 只留"长相"和"文本槽位"：文本内容、位置、实例名由生成器改写
const sample = structuredClone(sign);
sample.instanceName = `Persistent_Level:PersistentLevel.${want}_0`;
// 保留全部文本槽：小牌(4×1)=Name/Label，Huge=Name/Other_0/Other_1；生成器只写存在的槽。
for (const v of sample.properties.mPrefabTextElementSaveData.values) v.properties.Text.value = '';
sample.transform.translation = { x: 0, y: 0, z: 0 };
sample.transform.rotation = { x: 0, y: 0, z: 0, w: 1 };
const out = {
  sample,
  className: want,
  source: path.basename(file),
};
// 结构体数组的 tag 必须完整：新版本存档解析出来没有 structTag，写回旧版格式会崩
// （binarySize 由游戏按内容重算，这里留 0 即可——带子样条也是这么处理的）。
for (const v of Object.values(sample.properties)) {
  if (v?.type !== 'ArrayProperty' || v.structTag) continue;
  const subtype = v.propertyTagType?.children?.[0]?.children?.[0]?.name;
  if (!subtype) continue;
  v.structTag = {
    propertyName: v.name,
    binarySize: 0,
    propertyTagType: { name: 'StructProperty', children: [{ name: subtype, children: [] }] },
    propertyType: 'StructProperty',
    index: 0,
    subtype,
    structGuid: [0, 0, 0, 0],
  };
}
// ByteProperty 要带枚举名（新版本存档解析出来只剩 value）
const normalizeByte = (props) => {
  for (const v of Object.values(props ?? {})) {
    if (v?.type === 'ByteProperty' && v.value && v.value.type === undefined) v.value.type = 'None';
    if (v?.type === 'StructProperty') normalizeByte(v.value?.properties);
    if (v?.values) for (const x of v.values) normalizeByte(x?.properties);
  }
};
normalizeByte(sample.properties);
fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log(`已写入 ${outFile}（${want}，${sample.properties.mPrefabTextElementSaveData.values.length} 个文本槽位）`);
