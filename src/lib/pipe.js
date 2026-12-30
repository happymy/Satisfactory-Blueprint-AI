// 管道：**一条折线一根 Build_Pipeline_C**（Mk2 600/min）。
//
// 骨架来自 src/data/pipe.json（真实蓝图里的 1 根 4 m 直管），样条点与连接关系由这里重建：
// 首点落在 actor 原点，PipelineConnection0 = 样条首点、PipelineConnection1 = 末点。
// 超过单根上限（实测 5600 cm）时按段切开，段间首尾相接。
import fs from 'node:fs';
import { cloneSample } from './blueprint.js';
import { GASES } from './layout-redo.js';
import { setV46Spline } from './version-normalize.js';
import { connect, splinePath, splitSpline } from './belt.js';
import { attachPassthrough, holePoints, PIPE_HOLE_OFFSET } from './lift.js';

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
// test-p 仅取玩家手建的 7 点管第 2→3 点。规划按较长一侧向上取整留位。
const horizontal=98.418096, vertical=99.987483, tangent=163.835037;
export const PIPE_RADIUS = Math.ceil(Math.max(horizontal,vertical));
export const PIPE_MIN_R = 96;
export function pipeBend(incoming) {
  return Math.abs(incoming.z)>0.01 ? {before:vertical,after:horizontal,tangent}
    : {before:horizontal,after:vertical,tangent};
}
export const PIPE_LEAD = PIPE_RADIUS+60;
export const PIPE_BRIDGE = PIPE_RADIUS+PIPE_LEAD;
// Mk.2 标称 50 m，预留 5 m；弯头和半泵体共需约 3.5 m。
export const PUMP_OFFSET = 400;
export const PUMP_HEAD = 4500;
export const PUMP_RISE = 2*PUMP_OFFSET;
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

// 不能合并短腿：那会改变端口朝向或让管道斜穿建筑。两弯共享的腿须给两侧都留空间。
export function pipePath(points) {
  const pts = [];
  let previous;
  for (const p of points) {
    const a = pts.at(-1);
    if (!a) { pts.push(p); continue; }
    const delta = [p.x-a.x,p.y-a.y,p.z-a.z];
    const axis = delta.findIndex(v => Math.abs(v) > 0.01);
    if (!delta.every(Number.isFinite) || delta.some((v,i) => i !== axis && Math.abs(v) > 0.01))
      throw new Error('管道必须沿 X/Y/Z 正交布线');
    if (axis < 0) continue;
    const dir = Math.sign(delta[axis]) * (axis + 1);
    if (dir === -previous) throw new Error('管道原地折返');
    if (dir === previous) pts.pop();
    pts.push(p);
    previous = dir;
  }
  if (pts.length < 2) throw new Error('管道走线不足两个点');
  for (let i = 1; i < pts.length; i++) {
    const bends = Number(i > 1) + Number(i < pts.length-1);
    if (dist(pts[i-1],pts[i]) < [60,PIPE_LEAD,PIPE_BRIDGE][bends] - 0.01)
      throw new Error(`第 ${i} 段不足以容纳半径 ${PIPE_RADIUS} cm 的弯管`);
  }
  return splinePath(pts, { radius:PIPE_RADIUS, fixedRadius:true, bend:pipeBend });
}

export function pumpStations(points) {
  const rises=[];
  for (let i=1;i<points.length;i++) {
    const a=points[i-1], b=points[i];
    if (b.z>a.z+0.1 && Math.hypot(b.x-a.x,b.y-a.y)<0.1)
      rises.push({i,low:a.z+PUMP_OFFSET,high:b.z-PUMP_OFFSET});
  }
  const first=rises[0];
  if (!first || first.high<first.low-0.1) throw new Error('缺少可装泵的上升直段');
  const stations=[{i:first.i,z:first.low}];
  for (const rise of rises) {
    while (rise.high+PUMP_OFFSET>stations.at(-1).z+PUMP_HEAD+0.1) {
      const prev=stations.at(-1);
      let next;
      // 穿孔截断可用直段时，提前在孔下方接力。
      for (const {i,low,high} of rises) {
        if (i<prev.i || i>rise.i) continue;
        const z=Math.min(prev.z+PUMP_HEAD,high);
        if (z>=low && z>=prev.z+500 && (!next || z>next.z)) next={i,z};
      }
      if (!next) throw new Error('扬程超过 45 m，缺少可装接力泵的上升直段');
      stations.push(next);
    }
  }
  return stations;
}

export function addPipes(schema, { links, serial }) {
  const pipes = [], pumps = [], passthroughs = [], problems = [];
  for (const link of links) {
    const points = link.points;
    const holes=holePoints(link);
    let stations=[];
    if (link.pump && !GASES.has(link.item)) {
      try { stations=pumpStations(points); }
      catch (error) { problems.push(`${link.item}: ${error.message}`); continue; }
    }
    const runs=[[]], joins=[];
    for (const [i,p] of points.entries()) {
      while (stations[0]?.i===i) {
        const pump={...p,z:stations.shift().z};
        runs.at(-1).push(pump);
        joins.push({pump});
        runs.push([pump]);
      }
      if (!holes.has(p)) { runs.at(-1).push(p); continue; }
      const dz=Math.sign(p.z-points[i-1].z)*PIPE_HOLE_OFFSET;
      runs.at(-1).push({...p,z:p.z-dz});
      joins.push({...holes.get(p),ascending:dz>0});
      runs.push([{...p,z:p.z+dz}]);
    }
    let paths;
    try { paths = runs.map(run => splitSpline(pipePath(run),MAX_PIPE)); }
    catch (error) { problems.push(`${link.item}: ${error.message}`); continue; }
    let prev = link.from;
    for (const [i,run] of paths.entries()) {
      const join=joins[i-1];
      if (join?.pump) {
        const pump = buildPump(schema, { position:join.pump, serial:serial(), item:link.item });
        connect(schema,prev.entity,prev.port,pump,pump.ports.inp.name);
        pumps.push(pump);
        prev = {entity:pump,port:pump.ports.out.name};
      }
      for (const path of run) {
        const atHole=path===run[0] && join?.position;
        const pipe = buildPipe(schema, {path,serial:serial(),item:link.item,origin:atHole || path[0].p});
        if (atHole) passthroughs.push(attachPassthrough(schema,{...join,serial:serial(),fluid:true,before:prev.entity,after:pipe}));
        if (prev?.entity) connect(schema,prev.entity,prev.port,pipe,START);
        pipes.push(pipe);
        prev = {entity:pipe,port:END};
      }
    }
    if (link.to?.entity) connect(schema,prev.entity,prev.port,link.to.entity,link.to.port);
  }

  return {
    pipes,
    pumps,
    passthroughs,
    problems,
    stats: {
      pipes: pipes.length,
      pumps: pumps.length,
      length: pipes.reduce((n, p) => n + p.length, 0),
      open: links.filter((l) => !l.from?.entity || !l.to?.entity).length,
    },
  };
}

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

// 新增液管共用 Mk.2 实物样本。
// 泵的 Connection0=入口、Connection1=出口，竖直放在爬升段；染色与管一致。
const PUMP_SAMPLE = JSON.parse(fs.readFileSync(new URL('../data/pump.json', import.meta.url), 'utf8'));
export const PUMP_PATH = PUMP_SAMPLE.objects[0].typePath;
export function buildPump(schema, { position, serial, item }) {
  const { objects, instanceName, className } = cloneSample(PUMP_SAMPLE, { serial, position });
  const actor = objects[0];
  actor.transform.rotation = { ...PUMP_SAMPLE.objects[0].transform.rotation };
  actor.properties.mPowerInfo.value = {levelName:'Persistent_Level', pathName:`${instanceName}.powerInfo`};
  if (item) paint(actor, item);
  return { objects, instanceName, className, kind: 'pump',
    ports: { inp: { name: 'Connection0' }, out: { name: 'Connection1' } } };
}

function buildPipe(schema, { path, serial, item, origin }) {
  const { objects, instanceName, className } = cloneSample(SAMPLE, { serial, position: origin });
  const actor = objects[0];
  paint(actor, item);
  setV46Spline(actor, path);
  return {
    objects,
    instanceName,
    className,
    length: path.slice(1).reduce((n, node, i) => n + dist(path[i].p, node.p), 0),
  };
}
