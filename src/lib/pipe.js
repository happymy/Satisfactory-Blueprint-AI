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
// 拐角圆角半径：实测人类蓝图（`学习 蓝图01.sbp`）90° 拐角前后各退 ~100 cm、切线 ~1.6r，
// 渲染曲线的最小曲率半径 74~92 cm。这里按 100 做，不能再小：半径 0 = 零半径折角，
// 游戏画出来管子是断的（之前给管道切 45°，253/380 根管的最小半径 <90 cm）。
const PIPE_RADIUS = 100;
// 圆角要放得下：一段两头都圆角时各吃 r，中间还得留 60 cm 直段
const MIN_LEG = 2 * PIPE_RADIUS + 60;
const START = 'PipelineConnection0';
const END = 'PipelineConnection1';

// 一网一色：老的电池蓝图里颜色跟着介质走（3 条管网 3 个色卡，跨全高不变）。
// 用 Custom 色卡写死 RGB，保证每种介质一个固定、肉眼可辨的颜色；没登记的介质保持默认色。
const SWATCH = '/Game/FactoryGame/Buildable/-Shared/Customization/Swatches/';
const FLUID_RGB = {
  water: [0.16, 0.45, 0.72],
  'crude-oil': [0.06, 0.06, 0.07],
  fuel: [0.72, 0.45, 0.12],
  'heavy-oil-residue': [0.32, 0.24, 0.13],
  'polymer-resin': [0.42, 0.2, 0.55],
  'alumina-solution': [0.78, 0.75, 0.66],
  'sulfuric-acid': [0.72, 0.68, 0.1],
  'nitric-acid': [0.62, 0.16, 0.5],
  'nitrogen-gas': [0.36, 0.62, 0.6],
};

function paint(actor, item) {
  const rgb = FLUID_RGB[item];
  if (!rgb) return;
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
          value: {
            type: 'FactoryCustomizationColorSlot',
            properties: {
              PrimaryColor: {
                type: 'StructProperty',
                name: 'PrimaryColor',
                propertyTagType: {
                  name: 'StructProperty',
                  children: [{ name: 'LinearColor', children: [{ name: '/Script/CoreUObject', children: [] }] }],
                },
                flags: 8,
                value: { r: rgb[0], g: rgb[1], b: rgb[2], a: 1 },
              },
            },
          },
        },
      },
    },
  };
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

/**
 * 抽稀到「每段 ≥ 2r+60 且没有急折」，splinePath 才能给足 r：
 * - 段太短：圆角放不下，会退化成两个重合节点 + 1 cm 切线的零半径折角（管子看着断）；
 * - 急折 >100°：转角越大，1.6r 切线把曲线捏得越尖（实测 r=100 时 90°→99、100°→77、
 *   110°→58、161° 折返→13）。100° 是「不比 学习 蓝图01 的最小半径 74 更小」的上限。
 * 首尾两点不动（那是端口）。
 */
export function smoothForRadius(points, minLeg = MIN_LEG) {
  const out = points.map((p) => ({ ...p }));
  const u = (a, b) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dy, dz) || 1;
    return { x: dx / l, y: dy / l, z: dz / l };
  };
  const SHARP = Math.cos((100 * Math.PI) / 180);
  for (let guard = 0; guard < 500 && out.length > 2; guard++) {
    let cut = -1;
    let short = minLeg;
    for (let i = 1; i < out.length - 1; i++) {
      const a = out[i - 1];
      const b = out[i];
      const c = out[i + 1];
      const ui = u(a, b);
      const uo = u(b, c);
      if (ui.x * uo.x + ui.y * uo.y + ui.z * uo.z < SHARP) {
        cut = i;
        short = -Infinity;
        break;
      }
      const d = Math.min(dist(a, b), dist(b, c));
      if (d < short) {
        short = d;
        cut = i;
      }
    }
    if (cut < 0) break;
    out.splice(cut, 1);
  }
  return out;
}

/**
 * 路径里最紧的那个圆弧半径（只看真拐弯；直线段返回 Infinity）。
 * 圆角两切点距拐点各 r，弦长 = 2r·sin((π-θ)/2) = 2r·cos(θ/2)，θ = 转角。
 */
export function tightestArc(nodes) {
  let min = Infinity;
  for (let i = 1; i < nodes.length - 1; i++) {
    const uIn = nodes[i].leave;
    const uOut = nodes[i + 1].leave;
    const li = Math.hypot(uIn.x, uIn.y, uIn.z);
    const lo = Math.hypot(uOut.x, uOut.y, uOut.z);
    if (li < 1e-6 || lo < 1e-6) return 0;
    const cos = (uIn.x * uOut.x + uIn.y * uOut.y + uIn.z * uOut.z) / (li * lo);
    if (cos > 0.9999) continue;
    const ang = Math.acos(Math.max(-1, Math.min(1, cos)));
    const chord = dist(nodes[i].p, nodes[i + 1].p);
    if (chord < 1) return 0;
    min = Math.min(min, chord / (2 * Math.cos(ang / 2)));
  }
  return min;
}

/**
 * 圆角路径：抽稀到每段 ≥ 2r+60（splinePath 就会给足 r=100），再圆角。
 * 每段都够长时 splinePath 的 r 不会被夹小，也不会退化成零半径折角。
 */
export function radiusPath(points) {
  const path = splinePath(smoothForRadius(points, MIN_LEG), { radius: PIPE_RADIUS });
  if (process.env.PIPE_DEBUG) {
    const r = tightestArc(path);
    const coincident = path.some((n, k) => k > 0 && dist(n.p, path[k - 1].p) < 1);
    if (r < PIPE_RADIUS * 0.9 || coincident) {
      const fmt = (p) => `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`;
      console.error(`PIPE_TIGHT r=${r === Infinity ? '直' : r.toFixed(0)} 重合=${coincident} in=${points.map(fmt).join(' → ')}`);
    }
  }
  return path;
}

/**
 * 一根（或一串）管道铺在 points 上，并接到两端端口。
 * link 的 from/to 可以为 null —— 那是留在蓝图边上的对外接口（比如外部进水）。
 * @param {{points: {x:number,y:number,z:number}[], from: ?{entity: object, port: string}, to: ?{entity: object, port: string}}} link
 */
export function addPipes(schema, { links, serial }) {
  const pipes = [];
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
      const chain =
        piece.kind === 'lift'
          ? [buildPipe(schema, { path: splinePath([piece.a, piece.b]), serial: serial(), item: link.item })]
          : splitPolyline(piece.pts, MAX_PIPE, { corners: false }).map((pts) =>
              buildPipe(schema, { path: radiusPath(pts), serial: serial(), item: link.item }),
            );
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
    problems,
    stats: {
      pipes: pipes.length,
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
