// 物流节点自检：连线必须全部轴对齐、树要覆盖所有叶子、节点互不重叠。
import { mergeChain, splitFan, makeNode, nodePort } from '../src/lib/bus.js';
import { rotatePort, machinePorts } from '../src/lib/belt.js';
import fs from 'node:fs';

const ports = JSON.parse(fs.readFileSync('src/data/ports.json', 'utf8'));
const SPLIT = '/Game/FactoryGame/Buildable/Factory/CA_Splitter/Build_ConveyorAttachmentSplitter.Build_ConveyorAttachmentSplitter_C';
const MERGE = '/Game/FactoryGame/Buildable/Factory/CA_Merger/Build_ConveyorAttachmentMerger.Build_ConveyorAttachmentMerger_C';
const splitPorts = machinePorts(ports, SPLIT).map((p) => rotatePort(p, 90));
const mergePorts = machinePorts(ports, MERGE).map((p) => rotatePort(p, 0));

const problems = [];
const axis = (points, label) => {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.abs(a.x - b.x) > 1e-6 && Math.abs(a.y - b.y) > 1e-6) {
      problems.push(`${label} 第 ${i} 段斜了：(${a.x},${a.y}) → (${b.x},${b.y})`);
    }
  }
};

// 4 个上游，间距 1200，输出口朝北
const producers = [0, 1, 2, 3].map((i) => ({
  port: { name: 'Output0', pos: { x: i * 1200, y: 800, z: 100 }, dir: 'north' },
  flow: 30,
}));
const merge = mergeChain(producers, mergePorts, { y: 1400 });
for (const e of merge.edges) axis(e.points, '合流');
if (merge.nodes.length !== 3) problems.push(`合流器数量 ${merge.nodes.length} ≠ 3`);
if (merge.out.dir !== 'east') problems.push(`合流输出朝向 ${merge.out.dir} ≠ east`);
if (merge.edges.reduce((n, e) => Math.max(n, e.flow), 0) !== 120) problems.push('链条最大流量不是 120');

// 6 个下游口，间距 1200，输入口朝北
const leaves = [0, 1, 2, 3, 4, 5].map((i) => ({
  port: { name: 'Input0', pos: { x: i * 1200, y: 6000, z: 100 }, dir: 'north' },
  flow: 20,
}));
const fan = splitFan(leaves, splitPorts, {});
for (const e of fan.edges) axis(e.points, '分流');
const covered = new Set(fan.edges.filter((e) => e.to.dir === 'north').map((e) => e.to.pos.x));
for (const l of leaves) if (!covered.has(l.port.pos.x)) problems.push(`叶子 x=${l.port.pos.x} 没接到`);

// 同层节点不许挤在一起（分流器半宽 100，留 100 余量）
const byLevel = new Map();
for (const n of fan.nodes) {
  const key = n.y;
  byLevel.set(key, [...(byLevel.get(key) ?? []), n.x].sort((a, b) => a - b));
}
for (const [y, xs] of byLevel) {
  for (let i = 1; i < xs.length; i++) {
    if (xs[i] - xs[i - 1] < 400) problems.push(`y=${y} 层节点 x=${xs[i - 1]} 与 ${xs[i]} 太近`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(
  `物流节点自检通过：合流 ${merge.nodes.length} 台 / 分流 ${fan.nodes.length} 台（深 ${fan.depth}）`,
);
