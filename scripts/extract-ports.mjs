// 端口偏移提取：端口坐标不存于蓝图/存档，从"带子端点的世界坐标"反推每种机器每个端口的相对位置。
// 用法: node scripts/extract-ports.mjs "<存档.sav|蓝图目录>" [...]   → src/data/ports.json
// 蓝图目录会递归读全部 .sbp（样本远比单个存档多，分流器这类端口才够可靠）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Parser } = createRequire(import.meta.url)('@etothepii/satisfactory-file-parser');
const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const savs = process.argv.slice(2);
if (!savs.length) {
  console.error('用法: node scripts/extract-ports.mjs "<存档.sav>" ["<存档2.sav>" ...]');
  process.exit(2);
}
const OUT = 'src/data/ports.json';

// 四元数/向量工具（UE 是左手系、Z 向上，这里只做刚体变换，不改手性）
const applyQuat = (q, v) => {
  const { x, y, z, w } = q;
  const ix = w * v.x + y * v.z - z * v.y;
  const iy = w * v.y + z * v.x - x * v.z;
  const iz = w * v.z + x * v.y - y * v.x;
  const iw = -x * v.x - y * v.y - z * v.z;
  return {
    x: ix * w + iw * -x + iy * -z - iz * -y,
    y: iy * w + iw * -y + iz * -x - ix * -z,
    z: iz * w + iw * -z + ix * -y - iy * -x,
  };
};
const toWorld = (t, p) => {
  const r = applyQuat(t.rotation, { x: p.x * t.scale3d.x, y: p.y * t.scale3d.y, z: p.z * t.scale3d.z });
  return { x: r.x + t.translation.x, y: r.y + t.translation.y, z: r.z + t.translation.z };
};
const toLocal = (t, w) => {
  const d = { x: w.x - t.translation.x, y: w.y - t.translation.y, z: w.z - t.translation.z };
  const q = { x: -t.rotation.x, y: -t.rotation.y, z: -t.rotation.z, w: t.rotation.w };
  const r = applyQuat(q, d);
  return { x: r.x / t.scale3d.x, y: r.y / t.scale3d.y, z: r.z / t.scale3d.z };
};

const samples = new Map(); // "typePath|component" → [{x,y,z}]
const addSample = (typePath, component, local) => {
  const key = `${typePath}|${component}`;
  if (!samples.has(key)) samples.set(key, []);
  samples.get(key).push(local);
};

// 多个存档可以叠加（不同存档接的端口不同，合起来覆盖率更高）
const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

for (const input of savs) {
let buf = null;
const isSav = input.endsWith('.sav');
if (isSav) buf = fs.readFileSync(input);
let objects;
let label = path.basename(input);
if (input.endsWith('.sav')) {
  const save = Parser.ParseSave(
    label.replace(/\.sav$/i, ''),
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    { throwErrors: true },
  );
  objects = Object.values(save.levels).flatMap((l) => l.objects ?? []);
} else {
  // 目录：递归读全部 .sbp
  const files = (fs.statSync(input).isDirectory() ? walk(input) : [input]).filter((f) => f.endsWith('.sbp'));
  objects = [];
  for (const file of files) {
    const cfg = file.replace(/\.sbp$/i, '.sbpcfg');
    if (!fs.existsSync(cfg)) continue;
    try {
      const bp = Parser.ParseBlueprintFiles(
        path.basename(file, '.sbp'),
        toArrayBuffer(fs.readFileSync(file)),
        toArrayBuffer(fs.readFileSync(cfg)),
        { throwErrors: true },
      );
      objects.push(...bp.objects);
    } catch {
      // 旧版本蓝图跳过
    }
  }
  label = `${label}（${files.length} 份蓝图）`;
}
const byName = new Map(objects.map((o) => [o.instanceName, o]));
const kidsByParent = new Map();
for (const o of objects) {
  if (!o.parentEntityName) continue;
  if (!kidsByParent.has(o.parentEntityName)) kidsByParent.set(o.parentEntityName, []);
  kidsByParent.get(o.parentEntityName).push(o);
}
console.log(`${label}: 对象 ${objects.length}`);

for (const belt of objects) {
  if (belt.type !== 'SaveEntity' || !belt.properties?.mSplineData?.values) continue;
  const spline = belt.properties.mSplineData.values;
  if (spline.length < 2) continue;
  const first = spline[0].properties.Location.value;
  const last = spline[spline.length - 1].properties.Location.value;
  const kids = kidsByParent.get(belt.instanceName) ?? [];
  // 带子/管道的两个连接组件以 0/1 结尾：0 对应样条首点，1 对应末点
  for (const kid of kids) {
    if (!/FGFactoryConnectionComponent|FGPipeConnectionComponent/.test(kid.typePath)) continue;
    const index = kid.instanceName.match(/([01])$/)?.[1];
    if (index === undefined) continue;
    const ref = kid.properties?.mConnectedComponent?.value?.pathName;
    if (!ref) continue;
    const dot = ref.lastIndexOf('.');
    const owner = byName.get(ref.slice(0, dot));
    const component = ref.slice(dot + 1);
    // 只收"被连接的建筑"端口；带子串带子、管串管没有价值
    if (!owner?.transform || !owner.typePath.includes('/Buildable/')) continue;
    if (/ConveyorBelt|Pipeline\/Build_Pipeline\./.test(owner.typePath)) continue;
    const point = index === '0' ? first : last;
    addSample(owner.typePath, component, toLocal(owner.transform, toWorld(belt.transform, point)));
  }
}
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round = (v) => Math.round(v * 10) / 10;

const ports = {};
const report = [];
for (const [key, list] of [...samples].sort()) {
  const [typePath, component] = key.split('|');
  const xs = list.map((p) => p.x);
  const ys = list.map((p) => p.y);
  const zs = list.map((p) => p.z);
  const offset = { x: round(median(xs)), y: round(median(ys)), z: round(median(zs)) };
  // 可靠性：绝大多数样本必须落在中位数 1 cm 内；否则说明这个端口位置随上下文变化（采矿机、升降机）。
  // 90% 是经验线：分流器/合流器有 4~7% 的样本落在 1 cm 外（经升降机接进来的），但中位数稳稳落在 100 cm 网格上。
  const close = list.filter(
    (p) => Math.abs(p.x - offset.x) <= 1 && Math.abs(p.y - offset.y) <= 1 && Math.abs(p.z - offset.z) <= 1,
  ).length;
  const reliable = close / list.length >= 0.9;
  report.push({ typePath, component, count: list.length, close, reliable, offset });
  if (reliable) (ports[typePath] ??= {})[component] = offset;
}

fs.writeFileSync(OUT, JSON.stringify(ports, null, 1) + '\n');

const machineCount = Object.keys(ports).length;
console.log(`建筑 ${machineCount} 类 → ${OUT}`);
for (const r of report.sort((a, b) => a.typePath.localeCompare(b.typePath))) {
  const flag = r.reliable ? '  ' : '✗ ';
  console.log(
    `${flag}${String(r.count).padStart(4)} 次 ${String(Math.round((r.close / r.count) * 100)).padStart(3)}%  ${r.typePath.split('/').pop()} :: ${r.component} ${JSON.stringify(r.offset)}`,
  );
}
const bad = report.filter((r) => !r.reliable);
if (bad.length) {
  console.log(`\n不可靠端口 ${bad.length} 个（随上下文变化，未写入）：`);
  for (const r of bad) console.log(`   ${r.typePath.split('/').pop()} :: ${r.component}（${r.close}/${r.count} 一致）`);
}
