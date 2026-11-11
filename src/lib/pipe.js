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
// 拐角圆角半径：实测人类蓝图（`学习 蓝图01.sbp`）单根管道内拐点前后各退 100 cm，
// 两端切线 159.7 ≈ 1.6r。用 0（直角硬拼）时游戏渲染出来的管子看着是断的。
const PIPE_RADIUS = 100;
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
              buildPipe(schema, { path: splinePath(pts, { radius: PIPE_RADIUS }), serial: serial(), item: link.item }),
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
