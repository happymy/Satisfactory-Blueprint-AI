// 自检：管道折线抽稀 + 圆角之后，游戏渲染曲线的最小曲率半径必须 ≥ 75 cm。
// 参考：学习 蓝图01.sbp 实测 74~92 cm（人类蓝图的最小转弯半径）。
import { radiusPath, repairPipeSplines } from '../src/lib/pipe.js';

const P = (x, y, z = 0) => ({ x, y, z });
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (v) => Math.hypot(v.x, v.y, v.z);

// 采样 Hermite 样条，取最小曲率半径（这才是游戏里画出来的形状）
function minRadius(nodes) {
  let m = Infinity;
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const n = Math.max(16, Math.ceil(dist(a.p, b.p) / 2));
    for (let k = 0; k <= n; k++) {
      const s = k / n;
      const s2 = s * s;
      const s3 = s2 * s;
      const h0 = [2 * s3 - 3 * s2 + 1, s3 - 2 * s2 + s, -2 * s3 + 3 * s2, s3 - s2];
      const h1 = [6 * s2 - 6 * s, 3 * s2 - 4 * s + 1, -6 * s2 + 6 * s, 3 * s2 - 2 * s];
      const h2 = [12 * s - 6, 6 * s - 4, -12 * s + 6, 6 * s - 2];
      const at = (w) => ({
        x: w[0] * a.p.x + w[1] * a.leave.x + w[2] * b.p.x + w[3] * b.arrive.x,
        y: w[0] * a.p.y + w[1] * a.leave.y + w[2] * b.p.y + w[3] * b.arrive.y,
        z: w[0] * a.p.z + w[1] * a.leave.z + w[2] * b.p.z + w[3] * b.arrive.z,
      });
      const v = at(h1);
      const acc = at(h2);
      const vn = norm(v);
      const cn = norm(cross(v, acc));
      if (vn < 1e-6) return 0;
      if (cn < 1e-9) continue;
      m = Math.min(m, (vn * vn * vn) / cn);
    }
  }
  return m;
}

const cases = [
  ['1 m 栅格台阶', [P(0, 0), P(0, 1000), P(100, 1000), P(100, 2000), P(200, 2000), P(200, 3000)]],
  ['端口 57 cm 短腿', [P(0, 0), P(0, 57), P(-121, 160)]],
  ['接缝前剩 60 cm', [P(0, 0), P(0, 3000), P(0, 3060), P(1000, 3060)]],
  ['真机 110° 急折', [P(7497, 2872, 12400), P(7300, 2900, 12400), P(7300, 2800, 12400), P(7400, 2800, 12400), P(7400, 2600, 12400), P(8000, 2600, 12400), P(8000, 6401, 12400)]],
  ['真机 161° 折返', [P(0, 0), P(-1200, 6), P(-900, 106), P(-600, 106)]],
  ['真机 126° 急折', [P(0, 0, 12400), P(-138, -191, 12400), P(-97, -272, 12400), P(503, -272, 12400)]],
  ['两头都是短腿', [P(0, 0), P(0, 80), P(1000, 80), P(1000, 1200), P(1200, 1200)]],
  ['直角拐弯（应保留）', [P(0, 0), P(0, 1000), P(1000, 1000), P(1000, 2000)]],
];

let bad = 0;
for (const [name, pts] of cases) {
  const nodes = radiusPath(pts);
  const coincident = nodes.some((n, k) => k > 0 && dist(n.p, nodes[k - 1].p) < 1);
  const r = minRadius(nodes);
  const ok = r >= 75 && !coincident;
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}：点 ${pts.length}→节点 ${nodes.length} 重合 ${coincident} 最小曲率半径 ${r > 1e6 ? '直' : r.toFixed(1)}`);
}

// 模板老管的修复：`6 精炼厂.sbp` 里那根 5 节点管（155 cm 的段配 1001 cm 切线 = 渲染成回环）
const raw = [
  [[0, 0, 0], [-0.001, 0, -122.29], [-0.01, 0, -1367.16]],
  [[0, 0, -42.552], [-0.001, 0, -128.338], [-0.01, 0, -1493.656]],
  [[0.01, 0, -197.839], [-0.001, 0, -160.817], [-0.006, 0, -1000.786]],
  [[-99.978, 0, -296.268], [-50, 0, 0], [-160.817, 0, 0]],
  [[-199.978, 0, -296.268], [-1, 0, 0], [-50, 0, 0]],
];
const V = ([x, y, z]) => ({ x, y, z });
const node = ([p, leave, arrive]) => ({
  properties: {
    Location: { value: V(p) },
    LeaveTangent: { value: V(leave) },
    ArriveTangent: { value: V(arrive) },
  },
});
const asPipe = (values) => ({
  typePath: '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C',
  properties: { mSplineData: { values } },
});
const read = (pipe) =>
  pipe.properties.mSplineData.values.map((n) => ({
    p: n.properties.Location.value,
    leave: n.properties.LeaveTangent.value,
    arrive: n.properties.ArriveTangent.value,
  }));

const loop = asPipe(raw.map(node));
const before = minRadius(read(loop));
const fixedCount = repairPipeSplines([loop]);
const after = minRadius(read(loop));
const sameShape = read(loop).every((n, i) => dist(n.p, V(raw[i][0])) < 1e-6) && read(loop).length === raw.length;
const loopOk = before < 5 && fixedCount > 0 && after >= 75 && sameShape;
if (!loopOk) bad++;
console.log(
  `${loopOk ? 'OK  ' : 'FAIL'} 模板老管回环：修复前 ${before.toFixed(0)} → 修复后 ${after.toFixed(0)}（改 ${fixedCount} 处切线，节点 ${sameShape ? '原样' : '被挪动'}）`,
);

// 两点管的鼓包（`6 精炼厂 x3 L4 G2.sbp` 里的 412 cm 管：切线只沿 x，弦其实往下 200）
const bow = asPipe([
  node([[0, 0, 0], [-205.927, 0, 0], [-1, 0, 0]]),
  node([[-360, -4.824, -200], [-1, -0.013, 0], [-205.908, -2.759, 0]]),
]);
const bowBefore = minRadius(read(bow));
repairPipeSplines([bow]);
const bowAfter = minRadius(read(bow));
const bowOk = bowBefore < 75 && bowAfter > 1e6;
if (!bowOk) bad++;
console.log(`${bowOk ? 'OK  ' : 'FAIL'} 两点管鼓包：修复前 ${bowBefore.toFixed(0)} → 修复后 ${bowAfter > 1e6 ? '直' : bowAfter.toFixed(0)}`);

console.log(bad ? `自检失败 ${bad} 条` : '自检通过');
process.exit(bad ? 1 : 0);
