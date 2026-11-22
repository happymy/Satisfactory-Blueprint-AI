// 管道：**一条折线一根 Build_Pipeline_C**（Mk2 600/min）。
//
// 骨架来自 src/data/pipe.json（真实蓝图里的 1 根 4 m 直管），样条点与连接关系由这里重建：
// 首点落在 actor 原点，PipelineConnection0 = 样条首点、PipelineConnection1 = 末点。
// 超过单根上限（实测 5600 cm）时按段切开，段间首尾相接。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { connect, splinePath, splitPolyline, splitVertical } from './belt.js';

const SAMPLE = (() => {
  // 统一升到 Mk2（600/min）：低档管在 250% 时钟下会卡流量
  const s = JSON.parse(fs.readFileSync(new URL('../data/pipe.json', import.meta.url), 'utf8'));
  const from = s.objects[0].instanceName;
  const to = from.replace('Build_Pipeline_C_', 'Build_PipelineMK2_C_');
  s.objects = JSON.parse(JSON.stringify(s.objects).split(from).join(to));
  for (const o of s.objects) {
    if (o.typePath === '/Game/FactoryGame/Buildable/Factory/Pipeline/Build_Pipeline.Build_Pipeline_C') {
      o.typePath = '/Game/FactoryGame/Buildable/Factory/PipelineMk2/Build_PipelineMK2.Build_PipelineMK2_C';
    }
    if (o.properties?.mBuiltWithRecipe) {
      o.properties.mBuiltWithRecipe.value.pathName =
        '/Game/FactoryGame/Recipes/Buildings/Recipe_PipelineMK2.Recipe_PipelineMK2_C';
    }
  }
  return s;
})();
const MAX_PIPE = 5000;
// 弯的大小由切角腿长决定：`学习 蓝图01.sbp` 实测 74~92 cm，切线 173 / 弦 156。
const PIPE_LEG_K = 1.15; // 切向模长 = 1.15 × 相邻弦（人类 173/156 = 1.11）
// 90° 拐角切 45° 的腿长：人类是 1.1 m×1.2 m，斜段弦长 156 cm，渲染半径 ≈ 弦/1.4 ≈ 83 cm。
const PIPE_CHAMFER = 110;
// 每条腿的最小长度：切角 + 切线要地方放（280 → c2 一律 110，每个弯半径都是 ~83，看着一样大）。
const MIN_LEG = 280;
// 收尾要求的真实渲染半径：人类蓝图 `学习 蓝图01.sbp` 是 74~92，取 90 当目标。
const PIPE_MIN_R = 90;
// 节点切线与「到相邻节点的方向」的余弦低于这个值 = 样条在这一节里要硬拐 >70°（渲染成尖点）。
const CUSP_COS = 0.34;
const START = 'PipelineConnection0';
const END = 'PipelineConnection1';

// 一网一色：颜色跟着介质走，照现实化工管道的色标习惯（水天蓝、酸黄、油棕、气体浅灰蓝…），
// 同一种液体/气体在任何块里都是同一个颜色。用 Custom 色卡写死 RGB。
const SWATCH = '/Game/FactoryGame/Buildable/-Shared/Customization/Swatches/';
// 管道染色表：必须与 paint-fluids.js 的 FLUID_COLOR 数值完全一致（同种液体全图一色）——
// 布局阶段用 FLUID_COLOR 染自带管、布线阶段(addPipes)用本表染新增管，两套不一致会让玩家看到乱色。
export const FLUID_RGB = {
  water: [0.20, 0.65, 0.95], // 天蓝
  'crude-oil': [0.08, 0.08, 0.08], // 黑
  'heavy-oil-residue': [0.55, 0.25, 0.85], // 紫
  fuel: [1.00, 0.55, 0.10], // 橘
  'turbofuel': [0.95, 0.15, 0.15], // 红
  'rocket-fuel': [0.95, 0.20, 0.10], // 红黄相间（单色近似）
  'liquid-biofuel': [0.20, 0.85, 0.25], // 绿
  'alumina-solution': [0.95, 0.95, 0.95], // 白
  'sulfuric-acid': [0.95, 0.90, 0.15], // 黄
  'nitric-acid': [0.98, 0.95, 0.60], // 淡黄
  'nitrogen-gas': [0.75, 0.78, 0.82], // 银
  'excited-photonic-matter': [0.10, 0.90, 0.90], // 青
  'dark-matter-residue': [0.95, 0.35, 0.70], // 粉
  'ionized-fuel': [0.98, 0.98, 0.80], // 白黄
};
FLUID_RGB['liquid-turbofuel'] = FLUID_RGB['turbofuel'];


const paint = (actor, item) => FLUID_RGB[item] && paintPipe(actor, FLUID_RGB[item]);

/** 给一根管子刷成指定 RGB（Custom 色卡）。pair=[r,g,b,r,g,b] 时写 Primary+Secondary 双色。 */
export function paintPipe(actor, rgb, pair) {
  const colorSlot = (name, c) => ({
    type: 'StructProperty',
    name,
    propertyTagType: {
      name: 'StructProperty',
      children: [{ name: 'LinearColor', children: [{ name: '/Script/CoreUObject', children: [] }] }],
    },
    flags: 8,
    value: { r: c[0], g: c[1], b: c[2], a: 1 },
  });
  const props = { PrimaryColor: colorSlot('PrimaryColor', rgb) };
  if (pair && pair.length >= 6) props.SecondaryColor = colorSlot('SecondaryColor', pair.slice(3, 6));
  actor.properties.mCustomizationData = {
    type: 'StructProperty',
    name: 'mCustomizationData',
    propertyTagType: {
      name: 'StructProperty',
      children: [{ name: 'FactoryCustomizationData', children: [{ name: '/Script/FactoryGame', children: [] }] }],
    },
    value: {
      type: 'FactoryCustomizationData',
      properties: {
        SwatchDesc: {
          type: 'ObjectProperty',
          name: 'SwatchDesc',
          propertyTagType: { name: 'ObjectProperty', children: [] },
          value: { levelName: '', pathName: `${SWATCH}SwatchDesc_Custom.SwatchDesc_Custom_C` },
        },
        OverrideColorData: {
          type: 'StructProperty',
          name: 'OverrideColorData',
          propertyTagType: {
            name: 'StructProperty',
            children: [
              { name: 'FactoryCustomizationColorSlot', children: [{ name: '/Script/FactoryGame', children: [] }] },
            ],
          },
          value: { type: 'FactoryCustomizationColorSlot', properties: props },
        },
      },
    },
  };
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
const scale = (v, k) => ({ x: v.x * k, y: v.y * k, z: v.z * k });

/**
 * 管道走线 → 样条节点，照抄人类蓝图（`学习 蓝图01.sbp` 实测：弦 156 cm / 切线 173 cm / 最小半径 79）。
 * 1. **先抹掉 1 m 级的锯齿**：斜向走线在 1 m 栅格上是一串 90° 台阶，不抹掉的话每个台阶只有
 *    1 m 腿长，切角切不出半径（实测半径 13 cm，看着就是断的）。
 * 2. **90° 拐角切 45°**：拐点沿两边各退 c=110 cm，留出一段斜线（"转弯前后留出一段距离"）。
 * 3. **每个节点的 arrive 与 leave 同向**（C1 连续）：方向取**自己那条腿**的方向，
 *    90° 的转向整个发生在斜段里 —— 人类的节点就是 `leave 沿进来的腿、arrive 沿出去的腿`。
 *    切向模长 1.15×弦（人类 173/156=1.11），上限 1.65R。半径≈弦/1.4≈83 cm，和人类 74~92 一档。
 *    之前 arrive/leave 各指一条腿（C0），游戏画出来节点处是个折角。
 * 4. 端口那两点切线 1 cm（人类蓝图全是这么写；写 0 游戏会当"自动"重算）。
 */
export function pipePath(points) {
  const u = (a, b) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dy, dz) || 1;
    return { x: dx / l, y: dy / l, z: dz / l };
  };
  // 去重合点（<60 cm）与共线点
  const pts = [];
  for (const p of points) {
    if (pts.length && dist(pts.at(-1), p) < 60) continue;
    if (pts.length >= 2) {
      const a = pts.at(-2);
      const b = pts.at(-1);
      if (u(a, b).x * u(b, p).x + u(a, b).y * u(b, p).y + u(a, b).z * u(b, p).z > 0.9999) {
        pts[pts.length - 1] = p;
        continue;
      }
    }
    pts.push(p);
  }
  // 抹锯齿：拐点离 a→c 的垂距 <100 cm 就直接并掉（1 m 台阶、S 形小碎步）。
  // 端口两侧那两点不并 —— 并掉之后进管方向就变成斜的，接口处看着是斜插。
  for (let guard = 0; guard < 500; guard++) {
    let cut = -1;
    for (let i = 2; i < pts.length - 2 && cut < 0; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const c = pts[i + 1];
      const ac = dist(a, c);
      if (ac < 60 || ac > 2500) continue;
      const uac = u(a, c);
      const ab = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
      const t = ab.x * uac.x + ab.y * uac.y + ab.z * uac.z;
      const perp = Math.hypot(ab.x - uac.x * t, ab.y - uac.y * t, ab.z - uac.z * t);
      if (perp < 100) cut = i;
    }
    if (cut < 0) break;
    pts.splice(cut, 1);
  }
  // 短腿抹平：切角得有地方放 —— 半径 90 的弯，两条腿各要留出 ~250 cm，
  // 否则 c2 被腿长夹小，切出来的弯只有 20~58 cm（总线19 实测 367 根弯管里 256 根 <90）。
  // 这里把「腿太短」的拐点直接并掉（偏离折线 ≤ 那条短腿，1 m 栅格上本来就有余量）；
  // 端口两侧那两点不并，并了进管方向就歪，接口处成斜插。
  const thin = () => {
    for (let guard = 0; guard < 500; guard++) {
      let drop = -1;
      let worst = MIN_LEG;
      for (let i = 2; i < pts.length - 2; i++) {
        const leg = Math.min(dist(pts[i - 1], pts[i]), dist(pts[i], pts[i + 1]));
        if (leg < worst) {
          worst = leg;
          drop = i;
        }
      }
      if (drop < 0) break;
      pts.splice(drop, 1);
    }
  };
  thin();
  // 端口那一段太短：切角没地方放，只能切出 r≈35 的尖弯（实测 104919：62 cm 的段配出 r=1）。
  // 管子本来就该沿端口轴离口，把这一段的远端沿轴推到 MIN_LEG 之外 —— 这也是
  // 「转弯前后留一段直管」要的东西。必须放在抹锯齿/抹短腿之后：那时邻居才定了，
  // 拿旧邻居判「会不会拧成回头路」会被后来的并点骗过去（实测端口旁 U 形推成 r=1 的尖刺）。
  if (pts.length >= 4) {
    const push = (i, j, k, flip) => {
      if (dist(pts[i], pts[j]) >= MIN_LEG) return;
      const d = u(pts[j], pts[i]);
      const np = { x: pts[j].x + d.x * MIN_LEG, y: pts[j].y + d.y * MIN_LEG, z: pts[j].z + d.z * MIN_LEG };
      // 推出去那一点本身不能是急折（推点上一节只剩百来厘米，样条在那儿拐不回来）。
      // 注意 flip 端「出去」的方向是背对端口（-d），写成 d 会把 136° 的回头路判成好弯。
      const a = flip ? u(pts[k], np) : d;
      const b = flip ? { x: -d.x, y: -d.y, z: -d.z } : u(np, pts[k]);
      if (a.x * b.x + a.y * b.y + a.z * b.z < -0.5) return;
      pts[i] = np;
    };
    push(1, 0, 2, false);
    push(pts.length - 2, pts.length - 1, pts.length - 3, true);
    thin();
  }
  if (pts.length < 2) return [];
  // 切 45°：每个拐点拆成两个点，切线方向分别沿进、出的腿。
  // 折返（>150°）切不出弧——两个切点会面对面挤成回环（实测半径 0.2 cm），
  // 这种拐点保留原样、切线各沿一条腿（C0 直角），路由层本来就该避免这种回头路。
  const cut = [{ p: pts[0], dirIn: u(pts[0], pts[1]), dirOut: u(pts[0], pts[1]) }];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const uIn = u(a, b);
    const uOut = u(b, c);
    if (uIn.x * uOut.x + uIn.y * uOut.y + uIn.z * uOut.z < -0.866) {
      cut.push({ p: b, dirIn: uIn, dirOut: uOut });
      continue;
    }
    const c2 = Math.min(PIPE_CHAMFER, Math.min(dist(a, b), dist(b, c)) / 2.5);
    cut.push({ p: { x: b.x - uIn.x * c2, y: b.y - uIn.y * c2, z: b.z - uIn.z * c2 }, dirIn: uIn, dirOut: uIn });
    cut.push({ p: { x: b.x + uOut.x * c2, y: b.y + uOut.y * c2, z: b.z + uOut.z * c2 }, dirIn: uOut, dirOut: uOut });
  }
  const uEnd = u(pts.at(-2), pts.at(-1));
  cut.push({ p: pts.at(-1), dirIn: uEnd, dirOut: uEnd });
  // 再并一遍贴脸点
  const nodesAt = [];
  for (const n of cut) if (!nodesAt.length || dist(nodesAt.at(-1).p, n.p) >= 60) nodesAt.push(n);
  // 兜底一：切线与「它到相邻节点的方向」差太多 = 样条要在这一节里硬拐 90°，渲染成 r≈0 的尖点。
  // 并掉贴脸点时经常出现（两个拐角挨得近，一个切点被吃掉，剩下的节点切线指向已经消失的那条腿：
  // 实测 104787 的 (60,150) 切线朝 +x、下一节点却在 +y 方向 47 m 外）。这种节点并掉，留直段。
  for (let guard = 0; guard < 200 && nodesAt.length > 2; guard++) {
    let bad = -1;
    for (let i = 1; i < nodesAt.length - 1 && bad < 0; i++) {
      const n = nodesAt[i];
      const dIn = u(nodesAt[i - 1].p, n.p);
      const dOut = u(n.p, nodesAt[i + 1].p);
      const a = n.dirIn.x * dIn.x + n.dirIn.y * dIn.y + n.dirIn.z * dIn.z;
      const b = n.dirOut.x * dOut.x + n.dirOut.y * dOut.y + n.dirOut.z * dOut.z;
      if (a < CUSP_COS || b < CUSP_COS) bad = i;
    }
    if (bad < 0) break;
    nodesAt.splice(bad, 1);
  }
  if (nodesAt.length < 2) return [];
  const finalize = () =>
    nodesAt.map((n, i) => {
      const { p } = n;
      const prev = nodesAt[i - 1]?.p;
      const next = nodesAt[i + 1]?.p;
      // 每条腿的切线模长按**自己那条弦**取（1.15 × 该弦，人类蓝图 173/156 = 1.11），端点也一样、不设上限：
      // - 以前两端共用一个 1.15×min(两条腿)，短腿会把长腿那头的切线也压到几百厘米，
      //   样条只能在端口附近把角度差压完 —— 实测 104787：110 cm 的腿配 4791 cm 的段，r=27。
      // - 以前端点写 min(50, 0.3×弦)、内部还有 165 的上限，长段上切线比弦短一两个数量级 ——
      //   实测 105286：3940 cm 的段配 50 cm 切线，r=4；105434：4440 的段配 165，r=4。
      // 切线沿弦时曲线本来就是直线，模长只影响参数化，所以上限只会帮倒忙。
      if (!prev) return { p, arrive: scale(n.dirOut, 1), leave: scale(n.dirOut, PIPE_LEG_K * dist(p, next)) };
      if (!next) return { p, arrive: scale(n.dirIn, PIPE_LEG_K * dist(prev, p)), leave: scale(n.dirIn, 1) };
      return {
        p,
        arrive: scale(n.dirIn, PIPE_LEG_K * dist(prev, p)),
        leave: scale(n.dirOut, PIPE_LEG_K * dist(p, next)),
      };
    });
  // 兜底：按**渲染出来的真实曲率半径**收尾。拐角在 1 m 栅格上挨得太近时，切角/并点会留下
  // 切线指向已消失那条腿的节点 —— 样条只能在几十厘米里拐过去，渲染成 r<20 的尖点（总线23 还有 112 根）。
  // 这里逐段量半径，最糟那段并掉一个内部节点（腿变长 → 半径变大），直到 ≥ PIPE_MIN_R。
  // 只并两条腿都短的节点：并长腿会把管子从走廊里拽出来、切进机器。两端是端口，永不动。
  let out = finalize();
  for (let guard = 0; guard < 40 && out.length > 2; guard++) {
    const cur = splineMinRadius(out);
    if (cur >= PIPE_MIN_R) break;
    // 只有「并掉之后半径真的变大」才并 —— 并点会让剩下的节点切线跟新弦对不上，
    // 有的节点并掉反而把样条拧成回环（实测 110° 急折 35 → 1）。
    let best = -1;
    let bestR = cur;
    for (let i = 1; i < nodesAt.length - 1; i++) {
      if (dist(nodesAt[i - 1].p, nodesAt[i].p) + dist(nodesAt[i].p, nodesAt[i + 1].p) > 1200) continue;
      const [gone] = nodesAt.splice(i, 1);
      const r = splineMinRadius(finalize());
      nodesAt.splice(i, 0, gone);
      if (r > bestR) {
        bestR = r;
        best = i;
      }
    }
    if (best < 0) break;
    nodesAt.splice(best, 1);
    out = finalize();
  }
  return out;
}

/**
 * 一根（或一串）管道铺在 points 上，并接到两端端口。
 * link 的 from/to 可以为 null —— 那是留在蓝图边上的对外接口（比如外部进水）。
 * @param {{points: {x:number,y:number,z:number}[], from: ?{entity: object, port: string}, to: ?{entity: object, port: string}}} link
 */
export function addPipes(schema, { links, serial }) {
  const pipes = [];
  const pumps = [];
  const problems = [];

  for (const link of links) {
    const points = dedupe(link.points);
    if (points.length < 2) {
      problems.push('管道走线不足两个点');
      continue;
    }
    // 横平竖直：水平段一根根直管，竖直段单独一根竖管（游戏里就是竖着走的管）
    // curve=true：竖直段不切开，整条折线按 3D 圆角走一根管（接口测试里对比用）
    let prev = link.from?.entity ? { entity: link.from.entity, port: link.from.port } : null;
    for (const piece of link.curve ? [{ kind: 'belt', pts: points }] : splitVertical(points)) {
      // 副产物优先：上升的竖直段中点插泵（低→高必须有泵），竖管切成上下两根串在泵两侧。
      if (link.pump && piece.kind === 'lift' && piece.b.z > piece.a.z) {
        const mid = { x: piece.a.x, y: piece.a.y, z: (piece.a.z + piece.b.z) / 2 };
        const pump = buildPump(schema, { position: mid, serial: serial(), item: link.item });
        if (pump) {
          const lower = buildPipe(schema, { path: splinePath([piece.a, mid]), serial: serial(), item: link.item });
          const upper = buildPipe(schema, { path: splinePath([mid, piece.b]), serial: serial(), item: link.item });
          if (prev) connect(schema, prev.entity, prev.port, lower, START);
          connect(schema, lower, END, pump, pump.ports.inp.name);
          connect(schema, pump, pump.ports.out.name, upper, START);
          prev = { entity: upper, port: END };
          pipes.push(lower, upper);
          pumps.push(pump);
          continue;
        }
      }
      const chain =
        piece.kind === 'lift'
          ? [buildPipe(schema, { path: splinePath([piece.a, piece.b]), serial: serial(), item: link.item })]
          : splitPolyline(piece.pts, MAX_PIPE, { corners: false })
              .map((pts) => {
                const path = pipePath(pts);
                return path.length ? buildPipe(schema, { path, serial: serial(), item: link.item }) : null;
              })
              .filter(Boolean);
      if (!chain.length) continue;
      for (let i = 0; i < chain.length - 1; i++) connect(schema, chain[i], END, chain[i + 1], START);
      if (prev) connect(schema, prev.entity, prev.port, chain[0], START);
      prev = { entity: chain.at(-1), port: END };
      pipes.push(...chain);
    }
    if (prev && link.to?.entity) connect(schema, prev.entity, prev.port, link.to.entity, link.to.port);
  }

  return {
    pipes,
    pumps,
    problems,
    stats: {
      pipes: pipes.length,
      pumps: pumps.length,
      length: pipes.reduce((n, p) => n + p.length, 0),
      open: links.filter((l) => !l.from?.entity || !l.to?.entity).length,
    },
  };
}

const dedupe = (points) =>
  points.filter(
    (p, i) =>
      i === 0 ||
      Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y, p.z - points[i - 1].z) > 25,
  );

/**
 * 样条的最小曲率半径（采样 Hermite，游戏画的就是这条曲线）。
 * 直线段返回 Infinity；退化段（切线为 0 或节点重合）返回 0。
 */
export function splineMinRadius(nodes) {
  const cross = (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  });
  const norm = (v) => Math.hypot(v.x, v.y, v.z);
  let min = Infinity;
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    const n = Math.max(16, Math.ceil(dist(a.p, b.p) / 2));
    for (let k = 0; k <= n; k++) {
      const s = k / n;
      const s2 = s * s;
      const s3 = s2 * s;
      const w0 = [2 * s3 - 3 * s2 + 1, s3 - 2 * s2 + s, -2 * s3 + 3 * s2, s3 - s2];
      const w1 = [6 * s2 - 6 * s, 3 * s2 - 4 * s + 1, -6 * s2 + 6 * s, 3 * s2 - 2 * s];
      const w2 = [12 * s - 6, 6 * s - 4, -12 * s + 6, 6 * s - 2];
      const at = (w) => ({
        x: w[0] * a.p.x + w[1] * a.leave.x + w[2] * b.p.x + w[3] * b.arrive.x,
        y: w[0] * a.p.y + w[1] * a.leave.y + w[2] * b.p.y + w[3] * b.arrive.y,
        z: w[0] * a.p.z + w[1] * a.leave.z + w[2] * b.p.z + w[3] * b.arrive.z,
      });
      const v = at(w1);
      const acc = at(w2);
      const vn = norm(v);
      const cn = norm(cross(v, acc));
      if (vn < 1e-6) return 0;
      if (cn < 1e-9) continue;
      min = Math.min(min, (vn * vn * vn) / cn);
    }
  }
  return min;
}

/**
 * 兜底修**所有**管道的样条（含模板自带的老管）。模板里两种病灶：
 * - 短段配超长切线（实测 155 cm 的段配 1001 cm 切线），Hermite 冲过头再绕回来 —— 渲染成回环，
 *   游戏里看就是管子断了。切线模长压到 1.5×相邻节点间距（和 belt.js 的 clampTangents 同口径）。
 * - 只有两个点的管，切线不沿弦，整根被拉成一个鼓包（实测 r=35）。两点管的切线一律沿弦。
 * 节点位置一律不动（端口还在原处），只改切线。返回改了几处，便于日志。
 */
export function repairPipeSplines(objects, { factor = 1.5 } = {}) {
  let fixed = 0;
  for (const o of objects) {
    const cls = (o.typePath ?? '').split('.').pop() ?? '';
    if (!/^Build_Pipeline(MK2)?_C$/.test(cls)) continue;
    const nodes = o.properties?.mSplineData?.values;
    if (!nodes?.length) continue;
    const at = (n) => n.properties.Location.value;
    if (nodes.length === 2) {
      const a = at(nodes[0]);
      const b = at(nodes[1]);
      const chord = { x: (b.x - a.x) * 0.35, y: (b.y - a.y) * 0.35, z: (b.z - a.z) * 0.35 };
      for (const [n, key] of [
        [nodes[0], 'LeaveTangent'],
        [nodes[1], 'ArriveTangent'],
      ]) {
        const t = n.properties?.[key]?.value;
        if (!t) continue;
        if (Math.hypot(t.x - chord.x, t.y - chord.y, t.z - chord.z) > 1) fixed++;
        t.x = chord.x;
        t.y = chord.y;
        t.z = chord.z;
      }
    }
    for (let i = 0; i < nodes.length; i++) {
      const cur = at(nodes[i]);
      for (const [key, j] of [
        ['LeaveTangent', i + 1],
        ['ArriveTangent', i - 1],
      ]) {
        const nb = nodes[j];
        const t = nodes[i].properties?.[key]?.value;
        if (!nb || !t) continue;
        const lim = dist(cur, at(nb)) * factor;
        const l = Math.hypot(t.x, t.y, t.z);
        if (l <= lim) continue;
        const k = lim / l;
        t.x *= k;
        t.y *= k;
        t.z *= k;
        fixed++;
      }
    }
  }
  return fixed;
}

// 副产物液体优先消耗：在管道交汇处加泵。泵样本 src/data/pump.json（Mk2 真实蓝图提取）。
// 泵的 Connection0=入口、Connection1=出口，竖直放在爬升段；染色与管一致。
const PUMP_SAMPLE = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../data/pump.json', import.meta.url), 'utf8')); }
  catch { return null; }
})();
export function buildPump(schema, { position, serial, item, yaw = 0 }) {
  if (!PUMP_SAMPLE) return null;
  const { objects, instanceName, className } = cloneSample(PUMP_SAMPLE, { serial, position, yaw });
  const actor = objects[0];
  if (item) paint(actor, item);
  return { objects, instanceName, className, kind: 'pump',
    ports: { inp: { name: 'Connection0' }, out: { name: 'Connection1' } } };
}

function buildPipe(schema, { path, serial, item }) {
  const origin = path[0].p;
  const { objects, instanceName, className } = cloneSample(SAMPLE, { serial, position: origin });
  const actor = objects[0];
  paint(actor, item);
  const tpl = actor.properties.mSplineData.values[0];
  actor.properties.mSplineData.values = path.map((node) => {
    const p = structuredClone(tpl);
    p.properties.Location.value = { x: node.p.x - origin.x, y: node.p.y - origin.y, z: node.p.z - origin.z };
    p.properties.LeaveTangent.value = node.leave;
    p.properties.ArriveTangent.value = node.arrive;
    return p;
  });
  // 穿孔表要和样条点一一对应（本阶段不用穿孔件，全部留空）
  if (actor.properties.mSnappedPassthroughs) {
    actor.properties.mSnappedPassthroughs.values = path.map(() => ({ levelName: '', pathName: '' }));
  }
  return {
    objects,
    instanceName,
    className,
    length: path.slice(1).reduce((n, node, i) => n + dist(path[i].p, node.p), 0),
  };
}
